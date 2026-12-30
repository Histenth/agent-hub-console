'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const { PassThrough } = require('node:stream')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { DshAcpClient } = require('../src/electron/dsh-acp-client.cjs')
const { runDshTask } = require('../src/electron/dsh-worker.cjs')
const { CodexMainSession } = require('../src/electron/codex-main-session.cjs')
const { MainAgentSession } = require('../src/electron/main-agent-session.cjs')
const { roleCapabilities } = require('../src/electron/platforms.cjs')
const { readConversationEvents } = require('../src/electron/knowledge.cjs')
const { createWorkBuddyMcpServer } = require('../src/electron/mcp-workbuddy-server.cjs')

const cwd = process.cwd()
const text = '检查'
const pending = () => new Promise(() => {})
function fakeWorker(overrides = {}) {
  const calls = []
  const client = Object.assign(new EventEmitter(), {
    start() { calls.push('start') },
    async initialize() { calls.push('initialize') },
    async newSession(input) { calls.push(input); return { sessionId: 's1' } },
    async prompt(input) {
      calls.push(input)
      for (const [sessionId, sessionUpdate, text] of [
        ['s1', 'agent_message_chunk', 'progress'], ['s1', 'tool_call', 'ignored'],
        ['s1', 'agent_thought_chunk', 'ignored'], ['s2', 'agent_message_chunk', 'ignored'],
        ['s1', 'agent_message_chunk', '结'], ['s1', 'agent_message_chunk', '果'],
      ]) this.emit('update', { sessionId, sessionUpdate, text })
      return { stopReason: 'end_turn' }
    },
    async cancel(id) { calls.push('cancel:' + id) },
    async closeSession(id) { calls.push('end:' + id) },
    async close() { calls.push('close') },
  }, overrides)
  const run = extra => runDshTask({ cwd, text, createClient: opts => { client.options = opts; return client }, ...extra })
  return { client, calls, run }
}

test('DSH worker opens a fresh ACP session, rejects permissions and only collects its own answer', async () => {
  const { run, calls, client } = fakeWorker()
  const result = await run()
  assert.equal(result.text, '结果')
  assert.equal(result.sessionId, 's1')
  assert.deepEqual(calls, ['start', 'initialize', { cwd, mcpServers: [] }, { sessionId: 's1', text, timeoutMs: 120000 }, 'end:s1', 'close'])
  assert.match(client.options.acpPatch, /dsh-acp-account.patch.yml$/)
  assert.equal(client.options.env.AGENTHUB_WORKER_ONLY, '1')
  assert.equal(client.options.env.AGENTHUB_WORKER_PLATFORMS, '')
  const permission = client.options.onPermissionRequest
  assert.equal(await permission({ options: [{ kind: 'allow_always', optionId: 'yes' }] }), null)
  assert.equal(await permission({ options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }] }), 'no')
  assert.equal(client.listenerCount('update'), 0)
})

test('DSH rejects empty, cancelled and failed ACP responses and always cleans up', async () => {
  for (const prompt of [
    async () => ({ stopReason: 'end_turn' }), async () => ({ stopReason: 'cancelled' }),
    async () => { throw new Error('not logged in') },
  ]) {
    const { run, calls } = fakeWorker({ prompt })
    await assert.rejects(run(), /没有返回|cancelled|not logged in/)
    assert.deepEqual(calls.slice(-2), ['end:s1', 'close'])
  }
  const startFailure = fakeWorker({ start() { throw new Error('failed spawn') } })
  await assert.rejects(startFailure.run(), /failed spawn/)
  assert.deepEqual(startFailure.calls, ['close'])
})

test('DSH deadline covers initialization and a hung prompt, and marks delivered work uncertain', async () => {
  const init = fakeWorker({ initialize: pending })
  await assert.rejects(init.run({ timeoutMs: 12 }), { code: 'ACP_TIMEOUT', uncertain: false })
  assert.deepEqual(init.calls, ['start', 'close'])
  const worker = fakeWorker({ prompt: pending })
  await assert.rejects(worker.run({ timeoutMs: 12 }), { code: 'ACP_TIMEOUT', uncertain: true, sessionId: 's1' })
  assert.deepEqual(worker.calls.slice(-3), ['cancel:s1', 'end:s1', 'close'])
})

test('DSH abort while opening a session never resumes the abandoned prompt', async () => {
  const controller = new AbortController()
  let finish
  const { run, client, calls } = fakeWorker({ newSession() {
    return new Promise(resolve => { finish = resolve; client.emit('opening') })
  } })
  const ready = once(client, 'opening')
  const job = run({ signal: controller.signal })
  await ready
  controller.abort()
  await assert.rejects(job, { code: 'ACP_CANCELLED' })
  finish({ sessionId: 'late' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['start', 'initialize', 'close'])
})

test('actual ACP parser preserves UTF-8 split across frames and handles a nonzero worker exit', async () => {
  for (const fail of [false, true]) {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    let killed = false
    child.kill = () => { killed = true; child.emit('exit', 0, null) }
    child.stdin.on('data', chunk => {
      const { id, method } = JSON.parse(chunk)
      if (method === 'session/prompt') {
        if (fail) { setImmediate(() => child.emit('exit', 9, null)); return }
        const bytes = Buffer.from(JSON.stringify({ method: 'session/update', params: { sessionId: 's1', update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '中文' },
        } } }) + '\n')
        const split = bytes.indexOf('中') + 1
        child.stdout.write(bytes.subarray(0, split))
        child.stdout.write(bytes.subarray(split))
      }
      child.stdout.write(JSON.stringify({ id, result: { sessionId: 's1', stopReason: 'end_turn' } }) + '\n')
    })
    const keepAlive = setTimeout(() => {}, 2000)
    try {
      const result = runDshTask({ cwd, text, createClient: opts => new DshAcpClient({ ...opts, closeTimeoutMs: 10, spawnImpl: () => child }) })
      if (fail) await assert.rejects(result, /code=9/)
      else assert.equal((await result).text, '中文')
      assert.equal(killed, !fail)
    } finally { clearTimeout(keepAlive) }
  }
})

const serverOptions = { mainPlatformId: 'codex', workerPlatforms: ['dsh', 'codex'], skillLibrary: null, confirmUserAction: async () => ({ approved: true }) }
const call = (server, id, args = {}) => server.handleMessage({ id, method: 'tools/call', params: { name: 'dsh_send', arguments: { text, ...args } } })

test('stdio tool discovery honors the real Codex environment, empty groups and worker-only isolation', () => {
  const main = new CodexMainSession({ cwd, workerPlatforms: ['codex', 'dsh'] })
  const [server] = main.mcpServers()
  const env = Object.fromEntries(server.env.map(item => [item.name, item.value]))
  const list = overrides => {
    const result = spawnSync(server.command, server.args, {
      env: { ...process.env, ...env, ...overrides }, windowsHide: true, encoding: 'utf8', timeout: 5000,
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout).result.tools.map(tool => tool.name).sort()
  }
  assert.deepEqual(list({}), ['agenthub_orchestration', 'agenthub_quota', 'dsh_send'])
  assert.deepEqual(list({ AGENTHUB_WORKER_PLATFORMS: '', AGENTHUB_WORKBUDDY_WORKER: '1' }), ['agenthub_quota'])
  assert.deepEqual(list({ AGENTHUB_MAIN_PLATFORM: 'dsh' }), ['agenthub_quota'])
  assert.deepEqual(list({ AGENTHUB_WORKER_ONLY: '1', AGENTHUB_WORKER_PLATFORMS: 'codex,dsh,workbuddy,doubao' }), ['agenthub_quota'])
})

test('DSH is offered only to a Codex main with explicit DSH selection, including resumed turns', async () => {
  assert.deepEqual(roleCapabilities('dsh'), { main: true, worker: true, readOnly: false, dispatch: true })
  for (const [Session, workers, expected] of [[MainAgentSession, ['dsh','codex'], ['codex_send']], [CodexMainSession, ['codex'], []], [CodexMainSession, ['dsh','codex'], ['dsh_send']]]) {
    const session = new Session({ cwd, workerPlatforms: workers, send() {} })
    const env = Object.fromEntries(session.mcpServers()[0].env.map(({ name, value }) => [name, value]))
    const server = createWorkBuddyMcpServer({ skillLibrary: null, mainPlatformId: env.AGENTHUB_MAIN_PLATFORM, workerPlatforms: env.AGENTHUB_WORKER_PLATFORMS.split(',') })
    assert.deepEqual(server.tools.map(t => t.name).sort(), ['agenthub_quota', ...expected, ...(server.toolWorkerPlatforms.length ? ['agenthub_orchestration'] : [])].sort())
    if (!expected.includes('dsh_send')) assert.equal((await call(server, 1)).result.isError, true)
    else {
      assert.match(session.onboardingText(), /agenthub_worker/)
      assert.match(session.onboardingText(), /DSH/)
      session.sessionId = 'resumed'
      assert.ok(session.buildArgs().includes('mcp_servers.agenthub.env.AGENTHUB_MAIN_PLATFORM="codex"'))
    }
  }
  const wrongMain = createWorkBuddyMcpServer({ ...serverOptions, mainPlatformId: 'dsh' })
  assert.equal((await wrongMain.callTool('dsh_send', { text })).isError, true)
})

test('DSH quota, retry, session id and per-conversation activity follow the external worker contract', async t => {
  const activityDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-dsh-log-'))
  t.after(() => fs.rmSync(activityDir, { recursive: true, force: true }))
  let status = 'empty'
  const inputs = []
  const server = createWorkBuddyMcpServer({ ...serverOptions, activityDir, conversationId: 'conv-1',
    getQuota: async id => ({ status, platformId: id }),
    dshAdapter: { send: async input => { inputs.push(input); return { text: '**完成**', sessionId: 's1', durationMs: 57 } } },
  })
  assert.match((await call(server, 1, { quotaAcknowledged: true })).result.content[0].text, /耗尽/)
  status = 'low'
  assert.match((await call(server, 2)).result.content[0].text, /quotaAcknowledged/)
  assert.equal(inputs.length, 0)
  assert.equal((await call(server, 3, { quotaAcknowledged: true })).result.isError, false)
  status = 'unknown'
  assert.match((await call(server, 4, { quotaAcknowledged: true })).result.content[0].text, /重复执行/)
  const payload = JSON.parse((await call(server, 5, { text: '另一个任务', timeoutMs: 600000, quotaAcknowledged: true })).result.content[0].text)
  assert.equal(inputs[1].timeoutMs, 300000)
  assert.equal(payload.sessionId, 's1')
  assert.match(payload.quotaWarning, /DSH/)
  const events = readConversationEvents(activityDir, 'conv-1')
  assert.equal(events.length, 2)
  assert.deepEqual(events[0], { at: events[0].at, platformId: 'dsh', target: 'DSH', skills: [], request: text, response: '**完成**', status: 'sent', sessionId: 's1', durationMs: 57, conversationId: 'conv-1' })
})

test('MCP cancellation and parent EOF abort active DSH workers and record the interrupted task', async t => {
  const activityDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-dsh-abort-'))
  t.after(() => fs.rmSync(activityDir, { recursive: true, force: true }))
  for (const source of ['cancel', 'eof']) {
    const { client, calls, run } = fakeWorker({ prompt() { client.emit('ready'); return pending() } })
    const server = createWorkBuddyMcpServer({ ...serverOptions, activityDir, conversationId: source,
      getQuota: async () => ({ status: 'ok' }), dshAdapter: { send: run } })
    const input = new PassThrough()
    server.attach(input, new PassThrough())
    const ready = once(client, 'ready')
    const job = call(server, 6)
    await ready
    if (source === 'cancel') await server.handleMessage({ method: 'notifications/cancelled', params: { requestId: 6 } })
    else input.end()
    assert.equal((await job).result.isError, true)
    assert.deepEqual(calls.slice(-3), ['cancel:s1', 'end:s1', 'close'])
    const [event] = readConversationEvents(activityDir, source)
    assert.equal(event.status, 'uncertain')
    assert.equal(event.sessionId, 's1')
    assert.match(event.error, /取消/)
    assert.equal(server.dshRequests.size, 0)
    input.end()
  }
})

test('applies the saved model and reasoning effort config options before prompting', async () => {
  const changed = []
  const configOptions = [
    { id: 'model', currentValue: 'old-model', options: [{ value: 'new-model', name: 'New Model' }] },
    { id: 'reasoning_effort', currentValue: 'low', options: [{ value: 'high', name: 'High' }] },
  ]
  const { run, calls } = fakeWorker({
    async newSession(input) { calls.push(input); return { sessionId: 's1', configOptions } },
    async setConfigOption(input) { changed.push(input); calls.push({ config: input }); return { configOptions: configOptions.map(option => option.id === input.configId ? { ...option, currentValue: input.value } : option) } },
  })
  const result = await run({ modelSelection: { model: 'new-model', effort: 'high' } })
  assert.equal(result.text, '结果')
  assert.deepEqual(changed, [
    { sessionId: 's1', configId: 'model', value: 'new-model' },
    { sessionId: 's1', configId: 'reasoning_effort', value: 'high' },
  ])
  const promptIndex = calls.findIndex(call => call && call.text === text)
  const configIndex = calls.findIndex(call => call && call.config === changed[0])
  assert.ok(configIndex >= 0)
  assert.ok(promptIndex > configIndex)
})
