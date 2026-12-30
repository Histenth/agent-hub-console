'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createWorkBuddyMcpServer } = require('../src/electron/mcp-workbuddy-server.cjs')
const { startPlatformRuntimeServer } = require('../src/electron/platform-runtime-bridge.cjs')

async function call(server, name, args) {
  const response = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  return response.result
}

test('platform-runtime mode exposes only the unified worker/goal dispatch surface and blocks legacy tools', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-unified-mcp-'))
  const hostCalls = []
  const host = await startPlatformRuntimeServer({
    'worker.send': async params => { hostCalls.push(params); return { ok: true, dispatchId: 'dsp-1', goalId: 'goal-1', platformId: params.platformId, nativeSessionId: 'native-1', accepted: true, state: 'accepted' } },
    'goal.state': async () => ({ goal: { id: 'goal-1', status: 'active', objective: '完成平台闭环', requiredTasks: ['T-1'], waitingFor: null }, workers: [{ platformId: 'workbuddy', dispatchId: 'dsp-1', state: 'generating', nativeSessionId: 'native-1', taskId: 'T-1', lastEvents: [] }], events: [] }),
  })
  const server = createWorkBuddyMcpServer({
    platformRuntime: host, mainPlatformId: 'dsh', workerPlatforms: ['workbuddy', 'codex', 'doubao'],
    conversationId: 'conv-test', projectRoot: root, dispatchLedger: false,
    getQuota: async () => ({ status: 'ok' }), listQuotas: async () => ({ platforms: [] }),
  })
  try {
    const listed = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const names = listed.result.tools.map(tool => tool.name)
    assert.ok(names.includes('agenthub_worker'))
    assert.ok(names.includes('agenthub_goal'))
    for (const legacy of ['workbuddy_send', 'workbuddy_read', 'workbuddy_status', 'codex_send', 'doubao_send', 'dsh_send']) assert.equal(names.includes(legacy), false)
    const refused = await call(server, 'workbuddy_send', { text: '旧路径' })
    assert.equal(refused.isError, true)
    assert.match(refused.content[0].text, /未知工具|停用/)
    const sent = await call(server, 'agenthub_worker', { action: 'send', platformId: 'workbuddy', text: '完成 T-1', taskId: 'T-1' })
    assert.equal(sent.isError, false)
    assert.equal(hostCalls.length, 1)
    assert.equal(hostCalls[0].conversationId, 'conv-test')
    assert.equal(hostCalls[0].taskId, 'T-1')
    assert.equal(hostCalls[0].goalId, null)
    const parsed = JSON.parse(sent.content[0].text)
    assert.equal(parsed.dispatchId, 'dsp-1')
    assert.equal(parsed.accepted, true)
    const goal = await call(server, 'agenthub_goal', { action: 'status' })
    assert.equal(goal.isError, false)
    assert.equal(JSON.parse(goal.content[0].text).goal.id, 'goal-1')
  } finally { await host.close(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('unified send surfaces host refusal as an MCP error instead of fabricating delivery', async () => {
  const host = await startPlatformRuntimeServer({ 'worker.send': async () => { throw new Error('额度状态未知，需要用户确认') } })
  const server = createWorkBuddyMcpServer({
    platformRuntime: host, mainPlatformId: 'dsh', workerPlatforms: ['workbuddy'], conversationId: 'conv-x', projectRoot: os.tmpdir(), dispatchLedger: false,
    getQuota: async () => ({ status: 'ok' }), listQuotas: async () => ({ platforms: [] }),
  })
  try {
    const result = await call(server, 'agenthub_worker', { action: 'send', platformId: 'workbuddy', text: '任务' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /额度状态未知，需要用户确认/)
  } finally { await host.close() }
})

test('agenthub_plan tool forwards plan, assignment, acceptance and continuation closure to the host', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-plan-mcp-'))
  const calls = []
  const host = await startPlatformRuntimeServer({
    'plan.get': async params => { calls.push(['plan.get', params]); return { ok: true, goalId: 'goal-1', plan: { nodes: [], todos: [], complete: false } } },
    'plan.set': async params => { calls.push(['plan.set', params]); return { ok: true, goalId: 'goal-1', plan: { nodes: params.nodes, todos: params.todos, complete: false } } },
    'todo.assign': async params => { calls.push(['todo.assign', params]); return { ok: true, goalId: 'goal-1', plan: { todos: [{ id: params.todoId, owner: params.owner, status: 'assigned' }] } } },
    'todo.accept': async params => { calls.push(['todo.accept', params]); return { ok: true, goalId: 'goal-1', plan: { todos: [{ id: params.todoId, status: 'done' }] } } },
    'todo.reject': async params => { calls.push(['todo.reject', params]); return { ok: true, goalId: 'goal-1', plan: { todos: [{ id: params.todoId, status: 'assigned' }] } } },
    'todo.close-continuation': async params => { calls.push(['todo.close-continuation', params]); return { ok: true, goalId: 'goal-1', plan: { todos: [{ id: params.parentTodoId, resolution: 'superseded_by_continuation' }] } } },
    'worker.send': async params => { calls.push(['worker.send', params]); return { ok: true, dispatchId: 'dsp-plan', goalId: 'goal-1', platformId: params.platformId, nativeSessionId: 'native-plan', accepted: true, state: 'accepted' } },
  })
  const server = createWorkBuddyMcpServer({
    platformRuntime: host, mainPlatformId: 'dsh', workerPlatforms: ['workbuddy'], conversationId: 'conv-plan', projectRoot: root, dispatchLedger: false,
    getQuota: async () => ({ status: 'ok' }), listQuotas: async () => ({ platforms: [] }),
  })
  try {
    const listed = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.ok(listed.result.tools.some(tool => tool.name === 'agenthub_plan'))
    const planTool = listed.result.tools.find(tool => tool.name === 'agenthub_plan')
    assert.ok(planTool.inputSchema.properties.todos)
    const workerTool = listed.result.tools.find(tool => tool.name === 'agenthub_worker')
    assert.ok(workerTool.inputSchema.properties.todoId)
    const nodes = [{ id: 'N1', title: '实现' }]
    const todos = [{ id: 'T1', nodeId: 'N1', title: '实现并验证', owner: 'workbuddy' }]
    let result = await call(server, 'agenthub_plan', { action: 'set', nodes, todos })
    assert.equal(result.isError, false)
    assert.deepEqual(calls.find(item => item[0] === 'plan.set')[1].todos, todos)
    result = await call(server, 'agenthub_plan', { action: 'assign', todoId: 'T1', owner: 'workbuddy' })
    assert.equal(result.isError, false)
    assert.equal(calls.find(item => item[0] === 'todo.assign')[1].owner, 'workbuddy')
    result = await call(server, 'agenthub_worker', { action: 'send', platformId: 'workbuddy', text: '执行 T1', todoId: 'T1' })
    assert.equal(result.isError, false)
    assert.equal(calls.find(item => item[0] === 'worker.send')[1].todoId, 'T1')
    result = await call(server, 'agenthub_plan', { action: 'accept', todoId: 'T1', reason: '已核对结果' })
    assert.equal(result.isError, false)
    assert.equal(calls.find(item => item[0] === 'todo.accept')[1].reason, '已核对结果')
    result = await call(server, 'agenthub_plan', { action: 'close-continuation', parentTodoId: 'P', continuationTodoId: 'C', confirmed: true, reason: '覆盖剩余范围' })
    assert.equal(result.isError, false)
    assert.equal(calls.find(item => item[0] === 'todo.close-continuation')[1].parentTodoId, 'P')
    assert.equal(calls.find(item => item[0] === 'todo.close-continuation')[1].confirmed, true)
    result = await call(server, 'agenthub_plan', { action: 'get' })
    assert.equal(result.isError, false)
    assert.match(result.content[0].text, /goal-1/)
  } finally { await host.close(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('agenthub_learning records facts, confirms a cause, adds a lesson and lists it through the host', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-learning-mcp-'))
  const calls = []
  const host = await startPlatformRuntimeServer({
    'learning.record-incident': async params => { calls.push(['record', params]); return { ok: true, incident: { id: 'inc-1', rootCause: { status: 'unknown' } } } },
    'learning.confirm-root-cause': async params => { calls.push(['confirm', params]); return { ok: true, incident: { id: params.incidentId, rootCause: { status: 'confirmed' } } } },
    'learning.add-lesson': async params => { calls.push(['lesson', params]); return { ok: true, lesson: { id: 'lesson-1', verified: true } } },
    'learning.list': async params => { calls.push(['list', params]); return { ok: true, lessons: [] } },
  })
  const server = createWorkBuddyMcpServer({
    platformRuntime: host, mainPlatformId: 'dsh', workerPlatforms: ['workbuddy'], conversationId: 'conv-learning', projectRoot: root, dispatchLedger: false,
    getQuota: async () => ({ status: 'ok' }), listQuotas: async () => ({ platforms: [] }),
  })
  try {
    const listed = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.ok(listed.result.tools.some(tool => tool.name === 'agenthub_learning'))
    let result = await call(server, 'agenthub_learning', { action: 'record-incident', signature: 'acl-denied', facts: { summary: '读取被拒绝' }, evidence: ['stderr'], verification: 'rerun', platformId: 'codex', tool: 'readFile' })
    assert.equal(result.isError, false)
    assert.deepEqual(calls.find(item => item[0] === 'record')[1].facts, { summary: '读取被拒绝' })
    result = await call(server, 'agenthub_learning', { action: 'confirm-root-cause', incidentId: 'inc-1', description: 'ACL 拒绝', evidence: ['icacls'], confirmedBy: 'main-agent' })
    assert.equal(result.isError, false)
    assert.equal(calls.find(item => item[0] === 'confirm')[1].incidentId, 'inc-1')
    result = await call(server, 'agenthub_learning', { action: 'add-lesson', incidentId: 'inc-1', verified: true, actionToTake: '修复 ACL', verification: '重跑通过' })
    assert.equal(result.isError, false)
    assert.equal(calls.find(item => item[0] === 'lesson')[1].action, '修复 ACL')
    result = await call(server, 'agenthub_learning', { action: 'list', platformId: 'codex', tool: 'readFile' })
    assert.equal(result.isError, false)
    assert.equal(calls.find(item => item[0] === 'list')[1].platformId, 'codex')
  } finally { await host.close(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('agenthub_archive exposes list, search and read of AgentHub archived sessions to the main Agent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-archive-mcp-'))
  const previousHome = process.env.AGENTHUB_HOME
  try {
    const home = path.join(root, 'home')
    const project = path.join(home, '协作', 'bus', 'projects', 'demo')
    fs.mkdirSync(path.join(project, 'artifacts'), { recursive: true })
    fs.writeFileSync(path.join(project, 'artifacts', 'report.txt'), 'ok', 'utf8')
    const archive = require('../src/electron/platform-archive.cjs')
    const session = { id: 's-1', title: '共享记忆测试', updatedAt: '2026-12-30T00:00:00.000Z', createdAt: null, cwd: project, messageCount: 1, toolCount: 0, sourcePath: null }
    const detail = { session, events: [{ id: 'e1', ts: null, kind: 'assistant', role: 'assistant', text: '归档检索关键字 SHARED-MEMORY-42' }], truncated: false, source: 'raw' }
    archive.writeSessionArchive({ home, platformId: 'dsh', session, detail, sourceSignature: { updatedAt: session.updatedAt }, linkedProject: 'demo' })
    process.env.AGENTHUB_HOME = home
    const server = createWorkBuddyMcpServer({ platformRuntime: { url: 'http://127.0.0.1:9', token: 'test' }, mainPlatformId: 'dsh', workerPlatforms: ['workbuddy'], conversationId: 'conv-archive', projectRoot: project, dispatchLedger: false, getQuota: async () => ({ status: 'ok' }), listQuotas: async () => ({ platforms: [] }) })
    const listed = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.ok(listed.result.tools.some(tool => tool.name === 'agenthub_archive'))
    const list = await call(server, 'agenthub_archive', { action: 'list' })
    assert.equal(list.isError, false)
    assert.equal(JSON.parse(list.content[0].text).matches[0].sessionId, 's-1')
    const search = await call(server, 'agenthub_archive', { action: 'search', query: 'SHARED-MEMORY-42' })
    assert.equal(search.isError, false)
    const found = JSON.parse(search.content[0].text)
    assert.equal(found.matches[0].match, 'transcript')
    assert.match(found.matches[0].snippet, /SHARED-MEMORY-42/)
    const read = await call(server, 'agenthub_archive', { action: 'read', platform: 'dsh', sessionId: 's-1' })
    assert.equal(read.isError, false)
    const doc = JSON.parse(read.content[0].text)
    assert.equal(doc.ok, true)
    assert.match(doc.transcript, /SHARED-MEMORY-42/)
    assert.deepEqual(doc.outputs.files, ['report.txt'])
  } finally {
    if (previousHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = previousHome
    fs.rmSync(root, { recursive: true, force: true })
  }
})
