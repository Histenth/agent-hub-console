'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PlatformGoalStore, decideGoalLoop } = require('../src/electron/platform-goal.cjs')

function tempStore(prefix = 'agenthub-goal-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  return { root, file: path.join(root, 'platform-goals.json'), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}
function newGoal(store, extra = {}) {
  return store.createGoal({ objective: '完成平台闭环', conversationId: 'conv-1', requiredTasks: ['T-1'], ...extra })
}
function context(extra = {}) {
  return { taskStatuses: { 'T-1': 'doing' }, activeDispatchCount: 0, pendingDecisionEventCount: 0, openUserGates: 0, readyWorkExists: true, mainAgentBusy: false, budgetAllowed: true, maxAutoContinueWithoutProgress: 3, autoContinueCooldownMs: 0, now: Date.now(), ...extra }
}

test('goal state persists, allows waiting but refuses model-declared completion', () => {
  const t = tempStore()
  try {
    const store = new PlatformGoalStore({ file: t.file })
    const goal = newGoal(store)
    assert.equal(goal.status, 'active')
    store.updateGoal(goal.id, { status: 'waiting_user', waitingFor: { gateId: 'g1' } })
    assert.equal(store.getGoal(goal.id).status, 'waiting_user')
    assert.throws(() => store.updateGoal(goal.id, { status: 'completed' }), /不能通过 updateGoal 自报/)
    assert.throws(() => store.completeGoal(goal.id, { verifiedBy: '', evidence: 'x' }), /verifiedBy/)
    assert.throws(() => store.completeGoal(goal.id, { verifiedBy: 'host', evidence: '' }), /evidence/)
    const reopened = new PlatformGoalStore({ file: t.file })
    assert.equal(reopened.getGoal(goal.id).status, 'waiting_user')
    reopened.completeGoal(goal.id, { verifiedBy: 'host', evidence: { tasks: ['T-1'] } })
    assert.equal(reopened.getGoal(goal.id).status, 'completed')
    assert.equal(new PlatformGoalStore({ file: t.file }).getGoal(goal.id).status, 'completed')
  } finally { t.cleanup() }
})

test('worker events keep order, deduplicate, and require delivery before acknowledgement', () => {
  const t = tempStore()
  try {
    const store = new PlatformGoalStore({ file: t.file })
    const goal = newGoal(store)
    const a = store.appendEvent({ goalId: goal.id, conversationId: 'conv-1', dispatchId: 'd1', platformId: 'workbuddy', type: 'accepted', dedupeKey: 'd1-accepted' })
    const duplicate = store.appendEvent({ goalId: goal.id, conversationId: 'conv-1', dispatchId: 'd1', platformId: 'workbuddy', type: 'accepted', dedupeKey: 'd1-accepted' })
    assert.equal(a.id, duplicate.id)
    const b = store.appendEvent({ goalId: goal.id, conversationId: 'conv-1', dispatchId: 'd1', platformId: 'workbuddy', nativeSessionId: 'thread-1', type: 'progress', payload: { step: 'reasoning' } })
    const c = store.appendEvent({ goalId: goal.id, conversationId: 'conv-1', dispatchId: 'd1', platformId: 'workbuddy', type: 'final', payload: { text: 'ok' } })
    assert.ok(a.seq < b.seq && b.seq < c.seq)
    assert.equal(store.listEvents({ conversationId: 'conv-1' }).length, 3)
    assert.equal(store.markEventsDelivered([a.id, b.id]), 2)
    assert.equal(store.listEvents({ undeliveredOnly: true }).length, 1)
    assert.equal(store.markEventsAcknowledged([a.id, b.id]), 2)
    assert.equal(store.listEvents({ unacknowledgedOnly: true }).length, 1)
    assert.equal(store.listEvents({ conversationId: 'conv-1' }).find(e => e.id === a.id).acknowledgedAt !== null, true)
    assert.throws(() => store.markEventsAcknowledged([c.id]), /尚未投递/)
    assert.equal(store.listEvents({ conversationId: 'conv-1' }).find(e => e.id === c.id).acknowledgedAt, null)
  } finally { t.cleanup() }
})

test('late events are retained for audit after a goal completes; they do not reopen the goal', () => {
  const t = tempStore()
  try {
    const store = new PlatformGoalStore({ file: t.file })
    const goal = newGoal(store)
    store.completeGoal(goal.id, { verifiedBy: 'host', evidence: { gate: 'closed' } })
    const late = store.appendEvent({ goalId: goal.id, conversationId: 'conv-1', dispatchId: 'old', platformId: 'doubao', type: 'final', payload: { text: 'late' } })
    assert.equal(late.type, 'final')
    assert.equal(store.getGoal(goal.id).status, 'completed')
    assert.equal(store.listEvents({ goalId: goal.id }).length, 1)
  } finally { t.cleanup() }
})

test('goal loop decisions never complete while work or real user gates are open', () => {
  const goal = { status: 'active', planReady: true, requiredTasks: ['T-1', 'T-2'], autoContinueWithoutProgress: 0, lastAutoContinueAt: null }
  const pending = context({ taskStatuses: { 'T-1': 'done', 'T-2': 'doing' } })
  assert.equal(decideGoalLoop(goal, pending).action, 'wake_main_agent')
  assert.equal(decideGoalLoop(goal, context({ taskStatuses: { 'T-1': 'done', 'T-2': 'doing' }, activeDispatchCount: 1 })).action, 'wait')
  assert.equal(decideGoalLoop(goal, context({ taskStatuses: { 'T-1': 'done', 'T-2': 'doing' }, pendingDecisionEventCount: 1 })).reason, 'unhandled-worker-events')
  assert.equal(decideGoalLoop(goal, context({ taskStatuses: { 'T-1': 'done', 'T-2': 'doing' }, mainAgentBusy: true })).action, 'wait')
  assert.equal(decideGoalLoop(goal, context({ taskStatuses: { 'T-1': 'done', 'T-2': 'done' }, activeDispatchCount: 1 })).action, 'wait')
  assert.equal(decideGoalLoop(goal, context({ taskStatuses: { 'T-1': 'done', 'T-2': 'done' }, pendingDecisionEventCount: 1 })).action, 'wake_main_agent')
  assert.equal(decideGoalLoop(goal, context({ taskStatuses: { 'T-1': 'done', 'T-2': 'done' } })).action, 'complete')
  assert.equal(decideGoalLoop(goal, context({ taskStatuses: { 'T-1': 'done', 'T-2': 'done' }, openUserGates: 1, readyWorkExists: false })).action, 'wait_user')
  assert.equal(decideGoalLoop(goal, context({ taskStatuses: { 'T-1': 'done', 'T-2': 'doing' }, openUserGates: 1, readyWorkExists: true })).reason, 'ready-work-while-user-gate-open')
  assert.equal(decideGoalLoop(goal, context({ taskStatuses: { 'T-1': 'done', 'T-2': 'doing' }, budgetAllowed: false })).action, 'wait')
  assert.equal(decideGoalLoop(goal, context({ taskStatuses: { 'T-1': 'done', 'T-2': 'doing' }, readyWorkExists: false })).action, 'wake_main_agent')
  assert.equal(decideGoalLoop({ ...goal, autoContinueWithoutProgress: 3 }, pending).action, 'alert')
  assert.equal(decideGoalLoop({ ...goal, planReady: false, requiredTasks: [] }, context({ taskStatuses: {} })).reason, 'planning-needed')
})

test('auto-continue increments no-progress and a trusted progress event resets it', () => {
  const t = tempStore()
  try {
    const store = new PlatformGoalStore({ file: t.file })
    const goal = newGoal(store)
    store.recordAutoContinue(goal.id, '2026-12-29T15:00:00.000Z')
    assert.equal(store.getGoal(goal.id).autoContinueWithoutProgress, 1)
    store.recordAutoContinue(goal.id, '2026-12-29T15:01:00.000Z')
    assert.equal(store.getGoal(goal.id).autoContinueWithoutProgress, 2)
    store.appendEvent({ goalId: goal.id, conversationId: 'conv-1', platformId: 'codex', type: 'progress', payload: { nativeEvent: 'turn.started' }, createdAt: '2026-12-29T15:02:00.000Z' })
    assert.equal(store.getGoal(goal.id).autoContinueWithoutProgress, 0)
    assert.equal(store.getGoal(goal.id).lastProgressAt, '2026-12-29T15:02:00.000Z')
  } finally { t.cleanup() }
})

test('corrupt or invalid goal stores fail closed instead of silently resetting', () => {
  const t = tempStore()
  try {
    fs.writeFileSync(t.file, '{not json', 'utf8')
    assert.throws(() => new PlatformGoalStore({ file: t.file }), /损坏/)
    fs.writeFileSync(t.file, JSON.stringify({ version: 99, goals: [], events: [] }), 'utf8')
    assert.throws(() => new PlatformGoalStore({ file: t.file }), /格式无效/)
  } finally { t.cleanup() }
})

test('decision events exclude progress and tool noise so only real decisions wake the main agent', () => {
  const t = tempStore()
  try {
    const store = new PlatformGoalStore({ file: t.file })
    const goal = newGoal(store)
    store.appendEvent({ goalId: goal.id, conversationId: 'conv-1', dispatchId: 'd1', platformId: 'codex', type: 'progress' })
    store.appendEvent({ goalId: goal.id, conversationId: 'conv-1', dispatchId: 'd1', platformId: 'codex', type: 'tool_started' })
    store.appendEvent({ goalId: goal.id, conversationId: 'conv-1', dispatchId: 'd1', platformId: 'codex', type: 'final', payload: { text: 'final' } })
    const events = store.listEvents({ conversationId: 'conv-1', decisionOnly: true })
    assert.equal(events.length, 1)
    assert.equal(events[0].type, 'final')
  } finally { t.cleanup() }
})

test('host goal alerts persist lastAlert and trusted progress or recordProgress clears it', () => {
  const t = tempStore()
  try {
    const store = new PlatformGoalStore({ file: t.file })
    const goal = newGoal(store)
    assert.equal(store.getGoal(goal.id).lastAlert, null)
    store.recordAutoContinue(goal.id, '2026-12-29T15:00:00.000Z')
    store.recordAutoContinue(goal.id, '2026-12-29T15:01:00.000Z')
    store.recordGoalAlert(goal.id, { reason: 'no-progress', decision: { action: 'alert', reason: 'no-progress', pendingTasks: ['T-1'] } }, '2026-12-29T15:01:30.000Z')
    const stored = store.getGoal(goal.id)
    assert.equal(stored.lastAlert.reason, 'no-progress')
    assert.equal(stored.lastAlert.at, '2026-12-29T15:01:30.000Z')
    assert.equal(stored.lastAlert.decision.action, 'alert')
    // Persisted across a fresh store instance (restart).
    const reloaded = new PlatformGoalStore({ file: t.file })
    assert.equal(reloaded.getGoal(goal.id).lastAlert.reason, 'no-progress')
    assert.equal(reloaded.getGoal(goal.id).autoContinueWithoutProgress, 2)
    // A trusted progress event resets the budget and removes the visible alert.
    reloaded.appendEvent({ goalId: goal.id, conversationId: 'conv-1', platformId: 'codex', type: 'progress', payload: { nativeEvent: 'turn.started' }, createdAt: '2026-12-29T15:02:00.000Z' })
    assert.equal(reloaded.getGoal(goal.id).autoContinueWithoutProgress, 0)
    assert.equal(reloaded.getGoal(goal.id).lastAlert, null)
    // recordProgress (host-recorded verified progress) also clears a fresh alert.
    reloaded.recordGoalAlert(goal.id, { reason: 'no-progress' }, '2026-12-29T15:03:00.000Z')
    assert.equal(reloaded.getGoal(goal.id).lastAlert.reason, 'no-progress')
    reloaded.recordProgress(goal.id, '2026-12-29T15:04:00.000Z')
    assert.equal(reloaded.getGoal(goal.id).lastAlert, null)
    assert.equal(reloaded.getGoal(goal.id).lastProgressAt, '2026-12-29T15:04:00.000Z')
  } finally { t.cleanup() }
})

test('goal completion and clearGoalAlert remove a stale host alert', () => {
  const t = tempStore()
  try {
    const store = new PlatformGoalStore({ file: t.file })
    const goal = newGoal(store)
    store.recordGoalAlert(goal.id, { reason: 'no-progress' }, '2026-12-29T15:10:00.000Z')
    assert.equal(store.getGoal(goal.id).lastAlert.reason, 'no-progress')
    store.clearGoalAlert(goal.id)
    assert.equal(store.getGoal(goal.id).lastAlert, null)
    store.recordGoalAlert(goal.id, { reason: 'no-progress' }, '2026-12-29T15:11:00.000Z')
    const completed = store.completeGoal(goal.id, { verifiedBy: 'host:platform-loop', evidence: { ok: true } })
    assert.equal(completed.status, 'completed')
    assert.equal(completed.lastAlert, null)
    assert.equal(new PlatformGoalStore({ file: t.file }).getGoal(goal.id).lastAlert, null)
  } finally { t.cleanup() }
})
