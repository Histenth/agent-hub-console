'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PlatformGoalStore } = require('../src/electron/platform-goal.cjs')
const { WorkerSupervisor } = require('../src/electron/worker-supervisor.cjs')
const { PlatformLoopRuntime } = require('../src/electron/platform-loop-runtime.cjs')

function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-loop-runtime-'))
  const store = new PlatformGoalStore({ file: path.join(root, 'state.json') })
  const goal = store.createGoal({ objective: '平台闭环目标', conversationId: 'conv-1', requiredTasks: ['T-1'], ...overrides.goal })
  let phase = 0
  let context = { taskStatuses: { 'T-1': 'doing' }, openUserGates: [], readyWorkExists: true, budgetAllowed: true, ...overrides.context }
  const prompts = []
  let alerts = []
  let verifierCalls = 0
  let verifier = overrides.verifyGoalCompletion || (async () => ({ ok: true, evidence: { verified: true } }))
  const adapter = {
    id: 'fake-platform',
    async send() { return { accepted: true, nativeSessionId: 'thread-1', state: 'accepted' } },
    async observe() {
      phase += 1
      if (phase === 1) return { state: 'generating', events: [{ nativeEventId: 'progress-1', type: 'progress' }] }
      return { state: 'completed', events: [{ nativeEventId: 'final-1', type: 'final', payload: { text: '已完成' } }] }
    },
  }
  const supervisor = new WorkerSupervisor({ adapter, store })
  let busy = false
  const runtime = new PlatformLoopRuntime({
    store, supervisors: [supervisor],
    mainAgent: { async isBusy() { return busy }, async send(prompt, meta) { prompts.push({ prompt, meta }); return true } },
    getGoalContext: async () => context,
    verifyGoalCompletion: async (goalArg, contextArg) => { verifierCalls += 1; return await verifier(goalArg, contextArg) },
    onAlert: (goalArg, decision) => { alerts.push({ goalId: goalArg.id, decision }) },
    autoContinueCooldownMs: 0, maxAutoContinueWithoutProgress: 2,
  })
  return {
    root, store, goal, supervisor, runtime, prompts, alerts,
    setContext(patch) { Object.assign(context, patch) },
    setBusy(value) { busy = value }, getBusy() { return busy },
    setVerifier(fn) { verifier = fn }, getVerifierCalls() { return verifierCalls },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

test('progress is observed but UI-only; final is delivered once; host verifier alone can complete the goal', async () => {
  const t = setup()
  try {
    await t.runtime.sendWorker('fake-platform', { dispatchId: 'dsp-1', goalId: t.goal.id, conversationId: 'conv-1', taskId: 'T-1', text: '任务' })
    await t.runtime.tick() // progress only
    assert.equal(t.prompts.length, 0, 'progress must not wake the main agent')
    assert.equal(t.goal.status, 'active')
    await t.runtime.tick() // final event -> deliver to main agent
    assert.equal(t.prompts.length, 1)
    assert.equal(t.prompts[0].meta.kind, 'events')
    assert.match(t.prompts[0].prompt, /type=final/)
    assert.match(t.prompts[0].prompt, /dispatch=dsp-1/)
    const final = t.store.listEvents({ goalId: t.goal.id, decisionOnly: true })[0]
    assert.ok(final.deliveredAt && final.acknowledgedAt)
    assert.equal(t.store.getGoal(t.goal.id).status, 'active', 'final event alone is not completion')
    t.setContext({ taskStatuses: { 'T-1': 'done' } })
    const report = await t.runtime.tick()
    assert.deepEqual(report.completedGoals, [t.goal.id])
    assert.equal(t.store.getGoal(t.goal.id).status, 'completed')
    assert.equal(t.prompts.length, 1, 'completion must not wake the main agent again')
    assert.equal(t.getVerifierCalls(), 1)
  } finally { t.cleanup() }
})

test('the host auto-continues an incomplete idle goal, records attempts, and alerts after the no-progress cap', async () => {
  const t = setup()
  try {
    const first = await t.runtime.tick()
    assert.deepEqual(first.sentAutoContinue, [t.goal.id])
    assert.equal(t.prompts.length, 1)
    assert.equal(t.prompts[0].meta.kind, 'auto-continue')
    assert.match(t.prompts[0].prompt, /宿主自动继续/)
    assert.equal(t.store.getGoal(t.goal.id).autoContinueCount, 1)
    assert.equal(t.store.getGoal(t.goal.id).autoContinueWithoutProgress, 1)
    await t.runtime.tick()
    assert.equal(t.prompts.length, 2)
    assert.equal(t.store.getGoal(t.goal.id).autoContinueWithoutProgress, 2)
    const capped = await t.runtime.tick()
    assert.equal(t.prompts.length, 2, 'must not keep auto-continuing after the no-progress cap')
    assert.equal(capped.alerts.length, 1)
    assert.equal(capped.alerts[0].reason, 'no-progress')
  } finally { t.cleanup() }
})

test('a main-agent busy state queues work; no event or auto-continue is sent until it is idle', async () => {
  const t = setup()
  try {
    t.setBusy(true)
    await t.runtime.sendWorker('fake-platform', { dispatchId: 'dsp-1', goalId: t.goal.id, conversationId: 'conv-1', taskId: 'T-1', text: '任务' })
    await t.runtime.tick()
    await t.runtime.tick()
    assert.equal(t.prompts.length, 0)
    t.setBusy(false)
    await t.runtime.tick()
    assert.equal(t.prompts.length, 1)
    assert.equal(t.prompts[0].meta.kind, 'events')
  } finally { t.cleanup() }
})

test('a real user gate pauses the platform goal as waiting_user; no main-agent prompt until the host resumes it', async () => {
  const t = setup()
  try {
    t.setContext({ openUserGates: [{ id: 'gate-1', question: '需要真实用户现场确认' }], readyWorkExists: false })
    const report = await t.runtime.tick()
    assert.deepEqual(report.waitingGoals, [t.goal.id])
    assert.equal(t.prompts.length, 0)
    assert.equal(t.store.getGoal(t.goal.id).status, 'waiting_user')
    await t.runtime.tick()
    assert.equal(t.prompts.length, 0)
    t.setContext({ openUserGates: [], readyWorkExists: true })
    await t.runtime.resumeGoal(t.goal.id)
    assert.equal(t.store.getGoal(t.goal.id).status, 'active')
    await t.runtime.tick()
    assert.equal(t.prompts.length, 1)
    assert.equal(t.prompts[0].meta.kind, 'auto-continue')
  } finally { t.cleanup() }
})

test('a failed host completion check leaves the goal active and alerts instead of completing', async () => {
  const t = setup({ context: { taskStatuses: { 'T-1': 'done' } } })
  try {
    t.setVerifier(async () => ({ ok: false, reason: 'artifact missing' }))
    const report = await t.runtime.tick()
    assert.equal(t.store.getGoal(t.goal.id).status, 'active')
    assert.equal(report.completedGoals.length, 0)
    assert.equal(report.alerts.length, 1)
    assert.equal(report.alerts[0].reason, 'artifact missing')
    assert.equal(t.prompts.length, 0)
  } finally { t.cleanup() }
})

test('worker polling continues while a main-agent send is blocked, so finals are not held up by the main turn', async () => {
  const t = setup()
  let release = null
  let startedResolve = null
  const sendStarted = new Promise(resolve => { startedResolve = resolve })
  const local = new PlatformLoopRuntime({
    store: t.store, supervisors: [t.supervisor],
    mainAgent: { async isBusy() { return false }, async send() { startedResolve(); return await new Promise(resolve => { release = resolve }) } },
    getGoalContext: async () => ({ taskStatuses: { 'T-1': 'doing' }, openUserGates: [], readyWorkExists: true, budgetAllowed: true }),
    autoContinueCooldownMs: 0,
  })
  try {
    await local.sendWorker('fake-platform', { dispatchId: 'dsp-block', goalId: t.goal.id, conversationId: 'conv-1', taskId: 'T-1', text: '长回合' })
    await local.tick() // progress
    const blocked = local.tick() // final -> enters a main-agent turn that never ends yet
    await sendStarted
    const second = await local.sendWorker('fake-platform', { dispatchId: 'dsp-second', goalId: t.goal.id, conversationId: 'conv-1', taskId: 'T-1', text: '第二个任务' })
    local.start(1000)
    assert.ok(local.pollTimer, 'runtime must have an independent worker polling timer')
    await new Promise(resolve => setTimeout(resolve, 1150))
    const observed = t.store.listEvents({ goalId: t.goal.id, dispatchId: second.dispatchId })
    assert.ok(observed.some(event => event.type === 'final'), 'the second worker final must be persisted while the main turn is blocked')
    release(true)
    await blocked
  } finally { local.stop(); t.cleanup() }
})

test('a capped no-progress goal alerts once per condition and re-arms after real progress', async () => {
  const t = setup()
  try {
    await t.runtime.tick()
    await t.runtime.tick()
    const capped = await t.runtime.tick()
    assert.equal(capped.alerts.length, 1)
    assert.equal(capped.alerts[0].reason, 'no-progress')
    const repeated = await t.runtime.tick()
    assert.equal(repeated.alerts.length, 0, 'the same no-progress condition must not alert every poll tick')
    assert.equal(t.alerts.length, 1)
    const stored = t.store.getGoal(t.goal.id)
    assert.equal(stored.lastAlert.reason, 'no-progress')
    assert.ok(stored.lastAlert.at)
    // Real progress resets the budget and clears the stored alert.
    t.store.recordProgress(t.goal.id)
    assert.equal(t.store.getGoal(t.goal.id).lastAlert, null)
    await t.runtime.tick()
    await t.runtime.tick()
    const cappedAgain = await t.runtime.tick()
    assert.equal(cappedAgain.alerts.length, 1, 'a fresh no-progress epoch alerts again')
    assert.equal(t.alerts.length, 2)
    const repeatedAgain = await t.runtime.tick()
    assert.equal(repeatedAgain.alerts.length, 0)
  } finally { t.cleanup() }
})

test('a failed completion check alerts once per condition and re-alerts when the reason changes', async () => {
  const t = setup({ context: { taskStatuses: { 'T-1': 'done' } } })
  try {
    t.setVerifier(async () => ({ ok: false, reason: 'artifact missing' }))
    const first = await t.runtime.tick()
    assert.equal(first.alerts.length, 1)
    const again = await t.runtime.tick()
    assert.equal(again.alerts.length, 0, 'an unchanged failed completion check must not repeat every tick')
    assert.equal(t.alerts.length, 1)
    assert.equal(t.store.getGoal(t.goal.id).lastAlert.reason, 'artifact missing')
    t.setVerifier(async () => ({ ok: false, reason: 'evidence incomplete' }))
    const changed = await t.runtime.tick()
    assert.equal(changed.alerts.length, 1)
    assert.equal(changed.alerts[0].reason, 'evidence incomplete')
    assert.equal(t.alerts.length, 2)
    assert.equal(t.store.getGoal(t.goal.id).lastAlert.reason, 'evidence incomplete')
  } finally { t.cleanup() }
})

test('a waiting_user transition clears the visible goal alert', async () => {
  const t = setup()
  try {
    await t.runtime.tick()
    await t.runtime.tick()
    const capped = await t.runtime.tick()
    assert.equal(capped.alerts.length, 1)
    assert.equal(t.store.getGoal(t.goal.id).lastAlert.reason, 'no-progress')
    t.setContext({ openUserGates: [{ id: 'gate-1', question: '需要真实用户决定' }], readyWorkExists: false })
    const waiting = await t.runtime.tick()
    assert.deepEqual(waiting.waitingGoals, [t.goal.id])
    assert.equal(t.store.getGoal(t.goal.id).status, 'waiting_user')
    assert.equal(t.store.getGoal(t.goal.id).lastAlert, null, 'a waiting goal must not keep a stale alert banner')
  } finally { t.cleanup() }
})
