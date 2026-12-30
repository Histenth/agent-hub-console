'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { CodexMainSession } = require('../src/electron/codex-main-session.cjs')
const { roleCapabilities } = require('../src/electron/platforms.cjs')

function jsonLines(events) {
  return events.map(event => JSON.stringify(event)).join('\n') + '\n'
}

function fakeChild({ chunks = [], stderr = '', code = 0, signal = null, holdOpen = false }) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.killed = false
  child.stdin = {
    end(text) {
      child.stdinText = text
      if (holdOpen) return
      setImmediate(() => {
        for (const chunk of chunks) child.stdout.emit('data', Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        if (stderr) child.stderr.emit('data', Buffer.from(stderr))
        child.emit('close', code, signal)
      })
    },
  }
  child.kill = () => {
    if (child.killed) return
    child.killed = true
    setImmediate(() => child.emit('close', null, 'SIGTERM'))
  }
  return child
}

function configArg(args, key) {
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] !== '-c') continue
    if (args[index + 1].startsWith(key + '=')) return args[index + 1].slice(key.length + 1)
  }
  return null
}

test('all installed platforms are main-agent capable; Codex is never exposed to itself as a worker', () => {
  assert.deepEqual(roleCapabilities('codex'), { main: true, worker: true, readOnly: false, dispatch: true })
  for (const id of ['dsh', 'workbuddy', 'doubao']) {
    assert.equal(roleCapabilities(id).main, true)
    assert.equal(roleCapabilities(id).worker, true)
  }
  assert.equal(roleCapabilities('dsh').dispatch, true)
  assert.equal(roleCapabilities('workbuddy').dispatch, true)
  assert.equal(roleCapabilities('doubao').dispatch, true)
  const session = new CodexMainSession({ workerPlatforms: ['codex', 'workbuddy', 'doubao'], cwd: 'C:/project', userConfirmation: { url: 'http://127.0.0.1:4567/confirm', token: 'codex-test-token' } })
  const server = session.mcpServers()[0]
  assert.equal(server.env.find(item => item.name === 'AGENTHUB_WORKER_PLATFORMS').value, 'workbuddy,doubao')
  assert.equal(server.env.find(item => item.name === 'AGENTHUB_USER_CONFIRM_URL').value, 'http://127.0.0.1:4567/confirm')
  assert.equal(server.env.find(item => item.name === 'AGENTHUB_USER_CONFIRM_TOKEN').value, 'codex-test-token')
  assert.equal(server.env.find(item => item.name === 'AGENTHUB_WORKBUDDY_WORKER').value, '1')
  assert.equal(configArg(session.mcpConfigArgs(), 'mcp_servers.agenthub.default_tools_approval_mode'), '"approve"')
  assert.equal(configArg(session.mcpConfigArgs(), 'mcp_servers.agenthub.tool_timeout_sec'), '330')
  const noSubagents = new CodexMainSession({ workerPlatforms: ['codex'], cwd: 'C:/project' })
  assert.equal(noSubagents.mcpServers()[0].env.find(item => item.name === 'AGENTHUB_WORKER_PLATFORMS').value, '')
})

test('first Codex main turn runs exec with MCP, streams text and persists the thread id', async () => {
  const emit = []
  const persisted = []
  const calls = []
  const events = [
    { type: 'thread.started', thread_id: 'thread-main-1' },
    { type: 'item.started', item: { id: 'item-1', type: 'mcp_tool_call', server: 'agenthub', tool: 'agenthub_quota', arguments: {}, status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'item-1', type: 'mcp_tool_call', server: 'agenthub', tool: 'agenthub_quota', status: 'completed' } },
    { type: 'item.completed', item: { id: 'item-2', type: 'agent_message', text: '我先检查。', phase: 'commentary' } },
    { type: 'item.completed', item: { id: 'item-3', type: 'agent_message', text: 'DONE', phase: 'final_answer' } },
    { type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 4 } },
  ]
  const raw = Buffer.from(jsonLines(events), 'utf8')
  const chinese = Buffer.from('我先检查', 'utf8')
  const split = raw.indexOf(chinese) + 1
  assert.ok(split > 0)
  const child = fakeChild({ chunks: [raw.subarray(0, split), raw.subarray(split)] })
  const session = new CodexMainSession({
    send(event) { emit.push(event) },
    cwd: 'C:/project',
    workerPlatforms: ['codex', 'workbuddy', 'doubao'],
    activityDir: 'C:/activity',
    conversationId: 'conv-1',
    findCodexExecutable: () => 'C:/fake/codex.exe',
    onSessionId: id => persisted.push(id),
    spawnImpl(command, args, options) { calls.push({ command, args, options }); return child },
  })
  const result = await session.sendMessage('请查询余额')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'C:/fake/codex.exe')
  assert.equal(calls[0].args[0], 'exec')
  assert.deepEqual(calls[0].args.slice(1, 3), ['--color', 'never'])
  assert.equal(calls[0].args[calls[0].args.indexOf('-C') + 1], 'C:/project')
  assert.equal(calls[0].args[calls[0].args.indexOf('--sandbox') + 1], 'workspace-write')
  assert.equal(calls[0].options.cwd, 'C:/project')
  assert.equal(configArg(calls[0].args, 'mcp_servers.agenthub.env.AGENTHUB_WORKER_PLATFORMS'), '"workbuddy,doubao"')
  assert.equal(configArg(calls[0].args, 'mcp_servers.agenthub.env.AGENTHUB_WORKER_PLATFORMS').includes('codex'), false)
  assert.equal(configArg(calls[0].args, 'mcp_servers.agenthub.env.AGENTHUB_CONVERSATION_ID'), '"conv-1"')
  assert.equal(configArg(calls[0].args, 'mcp_servers.agenthub.env.AGENTHUB_ACTIVITY_DIR'), '"C:/activity"')
  assert.equal(configArg(calls[0].args, 'approval_policy'), '"never"')
  assert.match(child.stdinText, /AgentHub 主 Agent 工作方式/)
  assert.match(child.stdinText, /不要用 agenthub_worker 把任务派给自己/)
  assert.match(child.stdinText, /不等待最终答复/)
  assert.doesNotMatch(child.stdinText, /codex_send/)
  assert.match(child.stdinText, /请查询余额/)
  assert.deepEqual(persisted, ['thread-main-1'])
  assert.equal(result.stopReason, 'end_turn')
  assert.equal(result.sessionId, 'thread-main-1')
  assert.equal(result.text, 'DONE')
  const chunks = emit.filter(event => event.type === 'update' && event.sessionUpdate === 'agent_message_chunk')
  assert.deepEqual(chunks.map(event => event.text).join(''), '我先检查。\n\nDONE')
  assert.ok(emit.some(event => event.type === 'update' && event.sessionUpdate === 'tool_call' && /agenthub_quota/.test(event.update.title)))
  assert.ok(emit.some(event => event.type === 'status' && event.sessionId === 'thread-main-1'))
})

test('a resumed Codex main thread reuses its id, keeps MCP and does not repeat onboarding', async () => {
  const emit = []
  const calls = []
  const child = fakeChild({ chunks: [jsonLines([
    { type: 'thread.started', thread_id: 'thread-existing' },
    { type: 'item.completed', item: { id: 'item-1', type: 'agent_message', text: 'BLUE_LANTERN', phase: 'final_answer' } },
  ])] })
  const session = new CodexMainSession({
    send(event) { emit.push(event) },
    cwd: 'C:/project',
    workerPlatforms: ['workbuddy', 'doubao'],
    resumeSessionId: 'thread-existing',
    findCodexExecutable: () => 'C:/fake/codex.exe',
    spawnImpl(command, args, options) { calls.push({ command, args, options }); return child },
  })
  assert.equal(await session.start(), 'thread-existing')
  const result = await session.sendMessage('刚才安排了什么？')
  assert.deepEqual(calls[0].args.slice(0, 3), ['exec', 'resume', 'thread-existing'])
  assert.equal(calls[0].args.includes('--color'), false)
  assert.equal(calls[0].args.includes('--sandbox'), false)
  assert.equal(calls[0].args.includes('-C'), false)
  assert.equal(calls[0].options.cwd, 'C:/project')
  assert.equal(configArg(calls[0].args, 'sandbox_mode'), '"workspace-write"')
  assert.equal(configArg(calls[0].args, 'mcp_servers.agenthub.env.AGENTHUB_WORKER_PLATFORMS'), '"workbuddy,doubao"')
  assert.equal(child.stdinText, '刚才安排了什么？')
  assert.equal(result.sessionId, 'thread-existing')
  assert.equal(result.text, 'BLUE_LANTERN')
})

test('a failed Codex main turn reports the failure and returns to idle without losing the thread', async () => {
  const emit = []
  const child = fakeChild({ chunks: [jsonLines([{ type: 'thread.started', thread_id: 'thread-still-here' }])], stderr: 'not logged in', code: 1 })
  const session = new CodexMainSession({
    send(event) { emit.push(event) },
    cwd: 'C:/project',
    findCodexExecutable: () => 'C:/fake/codex.exe',
    spawnImpl() { return child },
  })
  await assert.rejects(() => session.sendMessage('hello'), /Codex 主 Agent 执行失败[\s\S]*not logged in/)
  assert.deepEqual(session.status(), { type: 'status', running: true, busy: false, sessionId: 'thread-still-here' })
  assert.ok(emit.some(event => event.type === 'error' && /not logged in/.test(event.message)))
  const last = emit[emit.length - 1]
  assert.equal(last.type, 'status')
  assert.equal(last.busy, false)
})

test('stopping an active Codex turn cancels it cleanly and suppresses late running status', async () => {
  const emit = []
  const child = fakeChild({ holdOpen: true })
  const session = new CodexMainSession({
    send(event) { emit.push(event) },
    cwd: 'C:/project',
    findCodexExecutable: () => 'C:/fake/codex.exe',
    spawnImpl() { return child },
  })
  const turn = session.sendMessage('long task')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(session.status().busy, true)
  await session.stop()
  const result = await turn
  assert.equal(result.stopReason, 'cancelled')
  assert.equal(child.killed, true)
  assert.equal(session.status().busy, false)
  assert.equal(session.status().running, false)
  const last = emit[emit.length - 1]
  assert.equal(last.type, 'status')
  assert.equal(last.stopped, true)
  assert.equal(last.running, false)
})

const modelCatalog = {
  defaultModel: 'gpt-6.3-astra',
  defaultEffort: 'ultra',
  models: [
    {
      id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', description: 'Most capable',
      defaultReasoningEffort: 'ultra', isDefault: true, inputModalities: ['text', 'image'],
      supportedReasoningEfforts: [{ id: 'high', name: 'High', description: 'Greater depth' }, { id: 'ultra', name: 'Ultra', description: 'Automatic delegation' }],
    },
    {
      id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', description: 'Fast',
      defaultReasoningEffort: 'low', isDefault: false, inputModalities: ['text'],
      supportedReasoningEfforts: [{ id: 'low', name: 'Low', description: 'Fast replies' }, { id: 'medium', name: 'Medium', description: 'Balanced' }],
    },
  ],
}

test('Codex exposes the CLI model catalog with readable effort labels', async () => {
  const session = new CodexMainSession({
    send() {}, cwd: 'C:/project', modelSelection: { model: 'gpt-6.3-astra', effort: 'ultra' },
    listCodexModels: async () => modelCatalog,
  })
  const options = await session.getModelOptions()
  assert.equal(options.source, 'codex-cli')
  assert.deepEqual(options.current, { model: 'gpt-6.3-astra', modelLabel: 'GPT-6.3-Astra', effort: 'ultra', effortLabel: 'Ultra' })
  assert.deepEqual(options.models.map(model => model.value), ['gpt-6.3-astra', 'gpt-6.2-sol'])
  assert.deepEqual(options.efforts.map(effort => effort.label), ['High', 'Ultra'])
})

test('changing Codex model keeps its default effort and passes model, effort and images to exec', async () => {
  const session = new CodexMainSession({
    send() {}, cwd: 'C:/project', modelSelection: { model: 'gpt-6.3-astra', effort: 'ultra' },
    listCodexModels: async () => modelCatalog,
  })
  const selected = await session.setModelSelection({ model: 'gpt-6.2-sol' })
  assert.deepEqual(selected, { model: 'gpt-6.2-sol', modelLabel: 'GPT-6.2-Sol', effort: 'low', effortLabel: 'Low' })
  const args = session.buildArgs(['C:/tmp/image.png'])
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-6.2-sol')
  assert.equal(args[args.indexOf('--effort') + 1], 'low')
  assert.equal(args[args.indexOf('--image') + 1], 'C:/tmp/image.png')
  await assert.rejects(session.setModelSelection({ model: 'gpt-6.2-sol', effort: 'ultra' }), /不支持推理强度/)
})

test('Codex sends image attachments with --image and lists image and text files in the prompt', async () => {
  const emit = []
  const calls = []
  const child = fakeChild({ chunks: [jsonLines([
    { type: 'thread.started', thread_id: 'thread-attachments' },
    { type: 'item.completed', item: { id: 'item-1', type: 'agent_message', text: 'SAW_ATTACHMENTS', phase: 'final_answer' } },
  ])] })
  const session = new CodexMainSession({
    send(event) { emit.push(event) },
    cwd: 'C:/project', workerPlatforms: ['dsh'], modelSelection: { model: 'gpt-6.2-sol', effort: 'medium' },
    findCodexExecutable: () => 'C:/fake/codex.exe',
    spawnImpl(command, args, options) { calls.push({ command, args, options }); return child },
  })
  const attachments = [
    { name: '图.png', mime: 'image/png', kind: 'image', path: 'C:/tmp/图.png' },
    { name: '笔记.txt', mime: 'text/plain', kind: 'file', path: 'C:/tmp/笔记.txt' },
  ]
  const result = await session.sendMessage('请看附件', attachments)
  assert.equal(result.text, 'SAW_ATTACHMENTS')
  const args = calls[0].args
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-6.2-sol')
  assert.equal(args[args.indexOf('--effort') + 1], 'medium')
  assert.equal(args.filter(item => item === '--image').length, 1)
  assert.equal(args[args.indexOf('--image') + 1], 'C:/tmp/图.png')
  assert.equal(args.includes('C:/tmp/笔记.txt'), false)
  assert.match(child.stdinText, /【用户附件】/)
  assert.match(child.stdinText, /- \[图片\] 图\.png：C:\/tmp\/图\.png/)
  assert.match(child.stdinText, /- 笔记\.txt：C:\/tmp\/笔记\.txt/)
  assert.match(child.stdinText, /请先读取或查看这些附件，再回答或行动。/)
})

test('Codex main MCP receives the protected orchestration root', () => {
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  process.env.AGENTHUB_ORCHESTRATION_DIR = 'C:\\protected\\orchestration'
  try {
    const session = new CodexMainSession({ workerPlatforms: [], cwd: 'C:/project' })
    assert.equal(session.mcpServers()[0].env.find(item => item.name === 'AGENTHUB_ORCHESTRATION_DIR').value, 'C:\\protected\\orchestration')
    assert.equal(configArg(session.mcpConfigArgs(), 'mcp_servers.agenthub.env.AGENTHUB_ORCHESTRATION_DIR'), JSON.stringify('C:\\protected\\orchestration'))
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
  }
})

test('normalizes a stale saved Codex model or effort before building dispatch arguments', async () => {
  const staleModel = new CodexMainSession({
    send() {}, cwd: 'C:/project',
    modelSelection: { model: 'removed-model', modelLabel: 'Removed', effort: 'removed-effort', effortLabel: 'Removed' },
    listCodexModels: async () => modelCatalog,
  })
  const fallback = await staleModel.getModelOptions()
  assert.equal(fallback.current.model, 'gpt-6.3-astra')
  assert.equal(fallback.current.effort, 'ultra')
  assert.deepEqual(staleModel.modelSelection, { model: 'gpt-6.3-astra', modelLabel: 'GPT-6.3-Astra', effort: 'ultra', effortLabel: 'Ultra' })
  let args = staleModel.buildArgs()
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-6.3-astra')
  assert.equal(args[args.indexOf('--effort') + 1], 'ultra')

  const staleEffort = new CodexMainSession({
    send() {}, cwd: 'C:/project',
    modelSelection: { model: 'gpt-6.2-sol', modelLabel: 'GPT-6.2-Sol', effort: 'ultra', effortLabel: 'Ultra' },
    listCodexModels: async () => modelCatalog,
  })
  const effortFallback = await staleEffort.getModelOptions()
  assert.equal(effortFallback.current.model, 'gpt-6.2-sol')
  assert.equal(effortFallback.current.effort, 'low')
  assert.deepEqual(staleEffort.modelSelection, { model: 'gpt-6.2-sol', modelLabel: 'GPT-6.2-Sol', effort: 'low', effortLabel: 'Low' })
  args = staleEffort.buildArgs()
  assert.equal(args[args.indexOf('--effort') + 1], 'low')
})
