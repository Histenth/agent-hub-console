'use strict'

// Read-only projection of DSH and Codex session stores. The actual conversation
// remains in the platform; this module only reads the normalised transcripts
// that the existing session providers expose. Sending is intentionally absent.

const fs = require('node:fs')
const path = require('node:path')

const bundledService = path.join(__dirname, '..', '..', 'dist', 'desktop', 'session-service.cjs')
let servicePromise = null
let readerRegistered = false
const MAX_MESSAGES = 80
const MAX_MESSAGE_CHARS = 8000

function loadSessionService() {
  if (!servicePromise) {
    servicePromise = Promise.resolve().then(() => {
      if (fs.existsSync(bundledService)) return require(bundledService)
      if (!readerRegistered) {
        // tsx is already a dev dependency of this repository. Registering it
        // once keeps the existing TypeScript providers as the single source of
        // truth for DSH/Codex parsing instead of duplicating their formats.
        const tsx = require('tsx/cjs/api')
        if (typeof tsx.register === 'function') tsx.register()
        readerRegistered = true
      }
      return require(path.join(__dirname, '..', 'server', 'sessions', 'service.ts'))
    })
  }
  return servicePromise
}

function cleanTitle(value) {
  return String(value || '').replace(/\s+/g, ' ').trim()
}

function windowTitleStem(value, platformName) {
  let title = cleanTitle(value)
  const suffixes = [platformName, 'DeepSeek Harness', 'Codex', 'ChatGPT', 'WorkBuddy']
    .filter(Boolean)
    .map(value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  for (const suffix of suffixes) {
    const expression = new RegExp('\\s+[—–-]\\s+' + suffix + '(?:\\s+.*)?$', 'i')
    title = title.replace(expression, '')
  }
  return title.trim()
}

function pickSession(sessions, preferredTitle, platformName, requestedId) {
  if (requestedId) {
    const requested = sessions.find(session => session.id === requestedId)
    if (requested) return { session: requested, matchedBy: 'selected' }
    return { error: '找不到所选会话，可能已被删除或尚未刷新' }
  }
  const wanted = windowTitleStem(preferredTitle, platformName).toLowerCase()
  if (!wanted) return { error: '请选择要查看的会话' }
  // Exact title only. A prefix or the most-recent session may be a different
  // conversation and must never be silently shown as this window's history.
  const exact = sessions.find(session => cleanTitle(session.title).toLowerCase() === wanted)
  if (exact) return { session: exact, matchedBy: 'title' }
  return { error: '找不到与当前窗口标题匹配的会话，请选择要查看的会话' }
}

function toSessionSummary(session) {
  return {
    id: session.id,
    title: session.title,
    updatedAt: session.updatedAt,
    eventCount: session.eventCount,
  }
}

function transcribe(session, detail, sessions, matchedBy, options = {}) {
  const events = Array.isArray(detail && detail.events) ? detail.events : []
  const maxMessages = Number.isFinite(Number(options.maxMessages)) ? Math.max(1, Math.floor(Number(options.maxMessages))) : MAX_MESSAGES
  const maxMessageChars = Number.isFinite(Number(options.maxMessageChars)) ? Math.max(1, Math.floor(Number(options.maxMessageChars))) : MAX_MESSAGE_CHARS
  const messages = []
  for (const event of events) {
    if (!event || (event.kind !== 'user' && event.kind !== 'assistant')) continue
    const fullText = String(event.text || '').trim()
    if (!fullText) continue
    const text = fullText.length > maxMessageChars ? fullText.slice(0, maxMessageChars) : fullText
    messages.push({
      id: String(event.id || ('event-' + messages.length)),
      role: event.kind === 'assistant' ? 'assistant' : 'user',
      text,
      createdAt: event.ts ? String(event.ts) : null,
      status: event.title ? String(event.title).slice(0, 120) : undefined,
      truncated: Boolean(event.truncated) || text.length !== fullText.length,
    })
  }
  const recent = messages.slice(-maxMessages)
  return {
    ok: true,
    readOnly: true,
    source: 'session',
    hasInput: false,
    busy: false,
    title: session.title,
    sessionId: session.id,
    session: toSessionSummary(session),
    sessions: sessions.slice(0, 30).map(toSessionSummary),
    matchedBy,
    messages: recent,
    totalMessages: messages.length,
    omittedMessages: Math.max(0, messages.length - recent.length),
    sourceTruncated: Boolean(detail && detail.truncated),
    sourceIncomplete: Boolean(detail && detail.sourceIncomplete),
    hasTruncatedMessages: recent.some(message => message.truncated),
  }
}

async function readSessionConversation(platformId, options = {}) {
  if (platformId !== 'dsh' && platformId !== 'codex') {
    return { ok: false, error: '该平台的会话读取适配器尚未接入' }
  }
  try {
    const service = options.service || await loadSessionService()
    const sessions = await service.listSessions({ platformId, limit: 40 })
    const recent = Array.isArray(sessions) ? sessions : []
    if (recent.length === 0 && !options.sessionId) {
      return { ok: false, readOnly: true, error: '没有找到可读取的平台会话记录' }
    }
    let picked
    let detail = null
    const requestedId = typeof options.sessionId === 'string' && options.sessionId ? options.sessionId : null
    const recentMatch = requestedId ? recent.find(session => session.id === requestedId) : null
    if (requestedId && !recentMatch) {
      // Older sessions are outside the recent window; resolve the requested id
      // directly instead of reporting an existing transcript as missing.
      try { detail = await service.getSessionDetail(platformId, requestedId) } catch { detail = null }
      const resolved = detail && detail.session
      if (!resolved || !resolved.id || String(resolved.id) !== requestedId) {
        return { ok: false, readOnly: true, error: '找不到所选会话，可能已被删除或尚未刷新' }
      }
      picked = { session: resolved, matchedBy: 'selected' }
    } else {
      picked = pickSession(recent, options.preferredTitle, platformId === 'dsh' ? 'DeepSeek Harness' : 'Codex', requestedId)
      if (picked.error) return { ok: false, readOnly: true, error: picked.error }
    }
    const session = picked.session
    if (!detail) detail = await service.getSessionDetail(platformId, session.id)
    if (detail && detail.source === 'journal') return { ok: false, readOnly: true, error: '该会话只有 AgentHub 本地 journal 记录，没有可用的平台原生记录；不能作为平台会话回顾' }
    if (!detail?.session?.id || String(detail.session.id) !== String(session.id)) {
      return { ok: false, readOnly: true, error: '平台返回的会话与请求不一致' }
    }
    const listed = recent.some(item => item.id === session.id) ? recent : [session, ...recent]
    return transcribe(session, detail, listed, picked.matchedBy, options)
  } catch (error) {
    return { ok: false, readOnly: true, error: error && error.message ? error.message : '无法读取平台会话' }
  }
}

function normalizeProjectPath(value) {
  return String(value || '').replace(/\//g, '\\').replace(/\\+$/g, '').toLowerCase()
}

function toProjectSessionSummary(session, platformId) {
  return {
    id: session.id,
    platformId,
    title: session.title || '',
    createdAt: session.createdAt || null,
    updatedAt: session.updatedAt || null,
    cwd: session.cwd || null,
    messageCount: Number(session.messageCount) || 0,
    toolCount: Number(session.toolCount) || 0,
    eventCount: Number(session.eventCount) || 0,
    preview: cleanTitle(session.preview || '').slice(0, 360),
  }
}

/**
 * Project review lists only DSH/Codex sessions whose cwd is this project.
 * WorkBuddy keeps its conversations inside the WorkBuddy account and is not
 * mirrored here.
 */
async function listProjectSessions(projectRoot, options = {}) {
  if (!projectRoot) return []
  const wanted = normalizeProjectPath(projectRoot)
  const service = options.service || await loadSessionService()
  const want = Math.max(1, Math.min(60, Number(options.limit) || 20))
  const pageSize = 200
  const results = []
  const seen = new Set()
  for (const platformId of ['dsh', 'codex']) {
    try {
      let offset = 0
      let matched = 0
      while (offset < 5000 && matched < want) {
        const sessions = await service.listSessions({ platformId, limit: pageSize, offset })
        if (!Array.isArray(sessions) || sessions.length === 0) break
        for (const session of sessions) {
          const key = platformId + ':' + session.id
          if (seen.has(key)) continue
          seen.add(key)
          if (!session.cwd || normalizeProjectPath(session.cwd) !== wanted) continue
          if ((Number(session.messageCount) || 0) <= 0) continue
          results.push(toProjectSessionSummary(session, platformId))
          matched += 1
          if (matched >= want) break
        }
        if (sessions.length < pageSize) break
        offset += sessions.length
      }
    } catch {}
  }
  results.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  return results.slice(0, want)
}

async function readProjectSession(projectRoot, platformId, sessionId, options = {}) {
  if (platformId !== 'dsh' && platformId !== 'codex') return { ok: false, readOnly: true, error: '该平台暂不支持项目会话回顾' }
  const wanted = normalizeProjectPath(projectRoot)
  const service = options.service || await loadSessionService()
  // Resolve the requested transcript directly. Looking it up through the most
  // recent 200 sessions would silently misreport older project sessions as missing.
  let detail
  try { detail = await service.getSessionDetail(platformId, sessionId) }
  catch (error) { return { ok: false, readOnly: true, error: error && error.message ? error.message : '找不到该会话' } }
  if (detail && detail.source === 'journal') return { ok: false, readOnly: true, error: '该会话只有 AgentHub 本地 journal 记录，没有可用的平台原生记录；不能作为项目会话回顾或缓存重建来源' }
  const session = detail && detail.session
  if (!session || !session.id) return { ok: false, readOnly: true, error: '找不到该会话' }
  const returnedId = String(session.id)
  const requestedId = String(sessionId)
  const exactId = returnedId === requestedId
  const prefixId = requestedId.length >= 8 && returnedId.startsWith(requestedId)
  if (!exactId && !prefixId) return { ok: false, readOnly: true, error: '平台返回的会话与请求不一致' }
  if (!session.cwd || normalizeProjectPath(session.cwd) !== wanted) return { ok: false, readOnly: true, error: '该会话不属于当前项目' }
  return { ...transcribe(session, detail, [session], 'selected', options), platformId }
}

module.exports = { readSessionConversation, listProjectSessions, readProjectSession, transcribe }
