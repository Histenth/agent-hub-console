'use strict'
const fs = require('node:fs')
const path = require('node:path')

const ARCHIVE_SCHEMA_VERSION = 1
function clean(value) { return String(value ?? '').trim() }
function nowIso() { return new Date().toISOString() }
function safeName(value) {
  const text = clean(value).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[_.]+|[_.]+$/g, '')
  if (!text || text === '.' || text === '..') return 'unknown'
  return text.slice(0, 160) || 'unknown'
}
function archiveRoot(home) { return path.join(home, '记忆', '平台会话') }
function archiveDir(home, platformId, sessionId) { return path.join(archiveRoot(home), safeName(platformId), safeName(sessionId)) }
function indexPath(home) { return path.join(archiveRoot(home), 'index.json') }
function readJson(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback } }
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}
function statSignature(sourcePath) {
  try { const st = fs.statSync(sourcePath); return { path: sourcePath, mtimeMs: Math.round(st.mtimeMs), size: st.size } } catch { return null }
}
function truncateText(text, max) {
  const value = String(text ?? '')
  if (!max || value.length <= max) return { text: value, truncated: false }
  return { text: value.slice(0, max) + '\n…（归档摘要截断，完整事件见 detail.json）', truncated: true }
}
function buildTranscript(platformId, session, detail, importedAt, options = {}) {
  const maxText = Number(options.maxEventText) || 8000
  const lines = []
  lines.push('# ' + (clean(session.title) || clean(session.id)))
  lines.push('')
  lines.push('- 平台：' + clean(platformId))
  lines.push('- 会话 ID：' + clean(session.id))
  lines.push('- 更新时间：' + (clean(session.updatedAt) || '未知'))
  lines.push('- 来源：' + (clean(session.sourcePath) || '平台原生会话'))
  lines.push('- 归档时间：' + importedAt)
  lines.push('- 事件数：' + (Array.isArray(detail.events) ? detail.events.length : 0) + '（源数据截断=' + Boolean(detail.truncated) + '）')
  lines.push('')
  lines.push('> 本文件是 AgentHub 的只读归档副本；平台原生会话仍是原始来源，归档不修改也不代替原生记录。')
  lines.push('')
  const events = Array.isArray(detail.events) ? detail.events : []
  let truncatedEvents = 0
  events.forEach((event, index) => {
    const title = [event.kind, event.role, event.title].filter(Boolean).map(clean).join(' · ')
    lines.push('## ' + (index + 1) + '. ' + (title || 'event'))
    if (event.ts) lines.push('', '时间：' + clean(event.ts))
    if (event.toolName) lines.push('', '工具：' + clean(event.toolName))
    if (event.text) {
      const clipped = truncateText(event.text, maxText)
      if (clipped.truncated) truncatedEvents += 1
      lines.push('', clipped.text)
    }
    lines.push('')
  })
  return { markdown: lines.join('\n'), truncatedEvents }
}
function projectDir(home, projectSlug) {
  const slug = clean(projectSlug)
  if (!/^[A-Za-z0-9._-]+$/.test(slug) || slug === '.' || slug === '..') return null
  const dir = path.join(home, '协作', 'bus', 'projects', slug)
  return fs.existsSync(dir) ? dir : null
}
function listProjectArtifacts(home, projectSlug, options = {}) {
  const dir = projectDir(home, projectSlug)
  if (!dir) return { root: null, files: [] }
  const root = path.join(dir, 'artifacts')
  if (!fs.existsSync(root)) return { root: null, files: [] }
  const maxFiles = Math.max(1, Number(options.maxFiles) || 5000)
  const files = []
  const walk = (current) => {
    if (files.length >= maxFiles) return
    let entries = []
    try { entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { return }
    for (const entry of entries) {
      if (files.length >= maxFiles) return
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) files.push(path.relative(root, full).split(path.sep).join('/'))
    }
  }
  walk(root)
  return { root: path.relative(home, root).split(path.sep).join('/'), files }
}
function loadConversationLinks(userData) {
  const file = path.join(userData, 'conversations.json')
  const raw = readJson(file, null)
  const conversations = raw && Array.isArray(raw.conversations) ? raw.conversations : []
  const links = {}
  for (const conversation of conversations) {
    if (!conversation || !conversation.mainSessionId || !conversation.projectId) continue
    const platformId = conversation.group && conversation.group.mainPlatformId ? String(conversation.group.mainPlatformId) : ''
    if (!platformId) continue
    links[platformId + ':' + conversation.mainSessionId] = {
      projectId: String(conversation.projectId), conversationId: conversation.id || null, title: conversation.title || null,
      archivedAt: conversation.archivedAt || null,
    }
  }
  return links
}
function resolveProjectForSession(platformId, session, home, conversationLinks = {}) {
  const linked = conversationLinks[platformId + ':' + clean(session.id)]
  if (linked && projectDir(home, linked.projectId)) return { slug: linked.projectId, source: 'conversation-store' }
  const cwd = clean(session.cwd)
  if (cwd) {
    const projectsRoot = path.resolve(home, '协作', 'bus', 'projects')
    const relative = path.relative(projectsRoot, path.resolve(cwd))
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      const slug = relative.split(/[\\/]+/)[0]
      if (projectDir(home, slug)) return { slug, source: 'cwd' }
    }
  }
  return null
}
function readIndex(home) {
  const raw = readJson(indexPath(home), null)
  return raw && Array.isArray(raw.entries) ? raw : { version: 1, entries: [] }
}
function upsertIndex(home, entry) {
  const index = readIndex(home)
  const key = entry.platform + ':' + entry.sessionId
  const entries = index.entries.filter((item) => item && (item.platform + ':' + item.sessionId) !== key)
  entries.push({ ...entry })
  entries.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || String(a.sessionId).localeCompare(String(b.sessionId)))
  const next = { version: 1, updatedAt: nowIso(), entries }
  writeAtomic(indexPath(home), JSON.stringify(next, null, 2) + '\n')
  return next
}
function isArchiveCurrent(home, platformId, sessionId, signature) {
  const manifest = readJson(path.join(archiveDir(home, platformId, sessionId), 'manifest.json'), null)
  return Boolean(manifest && JSON.stringify(manifest.sourceSignature) === JSON.stringify(signature))
}
function writeSessionArchive({ home, platformId, session, detail, sourceSignature, linkedProject = null, importedAt = nowIso(), options = {} }) {
  const dir = archiveDir(home, platformId, session.id)
  const transcript = buildTranscript(platformId, session, detail, importedAt, options)
  const artifacts = linkedProject ? listProjectArtifacts(home, linkedProject, options) : { root: null, files: [] }
  const manifest = {
    schemaVersion: ARCHIVE_SCHEMA_VERSION,
    platform: clean(platformId),
    sessionId: clean(session.id),
    title: clean(session.title) || null,
    createdAt: session.createdAt || null,
    updatedAt: session.updatedAt || null,
    cwd: session.cwd || null,
    importedAt,
    sourcePath: session.sourcePath || null,
    sourceSignature: sourceSignature || null,
    counts: { events: Array.isArray(detail.events) ? detail.events.length : 0, messages: Number(session.messageCount) || 0, tools: Number(session.toolCount) || 0 },
    truncated: Boolean(detail.truncated),
    sourceIncomplete: Boolean(detail.sourceIncomplete),
    transcriptTruncatedEvents: transcript.truncatedEvents,
    linkedProject: linkedProject || null,
    artifactsRoot: artifacts.root,
    artifactCount: artifacts.files.length,
    files: { transcript: 'transcript.md', detail: 'detail.json', outputs: 'outputs.json' },
  }
  writeAtomic(path.join(dir, 'transcript.md'), transcript.markdown + '\n')
  writeAtomic(path.join(dir, 'detail.json'), JSON.stringify(detail, null, 2) + '\n')
  writeAtomic(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  writeAtomic(path.join(dir, 'outputs.json'), JSON.stringify({ platform: clean(platformId), sessionId: clean(session.id), linkedProject: linkedProject || null, artifactsRoot: artifacts.root, files: artifacts.files }, null, 2) + '\n')
  const index = upsertIndex(home, {
    platform: clean(platformId), sessionId: clean(session.id), title: manifest.title, updatedAt: manifest.updatedAt, importedAt,
    eventCount: manifest.counts.events, linkedProject: linkedProject || null, artifactCount: artifacts.files.length,
    dir: path.relative(home, dir).split(path.sep).join('/'),
  })
  return { dir, manifest, indexEntries: index.entries.length }
}

function normalizeSnippet(text, at, length) {
  const from = Math.max(0, at - 140)
  return String(text.slice(from, at + length + 260)).replace(/\s+/g, ' ').trim()
}
function safeArchivePath(home, entry) {
  const dir = path.resolve(home, String(entry.dir || ''))
  const root = path.resolve(archiveRoot(home))
  if (dir !== root && !dir.startsWith(root + path.sep)) return null
  return dir
}
function searchArchive(home, options = {}) {
  const query = clean(options.query).toLowerCase()
  const platform = clean(options.platform).toLowerCase()
  const project = clean(options.project)
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 20))
  const includeTranscript = options.includeTranscript !== false && Boolean(query)
  const maxScanFiles = Math.max(1, Number(options.maxScanFiles) || 200)
  const maxScanBytes = Math.max(1024, Number(options.maxScanBytes) || 32 * 1024 * 1024)
  const index = readIndex(home)
  const candidates = index.entries.filter((entry) => {
    if (platform && String(entry.platform || '').toLowerCase() !== platform) return false
    if (project && String(entry.linkedProject || '') !== project) return false
    return true
  })
  const matches = []
  let scanned = 0
  let scannedBytes = 0
  let truncated = false
  for (const entry of candidates) {
    if (matches.length >= limit) { truncated = true; break }
    const metadata = [entry.title, entry.sessionId, entry.platform, entry.linkedProject, entry.dir].filter(Boolean).join(' ').toLowerCase()
    let match = null
    let snippet = ''
    if (!query) { match = 'listed'; snippet = clean(entry.title) }
    else if (metadata.includes(query)) { match = 'metadata'; snippet = clean(entry.title) || clean(entry.sessionId) }
    else if (includeTranscript && scanned < maxScanFiles) {
      const dir = safeArchivePath(home, entry)
      if (!dir) { truncated = true; continue }
      const transcriptPath = path.join(dir, 'transcript.md')
      try {
        const stat = fs.statSync(transcriptPath)
        if (stat.size > 4 * 1024 * 1024 || scannedBytes + stat.size > maxScanBytes) { truncated = true; continue }
        const text = fs.readFileSync(transcriptPath, 'utf8')
        scanned += 1; scannedBytes += stat.size
        const at = text.toLowerCase().indexOf(query)
        if (at >= 0) { match = 'transcript'; snippet = normalizeSnippet(text, at, query.length) }
      } catch { continue }
    }
    if (match) matches.push({ platform: entry.platform, sessionId: entry.sessionId, title: entry.title || null, updatedAt: entry.updatedAt || null, linkedProject: entry.linkedProject || null, importedAt: entry.importedAt || null, artifactCount: Number(entry.artifactCount) || 0, dir: entry.dir || null, match, snippet })
  }
  return { ok: true, home, query: clean(options.query), platform: platform || null, project: project || null, total: candidates.length, scanned, scannedBytes, truncated, matches }
}
function readArchiveSession(home, platformId, sessionId, options = {}) {
  const dir = archiveDir(home, platformId, sessionId)
  const manifest = readJson(path.join(dir, 'manifest.json'), null)
  if (!manifest) return { ok: false, error: '找不到已归档会话：' + clean(platformId) + '/' + clean(sessionId) }
  const maxChars = Math.max(1000, Number(options.maxChars) || 12000)
  let transcript = ''
  try { transcript = fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8') } catch { return { ok: false, error: '归档会话缺少 transcript.md' } }
  const transcriptTruncated = transcript.length > maxChars
  const outputs = readJson(path.join(dir, 'outputs.json'), null)
  const files = outputs && Array.isArray(outputs.files) ? outputs.files : []
  const maxFiles = Math.max(1, Number(options.maxFiles) || 100)
  return {
    ok: true, dir: path.relative(home, dir).split(path.sep).join('/'), manifest,
    transcript: transcriptTruncated ? transcript.slice(0, maxChars) + '\n…（transcript 已截断，完整内容见归档文件）' : transcript,
    transcriptTruncated, outputs: { linkedProject: outputs && outputs.linkedProject || null, artifactsRoot: outputs && outputs.artifactsRoot || null, count: files.length, files: files.slice(0, maxFiles) },
  }
}
module.exports = {
  ARCHIVE_SCHEMA_VERSION, archiveRoot, archiveDir, indexPath, safeName, statSignature, buildTranscript,
  listProjectArtifacts, loadConversationLinks, resolveProjectForSession, readIndex, upsertIndex,
  isArchiveCurrent, writeSessionArchive, projectDir, nowIso, searchArchive, readArchiveSession,
}
