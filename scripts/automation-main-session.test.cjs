'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { AutomationMainSession } = require('../src/electron/automation-main-session.cjs')

function harness(overrides = {}) {
  const calls = []
  const adapter = {
    port: 9333,
    startNewConversation: async port => { calls.push(['new', port]) },
    openConversation: async (port, sessionId) => { calls.push(['open', port, sessionId]) },
    sendMessage: async (port, text, options) => {
      calls.push(['send', port, text, options.reuseConversation, Boolean(options.signal)])
      return { ok: true, text: 'MAIN_OK', sessionId: 'native-1' }
    },
    stopGeneration: async port => { calls.push(['stop', port]) },
    ...overrides,
  }
  const events = []
  const saved = []
  const session = new AutomationMainSession({
    platformId: 'workbuddy', port: 9333, adapter,
    send: event => events.push(event),
    onSessionId: id => saved.push(id),
  })
  return { session, adapter, calls, events, saved }
}

test('a native main session starts one new conversation, sends one turn and emits one final reply', async () => {
  const h = harness()
  await h.session.start()
  assert.equal(h.session.status().running, true)
  assert.deepEqual(h.calls, [['new', 9333]])
  const result = await h.session.sendMessage('hello native')
  assert.equal(result.stopReason, 'end_turn')
  assert.equal(result.sessionId, 'native-1')
  assert.deepEqual(h.calls[1], ['send', 9333, 'hello native', true, true])
  assert.deepEqual(h.saved, ['native-1'])
  const updates = h.events.filter(event => event.type === 'update')
  assert.equal(updates.length, 1)
  assert.equal(updates[0].sessionUpdate, 'agent_message_chunk')
  assert.equal(updates[0].text, 'MAIN_OK')
  assert.deepEqual(h.session.status(), { type: 'status', running: true, busy: false, sessionId: 'native-1' })
  assert.ok(h.events.some(event => event.type === 'status' && event.busy === true))
})

test('a saved native session id resumes the same platform conversation instead of creating a new one', async () => {
  const h = harness()
  const session = new AutomationMainSession({
    platformId: 'doubao', port: 9334, adapter: h.adapter, resumeSessionId: 'native-saved',
    send: () => {},
  })
  assert.equal(await session.start(), 'native-saved')
  assert.deepEqual(h.calls, [['open', 9334, 'native-saved']])
  assert.equal(session.status().running, true)
})

test('stopping an in-flight native main turn aborts the wait and asks the platform UI to stop', async () => {
  let signalStarted
  const started = new Promise(resolve => { signalStarted = resolve })
  const calls = []
  const events = []
  const adapter = {
    port: 9333,
    startNewConversation: async () => {},
    openConversation: async () => {},
    sendMessage: (_port, _text, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      })
      signalStarted()
    }),
    stopGeneration: async () => { calls.push('stop') },
  }
  const session = new AutomationMainSession({ platformId: 'workbuddy', port: 9333, adapter, send: event => events.push(event) })
  await session.start()
  const pending = session.sendMessage('long task')
  await started
  assert.equal(session.status().busy, true)
  await session.stop()
  const result = await pending
  assert.equal(result.stopReason, 'cancelled')
  assert.deepEqual(calls, ['stop'])
  assert.equal(session.status().running, false)
  assert.equal(session.status().busy, false)
  assert.ok(events.some(event => event.type === 'status' && event.stopped === true))
})

test('a saved native session never falls back to creating a new platform conversation', async () => {
  let created = 0
  const adapter = {
    port: 9333,
    startNewConversation: async () => { created += 1 },
    openConversation: async () => { throw new Error('平台里找不到已绑定会话') },
    sendMessage: async () => ({ ok: true, text: 'SHOULD_NOT_SEND', sessionId: 'new-1' }),
    stopGeneration: async () => {},
  }
  const events = []
  const session = new AutomationMainSession({ platformId: 'workbuddy', port: 9333, adapter, resumeSessionId: 'native-saved', send: event => events.push(event) })
  await assert.rejects(session.start(), /找不到已绑定会话/)
  assert.equal(created, 0)
  assert.equal(session.status().running, false)
  assert.equal(session.status().sessionId, 'native-saved')
  await assert.rejects(session.sendMessage('hello'), /找不到已绑定会话|消息/)
  assert.equal(created, 0)
})

test('a native main session never silently rebinds to a different conversation', async () => {
  const saved = []
  const events = []
  const adapter = {
    port: 9333,
    startNewConversation: async () => {},
    openConversation: async () => ({ ok: true, sessionId: 'native-saved' }),
    sendMessage: async () => ({ ok: true, text: 'FROM_ANOTHER_CHAT', sessionId: 'native-new' }),
    stopGeneration: async () => {},
  }
  const session = new AutomationMainSession({
    platformId: 'workbuddy', port: 9333, adapter, resumeSessionId: 'native-saved',
    send: event => events.push(event), onSessionId: id => saved.push(id),
  })
  await assert.rejects(session.sendMessage('hello'), /不一致/)
  assert.equal(session.status().sessionId, 'native-saved')
  assert.deepEqual(saved, [])
  assert.ok(events.some(event => event.type === 'error' && /不一致/.test(String(event.message || ''))))
  assert.ok(events.some(event => event.type === 'status' && event.busy === false))
})

test('a newly discovered native session is saved immediately even when the first reply times out', async () => {
  const saved = []
  const events = []
  const adapter = {
    port: 9333,
    startNewConversation: async () => {},
    openConversation: async () => {},
    sendMessage: async (_port, _text, options) => {
      options.onSessionId('native-first')
      const error = new Error('reply timeout')
      error.uncertain = true
      throw error
    },
    stopGeneration: async () => {},
  }
  const session = new AutomationMainSession({ platformId: 'workbuddy', port: 9333, adapter, send: event => events.push(event), onSessionId: id => saved.push(id) })
  await assert.rejects(session.sendMessage('first turn'), /reply timeout/)
  assert.equal(session.status().running, true)
  assert.equal(session.status().busy, false)
  assert.equal(session.status().sessionId, 'native-first')
  assert.deepEqual(saved, ['native-first'])
  assert.ok(events.some(event => event.type === 'error' && /reply timeout/.test(String(event.message || ''))))
  // The next turn is bound to that first native conversation, so it is opened, not created again.
  let startedNew = 0
  adapter.startNewConversation = async () => { startedNew += 1 }
  adapter.sendMessage = async (_port, _text, options) => {
    assert.equal(options.expectedSessionId, 'native-first')
    return { ok: true, text: 'SECOND_OK', sessionId: 'native-first' }
  }
  const second = await session.sendMessage('second turn')
  assert.equal(second.stopReason, 'end_turn')
  assert.equal(startedNew, 0)
  assert.deepEqual(saved, ['native-first'])
})

test('a native main session exposes real platform model options and persists overrides', async () => {
  const sets = []
  const listed = []
  const catalog = {
    source: 'workbuddy',
    current: { model: 'fast', modelLabel: '快速' },
    models: [
      { value: 'fast', label: '快速', description: '0.15x' },
      { value: 'hy4.1-flash', label: '快速 (hy4.1-flash)', description: 'new 限时免费 0.00x' },
    ],
    efforts: [],
  }
  const h = harness({
    async listModels(port) { listed.push(port); return catalog },
    async setModel(port, selection) { sets.push({ port, ...selection }); return { ok: true } }
  })
  const session = new AutomationMainSession({
    platformId: 'workbuddy', port: 9333, adapter: h.adapter, resumeSessionId: 'native-1',
    modelSelection: { model: 'fast', modelLabel: '快速' }, send: () => {},
  })
  await session.start()
  assert.deepEqual(sets, [{ port: 9333, model: 'fast', modelLabel: '快速' }])
  assert.deepEqual(await session.getModelOptions(), catalog)
  assert.deepEqual(listed, [9333])
  const selected = await session.setModelSelection({ model: 'hy4.1-flash', modelLabel: '快速 (hy4.1-flash)' })
  assert.deepEqual(selected, { model: 'hy4.1-flash', modelLabel: '快速 (hy4.1-flash)' })
  assert.deepEqual(sets[sets.length - 1], { port: 9333, model: 'hy4.1-flash', modelLabel: '快速 (hy4.1-flash)' })
  const withEffort = await session.setModelSelection({ effort: 'high' })
  assert.deepEqual(withEffort, { model: 'hy4.1-flash', modelLabel: '快速 (hy4.1-flash)', effort: 'high' })
  assert.deepEqual(sets[sets.length - 1], { port: 9333, model: 'hy4.1-flash', modelLabel: '快速 (hy4.1-flash)', effort: 'high' })
})

test('changing a native main model clears the previous model effort, and a failed switch does not replace the stored selection', async () => {
  const sets = []
  const h = harness({
    async setModel(port, selection) {
      sets.push({ port, ...selection })
      if (selection.model === 'broken') throw new Error('该模型不接受旧强度')
      return { ok: true }
    },
  })
  const session = new AutomationMainSession({
    platformId: 'doubao', port: 9334, adapter: h.adapter, resumeSessionId: 'native-1',
    modelSelection: { model: 'old', modelLabel: '旧模型', effort: 'high', effortLabel: '高' }, send: () => {},
  })
  await session.start()
  assert.equal(sets[sets.length - 1].effort, 'high')
  const switched = await session.setModelSelection({ model: 'new', modelLabel: '新模型' })
  assert.deepEqual(switched, { model: 'new', modelLabel: '新模型' })
  assert.deepEqual(sets[sets.length - 1], { port: 9334, model: 'new', modelLabel: '新模型' })
  await assert.rejects(() => session.setModelSelection({ model: 'broken', modelLabel: '坏模型' }), /不接受旧强度/)
  assert.deepEqual(session.modelSelection, { model: 'new', modelLabel: '新模型' })
  await session.setModelSelection({ effort: 'high', effortLabel: '高' })
  const cleared = await session.setModelSelection({ effort: '' })
  assert.deepEqual(cleared, { model: 'new', modelLabel: '新模型' })
  assert.deepEqual(sets[sets.length - 1], { port: 9334, model: 'new', modelLabel: '新模型' })
})

test('a native main session forwards attachments and supplies text for an attachment-only turn', async () => {
  let captured = null
  const h = harness({
    async sendMessage(port, text, options) {
      captured = { port, text, attachments: options.attachments }
      return { ok: true, text: 'ATTACHMENT_OK', sessionId: 'native-1' }
    },
  })
  const files = [
    { name: '图.png', mime: 'image/png', kind: 'image', path: 'C:/tmp/图.png', size: 10, storedName: 'x.png', dataBase64: 'ignored' },
    { name: '笔记.txt', mime: 'text/plain', kind: 'file', path: 'C:/tmp/笔记.txt' },
  ]
  const result = await h.session.sendMessage('', files)
  assert.equal(captured.port, 9333)
  assert.equal(captured.text, '请查看附件。')
  assert.deepEqual(captured.attachments, [
    { name: '图.png', mime: 'image/png', path: 'C:/tmp/图.png' },
    { name: '笔记.txt', mime: 'text/plain', path: 'C:/tmp/笔记.txt' },
  ])
  assert.equal(result.stopReason, 'end_turn')
  assert.equal(result.text, 'ATTACHMENT_OK')
})

test('native main sessions append AgentHub context while keeping the clean reply probe', async () => {
  let captured = null
  const adapter = {
    port: 9333, startNewConversation: async () => {}, openConversation: async () => {},
    async sendMessage(port, text, options) { captured = { port, text, replyText: options.replyText }; return { ok: true, text: 'NATIVE_OK', sessionId: 'native-1' } },
    stopGeneration: async () => {},
  }
  const session = new AutomationMainSession({
    platformId: 'workbuddy', port: 9333, adapter, cwd: 'C:/project', conversationId: 'conv-native',
    workerPlatforms: ['codex', 'dsh'], send: () => {},
  })
  const result = await session.sendMessage('请帮我检查代码')
  assert.equal(result.stopReason, 'end_turn')
  assert.equal(captured.port, 9333)
  assert.equal(captured.replyText, '请帮我检查代码')
  assert.match(captured.text, /^请帮我检查代码\n\n【AgentHub 主 Agent 上下文】/)
  assert.match(captured.text, /AgentHub 对话 conv-native/)
  assert.match(captured.text, /项目目录：C:\/project/)
  assert.match(captured.text, /agenthub_worker/)
  assert.match(captured.text, /不等待最终答复/)
  assert.doesNotMatch(captured.text, /codex_send|dsh_send|workbuddy_send/)
  assert.doesNotMatch(captured.text, /agenthub-doubao\.cmd/)
})

test('a Doubao main turn sends the local CLI instructions but matches on the original text only', async () => {
  let captured = null
  const adapter = {
    port: 9334, startNewConversation: async () => {}, openConversation: async () => {},
    async sendMessage(port, text, options) { captured = { port, text, replyText: options.replyText, attachments: options.attachments }; return { ok: true, text: 'DOUBAO_NATIVE_OK', sessionId: '38462517251954690' } },
    stopGeneration: async () => {},
  }
  const session = new AutomationMainSession({
    platformId: 'doubao', port: 9334, adapter, cwd: 'C:/project', conversationId: 'conv-doubao',
    workerPlatforms: ['codex'], nativeCliPath: 'C:/Users/me/.agenthub/bin/agenthub-doubao.cmd', send: () => {},
  })
  const result = await session.sendMessage('', [{ name: '图.png', mime: 'image/png', path: 'C:/tmp/图.png' }])
  assert.equal(result.stopReason, 'end_turn')
  assert.equal(captured.replyText, '请查看附件。')
  assert.match(captured.text, /^请查看附件。\n\n【AgentHub 主 Agent 上下文】/)
  assert.match(captured.text, /AGENTHUB|agenthub-doubao\.cmd/)
  assert.match(captured.text, /agenthub-doubao\.cmd" worker send codex/)
  assert.match(captured.text, /只确认目标平台原生会话接收/)
  assert.match(captured.text, /conv-doubao/)
  assert.equal(captured.attachments.length, 1)
})

test('a first native turn requires the fresh blank chat and later turns bind to the discovered session', async () => {
  const seen = []
  const adapter = {
    port: 9333,
    startNewConversation: async () => {},
    openConversation: async () => ({ ok: true, sessionId: 'native-first' }),
    sendMessage: async (_port, _text, options) => {
      seen.push({ requireBlankConversation: options.requireBlankConversation, expectedSessionId: options.expectedSessionId, reuseConversation: options.reuseConversation })
      return { ok: true, text: 'OK', sessionId: 'native-first' }
    },
    stopGeneration: async () => {},
  }
  const session = new AutomationMainSession({ platformId: 'workbuddy', port: 9333, adapter, send: () => {} })
  await session.start()
  await session.sendMessage('first')
  await session.sendMessage('second')
  assert.deepEqual(seen[0], { requireBlankConversation: true, expectedSessionId: null, reuseConversation: true })
  assert.deepEqual(seen[1], { requireBlankConversation: false, expectedSessionId: 'native-first', reuseConversation: true })
})
