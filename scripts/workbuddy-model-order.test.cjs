'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createPlatformAdapter } = require('../src/electron/mcp-workbuddy-server.cjs')

function adapterWith(events) {
  let submitted = false
  return createPlatformAdapter(9333, {
    isAutomationReady: async () => true,
    openWorkBuddyConversation: async (_port, id) => { events.push('open:' + id) },
    startNewWorkBuddyConversation: async () => { events.push('new') },
    setWorkBuddyModel: async (_port, selection) => { events.push('set:' + selection.model); return { ok: true, current: selection.model } },
    submitWorkBuddyMessage: async (_port, _text, options) => { events.push('submit:' + JSON.stringify(options)); submitted = true; return { ok: true, sessionId: 'wb-target' } },
    sendWorkBuddyMessage: async (_port, _text, options) => { events.push('send:' + JSON.stringify(options)); return { text: 'reply', status: 'completed', sessionId: options.expectedSessionId } },
    // wait=false now requires proof that THIS send added a new user message;
    // read-back stays empty until submit has happened.
    readWorkBuddyConversation: async () => submitted
      ? { sessionId: 'wb-target', messages: [{ role: 'user', text: 'work' }] }
      : { sessionId: 'wb-target', messages: [] },
  })
}

test('WorkBuddy opens the bound worker conversation before setting its per-conversation model', async () => {
  const events = []
  const result = await adapterWith(events).send({ text: 'work', workerSessionId: 'wb-target', modelSelection: { model: 'fast' }, timeoutMs: 10000 })
  assert.equal(result.sent, true)
  assert.deepEqual(events, [
    'open:wb-target',
    'set:fast',
    'send:{"timeoutMs":10000,"expectedSessionId":"wb-target","requireBlankConversation":false}',
  ])
})

test('WorkBuddy creates a new worker conversation before setting its model and submitting without waiting', async () => {
  const events = []
  const result = await adapterWith(events).send({ text: 'work', startNewWorkerConversation: true, wait: false, modelSelection: { model: 'fast' } })
  assert.equal(result.sent, true)
  assert.deepEqual(events, [
    'new',
    'set:fast',
    'submit:{"requireBlankConversation":true}',
  ])
})

test('WorkBuddy rejects effort before touching the native conversation', async () => {
  const events = []
  await assert.rejects(() => adapterWith(events).send({ text: 'work', workerSessionId: 'wb-target', modelSelection: { model: 'fast', effort: 'high' } }), /不支持推理强度/)
  assert.deepEqual(events, [])
})

test('WorkBuddy reports the native session id even when the wait later times out', async () => {
  const ids = []
  const seen = []
  const adapter = createPlatformAdapter(9333, {
    isAutomationReady: async () => true,
    openWorkBuddyConversation: async () => {},
    startNewWorkBuddyConversation: async () => {},
    setWorkBuddyModel: async () => ({ ok: true }),
    submitWorkBuddyMessage: async () => ({ ok: true, sessionId: 'wb-new' }),
    sendWorkBuddyMessage: async (_port, _text, options) => {
      seen.push(typeof options.onSessionId)
      options.onSessionId('wb-early')
      const error = new Error('等待 WorkBuddy 响应超时')
      error.sessionId = 'wb-early'
      throw error
    },
    readWorkBuddyConversation: async () => ({ sessionId: 'wb-early', messages: [] }),
  })
  await assert.rejects(() => adapter.send({ text: 'work', startNewWorkerConversation: true, timeoutMs: 10000, onSessionId: id => ids.push(id) }), /超时/)
  assert.deepEqual(seen, ['function'])
  assert.deepEqual(ids, ['wb-early'])
})

test('WorkBuddy read keeps long final reports instead of cutting them at 2000 characters', async () => {
  const longReport = '报告正文'.repeat(1500)
  const adapter = createPlatformAdapter(9333, {
    isAutomationReady: async () => true,
    openWorkBuddyConversation: async () => {},
    readWorkBuddyConversation: async () => ({ sessionId: 'wb-long', busy: false, messages: [{ role: 'assistant', text: longReport }] }),
  })
  const state = await adapter.read({ workerSessionId: 'wb-long', limit: 5 })
  assert.equal(state.messages[0].text, longReport)
})
