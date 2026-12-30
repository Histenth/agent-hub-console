'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { MainAgentSession } = require('../src/electron/main-agent-session.cjs')

function modelFake({ rejectImages = false, currentModel = 'deepseek-v4.1-flash', currentEffort = 'high' } = {}) {
  let configOptions = [
    { id: 'model', name: 'Model', currentValue: currentModel, options: [
      { value: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
      { value: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', description: 'Stronger agentic coding and difficult reasoning' },
    ] },
    { id: 'reasoning_effort', name: 'Reasoning', currentValue: currentEffort, options: [
      { value: 'off', name: 'Off' },
      { value: 'high', name: 'High' },
    ] },
  ]
  const prompts = []
  const configs = []
  const fake = {
    on() {},
    start() {},
    async initialize() { return {} },
    async newSession() { return { sessionId: 'acp-model', configOptions } },
    async prompt(args) {
      prompts.push(args)
      if (rejectImages && Array.isArray(args.blocks) && args.blocks.some(block => block.type === 'image')) {
        throw new Error('Invalid params: model "deepseek-v4-pro" does not declare image input')
      }
      return { stopReason: 'end_turn' }
    },
    async setConfigOption({ sessionId, configId, value }) {
      configs.push({ sessionId, configId, value })
      configOptions = configOptions.map(option => option.id === configId ? { ...option, currentValue: value } : option)
      return { configOptions }
    },
    async close() {},
  }
  return { fake, prompts, configs }
}

test('main agent MCP environment follows the selected worker group', () => {
  const none = new MainAgentSession({ send() {}, cwd: process.cwd(), workerPlatforms: [], activityDir: '/tmp/activity' })
  const env0 = none.mcpServers()[0].env
  assert.equal(env0.find(item => item.name === 'AGENTHUB_WORKBUDDY_WORKER').value, '0')
  assert.equal(env0.find(item => item.name === 'AGENTHUB_ACTIVITY_DIR').value, '/tmp/activity')
  const withWorker = new MainAgentSession({ send() {}, cwd: process.cwd(), workerPlatforms: ['workbuddy'] })
  assert.equal(withWorker.mcpServers()[0].env.find(item => item.name === 'AGENTHUB_WORKBUDDY_WORKER').value, '1')
  assert.equal(env0.find(item => item.name === 'AGENTHUB_WORKER_PLATFORMS').value, '')
  const allWorkers = new MainAgentSession({ send() {}, cwd: process.cwd(), workerPlatforms: ['workbuddy', 'codex', 'doubao'], conversationId: 'conv-1' })
  assert.equal(allWorkers.mcpServers()[0].env.find(item => item.name === 'AGENTHUB_WORKER_PLATFORMS').value, 'workbuddy,codex,doubao')
  assert.equal(allWorkers.mcpServers()[0].env.find(item => item.name === 'AGENTHUB_CONVERSATION_ID').value, 'conv-1')
})

test('main agent can resume an existing ACP session with the same project context', async () => {
  const calls = []
  const fake = {
    on() {},
    start() {},
    async initialize() { return {} },
    async newSession() { throw new Error('newSession should not be used for resume') },
    async resumeSession(args) { calls.push(args); return { sessionId: args.sessionId } },
    async close() {},
  }
  const session = new MainAgentSession({ send() {}, cwd: 'C:/project', resumeSessionId: 'session-1', createClient: () => fake })
  const id = await session.start()
  assert.equal(id, 'session-1')
  assert.equal(calls[0].sessionId, 'session-1')
  assert.equal(calls[0].cwd, 'C:/project')
  assert.equal(calls[0].mcpServers[0].env.find(item => item.name === 'AGENTHUB_WORKBUDDY_WORKER').value, '1')
  await session.stop()
})

test('DSH model and reasoning options are read from and written through ACP config options', async () => {
  const h = modelFake()
  const session = new MainAgentSession({ send() {}, cwd: 'C:/project', createClient: () => h.fake })
  const initial = await session.getModelOptions()
  assert.equal(initial.source, 'dsh-acp')
  assert.deepEqual(initial.current, { model: 'deepseek-v4.1-flash', modelLabel: 'DeepSeek-V4.1-Flash', effort: 'high', effortLabel: 'High' })
  assert.deepEqual(initial.models.map(item => item.value), ['deepseek-v4.1-flash', 'deepseek-v4-pro'])
  assert.deepEqual(initial.efforts.map(item => item.label), ['Off', 'High'])
  const selected = await session.setModelSelection({ model: 'deepseek-v4-pro' })
  assert.deepEqual(selected, { model: 'deepseek-v4-pro', modelLabel: 'DeepSeek-V4-Pro', effort: 'high', effortLabel: 'High' })
  assert.deepEqual(h.configs, [{ sessionId: 'acp-model', configId: 'model', value: 'deepseek-v4-pro' }])
  const effort = await session.setModelSelection({ effort: 'off' })
  assert.deepEqual(effort, { model: 'deepseek-v4-pro', modelLabel: 'DeepSeek-V4-Pro', effort: 'off', effortLabel: 'Off' })
  assert.deepEqual(h.configs[1], { sessionId: 'acp-model', configId: 'reasoning_effort', value: 'off' })
  assert.equal(h.configs.length, 2)
  await session.stop()
})

test('a saved DSH model selection is applied when the ACP session starts', async () => {
  const h = modelFake()
  const session = new MainAgentSession({ send() {}, cwd: 'C:/project', modelSelection: { model: 'deepseek-v4-pro', effort: 'off' }, createClient: () => h.fake })
  assert.equal(await session.start(), 'acp-model')
  assert.deepEqual(h.configs, [
    { sessionId: 'acp-model', configId: 'model', value: 'deepseek-v4-pro' },
    { sessionId: 'acp-model', configId: 'reasoning_effort', value: 'off' },
  ])
  assert.deepEqual(await session.setModelSelection({ model: 'deepseek-v4.1-flash' }), { model: 'deepseek-v4.1-flash', modelLabel: 'DeepSeek-V4.1-Flash', effort: 'off', effortLabel: 'Off' })
  assert.equal(h.configs[2].configId, 'model')
  await session.stop()
})

test('DSH sends image prompts as ACP image blocks and falls back to file links for text-only models', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-dsh-attachment-'))
  try {
    const image = path.join(dir, 'probe.png')
    const text = path.join(dir, 'notes.txt')
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9])
    fs.writeFileSync(image, bytes)
    fs.writeFileSync(text, 'attachment body')
    const attachments = [
      { name: 'probe.png', mime: 'image/png', kind: 'image', path: image, size: bytes.length },
      { name: 'notes.txt', mime: 'text/plain', kind: 'file', path: text, size: 15 },
    ]
    const h = modelFake({ rejectImages: true })
    const events = []
    const session = new MainAgentSession({ send: event => events.push(event), cwd: 'C:/project', createClient: () => h.fake })
    const result = await session.sendMessage('', attachments)
    assert.equal(result.stopReason, 'end_turn')
    assert.equal(h.prompts.length, 2)
    const first = h.prompts[0].blocks
    assert.deepEqual(first.map(block => block.type), ['text', 'image', 'resource_link'])
    assert.equal(first[0].text, '请查看以下附件。')
    assert.equal(first[1].data, bytes.toString('base64'))
    assert.equal(first[1].mimeType, 'image/png')
    assert.equal(first[2].uri, pathToFileURL(text).href)
    const fallback = h.prompts[1].blocks
    assert.deepEqual(fallback.map(block => block.type), ['text', 'resource_link', 'resource_link'])
    assert.deepEqual(fallback[1], { type: 'resource_link', name: 'probe.png', uri: pathToFileURL(image).href, mimeType: 'image/png', size: bytes.length })
    assert.equal(fallback[2].name, 'notes.txt')
    assert.ok(events.some(event => event.type === 'notice' && /不支持直接图片输入/.test(String(event.message || ''))))
    await session.stop()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('DSH permission prompts wait for an explicit user choice and cancel when unanswered', async () => {
  const h = modelFake()
  let settings = null
  const events = []
  const session = new MainAgentSession({ send: event => events.push(event), cwd: 'C:/project', createClient: value => { settings = value; return h.fake } })
  await session.start()
  const options = [
    { kind: 'reject_once', optionId: 'deny', name: '拒绝一次' },
    { kind: 'allow_once', optionId: 'allow', name: '允许一次' },
    { kind: 'allow_always', optionId: 'always', name: '始终允许' },
  ]
  const waiting = settings.onPermissionRequest({ options, toolCall: { title: '运行终端命令', rawInput: { command: 'git status' } } })
  let settled = false
  waiting.then(() => { settled = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false, 'permission must not be auto-approved')
  const request = events.find(event => event.type === 'permission-request')
  assert.ok(request)
  assert.equal(request.title, '运行终端命令')
  assert.equal(request.autoAllowed, false)
  assert.match(request.detail, /git status/)
  assert.deepEqual(request.options.map(option => option.optionId), ['deny', 'allow', 'always'])
  assert.equal(session.pendingPermission().requestId, request.requestId)
  assert.equal(session.resolvePermission(request.requestId, 'missing').ok, false)
  assert.equal(session.resolvePermission(request.requestId, 'allow').ok, true)
  assert.equal(await waiting, 'allow')
  assert.equal(session.pendingPermission(), null)
  assert.ok(events.some(event => event.type === 'permission-resolved' && event.optionId === 'allow'))
  const second = settings.onPermissionRequest({ options })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(session.pendingPermission() != null, true)
  await session.stop()
  assert.equal(await second, null, 'stopping the session must cancel a pending permission')
  assert.equal(session.pendingPermission(), null)
})

test('the DSH main session passes the loopback user-confirmation channel to the AgentHub MCP child', () => {
  const session = new MainAgentSession({ send() {}, cwd: 'C:/project', workerPlatforms: [], userConfirmation: { url: 'http://127.0.0.1:4567/confirm', token: 'local-test-token' } })
  const env = session.mcpServers()[0].env
  assert.equal(env.find(item => item.name === 'AGENTHUB_USER_CONFIRM_URL').value, 'http://127.0.0.1:4567/confirm')
  assert.equal(env.find(item => item.name === 'AGENTHUB_USER_CONFIRM_TOKEN').value, 'local-test-token')
})

test('main agent MCP receives the protected orchestration root', () => {
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  process.env.AGENTHUB_ORCHESTRATION_DIR = 'C:\\protected\\orchestration'
  try {
    const session = new MainAgentSession({ send() {}, cwd: process.cwd(), workerPlatforms: [], activityDir: '/tmp/activity' })
    assert.equal(session.mcpServers()[0].env.find(item => item.name === 'AGENTHUB_ORCHESTRATION_DIR').value, 'C:\\protected\\orchestration')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
  }
})

test('the DSH main session gives a long management turn more than the ACP default five minutes', async () => {
  let settings = null
  const h = modelFake()
  const session = new MainAgentSession({ send() {}, cwd: 'C:/project', createClient: value => { settings = value; return h.fake } })
  await session.start()
  assert.equal(settings.promptTimeoutMs, 15 * 60 * 1000)
  const explicit = new MainAgentSession({ send() {}, cwd: 'C:/project', promptTimeoutMs: 123456, createClient: value => { settings = value; return h.fake } })
  await explicit.start()
  assert.equal(settings.promptTimeoutMs, 123456)
  await explicit.stop()
  await session.stop()
})
