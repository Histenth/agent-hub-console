'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const archive = require('../src/electron/platform-archive.cjs')

test('platform archive writes manifest, transcript, detail and projects artifacts link', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-archive-'))
  try {
    const home = path.join(root, 'home')
    const project = path.join(home, '协作', 'bus', 'projects', 'demo')
    fs.mkdirSync(path.join(project, 'artifacts', 'sub'), { recursive: true })
    fs.writeFileSync(path.join(project, 'artifacts', 'sub', 'report.md'), '# report\n', 'utf8')
    const session = { id: 's-1', title: '测试会话', updatedAt: '2026-12-30T00:00:00.000Z', createdAt: null, cwd: project, messageCount: 2, toolCount: 1, sourcePath: 'C:/sessions/s-1.jsonl' }
    const detail = { session, platformName: '测试', events: [{ id: 'e1', ts: '2026-12-30T00:00:01.000Z', kind: 'user', role: 'user', text: '你好，读取交接包' }, { id: 'e2', ts: '2026-12-30T00:00:02.000Z', kind: 'assistant', role: 'assistant', text: '已完成' }], truncated: false, source: 'raw' }
    const signature = { updatedAt: session.updatedAt, eventCount: 2, messageCount: 2, toolCount: 1, source: null }
    const result = archive.writeSessionArchive({ home, platformId: 'demo', session, detail, sourceSignature: signature, linkedProject: 'demo', importedAt: '2026-12-30T01:00:00.000Z' })
    const dir = archive.archiveDir(home, 'demo', 's-1')
    assert.equal(result.dir, dir)
    assert.ok(fs.existsSync(path.join(dir, 'manifest.json')))
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    assert.equal(manifest.linkedProject, 'demo')
    assert.equal(manifest.artifactCount, 1)
    assert.equal(manifest.artifactsRoot, '协作/bus/projects/demo/artifacts')
    const transcript = fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8')
    assert.match(transcript, /你好，读取交接包/)
    assert.match(transcript, /已完成/)
    const outputs = JSON.parse(fs.readFileSync(path.join(dir, 'outputs.json'), 'utf8'))
    assert.deepEqual(outputs.files, ['sub/report.md'])
    assert.equal(archive.isArchiveCurrent(home, 'demo', 's-1', signature), true)
    assert.equal(archive.isArchiveCurrent(home, 'demo', 's-1', { ...signature, eventCount: 3 }), false)
    const index = archive.readIndex(home)
    assert.equal(index.entries.length, 1)
    assert.equal(index.entries[0].linkedProject, 'demo')
    archive.writeSessionArchive({ home, platformId: 'demo', session, detail, sourceSignature: signature, linkedProject: 'demo', importedAt: '2026-12-30T02:00:00.000Z' })
    assert.equal(archive.readIndex(home).entries.length, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('platform archive links sessions by conversation store or project cwd and rejects unsafe project names', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-archive-links-'))
  try {
    const home = path.join(root, 'home')
    const userData = path.join(root, 'userData')
    fs.mkdirSync(path.join(home, '协作', 'bus', 'projects', 'demo'), { recursive: true })
    fs.mkdirSync(path.join(home, '协作', 'bus', 'projects', 'other'), { recursive: true })
    fs.mkdirSync(userData, { recursive: true })
    fs.writeFileSync(path.join(userData, 'conversations.json'), JSON.stringify({ version: 1, conversations: [{ id: 'conv-1', projectId: 'demo', mainSessionId: 's-1', group: { mainPlatformId: 'workbuddy' } }] }), 'utf8')
    const links = archive.loadConversationLinks(userData)
    assert.deepEqual(archive.resolveProjectForSession('workbuddy', { id: 's-1' }, home, links), { slug: 'demo', source: 'conversation-store' })
    assert.deepEqual(archive.resolveProjectForSession('codex', { id: 's-2', cwd: path.join(home, '协作', 'bus', 'projects', 'other', 'sub') }, home, links), { slug: 'other', source: 'cwd' })
    assert.equal(archive.resolveProjectForSession('codex', { id: 's-3' }, home, links), null)
    assert.equal(archive.projectDir(home, '../demo'), null)
    assert.equal(archive.safeName('../a b'), 'a_b')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('runtime archive collects provider sessions through injected service and is idempotent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-archive-runtime-'))
  try {
    const home = path.join(root, 'home')
    const project = path.join(home, '协作', 'bus', 'projects', 'demo')
    fs.mkdirSync(path.join(project, 'artifacts'), { recursive: true })
    fs.writeFileSync(path.join(project, 'artifacts', 'out.txt'), 'out', 'utf8')
    const session = { id: 's-1', platformId: 'dsh', title: '会话', createdAt: null, updatedAt: '2026-12-30T00:00:00.000Z', cwd: project, messageCount: 1, toolCount: 0, eventCount: 1, sourcePath: null }
    const service = {
      async listSessions({ platformId, limit }) { assert.equal(limit, 10); return platformId === 'dsh' ? [session] : [] },
      async getSessionDetail(platformId, sessionId) { assert.equal(platformId, 'dsh'); assert.equal(sessionId, 's-1'); return { session, events: [{ id: 'e1', ts: null, kind: 'user', role: 'user', text: '你好' }], truncated: false, source: 'raw' } },
    }
    const runtime = require('../src/electron/platform-archive-runtime.cjs')
    const platformsModule = { isAutomationReady: async () => false }
    const first = await runtime.archivePlatformSessions({ home, platforms: ['dsh'], service, platformsModule, limit: 10 })
    assert.equal(first.ok, true)
    assert.equal(first.platforms[0].archived, 1)
    assert.ok(fs.existsSync(path.join(home, '记忆', '平台会话', 'dsh', 's-1', 'manifest.json')))
    assert.equal(archive.readIndex(home).entries.length, 1)
    assert.equal(archive.readIndex(home).entries[0].linkedProject, 'demo')
    const second = await runtime.archivePlatformSessions({ home, platforms: ['dsh'], service, platformsModule, limit: 10 })
    assert.equal(second.platforms[0].skipped, 1)
    assert.equal(second.platforms[0].archived, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('runtime archive reads the current Doubao conversations through the platform module', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-archive-doubao-'))
  try {
    const home = path.join(root, 'home')
    let opened = false
    const conversations = [{ id: 'db-1', title: '豆包归档测试' }]
    const platformsModule = {
      async isAutomationReady() { return true },
      async readDoubaoConversation() { return opened ? { sessionId: 'db-1', title: '豆包归档测试', conversations, messages: [{ role: 'user', text: '你好' }, { role: 'assistant', text: '完成', status: 'done' }] } : { sessionId: null, title: '豆包工作', conversations, messages: [] } },
      async openDoubaoConversation() { opened = true },
    }
    const service = { async listSessions() { return [] } }
    const runtime = require('../src/electron/platform-archive-runtime.cjs')
    const summary = await runtime.archivePlatformSessions({ home, platforms: ['doubao'], service, platformsModule })
    assert.equal(summary.platforms[0].platform, 'doubao')
    assert.equal(summary.platforms[0].archived, 1)
    const dir = path.join(home, '记忆', '平台会话', 'doubao', 'db-1')
    assert.ok(fs.existsSync(path.join(dir, 'transcript.md')))
    assert.match(fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8'), /完成/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('archive search finds metadata and transcript matches and reads a session with output links', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-archive-search-'))
  try {
    const home = path.join(root, 'home')
    const project = path.join(home, '协作', 'bus', 'projects', 'demo')
    fs.mkdirSync(path.join(project, 'artifacts'), { recursive: true })
    fs.writeFileSync(path.join(project, 'artifacts', 'deliverable.txt'), 'out', 'utf8')
    const session = { id: 's-1', title: '测试会话', updatedAt: '2026-12-30T00:00:00.000Z', createdAt: null, cwd: project, messageCount: 2, toolCount: 0, sourcePath: null }
    const detail = { session, events: [{ id: 'e1', ts: null, kind: 'user', role: 'user', text: '普通内容' }, { id: 'e2', ts: null, kind: 'assistant', role: 'assistant', text: '需要检索的交接包关键字：ALPHA-QUERY-42' }], truncated: false, source: 'raw' }
    archive.writeSessionArchive({ home, platformId: 'demo', session, detail, sourceSignature: { updatedAt: session.updatedAt }, linkedProject: 'demo' })
    const titleResult = archive.searchArchive(home, { query: '测试会话' })
    assert.equal(titleResult.ok, true)
    assert.equal(titleResult.matches[0].match, 'metadata')
    const textResult = archive.searchArchive(home, { query: 'ALPHA-QUERY-42' })
    assert.equal(textResult.matches[0].match, 'transcript')
    assert.match(textResult.matches[0].snippet, /ALPHA-QUERY-42/)
    assert.equal(textResult.scanned, 1)
    const read = archive.readArchiveSession(home, 'demo', 's-1', { maxChars: 5000 })
    assert.equal(read.ok, true)
    assert.match(read.transcript, /ALPHA-QUERY-42/)
    assert.equal(read.manifest.linkedProject, 'demo')
    assert.deepEqual(read.outputs.files, ['deliverable.txt'])
    assert.equal(archive.readArchiveSession(home, 'demo', 'missing').ok, false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('archiveSingleSession archives one provider session directly without the 200-session list cap', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-archive-single-'))
  try {
    const home = path.join(root, 'home')
    const project = path.join(home, '协作', 'bus', 'projects', 'demo')
    fs.mkdirSync(path.join(project, 'artifacts'), { recursive: true })
    const session = { id: 's-1', title: '单会话归档', createdAt: null, updatedAt: '2026-12-30T00:00:00.000Z', cwd: project, messageCount: 1, toolCount: 0, sourcePath: null }
    let listCalls = 0
    const service = {
      async listSessions() { listCalls += 1; throw new Error('listSessions must not be used for single-session archive') },
      async getSessionDetail(platformId, id) { assert.equal(platformId, 'dsh'); assert.equal(id, 's-1'); return { session, events: [{ id: 'e', ts: null, kind: 'assistant', role: 'assistant', text: '直接归档成功' }], truncated: false, source: 'raw' } },
    }
    const runtime = require('../src/electron/platform-archive-runtime.cjs')
    const first = await runtime.archiveSingleSession({ home, platformId: 'dsh', sessionId: 's-1', service })
    assert.equal(first.archived, true)
    assert.equal(first.linkedProject, 'demo')
    assert.equal(listCalls, 0)
    assert.ok(fs.existsSync(path.join(home, '记忆', '平台会话', 'dsh', 's-1', 'transcript.md')))
    const second = await runtime.archiveSingleSession({ home, platformId: 'dsh', sessionId: 's-1', service })
    assert.equal(second.skipped, true)
    assert.equal(second.archived, undefined)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- DOUBAO-AUTO-ARCHIVE-1230: per-session terminal archive for Doubao ---

test('archiveSingleSession archives a Doubao conversation by id, verifies the opened session, and restores the previous chat', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-archive-doubao-single-'))
  try {
    const home = path.join(root, 'home')
    let current = 'db-current'
    const opened = []
    const platformsModule = {
      async isAutomationReady() { return true },
      async openDoubaoConversation(port, id) { opened.push(String(id)); current = String(id) },
      async readDoubaoConversation() {
        if (current === 'db-target') return { sessionId: 'db-target', title: '豆包目标会话', conversations: [{ id: 'db-target', title: '豆包目标会话' }], messages: [{ role: 'user', text: '请处理交接包' }, { role: 'assistant', text: '豆包归档最终答复-42', status: 'done' }] }
        return { sessionId: current, title: '前台会话', conversations: [{ id: 'db-target', title: '豆包目标会话' }], messages: [{ role: 'user', text: '前台内容' }] }
      },
    }
    const runtime = require('../src/electron/platform-archive-runtime.cjs')
    const first = await runtime.archiveSingleSession({ home, platformId: 'doubao', sessionId: 'db-target', platformsModule })
    assert.equal(first.archived, true)
    assert.equal(first.platformId, 'doubao')
    assert.equal(first.sessionId, 'db-target')
    assert.match(fs.readFileSync(path.join(home, '记忆', '平台会话', 'doubao', 'db-target', 'transcript.md'), 'utf8'), /豆包归档最终答复-42/)
    assert.equal(current, 'db-current', 'the archive must restore the chat that was in front before opening the target')
    assert.deepEqual(opened, ['db-target', 'db-current'])
    const second = await runtime.archiveSingleSession({ home, platformId: 'doubao', sessionId: 'db-target', platformsModule })
    assert.equal(second.skipped, true)
    assert.equal(second.reason, 'unchanged')
    assert.equal(current, 'db-current')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('archiveSingleSession skips Doubao when automation is not ready and rejects an opened session with the wrong id', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-archive-doubao-guard-'))
  try {
    const home = path.join(root, 'home')
    let ready = false
    let opened = 0
    const notReadyModule = { async isAutomationReady() { return ready }, async openDoubaoConversation() { opened += 1 }, async readDoubaoConversation() { return null } }
    const runtime = require('../src/electron/platform-archive-runtime.cjs')
    const skipped = await runtime.archiveSingleSession({ home, platformId: 'doubao', sessionId: 'db-target', platformsModule: notReadyModule })
    assert.equal(skipped.skipped, true)
    assert.equal(skipped.reason, 'automation-port-not-ready')
    assert.equal(opened, 0)
    ready = true
    const calls = []
    let reads = 0
    const mismatchModule = {
      async isAutomationReady() { return true },
      async openDoubaoConversation(port, id) { calls.push(String(id)) },
      async readDoubaoConversation() {
        reads += 1
        if (reads === 1) return { sessionId: 'db-current', messages: [{ role: 'user', text: '前台内容' }] }
        return { sessionId: 'db-other', messages: [{ role: 'user', text: '另一个会话' }] }
      },
    }
    const bad = await runtime.archiveSingleSession({ home, platformId: 'doubao', sessionId: 'db-target', platformsModule: mismatchModule })
    assert.equal(bad.ok, false)
    assert.match(bad.error, /打开校验失败/)
    assert.equal(fs.existsSync(path.join(home, '记忆', '平台会话', 'doubao', 'db-target')), false, 'a wrong-session read must never be archived under the target id')
    assert.equal(calls[0], 'db-target')
    assert.ok(calls.includes('db-current'), 'the previous chat is restored even after a rejected archive attempt')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('runtime archive walks every offset page and stops when a page repeats ids', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-archive-paging-'))
  try {
    const home = path.join(root, 'home')
    const makeSession = (index) => ({
      id: 's-' + index, platformId: 'dsh', title: '会话 ' + index,
      createdAt: null, updatedAt: '2026-12-30T00:0' + index + ':00.000Z', cwd: null,
      messageCount: 1, toolCount: 0, eventCount: 1, sourcePath: null,
    })
    const all = Array.from({ length: 7 }, (_, index) => makeSession(index))
    const calls = []
    const service = {
      async listSessions({ platformId, limit, offset }) {
        calls.push({ platformId, limit, offset })
        if (platformId !== 'dsh') return []
        return all.slice(offset, offset + limit)
      },
      async getSessionDetail(platformId, sessionId) {
        return { session: all.find((item) => item.id === sessionId), events: [], truncated: false, source: 'raw' }
      },
    }
    const runtime = require('../src/electron/platform-archive-runtime.cjs')
    const platformsModule = { isAutomationReady: async () => false }
    const summary = await runtime.archivePlatformSessions({ home, platforms: ['dsh'], service, platformsModule, limit: 3 })
    assert.deepEqual(calls.map((call) => call.offset), [0, 3, 6])
    assert.ok(calls.every((call) => call.limit === 3))
    assert.equal(summary.platforms[0].total, 7)
    assert.equal(summary.platforms[0].archived, 7)
    assert.equal(summary.options.offset, 0)

    // A service that ignores offset must not make the runtime loop forever.
    const repeated = []
    const ignoring = {
      async listSessions({ platformId, limit, offset }) {
        if (platformId === 'dsh') repeated.push(offset)
        return platformId === 'dsh' ? all.slice(0, limit) : []
      },
      async getSessionDetail(platformId, sessionId) {
        return { session: all.find((item) => item.id === sessionId), events: [], truncated: false, source: 'raw' }
      },
    }
    const second = await runtime.archivePlatformSessions({ home, platforms: ['dsh'], service: ignoring, platformsModule, limit: 3, force: true })
    assert.deepEqual(repeated, [0, 3], 'duplicate-only page ends paging')
    assert.equal(second.platforms[0].total, 3)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
