'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { WorkBuddyWorkerAdapter, DoubaoWorkerAdapter, findSubmittedUserIndex, matchKey } = require('../src/electron/platform-native-adapters.cjs')
const crypto = require('node:crypto')

test('WorkBuddy send confirms native receipt without waiting for the final reply; observe emits progress then one final', async () => {
  let state = { sessionId: 'wb-1', title: 'WB', busy: false, messages: [] }
  let submitted = false
  const adapter = new WorkBuddyWorkerAdapter({
    confirmTimeoutMs: 120, pollIntervalMs: 1,
    startConversation: async () => { state = { sessionId: 'wb-1', title: 'WB', busy: false, messages: [] } },
    openConversation: async () => {},
    readConversation: async () => ({ ...state, messages: state.messages.map(item => ({ ...item })) }),
    submitMessage: async () => { submitted = true; state.messages.push({ role: 'user', text: '请修复 T-0004' }); state.busy = true; return { ok: true } },
  })
  const sent = await adapter.send({ dispatchId: 'dsp-1', conversationId: 'conv-1', projectRoot: 'C:/p', text: '请修复 T-0004' })
  assert.equal(submitted, true)
  assert.equal(sent.accepted, true)
  assert.equal(sent.state, 'accepted')
  const p1 = await adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(p1.state, 'generating')
  assert.ok(p1.events.some(event => event.type === 'accepted'))
  state.messages.push({ role: 'assistant', text: '正在读取代码', status: 'running' })
  const p2 = await adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(p2.state, 'generating')
  assert.ok(p2.events.some(event => event.type === 'progress'))
  assert.equal(p2.events.some(event => event.type === 'final'), false)
  state.messages.push({ role: 'assistant', text: '完整结果报告', status: 'done' })
  const p3 = await adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(p3.events.some(event => event.type === 'final'), false)
  state.busy = false
  const p4 = await adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(p4.state, 'completed')
  assert.ok(p4.events.some(event => event.type === 'final' && /完整结果报告/.test(event.payload.text)))
  assert.equal(p4.events.filter(event => event.type === 'final').length, 1)
})

test('WorkBuddy send returns queued, never failed, when native receipt confirmation is not visible yet', async () => {
  const state = { sessionId: 'wb-2', title: 'WB', busy: false, messages: [] }
  const adapter = new WorkBuddyWorkerAdapter({
    confirmTimeoutMs: 5, pollIntervalMs: 1,
    startConversation: async () => {}, openConversation: async () => {},
    readConversation: async () => ({ ...state }),
    submitMessage: async () => ({ ok: true }),
  })
  const sent = await adapter.send({ dispatchId: 'dsp-2', conversationId: 'c', projectRoot: 'p', text: '任务' })
  assert.equal(sent.accepted, false)
  assert.equal(sent.state, 'queued')
  state.messages.push({ role: 'user', text: '任务' }, { role: 'assistant', text: '完成', status: 'done' })
  const observed = await adapter.observe({ dispatchId: 'dsp-2' })
  assert.ok(observed.events.some(event => event.type === 'accepted'))
  assert.ok(observed.events.some(event => event.type === 'final'))
  assert.equal(observed.state, 'completed')
})

test('a native session mismatch is an observation error, never a final event for another dispatch', async () => {
  let state = { sessionId: 'wb-a', title: 'A', busy: false, messages: [] }
  const adapter = new WorkBuddyWorkerAdapter({
    confirmTimeoutMs: 50, pollIntervalMs: 1,
    startConversation: async () => {}, openConversation: async () => {},
    readConversation: async () => ({ ...state, messages: state.messages.slice() }),
    submitMessage: async () => { state.messages.push({ role: 'user', text: 'A 的任务' }); return { ok: true } },
  })
  await adapter.send({ dispatchId: 'dsp-a', conversationId: 'c', projectRoot: 'p', text: 'A 的任务' })
  state.sessionId = 'wb-b'
  await assert.rejects(adapter.observe({ dispatchId: 'dsp-a' }), /会话与派发绑定不一致/)
})

test('Doubao final requires the native done marker; streamed text is only progress', async () => {
  let state = { sessionId: null, title: '豆包', messages: [] }
  const adapter = new DoubaoWorkerAdapter({
    confirmTimeoutMs: 120, pollIntervalMs: 1,
    startConversation: async () => {}, openConversation: async () => {}, waitForReady: async () => {}, ensureLocalMode: async () => {},
    readConversation: async () => ({ ...state, messages: state.messages.slice() }),
    submitMessage: async () => { state.sessionId = 'db-1'; state.messages.push({ role: 'user', text: '分析日志' }, { role: 'assistant', text: '正在分析', status: '' }); return { ok: true } },
  })
  const sent = await adapter.send({ dispatchId: 'dsp-d', conversationId: 'c', projectRoot: 'p', text: '分析日志' })
  assert.equal(sent.accepted, true)
  assert.equal(sent.nativeSessionId, 'db-1')
  const p1 = await adapter.observe({ dispatchId: 'dsp-d' })
  assert.equal(p1.state, 'generating')
  assert.equal(p1.events.some(event => event.type === 'final'), false)
  state.messages[1] = { role: 'assistant', text: '完整分析', status: 'done' }
  const p2 = await adapter.observe({ dispatchId: 'dsp-d' })
  assert.equal(p2.state, 'completed')
  assert.equal(p2.events.filter(event => event.type === 'final').length, 1)
})

test('WorkBuddy and Doubao observation cursors survive a new adapter instance without resending', async () => {
  let wbState = { sessionId: 'wb-r', title: 'WB', busy: true, messages: [] }
  const wbOptions = {
    confirmTimeoutMs: 80, pollIntervalMs: 1,
    startConversation: async () => {}, openConversation: async () => {},
    readConversation: async () => ({ ...wbState, messages: wbState.messages.map(item => ({ ...item })) }),
    submitMessage: async () => { wbState.messages.push({ role: 'user', text: '恢复 WorkBuddy 任务' }); return { ok: true } },
  }
  const wb1 = new WorkBuddyWorkerAdapter(wbOptions)
  const wbSent = await wb1.send({ dispatchId: 'dsp-wb-r', conversationId: 'c', projectRoot: 'p', text: '恢复 WorkBuddy 任务' })
  assert.equal(wbSent.accepted, true)
  const wbSnapshot = { dispatchId: 'dsp-wb-r', nativeSessionId: 'wb-r', adapterState: wb1.exportState('dsp-wb-r') }
  wbState.messages.push({ role: 'assistant', text: 'WorkBuddy 恢复后的结果', status: 'done' })
  wbState.busy = false
  const wb2 = new WorkBuddyWorkerAdapter(wbOptions)
  assert.equal(wb2.restore(wbSnapshot).supported, true)
  const wbObserved = await wb2.observe({ dispatchId: 'dsp-wb-r' })
  assert.equal(wbObserved.state, 'completed')
  assert.ok(wbObserved.events.some(event => event.type === 'final' && /恢复后的结果/.test(event.payload.text)))

  let dbState = { sessionId: 'db-r', title: '豆包', messages: [] }
  const dbOptions = {
    confirmTimeoutMs: 80, pollIntervalMs: 1,
    startConversation: async () => {}, openConversation: async () => {}, waitForReady: async () => {}, ensureLocalMode: async () => {},
    readConversation: async () => ({ ...dbState, messages: dbState.messages.slice() }),
    submitMessage: async () => { dbState.messages.push({ role: 'user', text: '恢复豆包任务' }, { role: 'assistant', text: '还在处理', status: '' }); return { ok: true } },
  }
  const db1 = new DoubaoWorkerAdapter(dbOptions)
  const dbSent = await db1.send({ dispatchId: 'dsp-db-r', conversationId: 'c', projectRoot: 'p', text: '恢复豆包任务' })
  assert.equal(dbSent.accepted, true)
  const dbSnapshot = { dispatchId: 'dsp-db-r', nativeSessionId: 'db-r', adapterState: db1.exportState('dsp-db-r') }
  dbState.messages[1] = { role: 'assistant', text: '豆包恢复后的结果', status: 'done' }
  const db2 = new DoubaoWorkerAdapter(dbOptions)
  assert.equal(db2.restore(dbSnapshot).supported, true)
  const dbObserved = await db2.observe({ dispatchId: 'dsp-db-r' })
  assert.equal(dbObserved.state, 'completed')
  assert.ok(dbObserved.events.some(event => event.type === 'final' && /恢复后的结果/.test(event.payload.text)))
})

test('native Markdown re-rendering no longer defeats receipt matching', () => {
  const request = '任务：检查 `workbuddy_read`/read 路径必须在打开绑定会话后核对实际 sessionId；后续说明保持足够长以便比对，不得把前台其他会话消息归到当前绑定。'
  const rendered = '任务：检查 workbuddyread read \u200b\u200b 路径必须在打开绑定会话后核对实际 sessionId；后续说明保持足够长以便比对，不得把前台其他会话消息归到当前绑定。'
  assert.equal(matchKey(request), matchKey(rendered))
  const messages = [{ role: 'assistant', text: '旧回复' }, { role: 'user', text: rendered }]
  assert.equal(findSubmittedUserIndex(messages, 1, request), 1)
  assert.equal(findSubmittedUserIndex([{ role: 'user', text: '完全无关的任务' }], 1, request), -1)
})

test('an identical old prompt is not mistaken for the new submission, but a repeated new task is', () => {
  const request = '同一个任务不能把旧消息当成本轮送达'
  const hash = crypto.createHash('sha256').update(matchKey(request)).digest('hex').slice(0, 16)
  const baseline = [{ role: 'user', text: request }, { role: 'assistant', text: '旧回复' }]
  assert.equal(findSubmittedUserIndex(baseline, 1, request, [hash]), -1)
  assert.equal(findSubmittedUserIndex([...baseline, { role: 'user', text: request }], 1, request, [hash]), 2)
})

test('WorkBuddy first message can start from a confirmed blank task and binds the newly created native session', async () => {
  const state = { sessionId: null, title: 'WorkBuddy', busy: false, messages: [] }
  const bound = []
  const adapter = new WorkBuddyWorkerAdapter({
    confirmTimeoutMs: 120, pollIntervalMs: 1,
    startConversation: async () => {}, openConversation: async () => {},
    readConversation: async () => ({ ...state, messages: state.messages.map(item => ({ ...item })) }),
    submitMessage: async (_port, text, options) => { assert.deepEqual(options, { requireBlankConversation: true }); state.sessionId = 'wb-new'; state.messages.push({ role: 'user', text }); state.busy = true; return { ok: true } },
    bindSession: (_root, binding) => bound.push(binding),
  })
  const sent = await adapter.send({ dispatchId: 'dsp-new', conversationId: 'conv-new', projectRoot: 'p', text: '第一条任务' })
  assert.equal(sent.accepted, true)
  assert.equal(sent.nativeSessionId, 'wb-new')
  assert.equal(bound.length, 1)
  assert.equal(bound[0].sessionId, 'wb-new')
  assert.equal(bound[0].conversationId, 'conv-new')
})

test('a late WorkBuddy session id stays queued and is adopted only with the submitted user message on observe', async () => {
  const state = { sessionId: null, title: 'WorkBuddy', busy: false, messages: [] }
  const bound = []
  const adapter = new WorkBuddyWorkerAdapter({
    confirmTimeoutMs: 5, pollIntervalMs: 1,
    startConversation: async () => {}, openConversation: async () => {},
    readConversation: async () => ({ ...state, messages: state.messages.map(item => ({ ...item })) }),
    submitMessage: async (_port, text) => { state.messages.push({ role: 'user', text }); return { ok: true } },
    bindSession: (_root, binding) => bound.push(binding),
  })
  const sent = await adapter.send({ dispatchId: 'dsp-late', conversationId: 'conv-late', projectRoot: 'p', text: '晚到会话任务' })
  assert.equal(sent.accepted, false)
  assert.equal(sent.state, 'queued')
  assert.equal(sent.nativeSessionId, null)
  assert.equal(bound.length, 0)
  state.sessionId = 'wb-late'
  state.busy = true
  const observed = await adapter.observe({ dispatchId: 'dsp-late' })
  assert.equal(observed.nativeSessionId, 'wb-late')
  assert.equal(observed.state, 'generating')
  assert.ok(observed.events.some(event => event.type === 'accepted'))
  assert.equal(bound.length, 1)
  assert.equal(bound[0].sessionId, 'wb-late')
})

test('WorkBuddy and Doubao capability declarations reflect the real handoff canaries', () => {
  const adapter = new WorkBuddyWorkerAdapter({})
  assert.equal(adapter.capabilities.localFiles, true)
  assert.equal(adapter.capabilities.executionUnit.mode, 'single')
  const doubao = new DoubaoWorkerAdapter({})
  assert.equal(doubao.capabilities.localFiles, true)
  assert.equal(doubao.capabilities.executionUnit.mode, 'single')
})

test('Doubao worker send switches to local-computer mode before submitting; a failed switch blocks sending', async () => {
  let state = { sessionId: 'db-mode', title: '豆包', messages: [] }
  const calls = []
  const adapter = new DoubaoWorkerAdapter({
    confirmTimeoutMs: 80, pollIntervalMs: 1,
    startConversation: async () => {}, openConversation: async () => {}, waitForReady: async () => {},
    ensureLocalMode: async () => { calls.push('mode'); return { ok: true, mode: '本地电脑' } },
    readConversation: async () => ({ ...state, messages: state.messages.slice() }),
    submitMessage: async (_port, text) => { calls.push('submit'); state.messages.push({ role: 'user', text }); return { ok: true } },
  })
  const sent = await adapter.send({ dispatchId: 'dsp-mode', conversationId: 'c', projectRoot: 'p', workerSessionId: 'db-mode', text: '读取交接包' })
  assert.equal(sent.accepted, true)
  assert.deepEqual(calls, ['mode', 'submit'])
  let blockedSubmit = false
  const blocked = new DoubaoWorkerAdapter({
    confirmTimeoutMs: 80, pollIntervalMs: 1,
    startConversation: async () => {}, openConversation: async () => {}, waitForReady: async () => {},
    ensureLocalMode: async () => ({ ok: false, error: '模式菜单没有本地电脑' }),
    readConversation: async () => ({ sessionId: 'db-block', title: '豆包', messages: [] }),
    submitMessage: async () => { blockedSubmit = true; return { ok: true } },
  })
  await assert.rejects(blocked.send({ dispatchId: 'dsp-block', conversationId: 'c', projectRoot: 'p', workerSessionId: 'db-block', text: '读取交接包' }), /模式菜单没有本地电脑/)
  assert.equal(blockedSubmit, false)
})

test('Doubao never binds a transient local_ route and adopts the stable sidebar conversation on observe', async () => {
  let state = { title: '豆包工作', sessionId: null, routeSessionId: 'local_2115219061163135', transientSessionId: 'local_2115219061163135', selectedConversationId: null, conversations: [{ id: '38462279706417410', title: '旧会话' }], messages: [] }
  const bound = []
  const adapter = new DoubaoWorkerAdapter({
    confirmTimeoutMs: 80, pollIntervalMs: 1,
    startConversation: async () => {}, openConversation: async () => {}, waitForReady: async () => {}, ensureLocalMode: async () => ({ ok: true }),
    sessionFor: () => null,
    bindSession: (_root, binding) => bound.push(binding),
    readConversation: async () => ({ ...state, messages: state.messages.map(item => ({ ...item })) }),
    submitMessage: async (_port, text, options) => { assert.equal(options.requireBlankConversation, true); state.messages.push({ role: 'user', text }); return { ok: true } },
  })
  const sent = await adapter.send({ dispatchId: 'dsp-local', conversationId: 'conv-local', projectRoot: 'p', text: '读取交接包' })
  assert.equal(sent.accepted, true)
  assert.equal(sent.nativeSessionId, null)
  assert.equal(bound.length, 0)
  state = { title: '豆包工作', sessionId: '38462652591944450', routeSessionId: '38462652591944450', transientSessionId: null, selectedConversationId: '38462652591944450', conversations: [{ id: '38462279706417410', title: '旧会话' }, { id: '38462652591944450', title: 'AgentHub交接包派发与执行' }], messages: [{ role: 'user', text: '读取交接包' }, { role: 'assistant', text: '已完成', status: 'done' }] }
  const observed = await adapter.observe({ dispatchId: 'dsp-local' })
  assert.equal(observed.state, 'completed')
  assert.equal(observed.nativeSessionId, '38462652591944450')
  assert.equal(bound.length, 1)
  assert.equal(bound[0].sessionId, '38462652591944450')
})

test('Doubao cancel stops native generation and observe emits one cancelled event', async () => {
  const state = { sessionId: 'db-c', title: '豆包', busy: true, messages: [] }
  let stopped = 0
  const adapter = new DoubaoWorkerAdapter({
    confirmTimeoutMs: 80, pollIntervalMs: 1,
    startConversation: async () => {}, openConversation: async () => {}, waitForReady: async () => {}, ensureLocalMode: async () => ({ ok: true }),
    stopGeneration: async () => { stopped += 1; state.busy = false; return { ok: true } },
    readConversation: async () => ({ ...state, messages: state.messages.map(item => ({ ...item })) }),
    submitMessage: async (_port, text) => { state.messages.push({ role: 'user', text }, { role: 'assistant', text: '部分输出', status: '' }); return { ok: true } },
  })
  const sent = await adapter.send({ dispatchId: 'dsp-c', conversationId: 'c', projectRoot: 'p', workerSessionId: 'db-c', text: '读取交接包' })
  assert.equal(sent.accepted, true)
  const cancelled = await adapter.cancel({ dispatchId: 'dsp-c' })
  assert.equal(cancelled.ok, true)
  assert.equal(stopped, 1)
  const observed = await adapter.observe({ dispatchId: 'dsp-c' })
  assert.equal(observed.state, 'cancelled')
  assert.ok(observed.events.some(event => event.type === 'cancelled'))
  const again = await adapter.observe({ dispatchId: 'dsp-c' })
  assert.equal(again.events.filter(event => event.type === 'cancelled').length, 0)
})

// --- HOST-PATH-ROUND88: host-path binding, failure classification and receipt semantics ---

test('WorkBuddy failure/stopped native status is a failed/cancelled event, never final', async () => {
  let state = { sessionId: 'wb-f', title: 'WB', busy: false, messages: [] }
  const adapter = new WorkBuddyWorkerAdapter({
    confirmTimeoutMs: 80, pollIntervalMs: 1, startConversation: async () => {}, openConversation: async () => {},
    readConversation: async () => ({ ...state, messages: state.messages.map(item => ({ ...item })) }),
    submitMessage: async (_port, text) => { state.messages.push({ role: 'user', text }, { role: 'assistant', text: '请求失败：配额不足', status: '失败' }); return { ok: true } },
  })
  const sent = await adapter.send({ dispatchId: 'dsp-f', conversationId: 'c', projectRoot: 'p', workerSessionId: 'wb-f', text: '任务' })
  assert.equal(sent.accepted, true)
  const observed = await adapter.observe({ dispatchId: 'dsp-f' })
  assert.equal(observed.state, 'failed')
  assert.ok(observed.events.some(event => event.type === 'failed' && /请求失败/.test(event.payload.error)))
  assert.equal(observed.events.some(event => event.type === 'final'), false, 'a failed bubble must never become a final/completed event')
  state = { ...state, messages: [], busy: false }
  const adapter2 = new WorkBuddyWorkerAdapter({
    confirmTimeoutMs: 80, pollIntervalMs: 1, startConversation: async () => {}, openConversation: async () => {},
    readConversation: async () => ({ ...state, messages: state.messages.map(item => ({ ...item })) }),
    submitMessage: async (_port, text) => { state.messages.push({ role: 'user', text }, { role: 'assistant', text: '已停止生成', status: '已停止' }); return { ok: true } },
  })
  await adapter2.send({ dispatchId: 'dsp-s', conversationId: 'c', projectRoot: 'p', workerSessionId: 'wb-f', text: '任务' })
  const stopped = await adapter2.observe({ dispatchId: 'dsp-s' })
  assert.equal(stopped.state, 'cancelled')
  assert.ok(stopped.events.some(event => event.type === 'cancelled'))
  assert.equal(stopped.events.some(event => event.type === 'final'), false)
})

test('WorkBuddy first send does not bind a baseline session id until the new user message is verified', async () => {
  const state = { sessionId: 'wb-base', title: 'WB', busy: false, messages: [] }
  const bound = []
  const adapter = new WorkBuddyWorkerAdapter({
    confirmTimeoutMs: 5, pollIntervalMs: 1, startConversation: async () => {}, openConversation: async () => {},
    readConversation: async () => ({ ...state, messages: state.messages.slice() }),
    submitMessage: async () => ({ ok: true }), bindSession: (_root, binding) => bound.push(binding),
  })
  const sent = await adapter.send({ dispatchId: 'dsp-early', conversationId: 'c', projectRoot: 'p', text: '任务' })
  assert.equal(sent.accepted, false)
  assert.equal(bound.length, 0, 'a baseline session id must not be bound before the new user message is observed')
  state.messages.push({ role: 'user', text: '任务' }, { role: 'assistant', text: '正在执行', status: 'running' })
  state.busy = true
  const observed = await adapter.observe({ dispatchId: 'dsp-early' })
  assert.ok(observed.events.some(event => event.type === 'accepted'))
  assert.equal(bound.length, 1)
})

test('Doubao sidebar-discovered stable id is not bound before the user message is verified and the recovery branch does not hit a const error', async () => {
  let state = { title: '豆包工作', sessionId: null, routeSessionId: 'local_1', transientSessionId: 'local_1', conversations: [], messages: [] }
  const bound = []
  const adapter = new DoubaoWorkerAdapter({
    confirmTimeoutMs: 5, pollIntervalMs: 1, startConversation: async () => {}, waitForReady: async () => {}, ensureLocalMode: async () => ({ ok: true }),
    sessionFor: () => null, bindSession: (_root, binding) => bound.push(binding),
    openConversation: async (_port, id) => { state = { ...state, sessionId: id, routeSessionId: id, selectedConversationId: id } },
    readConversation: async () => ({ ...state, messages: state.messages.slice() }),
    submitMessage: async () => ({ ok: true }),
  })
  const sent = await adapter.send({ dispatchId: 'dsp-side', conversationId: 'c', projectRoot: 'p', text: '侧栏发现任务' })
  assert.equal(sent.nativeSessionId, null)
  assert.equal(bound.length, 0)
  state = { ...state, conversations: [{ id: '38460000000000001', title: '新会话' }] }
  const first = await adapter.observe({ dispatchId: 'dsp-side' })
  assert.equal(first.state, 'queued')
  assert.equal(bound.length, 0, 'sidebar discovery alone is not a verified receipt')
  assert.equal(state.sessionId, '38460000000000001', 'observe must reopen the sidebar-discovered session (no const reassignment error)')
  state = { ...state, messages: [{ role: 'user', text: '侧栏发现任务' }, { role: 'assistant', text: '完成', status: 'done' }] }
  const second = await adapter.observe({ dispatchId: 'dsp-side' })
  assert.equal(second.state, 'completed')
  assert.equal(bound.length, 1)
  assert.equal(bound[0].sessionId, '38460000000000001')
})

// --- CANCEL-TARGET-GUARD-1230: cancel verifies the native target before stopping ---

test('cancel refuses to stop generation when the foreground native session is not the dispatch target', async () => {
  let stopped = 0
  const state = { sessionId: 'wb-target', busy: true, messages: [] }
  const adapter = new WorkBuddyWorkerAdapter({
    confirmTimeoutMs: 80, pollIntervalMs: 1, startConversation: async () => {}, openConversation: async () => {},
    readConversation: async () => ({ ...state, messages: state.messages.slice() }),
    submitMessage: async (_port, text) => { state.messages.push({ role: 'user', text }); return { ok: true } },
    stopGeneration: async () => { stopped += 1; return { ok: true } },
  })
  await adapter.send({ dispatchId: 'dsp-cancel-guard', conversationId: 'c', projectRoot: 'p', workerSessionId: 'wb-target', text: '任务' })
  state.sessionId = 'wb-other'
  await assert.rejects(adapter.cancel({ dispatchId: 'dsp-cancel-guard' }), /不一致/)
  assert.equal(stopped, 0, 'a mismatched foreground session must never be stopped')
})

// --- WORKBUDDY-STOP-FAIL-1230: a failed native stop must not be reported as cancelled ---

test('WorkBuddy cancel reports a failed stop instead of claiming cancellation', async () => {
  let stopCalls = 0
  const state = { sessionId: 'wb-stop', busy: true, messages: [] }
  const adapter = new WorkBuddyWorkerAdapter({
    confirmTimeoutMs: 80, pollIntervalMs: 1, startConversation: async () => {}, openConversation: async () => {},
    readConversation: async () => ({ ...state, messages: state.messages.slice() }),
    submitMessage: async (_port, text) => { state.messages.push({ role: 'user', text }); return { ok: true } },
    stopGeneration: async () => { stopCalls += 1; return { ok: false, error: '停止按钮不可用' } },
  })
  await adapter.send({ dispatchId: 'dsp-stop-fail', conversationId: 'c', projectRoot: 'p', workerSessionId: 'wb-stop', text: '任务' })
  await assert.rejects(adapter.cancel({ dispatchId: 'dsp-stop-fail' }), /停止按钮不可用/)
  assert.equal(stopCalls, 1)
})

// --- CANCEL-IDLE-1230: a verified idle session can be cancelled without a stop button ---

test('cancel succeeds for a verified idle WorkBuddy session without calling stopGeneration', async () => {
  let stopCalls = 0
  const state = { sessionId: 'wb-idle', busy: true, messages: [] }
  const adapter = new WorkBuddyWorkerAdapter({
    confirmTimeoutMs: 80, pollIntervalMs: 1, startConversation: async () => {}, openConversation: async () => {},
    readConversation: async () => ({ ...state, messages: state.messages.slice() }),
    submitMessage: async (_port, text) => { state.messages.push({ role: 'user', text }); return { ok: true } },
    stopGeneration: async () => { stopCalls += 1; return { ok: false, error: '没有停止按钮' } },
  })
  await adapter.send({ dispatchId: 'dsp-idle', conversationId: 'c', projectRoot: 'p', workerSessionId: 'wb-idle', text: '任务' })
  state.busy = false
  const cancelled = await adapter.cancel({ dispatchId: 'dsp-idle' })
  assert.equal(cancelled.ok, true)
  assert.equal(stopCalls, 0, 'an idle verified session needs no stop button')
  const observed = await adapter.observe({ dispatchId: 'dsp-idle' })
  assert.equal(observed.state, 'cancelled')
  assert.ok(observed.events.some(event => event.type === 'cancelled'))
})

// --- CANCEL-UNMATCHED-1230: cancel works even when the submitted message can no longer be matched ---

test('cancel of an idle verified session that never matched its user message still emits cancelled on observe', async () => {
  const state = { sessionId: 'wb-nomatch', busy: true, messages: [] }
  let stops = 0
  const adapter = new WorkBuddyWorkerAdapter({
    confirmTimeoutMs: 5, pollIntervalMs: 1, startConversation: async () => {}, openConversation: async () => {},
    readConversation: async () => ({ ...state, messages: state.messages.slice() }),
    submitMessage: async () => ({ ok: true }),
    stopGeneration: async () => { stops += 1; return { ok: false, error: '没有停止按钮' } },
  })
  const sent = await adapter.send({ dispatchId: 'dsp-nomatch', conversationId: 'c', projectRoot: 'p', text: '无法匹配的任务' })
  assert.equal(sent.accepted, false)
  state.busy = false
  const cancelled = await adapter.cancel({ dispatchId: 'dsp-nomatch' })
  assert.equal(cancelled.ok, true)
  assert.equal(stops, 0)
  const observed = await adapter.observe({ dispatchId: 'dsp-nomatch' })
  assert.equal(observed.state, 'cancelled', 'a cancelRequested idle session must terminate even without a matched user message')
  assert.ok(observed.events.some(event => event.type === 'cancelled'))
})
