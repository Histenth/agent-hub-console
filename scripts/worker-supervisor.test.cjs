'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PlatformGoalStore, decideGoalLoop } = require('../src/electron/platform-goal.cjs')
const { WorkerSupervisor, validateWorkerAdapter } = require('../src/electron/worker-supervisor.cjs')
function decideGoalLoopForTest(store, goalId, context) { return decideGoalLoop(store.getGoal(goalId), context) }

function setup(adapterPatch = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-worker-'))
  const store = new PlatformGoalStore({ file: path.join(root, 'state.json') })
  const goal = store.createGoal({ objective: '统一 worker 合同', conversationId: 'conv-1', requiredTasks: ['T-1'] })
  const adapter = {
    id: 'fake-platform',
    sent: [], polled: [], replies: [], cancelled: [],
    async send(input) { this.sent.push(input); return { sessionId: input.sessionIdHint || ('native-' + this.sent.length), accepted: true, state: 'accepted' } },
    async observe(input) { this.polled.push(input); return { state: 'generating', events: [] } },
    async reply(input) { this.replies.push(input); return { ok: true } },
    async cancel(input) { this.cancelled.push(input); return { ok: true } },
    async openNative(input) { return { ok: true, ...input } },
    ...adapterPatch,
  }
  const supervisor = new WorkerSupervisor({ adapter, store })
  return { root, store, goal, adapter, supervisor, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('adapter contract requires id, send, and observe; platform timeout rules have no place in the contract', () => {
  assert.throws(() => validateWorkerAdapter(null), /必须/)
  assert.throws(() => validateWorkerAdapter({ id: 'x', send() {} }), /缺少 observe/)
  assert.throws(() => validateWorkerAdapter({ id: '', send() {}, observe() {} }), /稳定/)
  assert.equal(validateWorkerAdapter({ id: 'x', send() {}, observe() {} }).id, 'x')
})

test('send returns after native acceptance and does not wait for a final answer', async () => {
  const t = setup()
  try {
    const result = await t.supervisor.send({ dispatchId: 'dsp-1', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: '做一件事' })
    assert.equal(result.dispatchId, 'dsp-1')
    assert.equal(result.nativeSessionId, 'native-1')
    assert.equal(result.accepted, true)
    assert.equal(t.adapter.sent[0].text, '做一件事')
    assert.equal(t.store.listEvents({ conversationId: 'conv-1' }).length, 0, 'send alone must not create a final or completed event')
    assert.equal(t.supervisor.session('dsp-1').terminal, false)
  } finally { t.cleanup() }
})

test('send may return before the native thread exists; a later observe assigns the verified thread', async () => {
  const t = setup({
    async send() { return { accepted: true, state: 'accepted' } },
    async observe() { return { state: 'generating', nativeSessionId: 'thread-late', events: [{ nativeEventId: 'thread-late-start', type: 'accepted' }] } },
  })
  try {
    const sent = await t.supervisor.send({ dispatchId: 'dsp-1', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: '异步原生会话' })
    assert.equal(sent.dispatchId, 'dsp-1')
    assert.equal(sent.nativeSessionId, null)
    assert.equal(t.supervisor.session('dsp-1').nativeSessionId, null)
    const observed = await t.supervisor.poll('dsp-1')
    assert.equal(observed.nativeSessionId, 'thread-late')
    assert.equal(t.supervisor.session('dsp-1').nativeSessionId, 'thread-late')
    assert.equal(t.store.listEvents({ conversationId: 'conv-1' })[0].nativeSessionId, 'thread-late')
  } finally { t.cleanup() }
})

test('send cannot return a terminal state; a final answer must come from an observe event', async () => {
  const t = setup({ async send() { return { state: 'completed', nativeSessionId: 'native-terminal' } } })
  try {
    await assert.rejects(() => t.supervisor.send({ dispatchId: 'dsp-1', conversationId: 'conv-1', text: '错误终态' }), /不能返回终态/)
    assert.equal(t.supervisor.listSessions().length, 0)
  } finally { t.cleanup() }
})

test('poll records native events once, preserves progress, and completes only from a final event', async () => {
  let mode = 0
  const snapshots = [
    { state: 'generating', events: [
      { nativeEventId: 'accepted-1', type: 'accepted' },
      { nativeEventId: 'progress-1', type: 'progress', payload: { current: 'thinking' } },
    ] },
    { state: 'tool_running', events: [
      { nativeEventId: 'progress-1', type: 'progress', payload: { current: 'thinking' } },
      { nativeEventId: 'tool-1', type: 'tool_started', payload: { tool: 'shell' } },
    ] },
    { state: 'completed', events: [{ nativeEventId: 'final-1', type: 'final', payload: { text: '最终答复' } }] },
  ]
  const t = setup({ async observe() { return snapshots[Math.min(mode++, snapshots.length - 1)] } })
  try {
    await t.supervisor.send({ dispatchId: 'dsp-1', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: '长任务' })
    const first = await t.supervisor.poll('dsp-1')
    assert.equal(first.state, 'generating')
    assert.equal(first.eventsAdded, 2)
    const second = await t.supervisor.poll('dsp-1')
    assert.equal(second.state, 'tool_running')
    assert.equal(second.eventsAdded, 1, 'the repeated native event must be deduplicated')
    assert.equal(t.supervisor.session('dsp-1').terminal, false)
    const third = await t.supervisor.poll('dsp-1')
    assert.equal(third.state, 'completed')
    assert.equal(third.terminal, true)
    assert.equal(t.store.listEvents({ conversationId: 'conv-1', dispatchId: 'dsp-1' }).length, 4)
    assert.equal(t.store.listEvents({ conversationId: 'conv-1' }).at(-1).type, 'final')
    assert.ok(t.store.getGoal(t.goal.id).lastProgressAt)
  } finally { t.cleanup() }
})

test('reading errors and long generating polls never become failed tasks', async () => {
  let calls = 0
  const t = setup({
    async observe() {
      calls += 1
      if (calls === 1) throw new Error('native reader temporarily unavailable')
      return { state: 'generating', events: [{ nativeEventId: 'progress-' + calls, type: 'progress', payload: { tick: calls } }] }
    },
  })
  try {
    await t.supervisor.send({ dispatchId: 'dsp-1', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: '长任务' })
    const unavailable = await t.supervisor.poll('dsp-1')
    assert.equal(unavailable.state, 'unavailable')
    assert.equal(unavailable.terminal, false)
    for (let index = 0; index < 5; index += 1) {
      const result = await t.supervisor.poll('dsp-1')
      assert.equal(result.terminal, false)
      assert.equal(result.state, 'generating')
    }
    assert.equal(t.store.listEvents({ conversationId: 'conv-1' }).some(event => event.type === 'failed'), false)
    assert.equal(t.store.listEvents({ conversationId: 'conv-1' }).some(event => event.type === 'final'), false)
  } finally { t.cleanup() }
})

test('a completion claim without a native final event is rejected and never persisted as completed', async () => {
  const t = setup({ async observe() { return { state: 'completed', events: [] } } })
  try {
    await t.supervisor.send({ dispatchId: 'dsp-1', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: '错误终态' })
    await assert.rejects(() => t.supervisor.poll('dsp-1'), /没有对应的最终\/失败\/取消事件/)
    assert.equal(t.supervisor.session('dsp-1').terminal, false)
    assert.equal(t.store.listEvents({ conversationId: 'conv-1' }).some(event => event.type === 'final'), false)
  } finally { t.cleanup() }
})

test('needs_input and reply stay on the same native session; no new dispatch is created', async () => {
  let mode = 0
  const t = setup({
    async observe() {
      if (mode++ === 0) return { state: 'needs_input', events: [{ nativeEventId: 'question-1', type: 'needs_input', payload: { question: '选择哪个方案？' } }] }
      return { state: 'generating', events: [{ nativeEventId: 'progress-after-answer', type: 'progress' }] }
    },
  })
  try {
    await t.supervisor.send({ dispatchId: 'dsp-1', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: '需要提问的任务' })
    const pending = await t.supervisor.poll('dsp-1')
    assert.equal(pending.state, 'needs_input')
    assert.equal(pending.terminal, false)
    await t.supervisor.reply('dsp-1', '选方案 A')
    assert.equal(t.adapter.replies[0].sessionId, 'native-1')
    assert.equal(t.adapter.replies[0].dispatchId, 'dsp-1')
    assert.equal(t.adapter.replies[0].text, '选方案 A')
    const resumed = await t.supervisor.poll('dsp-1')
    assert.equal(resumed.state, 'generating')
    assert.equal(t.adapter.sent.length, 1, 'reply must not create a new worker dispatch')
  } finally { t.cleanup() }
})

test('two worker sessions keep their events bound to their own dispatchId even when polled out of order', async () => {
  const scripts = {
    'native-A': [
      { state: 'generating', events: [{ nativeEventId: 'a-progress', type: 'progress', payload: { task: 'A' } }] },
      { state: 'completed', events: [{ nativeEventId: 'a-final', type: 'final', payload: { task: 'A' } }] },
    ],
    'native-B': [
      { state: 'completed', events: [{ nativeEventId: 'b-final', type: 'final', payload: { task: 'B' } }] },
    ],
  }
  const positions = { 'native-A': 0, 'native-B': 0 }
  const t = setup({
    async send(input) { return { sessionId: input.text === 'B' ? 'native-B' : 'native-A', accepted: true, state: 'accepted' } },
    async observe({ sessionId }) { const list = scripts[sessionId] || []; return list[Math.min(positions[sessionId]++, list.length - 1)] || { state: 'generating', events: [] } },
  })
  try {
    await t.supervisor.send({ dispatchId: 'dsp-A', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: 'A' })
    await t.supervisor.send({ dispatchId: 'dsp-B', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: 'B' })
    await t.supervisor.poll('dsp-B')
    await t.supervisor.poll('dsp-A')
    await t.supervisor.poll('dsp-A')
    const events = t.store.listEvents({ conversationId: 'conv-1' })
    const aFinal = events.find(event => event.type === 'final' && event.dispatchId === 'dsp-A')
    const bFinal = events.find(event => event.type === 'final' && event.dispatchId === 'dsp-B')
    assert.equal(aFinal.nativeSessionId, 'native-A')
    assert.equal(bFinal.nativeSessionId, 'native-B')
    assert.equal(aFinal.payload.task, 'A')
    assert.equal(bFinal.payload.task, 'B')
    assert.equal(t.supervisor.session('dsp-A').terminal, true)
    assert.equal(t.supervisor.session('dsp-B').terminal, true)
  } finally { t.cleanup() }
})

test('closed loop: progress does not trigger main-agent decisions, final alone is not completion, and task acceptance is required', async () => {
  let phase = 0
  const t = setup({
    async observe() {
      phase += 1
      if (phase === 1) return { state: 'generating', events: [{ nativeEventId: 'progress-1', type: 'progress', payload: { step: 1 } }] }
      return { state: 'completed', events: [{ nativeEventId: 'final-1', type: 'final', payload: { text: '完成' } }] }
    },
  })
  try {
    const goal = t.store.getGoal(t.goal.id)
    const decision = extra => ({
      taskStatuses: { 'T-1': extra.taskDone ? 'done' : 'doing' },
      activeDispatchCount: t.supervisor.activeSessions().length,
      pendingDecisionEventCount: t.store.listEvents({ conversationId: 'conv-1', decisionOnly: true, undeliveredOnly: true }).length,
      openUserGates: 0, readyWorkExists: true, mainAgentBusy: false, budgetAllowed: true,
    })
    await t.supervisor.send({ dispatchId: 'dsp-1', conversationId: 'conv-1', goalId: goal.id, taskId: 'T-1', text: '端到端测试' })
    const running = await decideGoalLoopForTest(t.store, goal.id, decision({ taskDone: false }))
    assert.equal(running.action, 'wait')
    await t.supervisor.poll('dsp-1') // progress only
    const progressOnly = await decideGoalLoopForTest(t.store, goal.id, decision({ taskDone: false }))
    assert.equal(progressOnly.action, 'wait', 'progress events are UI-only and must not wake the main agent')
    assert.equal(progressOnly.reason, 'workers-running')
    const finished = await t.supervisor.poll('dsp-1') // final
    assert.equal(finished.terminal, true)
    const finalPending = await decideGoalLoopForTest(t.store, goal.id, decision({ taskDone: false }))
    assert.equal(finalPending.action, 'wake_main_agent')
    assert.equal(finalPending.reason, 'unhandled-worker-events')
    // Delivering/acknowledging the final event and setting the task accepted still
    // requires the host to verify the goal; the model's own complete is never used.
    const finalEvent = t.store.listEvents({ conversationId: 'conv-1', decisionOnly: true })[0]
    t.store.markEventsDelivered([finalEvent.id])
    t.store.markEventsAcknowledged([finalEvent.id])
    const notAccepted = await decideGoalLoopForTest(t.store, goal.id, decision({ taskDone: false }))
    assert.notEqual(notAccepted.action, 'complete')
    const complete = await decideGoalLoopForTest(t.store, goal.id, decision({ taskDone: true }))
    assert.equal(complete.action, 'complete')
  } finally { t.cleanup() }
})

test('a native failed event becomes failed, never completed, and retains evidence', async () => {
  const t = setup({ async observe() { return { state: 'failed', events: [{ nativeEventId: 'failed-1', type: 'failed', payload: { code: 1 }, evidence: { stderr: 'boom' } }] } } })
  try {
    await t.supervisor.send({ dispatchId: 'dsp-1', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: '会失败的任务' })
    const failed = await t.supervisor.poll('dsp-1')
    assert.equal(failed.state, 'failed')
    assert.equal(failed.terminal, true)
    const final = t.store.listEvents({ conversationId: 'conv-1' }).find(event => event.type === 'failed')
    assert.equal(final.payload.code, 1)
    assert.equal(final.evidence.stderr, 'boom')
    assert.equal(t.store.listEvents({ conversationId: 'conv-1' }).some(event => event.type === 'final'), false)
  } finally { t.cleanup() }
})

test('a native thread cannot be occupied by two simultaneous dispatches; a terminal thread can be reused', async () => {
  let phase = 0
  const t = setup({
    async send(input) { return { nativeSessionId: 'shared-thread', accepted: true, state: 'accepted' } },
    async observe() {
      phase += 1
      if (phase < 2) return { state: 'generating', nativeSessionId: 'shared-thread', events: [{ nativeEventId: 'progress-' + phase, type: 'progress' }] }
      return { state: 'completed', nativeSessionId: 'shared-thread', events: [{ nativeEventId: 'final-shared', type: 'final', payload: { text: 'done' } }] }
    },
  })
  try {
    await t.supervisor.send({ dispatchId: 'dsp-1', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: 'first' })
    await assert.rejects(() => t.supervisor.send({ dispatchId: 'dsp-2', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: 'second' }), /在途派发占用/)
    await t.supervisor.poll('dsp-1')
    await t.supervisor.poll('dsp-1')
    assert.equal(t.supervisor.session('dsp-1').terminal, true)
    const reuse = await t.supervisor.send({ dispatchId: 'dsp-3', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: 'third' })
    assert.equal(reuse.nativeSessionId, 'shared-thread')
  } finally { t.cleanup() }
})

test('host cancel source is preserved on the native cancellation event; platform cancellation defaults to platform', async () => {
  let requested = false
  const t = setup({
    async cancel() { requested = true; return { ok: true } },
    async observe() { return requested ? { state: 'cancelled', events: [{ nativeEventId: 'cancel-1', type: 'cancelled', payload: { reason: 'native stopped' } }] } : { state: 'generating', events: [] } },
  })
  try {
    await t.supervisor.send({ dispatchId: 'dsp-1', conversationId: 'conv-1', goalId: t.goal.id, text: '取消任务' })
    await assert.rejects(() => t.supervisor.cancel('dsp-1', { cancelSource: 'forged' }), /无效的取消来源/)
    await t.supervisor.cancel('dsp-1', { cancelSource: 'user' })
    await t.supervisor.poll('dsp-1')
    const event = t.store.listEvents({ conversationId: 'conv-1', dispatchId: 'dsp-1' }).find(item => item.type === 'cancelled')
    assert.equal(event.payload.cancelSource, 'user')
    assert.equal(t.supervisor.session('dsp-1').cancelSource, 'user')
  } finally { t.cleanup() }
  const p = setup({ async observe() { return { state: 'cancelled', events: [{ nativeEventId: 'cancel-platform', type: 'cancelled', payload: {} }] } } })
  try {
    await p.supervisor.send({ dispatchId: 'dsp-2', conversationId: 'conv-1', goalId: p.goal.id, text: '平台取消' })
    await p.supervisor.poll('dsp-2')
    const event = p.store.listEvents({ conversationId: 'conv-1', dispatchId: 'dsp-2' }).find(item => item.type === 'cancelled')
    assert.equal(event.payload.cancelSource, 'platform')
  } finally { p.cleanup() }
})

// --- PRE-SEND-OWNER-1230: a named occupied session is refused before the native send ---

test('send refuses before adapter.send when the named session is already owned by another active dispatch', async () => {
  const t = setup()
  try {
    await t.supervisor.send({ dispatchId: 'dsp-owner', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: '先占会话' })
    const before = t.adapter.sent.length
    await assert.rejects(t.supervisor.send({ dispatchId: 'dsp-second', conversationId: 'conv-1', goalId: t.goal.id, taskId: 'T-1', text: '后发同会话', workerSessionId: 'native-1' }), /已被另一个在途派发占用/)
    assert.equal(t.adapter.sent.length, before, 'the rejected request must never reach adapter.send')
    assert.equal(t.supervisor.session('dsp-second'), null)
  } finally { t.cleanup() }
})
