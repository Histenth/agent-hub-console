'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ConversationStore, pruneCacheBackups } = require('../src/electron/conversation-store.cjs')
const { transcribe, readProjectSession, readSessionConversation, listProjectSessions } = require('../src/electron/platform-sessions.cjs')

function tempRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-cache-rebuild-')) }
function read(file) { return fs.readFileSync(path.join(__dirname, '..', file), 'utf8') }

test('ambiguous duplicate text does not mismatch attachments or timestamps', () => {
  const root = tempRoot()
  try {
    const store = new ConversationStore(path.join(root, 'conversations.json'))
    const conversation = store.create({ projectId: 'project-1', title: '重复文本', group: { mainPlatformId: 'dsh', workerPlatformIds: [] } })
    const attachment = (id, storedName) => ({ id, name: storedName, mime: 'text/plain', kind: 'file', size: 1, storedName })
    store.saveMessages(conversation.id, [
      { id: 'u1', role: 'user', text: '继续', createdAt: '2026-01-01T00:00:00.000Z', attachments: [attachment('a1', 'one.txt')] },
      { id: 'u2', role: 'user', text: '继续', createdAt: '2026-01-01T00:00:01.000Z', attachments: [attachment('a2', 'two.txt')] },
      { id: 'a1', role: 'assistant', text: '好的', createdAt: '2026-01-01T00:00:02.000Z' },
    ])
    const result = store.rebuildMessagesFromNative(conversation.id, [
      { id: 'n1', role: 'user', text: '继续', createdAt: null },
      { id: 'n2', role: 'assistant', text: '好的', createdAt: null },
    ])
    assert.equal(result.ambiguousMessages, 1)
    assert.equal(result.rebuiltCount, 2)
    assert.equal(result.preservedAttachments, 0)
    assert.equal(result.unmatchedAttachments, 2)
    assert.equal(result.unmatchedLocalMessages, 2)
    assert.equal(result.conversation.messages[0].attachments, undefined)
    assert.equal(result.conversation.messages[1].createdAt, '2026-01-01T00:00:02.000Z')
    const backup = JSON.parse(fs.readFileSync(path.join(root, result.backupFile), 'utf8'))
    assert.equal(backup.previousMessages.length, 3)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('reading an older native project session does not depend on the recent-session list', async () => {
  const detail = {
    session: { id: 'old-session', title: '旧会话', cwd: 'C:\\Projects\\Demo' },
    events: [{ id: 'e1', kind: 'user', text: '旧消息', ts: '2026-01-01T00:00:00.000Z' }],
    truncated: false,
  }
  let listCalls = 0
  const service = {
    listSessions: async () => { listCalls += 1; return [] },
    getSessionDetail: async () => detail,
  }
  const ok = await readProjectSession('C:\\Projects\\Demo', 'codex', 'old-session', { service })
  assert.equal(ok.ok, true)
  assert.equal(ok.messages.length, 1)
  assert.equal(ok.messages[0].text, '旧消息')
  assert.equal(ok.messages[0].createdAt, '2026-01-01T00:00:00.000Z')
  assert.equal(listCalls, 0)
  const wrongProject = await readProjectSession('C:\\Projects\\Other', 'codex', 'old-session', { service })
  assert.equal(wrongProject.ok, false)
  assert.match(wrongProject.error, /不属于当前项目/)
})
test('rebuilding the local cache from native keeps matching attachments and timestamps and backs up the old cache', () => {
  const root = tempRoot()
  try {
    const store = new ConversationStore(path.join(root, 'conversations.json'))
    const conversation = store.create({ projectId: 'project-1', title: '缓存重建', group: { mainPlatformId: 'dsh', workerPlatformIds: [] } })
    const attachment = { id: 'att-1', name: '截图.png', mime: 'image/png', kind: 'image', size: 12, storedName: 'shot.png' }
    const localAttachment = { id: 'att-2', name: '本地.txt', mime: 'text/plain', kind: 'file', size: 8, storedName: 'local.txt' }
    store.saveMessages(conversation.id, [
      { id: 'local-user', role: 'user', text: '问题一', createdAt: '2026-01-01T00:00:00.000Z', attachments: [attachment] },
      { id: 'local-assistant', role: 'assistant', text: '回答一', createdAt: '2026-01-01T00:00:01.000Z' },
      { id: 'local-only', role: 'user', text: '只在本地', createdAt: '2026-01-01T00:00:02.000Z', attachments: [localAttachment] },
      { id: 'local-system', role: 'system', text: '连接错误', createdAt: '2026-01-01T00:00:03.000Z' },
    ])
    const rebuilt = store.rebuildMessagesFromNative(conversation.id, [
      { id: 'native-user', role: 'user', text: '问题一', createdAt: null },
      { id: 'native-assistant', role: 'assistant', text: '回答一', createdAt: '2026-02-02T00:00:01.000Z' },
      { id: 'native-new', role: 'assistant', text: '原生新增', createdAt: '2026-02-02T00:00:02.000Z' },
    ], { platformId: 'dsh', sessionId: 'session-1' })
    assert.equal(rebuilt.previousCount, 4)
    assert.equal(rebuilt.rebuiltCount, 3)
    assert.equal(rebuilt.preservedAttachments, 1)
    assert.equal(rebuilt.unmatchedLocalMessages, 1)
    assert.equal(rebuilt.unmatchedSystemMessages, 1)
    assert.equal(rebuilt.unmatchedAttachments, 1)
    assert.match(rebuilt.backupFile, /^cache-backups\/conversation-/)
    const messages = rebuilt.conversation.messages
    assert.equal(messages.length, 3)
    assert.equal(messages[0].id, 'native-user')
    assert.equal(messages[0].createdAt, '2026-01-01T00:00:00.000Z', 'native transcript has no time, so the matched local time is kept')
    assert.deepEqual(messages[0].attachments, [attachment])
    assert.equal(messages[1].id, 'native-assistant')
    assert.equal(messages[1].createdAt, '2026-02-02T00:00:01.000Z', 'a native timestamp wins over the cached time')
    assert.equal(messages[2].text, '原生新增')
    assert.ok(messages[2].createdAt)
    const backupPath = path.join(root, rebuilt.backupFile)
    assert.ok(fs.existsSync(backupPath))
    assert.equal(rebuilt.backupRetention.limit, 50)
    assert.equal(rebuilt.backupRetention.maxBytes, 256 * 1024 * 1024)
    assert.ok(fs.existsSync(backupPath), 'the newest backup is always retained')
    const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'))
    assert.equal(backup.previousMessages.length, 4)
    assert.equal(backup.rebuiltMessages.length, 3)
    assert.equal(backup.previousMessages[0].attachments[0].storedName, 'shot.png')
    assert.equal(backup.platformId, 'dsh')
    assert.equal(backup.sessionId, 'session-1')
    assert.equal(store.get(conversation.id).messages.length, 3)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('native cache rebuild refuses empty or truncated native transcripts and leaves the cache unchanged', () => {
  const root = tempRoot()
  try {
    const store = new ConversationStore(path.join(root, 'conversations.json'))
    const conversation = store.create({ projectId: 'project-1', title: '拒绝重建', group: { mainPlatformId: 'codex', workerPlatformIds: [] } })
    store.saveMessages(conversation.id, [{ id: 'keep', role: 'user', text: '保留我', createdAt: '2026-01-01T00:00:00.000Z' }])
    assert.throws(() => store.rebuildMessagesFromNative(conversation.id, []), /没有可重建/)
    assert.throws(() => store.rebuildMessagesFromNative(conversation.id, [{ id: 'n', role: 'assistant', text: '被截断', truncated: true }]), /截断/)
    assert.equal(store.get(conversation.id).messages[0].text, '保留我')
    assert.equal(fs.existsSync(path.join(root, 'cache-backups')) ? fs.readdirSync(path.join(root, 'cache-backups')).length : 0, 0)
    store.saveMessages(conversation.id, [{ id: 'old', role: 'system', text: '旧系统提示', createdAt: '2026-01-01T00:00:01.000Z' }])
    const result = store.rebuildMessagesFromNative(conversation.id, [{ id: 'n2', role: 'assistant', text: '只有原生' }])
    assert.equal(result.unmatchedSystemMessages, 1)
    assert.equal(result.conversation.messages[0].text, '只有原生')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('native transcription keeps timestamps and reports provider or length truncation', () => {
  const session = { id: 'session-1', title: '原生记录' }
  const detail = {
    truncated: true,
    events: [
      { id: 'e1', kind: 'user', text: '1234567890', ts: '2026-01-01T00:00:00.000Z' },
      { id: 'e2', kind: 'assistant', text: 'short', ts: '2026-01-01T00:00:01.000Z', truncated: true },
      { id: 'e3', kind: 'tool', text: 'ignored' },
    ],
  }
  const result = transcribe(session, detail, [session], 'selected', { maxMessages: 1, maxMessageChars: 5 })
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0].createdAt, '2026-01-01T00:00:01.000Z')
  assert.equal(result.messages[0].text, 'short')
  assert.equal(result.messages[0].truncated, true)
  assert.equal(result.totalMessages, 2)
  assert.equal(result.omittedMessages, 1)
  assert.equal(result.sourceTruncated, true)
  assert.equal(result.hasTruncatedMessages, true)
  const full = transcribe(session, detail, [session], 'selected', { maxMessages: 10, maxMessageChars: 100 })
  assert.equal(full.messages.length, 2)
  assert.equal(full.omittedMessages, 0)
  assert.equal(full.messages[0].truncated, false)
})

test('cache backups honor count and size limits while preserving the latest backup', () => {
  const dir = tempRoot()
  const make = (name, size, mtimeSeconds) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, 'x'.repeat(size), 'utf8')
    fs.utimesSync(file, mtimeSeconds, mtimeSeconds)
    return file
  }
  try {
    make('conversation-a.json', 4, 1000)
    make('conversation-b.json', 4, 2000)
    const current = make('conversation-c.json', 4, 3000)
    fs.writeFileSync(path.join(dir, 'not-a-backup.txt'), 'keep', 'utf8')
    const byCount = pruneCacheBackups(dir, current, { limit: 2, maxBytes: 12 })
    assert.equal(byCount.kept, 2)
    assert.equal(byCount.removed, 1)
    assert.deepEqual(fs.readdirSync(dir).sort(), ['conversation-b.json', 'conversation-c.json', 'not-a-backup.txt'])
    // Recreate the older files, then enforce a size cap that can only fit the newest.
    make('conversation-b.json', 4, 2000)
    make('conversation-a.json', 4, 1000)
    const bySize = pruneCacheBackups(dir, current, { limit: 10, maxBytes: 4 })
    assert.equal(bySize.kept, 1)
    assert.equal(bySize.removed, 2)
    assert.deepEqual(fs.readdirSync(dir).sort(), ['conversation-c.json', 'not-a-backup.txt'])
    // A single newest backup is kept even if it alone exceeds the configured cap.
    const huge = make('conversation-d.json', 8, 4000)
    const latest = pruneCacheBackups(dir, huge, { limit: 10, maxBytes: 4 })
    assert.equal(latest.kept, 1)
    assert.ok(fs.existsSync(huge))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('an incomplete provider source is marked and refused for cache rebuild without touching the cache', () => {
  const session = { id: 'session-incomplete', title: '来源不完整' }
  const detail = {
    sourceIncomplete: true,
    truncated: false,
    events: [{ id: 'e1', kind: 'user', text: '这是一条完整消息', ts: '2026-01-01T00:00:00.000Z' }],
  }
  const transcribed = transcribe(session, detail, [session], 'selected')
  assert.equal(transcribed.sourceIncomplete, true)
  const root = tempRoot()
  try {
    const store = new ConversationStore(path.join(root, 'conversations.json'))
    const conversation = store.create({ projectId: 'project-1', title: '不完整来源', group: { mainPlatformId: 'codex', workerPlatformIds: [] } })
    store.saveMessages(conversation.id, [{ id: 'keep', role: 'user', text: '保留缓存', createdAt: '2026-01-01T00:00:00.000Z' }])
    assert.throws(() => store.rebuildMessagesFromNative(conversation.id, [{ id: 'n', role: 'assistant', text: '完整消息' }], { sourceIncomplete: true }), /来源不完整/)
    assert.equal(store.get(conversation.id).messages[0].text, '保留缓存')
    assert.equal(fs.existsSync(path.join(root, 'cache-backups')) ? fs.readdirSync(path.join(root, 'cache-backups')).length : 0, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
  const main = read('src/electron/main.cjs')
  assert.match(main, /native\.sourceIncomplete/)
  assert.match(main, /sourceIncomplete: Boolean\(native\.sourceIncomplete\)/)
  const dsh = read('src/server/sessions/dsh.ts')
  const codex = read('src/server/sessions/codex.ts')
  assert.match(dsh, /sourceIncomplete/)
  assert.match(codex, /sourceIncomplete/)
  assert.match(dsh, /if \(!data && \['user\/message', 'assistant\/message', 'assistant\/reasoning', 'tool\/call', 'tool\/result'\]\.includes\(type\)\)/)
  assert.match(read('src/electron/platform-sessions.cjs'), /sourceIncomplete: Boolean\(detail && detail\.sourceIncomplete\)/)
})

test('cache rebuild is wired only for DSH/Codex conversations and backs up before replacing', () => {
  const main = read('src/electron/main.cjs')
  assert.match(main, /desktop:rebuild-conversation-cache/)
  assert.match(main, /platformId !== 'dsh' && platformId !== 'codex'/)
  assert.match(main, /if \(status\.busy\) throw new Error\('主 Agent 正在处理消息，请等待本轮结束后再重建本地缓存'\)/)
  assert.match(main, /在读取原生记录期间开始处理消息，未重建本地缓存/)
  assert.match(main, /readProjectSession\(project\.root, platformId, conversation\.mainSessionId, \{ maxMessages: 5000, maxMessageChars: 1000000 \}\)/)
  assert.match(main, /maxMessages: 5000, maxMessageChars: 1000000/)
  assert.match(main, /native\.sourceTruncated/)
  assert.match(main, /native\.hasTruncatedMessages/)
  assert.match(main, /conversationStore\.rebuildMessagesFromNative\(id, native\.messages/)
  assert.match(read('src/electron/preload.cjs'), /rebuildConversationCache: .*ipcRenderer\.invoke\('desktop:rebuild-conversation-cache'/)
  assert.match(read('src/shared/desktop.ts'), /rebuildConversationCache\(conversationId: string\)/)
  const view = read('src/desktop/src/components/MvpConversationView.tsx')
  assert.match(view, /bridge\.rebuildConversationCache\(conversationId\)/)
  assert.match(view, /从原生记录重建本地缓存/)
  assert.match(view, /WorkBuddy\/豆包目前没有完整历史导出/)
  assert.match(view, /平台原生记录包含被截断的内容/)
  assert.match(read('src/electron/conversation-store.cjs'), /cache-backups/)
  assert.match(read('src/electron/conversation-store.cjs'), /pruneCacheBackups/)
  assert.match(view, /nativeHistory\.sourceIncomplete/)
  assert.match(view, /自动保留最近 50 份/)
})

test('project review surfaces incomplete native sources and omitted recent messages', () => {
  const panel = read('src/desktop/src/components/MvpProjectPanel.tsx')
  const types = read('src/shared/desktop.ts')
  assert.match(panel, /sessionDetail\.sourceIncomplete/)
  assert.match(panel, /sessionDetail\.sourceTruncated \|\| sessionDetail\.hasTruncatedMessages/)
  assert.match(panel, /sessionDetail\.omittedMessages/)
  assert.match(panel, /不能视为完整转录/)
  assert.match(types, /sourceTruncated\?: boolean/)
  assert.match(types, /sourceIncomplete\?: boolean/)
  assert.match(types, /hasTruncatedMessages\?: boolean/)
  assert.match(types, /omittedMessages\?: number/)
})

test('legacy native conversation lookup requires an explicit session or an exact title and rejects journal-only detail', async () => {
  const sessions = [
    { id: 'alpha', title: 'Alpha Project', updatedAt: '2026-01-01T00:00:00.000Z', eventCount: 1 },
    { id: 'beta', title: 'Beta Project', updatedAt: '2026-01-02T00:00:00.000Z', eventCount: 1 },
    { id: 'journal', title: 'Journal', updatedAt: '2026-01-03T00:00:00.000Z', eventCount: 1 },
  ]
  const detailFor = id => ({
    source: id === 'journal' ? 'journal' : 'raw',
    session: sessions.find(item => item.id === id) || { id, title: 'Journal', updatedAt: null, eventCount: 1 },
    events: [{ id: 'e1', kind: 'user', text: 'native message', ts: '2026-01-01T00:00:00.000Z' }],
    truncated: false,
  })
  const service = {
    listSessions: async () => sessions,
    getSessionDetail: async (_platformId, id) => detailFor(id),
  }
  const noId = await readSessionConversation('codex', { preferredTitle: 'Beta', service })
  assert.equal(noId.ok, false)
  const prefixOnly = await readSessionConversation('codex', { preferredTitle: 'Bet', service })
  assert.equal(prefixOnly.ok, false)
  assert.match(prefixOnly.error, /找不到与当前窗口标题匹配的会话/)
  const noTitle = await readSessionConversation('codex', { preferredTitle: '', service })
  assert.equal(noTitle.ok, false)
  assert.match(noTitle.error, /请选择要查看的会话/)
  const exact = await readSessionConversation('codex', { preferredTitle: 'Beta Project', service })
  assert.equal(exact.ok, true)
  assert.equal(exact.sessionId, 'beta')
  assert.equal(exact.matchedBy, 'title')
  const selected = await readSessionConversation('codex', { preferredTitle: '', sessionId: 'alpha', service })
  assert.equal(selected.ok, true)
  assert.equal(selected.sessionId, 'alpha')
  const journal = await readSessionConversation('codex', { preferredTitle: '', sessionId: 'journal', service })
  assert.equal(journal.ok, false)
  assert.match(journal.error, /只有 AgentHub 本地 journal 记录/)
})

test('a unique DSH session-id prefix can read and rebuild while short or mismatched prefixes stay rejected', async () => {
  const fullId = 'abcdef12-3456-7890-abcd-ef1234567890'
  const serviceFor = id => ({
    getSessionDetail: async () => ({
      source: 'raw',
      session: { id: fullId, title: '旧绑定', cwd: 'C:\\Projects\\Demo', updatedAt: '2026-01-01T00:00:00.000Z', eventCount: 1 },
      events: [{ id: 'e1', kind: 'user', text: '旧消息', ts: '2026-01-01T00:00:00.000Z' }],
      truncated: false,
    }),
  })
  const prefixed = await readProjectSession('C:\\Projects\\Demo', 'dsh', 'abcdef12', { service: serviceFor() })
  assert.equal(prefixed.ok, true)
  assert.equal(prefixed.sessionId, fullId)
  assert.equal(prefixed.messages[0].text, '旧消息')
  const short = await readProjectSession('C:\\Projects\\Demo', 'dsh', 'abc', { service: serviceFor() })
  assert.equal(short.ok, false)
  const mismatch = await readProjectSession('C:\\Projects\\Demo', 'dsh', 'zzzzzzzz', { service: serviceFor() })
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.error, /平台返回的会话与请求不一致/)
})

test('project session list pages past the recent 200 sessions to find older project matches', async () => {
  const projectRoot = 'C:\\Projects\\Demo'
  const other = 'C:\\Projects\\Other'
  const all = Array.from({ length: 450 }, (_, index) => ({
    id: 'dsh-' + String(index).padStart(3, '0'),
    title: 'S' + index,
    createdAt: null,
    updatedAt: new Date(Date.UTC(2026, 0, 1) - index * 60000).toISOString(),
    cwd: index >= 300 ? projectRoot : other,
    messageCount: 2, toolCount: 0, eventCount: 2, preview: '',
  }))
  const calls = []
  const service = {
    listSessions: async ({ platformId, limit, offset = 0 }) => {
      calls.push({ platformId, limit, offset })
      return platformId === 'dsh' ? all.slice(offset, offset + limit) : []
    },
  }
  const result = await listProjectSessions(projectRoot, { limit: 25, service })
  assert.equal(result.length, 25)
  assert.equal(result[0].id, 'dsh-300')
  assert.equal(result[24].id, 'dsh-324')
  assert.ok(result.every(item => item.platformId === 'dsh'))
  assert.deepEqual(calls.filter(call => call.platformId === 'dsh').map(call => call.offset), [0, 200])
  assert.ok(calls.every(call => call.limit === 200))
})

test('conversation lookup resolves a requested session older than the recent 40 and rejects journal-only or mismatched ids', async () => {
  const recent = Array.from({ length: 40 }, (_, index) => ({
    id: 'recent-' + index, title: 'Recent ' + index, updatedAt: '2026-01-02T00:00:00.000Z', eventCount: 1,
  }))
  const older = { id: 'older-1', title: 'Older Project', updatedAt: '2025-01-01T00:00:00.000Z', eventCount: 1 }
  const detail = {
    source: 'raw',
    session: older,
    events: [{ id: 'e1', kind: 'user', text: 'old message', ts: '2025-01-01T00:00:00.000Z' }],
    truncated: false,
  }
  const service = {
    listSessions: async () => recent,
    getSessionDetail: async (_platformId, id) => {
      if (id === older.id) return detail
      if (id === 'journal-only') return { ...detail, source: 'journal', session: { ...older, id } }
      throw new Error('Session not found')
    },
  }
  const found = await readSessionConversation('codex', { sessionId: 'older-1', service })
  assert.equal(found.ok, true)
  assert.equal(found.sessionId, 'older-1')
  assert.equal(found.matchedBy, 'selected')
  assert.equal(found.messages[0].text, 'old message')
  assert.ok(found.sessions.some(item => item.id === 'older-1'), 'picker includes the resolved older session')
  const missing = await readSessionConversation('codex', { sessionId: 'not-there', service })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /找不到所选会话/)
  const journalOnly = await readSessionConversation('codex', { sessionId: 'journal-only', service })
  assert.equal(journalOnly.ok, false)
  assert.match(journalOnly.error, /journal/)
  const mismatchService = {
    listSessions: async () => recent,
    getSessionDetail: async () => ({ ...detail, session: { ...older, id: 'different-id' } }),
  }
  const mismatch = await readSessionConversation('codex', { sessionId: 'older-1', service: mismatchService })
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.error, /找不到所选会话/)
})

test('recent session selection will not display a different transcript under the selected title', async () => {
  const service = {
    listSessions: async () => [{ id: 'wanted', title: 'Selected' }],
    getSessionDetail: async () => ({ session: { id: 'other' }, events: [{ kind: 'assistant', text: 'other content' }] }),
  }
  for (const options of [{ sessionId: 'wanted' }, { preferredTitle: 'Selected' }]) {
    const result = await readSessionConversation('codex', { ...options, service })
    assert.equal(result.ok, false)
    assert.equal(result.readOnly, true)
    assert.equal(result.messages, undefined)
    assert.match(result.error, /会话与请求不一致/)
  }
})
