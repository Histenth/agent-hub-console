'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough, Writable } = require('node:stream')
const { DshAcpClient } = require('../src/electron/dsh-acp-client.cjs')

function fakeAcp({ comment = 'pong', requirePermission = false } = {}) {
  const proc = new EventEmitter()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  let buffer = ''
  const seen = []
  let pendingPrompt = null
  const send = msg => proc.stdout.write(JSON.stringify(msg) + '\n')
  function handle(msg) {
    seen.push(msg)
    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1' } })
    else if (msg.method === 'session/close') send({ jsonrpc: '2.0', id: msg.id, result: {} })
    else if (msg.method === 'session/set_config_option') send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [{ id: msg.params.configId, currentValue: msg.params.value }] } })
    else if (msg.method === 'session/prompt') {
      if (!requirePermission) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: comment } } } })
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      } else {
        pendingPrompt = msg.id
        send({ jsonrpc: '2.0', id: 900, method: 'session/request_permission', params: { sessionId: 'sess-1', toolCall: { title: 'test tool' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } })
      }
    }
    if (msg.id === 900 && msg.result && pendingPrompt) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'allowed' } } } })
      send({ jsonrpc: '2.0', id: pendingPrompt, result: { stopReason: 'end_turn' } })
    }
  }
  proc.stdin = new Writable({
    write(chunk, enc, callback) {
      buffer += chunk.toString('utf8')
      let idx
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 1)
        if (line.trim()) handle(JSON.parse(line))
      }
      callback()
    },
  })
  proc.kill = () => { proc.emit('exit', 0, null) }
  return { proc, seen }
}

test('starts, initializes and receives ACP update notifications', async () => {
  const fake = fakeAcp()
  const client = new DshAcpClient({ spawnImpl: () => fake.proc })
  const updates = []
  client.on('update', item => updates.push(item))
  client.start()
  const init = await client.initialize()
  assert.equal(init.protocolVersion, 1)
  const created = await client.newSession({ cwd: 'C:\\temp', mcpServers: [] })
  assert.equal(created.sessionId, 'sess-1')
  const result = await client.prompt({ sessionId: 'sess-1', text: 'ping' })
  assert.equal(result.stopReason, 'end_turn')
  assert.equal(updates[0].text, 'pong')
  assert.equal(updates[0].update.sessionUpdate, 'agent_message_chunk')
})

test('returns the permission option chosen by the handler', async () => {
  const fake = fakeAcp({ requirePermission: true })
  const client = new DshAcpClient({ spawnImpl: () => fake.proc, onPermissionRequest: async () => 'allow' })
  client.start()
  await client.initialize()
  await client.newSession({ cwd: 'C:\\temp', mcpServers: [] })
  const result = await client.prompt({ sessionId: 'sess-1', text: 'do it' })
  assert.equal(result.stopReason, 'end_turn')
  const permissionResponse = fake.seen.find(item => item.id === 900 && item.result)
  assert.equal(permissionResponse.result.outcome.outcome, 'selected')
  assert.equal(permissionResponse.result.outcome.optionId, 'allow')
})


test('sends ACP content blocks and writes model config options on the wire', async () => {
  const fake = fakeAcp()
  const client = new DshAcpClient({ spawnImpl: () => fake.proc })
  client.start()
  await client.initialize()
  await client.newSession({ cwd: 'C:\\temp', mcpServers: [] })
  const blocks = [
    { type: 'text', text: '看看这张图' },
    { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
    { type: 'resource_link', name: 'notes.txt', uri: 'file:///C:/tmp/notes.txt', mimeType: 'text/plain', size: 12 },
  ]
  const result = await client.prompt({ sessionId: 'sess-1', blocks })
  assert.equal(result.stopReason, 'end_turn')
  const prompt = fake.seen.find(message => message.method === 'session/prompt')
  assert.deepEqual(prompt.params.prompt, blocks)
  const config = await client.setConfigOption({ sessionId: 'sess-1', configId: 'model', value: 'deepseek-v4-pro' })
  assert.deepEqual(config.configOptions, [{ id: 'model', currentValue: 'deepseek-v4-pro' }])
  const update = fake.seen.find(message => message.method === 'session/set_config_option')
  assert.deepEqual(update.params, { sessionId: 'sess-1', configId: 'model', value: 'deepseek-v4-pro' })
})
