import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type {
  EventKind,
  PlatformInfo,
  SessionDetail,
  SessionSummary,
  TranscriptEvent,
} from '../../shared/types.js'
import { SessionNotFoundError, type SessionProvider } from './types.js'

/**
 * Codex sessions are append-only JSONL rollouts under
 * <CODEX_HOME>/sessions (recursively matching rollout-*.jsonl). A rollout can grow to dozens of
 * megabytes (tool output and inline images are stored in the file), so every
 * access in this module streams the file and never loads it as a whole.
 */
const DEFAULT_LIST_LIMIT = 80
const MAX_EVENTS = 4000
const MAX_MESSAGE_CHARS = 8000
const MAX_REASONING_CHARS = 4000
const MAX_TOOL_ARGS_CHARS = 1000
const MAX_TOOL_OUTPUT_CHARS = 1200
const MAX_TITLE_CHARS = 100
const MAX_PREVIEW_CHARS = 240

const ROLLOUT_FILE_PATTERN = /^rollout-.*\.jsonl$/i
const ROLLOUT_UUID_PATTERN = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i

/**
 * Codex injects synthetic user-role messages for environment, repository
 * instructions, reminders and plugin suggestions. These are not human input.
 */
const USER_NOISE_PREFIX = /^(?:#{1,6}\s*AGENTS\.md\b|#{1,6}\s*Recommended\s+(?:plugins?|skills?)\b|Recommended\s+(?:plugins?|skills?)\b|<(?:environment_context|user_instructions|system-reminder|recommended_plugins|INSTRUCTIONS|permissions instructions|turn_aborted|user_shell_command|subagent_notification|collaboration_mode)\b)/i

const INJECTED_BLOCK_TAGS = [
  'environment_context',
  'user_instructions',
  'system-reminder',
  'recommended_plugins',
  'permissions instructions',
  'turn_aborted',
  'user_shell_command',
  'subagent_notification',
  'collaboration_mode',
  'INSTRUCTIONS',
] as const

const STATUS_TITLES: Record<string, string> = {
  task_started: 'Task started',
  task_complete: 'Task completed',
  task_aborted: 'Task aborted',
  turn_aborted: 'Turn aborted',
  turn_started: 'Turn started',
  context_compacted: 'Context compacted',
  stream_error: 'Stream error',
  error: 'Error',
  warning: 'Warning',
}

type JsonObject = Record<string, unknown>

interface RolloutFile {
  /** Absolute path. */
  path: string
  name: string
  size: number
  mtimeMs: number
  birthtimeMs: number
}

interface SessionMetaState {
  id: string | null
  parentSessionId: string | null
  agentName: string | null
  cwd: string | null
  createdAt: string | null
}

interface TextExtraction {
  text: string
  truncated: boolean
}

interface AnalyzeOptions {
  buildEvents: boolean
  maxEvents?: number
}

interface AnalyzeResult {
  summary: SessionSummary
  events: TranscriptEvent[]
  eventCount: number
  truncated: boolean
  sourceIncomplete: boolean
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$\{()|[\]\\]/g, '\\$&')
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** Convert seconds/milliseconds/ISO strings to ISO-8601 (UTC). */
function toIsoTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Codex writes seconds for some *_at fields and milliseconds for others.
    const ms = Math.abs(value) > 100_000_000_000 ? value : value * 1000
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  if (typeof value !== 'string' || !value.trim()) return null
  const date = new Date(value)
  if (!Number.isNaN(date.getTime())) return date.toISOString()
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return toIsoTimestamp(numeric)
  return null
}

function clipString(value: string, maxChars: number): TextExtraction {
  if (value.length <= maxChars) return { text: value, truncated: false }
  let cut = value.slice(0, maxChars)
  // Do not end on the high half of a surrogate pair.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
  return { text: cut, truncated: true }
}

function displayText(extraction: TextExtraction): string {
  return extraction.truncated ? extraction.text.trimEnd() + '…' : extraction.text
}

function truncateDisplay(value: string, maxChars: number): string {
  return displayText(clipString(value, maxChars))
}

/**
 * Flatten Codex content arrays (messages, reasoning summaries, tool outputs)
 * into display text. Image payloads are replaced by a placeholder so base64
 * data never leaks into the transcript. Reading stops at maxChars.
 */
function extractText(value: unknown, maxChars: number): TextExtraction {
  let out = ''
  let truncated = false

  const append = (chunk: string): void => {
    if (!chunk || truncated) return
    const remaining = maxChars - out.length
    if (remaining <= 0) {
      truncated = true
      return
    }
    if (chunk.length > remaining) {
      let cut = chunk.slice(0, remaining)
      if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
      out += cut
      truncated = true
      return
    }
    out += chunk
  }

  const visit = (node: unknown, depth: number): void => {
    if (truncated || node === null || node === undefined || depth > 8) return
    if (typeof node === 'string') {
      append(node)
      return
    }
    if (typeof node === 'number' || typeof node === 'boolean') {
      append(String(node))
      return
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        if (truncated) return
        if (i > 0) append('\n')
        visit(node[i], depth + 1)
      }
      return
    }
    if (typeof node !== 'object') return
    const object = node as JsonObject
    const type = typeof object.type === 'string' ? object.type : ''
    if (type === 'input_image' || type === 'output_image' || type === 'image' || type === 'image_url') {
      append('[image]')
      return
    }
    if (typeof object.text === 'string') {
      append(object.text)
      return
    }
    if (typeof object.refusal === 'string') {
      append(object.refusal)
      return
    }
    if ('content' in object) {
      visit(object.content, depth + 1)
      return
    }
    try {
      append(JSON.stringify(object))
    } catch {
      // Ignore values that cannot be serialized.
    }
  }

  visit(value, 0)
  return { text: out.trim(), truncated }
}

/**
 * Remove synthetic context blocks from a user message. A message that still
 * contains human text after this cleanup is kept; pure context messages become
 * empty and are skipped by isNoiseUserText.
 */
function cleanUserMessageText(raw: string): string {
  let text = raw.replace(/^\uFEFF/, '')
  // AGENTS.md instruction blobs wrap their body in <INSTRUCTIONS>.
  text = text.replace(/^\s*#{1,6}\s*AGENTS\.md[^\n]*\n[\s\S]*?<\/INSTRUCTIONS>\s*/i, '')
  for (const tag of INJECTED_BLOCK_TAGS) {
    const escaped = escapeRegExp(tag)
    const open = '<' + escaped + '(?:\\s[^>]*)?>'
    const close = '<\\/' + escaped + '>'
    text = text.replace(new RegExp(open + '[\\s\\S]*?' + close, 'gi'), '\n')
    // A context block that opens the message but never closes is synthetic.
    text = text.replace(new RegExp('^\\s*' + open + '[\\s\\S]*$', 'i'), '')
  }
  return text.trim()
}

function isNoiseUserText(text: string): boolean {
  return text.length === 0 || USER_NOISE_PREFIX.test(text)
}

/** Text after the "# Files mentioned by the user:" preamble, when present. */
function extractRequestText(text: string): string {
  const match = /(?:^|\n)[ \t]*#{1,6}[ \t]*My request(?: for Codex)?[ \t]*:?[ \t]*(?:\r?\n)?/i.exec(text)
  if (!match) return text
  return text.slice(match.index + match[0].length).trim()
}

/**
 * Derive a title source from a cleaned user message. Returns null for
 * attachment-only messages and for file lists without a request section.
 */
function titleFromUserText(text: string): string | null {
  const request = extractRequestText(text)
  if (!request) return null
  if (request === text && /^\s*#{1,6}\s*Files mentioned by the user\b/i.test(text)) return null
  const withoutPlaceholders = request.replace(/\[image\]/gi, ' ').trim()
  if (!withoutPlaceholders) return null
  const flattened = collapseWhitespace(withoutPlaceholders).replace(/^#{1,6}\s*/, '')
  return flattened || null
}

function lastPathSegment(value: string): string | null {
  const parts = value.split(/[\\/]+/).filter((part) => part.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : null
}

function uuidFromFileName(name: string): string | null {
  const match = ROLLOUT_UUID_PATTERN.exec(name)
  return match ? match[1] : null
}

function findFirstString(value: unknown, keys: readonly string[], depth = 0): string | null {
  if (depth > 6 || value === null || value === undefined || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFirstString(item, keys, depth + 1)
      if (found) return found
    }
    return null
  }
  const object = value as JsonObject
  for (const key of keys) {
    const found = asString(object[key])
    if (found) return found
  }
  for (const item of Object.values(object)) {
    if (item !== null && typeof item === 'object') {
      const found = findFirstString(item, keys, depth + 1)
      if (found) return found
    }
  }
  return null
}

function applySessionMeta(state: SessionMetaState, payload: JsonObject, recordTs: string | null): void {
  if (!state.id) state.id = asString(payload.id)
  if (!state.createdAt) state.createdAt = toIsoTimestamp(payload.timestamp) ?? recordTs
  if (!state.cwd) state.cwd = asString(payload.cwd)

  if (!state.parentSessionId) {
    state.parentSessionId =
      asString(payload.parent_thread_id) ??
      asString(payload.forked_from_id) ??
      asString(payload.parent_session_id) ??
      findFirstString(payload.source, [
        'parent_thread_id',
        'forked_from_id',
        'parent_session_id',
        'parentSessionId',
      ])
  }

  if (!state.agentName) {
    const agentPath =
      asString(payload.agent_path) ?? findFirstString(payload.source, ['agent_path', 'agentPath'])
    state.agentName =
      asString(payload.agent_nickname) ??
      asString(payload.agent_name) ??
      findFirstString(payload.source, ['agent_nickname', 'agent_name', 'agentName']) ??
      (agentPath ? lastPathSegment(agentPath) : null) ??
      asString(payload.agent_role) ??
      findFirstString(payload.source, ['agent_role', 'agentRole'])
  }
}

function shellCallArguments(payload: JsonObject): TextExtraction {
  const action = payload.action
  if (isObject(action)) {
    const command = action.command
    if (Array.isArray(command)) {
      const joined = command.filter((part): part is string => typeof part === 'string').join(' ')
      if (joined) return clipString(joined.trim(), MAX_TOOL_ARGS_CHARS)
    }
    if (typeof command === 'string' && command.trim()) {
      return clipString(command.trim(), MAX_TOOL_ARGS_CHARS)
    }
  }
  return extractText(action ?? payload.command ?? payload.arguments ?? '', MAX_TOOL_ARGS_CHARS)
}

function summarizeToolArguments(payload: JsonObject, isLocalShell: boolean): TextExtraction {
  if (isLocalShell) return shellCallArguments(payload)
  const raw = payload.arguments ?? payload.input ?? ''
  if (typeof raw === 'string') {
    return clipString(raw.trim(), MAX_TOOL_ARGS_CHARS)
  }
  return extractText(raw, MAX_TOOL_ARGS_CHARS)
}

async function listRolloutFiles(root: string): Promise<RolloutFile[]> {
  const files: RolloutFile[] = []
  const pending = [join(root, 'sessions')]

  while (pending.length > 0) {
    const directory = pending.pop()
    if (!directory) continue
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const fullPath = join(directory, entry.name)
      if (entry.isDirectory()) {
        pending.push(fullPath)
        continue
      }
      if (!entry.isFile() || !ROLLOUT_FILE_PATTERN.test(entry.name)) continue
      try {
        const info = await stat(fullPath)
        if (!info.isFile()) continue
        files.push({
          path: resolve(fullPath),
          name: entry.name,
          size: info.size,
          mtimeMs: info.mtimeMs,
          birthtimeMs: info.birthtimeMs,
        })
      } catch {
        // A file that disappears during the scan is simply skipped.
      }
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
  return files
}

function normalizeLimit(limit: number | undefined): number {
  if (typeof limit === 'number' && Number.isFinite(limit) && limit >= 0) return Math.floor(limit)
  return DEFAULT_LIST_LIMIT
}

function normalizeOffset(offset: number | undefined): number {
  if (typeof offset === 'number' && Number.isFinite(offset) && offset > 0) return Math.floor(offset)
  return 0
}

function resolveHome(platform: PlatformInfo): string | null {
  const home = platform.home
  if (typeof home !== 'string' || !home.trim()) return null
  try {
    return resolve(home)
  } catch {
    return null
  }
}

async function analyzeRollout(
  file: RolloutFile,
  platform: PlatformInfo,
  options: AnalyzeOptions,
): Promise<AnalyzeResult | null> {
  const maxEvents = options.maxEvents ?? MAX_EVENTS
  const state: SessionMetaState = {
    id: null,
    parentSessionId: null,
    agentName: null,
    cwd: null,
    createdAt: null,
  }
  const events: TranscriptEvent[] = []
  const seenEventIds = new Set<string>()
  let eventCount = 0
  let messageCount = 0
  let toolCount = 0
  let validRecords = 0
  let sourceIncomplete = false
  let hasSessionMeta = false
  let recordIndex = 0
  let firstRecordTs: string | null = null
  let fallbackCwd: string | null = null
  let userTitleSource: string | null = null
  let assistantPreview: string | null = null

  const uniqueEventId = (base: string): string => {
    let id = base
    let suffix = 2
    while (seenEventIds.has(id)) {
      id = base + '#' + suffix
      suffix += 1
    }
    seenEventIds.add(id)
    return id
  }

  const addEvent = (input: {
    kind: EventKind
    ts: string | null
    baseId: string
    text: string
    title?: string
    role?: string
    toolName?: string
    toolCallId?: string
    truncated?: boolean
  }): void => {
    eventCount += 1
    if (input.kind === 'user' || input.kind === 'assistant') messageCount += 1
    else if (input.kind === 'tool_call') toolCount += 1

    if (!options.buildEvents || events.length >= maxEvents) return

    const event: TranscriptEvent = {
      id: uniqueEventId(input.kind + ':' + input.baseId),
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

  const stream = createReadStream(file.path, { encoding: 'utf8', highWaterMark: 256 * 1024 })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })

  try {
    for await (const rawLine of lines) {
      const line = rawLine.charCodeAt(0) === 0xfeff ? rawLine.slice(1) : rawLine
      if (!line.trim()) continue

      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        // A malformed line must not take down the whole session, but the
        // transcript is no longer a complete source for rebuilding a cache.
        sourceIncomplete = true
        continue
      }
      if (!isObject(parsed)) {
        sourceIncomplete = true
        continue
      }

      validRecords += 1
      recordIndex += 1
      const ordinal =
        typeof parsed.ordinal === 'number' && Number.isFinite(parsed.ordinal)
          ? parsed.ordinal
          : recordIndex
      const ordinalBaseId = 'ord-' + ordinal
      const recordTs = toIsoTimestamp(parsed.timestamp)
      if (recordTs && !firstRecordTs) firstRecordTs = recordTs

      const type = asString(parsed.type)
      const payload = isObject(parsed.payload) ? parsed.payload : null
      if (!type || !payload) {
        sourceIncomplete = true
        continue
      }

      if (type === 'session_meta') {
        hasSessionMeta = true
        applySessionMeta(state, payload, recordTs)
        continue
      }

      if (type === 'turn_context') {
        if (!fallbackCwd) fallbackCwd = asString(payload.cwd)
        continue
      }

      if (type === 'event_msg') {
        const payloadType = asString(payload.type)
        if (!payloadType) { sourceIncomplete = true; continue }
        const title = STATUS_TITLES[payloadType]
        if (!title) continue
        const ts =
          recordTs ??
          toIsoTimestamp(payload.timestamp) ??
          toIsoTimestamp(payload.started_at) ??
          toIsoTimestamp(payload.completed_at)
        let detail = ''
        if (payloadType === 'turn_aborted' || payloadType === 'task_aborted') {
          detail = asString(payload.reason) ?? ''
        }
        addEvent({
          kind: 'status',
          ts,
          baseId: payloadType + '-' + ordinalBaseId,
          title,
          text: detail || title,
          role: 'system',
        })
        continue
      }

      if (type !== 'response_item') continue
      const payloadType = asString(payload.type)
      if (!payloadType) { sourceIncomplete = true; continue }
      const ts = recordTs ?? toIsoTimestamp(payload.timestamp)

      if (payloadType === 'message') {
        const role = asString(payload.role)
        const baseId = asString(payload.id) ?? ordinalBaseId

        if (role === 'user') {
          const extraction = extractText(payload.content, MAX_MESSAGE_CHARS)
          const cleaned = cleanUserMessageText(extraction.text)
          if (isNoiseUserText(cleaned)) continue
          const text = extraction.truncated ? cleaned.trimEnd() + '…' : cleaned
          if (!text) continue

          if (!userTitleSource) {
            const candidate = titleFromUserText(cleaned)
            if (candidate) userTitleSource = candidate
          }

          addEvent({
            kind: 'user',
            ts,
            baseId,
            text,
            role: 'user',
            truncated: extraction.truncated || undefined,
          })
          continue
        }

        if (role === 'assistant') {
          const extraction = extractText(payload.content, MAX_MESSAGE_CHARS)
          if (!extraction.text) continue
          const text = extraction.truncated ? extraction.text.trimEnd() + '…' : extraction.text
          if (!assistantPreview) {
            assistantPreview = truncateDisplay(collapseWhitespace(extraction.text), MAX_PREVIEW_CHARS)
          }
          addEvent({
            kind: 'assistant',
            ts,
            baseId,
            text,
            role: 'assistant',
            truncated: extraction.truncated || undefined,
          })
          continue
        }

        // Developer/system messages are context, not conversation.
        continue
      }

      if (
        payloadType === 'function_call' ||
        payloadType === 'custom_tool_call' ||
        payloadType === 'local_shell_call'
      ) {
        const isLocalShell = payloadType === 'local_shell_call'
        const toolCallId = asString(payload.call_id) ?? asString(payload.id)
        const toolName = isLocalShell
          ? (asString(payload.name) ?? 'shell')
          : (asString(payload.name) ?? asString(payload.namespace) ?? payloadType)
        const args = summarizeToolArguments(payload, isLocalShell)
        addEvent({
          kind: 'tool_call',
          ts,
          baseId: toolCallId ? 'call:' + toolCallId : (asString(payload.id) ?? ordinalBaseId),
          text: displayText(args),
          role: 'assistant',
          toolName,
          toolCallId: toolCallId ?? undefined,
          truncated: args.truncated || undefined,
        })
        continue
      }

      if (
        payloadType === 'function_call_output' ||
        payloadType === 'custom_tool_call_output' ||
        payloadType === 'local_shell_call_output'
      ) {
        const toolCallId = asString(payload.call_id) ?? asString(payload.id)
        const output = payload.output ?? payload.result ?? ''
        const extraction = extractText(output, MAX_TOOL_OUTPUT_CHARS)
        addEvent({
          kind: 'tool_result',
          ts,
          baseId: toolCallId ? 'result:' + toolCallId : (asString(payload.id) ?? ordinalBaseId),
          text: displayText(extraction),
          role: 'tool',
          toolCallId: toolCallId ?? undefined,
          truncated: extraction.truncated || undefined,
        })
        continue
      }

      if (payloadType === 'reasoning') {
        const summary = extractText(payload.summary, MAX_REASONING_CHARS)
        const content = summary.text ? null : extractText(payload.content, MAX_REASONING_CHARS)
        const extraction = summary.text ? summary : content
        if (!extraction || !extraction.text) continue
        addEvent({
          kind: 'reasoning',
          ts,
          baseId: asString(payload.id) ?? ordinalBaseId,
          title: 'Reasoning',
          text: displayText(extraction),
          role: 'assistant',
          truncated: extraction.truncated || undefined,
        })
        continue
      }

      // Other response items (agent_message, additional_tools, ...) are not
      // part of the user-visible transcript contract.
    }
  } finally {
    lines.close()
    stream.destroy()
  }

  // A file with neither session_meta nor recognized events is not a usable
  // rollout (for example a truncated or foreign file).
  if (validRecords === 0 || (!hasSessionMeta && eventCount === 0)) return null

  const id = state.id ?? uuidFromFileName(file.name)
  if (!id) return null

  const cwd = state.cwd ?? fallbackCwd
  const createdAt =
    state.createdAt ??
    firstRecordTs ??
    (file.birthtimeMs > 0 ? new Date(file.birthtimeMs).toISOString() : null)
  const updatedAt = new Date(file.mtimeMs).toISOString()

  const title = userTitleSource
    ? truncateDisplay(userTitleSource, MAX_TITLE_CHARS)
    : cwd
      ? truncateDisplay(lastPathSegment(cwd) ?? 'Codex session', MAX_TITLE_CHARS)
      : 'Codex session'
  const preview = userTitleSource
    ? truncateDisplay(userTitleSource, MAX_PREVIEW_CHARS)
    : (assistantPreview ?? '')

  const summary: SessionSummary = {
    id,
    platformId: platform.id,
    title,
    createdAt,
    updatedAt,
    cwd,
    messageCount,
    toolCount,
    eventCount,
    preview,
    sourcePath: file.path,
    parentSessionId: state.parentSessionId,
    agentName: state.agentName,
  }

  return {
    summary,
    events,
    eventCount,
    truncated: eventCount > maxEvents,
    sourceIncomplete,
  }
}

async function readSessionMetaId(file: RolloutFile): Promise<string | null> {
  const stream = createReadStream(file.path, { encoding: 'utf8', highWaterMark: 32 * 1024 })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  let seen = 0
  try {
    for await (const rawLine of lines) {
      seen += 1
      if (seen > 80) break
      if (!rawLine.trim()) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(rawLine)
      } catch {
        continue
      }
      if (!isObject(parsed) || parsed.type !== 'session_meta') continue
      if (!isObject(parsed.payload)) continue
      const id = asString(parsed.payload.id)
      if (id) return id
    }
  } finally {
    lines.close()
    stream.destroy()
  }
  return null
}

async function findRolloutFile(files: RolloutFile[], sessionId: string): Promise<RolloutFile | null> {
  const wanted = sessionId.trim().toLowerCase()
  if (!wanted) return null

  // Rollout filenames end with the session UUID, which makes the common case a
  // pure directory-scan lookup.
  const byFileName = files.find((file) => uuidFromFileName(file.name)?.toLowerCase() === wanted)
  if (byFileName) return byFileName

  // Older/custom installs may use an id that is not the filename UUID. Fall
  // back to reading the leading session_meta record from each rollout.
  for (const file of files) {
    try {
      const id = await readSessionMetaId(file)
      if (id && id.toLowerCase() === wanted) return file
    } catch {
      // Skip unreadable files and keep looking.
    }
  }
  return null
}

async function listSessions(
  platform: PlatformInfo,
  _agenthubHome: string,
  limit?: number,
  offset?: number,
): Promise<SessionSummary[]> {
  const wanted = normalizeLimit(limit)
  if (wanted === 0) return []
  const skip = normalizeOffset(offset)

  const root = resolveHome(platform)
  if (!root) return []

  let files: RolloutFile[]
  try {
    files = await listRolloutFiles(root)
  } catch {
    return []
  }

  const sessions: SessionSummary[] = []
  const seenIds = new Set<string>()
  let matched = 0
  for (const file of files) {
    if (sessions.length >= wanted) break
    try {
      const result = await analyzeRollout(file, platform, { buildEvents: false })
      if (!result) continue
      if (seenIds.has(result.summary.id)) continue
      seenIds.add(result.summary.id)
      if (matched < skip) { matched += 1; continue }
      sessions.push(result.summary)
    } catch {
      // A single corrupt or concurrently-removed rollout is skipped.
    }
  }
  return sessions
}

async function getSession(
  platform: PlatformInfo,
  sessionId: string,
  _agenthubHome: string,
): Promise<SessionDetail> {
  if (!sessionId || !sessionId.trim()) throw new SessionNotFoundError()

  const root = resolveHome(platform)
  if (!root) throw new SessionNotFoundError()

  let files: RolloutFile[]
  try {
    files = await listRolloutFiles(root)
  } catch {
    throw new SessionNotFoundError()
  }

  let file: RolloutFile | null = null
  try {
    file = await findRolloutFile(files, sessionId)
  } catch {
    file = null
  }
  if (!file) throw new SessionNotFoundError()

  let result: AnalyzeResult | null
  try {
    result = await analyzeRollout(file, platform, { buildEvents: true })
  } catch {
    throw new SessionNotFoundError()
  }
  if (!result) throw new SessionNotFoundError()

  return {
    session: result.summary,
    platformName: platform.name?.trim() || 'Codex',
    events: result.events,
    truncated: result.truncated,
    sourceIncomplete: result.sourceIncomplete,
    source: 'raw',
  }
}

export const codexProvider: SessionProvider = {
  listSessions,
  getSession,
}
