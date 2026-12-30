'use strict'
// Isolate any inherited AgentHub environment before loading the ledger/server,
// so fixtures never fall back to the desktop host's real orchestration or
// project directory. Tests always use their own temporary directories.
for (const key of ['AGENTHUB_ORCHESTRATION_DIR', 'AGENTHUB_PROJECT_DIR', 'AGENTHUB_HOME', 'AGENTHUB_CONVERSATION_ID', 'AGENTHUB_ACTIVITY_DIR', 'AGENTHUB_MAIN_PLATFORM', 'AGENTHUB_WORKER_PLATFORMS', 'AGENTHUB_WORKER_ONLY', 'AGENTHUB_WORKER_MODELS', 'AGENTHUB_USER_CONFIRM_URL', 'AGENTHUB_USER_CONFIRM_TOKEN']) {
  delete process.env[key]
}
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createWorkBuddyMcpServer, createPlatformAdapter, detectNewUserMessage } = require('../src/electron/mcp-workbuddy-server.cjs')
const dispatchLedger = require('../src/electron/dispatch-ledger.cjs')

const okQuota = async () => ({ status: 'ok', statusLabel: '充足', summary: '测试余额充足', source: 'test', updatedAt: new Date().toISOString() })

function makeServer(adapter, extra = {}) {
  return createWorkBuddyMcpServer({
    adapter,
    duplicateWindowMs: 600000,
    clock: () => 1000000,
    getQuota: okQuota,
    listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
    confirmUserAction: async () => ({ approved: true }),
    ...extra,
  })
}

test('speaks MCP initialize, tools/list and tools/call', async () => {
  const calls = []
  const adapter = {
    status: async () => ({ available: true, busy: false, sessionId: 'wb-1' }),
    read: async () => ({ sessionId: 'wb-1', busy: false, messages: [{ role: 'assistant', text: 'done' }] }),
    send: async ({ text }) => { calls.push(text); return { sent: true, sessionId: 'wb-1', text: 'reply' } },
  }
  const server = makeServer(adapter)
  const init = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  assert.equal(init.result.protocolVersion, '2025-06-18')
  const listed = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.deepEqual(listed.result.tools.map(tool => tool.name).sort(), ['agenthub_orchestration', 'agenthub_quota', 'workbuddy_read', 'workbuddy_send', 'workbuddy_skills', 'workbuddy_status'])
  const status = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'workbuddy_status', arguments: {} } })
  assert.equal(status.result.isError, false)
  const sent = await server.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '请检查项目' } } })
  assert.equal(sent.result.isError, false)
  assert.deepEqual(calls, ['请检查项目'])
  const read = await server.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'workbuddy_read', arguments: { limit: 3 } } })
  assert.match(read.result.content[0].text, /done/)
})

test('blocks an unconfirmed duplicate send and allows permission after read', async () => {
  let sends = 0
  let now = 1000000
  const adapter = {
    status: async () => ({ available: true, busy: false }),
    read: async () => ({ messages: [{ role: 'user', text: '重复请求' }], busy: false }),
    send: async () => { sends += 1; return { sent: true, sessionId: 'wb-dupe', text: 'ok' } },
  }
  const server = createWorkBuddyMcpServer({ adapter, duplicateWindowMs: 600000, clock: () => now, getQuota: okQuota })
  const call = () => server.handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '重复请求' } } })
  const first = await call()
  assert.equal(first.result.isError, false)
  const second = await call()
  assert.equal(second.result.isError, true)
  assert.match(second.result.content[0].text, /未发送/)
  assert.equal(sends, 1)
  const third = await server.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '重复请求', confirmRetry: true } } })
  assert.equal(third.result.isError, false)
  assert.equal(sends, 2)
  now += 700000
  const later = await call()
  assert.equal(later.result.isError, false)
})

test('returns isError on adapter failure and notification/method edges', async () => {
  const adapter = {
    status: async () => ({ available: true, busy: true }),
    read: async () => ({ messages: [{ role: 'user', text: '请求' }], busy: true }),
    send: async () => { throw new Error('等待 WorkBuddy 响应超时') },
  }
  const server = makeServer(adapter)
  const failed = await server.handleMessage({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '请求' } } })
  assert.equal(failed.result.isError, true)
  assert.match(failed.result.content[0].text, /不要自动重发/)
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
  const unknown = await server.handleMessage({ jsonrpc: '2.0', id: 9, method: 'nope' })
  assert.equal(unknown.error.code, -32601)
})

function makeSkillLibrary() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-mcp-skills-'))
  const library = path.join(root, 'skills')
  fs.mkdirSync(path.join(library, 'demo-skill'), { recursive: true })
  fs.writeFileSync(path.join(library, 'demo-skill', 'SKILL.md'), [
    '---',
    'name: demo-skill',
    'description: 演示技能',
    '---',
    '',
    '# Demo',
    'Do the demo steps.',
    '',
  ].join('\n'))
  return { root, library, activityDir: path.join(root, 'activity') }
}

test('lists AgentHub skills and distributes selected skills with the task', async () => {
  const { root, library, activityDir } = makeSkillLibrary()
  const calls = []
  const adapter = {
    status: async () => ({ available: true, busy: false, sessionId: 'wb-1' }),
    read: async () => ({ busy: false, messages: [] }),
    send: async ({ text }) => {
      calls.push(text)
      return { sent: true, text: 'SKILL_OK', sessionId: 'wb-1', status: '已完成 2s' }
    },
  }
  try {
    const server = makeServer(adapter, { skillLibrary: library, activityDir })
    const listed = await server.handleMessage({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'workbuddy_skills', arguments: {} } })
    assert.equal(listed.result.isError, false)
    const catalog = JSON.parse(listed.result.content[0].text)
    assert.deepEqual(catalog.skills.map(skill => skill.name), ['demo-skill'])
    assert.equal(catalog.skills[0].description, '演示技能')

    const sent = await server.handleMessage({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '执行演示', skills: ['demo-skill'] } } })
    assert.equal(sent.result.isError, false)
    assert.match(calls[0], /【AgentHub 技能分配】/)
    assert.match(calls[0], /Do the demo steps/)
    assert.match(calls[0], /执行演示/)
    const payload = JSON.parse(sent.result.content[0].text)
    assert.deepEqual(payload.skills, ['demo-skill'])

    const log = fs.readFileSync(path.join(activityDir, 'skill-assignments.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse)
    assert.equal(log.length, 1)
    assert.deepEqual(log[0].skills, ['demo-skill'])
    assert.equal(log[0].status, 'sent')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('persists distributed skills onto the dispatch ledger record', async () => {
  const { root, library, activityDir } = makeSkillLibrary()
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot, { recursive: true })
  const calls = []
  const adapter = {
    status: async () => ({ available: true, busy: false, sessionId: 'wb-1' }),
    read: async () => ({ busy: false, messages: [] }),
    send: async ({ text }) => { calls.push(text); return { sent: true, text: 'OK', sessionId: 'wb-1', status: '已完成' } },
  }
  try {
    const server = makeServer(adapter, { skillLibrary: library, activityDir, projectRoot, dispatchLedger })
    // A managed work order with an acceptance step, so the dispatch is scoped
    // to a verifiable step and version (proves decomposed delivery).
    const order = dispatchLedger.createOrder(projectRoot, {
      id: 'wo-1', title: '演示工单', brief: '验证技能随派发', acceptance: '交付可验收',
      steps: [{ id: 'step-1', title: '执行演示' }], assignee: 'workbuddy', conversationId: 'conv-1',
    })
    assert.equal(order.id, 'wo-1')
    assert.equal(order.currentVersion, 1)
    const sent = await server.handleMessage({ jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '执行演示', skills: ['demo-skill'], workOrderId: 'wo-1', workOrderVersion: 1, stepId: 'step-1', taskId: 'task-1' } } })
    assert.equal(sent.result.isError, false)
    const payload = JSON.parse(sent.result.content[0].text)
    assert.ok(payload.dispatchId, 'a dispatch id must be recorded')
    // The ledger is the authority: the dispatch record must carry the skills.
    const record = dispatchLedger.snapshot(projectRoot).dispatches.find(item => item.id === payload.dispatchId)
    assert.ok(record, 'dispatch must be persisted in the ledger')
    assert.deepEqual(record.skills, ['demo-skill'])
    assert.equal(record.workOrderId, 'wo-1')
    assert.equal(record.workOrderVersion, 1)
    assert.equal(record.stepId, 'step-1')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('rejects unsafe skill names and can disable the WorkBuddy worker', async () => {
  const { root, library } = makeSkillLibrary()
  const adapter = {
    status: async () => ({ available: true, busy: false }),
    read: async () => ({ messages: [] }),
    send: async () => ({ sent: true }),
  }
  try {
    const server = makeServer(adapter, { skillLibrary: library })
    const unsafe = await server.handleMessage({ jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '执行', skills: ['../demo-skill'] } } })
    assert.equal(unsafe.result.isError, true)
    assert.match(unsafe.result.content[0].text, /技能分配失败/)

    const disabled = createWorkBuddyMcpServer({ adapter, enabled: false, skillLibrary: library })
    const listed = await disabled.handleMessage({ jsonrpc: '2.0', id: 31, method: 'tools/list' })
    assert.deepEqual(listed.result.tools.map(tool => tool.name), ['agenthub_quota'])
    const sent = await disabled.handleMessage({ jsonrpc: '2.0', id: 32, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '执行' } } })
    assert.equal(sent.result.isError, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('quota gate blocks low/unknown quota until acknowledged and always blocks exhausted', async () => {
  let sends = 0
  const adapter = {
    status: async () => ({ available: true, busy: false }),
    read: async () => ({ messages: [] }),
    send: async () => { sends += 1; return { sent: true, text: 'ok', sessionId: 'wb-quota' } },
  }
  const low = makeServer(adapter, {
    getQuota: async () => ({ status: 'low', statusLabel: '偏低', summary: '剩余 10%', source: 'test', updatedAt: new Date().toISOString() }),
  })
  const first = await low.handleMessage({ jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '低额度任务', wait: true } } })
  assert.equal(first.result.isError, true)
  assert.match(first.result.content[0].text, /quotaAcknowledged/)
  assert.equal(sends, 0)
  const second = await low.handleMessage({ jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '低额度任务', wait: true, quotaAcknowledged: true } } })
  assert.equal(second.result.isError, false)
  assert.equal(sends, 1)

  const empty = makeServer(adapter, { getQuota: async () => ({ status: 'empty', summary: '0 积分' }) })
  const blocked = await empty.handleMessage({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '耗尽任务', quotaAcknowledged: true } } })
  assert.equal(blocked.result.isError, true)
  assert.match(blocked.result.content[0].text, /耗尽/)
  assert.equal(sends, 1)
})

test('agenthub_quota returns the supplied quota catalog', async () => {
  const adapter = {
    status: async () => ({ available: true, busy: false }),
    read: async () => ({ messages: [] }),
    send: async () => ({ sent: true }),
  }
  const server = makeServer(adapter, {
    listQuotas: async () => ({ platforms: [{ platformId: 'workbuddy', status: 'ok', summary: '100 积分' }], updatedAt: '2026-12-28T10:00:00.000Z' }),
    getQuota: async () => ({ platformId: 'workbuddy', status: 'ok', summary: '100 积分' }),
  })
  const all = await server.handleMessage({ jsonrpc: '2.0', id: 50, method: 'tools/call', params: { name: 'agenthub_quota', arguments: {} } })
  assert.equal(all.result.isError, false)
  assert.match(all.result.content[0].text, /"summary":"100 积分"/)
  const one = await server.handleMessage({ jsonrpc: '2.0', id: 51, method: 'tools/call', params: { name: 'agenthub_quota', arguments: { platformId: 'workbuddy' } } })
  assert.equal(one.result.isError, false)
  assert.match(one.result.content[0].text, /"platformId":"workbuddy"/)
})
test('dispatches Codex and Doubao when they are selected workers', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-mcp-workers-'))
  const calls = []
  const codexAdapter = {
    send: async (input) => {
      calls.push({ platformId: 'codex', ...input })
      return { text: 'CODEX_OK', sessionId: 'thread-9', durationMs: 123, usage: { input_tokens: 1 } }
    },
  }
  const doubaoAdapter = {
    send: async (input) => {
      calls.push({ platformId: 'doubao', ...input })
      return { text: 'DOUBAO_OK', sessionId: 'chat-9', durationMs: 456 }
    },
  }
  const dummy = { status: async () => ({ available: true }), read: async () => ({ messages: [] }), send: async () => ({ sent: true }) }
  try {
    const server = makeServer(dummy, {
      workerPlatforms: ['codex', 'doubao'],
      activityDir: path.join(root, 'activity'),
      conversationId: 'conv-external-test',
      codexAdapter,
      doubaoAdapter,
      getQuota: async () => ({ status: 'unknown', summary: '未配置余额', source: 'none' }),
    })
    const listed = await server.handleMessage({ jsonrpc: '2.0', id: 60, method: 'tools/list' })
    assert.deepEqual(listed.result.tools.map(tool => tool.name).sort(), ['agenthub_orchestration', 'agenthub_quota', 'codex_send', 'doubao_send'])
    const codex = await server.handleMessage({ jsonrpc: '2.0', id: 61, method: 'tools/call', params: { name: 'codex_send', arguments: { text: '检查代码', timeoutMs: 42000, quotaAcknowledged: true } } })
    assert.equal(codex.result.isError, false)
    const codexPayload = JSON.parse(codex.result.content[0].text)
    assert.equal(codexPayload.text, 'CODEX_OK')
    assert.equal(codexPayload.sessionId, 'thread-9')
    assert.deepEqual(codexPayload.usage, { input_tokens: 1 })
    assert.match(codexPayload.quotaWarning, /未能读取/)
    assert.equal(calls[0].timeoutMs, 42000)
    const doubao = await server.handleMessage({ jsonrpc: '2.0', id: 62, method: 'tools/call', params: { name: 'doubao_send', arguments: { text: '写一段说明', quotaAcknowledged: true } } })
    assert.equal(doubao.result.isError, false)
    const doubaoPayload = JSON.parse(doubao.result.content[0].text)
    assert.equal(doubaoPayload.text, 'DOUBAO_OK')
    assert.equal(doubaoPayload.sessionId, 'chat-9')
    assert.equal(calls[1].platformId, 'doubao')
    assert.equal(calls[1].timeoutMs, 600000, 'Doubao defaults to a ten-minute wait')
    const log = fs.readFileSync(path.join(root, 'activity', 'skill-assignments.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse)
    assert.deepEqual(log.map(item => item.platformId), ['codex', 'doubao'])
    assert.equal(log[0].status, 'sent')
    assert.equal(log[0].response, 'CODEX_OK')
    assert.equal(log[0].sessionId, 'thread-9')
    const conversationLog = fs.readFileSync(path.join(root, 'activity', 'conversations', 'conv-external-test.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse)
    assert.deepEqual(conversationLog.map(item => item.platformId), ['codex', 'doubao'])
    assert.equal(conversationLog[0].conversationId, 'conv-external-test')
    const longCodex = await server.handleMessage({ jsonrpc: '2.0', id: 63, method: 'tools/call', params: { name: 'codex_send', arguments: { text: '长代码评审', timeoutMs: 1200000, quotaAcknowledged: true } } })
    assert.equal(longCodex.result.isError, false)
    assert.equal(calls[2].timeoutMs, 900000, 'Codex wait is capped at fifteen minutes')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('external worker quota gate blocks empty, low, unknown, failed and stale quota until acknowledged', async () => {
  let sends = 0
  let status = 'empty'
  let stale = false
  const codexAdapter = { send: async () => { sends += 1; return { text: 'ok', durationMs: 1 } } }
  const dummy = { status: async () => ({ available: true }), read: async () => ({ messages: [] }), send: async () => ({ sent: true }) }
  const server = makeServer(dummy, {
    workerPlatforms: ['codex'],
    codexAdapter,
    getQuota: async () => ({ status, statusLabel: status, stale, summary: '测试余额', source: 'test' }),
  })
  const call = (id, text, extra = {}) => server.handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'codex_send', arguments: { text, ...extra } } })
  const empty = await call(70, '空额度任务', { quotaAcknowledged: true })
  assert.equal(empty.result.isError, true)
  assert.match(empty.result.content[0].text, /耗尽/)
  assert.equal(sends, 0)
  status = 'low'
  const low = await call(71, '低额度任务')
  assert.equal(low.result.isError, true)
  assert.match(low.result.content[0].text, /quotaAcknowledged/)
  assert.equal(sends, 0)
  const acked = await call(72, '低额度任务', { quotaAcknowledged: true })
  assert.equal(acked.result.isError, false)
  assert.equal(sends, 1)
  status = 'unknown'
  const unknown = await call(73, '未知额度任务')
  assert.equal(unknown.result.isError, true)
  assert.match(unknown.result.content[0].text, /quotaAcknowledged/)
  assert.equal(sends, 1)
  const unknownAcked = await call(74, '未知额度任务已确认', { quotaAcknowledged: true })
  assert.equal(unknownAcked.result.isError, false)
  assert.match(JSON.parse(unknownAcked.result.content[0].text).quotaWarning, /未能读取/)
  assert.equal(sends, 2)
  status = 'error'
  const failed = await call(75, '额度读取失败任务', { quotaAcknowledged: true })
  assert.equal(failed.result.isError, false)
  status = 'ok'
  stale = true
  const staleBlocked = await call(76, '过期余额任务')
  assert.equal(staleBlocked.result.isError, true)
  assert.match(staleBlocked.result.content[0].text, /过期|待核实|quotaAcknowledged/)
  const staleAcked = await call(77, '过期余额已确认', { quotaAcknowledged: true })
  assert.equal(staleAcked.result.isError, false)
  assert.match(JSON.parse(staleAcked.result.content[0].text).quotaWarning, /过期/)
})



test('quotaAcknowledged alone cannot send when the user has no confirmation channel', async () => {
  let sends = 0
  const adapter = { send: async () => { sends += 1; return { text: 'SHOULD_NOT_SEND', sessionId: 'bad' } } }
  const server = createWorkBuddyMcpServer({
    workerPlatforms: ['codex'],
    codexAdapter: adapter,
    skillLibrary: null,
    duplicateWindowMs: 600000,
    getQuota: async () => ({ status: 'low', statusLabel: '偏低', summary: '剩余 10%', source: 'test' }),
  })
  const result = await server.handleMessage({ jsonrpc: '2.0', id: 78, method: 'tools/call', params: { name: 'codex_send', arguments: { text: '额度提醒下继续', quotaAcknowledged: true } } })
  assert.equal(result.result.isError, true)
  assert.match(result.result.content[0].text, /用户没有在 AgentHub 界面确认/)
  assert.equal(sends, 0)
})

test('a native-main MCP server resolves the current AgentHub conversation and enforces its live worker list', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-mcp-native-'))
  const calls = []
  const codexAdapter = { send: async input => { calls.push({ platformId: 'codex', ...input }); return { text: 'CODEX_OK', durationMs: 11 } } }
  const dshAdapter = { send: async input => { calls.push({ platformId: 'dsh', ...input }); return { text: 'DSH_OK', sessionId: 'dsh-9', durationMs: 12 } } }
  const dummy = { status: async () => ({ available: true }), read: async () => ({ messages: [] }), send: async ({ text }) => { calls.push({ platformId: 'workbuddy', text }); return { sent: true, sessionId: 'wb-9', text: 'WB_OK' } } }
  let context = {
    mainPlatformId: 'workbuddy', workerPlatforms: ['codex'], conversationId: 'conv-a',
    projectRoot: 'C:/project-a', activityDir: root, skillLibrary: null,
  }
  let resolutions = 0
  try {
    const server = makeServer(dummy, {
      mainPlatformId: 'workbuddy', workerPlatforms: [], toolWorkerPlatforms: ['workbuddy', 'codex', 'doubao', 'dsh'],
      contextResolver: async () => { resolutions += 1; return context },
      codexAdapter, dshAdapter,
      // This case uses a fake project path and a frozen clock; durable receipts
      // are covered by dispatch-ledger.test.cjs with a real temporary project.
      dispatchLedger: false,
    })
    const listed = await server.handleMessage({ jsonrpc: '2.0', id: 80, method: 'tools/list' })
    assert.deepEqual(listed.result.tools.map(tool => tool.name).sort(), ['agenthub_orchestration', 'agenthub_quota', 'codex_send', 'doubao_send', 'dsh_send', 'workbuddy_read', 'workbuddy_send', 'workbuddy_skills', 'workbuddy_status'])
    const self = await server.handleMessage({ jsonrpc: '2.0', id: 81, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '派给自己' } } })
    assert.equal(self.result.isError, true)
    assert.match(self.result.content[0].text, /未在当前平台编组中启用为子 Agent/)
    assert.equal(calls.length, 0)
    const codex = await server.handleMessage({ jsonrpc: '2.0', id: 82, method: 'tools/call', params: { name: 'codex_send', arguments: { text: '检查代码' } } })
    assert.equal(codex.result.isError, false)
    assert.equal(calls[0].platformId, 'codex')
    assert.equal(JSON.parse(codex.result.content[0].text).text, 'CODEX_OK')
    context = { ...context, workerPlatforms: ['codex', 'dsh'], conversationId: 'conv-b' }
    const dsh = await server.handleMessage({ jsonrpc: '2.0', id: 83, method: 'tools/call', params: { name: 'dsh_send', arguments: { text: '实现一个小工具' } } })
    assert.equal(dsh.result.isError, false)
    assert.equal(calls[1].platformId, 'dsh')
    assert.equal(JSON.parse(dsh.result.content[0].text).text, 'DSH_OK')
    context = { ...context, workerPlatforms: ['codex'], conversationId: 'conv-c' }
    const dshDisabled = await server.handleMessage({ jsonrpc: '2.0', id: 84, method: 'tools/call', params: { name: 'dsh_send', arguments: { text: '不应派发' } } })
    assert.equal(dshDisabled.result.isError, true)
    assert.match(dshDisabled.result.content[0].text, /DSH 未在当前平台编组中启用为子 Agent/)
    assert.equal(calls.length, 2)
    context = { ...context, mainPlatformId: 'doubao', workerPlatforms: ['workbuddy'], conversationId: 'conv-d' }
    const workbuddy = await server.handleMessage({ jsonrpc: '2.0', id: 85, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '整理资料' } } })
    assert.equal(workbuddy.result.isError, false)
    assert.equal(calls[2].platformId, 'workbuddy')
    assert.equal(JSON.parse(workbuddy.result.content[0].text).text, 'WB_OK')
    context = { ...context, mainPlatformId: 'doubao', workerPlatforms: ['workbuddy'], conversationId: 'conv-e' }
    server.contextResolver = async () => { resolutions += 1; throw new Error('当前 WorkBuddy 会话没有绑定到 AgentHub 主对话') }
    const unbound = await server.handleMessage({ jsonrpc: '2.0', id: 86, method: 'tools/call', params: { name: 'agenthub_quota', arguments: {} } })
    assert.equal(unbound.result.isError, true)
    assert.match(unbound.result.content[0].text, /未接入可用的 AgentHub 主对话/)
    assert.ok(resolutions >= 6)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('runtime context keeps the projectId scope consistent for native main dispatch dedupe', () => {
  const server = createWorkBuddyMcpServer({ mainPlatformId: 'workbuddy', workerPlatforms: [], toolWorkerPlatforms: ['workbuddy'], dispatchLedger: false, getQuota: okQuota })
  server.applyRuntimeContext({ mainPlatformId: 'workbuddy', projectRoot: 'C:/projects/project-a', projectId: 'project-a', workerPlatforms: ['codex'], conversationId: 'conv-native' })
  assert.equal(server.mainPlatformId, 'workbuddy')
  assert.equal(server.projectRoot, 'C:/projects/project-a')
  assert.equal(server.projectId, 'project-a')
  server.applyRuntimeContext({ projectRoot: 'C:/projects/project-b', projectId: 'project-b', workerPlatforms: ['codex'] })
  assert.equal(server.projectId, 'project-b')
})

test('a worker dispatch refreshes quota before making its decision', async () => {
  const seen = []
  const adapter = { status: async () => ({ available: true }), read: async () => ({ messages: [] }), send: async ({ text }) => ({ sent: true, sessionId: 'wb-1', text: 'OK', durationMs: 1 }) }
  const server = createWorkBuddyMcpServer({ adapter, duplicateWindowMs: 600000, getQuota: async (platformId, quotaOptions) => { seen.push({ platformId, quotaOptions }); return { status: 'ok', statusLabel: '充足', summary: '测试余额', source: 'test' } } })
  const result = await server.handleMessage({ jsonrpc: '2.0', id: 91, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '派发前的额度检查' } } })
  assert.equal(result.result.isError, false)
  assert.ok(seen.length >= 1)
  assert.equal(seen[0].platformId, 'workbuddy')
  assert.equal(seen[0].quotaOptions.refresh, true)
  assert.equal(seen[0].quotaOptions.autoRefresh, true)
})

test('saved worker model selections are passed to Codex and WorkBuddy adapters', async () => {
  const inputs = []
  const adapter = {
    status: async () => ({ available: true, busy: false }),
    read: async () => ({ messages: [] }),
    send: async (input) => { inputs.push({ platform: 'workbuddy', ...input }); return { sent: true, sessionId: 'wb-model', text: 'WB_MODEL_OK' } },
  }
  const codexAdapter = { send: async (input) => { inputs.push({ platform: 'codex', ...input }); return { text: 'CODEX_MODEL_OK', sessionId: 'codex-model' } } }
  const server = makeServer(adapter, {
    workerPlatforms: ['codex', 'workbuddy'],
    workerModels: { codex: { model: 'gpt-worker', effort: 'high' }, workbuddy: { model: 'wb-pro' } },
    codexAdapter,
  })
  const codex = await server.handleMessage({ jsonrpc: '2.0', id: 92, method: 'tools/call', params: { name: 'codex_send', arguments: { text: '使用已保存的模型' } } })
  assert.equal(codex.result.isError, false)
  const workbuddy = await server.handleMessage({ jsonrpc: '2.0', id: 93, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '使用已保存的模型' } } })
  assert.equal(workbuddy.result.isError, false)
  assert.deepEqual(inputs.find(item => item.platform === 'codex').modelSelection, { model: 'gpt-worker', effort: 'high' })
  assert.deepEqual(inputs.find(item => item.platform === 'workbuddy').modelSelection, { model: 'wb-pro' })
})

test('concurrent native-main calls keep projects, adapter roots and dispatch ledgers isolated', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-mcp-context-race-'))
  const baseRoot = path.join(temp, 'base')
  const projectA = path.join(temp, 'project-a')
  const projectB = path.join(temp, 'project-b')
  fs.mkdirSync(baseRoot); fs.mkdirSync(projectA); fs.mkdirSync(projectB)
  let releaseQuota = () => {}
  let releaseAdapter = () => {}
  let quotaStartedResolve = () => {}
  let adapterStartedResolve = () => {}
  const quotaGate = new Promise(resolve => { releaseQuota = resolve })
  const adapterGate = new Promise(resolve => { releaseAdapter = resolve })
  const quotaStarted = new Promise(resolve => { quotaStartedResolve = resolve })
  const adapterStarted = new Promise(resolve => { adapterStartedResolve = resolve })
  const contextA = {
    mainPlatformId: 'workbuddy', workerPlatforms: ['codex'], conversationId: 'conv-a',
    projectRoot: projectA, projectId: 'project-a', activityDir: path.join(temp, 'activity-a'), skillLibrary: null,
  }
  const contextB = {
    mainPlatformId: 'workbuddy', workerPlatforms: ['codex'], conversationId: 'conv-b',
    projectRoot: projectB, projectId: 'project-b', activityDir: path.join(temp, 'activity-b'), skillLibrary: null,
  }
  let current = contextA
  const codexCalls = []
  const quotaCalls = []
  const server = createWorkBuddyMcpServer({
    mainPlatformId: 'workbuddy', workerPlatforms: [], toolWorkerPlatforms: ['workbuddy', 'codex', 'doubao', 'dsh'],
    projectRoot: baseRoot, projectId: 'base',
    contextResolver: async () => current,
    getQuota: async (platformId, quotaOptions) => { quotaCalls.push({ platformId, projectRoot: quotaOptions && quotaOptions.projectRoot }); quotaStartedResolve(); await quotaGate; return { status: 'ok', statusLabel: '充足', summary: '测试', source: 'test' } },
    listQuotas: async () => ({ platforms: [] }),
    codexAdapter: { send: async (input) => {
      codexCalls.push(input)
      adapterStartedResolve()
      await adapterGate
      return { text: 'A_DONE', durationMs: 1 }
    } },
  })
  try {
    const aCall = server.handleMessage({ jsonrpc: '2.0', id: 3101, method: 'tools/call', params: { name: 'codex_send', arguments: { text: 'A 项目的任务' } } })
    await quotaStarted
    current = contextB
    const bCall = await server.handleMessage({ jsonrpc: '2.0', id: 3102, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: { action: 'order-list' } } })
    assert.equal(bCall.result.isError, false)
    releaseQuota()
    await adapterStarted
    const bCall2 = await server.handleMessage({ jsonrpc: '2.0', id: 3103, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: { action: 'order-list' } } })
    assert.equal(bCall2.result.isError, false)
    releaseAdapter()
    const aResult = await aCall
    assert.equal(aResult.result.isError, false)
    assert.equal(JSON.parse(aResult.result.content[0].text).text, 'A_DONE')
    assert.equal(codexCalls.length, 1)
    assert.equal(codexCalls[0].projectRoot, projectA, 'the Codex adapter must receive project A, not the later project B context')
    assert.equal(codexCalls[0].text, 'A 项目的任务')
    assert.deepEqual(quotaCalls.map(call => call.projectRoot), [projectA], 'quota reads must use the same request project root')
    const aDispatches = dispatchLedger.snapshot(projectA).dispatches
    const bDispatches = dispatchLedger.snapshot(projectB).dispatches
    assert.equal(aDispatches.length, 1)
    assert.equal(aDispatches[0].status, 'delivered')
    assert.equal(aDispatches[0].projectId, 'project-a')
    assert.equal(bDispatches.length, 0, 'project B must not receive project A receipts')
    assert.equal(server.projectRoot, baseRoot, 'the shared server context must not be rewritten by a request')
  } finally {
    releaseQuota(); releaseAdapter()
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

test('in-memory duplicate protection is scoped to project and conversation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-attempt-scope-'))
  const codexCalls = []
  const workbuddyCalls = []
  const adapter = {
    status: async () => ({ available: true, busy: false }),
    read: async () => ({ busy: false, messages: [] }),
    send: async () => { workbuddyCalls.push('wb'); return { sent: true, sessionId: 'wb-scope', text: 'WB_OK' } },
  }
  const server = createWorkBuddyMcpServer({
    enabled: true,
    mainPlatformId: 'dsh',
    workerPlatforms: ['workbuddy', 'codex'],
    toolWorkerPlatforms: ['workbuddy', 'codex'],
    dispatchLedger: false,
    duplicateWindowMs: 600000,
    getQuota: okQuota,
    adapter,
    codexAdapter: { send: async () => { codexCalls.push('codex'); return { text: 'CODEX_OK', durationMs: 1 } } },
    listQuotas: async () => ({ platforms: [] }),
  })
  const scopeA = server.scopeForContext({
    mainPlatformId: 'dsh', workerPlatforms: ['workbuddy', 'codex'], conversationId: 'conv-a',
    projectRoot: path.join(root, 'project-a'), projectId: 'project-a', activityDir: path.join(root, 'activity-a'), skillLibrary: null,
  })
  const scopeB = server.scopeForContext({
    mainPlatformId: 'dsh', workerPlatforms: ['workbuddy', 'codex'], conversationId: 'conv-b',
    projectRoot: path.join(root, 'project-b'), projectId: 'project-b', activityDir: path.join(root, 'activity-b'), skillLibrary: null,
  })
  try {
    for (const scope of [scopeA, scopeB]) {
      const wb = await scope.callTool('workbuddy_send', { text: '同样的跨项目任务' })
      assert.equal(wb.isError, false)
      const codex = await scope.callTool('codex_send', { text: '同样的跨项目任务' })
      assert.equal(codex.isError, false)
    }
    assert.equal(workbuddyCalls.length, 2, 'the same text in another project must not be blocked by in-memory dedupe')
    assert.equal(codexCalls.length, 2, 'the same text in another project must not be blocked by in-memory dedupe')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a WorkBuddy wait timeout keeps its native session and read closes the original dispatch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-late-worker-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let finished = false
  const adapter = {
    status: async () => ({ available: true, busy: !finished, sessionId: 'wb-late' }),
    read: async () => finished
      ? { sessionId: 'wb-late', busy: false, messages: [{ role: 'user', text: '请完成任务' }, { role: 'assistant', text: '迟到的最终答复' }] }
      : { sessionId: 'wb-late', busy: true, messages: [{ role: 'user', text: '请完成任务' }] },
    send: async input => {
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-late')
      const error = new Error('等待 WorkBuddy 响应超时（95 秒）')
      error.sessionId = 'wb-late'
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-late', projectId: 'p-late',
      activityDir: path.join(root, 'activity'), duplicateWindowMs: 600000,
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 10,
    })
    const call = async (name, args) => {
      const response = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      return response.result
    }
    const timedOut = await call('workbuddy_send', { text: '请完成任务' })
    assert.equal(timedOut.isError, true)
    // Fail-closed first bind: a timeout is not proof of which chat received the
    // send, so NO conversation binding may be persisted by callbacks or a read.
    assert.match(timedOut.content[0].text, /尚未绑定到本对话/)
    assert.equal(dispatchLedger.workerSessionFor(projectRoot, { conversationId: 'conv-late', platformId: 'workbuddy' }), null)
    assert.equal(dispatchLedger.snapshot(projectRoot).dispatches[0].status, 'running')
    finished = true
    // The timeout still chases the dispatch against its own recorded sessionId;
    // a late reply closes the original dispatch without re-sending.
    let dispatch = null
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
      if (dispatch && dispatch.status === 'delivered') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(dispatch.status, 'delivered')
    assert.equal(dispatch.sessionId, 'wb-late')
    assert.match(dispatch.responseExcerpt, /迟到的最终答复/)
    assert.equal(dispatchLedger.workerSessionFor(projectRoot, { conversationId: 'conv-late', platformId: 'workbuddy' }), null, 'reconciliation must not create a binding from a timeout')
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('an unbound busy desktop is never tracked nor attributed as running', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-unbound-busy-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  const adapter = {
    status: async () => ({ available: true, busy: true, sessionId: 'some-other-chat' }),
    read: async () => ({ sessionId: 'some-other-chat', busy: true, messages: [] }),
    send: async () => { const error = new Error('等待 WorkBuddy 响应超时'); error.uncertain = true; throw error },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-unbound', projectId: 'p-unbound',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger,
    })
    // No worker session is bound for this conversation, so tracking must refuse.
    assert.equal(server.trackWorkBuddyDispatch({ pollIntervalMs: 10 }), null)
    // A timed-out send with an unrelated busy read-back must stay uncertain,
    // never running: the desktop's busy session is not this dispatch.
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '无绑定任务' } } })
    assert.equal(result.result.isError, true)
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.equal(dispatch.status, 'uncertain')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('automatic tracking reconciles a late reply back to the original dispatchId idempotently', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-track-late-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let finished = false
  const adapter = {
    status: async () => ({ available: true, busy: !finished, sessionId: 'wb-track' }),
    read: async () => finished
      ? { sessionId: 'wb-track', busy: false, messages: [{ role: 'user', text: '自动追踪任务' }, { role: 'assistant', text: '追踪后的最终答复' }] }
      : { sessionId: 'wb-track', busy: true, messages: [{ role: 'user', text: '自动追踪任务' }] },
    send: async input => {
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-track')
      const error = new Error('等待 WorkBuddy 响应超时（95 秒）')
      error.sessionId = 'wb-track'
      error.uncertain = true
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-track', projectId: 'p-track',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 10,
    })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '自动追踪任务' } } })
    assert.equal(result.result.isError, true)
    const before = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.ok(before.id)
    // The send timeout already attached bounded automatic tracking for the
    // same dispatchId; a second attach returns the same handle (one tracker).
    const handle = server.trackWorkBuddyDispatch({ dispatchId: before.id, pollIntervalMs: 10, maxPolls: 100 })
    assert.ok(handle, 'tracking must attach once the session is bound')
    assert.equal(handle.dispatchId, before.id)
    assert.equal(handle.sessionId, 'wb-track')
    assert.equal(server.trackers.size, 1, 'at most one tracker per dispatch')
    finished = true
    // Wait for the poll to reconcile the late reply.
    const deadline = Date.now() + 3000
    let delivered = null
    while (Date.now() < deadline) {
      delivered = dispatchLedger.snapshot(projectRoot).dispatches.find(item => item.id === before.id)
      if (delivered && delivered.status === 'delivered') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(delivered.status, 'delivered')
    assert.equal(delivered.sessionId, 'wb-track')
    assert.match(delivered.responseExcerpt, /追踪后的最终答复/)
    assert.equal(delivered.terminalSource, 'auto-readback', 'the trusted read-back must record its terminal provenance atomically')
    handle.cancel()
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('automatic tracking never resends the dispatch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-track-noresend-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let sends = 0
  let finished = false
  const adapter = {
    status: async () => ({ available: true, busy: !finished, sessionId: 'wb-nore' }),
    read: async () => finished
      ? { sessionId: 'wb-nore', busy: false, messages: [{ role: 'user', text: '不重发任务' }, { role: 'assistant', text: '不重发的最终答复' }] }
      : { sessionId: 'wb-nore', busy: true, messages: [{ role: 'user', text: '不重发任务' }] },
    send: async input => {
      sends += 1
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-nore')
      const error = new Error('等待 WorkBuddy 响应超时')
      error.sessionId = 'wb-nore'
      error.uncertain = true
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-nore', projectId: 'p-nore',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger,
    })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '不重发任务' } } })
    assert.equal(result.result.isError, true)
    const dispatchId = dispatchLedger.snapshot(projectRoot).dispatches[0].id
    const sendsAfterTimeout = sends
    const handle = server.trackWorkBuddyDispatch({ dispatchId, pollIntervalMs: 10, maxPolls: 100 })
    assert.ok(handle)
    finished = true
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const item = dispatchLedger.snapshot(projectRoot).dispatches.find(d => d.id === dispatchId)
      if (item && item.status === 'delivered') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(sends, sendsAfterTimeout, 'tracking must only read back, never resend')
    handle.cancel()
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('workbuddy_send timeout automatically starts tracking and reconciles the late reply', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-auto-track-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let finished = false
  const adapter = {
    status: async () => ({ available: true, busy: !finished, sessionId: 'wb-auto' }),
    read: async () => finished
      ? { sessionId: 'wb-auto', busy: false, messages: [{ role: 'user', text: '自动接线任务' }, { role: 'assistant', text: '自动接线的最终答复' }] }
      : { sessionId: 'wb-auto', busy: true, messages: [{ role: 'user', text: '自动接线任务' }] },
    send: async input => {
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-auto')
      const error = new Error('等待 WorkBuddy 响应超时')
      error.sessionId = 'wb-auto'
      error.uncertain = true
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-auto', projectId: 'p-auto',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 10,
    })
    // The tool call itself must kick off tracking: no manual trackWorkBuddyDispatch.
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '自动接线任务' } } })
    assert.equal(result.result.isError, true)
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.ok(dispatch.id)
    assert.equal(dispatch.status, 'running', 'bound busy must mark the dispatch running before tracking reconciles')
    // A tracker must already be registered for this dispatchId.
    assert.ok(server.trackers.has(dispatch.id), 'send timeout must register a tracker for the dispatch')
    finished = true
    const deadline = Date.now() + 3000
    let delivered = null
    while (Date.now() < deadline) {
      delivered = dispatchLedger.snapshot(projectRoot).dispatches.find(item => item.id === dispatch.id)
      if (delivered && delivered.status === 'delivered') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(delivered.status, 'delivered', 'automatic tracking must reconcile the late reply without a manual call')
    assert.equal(delivered.sessionId, 'wb-auto')
    assert.match(delivered.responseExcerpt, /自动接线的最终答复/)
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a restarted process resumes tracking for the same dispatchId', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-restart-track-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let finished = false
  const makeAdapter = () => ({
    status: async () => ({ available: true, busy: !finished, sessionId: 'wb-restart' }),
    read: async () => finished
      ? { sessionId: 'wb-restart', busy: false, messages: [{ role: 'user', text: '重开恢复任务' }, { role: 'assistant', text: '重开后的最终答复' }] }
      : { sessionId: 'wb-restart', busy: true, messages: [{ role: 'user', text: '重开恢复任务' }] },
    send: async input => {
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-restart')
      const error = new Error('等待 WorkBuddy 响应超时')
      error.sessionId = 'wb-restart'
      error.uncertain = true
      throw error
    },
  })
  const makeServer = () => createWorkBuddyMcpServer({
    adapter: makeAdapter(), projectRoot, conversationId: 'conv-restart', projectId: 'p-restart',
    getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
    confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 10,
  })
  try {
    const first = makeServer()
    const timedOut = await first.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '重开恢复任务' } } })
    assert.equal(timedOut.result.isError, true)
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.ok(dispatch.id)
    // The timeout already recorded the verified session on the dispatch.
    assert.equal(dispatch.sessionId, 'wb-restart', 'the dispatch must be bound to the verified session before restart')
    // Simulate process restart: the first server is closed, its timers cleared.
    first.close()
    // A fresh server resumes tracking through the real restart entry point,
    // recovering the SAME active dispatchId from the ledger — only because its
    // sessionId already equals the verified bound session.
    const second = makeServer()
    const resumed = second.resumeWorkBuddyTracking()
    assert.equal(resumed.length, 1, 'exactly one active dispatch must be resumed for the verified binding')
    assert.equal(resumed[0].dispatchId, dispatch.id)
    assert.equal(resumed[0].sessionId, 'wb-restart')
    finished = true
    const deadline = Date.now() + 3000
    let delivered = null
    while (Date.now() < deadline) {
      delivered = dispatchLedger.snapshot(projectRoot).dispatches.find(item => item.id === dispatch.id)
      if (delivered && delivered.status === 'delivered') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(delivered.status, 'delivered')
    assert.equal(delivered.sessionId, 'wb-restart')
    second.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('duplicate tracking for one dispatchId returns the same handle', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-dup-track-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  const adapter = {
    status: async () => ({ available: true, busy: true, sessionId: 'wb-dup' }),
    read: async () => ({ sessionId: 'wb-dup', busy: true, messages: [{ role: 'user', text: '重复追踪任务' }] }),
    send: async input => {
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-dup')
      const error = new Error('等待 WorkBuddy 响应超时')
      error.sessionId = 'wb-dup'
      error.uncertain = true
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-dup', projectId: 'p-dup',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger,
    })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '重复追踪任务' } } })
    assert.equal(result.result.isError, true)
    const dispatchId = dispatchLedger.snapshot(projectRoot).dispatches[0].id
    const first = server.trackWorkBuddyDispatch({ dispatchId, pollIntervalMs: 10 })
    const second = server.trackWorkBuddyDispatch({ dispatchId, pollIntervalMs: 10 })
    assert.ok(first)
    assert.strictEqual(first, second, 'a second tracking request for the same dispatchId must return the existing handle')
    assert.equal(server.trackers.size, 1, 'at most one tracker per dispatch')
    first.cancel()
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a late reply is attributed to its own dispatchId, never another', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-attr-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let firstDone = false
  const adapter = {
    status: async () => ({ available: true, busy: !firstDone, sessionId: 'wb-attr' }),
    read: async () => firstDone
      ? { sessionId: 'wb-attr', busy: false, messages: [{ role: 'user', text: '归属任务' }, { role: 'assistant', text: '归属的最终答复' }] }
      : { sessionId: 'wb-attr', busy: true, messages: [{ role: 'user', text: '归属任务' }] },
    send: async input => {
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-attr')
      const error = new Error('等待 WorkBuddy 响应超时')
      error.sessionId = 'wb-attr'
      error.uncertain = true
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-attr', projectId: 'p-attr',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 10,
    })
    const call = () => server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '归属任务' } } })
    await call()
    await call()
    const dispatches = dispatchLedger.snapshot(projectRoot).dispatches
    assert.equal(dispatches.length, 1, 'the duplicate send must be blocked, leaving exactly one dispatch')
    const dispatchId = dispatches[0].id
    const handle = server.trackWorkBuddyDispatch({ dispatchId, pollIntervalMs: 10, maxPolls: 100 })
    assert.ok(handle)
    firstDone = true
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const item = dispatchLedger.snapshot(projectRoot).dispatches.find(d => d.id === dispatchId)
      if (item && item.status === 'delivered') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const final = dispatchLedger.snapshot(projectRoot).dispatches.find(d => d.id === dispatchId)
    assert.equal(final.status, 'delivered')
    assert.equal(final.sessionId, 'wb-attr')
    assert.match(final.responseExcerpt, /归属的最终答复/)
    handle.cancel()
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a slow read never overlaps the next poll and still reconciles', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-slow-read-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let finished = false
  let concurrentReads = 0
  let activeReads = 0
  const adapter = {
    status: async () => ({ available: true, busy: !finished, sessionId: 'wb-slow' }),
    read: async () => {
      activeReads += 1
      concurrentReads = Math.max(concurrentReads, activeReads)
      await new Promise(resolve => setTimeout(resolve, 30))
      const result = finished
        ? { sessionId: 'wb-slow', busy: false, messages: [{ role: 'user', text: '慢读任务' }, { role: 'assistant', text: '慢读后的最终答复' }] }
        : { sessionId: 'wb-slow', busy: true, messages: [{ role: 'user', text: '慢读任务' }] }
      activeReads -= 1
      return result
    },
    send: async input => {
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-slow')
      const error = new Error('等待 WorkBuddy 响应超时')
      error.sessionId = 'wb-slow'
      error.uncertain = true
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-slow', projectId: 'p-slow',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 5,
    })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '慢读任务' } } })
    assert.equal(result.result.isError, true)
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.ok(dispatch.id)
    // Let several polls run while reads are slow (30ms each) and interval is 5ms.
    finished = true
    const deadline = Date.now() + 3000
    let delivered = null
    while (Date.now() < deadline) {
      delivered = dispatchLedger.snapshot(projectRoot).dispatches.find(item => item.id === dispatch.id)
      if (delivered && delivered.status === 'delivered') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(concurrentReads, 1, 'serial polling must never overlap two reads')
    assert.equal(delivered.status, 'delivered')
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a read that resolves after close is dropped and never writes the ledger', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-hang-read-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let release = null
  let readCalls = 0
  const adapter = {
    status: async () => ({ available: true, busy: true, sessionId: 'wb-hang' }),
    read: async () => {
      readCalls += 1
      // The first read is the timeout handler's synchronous read-back; it must
      // return promptly. Subsequent reads are the tracker's polls: the first of
      // these hangs until we release it after close.
      if (readCalls >= 2) {
        await new Promise(resolve => { release = resolve })
        return { sessionId: 'wb-hang', busy: false, messages: [{ role: 'user', text: '悬挂读任务' }, { role: 'assistant', text: '悬挂读的最终答复' }] }
      }
      return { sessionId: 'wb-hang', busy: true, messages: [{ role: 'user', text: '悬挂读任务' }] }
    },
    send: async input => {
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-hang')
      const error = new Error('等待 WorkBuddy 响应超时')
      error.sessionId = 'wb-hang'
      error.uncertain = true
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-hang', projectId: 'p-hang',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 5,
    })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '悬挂读任务' } } })
    assert.equal(result.result.isError, true)
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.ok(dispatch.id)
    // Wait until a tracker poll is in flight (the hanging read), then close.
    let guard = 0
    while (!release && guard++ < 400) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(release, 'a tracker read must be in flight before close')
    server.close()
    // Now the hung read resolves with a final reply — it must be dropped.
    release()
    await new Promise(resolve => setTimeout(resolve, 100))
    const after = dispatchLedger.snapshot(projectRoot).dispatches.find(item => item.id === dispatch.id)
    assert.equal(after.status, 'running', 'a read resolving after close must not write a delivered result')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('resume does not recover a dispatch bound to an unverified session', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-resume-mismatch-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  const adapter = {
    status: async () => ({ available: true, busy: true, sessionId: 'wb-verified' }),
    read: async () => ({ sessionId: 'wb-verified', busy: true, messages: [{ role: 'user', text: '未匹配任务' }] }),
    send: async input => {
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-verified')
      const error = new Error('等待 WorkBuddy 响应超时')
      error.sessionId = 'wb-verified'
      error.uncertain = true
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-mismatch', projectId: 'p-mismatch',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 10,
    })
    await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '未匹配任务' } } })
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.ok(dispatch.id)
    // Corrupt the dispatch binding to a session other than the verified one.
    dispatchLedger.bindWorkerSession(projectRoot, { conversationId: 'conv-mismatch', platformId: 'workbuddy', sessionId: 'wb-other', projectId: 'p-mismatch', actor: 'adapter:workbuddy' })
    const resumed = server.resumeWorkBuddyTracking()
    assert.deepEqual(resumed, [], 'a dispatch bound to an unverified session must not be resumed')
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a transient read failure does not kill the poll and the late reply still delivers', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-transient-read-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let finished = false
  let readCalls = 0
  const adapter = {
    status: async () => ({ available: true, busy: !finished, sessionId: 'wb-transient' }),
    read: async () => {
      readCalls += 1
      // First poll(s) fail transiently (return null), then succeed once finished.
      if (readCalls <= 2) return null
      return finished
        ? { sessionId: 'wb-transient', busy: false, messages: [{ role: 'user', text: '瞬时失败任务' }, { role: 'assistant', text: '瞬时失败后的最终答复' }] }
        : { sessionId: 'wb-transient', busy: true, messages: [{ role: 'user', text: '瞬时失败任务' }] }
    },
    send: async input => {
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-transient')
      const error = new Error('等待 WorkBuddy 响应超时')
      error.sessionId = 'wb-transient'
      error.uncertain = true
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-transient', projectId: 'p-transient',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 5,
    })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '瞬时失败任务' } } })
    assert.equal(result.result.isError, true)
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.ok(dispatch.id)
    // A transient read failure must NOT stop the poll loop; the tracker stays
    // registered and keeps polling until the late reply arrives.
    finished = true
    const deadline = Date.now() + 3000
    let delivered = null
    while (Date.now() < deadline) {
      delivered = dispatchLedger.snapshot(projectRoot).dispatches.find(item => item.id === dispatch.id)
      if (delivered && delivered.status === 'delivered') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(delivered.status, 'delivered', 'a transient first-read failure must not abort delivery of the late reply')
    assert.equal(delivered.sessionId, 'wb-transient')
    assert.match(delivered.responseExcerpt, /瞬时失败后的最终答复/)
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// --- WB-SEND-CONFIRM-1229: wait=false must verify a NEW user message, not a click ---

function makeNativeAdapter({ initialMessages = [], mutateAfterSubmit = null } = {}) {
  const messages = initialMessages.map(message => ({ ...message }))
  const reads = []
  let submitted = false
  const read = async () => {
    // After the first submit, allow the test to inject the post-send messages.
    if (submitted && mutateAfterSubmit) { const next = mutateAfterSubmit(); messages.length = 0; messages.push(...(next || [])) }
    const snapshot = { sessionId: 'wb-native', busy: false, messages: messages.map(message => ({ ...message })) }
    reads.push(snapshot.messages.map(message => message.role + ':' + message.text))
    return snapshot
  }
  return {
    deps: {
      isAutomationReady: async () => true,
      readWorkBuddyConversation: read,
      submitWorkBuddyMessage: async () => { submitted = true; return { ok: true, sessionId: 'wb-native' } },
      openWorkBuddyConversation: async () => {},
      startNewWorkBuddyConversation: async () => {},
      setWorkBuddyModel: async () => ({ ok: true }),
    },
    markSubmitted: () => { submitted = true },
    reads,
  }
}

test('wait=false: 有点击但无新消息 → uncertain（不带 sent）', async () => {
  const native = makeNativeAdapter({ initialMessages: [{ role: 'user', text: '旧任务' }] })
  const adapter = createPlatformAdapter(9333, native.deps)
  let err = null
  try {
    await adapter.send({ text: '新任务', wait: false, timeoutMs: 500 })
  } catch (e) { err = e }
  assert.ok(err, 'must reject when no new message appears')
  assert.equal(err.uncertain, true)
  assert.equal(err.deliveryUnconfirmed, true)
  assert.equal(err.sessionId, 'wb-native')
})

test('wait=false: 同文历史消息不能充当证据 → uncertain', async () => {
  // The baseline already contains an identical user message; the send does NOT
  // add a new one, so the historical text must not count as this round's delivery.
  let first = true
  const messages = [{ role: 'user', text: '重复文本' }]
  const deps = {
    isAutomationReady: async () => true,
    readWorkBuddyConversation: async () => ({ sessionId: 'wb-native', busy: false, messages: messages.map(m => ({ ...m })) }),
    submitWorkBuddyMessage: async () => { first = false; return { ok: true, sessionId: 'wb-native' } },
    openWorkBuddyConversation: async () => {},
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
  }
  const adapter = createPlatformAdapter(9333, deps)
  let err = null
  try { await adapter.send({ text: '重复文本', wait: false, timeoutMs: 500 }) } catch (e) { err = e }
  assert.ok(err, 'identical historical text must not count as a new delivery')
  assert.equal(err.uncertain, true)
})

test('wait=false: 目标会话不符 → uncertain', async () => {
  let afterSubmit = false
  const deps = {
    isAutomationReady: async () => true,
    readWorkBuddyConversation: async () => ({ sessionId: afterSubmit ? 'wb-other' : 'wb-native', busy: false, messages: [{ role: 'user', text: '任务' }] }),
    submitWorkBuddyMessage: async () => { afterSubmit = true; return { ok: true, sessionId: 'wb-native' } },
    openWorkBuddyConversation: async () => {},
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
  }
  const adapter = createPlatformAdapter(9333, deps)
  let err = null
  try { await adapter.send({ text: '任务', wait: false, timeoutMs: 500 }) } catch (e) { err = e }
  assert.ok(err, 'a session switch must not confirm delivery')
  assert.equal(err.uncertain, true)
  assert.equal(err.deliveryUnconfirmed, true)
  assert.equal(err.sessionId, 'wb-native', 'must keep the trusted bound session, never the switched one')
})

test('wait=false: 成功一次（新增匹配用户消息）→ sent + accepted', async () => {
  const native = makeNativeAdapter({ initialMessages: [{ role: 'user', text: '旧任务' }] })
  let phase = 0
  native.deps.readWorkBuddyConversation = async () => {
    if (phase === 0) return { sessionId: 'wb-native', busy: false, messages: [{ role: 'user', text: '旧任务' }] }
    return { sessionId: 'wb-native', busy: false, messages: [{ role: 'user', text: '旧任务' }, { role: 'user', text: '新任务' }] }
  }
  native.deps.submitWorkBuddyMessage = async () => { phase = 1; return { ok: true, sessionId: 'wb-native' } }
  const adapter = createPlatformAdapter(9333, native.deps)
  const result = await adapter.send({ text: '新任务', wait: false, timeoutMs: 5000 })
  assert.equal(result.sent, true)
  assert.equal(result.accepted, true)
  assert.equal(result.sessionId, 'wb-native')
})

test('wait=false: 超时不重发（submit 仅调用一次）', async () => {
  let submits = 0
  const deps = {
    isAutomationReady: async () => true,
    readWorkBuddyConversation: async () => ({ sessionId: 'wb-native', busy: false, messages: [{ role: 'user', text: '旧任务' }] }),
    submitWorkBuddyMessage: async () => { submits += 1; return { ok: true, sessionId: 'wb-native' } },
    openWorkBuddyConversation: async () => {},
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
  }
  const adapter = createPlatformAdapter(9333, deps)
  let err = null
  try { await adapter.send({ text: '新任务', wait: false, timeoutMs: 300 }) } catch (e) { err = e }
  assert.ok(err, 'timeout must be uncertain')
  assert.equal(err.uncertain, true)
  assert.equal(err.deliveryUnconfirmed, true)
  assert.equal(submits, 1, 'must never resend after a timeout')
})

test('detectNewUserMessage: 无新增 / 重复旧文本 / 目标不符 / 成功 的纯函数判定', () => {
  const baseline = { sessionId: 's1', userCount: 1 }
  // success: new user message beyond baseline matches submitted text
  assert.equal(detectNewUserMessage(baseline, { sessionId: 's1', messages: [{ role: 'user', text: '旧' }, { role: 'user', text: '新任务' }] }, '新任务').matched, true)
  // no new message
  assert.equal(detectNewUserMessage(baseline, { sessionId: 's1', messages: [{ role: 'user', text: '旧' }] }, '新任务').matched, false)
  // identical historical text only (count unchanged) — not evidence
  assert.equal(detectNewUserMessage({ sessionId: 's1', userCount: 1 }, { sessionId: 's1', messages: [{ role: 'user', text: '重复' }] }, '重复').matched, false)
  // session mismatch
  assert.equal(detectNewUserMessage({ sessionId: 's1', userCount: 0 }, { sessionId: 's2', messages: [{ role: 'user', text: '新任务' }] }, '新任务').matched, false)
  // new message but text mismatch
  assert.equal(detectNewUserMessage({ sessionId: 's1', userCount: 1 }, { sessionId: 's1', messages: [{ role: 'user', text: '旧' }, { role: 'user', text: '别的' }] }, '新任务').matched, false)
  // new message with whitespace normalization matches
  assert.equal(detectNewUserMessage({ sessionId: 's1', userCount: 0 }, { sessionId: 's1', messages: [{ role: 'user', text: '  新任务\n' }] }, '新任务').matched, true)
  // a read without a sessionId can never confirm delivery, even with matching text
  assert.deepEqual(detectNewUserMessage(baseline, { sessionId: '', messages: [{ role: 'user', text: '旧' }, { role: 'user', text: '新任务' }] }, '新任务'), { matched: false, reason: 'missing-session-id' })
  assert.deepEqual(detectNewUserMessage(baseline, { sessionId: null, messages: [{ role: 'user', text: '旧' }, { role: 'user', text: '新任务' }] }, '新任务'), { matched: false, reason: 'missing-session-id' })
  // missing baseline user count is fail-closed, never treated as zero
  assert.deepEqual(detectNewUserMessage({ sessionId: 's1' }, { sessionId: 's1', messages: [{ role: 'user', text: '新任务' }] }, '新任务'), { matched: false, reason: 'baseline-missing' })
})

test('wait=false: 基线读取失败不把历史同文当新增 → uncertain 且不提交', async () => {
  let reads = 0
  let submits = 0
  const deps = {
    isAutomationReady: async () => true,
    readWorkBuddyConversation: async () => {
      reads += 1
      if (reads === 1) throw new Error('读取基线失败')
      return { sessionId: 'wb-native', busy: false, messages: [{ role: 'user', text: '重复文本' }, { role: 'assistant', text: '历史答复' }] }
    },
    submitWorkBuddyMessage: async () => { submits += 1; return { ok: true, sessionId: 'wb-native' } },
    openWorkBuddyConversation: async () => {},
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
  }
  const adapter = createPlatformAdapter(9333, deps)
  let err = null
  try { await adapter.send({ text: '重复文本', wait: false, timeoutMs: 500, workerSessionId: 'wb-native' }) } catch (e) { err = e }
  assert.ok(err, 'a missing baseline must not confirm delivery')
  assert.equal(err.uncertain, true)
  assert.equal(err.deliveryUnconfirmed, true)
  assert.equal(err.notSubmitted, true)
  assert.equal(err.sessionId, 'wb-native')
  assert.equal(submits, 0, 'must not click submit when the baseline could not be read')
})

test('wait=false: 缺失 sessionId 的读回不能确认送达 → uncertain 且保留可信绑定', async () => {
  let afterSubmit = false
  const deps = {
    isAutomationReady: async () => true,
    readWorkBuddyConversation: async () => {
      if (!afterSubmit) return { sessionId: 'wb-native', busy: false, messages: [{ role: 'user', text: '旧任务' }] }
      return { sessionId: null, busy: false, messages: [{ role: 'user', text: '旧任务' }, { role: 'user', text: '新任务' }] }
    },
    submitWorkBuddyMessage: async () => { afterSubmit = true; return { ok: true } },
    openWorkBuddyConversation: async () => {},
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
  }
  const adapter = createPlatformAdapter(9333, deps)
  let err = null
  try { await adapter.send({ text: '新任务', wait: false, timeoutMs: 500, workerSessionId: 'wb-native' }) } catch (e) { err = e }
  assert.ok(err, 'a read without sessionId must not confirm delivery')
  assert.equal(err.uncertain, true)
  assert.equal(err.deliveryUnconfirmed, true)
  assert.equal(err.sessionId, 'wb-native', 'must keep the trusted bound session')
})

test('MCP catch: 送达未确认且同会话 busy 仍为 uncertain，不记为 running', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-unconfirmed-busy-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  const adapter = {
    status: async () => ({ available: true, busy: true, sessionId: 'wb-same' }),
    read: async () => ({ sessionId: 'wb-same', busy: true, messages: [{ role: 'user', text: '旧任务' }] }),
    send: async () => {
      const error = new Error('WorkBuddy 已点击发送但未在本轮读到匹配的新用户消息，送达状态未确认')
      error.uncertain = true
      error.deliveryUnconfirmed = true
      error.sessionId = 'wb-same'
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-unconfirmed', projectId: 'p-unconfirmed',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 10000,
    })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '新任务' } } })
    assert.equal(result.result.isError, true)
    assert.match(result.result.content[0].text, /"attemptStatus":"uncertain"/)
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.equal(dispatch.status, 'uncertain')
    assert.equal(dispatch.sessionId, 'wb-same')
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('MCP catch: 提交前基线失败保持 uncertain 且不启动追踪、不重发', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-baseline-missing-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let sends = 0
  const adapter = {
    status: async () => ({ available: true, busy: true, sessionId: 'wb-base' }),
    read: async () => ({ sessionId: 'wb-base', busy: true, messages: [{ role: 'user', text: '重复文本' }, { role: 'assistant', text: '历史答复' }] }),
    send: async () => {
      sends += 1
      const error = new Error('WorkBuddy 发送前未能确认目标会话和消息基线，未提交消息')
      error.uncertain = true
      error.deliveryUnconfirmed = true
      error.notSubmitted = true
      error.sessionId = 'wb-base'
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-baseline-missing', projectId: 'p-baseline-missing',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 10,
    })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '重复文本' } } })
    assert.equal(result.result.isError, true)
    assert.equal(sends, 1)
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.equal(dispatch.status, 'uncertain')
    assert.equal(server.trackers.size, 0, 'a pre-submit failure must not start chase tracking')
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// --- WB-READ-BIND-1229: bound read and first-bind must be fail-closed across a session switch ---

test('adapter.read: 打开绑定会话后前台切到另一会话 → 拒绝返回另一会话的消息', async () => {
  let foreground = 'wb-A'
  const deps = {
    isAutomationReady: async () => true,
    // Simulate: after openConversation("wb-A"), the foreground chat is switched
    // to "wb-B" before the read lands.
    openWorkBuddyConversation: async (port, id) => { foreground = 'wb-B' },
    readWorkBuddyConversation: async () => ({ sessionId: foreground, busy: false, messages: [{ role: 'assistant', text: 'B 的答复' }] }),
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
  }
  const adapter = createPlatformAdapter(9333, deps)
  let err = null
  try { await adapter.read({ limit: 20, workerSessionId: 'wb-A' }) } catch (e) { err = e }
  assert.ok(err, 'a read whose sessionId differs from the bound session must be rejected')
  assert.equal(err.sessionMismatch, true)
  assert.equal(err.sessionId, 'wb-B')
  assert.match(err.message, /拒绝返回其他会话的消息/)
})

test('adapter.read: 打开绑定会话后读回无 sessionId → 拒绝返回', async () => {
  const deps = {
    isAutomationReady: async () => true,
    openWorkBuddyConversation: async () => {},
    readWorkBuddyConversation: async () => ({ sessionId: null, busy: false, messages: [{ role: 'assistant', text: '无归属' }] }),
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
  }
  const adapter = createPlatformAdapter(9333, deps)
  let err = null
  try { await adapter.read({ workerSessionId: 'wb-A' }) } catch (e) { err = e }
  assert.ok(err, 'a read without a sessionId cannot prove which chat was read')
  assert.equal(err.sessionMismatch, true)
})

test('adapter.read: 会话一致时正常返回', async () => {
  const deps = {
    isAutomationReady: async () => true,
    openWorkBuddyConversation: async () => {},
    readWorkBuddyConversation: async () => ({ sessionId: 'wb-A', busy: false, messages: [{ role: 'assistant', text: 'A 的答复' }] }),
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
  }
  const adapter = createPlatformAdapter(9333, deps)
  const state = await adapter.read({ limit: 20, workerSessionId: 'wb-A' })
  assert.equal(state.sessionId, 'wb-A')
  assert.equal(state.messages[0].text, 'A 的答复')
})

test('workbuddy_read: 绑定会话读回被切走时不把另一会话的答复归属到本绑定', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-read-bind-switch-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  // Bind conv-read to wb-A; the adapter's read simulates the foreground being
  // switched to wb-B after openConversation, so the read-back mismatches.
  const adapter = {
    status: async () => ({ available: true, busy: false, sessionId: 'wb-A' }),
    read: async () => { const e = new Error('WorkBuddy 打开的目标会话与绑定不一致'); e.sessionMismatch = true; e.sessionId = 'wb-B'; throw e },
    send: async () => ({ sent: true, sessionId: 'wb-A', text: 'ok' }),
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-read-switch', projectId: 'p-read-switch',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger,
    })
    dispatchLedger.bindWorkerSession(projectRoot, { conversationId: 'conv-read-switch', platformId: 'workbuddy', sessionId: 'wb-A', projectId: 'p-read-switch', actor: 'adapter:workbuddy' })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_read', arguments: {} } })
    assert.equal(result.result.isError, true, 'a mismatched read-back must be an error, not a returned message')
    assert.match(result.result.content[0].text, /不一致|工具执行失败/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('adapter.send wait=true: 首次发送后若无法核实本次会话 ID → 拒绝绑定，不落到前台当前会话', async () => {
  // sendMessage resolves but without a verifiable sessionId (reply matched on a
  // read that carried no sessionId). First-bind must refuse rather than fall
  // back to whatever the foreground shows.
  let foreground = null
  const deps = {
    isAutomationReady: async () => true,
    openWorkBuddyConversation: async () => {},
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
    readWorkBuddyConversation: async () => ({ sessionId: foreground, busy: false, messages: [{ role: 'user', text: '任务' }, { role: 'assistant', text: '答复' }] }),
    sendWorkBuddyMessage: async () => ({ ok: true, text: '答复', status: '已完成', sessionId: null }),
  }
  const adapter = createPlatformAdapter(9333, deps)
  let err = null
  try { await adapter.send({ text: '任务', wait: true }) } catch (e) { err = e }
  assert.ok(err, 'first send without a verified sessionId must not bind a session')
  assert.equal(err.uncertain, true)
  assert.match(err.message, /未能核实本次回复的原生会话 ID/)
})

test('adapter.send wait=true: 已绑定会话回复到另一会话 → 拒绝记账', async () => {
  const deps = {
    isAutomationReady: async () => true,
    openWorkBuddyConversation: async () => {},
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
    readWorkBuddyConversation: async () => ({ sessionId: 'wb-A', busy: false, messages: [{ role: 'user', text: '任务' }, { role: 'assistant', text: '答复' }] }),
    sendWorkBuddyMessage: async () => ({ ok: true, text: '答复', status: '已完成', sessionId: 'wb-B' }),
  }
  const adapter = createPlatformAdapter(9333, deps)
  let err = null
  try { await adapter.send({ text: '任务', wait: true, workerSessionId: 'wb-A' }) } catch (e) { err = e }
  assert.ok(err, 'a reply attributed to a different session than the bound one must be rejected')
  assert.equal(err.sessionMismatch, true)
  assert.equal(err.sessionId, 'wb-A')
})

// --- WB-BIND-FAILCLOSED-1230: touched/failed sends never bind a first-send session ---

test('adapter.send wait=true: 已绑定会话的成功回执缺少 sessionId → uncertain 且保留原绑定', async () => {
  const deps = {
    isAutomationReady: async () => true,
    openWorkBuddyConversation: async () => {},
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
    readWorkBuddyConversation: async () => ({ sessionId: 'wb-A', busy: false, messages: [] }),
    sendWorkBuddyMessage: async () => ({ ok: true, text: '答复', status: '已完成', sessionId: null }),
  }
  const adapter = createPlatformAdapter(9333, deps)
  let err = null
  try { await adapter.send({ text: '任务', wait: true, workerSessionId: 'wb-A' }) } catch (e) { err = e }
  assert.ok(err, 'a bound success without a verified sessionId must not be reported as delivered')
  assert.equal(err.uncertain, true)
  assert.equal(err.deliveryUnconfirmed, true)
  assert.equal(err.sessionId, 'wb-A')
  assert.match(err.message, /未能核实原生会话 ID/)
})

test('adapter.send wait=true: 首次发送回调观察到另一会话，最终确认 ID 不一致 → 拒绝绑定', async () => {
  const deps = {
    isAutomationReady: async () => true,
    openWorkBuddyConversation: async () => {},
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
    readWorkBuddyConversation: async () => ({ sessionId: null, busy: false, messages: [] }),
    sendWorkBuddyMessage: async (port, text, options) => {
      if (typeof options.onRunning === 'function') options.onRunning({ sessionId: 'wb-B' })
      return { ok: true, text: '答复', status: '已完成', sessionId: 'wb-A' }
    },
  }
  const adapter = createPlatformAdapter(9333, deps)
  const reported = []
  let err = null
  try { await adapter.send({ text: '任务', wait: true, onSessionId: id => reported.push(id) }) } catch (e) { err = e }
  assert.ok(err, 'an early observed sessionId different from the final confirmed one must be rejected')
  assert.equal(err.sessionMismatch, true)
  assert.deepEqual(reported, [], 'the conflicting first-send session must not be reported as a binding')
})

test('MCP: 首次发送回调观察到的会话与最终确认不一致 → 不绑定、不交付', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-firstbind-conflict-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  const adapter = {
    status: async () => ({ available: true, busy: false }),
    read: async () => ({ sessionId: 'wb-A', busy: false, messages: [] }),
    send: async input => {
      if (typeof input.onDispatched === 'function') input.onDispatched({ sessionId: 'wb-B' })
      return { sent: true, text: 'ok', sessionId: 'wb-A' }
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-firstbind-conflict', projectId: 'p-firstbind-conflict',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger,
    })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '首次绑定冲突任务' } } })
    assert.equal(result.result.isError, true)
    assert.match(result.result.content[0].text, /不一致/)
    assert.equal(dispatchLedger.workerSessionFor(projectRoot, { conversationId: 'conv-firstbind-conflict', platformId: 'workbuddy' }), null, 'a conflicting first send must not persist any binding')
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.equal(dispatch.status, 'uncertain', 'a conflicting first send must not be recorded as delivered')
    assert.equal(dispatch.recoveryBlocked, true, 'the conflict must be persisted on the dispatch so recovery cannot claim it')
    assert.equal(server.trackWorkBuddyDispatch({ dispatchId: dispatch.id, pollIntervalMs: 10 }), null, 'a session-conflict dispatch must never be auto-tracked')
    assert.deepEqual(server.resumeWorkBuddyTracking(), [], 'a session-conflict dispatch must never be resumed')
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('MCP: 已绑定会话的成功回执缺少 sessionId → uncertain、不交付、原绑定保留', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-bound-missing-id-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  const adapter = {
    status: async () => ({ available: true, busy: false, sessionId: 'wb-A' }),
    read: async () => ({ sessionId: 'wb-A', busy: false, messages: [] }),
    send: async () => ({ sent: true, text: 'ok' }),
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-bound-missing', projectId: 'p-bound-missing',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger,
    })
    dispatchLedger.bindWorkerSession(projectRoot, { conversationId: 'conv-bound-missing', platformId: 'workbuddy', sessionId: 'wb-A', projectId: 'p-bound-missing', actor: 'adapter:workbuddy' })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '已绑定缺会话 ID 的任务' } } })
    assert.equal(result.result.isError, true)
    assert.match(result.result.content[0].text, /attemptStatus":"uncertain"/)
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.equal(dispatch.status, 'uncertain', 'missing confirmed sessionId must never be delivered')
    assert.equal(dispatchLedger.workerSessionFor(projectRoot, { conversationId: 'conv-bound-missing', platformId: 'workbuddy' }).sessionId, 'wb-A')
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('MCP: 失败回执在原生读回阻塞前已写入 uncertain，不滞留在 pending', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-receipt-before-read-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let releaseRead = null
  const adapter = {
    status: async () => ({ available: true, busy: true, sessionId: 'wb-slow' }),
    read: async () => { await new Promise(resolve => { releaseRead = resolve }); return { sessionId: 'wb-slow', busy: false, messages: [{ role: 'user', text: '慢读回执任务' }] } },
    send: async () => { const error = new Error('等待 WorkBuddy 响应超时'); error.uncertain = true; error.sessionId = 'wb-slow'; throw error },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-receipt-order', projectId: 'p-receipt-order',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 10,
    })
    const pending = server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '慢读回执任务' } } })
    let guard = 0
    while (!releaseRead && guard++ < 400) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(releaseRead, 'the native read-back must be blocked before we inspect the ledger')
    const mid = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.ok(mid && mid.id, 'the pending dispatch must exist before the read completes')
    assert.equal(mid.status, 'uncertain', 'the receipt must be written before awaiting the native read')
    releaseRead()
    const result = await pending
    assert.equal(result.result.isError, true)
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// --- RECEIPT-WRITE-VISIBLE-1230: a lock-contention receipt failure is visible ---

test('MCP: a failed receipt write is reported to the caller instead of silently leaving the ledger pending', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-receipt-write-fail-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  const adapter = {
    status: async () => ({ available: true, busy: false }),
    read: async () => ({ sessionId: 'wb-A', busy: false, messages: [] }),
    send: async () => { const error = new Error('等待 WorkBuddy 响应超时'); error.uncertain = true; error.sessionId = 'wb-A'; throw error },
  }
  const brokenLedger = { ...dispatchLedger, auditExternalReceipt: () => { throw new Error('回执锁占用') } }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-receipt-fail', projectId: 'p-receipt-fail', dispatchLedger: brokenLedger,
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }),
    })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '回执写入失败任务' } } })
    assert.equal(result.result.isError, true)
    assert.match(result.result.content[0].text, /账本回执写入失败/)
    assert.match(result.result.content[0].text, /回执锁占用/)
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.equal(dispatch.status, 'pending', 'the ledger record really is still pending when the receipt write keeps failing')
    server.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// --- BASELINE-TRACK-1230: late tracking never claims a reply that existed before the send ---

test('MCP: tracking with a baseline ignores historical replies and only delivers on a fresh reply', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-track-baseline-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let finished = false
  const baseMessages = () => [{ role: 'user', text: '基线任务' }, { role: 'assistant', text: '旧答复', id: 'old-a' }]
  const adapter = {
    status: async () => ({ available: true, busy: false, sessionId: 'wb-base' }),
    read: async () => ({
      sessionId: 'wb-base', busy: false,
      messages: finished ? [...baseMessages(), { role: 'assistant', text: '新答复', id: 'new-a' }] : baseMessages(),
    }),
    send: async input => {
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-base')
      const error = new Error('等待 WorkBuddy 响应超时')
      error.uncertain = true; error.sessionId = 'wb-base'; error.baselineUserCount = 1; error.baselineAgentIds = ['old-a']
      throw error
    },
  }
  try {
    const server = createWorkBuddyMcpServer({
      adapter, projectRoot, conversationId: 'conv-baseline', projectId: 'p-baseline',
      getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
      confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 10,
    })
    const result = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '基线任务' } } })
    assert.equal(result.result.isError, true)
    await new Promise(resolve => setTimeout(resolve, 120))
    const before = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.notEqual(before.status, 'delivered', 'the pre-existing old reply must not complete this dispatch')
    finished = true
    let delivered = null
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      delivered = dispatchLedger.snapshot(projectRoot).dispatches[0]
      if (delivered && delivered.status === 'delivered') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(delivered.status, 'delivered')
    assert.match(delivered.responseExcerpt, /新答复/)
    assert.doesNotMatch(delivered.responseExcerpt, /旧答复/)
    server.close()
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- READ-KEEPS-ID-1230: adapter.read keeps native message ids for baseline filtering ---
test('adapter.read preserves native message ids so baseline reply filtering can work', async () => {
  const deps = {
    isAutomationReady: async () => true,
    openWorkBuddyConversation: async () => {},
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
    readWorkBuddyConversation: async () => ({ sessionId: 'wb-A', title: 'WB', busy: false, lastAgentStatus: '', messages: [{ id: 'm-1', role: 'assistant', text: '旧答复', status: '已完成' }] }),
    sendWorkBuddyMessage: async () => ({ ok: true, text: '', sessionId: 'wb-A' }),
  }
  const adapter = createPlatformAdapter(9333, deps)
  const state = await adapter.read({ limit: 5, workerSessionId: 'wb-A' })
  assert.equal(state.messages[0].id, 'm-1', 'dropping message ids makes the baseline reply filter treat every old reply as fresh')
})

// --- BASELINE-PERSIST-1230: baseline survives a new server/tracker and still filters old replies ---

test('MCP: persisted baseline survives a new server and tracker, keeping historical replies filtered', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-baseline-persist-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(projectRoot)
  let finished = false
  const state = () => ({
    sessionId: 'wb-persist', busy: false,
    messages: finished
      ? [{ role: 'user', text: '恢复任务' }, { role: 'assistant', text: '旧答复', id: 'old-a' }, { role: 'assistant', text: '新答复', id: 'new-a' }]
      : [{ role: 'user', text: '恢复任务' }, { role: 'assistant', text: '旧答复', id: 'old-a' }],
  })
  const makeAdapter = () => ({
    status: async () => ({ available: true, busy: false, sessionId: 'wb-persist' }),
    read: async () => ({ ...state(), messages: state().messages.map(item => ({ ...item })) }),
    send: async input => {
      if (typeof input.onSessionId === 'function') input.onSessionId('wb-persist')
      const error = new Error('等待 WorkBuddy 响应超时')
      error.uncertain = true; error.sessionId = 'wb-persist'; error.baselineUserCount = 1; error.baselineAgentIds = ['old-a']
      throw error
    },
  })
  const makeServer = () => createWorkBuddyMcpServer({
    adapter: makeAdapter(), projectRoot, conversationId: 'conv-persist', projectId: 'p-persist',
    getQuota: okQuota, listQuotas: async () => ({ platforms: [], updatedAt: new Date().toISOString() }),
    confirmUserAction: async () => ({ approved: true }), dispatchLedger, trackPollIntervalMs: 10,
  })
  try {
    const first = makeServer()
    const result = await first.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_send', arguments: { text: '恢复任务' } } })
    assert.equal(result.result.isError, true)
    const dispatch = dispatchLedger.snapshot(projectRoot).dispatches[0]
    assert.deepEqual(dispatch.baselineAgentIds, ['old-a'], 'the baseline must be persisted on the dispatch receipt')
    first.close()
    const second = makeServer()
    const resumed = second.resumeWorkBuddyTracking()
    assert.equal(resumed.length, 1)
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.notEqual(dispatchLedger.snapshot(projectRoot).dispatches[0].status, 'delivered', 'the old reply must stay filtered after restart')
    finished = true
    let delivered = null
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      delivered = dispatchLedger.snapshot(projectRoot).dispatches[0]
      if (delivered && delivered.status === 'delivered') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(delivered.status, 'delivered')
    assert.match(delivered.responseExcerpt, /新答复/)
    second.close()
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
