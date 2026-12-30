import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type {
  PlatformInfo,
  SessionDetail,
  SessionSummary,
  TranscriptEvent,
} from '../../shared/types.js'
import { SessionNotFoundError } from './types.js'
import type { SessionProvider } from './types.js'

/**
 * WorkBuddy session provider.
 *
 * Raw data source: JSONL files under <platform.home>/projects (recursively).
 * The files are read as
 * streams; only bounded, normalized transcript slices are kept in memory.
 */

const DEFAULT_LIST_LIMIT = 80
const MAX_LIST_LIMIT = 5000
const MAX_EVENTS = 4000
const MAX_EVENT_TEXT = 8000
const MAX_TOOL_NAME = 160
const MAX_TOOL_CALL_ID = 160
const MAX_TITLE_LENGTH = 80
const MAX_PREVIEW_LENGTH = 200

interface WorkBuddyFile {
  path: string
  birthtimeMs: number
  mtimeMs: number
}

interface SessionFileData {
  sessionId: string | null
  firstUserText: string | null
  messageCount: number
  toolCount: number
  eventCount: number
  firstTs: string | null
  cwd: string | null
  agentName: string | null
  parentSessionId: string | null
  validRecords: number
  events: TranscriptEvent[]
  eventsTruncated: boolean
}

/**
 * WorkBuddy wraps context, reminders and runtime metadata in XML-ish blocks.
 * These are not typed by the user. Removing the whole block (including nested
 * wrappers) prevents a huge system-reminder from becoming a session title or a
 * transcript event.
 */
const NOISE_TAGS: ReadonlySet<string> = new Set([
  'analysis',
  'attached_files',
  'active_document',
  'automation_system_reminder',
  'available_skills',
  'cb_summary',
  'command-args',
  'command-message',
  'command-name',
  'compacted-summary',
  'connector-status',
  'conversation_history_summary',
  'craft_mode',
  'current_time',
  'environment',
  'environment_context',
  'environment_details',
  'env',
  'fresh',
  'goal_complete',
  'goal_round',
  'identity_context',
  'ide_opened_file',
  'ide_selection',
  'image_local_path',
  'local-command-caveat',
  'local-command-stderr',
  'local-command-stdout',
  'memory',
  'memory_and_skills_reminder',
  'memory_index',
  'memory_system',
  'panel_tabs',
  'previous_assistant_message',
  'previous_tool_call',
  'previous_tool_result',
  'previous_user_message',
  'product_identity',
  'project-file-rules',
  'project-tool-routing',
  'project_context',
  'project_layout',
  'system-reminder',
  'task-id',
  'task-notification',
  'tdrive-root',
  'team-project-context',
  'tencent_docs_editor_context',
  'tencent_docs_selection',
  'tool-use-id',
  'tool_use_id',
  'user_info',
  'user_instructions',
  'user_profile',
  'user_references',
  'workspace',
  'workspace_info',
  'zipstem',
])

/**
 * These tags wrap real content: <user_query> holds the human text and
 * <teammate-message> holds an Agent Teams message delivered in the user role.
 * They are transparent, so their inner text is kept.
 */
const TRANSPARENT_TAGS: ReadonlySet<string> = new Set(['user_query', 'teammate-message'])

/**
 * Best-effort masking of high-confidence credential material before anything is
 * shown in the console. The provider never writes this data back.
 */
const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[redacted private key]',
  },
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1[redacted]',
  },
  {
    pattern: /\b(password|passwd|pwd)\b(\s*[:=]\s*)(["']?)([^\s"'% ,;]{3,})\3/gi,
    replacement: '$1$2$3[redacted]$3',
  },
  {
    pattern:
      /\b([A-Za-z0-9_.-]*(?:secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*)(\s*[:=]\s*)(["']?)([A-Za-z0-9_+/=.@-]{12,})\3/gi,
    replacement: '$1$2$3[redacted]$3',
  },
  {
    pattern: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[redacted key]',
  },
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    replacement: '[redacted token]',
  },
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: '[redacted token]',
  },
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: '[redacted key]',
  },
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function str(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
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
    return toIsoFromMs(Math.abs(value) >= 1e11 ? value : value * 1000)
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric)) {
      return toIsoFromMs(Math.abs(numeric) >= 1e11 ? numeric : numeric * 1000)
    }
  }
  const ms = Date.parse(trimmed)
  if (Number.isNaN(ms)) return null
  return new Date(ms).toISOString()
}

function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  if (max <= 0) return { text: '', truncated: text.length > 0 }
  if (text.length <= max) return { text, truncated: false }
  // Count code points so truncation never splits a surrogate pair.
  const codePoints = Array.from(text)
  if (codePoints.length <= max) return { text, truncated: false }
  return { text: codePoints.slice(0, max).join('') + '…', truncated: true }
}

function redactSecrets(text: string): string {
  let result = text
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement)
  }
  return result
}

function toSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function lastPathSegment(value: string): string | null {
  const parts = value.split(/[\\/]+/).filter((part) => part.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : null
}

/**
 * Remove known WorkBuddy/DSH context wrappers from a user block. A small stack
 * handles nested wrappers. Everything inside a noise element is discarded;
 * <user_query> tags are transparent so their content survives.
 */
function stripInjected(raw: string): string {
  const tagPattern = /<(\/?)([A-Za-z][A-Za-z0-9_:-]{1,60})(?:\s[^<>]*?)?\/?>/g
  const stack: string[] = []
  let output = ''
  let last = 0
  let match: RegExpExecArray | null
  while ((match = tagPattern.exec(raw)) !== null) {
    const closing = match[1] === '/'
    const name = match[2].toLowerCase()
    if (!NOISE_TAGS.has(name) && !TRANSPARENT_TAGS.has(name)) continue

    if (stack.length === 0) output += raw.slice(last, match.index)

    if (NOISE_TAGS.has(name)) {
      if (!closing) {
        if (!/\/\s*>$/.test(match[0])) stack.push(name)
      } else {
        const openIndex = stack.lastIndexOf(name)
        if (openIndex >= 0) stack.length = openIndex
      }
    }

    last = tagPattern.lastIndex
  }
  if (stack.length === 0) output += raw.slice(last)
  return output
}

function cleanUserBlock(raw: string): string {
  return stripInjected(raw.replace(/\r\n?/g, '\n'))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function blockType(block: Record<string, unknown>): string {
  return typeof block.type === 'string' ? block.type.toLowerCase() : ''
}

function blockText(block: Record<string, unknown>): string {
  const direct = str(block.text) ?? str(block.thinking) ?? str(block.content)
  if (direct !== null) return direct
  if (block.text !== undefined) return coerceText(block.text)
  if (block.thinking !== undefined) return coerceText(block.thinking)
  if (block.content !== undefined) return coerceText(block.content)
  return ''
}

function contentBlocks(content: unknown): unknown[] {
  if (Array.isArray(content)) return content
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (isRecord(content)) return [content]
  return []
}

function collectUserText(content: unknown): { title: string | null; text: string } {
  const parts: string[] = []
  let images = 0
  for (const block of contentBlocks(content)) {
    if (typeof block === 'string') {
      const cleaned = cleanUserBlock(block)
      if (cleaned) parts.push(cleaned)
      continue
    }
    if (!isRecord(block)) continue
    const type = blockType(block)
    if (type === 'input_text' || type === 'text' || type === 'user_query') {
      const cleaned = cleanUserBlock(blockText(block))
      if (cleaned) parts.push(cleaned)
    } else if (
      type === 'input_image' ||
      type === 'image' ||
      type === 'image_blob_ref' ||
      type === 'image_url'
    ) {
      images += 1
    }
  }
  const title = parts.length > 0 ? toSingleLine(parts.join('\n')) : null
  if (images > 0) parts.push(images === 1 ? '[image]' : '[' + images + ' images]')
  return { title: title || null, text: parts.join('\n\n') }
}

function collectAssistantText(content: unknown): string {
  const parts: string[] = []
  for (const block of contentBlocks(content)) {
    if (typeof block === 'string') {
      if (block.trim()) parts.push(block)
      continue
    }
    if (!isRecord(block)) continue
    const type = blockType(block)
    if (
      type === 'output_text' ||
      type === 'input_text' ||
      type === 'text' ||
      type === 'reasoning_text'
    ) {
      const text = blockText(block)
      if (text.trim()) parts.push(text)
    }
  }
  return parts.join('\n\n').trim()
}

function collectReasoningText(obj: Record<string, unknown>): string {
  for (const key of ['rawContent', 'content']) {
    const parts: string[] = []
    for (const block of contentBlocks(obj[key])) {
      if (typeof block === 'string') {
        if (block.trim()) parts.push(block)
        continue
      }
      if (!isRecord(block)) continue
      const type = blockType(block)
      if (
        type === 'reasoning_text' ||
        type === 'thinking' ||
        type === 'text' ||
        type === 'input_text' ||
        type === 'output_text' ||
        type === 'summary_text'
      ) {
        const text = blockText(block)
        if (text.trim()) parts.push(text)
      }
    }
    const joined = parts.join('\n\n').trim()
    if (joined) return joined
  }
  return ''
}

function stringifyValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function outputToText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(outputToText).filter(Boolean).join('\n')
  if (isRecord(value)) {
    if (typeof value.text === 'string') return value.text
    if (value.content !== undefined) return outputToText(value.content)
    if (value.output !== undefined) return outputToText(value.output)
    return stringifyValue(value)
  }
  return stringifyValue(value)
}

function fileSessionId(filePath: string): string {
  const name = basename(filePath)
  const base = name.toLowerCase().endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : name
  const uuid = base.match(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/)
  return uuid ? uuid[0] : base
}

function projectSlug(projectsRoot: string, filePath: string): string | null {
  const rel = relative(projectsRoot, filePath)
  if (!rel || rel.startsWith('..')) return null
  const first = rel.split(/[\\/]+/).filter(Boolean)[0]
  return first ?? null
}

function inferCwdFromProjectSlug(slug: string): string | null {
  const drive = /^([A-Za-z])-(.+)$/.exec(slug)
  if (drive) {
    return drive[1].toUpperCase() + ':\\' + drive[2].split('-').filter(Boolean).join('\\')
  }
  return slug || null
}

function inferParentSessionId(projectsRoot: string, filePath: string): string | null {
  const rel = relative(projectsRoot, filePath)
  if (!rel || rel.startsWith('..')) return null
  const parts = rel.split(/[\\/]+/).filter(Boolean)
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    if (parts[i].toLowerCase() === 'subagents' && i >= 2) return parts[i - 1]
  }
  return null
}

function normalizeRole(record: Record<string, unknown>): string {
  const message = isRecord(record.message) ? record.message : null
  return (str(record.role) ?? str(message?.role) ?? '').toLowerCase()
}

function recordAgentName(record: Record<string, unknown>): string | null {
  const provider = isRecord(record.providerData) ? record.providerData : null
  return str(provider?.agent) ?? str(record.agent) ?? str(record.agentName) ?? null
}

async function collectWorkBuddyFiles(root: string): Promise<WorkBuddyFile[]> {
  const files: WorkBuddyFile[] = []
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
          files.push({ path: full, birthtimeMs: info.birthtimeMs, mtimeMs: info.mtimeMs })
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

function parseJsonLine(line: string): Record<string, unknown> | null {
  const cleaned = line.replace(/^\uFEFF/, '').trim()
  if (!cleaned) return null
  try {
    const value: unknown = JSON.parse(cleaned)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

async function readSessionIdHint(filePath: string): Promise<string | null> {
  const stream = createReadStream(filePath, { encoding: 'utf8' })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of reader) {
      const record = parseJsonLine(line)
      if (!record) continue
      if (record.type === 'session-meta') {
        const sessionId = str(record.sessionId)
        if (sessionId) return sessionId
      }
    }
  } finally {
    reader.close()
    stream.destroy()
  }
  return null
}

async function parseSessionFile(
  file: WorkBuddyFile,
  projectsRoot: string,
  options: { collectEvents: boolean },
): Promise<SessionFileData | null> {
  const fallbackId = fileSessionId(file.path)
  const mtimeIso = toIsoFromMs(file.mtimeMs) ?? new Date().toISOString()
  let sessionIdFromMeta: string | null = null
  let firstUserText: string | null = null
  let firstTs: string | null = null
  let cwd: string | null = null
  let agentName: string | null = null
  let agentRuntime: string | null = null
  let explicitParentSessionId: string | null = null
  let messageCount = 0
  let eventCount = 0
  let toolCount = 0
  let validRecords = 0
  let hasSessionMeta = false
  let lineNumber = 0
  let eventsTruncated = false
  let streamError: Error | null = null
  const events: TranscriptEvent[] = []
  const usedEventIds = new Set<string>()
  const toolNamesByCallId = new Map<string, string>()

  const recordEvent = (event: TranscriptEvent): void => {
    eventCount += 1
    if (event.kind === 'user' || event.kind === 'assistant') messageCount += 1
    if (event.kind === 'tool_call') toolCount += 1
    if (options.collectEvents) {
      if (events.length < MAX_EVENTS) events.push(event)
      else eventsTruncated = true
    }
  }

  const stream = createReadStream(file.path, { encoding: 'utf8' })
  stream.on('error', (error) => {
    streamError = error
  })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of reader) {
      lineNumber += 1
      const record = parseJsonLine(line)
      if (!record) continue
      validRecords += 1

      const type = str(record.type)?.toLowerCase() ?? ''
      const recordTs = toIsoTimestamp(record.timestamp)
      if (recordTs && (!firstTs || recordTs < firstTs)) firstTs = recordTs
      const eventTs = recordTs ?? mtimeIso

      const recordCwd = str(record.cwd) ?? str(record.workspace)
      if (!cwd && recordCwd) cwd = recordCwd
      if (!agentName) agentName = recordAgentName(record)
      const recordParent = str(record.parentSessionId)
      if (!explicitParentSessionId && recordParent) explicitParentSessionId = recordParent

      let eventIndex = 0
      const baseEventId = str(record.id)
      const rawBaseId = baseEventId ?? fallbackId + ':line-' + lineNumber
      const nextEventId = (): string => {
        let candidate = rawBaseId
        let suffix = 1
        while (usedEventIds.has(candidate)) candidate = rawBaseId + ':' + suffix++
        if (eventIndex > 0) candidate += ':' + eventIndex
        eventIndex += 1
        usedEventIds.add(candidate)
        return candidate
      }

      if (type === 'session-meta') {
        hasSessionMeta = true
        if (!sessionIdFromMeta) sessionIdFromMeta = str(record.sessionId)
        const meta = isRecord(record.meta) ? record.meta : null
        if (!agentRuntime) agentRuntime = str(meta?.['codebuddy.ai/agentRuntime'])
        const metaParent = str(meta?.parentSessionId)
        if (!explicitParentSessionId && metaParent) explicitParentSessionId = metaParent
        continue
      }

      if (type === 'message') {
        const role = normalizeRole(record)
        const message = isRecord(record.message) ? record.message : null
        const content = record.content !== undefined ? record.content : message?.content
        if (role === 'user') {
          const { title, text } = collectUserText(content)
          if (title) {
            const titleText = truncateText(toSingleLine(redactSecrets(title)), MAX_TITLE_LENGTH)
            if (!firstUserText) firstUserText = titleText.text
          }
          if (text) {
            const rendered = truncateText(redactSecrets(text), MAX_EVENT_TEXT)
            const event: TranscriptEvent = {
              id: nextEventId(),
              ts: eventTs,
              kind: 'user',
              role: 'user',
              text: rendered.text,
            }
            if (rendered.truncated) event.truncated = true
            recordEvent(event)
          }
          continue
        }
        if (role === 'assistant') {
          const text = collectAssistantText(content)
          if (!text) continue
          const rendered = truncateText(redactSecrets(text), MAX_EVENT_TEXT)
          const event: TranscriptEvent = {
            id: nextEventId(),
            ts: eventTs,
            kind: 'assistant',
            role: 'assistant',
            text: rendered.text,
          }
          const status = str(record.status)
          if (status && status !== 'completed') event.title = 'Assistant (' + status + ')'
          if (rendered.truncated) event.truncated = true
          recordEvent(event)
          continue
        }
        if (role === 'system' || role === 'developer') {
          const text = collectAssistantText(content)
          if (!text) continue
          const rendered = truncateText(redactSecrets(text), MAX_EVENT_TEXT)
          const event: TranscriptEvent = {
            id: nextEventId(),
            ts: eventTs,
            kind: 'system',
            role: 'system',
            text: rendered.text,
          }
          if (rendered.truncated) event.truncated = true
          recordEvent(event)
        }
        continue
      }

      if (type === 'reasoning') {
        const text = collectReasoningText(record)
        if (!text) continue
        const rendered = truncateText(redactSecrets(text), MAX_EVENT_TEXT)
        const event: TranscriptEvent = {
          id: nextEventId(),
          ts: eventTs,
          kind: 'reasoning',
          title: 'Reasoning',
          role: 'assistant',
          text: rendered.text,
        }
        if (rendered.truncated) event.truncated = true
        recordEvent(event)
        continue
      }

      if (type === 'function_call' || type === 'tool_call') {
        const rawName = str(record.name) ?? str(record.toolName)
        const rawCallId = str(record.callId) ?? str(record.toolCallId) ?? str(record.id)
        const provider = isRecord(record.providerData) ? record.providerData : null
        const rawArgs = record.arguments !== undefined
          ? stringifyValue(record.arguments)
          : record.input !== undefined
            ? stringifyValue(record.input)
            : str(provider?.argumentsDisplayText) ?? ''
        const name = rawName ? truncateText(redactSecrets(rawName), MAX_TOOL_NAME) : null
        const callId = rawCallId ? truncateText(redactSecrets(rawCallId), MAX_TOOL_CALL_ID) : null
        const args = truncateText(redactSecrets(rawArgs), MAX_EVENT_TEXT)
        if (rawCallId && rawName) toolNamesByCallId.set(rawCallId, rawName)
        const status = str(record.status)
        const event: TranscriptEvent = {
          id: nextEventId(),
          ts: eventTs,
          kind: 'tool_call',
          role: 'assistant',
          text: args.text,
        }
        if (status && status !== 'completed') event.title = 'Tool call (' + status + ')'
        if (name?.text) event.toolName = name.text
        if (callId?.text) event.toolCallId = callId.text
        if (args.truncated || name?.truncated || callId?.truncated) event.truncated = true
        recordEvent(event)
        continue
      }

      if (type === 'function_call_result' || type === 'tool_result') {
        const rawCallId = str(record.callId) ?? str(record.toolCallId) ?? str(record.id)
        const mappedName = rawCallId ? toolNamesByCallId.get(rawCallId) ?? null : null
        const rawName = str(record.name) ?? str(record.toolName) ?? mappedName
        const rawOutput = record.output !== undefined
          ? outputToText(record.output)
          : record.content !== undefined
            ? outputToText(record.content)
            : ''
        const name = rawName ? truncateText(redactSecrets(rawName), MAX_TOOL_NAME) : null
        const callId = rawCallId ? truncateText(redactSecrets(rawCallId), MAX_TOOL_CALL_ID) : null
        const rendered = truncateText(redactSecrets(rawOutput), MAX_EVENT_TEXT)
        const status = str(record.status)
        const event: TranscriptEvent = {
          id: nextEventId(),
          ts: eventTs,
          kind: 'tool_result',
          role: 'tool',
          text: rendered.text,
        }
        if (status && status !== 'completed') event.title = 'Tool result (' + status + ')'
        if (name?.text) event.toolName = name.text
        if (callId?.text) event.toolCallId = callId.text
        if (rendered.truncated || name?.truncated || callId?.truncated) event.truncated = true
        recordEvent(event)
        continue
      }

      if (type === 'acp-terminal-state') {
        const provider = isRecord(record.providerData) ? record.providerData : null
        const lines: string[] = []
        const stopReason = str(record.stopReason)
        const finishReason = str(provider?.finishReason)
        if (stopReason) lines.push('stopReason: ' + stopReason)
        if (finishReason) lines.push('finishReason: ' + finishReason)
        if (record.error !== undefined && record.error !== null && record.error !== '') {
          lines.push('error: ' + coerceText(record.error))
        }
        const text = truncateText(
          redactSecrets(lines.length > 0 ? lines.join('\n') : 'Turn status updated'),
          MAX_EVENT_TEXT,
        )
        const event: TranscriptEvent = {
          id: nextEventId(),
          ts: eventTs,
          kind: 'status',
          title: 'Turn status',
          role: 'system',
          text: text.text,
        }
        if (text.truncated) event.truncated = true
        recordEvent(event)
        continue
      }

      if (type === 'turn-metrics') {
        const parts: string[] = []
        const taskStatus = str(record.taskStatus)
        const source = str(record.source)
        if (taskStatus) parts.push('taskStatus: ' + taskStatus)
        if (source) parts.push('source: ' + source)
        if (typeof record.durationMs === 'number') parts.push('durationMs: ' + record.durationMs)
        if (typeof record.tokenDelta === 'number') parts.push('tokenDelta: ' + record.tokenDelta)
        const rendered = truncateText(
          redactSecrets(parts.length > 0 ? parts.join('\n') : 'Task metrics updated'),
          MAX_EVENT_TEXT,
        )
        const event: TranscriptEvent = {
          id: nextEventId(),
          ts: eventTs,
          kind: 'status',
          title: 'Task status',
          role: 'system',
          text: rendered.text,
        }
        if (rendered.truncated) event.truncated = true
        recordEvent(event)
        continue
      }

      if (type === 'status' || type === 'session-status') {
        const raw = str(record.text) ?? str(record.message) ?? str(record.status) ?? str(record.state)
        const rendered = truncateText(redactSecrets(raw ?? 'Status updated'), MAX_EVENT_TEXT)
        const event: TranscriptEvent = {
          id: nextEventId(),
          ts: eventTs,
          kind: 'status',
          title: str(record.title) ?? 'Status',
          role: 'system',
          text: rendered.text,
        }
        if (rendered.truncated) event.truncated = true
        recordEvent(event)
      }
      // file-history-snapshot, context-usage, model-usage, ai-title and other
      // bookkeeping records are intentionally skipped.
    }
  } finally {
    reader.close()
    stream.destroy()
  }

  if (streamError) return null
  if (validRecords === 0 || (!hasSessionMeta && eventCount === 0)) return null
  if (!agentName) agentName = agentRuntime

  return {
    sessionId: sessionIdFromMeta ?? fallbackId,
    firstUserText,
    messageCount,
    toolCount,
    eventCount,
    firstTs,
    cwd,
    agentName,
    parentSessionId: explicitParentSessionId ?? inferParentSessionId(projectsRoot, file.path),
    validRecords,
    events,
    eventsTruncated,
  }
}

function fileCreatedAtIso(file: WorkBuddyFile): string | null {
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
  file: WorkBuddyFile,
  platformId: string,
  projectsRoot: string,
  data: SessionFileData,
): SessionSummary {
  const slug = projectSlug(projectsRoot, file.path)
  const workspaceName = data.cwd ? lastPathSegment(data.cwd) : slug
  const fallbackTitle = workspaceName || 'WorkBuddy session'
  const title = data.firstUserText
    ? truncateText(data.firstUserText, MAX_TITLE_LENGTH).text
    : truncateText(fallbackTitle, MAX_TITLE_LENGTH).text
  const preview = data.firstUserText
    ? truncateText(data.firstUserText, MAX_PREVIEW_LENGTH).text
    : ''

  return {
    id: data.sessionId ?? fileSessionId(file.path),
    platformId,
    title,
    createdAt: data.firstTs ?? fileCreatedAtIso(file),
    updatedAt: toIsoFromMs(file.mtimeMs),
    cwd: data.cwd ?? (slug ? inferCwdFromProjectSlug(slug) : null),
    messageCount: data.messageCount,
    toolCount: data.toolCount,
    eventCount: data.eventCount,
    preview,
    sourcePath: file.path,
    parentSessionId: data.parentSessionId,
    agentName: data.agentName,
  }
}

function resolveLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_LIST_LIMIT
  const floored = Math.floor(limit)
  if (floored <= 0) return 0
  return Math.min(floored, MAX_LIST_LIMIT)
}

function resolveOffset(offset: number | undefined): number {
  if (typeof offset !== 'number' || !Number.isFinite(offset) || offset <= 0) return 0
  return Math.floor(offset)
}

function projectsRootFor(platform: PlatformInfo): string | null {
  const home = str(platform.home)
  if (!home) return null
  return resolve(home, 'projects')
}

export const workbuddyProvider: SessionProvider = {
  async listSessions(
    platform: PlatformInfo,
    _agenthubHome: string,
    limit?: number,
    offset?: number,
  ): Promise<SessionSummary[]> {
    const projectsRoot = projectsRootFor(platform)
    const max = resolveLimit(limit)
    if (!projectsRoot || max === 0) return []
    const skip = resolveOffset(offset)

    const files = await collectWorkBuddyFiles(projectsRoot)
    const sessions: SessionSummary[] = []
    const seen = new Set<string>()
    let matched = 0

    for (const file of files) {
      if (sessions.length >= max) break
      let data: SessionFileData | null
      try {
        data = await parseSessionFile(file, projectsRoot, { collectEvents: false })
      } catch {
        // One unreadable/corrupt file must not hide the other sessions.
        continue
      }
      if (!data) continue
      const summary = buildSummary(file, platform.id, projectsRoot, data)
      if (seen.has(summary.id)) continue
      seen.add(summary.id)
      if (matched < skip) { matched += 1; continue }
      sessions.push(summary)
    }
    return sessions
  },

  async getSession(
    platform: PlatformInfo,
    sessionId: string,
    _agenthubHome: string,
  ): Promise<SessionDetail> {
    const projectsRoot = projectsRootFor(platform)
    const id = str(sessionId)
    if (!projectsRoot || !id) throw new SessionNotFoundError()

    const files = await collectWorkBuddyFiles(projectsRoot)
    if (files.length === 0) throw new SessionNotFoundError()

    // WorkBuddy usually names files after the session UUID. Sub-agent files use
    // filenames like agent-<uuid>.jsonl and carry the real session id in a
    // session-meta record, so check both.
    let match = files.find((file) => fileSessionId(file.path) === id)
    if (!match) {
      for (const file of files) {
        try {
          const hint = await readSessionIdHint(file.path)
          if (hint === id) {
            match = file
            break
          }
        } catch {
          // Ignore unreadable files while looking for the requested session.
        }
      }
    }
    if (!match) throw new SessionNotFoundError()

    let data: SessionFileData | null
    try {
      data = await parseSessionFile(match, projectsRoot, { collectEvents: true })
    } catch {
      throw new SessionNotFoundError()
    }
    if (!data) throw new SessionNotFoundError()

    return {
      session: buildSummary(match, platform.id, projectsRoot, data),
      platformName: platform.name?.trim() || 'WorkBuddy',
      events: data.events,
      truncated: data.eventsTruncated,
      source: 'raw',
    }
  },
}
