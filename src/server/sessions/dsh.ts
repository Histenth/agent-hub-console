import { createReadStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { ZSTDDecoder } from 'zstddec/stream'
import type {
  EventKind,
  PlatformInfo,
  SessionDetail,
  SessionSummary,
  TranscriptEvent,
} from '../../shared/types.js'
import { SessionNotFoundError } from './types.js'
import type { SessionProvider } from './types.js'

/**
 * DSH session provider.
 *
 * Preferred source: raw DSH event logs under <platform.home>/sessions,
 * stored as concatenated-frame session.v4.jsonl.zstd archives. They are
 * streamed through an in-module frame parser and normalized into
 * TranscriptEvent records.
 *
 * Fallback: AgentHub's DSH journal, read from both the newer
 * <agenthubHome>/流水/log/journal/dsh path and the legacy
 * <agenthubHome>/流水/journal/dsh path. Journal-only sessions remain listed
 * so older history is not lost.
 */

const JOURNAL_ROOTS = [
  ['流水', 'log', 'journal', 'dsh'],
  ['流水', 'journal', 'dsh'],
] as const
const DEFAULT_LIST_LIMIT = 80
const MAX_LIST_LIMIT = 500
const MAX_SCAN_LIMIT = 5000
const MAX_EVENTS = 4000
const MAX_EVENT_TEXT = 8000
const MAX_TITLE_LENGTH = 80
const MAX_PREVIEW_LENGTH = 200
const MAX_RAW_REASONING_TEXT = 4000
const MAX_RAW_TOOL_ARGS_TEXT = 1000
const MAX_RAW_TOOL_RESULT_TEXT = 1200
const MAX_RAW_STATUS_TEXT = 2000
const MAX_RAW_LINE_BYTES = 8 * 1024 * 1024

interface JournalFile {
  path: string
  birthtimeMs: number
  mtimeMs: number
}

interface ParsedJournalLine {
  session: string | null
  ts: string | null
  kind: string
  text: string
  seq: number | null
}

interface SessionFileData {
  sessionId: string
  firstUserText: string | null
  messageCount: number
  eventCount: number
  firstTs: string | null
  lastTs: string | null
  events: TranscriptEvent[]
  eventsTruncated: boolean
  sourceIncomplete: boolean
}

/**
 * User-visible markers that DSH injects as `kind: "user"` records. They are
 * runtime/skill/checkpoint context, not something the user typed, so they must
 * not become a session title.
 */
const NOISE_PREFIXES: readonly RegExp[] = [
  /^Time sampled while preparing\b/i,
  /^Current runtime context\b/i,
  /^This is an automatically generated\b/i,
  /^\[model changed:/i,
  /^\[Request interrupted by user\b/i,
  /^The approval policy changed\b/i,
  /^The working directory changed\b/i,
  /^The following skills are available\b/i,
  /^The following workspace instructions\b/i,
  /^Caveat: The messages below\b/i,
  /^#+\s*AGENTS\.md\b/i,
  /^AGENTS\.md\s+instructions\b/i,
  /^<system-reminder\b/i,
]

/**
 * Messages that begin with these tags are attachment metadata or injected
 * context. `<path>` image attachments were common in the local journal.
 */
const NOISE_LEADING_TAGS = [
  'system-reminder',
  'path',
  'type',
  'content',
  'available_skills',
  'compacted-summary',
  'goal_round',
  'goal_complete',
  'fresh',
  'environment_details',
  'command-name',
  'command-message',
  'command-args',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'ide_opened_file',
  'ide_selection',
  'user_instructions',
] as const

/** Injected blocks that may be appended to a genuine user message. */
const STRIPPED_TAGS = [
  'system-reminder',
  'available_skills',
  'compacted-summary',
  'goal_round',
  'goal_complete',
  'fresh',
  'path',
] as const

const NOISE_LEADING_TAG_RE = new RegExp(
  `^<(?:${NOISE_LEADING_TAGS.join('|')})(?:\\s|>)`,
  'i',
)

const STRIPPED_BLOCK_RES: readonly RegExp[] = STRIPPED_TAGS.map(
  (tag) => new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${tag}>`, 'gi'),
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function coerceText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function toIsoFromMs(ms: number): string | null {
  if (!Number.isFinite(ms)) return null
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function toIsoTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Journal timestamps are strings; raw event timestamps are epoch ms. Accept
    // both ms and seconds for robustness.
    return toIsoFromMs(Math.abs(value) >= 1e11 ? value : value * 1000)
  }
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value.trim())
  if (Number.isNaN(ms)) return null
  return new Date(ms).toISOString()
}

function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  if (max <= 0) return { text: '', truncated: text.length > 0 }
  if (text.length <= max) return { text, truncated: false }
  const codePoints = Array.from(text)
  if (codePoints.length <= max) return { text, truncated: false }
  return { text: `${codePoints.slice(0, Math.max(0, max - 1)).join('')}…`, truncated: true }
}

function extractRealUserText(raw: string): string | null {
  let text = raw.replace(/\r\n?/g, '\n').trim()
  if (!text) return null
  if (NOISE_LEADING_TAG_RE.test(text)) return null
  if (NOISE_PREFIXES.some((pattern) => pattern.test(text))) return null

  for (const pattern of STRIPPED_BLOCK_RES) {
    text = text.replace(pattern, ' ')
  }
  text = text.trim()
  if (!text) return null
  if (NOISE_PREFIXES.some((pattern) => pattern.test(text))) return null
  // Left over only of XML-ish wrappers and whitespace: still noise.
  if (!text.replace(/<[^>]*>/g, '').trim()) return null

  return text.replace(/\s+/g, ' ').trim()
}

function parseJournalLine(line: string): ParsedJournalLine | null {
  const cleaned = line.trim()
  if (!cleaned) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null

  const rawKind = typeof parsed.kind === 'string' ? parsed.kind.trim() : ''
  const kind = rawKind ? rawKind.toLowerCase() : 'unknown'
  const session =
    typeof parsed.session === 'string' && parsed.session.trim()
      ? parsed.session.trim()
      : null
  const seq =
    typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) ? parsed.seq : null

  return {
    session,
    ts: toIsoTimestamp(parsed.ts),
    kind,
    text: coerceText(parsed.text),
    seq,
  }
}

function eventKindFor(kind: string): EventKind {
  if (kind === 'user' || kind === 'assistant') return kind
  return 'status'
}

function buildTranscriptEvent(
  parsed: ParsedJournalLine,
  eventSessionId: string,
  lineNumber: number,
): TranscriptEvent {
  const kind = eventKindFor(parsed.kind)
  const { text, truncated } = truncateText(parsed.text, MAX_EVENT_TEXT)
  const event: TranscriptEvent = {
    id: `${eventSessionId}:${parsed.seq !== null ? parsed.seq : `line-${lineNumber}`}`,
    ts: parsed.ts,
    kind,
    text,
  }
  if (kind === 'user' || kind === 'assistant') {
    event.role = kind
  } else if (parsed.kind) {
    // Keep the journal's original classification (e.g. tool_call, tool_result)
    // without changing the provider contract that non-message entries map to
    // `status`.
    event.title = parsed.kind
  }
  if (truncated) event.truncated = true
  return event
}

function fileSessionId(filePath: string): string {
  const name = basename(filePath)
  return name.toLowerCase().endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : name
}

async function collectJournalFiles(root: string): Promise<JournalFile[]> {
  const files: JournalFile[] = []

  const walk = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
        try {
          const info = await stat(full)
          files.push({
            path: full,
            birthtimeMs: info.birthtimeMs,
            mtimeMs: info.mtimeMs,
          })
        } catch {
          // A file that disappears or cannot be stat'ed must not break the scan.
        }
      }
    }
  }

  await walk(root)
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path))
  return files
}

async function parseSessionFile(
  file: JournalFile,
  options: { collectEvents: boolean },
): Promise<SessionFileData> {
  const fallbackId = fileSessionId(file.path)
  let sessionIdFromLine: string | null = null
  let firstUserText: string | null = null
  let messageCount = 0
  let eventCount = 0
  let firstTs: string | null = null
  let lastTs: string | null = null
  let lineNumber = 0
  const events: TranscriptEvent[] = []
  let eventsTruncated = false
  let sourceIncomplete = false

  const stream = createReadStream(file.path, { encoding: 'utf8' })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of reader) {
      lineNumber += 1
      if (!line.trim()) continue
      const parsed = parseJournalLine(line)
      if (!parsed) {
        sourceIncomplete = true
        continue
      }

      eventCount += 1
      if (!sessionIdFromLine && parsed.session) sessionIdFromLine = parsed.session
      if (parsed.ts) {
        if (!firstTs || parsed.ts < firstTs) firstTs = parsed.ts
        if (!lastTs || parsed.ts > lastTs) lastTs = parsed.ts
      }

      const isMessage = parsed.kind === 'user' || parsed.kind === 'assistant'
      if (isMessage) {
        messageCount += 1
        if (parsed.kind === 'user' && !firstUserText) {
          firstUserText = extractRealUserText(parsed.text)
        }
      }

      if (options.collectEvents) {
        if (events.length < MAX_EVENTS) {
          events.push(
            buildTranscriptEvent(parsed, sessionIdFromLine ?? fallbackId, lineNumber),
          )
        } else {
          eventsTruncated = true
        }
      }
    }
  } finally {
    reader.close()
    stream.destroy()
  }

  return {
    sessionId: sessionIdFromLine ?? fallbackId,
    firstUserText,
    messageCount,
    eventCount,
    firstTs,
    lastTs,
    events,
    eventsTruncated,
    sourceIncomplete,
  }
}

async function readSessionIdHint(filePath: string): Promise<string | null> {
  const stream = createReadStream(filePath, { encoding: 'utf8' })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of reader) {
      const parsed = parseJournalLine(line)
      if (parsed?.session) return parsed.session
    }
  } finally {
    reader.close()
    stream.destroy()
  }
  return null
}

function fileCreatedAtIso(file: JournalFile): string | null {
  if (
    Number.isFinite(file.birthtimeMs) &&
    file.birthtimeMs > 0 &&
    file.birthtimeMs <= file.mtimeMs
  ) {
    return toIsoFromMs(file.birthtimeMs)
  }
  return toIsoFromMs(file.mtimeMs)
}

function buildSummary(
  file: JournalFile,
  platformId: string,
  data: SessionFileData,
): SessionSummary {
  const title = data.firstUserText
    ? truncateText(data.firstUserText, MAX_TITLE_LENGTH).text
    : data.sessionId
  const preview = data.firstUserText
    ? truncateText(data.firstUserText, MAX_PREVIEW_LENGTH).text
    : ''

  return {
    id: data.sessionId,
    platformId,
    title,
    createdAt: data.firstTs ?? fileCreatedAtIso(file),
    updatedAt: data.lastTs ?? toIsoFromMs(file.mtimeMs),
    cwd: null,
    messageCount: data.messageCount,
    // The journal MVP contract has no tool records; tool metadata is kept out
    // of summaries even though raw journal lines may carry tool_call entries.
    toolCount: 0,
    eventCount: data.eventCount,
    preview,
    sourcePath: file.path,
    parentSessionId: null,
    agentName: null,
  }
}

function resolveLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_LIST_LIMIT
  const floored = Math.floor(limit)
  if (floored <= 0) return 0
  return Math.min(floored, MAX_SCAN_LIMIT)
}

function resolveOffset(offset: number | undefined): number {
  if (typeof offset !== 'number' || !Number.isFinite(offset) || offset <= 0) return 0
  return Math.floor(offset)
}

function journalRoots(agenthubHome: string): string[] {
  return JOURNAL_ROOTS.map((parts) => resolve(agenthubHome, ...parts))
}

async function collectJournalFilesFromRoots(roots: string[]): Promise<JournalFile[]> {
  const byPath = new Map<string, JournalFile>()
  for (const root of roots) {
    for (const file of await collectJournalFiles(root)) {
      byPath.set(file.path, file)
    }
  }
  return Array.from(byPath.values()).sort(
    (a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path),
  )
}

const journalProvider: SessionProvider = {
  async listSessions(
    platform: PlatformInfo,
    agenthubHome: string,
    limit?: number,
    offset?: number,
  ): Promise<SessionSummary[]> {
    if (typeof agenthubHome !== 'string' || !agenthubHome.trim()) return []
    const max = resolveLimit(limit)
    if (max === 0) return []
    const skip = resolveOffset(offset)

    const files = await collectJournalFilesFromRoots(journalRoots(agenthubHome))
    const sessions: SessionSummary[] = []
    const seen = new Set<string>()
    let matched = 0

    for (const file of files) {
      if (sessions.length >= max) break
      let data: SessionFileData
      try {
        data = await parseSessionFile(file, { collectEvents: false })
      } catch {
        // One unreadable/corrupt file must not hide the other sessions.
        continue
      }
      if (seen.has(data.sessionId)) continue
      seen.add(data.sessionId)
      if (matched < skip) { matched += 1; continue }
      sessions.push(buildSummary(file, platform.id, data))
    }

    return sessions
  },

  async getSession(
    platform: PlatformInfo,
    sessionId: string,
    agenthubHome: string,
  ): Promise<SessionDetail> {
    if (
      typeof sessionId !== 'string' ||
      !sessionId.trim() ||
      typeof agenthubHome !== 'string' ||
      !agenthubHome.trim()
    ) {
      throw new SessionNotFoundError()
    }

    const files = await collectJournalFilesFromRoots(journalRoots(agenthubHome))

    // DSH names journal files after the session. Prefer that direct match, then
    // fall back to the session id stored inside the lines.
    let match = files.find((file) => fileSessionId(file.path) === sessionId)
    if (!match && sessionId.length >= 24) {
      const prefixMatches = files.filter((file) => sessionId.startsWith(fileSessionId(file.path)))
      if (prefixMatches.length === 1) match = prefixMatches[0]
    }
    if (!match) {
      for (const file of files) {
        try {
          const hint = await readSessionIdHint(file.path)
          if (hint === sessionId || (hint && sessionId.length >= 24 && sessionId.startsWith(hint))) {
            match = file
            break
          }
        } catch {
          // Ignore unreadable files while looking for the requested session.
        }
      }
    }
    if (!match) throw new SessionNotFoundError()

    let data: SessionFileData
    try {
      data = await parseSessionFile(match, { collectEvents: true })
    } catch {
      throw new SessionNotFoundError()
    }

    return {
      session: buildSummary(match, platform.id, data),
      platformName: platform.name,
      events: data.events,
      truncated: data.eventsTruncated,
      sourceIncomplete: data.sourceIncomplete,
      source: 'journal',
    }
  },
}


// ---------------------------------------------------------------------------
// Raw DSH sessions (concatenated-frame zstd + v4 JSONL event log)
// ---------------------------------------------------------------------------

const RAW_ZSTD_MAGIC = 0xfd2fb528
const RAW_ZSTD_SKIPPABLE_MAGIC = 0x184d2a50
const RAW_ZSTD_SKIPPABLE_MASK = 0xfffffff0
const RAW_USER_SOURCE_KINDS = new Set(['user', 'agent-message', 'schedule'])

interface RawSessionFile {
  path: string
  sessionDirId: string
  birthtimeMs: number
  mtimeMs: number
}

interface RawAnalysis {
  summary: SessionSummary
  events: TranscriptEvent[]
  truncated: boolean
  sourceIncomplete: boolean
  titleFromContent: boolean
}

interface RawListEntry {
  summary: SessionSummary
  titleFromContent: boolean
}

interface RawEventInput {
  kind: EventKind
  baseId: string
  ts: string | null
  text: string
  role?: string
  title?: string
  toolName?: string
  toolCallId?: string
  truncated?: boolean
}

interface RawEventContent {
  title: string
  text: string
}

let rawDecoderPromise: Promise<ZSTDDecoder> | null = null

async function getRawDecoder(): Promise<ZSTDDecoder> {
  if (!rawDecoderPromise) {
    rawDecoderPromise = (async () => {
      const decoder = new ZSTDDecoder()
      await decoder.init()
      return decoder
    })()
  }
  try {
    return await rawDecoderPromise
  } catch (error) {
    rawDecoderPromise = null
    throw error
  }
}

function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function imagePlaceholder(count: number): string {
  return count === 1 ? '[image]' : '[' + String(count) + ' images]'
}

/**
 * Returns the end offset of one zstd frame (or skippable frame), or null when
 * the buffered bytes do not yet contain the complete frame. Throws when the
 * magic or block type is invalid.
 */
function readZstdFrameEnd(buffer: Buffer, offset: number): { end: number; skippable: boolean } | null {
  if (buffer.length - offset < 4) return null
  const magic = buffer.readUInt32LE(offset)

  if ((magic & RAW_ZSTD_SKIPPABLE_MASK) === RAW_ZSTD_SKIPPABLE_MAGIC) {
    if (buffer.length - offset < 8) return null
    const size = buffer.readUInt32LE(offset + 4)
    const end = offset + 8 + size
    return end <= buffer.length ? { end, skippable: true } : null
  }

  if (magic !== RAW_ZSTD_MAGIC) throw new Error('Invalid zstd frame magic')
  if (buffer.length - offset < 5) return null

  const descriptor = buffer[offset + 4]
  const contentSizeFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const checksum = (descriptor >> 2) & 1
  const dictIdFlag = descriptor & 3

  let p = offset + 5
  if (!singleSegment) p += 1
  p += [0, 1, 2, 4][dictIdFlag]
  p += contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][contentSizeFlag]
  if (p > buffer.length) return null

  let lastBlock = false
  while (!lastBlock) {
    if (p + 3 > buffer.length) return null
    const header = buffer.readUIntLE(p, 3)
    lastBlock = (header & 1) === 1
    const blockType = (header >> 1) & 3
    const blockSize = header >> 3
    p += 3
    if (blockType === 0 || blockType === 2) p += blockSize
    else if (blockType === 1) p += 1
    else throw new Error('Invalid zstd block type')
    if (p > buffer.length) return null
  }

  if (checksum) {
    p += 4
    if (p > buffer.length) return null
  }
  return { end: p, skippable: false }
}

/**
 * Finds the end of the last complete zstd frame in the buffer. Active DSH
 * archives may end with a frame still being written; decodeStreaming would
 * throw on that partial tail, so we trim it first.
 */
function completeZstdPrefixEnd(buffer: Buffer): number {
  let offset = 0
  while (offset < buffer.length) {
    const frame = readZstdFrameEnd(buffer, offset)
    if (!frame) break
    offset = frame.end
  }
  return offset
}

/**
 * Visits JSONL lines from the decompressed stream without retaining the whole
 * session. Lines larger than RAW_LINE_MAX_BYTES are dropped to bound memory.
 * Returning false from the callback stops reading early.
 */
async function forEachRawJsonLine(
  filePath: string,
  onLine: (line: string) => boolean | void,
  onSkippedOversized?: () => void,
): Promise<void> {
  const decoder = await getRawDecoder()
  const buffer = await readFile(filePath)
  const completeEnd = completeZstdPrefixEnd(buffer)
  if (completeEnd <= 0) {
    if (buffer.length > 0) onSkippedOversized?.()
    return
  }
  if (completeEnd < buffer.length) onSkippedOversized?.()
  let carry = Buffer.alloc(0)
  let skippingOversizedLine = false
  let stopped = false
  for (const decodedChunk of decoder.decodeStreaming([buffer.subarray(0, completeEnd)])) {
    const chunk = Buffer.from(decodedChunk.buffer, decodedChunk.byteOffset, decodedChunk.byteLength)
    const data = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk
    let start = 0
    let newline = data.indexOf(0x0a, start)
    while (newline !== -1) {
      if (!skippingOversizedLine) {
        const segment = data.subarray(start, newline)
        if (segment.length > 0 && segment.length <= MAX_RAW_LINE_BYTES) {
          if (onLine(segment.toString('utf8')) === false) {
            stopped = true
            break
          }
        } else if (segment.length > MAX_RAW_LINE_BYTES) {
          onSkippedOversized?.()
        }
      }
      skippingOversizedLine = false
      start = newline + 1
      newline = data.indexOf(0x0a, start)
    }
    if (stopped) break

    const remainder = data.subarray(start)
    if (skippingOversizedLine) {
      carry = Buffer.alloc(0)
    } else if (remainder.length > MAX_RAW_LINE_BYTES) {
      onSkippedOversized?.()
      skippingOversizedLine = true
      carry = Buffer.alloc(0)
    } else if (remainder.length > 0) {
      carry = Buffer.from(remainder)
    } else {
      carry = Buffer.alloc(0)
    }
  }
  if (!stopped && !skippingOversizedLine && carry.length > 0 && carry.length <= MAX_RAW_LINE_BYTES) {
    onLine(carry.toString('utf8'))
  }
}

function parseRawJsonRecord(line: string): Record<string, unknown> | null {
  const cleaned = line.trim()
  if (!cleaned) return null
  try {
    const parsed: unknown = JSON.parse(cleaned)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function rawEventBaseId(record: Record<string, unknown>, lineNumber: number): string {
  const seq = typeof record.seq === 'number' && Number.isFinite(record.seq) ? record.seq : null
  return seq !== null ? 'seq-' + String(seq) : 'line-' + String(lineNumber)
}

function collectRawTextContent(content: unknown): { text: string; imageCount: number } {
  const parts: string[] = []
  let imageCount = 0
  if (typeof content === 'string') {
    if (content.trim()) parts.push(content)
    return { text: parts.join('\n\n').trim(), imageCount }
  }
  if (!Array.isArray(content)) return { text: '', imageCount }

  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim()) parts.push(block)
      continue
    }
    if (!isRecord(block)) continue
    const type = asString(block.type)?.toLowerCase() ?? ''
    if (type === 'text') {
      const text = coerceText(block.text)
      if (text.trim()) parts.push(text)
    } else if (type === 'image' || type === 'input_image' || type === 'output_image') {
      imageCount += 1
    }
  }
  return { text: parts.join('\n\n').trim(), imageCount }
}

function collectRawAssistantContent(content: unknown): { reasoning: string; text: string; imageCount: number } {
  const reasoningParts: string[] = []
  const textParts: string[] = []
  let imageCount = 0
  if (typeof content === 'string') {
    if (content.trim()) textParts.push(content)
    return { reasoning: '', text: textParts.join('\n\n').trim(), imageCount }
  }
  if (!Array.isArray(content)) return { reasoning: '', text: '', imageCount }

  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim()) textParts.push(block)
      continue
    }
    if (!isRecord(block)) continue
    const type = asString(block.type)?.toLowerCase() ?? ''
    if (type === 'reasoning' || type === 'thinking') {
      const text = coerceText(block.text)
      if (text.trim()) reasoningParts.push(text)
    } else if (type === 'text') {
      const text = coerceText(block.text)
      if (text.trim()) textParts.push(text)
    } else if (type === 'image' || type === 'input_image' || type === 'output_image') {
      imageCount += 1
    }
  }
  return {
    reasoning: reasoningParts.join('\n\n').trim(),
    text: textParts.join('\n\n').trim(),
    imageCount,
  }
}

function cleanRawUserText(raw: string): string | null {
  let text = raw.replace(/\r\n?/g, '\n').trim()
  if (!text) return null
  for (const pattern of STRIPPED_BLOCK_RES) text = text.replace(pattern, '\n')
  text = text.trim()
  if (!text) return null
  if (NOISE_PREFIXES.some((pattern) => pattern.test(text))) return null
  if (NOISE_LEADING_TAG_RE.test(text)) return null
  if (!text.replace(/<[^>]*>/g, '').trim()) return null
  return text
}

function normalizeRawTitle(value: unknown): string | null {
  const raw = asString(value)
  if (!raw) return null
  const cleaned = cleanRawUserText(raw)
  if (!cleaned) return null
  return cleaned.replace(/\s+/g, ' ').trim() || null
}

function firstStringField(value: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!value) return null
  for (const key of keys) {
    const found = asString(value[key])
    if (found) return found
  }
  return null
}

function rawStatusFor(type: string, data: Record<string, unknown> | null): RawEventContent | null {
  if (!data) return null

  if (type === 'approval/policy') {
    const policy = asString(data.policy)
    return policy ? { title: 'Approval policy', text: policy } : null
  }
  if (type === 'sandbox/mode') {
    const mode = asString(data.mode)
    return mode ? { title: 'Sandbox mode', text: mode } : null
  }
  if (type === 'permission/preset') {
    const preset = asString(data.preset)
    return preset ? { title: 'Permission preset', text: preset } : null
  }
  if (type === 'working-directory/change') {
    const cwd = asString(data.cwd)
    return cwd ? { title: 'Working directory', text: cwd } : null
  }
  if (type === 'compaction/end') {
    return { title: 'Context compacted', text: 'Context compaction completed' }
  }
  if (type === 'goal/change') {
    const goal = isRecord(data.goal) ? data.goal : null
    const parts: string[] = []
    const operation = asString(data.operation)
    const phase = firstStringField(goal, ['phase'])
    const objective = firstStringField(goal, ['objective'])
    if (operation) parts.push(operation)
    if (phase) parts.push(phase)
    if (objective) parts.push(objective)
    return { title: 'Goal updated', text: parts.join(' | ') || 'Goal updated' }
  }
  if (type === 'deliverables/presented') {
    const files = Array.isArray(data.files) ? data.files : []
    const parts: string[] = []
    for (const file of files) {
      if (typeof file === 'string') {
        if (file.trim()) parts.push(file.trim())
        continue
      }
      if (!isRecord(file)) continue
      const path = firstStringField(file, ['path', 'name'])
      if (path) parts.push(path)
    }
    return {
      title: 'Deliverables presented',
      text: parts.length > 0 ? parts.join('\n') : 'No files',
    }
  }
  if (type === 'job/settled') {
    const status = asString(data.status)
    if (!status || status === 'completed') return null
    const label = firstStringField(data, ['label', 'jobId']) ?? 'Background job'
    const detail = asString(data.detail)
    return {
      title: status === 'killed' ? 'Background job killed' : 'Background job ' + status,
      text: detail ? label + '\n' + detail : label,
    }
  }
  if (type === 'turn/end') {
    const reason = isRecord(data.reason) ? data.reason : null
    const kind = firstStringField(reason, ['kind'])
    if (!kind || kind === 'completed') return null
    const error = reason && isRecord(reason.error) ? reason.error : null
    const errorText = firstStringField(error, ['message', 'code'])
    const title =
      kind === 'error' ? 'Turn failed'
      : kind === 'aborted' ? 'Turn aborted'
      : kind === 'interrupted' ? 'Turn interrupted'
      : 'Turn ended'
    return { title, text: errorText ?? kind }
  }
  if (type === 'llm/retry') {
    const failure = isRecord(data.failure) ? data.failure : null
    const message = firstStringField(failure, ['message', 'code'])
    const retry = typeof data.retry === 'number' ? String(data.retry) : null
    const maxRetries = typeof data.maxRetries === 'number' ? String(data.maxRetries) : null
    const parts: string[] = []
    if (retry !== null || maxRetries !== null) {
      parts.push('retry ' + (retry ?? '?') + (maxRetries !== null ? '/' + maxRetries : ''))
    }
    if (message) parts.push(message)
    return { title: 'LLM retry', text: parts.join(' - ') || 'LLM retry' }
  }
  if (type === 'command/run') {
    const name = firstStringField(data, ['name'])
    const args = firstStringField(data, ['args'])
    return { title: 'Command', text: [name, args].filter(Boolean).join(' ') || 'Command started' }
  }
  if (type === 'command/done') {
    const kind = firstStringField(data, ['kind'])
    const text = firstStringField(data, ['text'])
    return { title: 'Command finished', text: text ?? kind ?? 'Command finished' }
  }
  if (type === 'subagent/descriptor') {
    const label = firstStringField(data, ['label'])
    const mode = firstStringField(data, ['mode'])
    return {
      title: 'Subagent',
      text: [label, mode].filter(Boolean).join(' | ') || 'Subagent',
    }
  }
  if (type === 'subagent/catalog') {
    const name = firstStringField(data, ['name'])
    const label = firstStringField(data, ['label'])
    const mode = firstStringField(data, ['mode'])
    return {
      title: 'Subagent',
      text: [name, label, mode].filter(Boolean).join(' | ') || 'Subagent',
    }
  }
  if (type === 'agent-preset/selected') {
    const preset = firstStringField(data, ['agentPreset'])
    return preset ? { title: 'Agent preset', text: preset } : null
  }
  return null
}


async function analyzeRawSession(
  file: RawSessionFile,
  platform: PlatformInfo,
  options: { collectEvents: boolean; maxEvents?: number },
): Promise<RawAnalysis | null> {
  const maxEvents = options.maxEvents ?? MAX_EVENTS
  const events: TranscriptEvent[] = []
  let eventsTruncated = false
  let sessionId = file.sessionDirId
  let hasSessionMeta = false
  let sessionCreatedAt: string | null = null
  let cwd: string | null = null
  let lastWorkingDirectory: string | null = null
  let parentSessionId: string | null = null
  let sessionAgentPreset: string | null = null
  let subagentLabel: string | null = null
  let titleFromEvent: string | null = null
  let firstUserText: string | null = null
  let firstEventTs: string | null = null
  let validRecords = 0
  let sourceIncomplete = false
  let lineNumber = 0
  let messageCount = 0
  let toolCount = 0
  let eventCount = 0
  const toolNamesByCallId = new Map<string, string>()

  const addEvent = (input: RawEventInput): void => {
    eventCount += 1
    if (input.kind === 'user' || input.kind === 'assistant') messageCount += 1
    else if (input.kind === 'tool_call') toolCount += 1
    if (!options.collectEvents) return
    if (events.length >= maxEvents) {
      eventsTruncated = true
      return
    }
    const event: TranscriptEvent = {
      id: sessionId + ':' + input.baseId + ':' + input.kind,
      ts: input.ts,
      kind: input.kind,
      text: input.text,
    }
    if (input.role) event.role = input.role
    if (input.title) event.title = input.title
    if (input.toolName) event.toolName = input.toolName
    if (input.toolCallId) event.toolCallId = input.toolCallId
    if (input.truncated) event.truncated = true
    events.push(event)
  }

  await forEachRawJsonLine(file.path, (line) => {
    lineNumber += 1
    const record = parseRawJsonRecord(line)
    if (!record) {
      if (line.trim()) sourceIncomplete = true
      return
    }
    validRecords += 1

    const rawType = asString(record.type)
    if (!rawType) {
      sourceIncomplete = true
      return
    }
    const type = rawType.toLowerCase()
    const ts = toIsoTimestamp(record.time) ?? toIsoTimestamp(record.timestamp) ?? null
    if (ts && (!firstEventTs || ts < firstEventTs)) firstEventTs = ts
    const baseId = rawEventBaseId(record, lineNumber)
    const data = isRecord(record.data) ? record.data : null
    if (!data && ['user/message', 'assistant/message', 'assistant/reasoning', 'tool/call', 'tool/result'].includes(type)) {
      // A recognized content event without its object payload cannot be parsed;
      // skipping it silently would let a rebuild replace the cache with an
      // incomplete transcript while still claiming a complete source.
      sourceIncomplete = true
    }

    if (type === 'session') {
      hasSessionMeta = true
      sessionId = asString(record.id) ?? sessionId
      cwd = asString(record.cwd) ?? cwd
      parentSessionId = asString(record.parentSession) ?? parentSessionId
      sessionAgentPreset = asString(record.agentPreset) ?? sessionAgentPreset
      sessionCreatedAt = sessionCreatedAt ?? toIsoTimestamp(record.createdAt)
      return
    }

    if (type === 'session/title') {
      if (data) {
        const title = normalizeRawTitle(data.title)
        if (title) titleFromEvent = title
      }
      return
    }

    if (type === 'user/message') {
      if (!data) return
      const source = isRecord(data.source) ? data.source : null
      const sourceKind = asString(source?.kind) ?? 'unknown'
      if (!RAW_USER_SOURCE_KINDS.has(sourceKind)) return

      const extracted = collectRawTextContent(data.content)
      const cleaned = cleanRawUserText(extracted.text)
      if (sourceKind === 'user' && !firstUserText && cleaned) {
        const candidate = cleaned.replace(/\s+/g, ' ').trim()
        if (candidate) firstUserText = candidate
      }

      const textParts: string[] = []
      if (cleaned) textParts.push(cleaned)
      if (extracted.imageCount > 0) textParts.push(imagePlaceholder(extracted.imageCount))
      if (textParts.length === 0) return

      const rendered = truncateText(textParts.join('\n'), MAX_EVENT_TEXT)
      const role = sourceKind === 'user' ? 'user' : sourceKind
      const title =
        sourceKind === 'agent-message' ? 'Agent message'
        : sourceKind === 'schedule' ? 'Scheduled message'
        : undefined
      addEvent({
        kind: 'user',
        baseId,
        ts,
        text: rendered.text,
        role,
        title,
        truncated: rendered.truncated || undefined,
      })
      return
    }

    if (type === 'assistant/message') {
      if (!data) return
      const message = isRecord(data.message) ? data.message : null
      const content = message ? message.content : undefined
      const extracted = collectRawAssistantContent(content)

      if (extracted.reasoning) {
        const rendered = truncateText(extracted.reasoning, MAX_RAW_REASONING_TEXT)
        addEvent({
          kind: 'reasoning',
          baseId,
          ts,
          text: rendered.text,
          role: 'assistant',
          title: 'Reasoning',
          truncated: rendered.truncated || undefined,
        })
      }

      let assistantText = extracted.text
      if (extracted.imageCount > 0) {
        assistantText = assistantText
          ? assistantText + '\n' + imagePlaceholder(extracted.imageCount)
          : imagePlaceholder(extracted.imageCount)
      }
      if (assistantText) {
        const rendered = truncateText(assistantText, MAX_EVENT_TEXT)
        addEvent({
          kind: 'assistant',
          baseId,
          ts,
          text: rendered.text,
          role: 'assistant',
          truncated: rendered.truncated || undefined,
        })
      }
      return
    }

    if (type === 'assistant/reasoning') {
      if (!data) return
      let reasoning = ''
      if (typeof data.reasoning === 'string') reasoning = data.reasoning
      else if (typeof data.text === 'string') reasoning = data.text
      else {
        const message = isRecord(data.message) ? data.message : null
        reasoning = collectRawAssistantContent(message ? message.content : data.content).reasoning
      }
      if (reasoning.trim()) {
        const rendered = truncateText(reasoning.trim(), MAX_RAW_REASONING_TEXT)
        addEvent({
          kind: 'reasoning',
          baseId,
          ts,
          text: rendered.text,
          role: 'assistant',
          title: 'Reasoning',
          truncated: rendered.truncated || undefined,
        })
      }
      return
    }

    if (type === 'tool/call') {
      if (!data) return
      const callId = firstStringField(data, ['callId', 'id'])
      const name = firstStringField(data, ['name', 'toolName'])
      if (callId && name) toolNamesByCallId.set(callId, name)
      const args = coerceText(data.arguments).trim()
      const rendered = truncateText(args || name || 'Tool call', MAX_RAW_TOOL_ARGS_TEXT)
      addEvent({
        kind: 'tool_call',
        baseId,
        ts,
        text: rendered.text,
        role: 'assistant',
        toolName: name ?? undefined,
        toolCallId: callId ?? undefined,
        truncated: rendered.truncated || undefined,
      })
      return
    }

    if (type === 'tool/result') {
      if (!data) return
      const message = isRecord(data.message) ? data.message : null
      const callId =
        firstStringField(message, ['toolCallId']) ??
        firstStringField(data, ['toolCallId', 'callId']) ??
        firstStringField(message, ['id'])
      const name = callId ? toolNamesByCallId.get(callId) : undefined
      const isError = message?.isError === true || Boolean(data.error)
      const extracted = collectRawTextContent(message ? message.content : data.content)
      let text = extracted.text
      if (extracted.imageCount > 0) {
        text = text
          ? text + '\n' + imagePlaceholder(extracted.imageCount)
          : imagePlaceholder(extracted.imageCount)
      }
      if (!text && data.error) text = coerceText(data.error)
      if (!text && isError) text = 'Tool error'
      const rendered = truncateText(text, MAX_RAW_TOOL_RESULT_TEXT)
      addEvent({
        kind: 'tool_result',
        baseId,
        ts,
        text: rendered.text,
        role: 'tool',
        title: isError ? 'Tool error' : undefined,
        toolName: name,
        toolCallId: callId ?? undefined,
        truncated: rendered.truncated || undefined,
      })
      return
    }

    if (type === 'subagent/descriptor') {
      const label = data ? firstStringField(data, ['label']) : null
      if (label) subagentLabel = label
    }
    if (type === 'working-directory/change') {
      const changedCwd = data ? firstStringField(data, ['cwd']) : null
      if (changedCwd) lastWorkingDirectory = changedCwd
    }

    const status = rawStatusFor(type, data)
    if (status) {
      const rendered = truncateText(status.text || status.title, MAX_RAW_STATUS_TEXT)
      addEvent({
        kind: 'status',
        baseId,
        ts,
        text: rendered.text,
        role: 'system',
        title: status.title,
        truncated: rendered.truncated || undefined,
      })
    }
  }, () => { sourceIncomplete = true })

  if (validRecords === 0 || (!hasSessionMeta && eventCount === 0)) return null

  const resolvedSessionId = sessionId || file.sessionDirId
  const titleText = titleFromEvent ?? firstUserText
  const summary: SessionSummary = {
    id: resolvedSessionId,
    platformId: platform.id,
    title: titleText ? truncateText(titleText, MAX_TITLE_LENGTH).text : resolvedSessionId,
    createdAt: sessionCreatedAt ?? firstEventTs ?? fileCreatedAtIso(file),
    updatedAt: toIsoFromMs(file.mtimeMs),
    cwd: cwd ?? lastWorkingDirectory,
    messageCount,
    toolCount,
    eventCount,
    preview: firstUserText ? truncateText(firstUserText, MAX_PREVIEW_LENGTH).text : '',
    sourcePath: file.path,
    parentSessionId,
    agentName: subagentLabel ?? sessionAgentPreset,
  }
  return { summary, events, truncated: eventsTruncated, sourceIncomplete, titleFromContent: titleText !== null }
}

function rawSessionsRoot(platform: PlatformInfo): string | null {
  const home = platform.home
  if (typeof home !== 'string' || !home.trim()) return null
  try {
    return resolve(home, 'sessions')
  } catch {
    return null
  }
}

async function collectRawFiles(root: string): Promise<RawSessionFile[]> {
  const files: RawSessionFile[] = []
  const walk = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl.zstd')) {
        try {
          const info = await stat(full)
          files.push({
            path: full,
            sessionDirId: basename(dir),
            birthtimeMs: info.birthtimeMs,
            mtimeMs: info.mtimeMs,
          })
        } catch {
          // A file that disappears during the scan is simply skipped.
        }
      }
    }
  }
  await walk(root)
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path))
  return files
}

async function readRawSessionIdHint(filePath: string): Promise<string | null> {
  let found: string | null = null
  await forEachRawJsonLine(filePath, (line) => {
    const record = parseRawJsonRecord(line)
    if (!record) return
    if ((asString(record.type) ?? '').toLowerCase() !== 'session') return
    const id = asString(record.id)
    if (id) {
      found = id
      return false
    }
  })
  return found
}

async function listRawSessions(platform: PlatformInfo): Promise<RawListEntry[]> {

  const root = rawSessionsRoot(platform)
  if (!root) return []
  const files = await collectRawFiles(root)
  const results: RawListEntry[] = []
  const seen = new Set<string>()
  for (const file of files) {
    let analysis: RawAnalysis | null = null
    try {
      analysis = await analyzeRawSession(file, platform, { collectEvents: false })
    } catch {
      // A corrupt/unreadable raw archive must not hide other sessions.
      continue
    }
    if (!analysis) continue
    if (seen.has(analysis.summary.id)) continue
    seen.add(analysis.summary.id)
    results.push({ summary: analysis.summary, titleFromContent: analysis.titleFromContent })
  }
  return results
}

async function getRawSession(
  platform: PlatformInfo,
  sessionId: string,
): Promise<{ detail: SessionDetail; titleFromContent: boolean } | null> {

  const root = rawSessionsRoot(platform)
  if (!root) return null
  const files = await collectRawFiles(root)

  let match = files.find((file) => file.sessionDirId === sessionId)
  if (!match && sessionId.length >= 24) {
    const prefixMatches = files.filter((file) => file.sessionDirId.startsWith(sessionId))
    if (prefixMatches.length === 1) match = prefixMatches[0]
  }
  if (!match) {
    let prefixMatch: RawSessionFile | null = null
    let ambiguousPrefix = false
    for (const file of files) {
      try {
        const hint = await readRawSessionIdHint(file.path)
        if (hint === sessionId) {
          match = file
          break
        }
        if (sessionId.length >= 24 && hint && hint.startsWith(sessionId)) {
          if (prefixMatch) ambiguousPrefix = true
          else prefixMatch = file
        }
      } catch {
        // Ignore unreadable archives while looking for the requested session.
      }
    }
    if (!match && prefixMatch && !ambiguousPrefix) match = prefixMatch
  }
  if (!match) return null

  let analysis: RawAnalysis | null = null
  try {
    analysis = await analyzeRawSession(match, platform, { collectEvents: true })
  } catch {
    return null
  }
  if (!analysis) return null

  return {
    detail: {
      session: analysis.summary,
      platformName: platform.name,
      events: analysis.events,
      truncated: analysis.truncated,
      sourceIncomplete: analysis.sourceIncomplete,
      source: 'raw',
    },
    titleFromContent: analysis.titleFromContent,
  }
}

function mergeRawSummary(
  raw: SessionSummary,
  titleFromContent: boolean,
  journal?: SessionSummary,
): RawListEntry {
  if (!journal) return { summary: raw, titleFromContent }
  if (raw.eventCount === 0 && journal.eventCount > 0) {
    return { summary: journal, titleFromContent: true }
  }

  const merged: SessionSummary = { ...raw }
  if (!titleFromContent) {
    if (journal.title && journal.title !== journal.id) merged.title = journal.title
    if (!merged.preview && journal.preview) merged.preview = journal.preview
  } else if (!merged.preview && journal.preview) {
    merged.preview = journal.preview
  }
  merged.createdAt = merged.createdAt ?? journal.createdAt
  merged.cwd = merged.cwd ?? journal.cwd
  merged.parentSessionId = merged.parentSessionId ?? journal.parentSessionId
  merged.agentName = merged.agentName ?? journal.agentName
  return { summary: merged, titleFromContent }
}

async function findJournalSummary(
  platform: PlatformInfo,
  agenthubHome: string,
  sessionId: string,
): Promise<SessionSummary | undefined> {
  try {
    const sessions = await journalProvider.listSessions(platform, agenthubHome, MAX_LIST_LIMIT)
    const exact = sessions.find((session) => session.id === sessionId)
    if (exact) return exact
    if (sessionId.length >= 24) {
      const prefixMatches = sessions.filter((session) => sessionId.startsWith(session.id))
      if (prefixMatches.length === 1) return prefixMatches[0]
    }
    return undefined
  } catch {
    return undefined
  }
}

async function tryGetJournalDetail(
  platform: PlatformInfo,
  sessionId: string,
  agenthubHome: string,
): Promise<SessionDetail | null> {
  try {
    return await journalProvider.getSession(platform, sessionId, agenthubHome)
  } catch {
    return null
  }
}

export const dshProvider: SessionProvider = {
  async listSessions(
    platform: PlatformInfo,
    agenthubHome: string,
    limit?: number,
    offset?: number,
  ): Promise<SessionSummary[]> {
    const max = resolveLimit(limit)
    if (max === 0) return []
    const skip = resolveOffset(offset)

    let rawEntries: RawListEntry[] = []
    let journalSessions: SessionSummary[] = []
    try {
      rawEntries = await listRawSessions(platform)
    } catch {
      rawEntries = []
    }
    try {
      // Merge enough journal entries for the requested window. Keep at least
      // MAX_LIST_LIMIT so raw-only ordering stays compatible with earlier scans.
      const journalLimit = Math.min(MAX_SCAN_LIMIT, Math.max(MAX_LIST_LIMIT, skip + max))
      journalSessions = await journalProvider.listSessions(platform, agenthubHome, journalLimit)
    } catch {
      journalSessions = []
    }

    const rawById = new Map<string, RawListEntry>()
    for (const entry of rawEntries) rawById.set(entry.summary.id, entry)
    const merged = new Map<string, RawListEntry>(rawById)
    for (const journalSummary of journalSessions) {
      let rawEntry = rawById.get(journalSummary.id)
      if (!rawEntry && journalSummary.id.length >= 24) {
        let prefixMatch: RawListEntry | undefined
        let ambiguous = false
        for (const entry of rawById.values()) {
          if (!entry.summary.id.startsWith(journalSummary.id)) continue
          if (prefixMatch) {
            ambiguous = true
            break
          }
          prefixMatch = entry
        }
        if (!ambiguous) rawEntry = prefixMatch
      }
      if (!rawEntry) {
        merged.set(journalSummary.id, { summary: journalSummary, titleFromContent: true })
        continue
      }
      merged.set(rawEntry.summary.id, mergeRawSummary(rawEntry.summary, rawEntry.titleFromContent, journalSummary))
    }

    const sessions = Array.from(merged.values()).map((entry) => entry.summary)
    sessions.sort((a, b) => {
      const byTime = (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')
      return byTime !== 0 ? byTime : a.id.localeCompare(b.id)
    })
    return sessions.slice(skip, skip + max)
  },

  async getSession(
    platform: PlatformInfo,
    sessionId: string,
    agenthubHome: string,
  ): Promise<SessionDetail> {
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new SessionNotFoundError()

    let raw: { detail: SessionDetail; titleFromContent: boolean } | null = null
    try {
      raw = await getRawSession(platform, sessionId)
    } catch {
      raw = null
    }

    if (raw) {
      if (raw.detail.session.eventCount === 0) {
        const journalDetail = await tryGetJournalDetail(platform, sessionId, agenthubHome)
        if (journalDetail && journalDetail.session.eventCount > 0) return journalDetail
        return raw.detail
      }
      if (!raw.titleFromContent) {
        const journalSummary = await findJournalSummary(platform, agenthubHome, sessionId)
        if (journalSummary) {
          const merged = mergeRawSummary(raw.detail.session, false, journalSummary)
          return { ...raw.detail, session: merged.summary }
        }
      }
      return raw.detail
    }

    return journalProvider.getSession(platform, sessionId, agenthubHome)
  },
}
