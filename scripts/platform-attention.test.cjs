'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PlatformGoalStore } = require('../src/electron/platform-goal.cjs')
const { WorkerSupervisor } = require('../src/electron/worker-supervisor.cjs')
const { PlatformLoopRuntime } = require('../src/electron/platform-loop-runtime.cjs')

function setup(runtimeOverrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-attention-'))
  const store = new PlatformGoalStore({ file: path.join(root, 'state.json') })
  const goal = store.createGoal({ objective: '需要关注测试', conversationId: 'conv-1', requiredTasks: ['T-1'] })
  let busy = false
  const prompts = []
  const supervisor = new WorkerSupervisor({ adapter: runtimeOverrides.adapter, store })
  const runtime = new PlatformLoopRuntime({
    store, supervisors: [supervisor],
    mainAgent: {
      async isBusy() { return busy },
      async send(prompt, meta) { prompts.push({ prompt, meta }); return true },
    },
    getGoalContext: async () => ({ taskStatuses: { 'T-1': 'doing' }, openUserGates: [], readyWorkExists: true, budgetAllowed: true }),
    verifyGoalCompletion: async () => ({ ok: false }),
    autoContinueCooldownMs: 60 * 60 * 1000, maxAutoContinueWithoutProgress: 5,
    attentionReceiptMs: 0, attentionNoProgressMs: 0, attentionUnavailableMs: 0,
    ...runtimeOverrides.runtime,
  })
  return {
    root, store, goal, supervisor, runtime, prompts,
    setBusy(value) { busy = value },
    cleanup() { fs.rmSync(root, { recursive: true, force: true }) },
  }
}

const attentionEvents = (store, dispatchId) => store.listEvents({ dispatchId }).filter(event => event.type === 'needs_attention')
const sendInput = (goalId, dispatchId) => ({ dispatchId, goalId, conversationId: 'conv-1', text: '任务' })

test('unconfirmed receipt becomes one queued needs_attention event, not a failure', async () => {
  const t = setup({
    adapter: {
      id: 'fake-platform',
      async send() { return { accepted: false, state: 'queued' } },
      async observe() { return { state: 'queued', events: [] } },
    },
  })
  try {
    t.setBusy(true)
    await t.runtime.sendWorker('fake-platform', sendInput(t.goal.id, 'dsp-queued'))
    await t.runtime.tick()
    let events = t.store.listEvents({ dispatchId: 'dsp-queued' })
    assert.equal(events.filter(event => event.type === 'needs_attention').length, 1)
    assert.equal(events.filter(event => event.type === 'failed').length, 0)
    assert.equal(t.store.getGoal(t.goal.id).status, 'active')
    assert.equal(t.prompts.length, 0, 'busy main Agent must leave the attention event queued')
    assert.equal(t.store.getGoal(t.goal.id).lastProgressAt, null, 'attention itself is not real progress')
    t.setBusy(false)
    await t.runtime.tick()
    assert.equal(t.prompts.length, 1)
    assert.equal(t.prompts[0].meta.kind, 'events')
    assert.match(t.prompts[0].prompt, /type=needs_attention/)
    assert.match(t.prompts[0].prompt, /不是失败或终态/)
    assert.match(t.prompts[0].prompt, /receipt-unconfirmed/)
    await t.runtime.tick()
    events = t.store.listEvents({ dispatchId: 'dsp-queued' })
    assert.equal(events.filter(event => event.type === 'needs_attention').length, 1)
    assert.equal(t.prompts.length, 1)
  } finally { t.cleanup() }
})

test('no-progress attention is deduplicated until real progress re-arms it', async () => {
  let observeCall = 0
  const t = setup({
    adapter: {
      id: 'fake-platform',
      async send() { return { accepted: true, state: 'accepted', nativeSessionId: 'native-1' } },
      async observe() {
        observeCall += 1
        if (observeCall === 1) return { state: 'generating', events: [{ nativeEventId: 'progress-1', type: 'progress' }] }
        if (observeCall === 4) return { state: 'generating', events: [{ nativeEventId: 'progress-2', type: 'progress' }] }
        return { state: 'generating', events: [] }
      },
    },
    runtime: { attentionReceiptMs: 60 * 60 * 1000, attentionNoProgressMs: 0, attentionUnavailableMs: 60 * 60 * 1000 },
  })
  try {
    await t.runtime.sendWorker('fake-platform', sendInput(t.goal.id, 'dsp-progress'))
    await t.runtime.tick()
    assert.equal(attentionEvents(t.store, 'dsp-progress').length, 1)
    await t.runtime.tick()
    await t.runtime.tick()
    assert.equal(attentionEvents(t.store, 'dsp-progress').length, 1, 'same state and same last real event must not repeat')
    assert.equal(t.prompts.length, 1)
    await t.runtime.tick()
    assert.equal(attentionEvents(t.store, 'dsp-progress').length, 2, 'new real progress must permit a new attention after the window')
    assert.equal(t.prompts.length, 2)
    assert.equal(t.store.getGoal(t.goal.id).status, 'active')
  } finally { t.cleanup() }
})

test('an in-window session creates no needs_attention event', async () => {
  const t = setup({
    adapter: {
      id: 'fake-platform',
      async send() { return { accepted: false, state: 'queued' } },
      async observe() { return { state: 'queued', events: [] } },
    },
    runtime: { attentionReceiptMs: 60 * 60 * 1000, attentionNoProgressMs: 60 * 60 * 1000, attentionUnavailableMs: 60 * 60 * 1000 },
  })
  try {
    t.setBusy(true)
    await t.runtime.sendWorker('fake-platform', sendInput(t.goal.id, 'dsp-window'))
    await t.runtime.tick()
    assert.equal(attentionEvents(t.store, 'dsp-window').length, 0)
  } finally { t.cleanup() }
})

test('unreadable native state becomes attention, never failed', async () => {
  const t = setup({
    adapter: {
      id: 'fake-platform',
      async send() { return { accepted: true, state: 'accepted', nativeSessionId: 'native-2' } },
      async observe() { throw new Error('native session unreadable') },
    },
    runtime: { attentionReceiptMs: 60 * 60 * 1000, attentionNoProgressMs: 60 * 60 * 1000, attentionUnavailableMs: 0 },
  })
  try {
    await t.runtime.sendWorker('fake-platform', sendInput(t.goal.id, 'dsp-unavailable'))
    await t.runtime.tick()
    const events = t.store.listEvents({ dispatchId: 'dsp-unavailable' })
    assert.equal(events.filter(event => event.type === 'needs_attention').length, 1)
    assert.equal(events.filter(event => event.type === 'failed').length, 0)
    assert.equal(t.supervisor.session('dsp-unavailable').state, 'unavailable')
    assert.match(t.prompts[0].prompt, /native session unreadable|unavailable/)
    await t.runtime.tick()
    assert.equal(attentionEvents(t.store, 'dsp-unavailable').length, 1)
  } finally { t.cleanup() }
})

test('terminal native completion does not create attention even when the window is zero', async () => {
  const t = setup({
    adapter: {
      id: 'fake-platform',
      async send() { return { accepted: true, state: 'accepted', nativeSessionId: 'native-3' } },
      async observe() { return { state: 'completed', events: [{ nativeEventId: 'final-1', type: 'final', payload: { text: '完成' } }] } },
    },
  })
  try {
    await t.runtime.sendWorker('fake-platform', sendInput(t.goal.id, 'dsp-terminal'))
    await t.runtime.tick()
    assert.equal(attentionEvents(t.store, 'dsp-terminal').length, 0)
    assert.equal(t.store.listEvents({ dispatchId: 'dsp-terminal' }).filter(event => event.type === 'final').length, 1)
    assert.equal(t.supervisor.session('dsp-terminal').state, 'completed')
  } finally { t.cleanup() }
})

test('adapter cannot forge a host-level needs_attention event', async () => {
  const t = setup({
    adapter: {
      id: 'fake-platform',
      async send() { return { accepted: true, state: 'accepted', nativeSessionId: 'native-4' } },
      async observe() { return { state: 'generating', events: [{ nativeEventId: 'fake-attention', type: 'needs_attention' }] } },
    },
  })
  try {
    await t.runtime.sendWorker('fake-platform', sendInput(t.goal.id, 'dsp-forged'))
    await assert.rejects(() => t.supervisor.poll('dsp-forged'), /不能生成宿主级 needs_attention/)
    assert.equal(attentionEvents(t.store, 'dsp-forged').length, 0)
  } finally { t.cleanup() }
})
