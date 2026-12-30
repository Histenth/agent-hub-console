'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { normalizePlan, validatePlan, planProgress, todoIsResolved } = require('../src/electron/platform-plan.cjs')
const { PlatformGoalStore, decideGoalLoop } = require('../src/electron/platform-goal.cjs')

function storeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-plan-'))
  const store = new PlatformGoalStore({ file: path.join(root, 'goals.json') })
  const goal = store.createGoal({ objective: '计划测试', conversationId: 'conv-1' })
  return { root, store, goal, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

function simplePlan() {
  return {
    nodes: [{ id: 'N1', title: '实现', acceptanceCriteria: ['代码可运行'] }],
    todos: [{ id: 'T1', nodeId: 'N1', title: '实现并验证', deliverables: ['outbox/code.cjs'], acceptanceCriteria: ['实际运行通过'] }],
  }
}

test('plan validation rejects missing nodes, cycles, and nodes without todos', () => {
  assert.equal(validatePlan(normalizePlan(simplePlan())).ok, true)
  assert.ok(validatePlan(normalizePlan({ nodes: [{ id: 'N1', title: '空节点' }], todos: [] })).errors.some(message => /至少需要一个待办/.test(message)))
  assert.ok(validatePlan(normalizePlan({ nodes: [{ id: 'N1', title: '实现' }], todos: [{ id: 'T1', nodeId: 'N404', title: '任务' }] })).errors.some(message => /不存在的节点/.test(message)))
  const nodeCycle = normalizePlan({ nodes: [{ id: 'N1', title: '一', dependsOn: ['N2'] }, { id: 'N2', title: '二', dependsOn: ['N1'] }], todos: [{ id: 'T1', nodeId: 'N1', title: '甲' }, { id: 'T2', nodeId: 'N2', title: '乙' }] })
  assert.ok(validatePlan(nodeCycle).errors.some(message => /节点依赖存在环/.test(message)))
  const continuationCycle = normalizePlan({ nodes: [{ id: 'N1', title: '实现' }], todos: [{ id: 'T1', nodeId: 'N1', title: '甲', continuedFromTodoId: 'T2' }, { id: 'T2', nodeId: 'N1', title: '乙', continuedFromTodoId: 'T1' }] })
  assert.ok(validatePlan(continuationCycle).errors.some(message => /续作来源链存在环/.test(message)))
})

test('a work-order step link requires a work-order id in plan validation', () => {
  const invalid = normalizePlan({ nodes: [{ id: 'N1', title: '实现' }], todos: [{ id: 'T1', nodeId: 'N1', title: '步骤', stepId: 'step-1' }] })
  assert.ok(validatePlan(invalid).errors.some(message => /workOrderId/.test(message)))
  const valid = normalizePlan({ nodes: [{ id: 'N1', title: '实现' }], todos: [{ id: 'T1', nodeId: 'N1', title: '步骤', workOrderId: 'wo-1', workOrderVersion: 2, stepId: 'step-1' }] })
  assert.equal(validatePlan(valid).ok, true)
  assert.equal(valid.todos[0].workOrderId, 'wo-1')
  assert.equal(valid.todos[0].workOrderVersion, 2)
  assert.equal(valid.todos[0].stepId, 'step-1')
})

test('plan progress derives node status from todos and real dependencies', () => {
  const plan = normalizePlan({
    nodes: [{ id: 'N1', title: '实现' }, { id: 'N2', title: '验证', dependsOn: ['N1'] }],
    todos: [
      { id: 'T1', nodeId: 'N1', title: '实现', owner: 'codex' },
      { id: 'T2', nodeId: 'N2', title: '验证', dependsOn: ['T1'] },
    ],
  })
  const initial = planProgress(plan)
  assert.equal(initial.complete, false)
  assert.equal(initial.nodes.find(node => node.id === 'N1').status, 'in_progress')
  assert.equal(initial.nodes.find(node => node.id === 'N2').status, 'not_started')
  assert.deepEqual(initial.readyTodoIds, ['T1'])
  plan.todos[0].status = 'done'
  const afterFirst = planProgress(plan)
  assert.equal(afterFirst.nodes.find(node => node.id === 'N1').status, 'done')
  assert.deepEqual(afterFirst.readyTodoIds, ['T2'])
})

test('store accepts a todo only after delivery and keeps rejection/retry history', () => {
  const t = storeFixture()
  try {
    t.store.setGoalPlan(t.goal.id, simplePlan())
    const initial = t.store.getGoalPlan(t.goal.id)
    assert.equal(initial.complete, false)
    assert.equal(initial.nodes[0].status, 'not_started')
    t.store.assignGoalTodo(t.goal.id, 'T1', { owner: 'codex' })
    assert.throws(() => t.store.setGoalPlan(t.goal.id, simplePlan()), /不能整体覆盖/)
    assert.throws(() => t.store.acceptGoalTodo(t.goal.id, 'T1', { actor: 'main-agent' }), /待验收/)
    t.store.beginGoalTodoDispatch(t.goal.id, 'T1', { dispatchId: 'dsp-1', platformId: 'codex' })
    assert.throws(() => t.store.beginGoalTodoDispatch(t.goal.id, 'T1', { dispatchId: 'dsp-2', platformId: 'codex' }), /已有在途派发/)
    t.store.updateGoalTodoProgress(t.goal.id, 'T1', { dispatchId: 'dsp-1' })
    assert.equal(t.store.getGoalPlan(t.goal.id).todos[0].status, 'in_progress')
    t.store.recordGoalTodoDelivery(t.goal.id, 'T1', { dispatchId: 'dsp-1', summary: '待验收' })
    assert.equal(t.store.getGoalPlan(t.goal.id).todos[0].status, 'pending_acceptance')
    t.store.rejectGoalTodo(t.goal.id, 'T1', { actor: 'main-agent', reason: '证据不足' })
    const rejected = t.store.getGoalPlan(t.goal.id).todos[0]
    assert.equal(rejected.status, 'assigned')
    assert.equal(rejected.acceptance.decision, 'rejected')
    t.store.beginGoalTodoDispatch(t.goal.id, 'T1', { dispatchId: 'dsp-2', platformId: 'codex' })
    t.store.recordGoalTodoDelivery(t.goal.id, 'T1', { dispatchId: 'dsp-2', summary: '已补充证据' })
    const accepted = t.store.acceptGoalTodo(t.goal.id, 'T1', { actor: 'main-agent', reason: '已复核' })
    assert.equal(accepted.todos[0].status, 'done')
    assert.equal(accepted.complete, true)
    assert.equal(accepted.nodes[0].status, 'done')
    assert.equal(accepted.todos[0].acceptance.decision, 'accepted')
  } finally { t.cleanup() }
})

test('failed parent closes only by a confirmed accepted continuation and remains failed', () => {
  const t = storeFixture()
  try {
    t.store.setGoalPlan(t.goal.id, {
      nodes: [{ id: 'N1', title: '实现' }, { id: 'N2', title: '续作', dependsOn: ['N1'] }],
      todos: [
        { id: 'P', nodeId: 'N1', title: '原任务' },
        { id: 'C', nodeId: 'N2', title: '续作任务', continuedFromTodoId: 'P' },
      ],
    })
    t.store.assignGoalTodo(t.goal.id, 'P', { owner: 'workbuddy' })
    t.store.beginGoalTodoDispatch(t.goal.id, 'P', { dispatchId: 'dsp-p', platformId: 'workbuddy' })
    t.store.recordGoalTodoFailure(t.goal.id, 'P', { dispatchId: 'dsp-p', reason: '部分报告后失败' })
    t.store.assignGoalTodo(t.goal.id, 'C', { owner: 'codex' })
    t.store.beginGoalTodoDispatch(t.goal.id, 'C', { dispatchId: 'dsp-c', platformId: 'codex' })
    t.store.recordGoalTodoDelivery(t.goal.id, 'C', { dispatchId: 'dsp-c', summary: '续作完成' })
    t.store.acceptGoalTodo(t.goal.id, 'C', { actor: 'main-agent' })
    const before = t.store.getGoalPlan(t.goal.id)
    const parent = before.todos.find(todo => todo.id === 'P')
    assert.equal(parent.status, 'failed')
    assert.equal(parent.resolution, null)
    assert.equal(todoIsResolved(before, parent), false)
    assert.equal(before.complete, false)
    assert.throws(() => t.store.closeGoalTodoByContinuation(t.goal.id, 'P', { continuationTodoId: 'C', confirmed: false, confirmedBy: 'main-agent' }), /明确确认/)
    assert.throws(() => t.store.closeGoalTodoByContinuation(t.goal.id, 'P', { continuationTodoId: 'C', confirmed: true }), /确认来源/)
    const closed = t.store.closeGoalTodoByContinuation(t.goal.id, 'P', { continuationTodoId: 'C', confirmed: true, confirmedBy: 'main-agent', reason: 'C 覆盖了 P 的全部剩余验收范围' })
    const afterParent = closed.todos.find(todo => todo.id === 'P')
    assert.equal(afterParent.status, 'failed')
    assert.equal(afterParent.resolution, 'superseded_by_continuation')
    assert.equal(afterParent.supersededBy, 'C')
    assert.equal(closed.complete, true)
    assert.equal(closed.nodes.find(node => node.id === 'N1').status, 'done')
    assert.throws(() => t.store.closeGoalTodoByContinuation(t.goal.id, 'P', { continuationTodoId: 'C', confirmed: true, confirmedBy: 'main-agent' }), /不能重复关闭/)
  } finally { t.cleanup() }
})

test('goal loop waits on plan todos and completes only when the derived plan is complete', () => {
  const t = storeFixture()
  try {
    t.store.setGoalPlan(t.goal.id, simplePlan())
    t.store.assignGoalTodo(t.goal.id, 'T1', { owner: 'codex' })
    const context = { taskStatuses: {}, activeDispatchCount: 0, pendingDecisionEventCount: 0, openUserGates: 0, readyWorkExists: true, mainAgentBusy: false, budgetAllowed: true, autoContinueCooldownMs: 0, maxAutoContinueWithoutProgress: 3, now: Date.now() }
    const pending = decideGoalLoop(t.store.getGoal(t.goal.id), context)
    assert.notEqual(pending.action, 'complete')
    assert.notEqual(pending.reason, 'no-required-tasks')
    assert.equal(pending.pendingPlanTodoCount, 1)
    assert.equal(pending.planComplete, false)
    const goal = t.store.getGoal(t.goal.id)
    goal.plan.todos[0].status = 'done'
    const completed = decideGoalLoop(goal, context)
    assert.equal(completed.action, 'complete')
    assert.equal(completed.planComplete, true)
  } finally { t.cleanup() }
})

test('a continuation todo can be appended to a live plan with source-chain validation', () => {
  const t = storeFixture()
  try {
    t.store.setGoalPlan(t.goal.id, simplePlan())
    t.store.assignGoalTodo(t.goal.id, 'T1', { owner: 'workbuddy' })
    const plan = t.store.addGoalTodo(t.goal.id, { id: 'C1', nodeId: 'N1', title: '续作任务', owner: 'codex', continuedFromTodoId: 'T1' })
    const child = plan.todos.find(todo => todo.id === 'C1')
    assert.equal(child.continuedFromTodoId, 'T1')
    assert.equal(child.status, 'assigned')
    assert.throws(() => t.store.addGoalTodo(t.goal.id, { id: 'C1', nodeId: 'N1', title: '重复', continuedFromTodoId: 'T1' }), /已存在/)
    assert.throws(() => t.store.addGoalTodo(t.goal.id, { id: 'C2', nodeId: 'N404', title: '错误节点' }), /不存在的节点/)
    assert.throws(() => t.store.addGoalTodo(t.goal.id, { id: 'C3', nodeId: 'N1', title: '错误来源', continuedFromTodoId: 'T404' }), /不存在的来源待办/)
  } finally { t.cleanup() }
})
