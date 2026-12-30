'use strict'
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const archive = require('./platform-archive.cjs')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let servicePromise = null

async function loadSessionService(options = {}) {
  if (options.service) return options.service
  if (!servicePromise) {
    servicePromise = Promise.resolve().then(() => {
      const bundled = path.join(__dirname, '..', '..', 'dist', 'desktop', 'session-service.cjs')
      if (fs.existsSync(bundled)) return require(bundled)
      const tsx = require('tsx/cjs/api')
      if (typeof tsx.register === 'function') tsx.register()
      return require(path.join(__dirname, '..', 'server', 'sessions', 'service.ts'))
    })
  }
  return servicePromise
}

function signatureFor(session) {
  return { updatedAt: session.updatedAt || null, eventCount: Number(session.eventCount) || 0, messageCount: Number(session.messageCount) || 0, toolCount: Number(session.toolCount) || 0, source: archive.statSignature(session.sourcePath) }
}

// Matches the session service scan cap (MAX_SCAN); pages beyond it do not exist.
const ARCHIVE_SCAN_LIMIT = 5000

async function archiveProviderPlatforms(service, home, selected, options, conversationLinks) {
  const summary = []
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 500))
  const startOffset = Math.max(0, Math.floor(Number(options.offset) || 0))
  const force = options.force === true
  const dryRun = options.dryRun === true
  const maxEventText = Math.max(500, Number(options.maxEventText) || 8000)
  for (const platformId of ['dsh', 'codex', 'workbuddy']) {
    if (!selected.has(platformId)) continue
    const stat = { platform: platformId, adapter: platformId, total: 0, archived: 0, skipped: 0, failed: 0, errors: [] }
    const started = Date.now()
    const sessions = []
    const seen = new Set()
    let offset = startOffset
    let scanFailure = null
    try {
      while (offset < ARCHIVE_SCAN_LIMIT) {
        const page = await service.listSessions({ platformId, limit, offset })
        if (!Array.isArray(page) || page.length === 0) break
        let fresh = 0
        for (const session of page) {
          if (!session || !session.id || seen.has(session.id)) continue
          seen.add(session.id)
          sessions.push(session)
          fresh += 1
        }
        // A short page means the provider is exhausted; a page with no fresh
        // ids means the service ignored offset and must not loop forever.
        if (page.length < limit || fresh === 0) break
        offset += page.length
      }
    } catch (error) { scanFailure = error }
    if (scanFailure && sessions.length === 0) {
      stat.failed += 1
      stat.errors.push({ error: scanFailure instanceof Error ? scanFailure.message : String(scanFailure) })
      summary.push(stat)
      continue
    }
    if (scanFailure) stat.errors.push({ error: scanFailure instanceof Error ? scanFailure.message : String(scanFailure), offset })
    stat.total = sessions.length
    for (const session of sessions) {
      const signature = signatureFor(session)
      if (!force && archive.isArchiveCurrent(home, platformId, session.id, signature)) { stat.skipped += 1; continue }
      if (dryRun) { stat.archived += 1; continue }
      try {
        const detail = await service.getSessionDetail(platformId, session.id)
        const project = archive.resolveProjectForSession(platformId, session, home, conversationLinks)
        archive.writeSessionArchive({ home, platformId, session, detail, sourceSignature: signature, linkedProject: project ? project.slug : null, options: { maxEventText } })
        stat.archived += 1
      } catch (error) { stat.failed += 1; stat.errors.push({ sessionId: session.id, error: error instanceof Error ? error.message : String(error) }) }
    }
    stat.ms = Date.now() - started
    summary.push(stat)
  }
  return summary
}

function buildDoubaoArchive(targetId, state, title) {
  const messages = Array.isArray(state && state.messages) ? state.messages : []
  const session = { id: String(targetId), title: title || (state && state.title) || String(targetId), createdAt: null, updatedAt: null, cwd: null, messageCount: messages.length, toolCount: 0, sourcePath: null }
  const hash = crypto.createHash('sha256').update(messages.map((message) => String(message.role || '') + ':' + String(message.status || '') + ':' + String(message.text || '')).join('\n')).digest('hex')
  const signature = { updatedAt: null, eventCount: messages.length, messageCount: messages.length, toolCount: 0, source: { kind: 'doubao-ui', hash } }
  const detail = { session, platformName: '豆包', events: messages.map((message, index) => ({ id: 'doubao-' + String(message.id || index), ts: null, kind: message.role === 'assistant' ? 'assistant' : 'user', role: message.role || 'user', title: message.status || undefined, text: String(message.text || '') })), truncated: false, source: 'raw' }
  return { session, signature, detail }
}

async function openAndReadDoubaoSession(platformsModule, targetId) {
  await platformsModule.openDoubaoConversation(9334, targetId)
  let state = null
  for (let attempt = 0; attempt < 20; attempt++) {
    state = await platformsModule.readDoubaoConversation(9334)
    if (state && String(state.sessionId || '')) {
      if (String(state.sessionId) !== String(targetId)) {
        throw new Error('豆包会话打开校验失败：期望 ' + targetId + '，读到 ' + state.sessionId)
      }
      if (Array.isArray(state.messages) && state.messages.length > 0) break
    }
    await sleep(250)
  }
  if (!state || String(state.sessionId || '') !== String(targetId)) throw new Error('豆包会话打开校验失败：期望 ' + targetId + '，读到 ' + (state && state.sessionId ? state.sessionId : '无 sessionId'))
  return state
}

async function archiveDoubaoSession(options = {}) {
  const home = path.resolve(options.home || process.env.AGENTHUB_HOME || '')
  const platformId = 'doubao'
  const sessionId = String(options.sessionId || '')
  if (!home || home === path.resolve('')) throw new Error('缺少 AGENTHUB_HOME，无法归档到 AgentHub home')
  if (!sessionId) return { ok: false, skipped: true, reason: 'missing-session-id', platformId, sessionId }
  const platformsModule = options.platformsModule || require('./platforms.cjs')
  try {
    if (!(await platformsModule.isAutomationReady('doubao'))) return { ok: false, skipped: true, reason: 'automation-port-not-ready', platformId, sessionId }
    const before = await platformsModule.readDoubaoConversation(9334)
    const initialId = before && before.sessionId ? String(before.sessionId) : null
    try {
      const state = await openAndReadDoubaoSession(platformsModule, sessionId)
      const conversation = (Array.isArray(before && before.conversations) ? before.conversations : []).find(item => item && String(item.id) === sessionId) || null
      const built = buildDoubaoArchive(sessionId, state, (conversation && conversation.title) || state.title || sessionId)
      if (options.force !== true && archive.isArchiveCurrent(home, platformId, sessionId, built.signature)) {
        return { ok: true, skipped: true, platformId, sessionId, reason: 'unchanged' }
      }
      const links = options.userData ? archive.loadConversationLinks(options.userData) : {}
      const project = archive.resolveProjectForSession(platformId, built.session, home, links)
      const result = archive.writeSessionArchive({ home, platformId, session: built.session, detail: built.detail, sourceSignature: built.signature, linkedProject: project ? project.slug : null, options: { maxEventText: options.maxEventText } })
      return { ok: true, archived: true, platformId, sessionId, linkedProject: project ? project.slug : null, dir: result.dir }
    } finally {
      if (initialId && initialId !== sessionId) { try { await platformsModule.openDoubaoConversation(9334, initialId) } catch {} }
    }
  } catch (error) {
    return { ok: false, platformId, sessionId, error: error instanceof Error ? error.message : String(error) }
  }
}

async function archiveDoubao(platformsModule, home, options, conversationLinks) {
  const stat = { platform: 'doubao', adapter: 'doubao', total: 0, archived: 0, skipped: 0, failed: 0, errors: [] }
  const force = options.force === true
  const dryRun = options.dryRun === true
  const maxEventText = Math.max(500, Number(options.maxEventText) || 8000)
  try {
    if (!(await platformsModule.isAutomationReady('doubao'))) { stat.skippedReason = 'automation-port-not-ready'; return stat }
    const before = await platformsModule.readDoubaoConversation(9334)
    const initialId = before && before.sessionId ? String(before.sessionId) : null
    const conversations = Array.isArray(before && before.conversations) ? before.conversations : []
    stat.total = conversations.length
    for (const conversation of conversations) {
      if (!conversation || !conversation.id) continue
      try {
        await platformsModule.openDoubaoConversation(9334, conversation.id)
        let state = await platformsModule.readDoubaoConversation(9334)
        for (let attempt = 0; attempt < 20 && (!state || !Array.isArray(state.messages) || state.messages.length === 0); attempt++) { await sleep(250); state = await platformsModule.readDoubaoConversation(9334) }
        if (!state) throw new Error('无法读取豆包会话')
        const built = buildDoubaoArchive(conversation.id, state, conversation.title || state.title || conversation.id)
        if (!force && archive.isArchiveCurrent(home, 'doubao', built.session.id, built.signature)) { stat.skipped += 1; continue }
        if (dryRun) { stat.archived += 1; continue }
        const project = archive.resolveProjectForSession('doubao', built.session, home, conversationLinks)
        archive.writeSessionArchive({ home, platformId: 'doubao', session: built.session, detail: built.detail, sourceSignature: built.signature, linkedProject: project ? project.slug : null, options: { maxEventText } })
        stat.archived += 1
      } catch (error) { stat.failed += 1; stat.errors.push({ sessionId: conversation.id, error: error instanceof Error ? error.message : String(error) }) }
    }
    if (initialId) { try { await platformsModule.openDoubaoConversation(9334, initialId) } catch {} }
  } catch (error) { stat.failed += 1; stat.errors.push({ error: error instanceof Error ? error.message : String(error) }) }
  return stat
}

async function archiveSingleSession(options = {}) {
  const home = path.resolve(options.home || process.env.AGENTHUB_HOME || '')
  if (!home || home === path.resolve('')) throw new Error('缺少 AGENTHUB_HOME，无法归档到 AgentHub home')
  const platformId = String(options.platformId || '').toLowerCase()
  const sessionId = String(options.sessionId || '')
  if (platformId === 'doubao') return archiveDoubaoSession({ ...options, home, sessionId })
  if (!['dsh', 'codex', 'workbuddy'].includes(platformId)) return { ok: false, skipped: true, reason: 'single-session-archive-only-for-provider-platforms' }
  if (!sessionId) return { ok: false, skipped: true, reason: 'missing-session-id' }
  const service = await loadSessionService(options)
  const detail = await service.getSessionDetail(platformId, sessionId)
  const session = detail && detail.session
  if (!session || !session.id) throw new Error('平台会话不存在或没有会话信息：' + platformId + '/' + sessionId)
  const signature = signatureFor(session)
  if (options.force !== true && archive.isArchiveCurrent(home, platformId, session.id, signature)) return { ok: true, skipped: true, platformId, sessionId: session.id }
  const links = options.userData ? archive.loadConversationLinks(options.userData) : {}
  const project = archive.resolveProjectForSession(platformId, session, home, links)
  const result = archive.writeSessionArchive({ home, platformId, session, detail, sourceSignature: signature, linkedProject: project ? project.slug : null, options: { maxEventText: options.maxEventText } })
  return { ok: true, archived: true, platformId, sessionId: session.id, linkedProject: project ? project.slug : null, dir: result.dir }
}

async function archivePlatformSessions(options = {}) {
  const home = path.resolve(options.home || process.env.AGENTHUB_HOME || '')
  if (!home || home === path.resolve('')) throw new Error('缺少 AGENTHUB_HOME，无法归档到 AgentHub home')
  const requested = Array.isArray(options.platforms) && options.platforms.length ? options.platforms : ['dsh', 'codex', 'workbuddy', 'doubao']
  const selected = new Set(requested.map((item) => String(item).toLowerCase()))
  const userData = options.userData || ''
  const conversationLinks = userData ? archive.loadConversationLinks(userData) : {}
  const service = await loadSessionService(options)
  const platformsModule = options.platformsModule || require('./platforms.cjs')
  const summary = {
    ok: true, startedAt: archive.nowIso(), home, userData: userData || null,
    options: { platforms: [...selected], limit: Math.max(1, Math.min(500, Number(options.limit) || 500)), offset: Math.max(0, Math.floor(Number(options.offset) || 0)), force: options.force === true, dryRun: options.dryRun === true, maxEventText: Math.max(500, Number(options.maxEventText) || 8000) },
    platforms: [],
  }
  summary.platforms.push(...await archiveProviderPlatforms(service, home, selected, options, conversationLinks))
  if (selected.has('doubao')) summary.platforms.push(await archiveDoubao(platformsModule, home, options, conversationLinks))
  summary.finishedAt = archive.nowIso()
  if (options.dryRun !== true) {
    fs.mkdirSync(archive.archiveRoot(home), { recursive: true })
    fs.writeFileSync(path.join(archive.archiveRoot(home), 'last-run.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8')
  }
  return summary
}

module.exports = { archivePlatformSessions, archiveSingleSession, archiveDoubaoSession, loadSessionService }
