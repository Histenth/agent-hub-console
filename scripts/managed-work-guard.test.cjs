'use strict'

// Behavior tests for the observe-and-decide guard (managed-work-guard.cjs).
// These drive the real pure functions with real ledger-shaped snapshots — no
// static regex, no mocks of the decision logic itself.

const test = require('node:test')
const assert = require('node:assert')
const guard = require('../src/electron/managed-work-guard.cjs')

function order(id, status = 'open', extra = {}) {
  return { id, taskId: 'task-1', title: '工单 ' + id, status, currentVersion: 1, assignee: 'workbuddy', conversationId: 'conv-1', versions: [], ...extra }
}

// An order with explicit steps in the current version. `stepStatuses` maps
// stepId -> status ('done' | 'pending'); steps default to 'pending'.
function steppedOrder(id, steps, extra = {}) {
  const version = Number(extra.currentVersion) || 1
  const versions = [{
    version,
    steps: steps.map(s => ({ id: s.id, title: s.title || s.id, status: s.status || 'pending' })),
  }]
  return order(id, 'open', { currentVersion: version, versions, ...extra })
}
function dispatch(id, status, extra = {}) {
  const at = extra.at || new Date().toISOString()
  return { id, workOrderId: extra.workOrderId || null, workOrderVersion: extra.workOrderVersion === undefined ? null : extra.workOrderVersion, stepId: extra.stepId || null, status, createdAt: at, updatedAt: at, sentAt: extra.sentAt || null, runningAt: extra.runningAt || null, finishedAt: extra.finishedAt || null, responseExcerpt: extra.responseExcerpt || '', terminalSource: extra.terminalSource || null, sessionId: extra.sessionId || null, skills: extra.skills === undefined ? [] : extra.skills, ...extra }
}

const NOW = Date.parse('2026-12-29T10:00:00Z')

test('普通聊天（无 workOrderId）永不触发告警或追踪', () => {
  const snapshot = {
    orders: [order('wo-1', 'open')],
    dispatches: [dispatch('dsp-chat', 'delivered', { workOrderId: null, responseExcerpt: '闲聊' })],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  // The only order has no dispatches -> it is alerted as missing evidence, but
  // the chat dispatch itself is not assessed. Assert no decision references it.
  assert.ok(!decisions.some(d => d.dispatchId === 'dsp-chat'), 'chat dispatch must never be assessed')
})

test('只有输出计划没有任何可信结果 → 缺交付证据告警', () => {
  const snapshot = {
    orders: [order('wo-plan', 'open')],
    // A dispatch that reached a terminal "failed"/"cancelled" state with no reply,
    // and no delivered evidence at all.
    dispatches: [dispatch('dsp-plan', 'failed', { workOrderId: 'wo-plan', responseExcerpt: '' })],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].orderId, 'wo-plan')
  assert.equal(decisions[0].action, 'alert')
  assert.equal(decisions[0].reason, 'missing-delivery-evidence')
})

test('在途派发只追踪，不告警（未超时）', () => {
  const snapshot = {
    orders: [order('wo-inflight', 'open')],
    dispatches: [dispatch('dsp-run', 'running', { workOrderId: 'wo-inflight', sentAt: new Date(NOW - 1000).toISOString(), runningAt: new Date(NOW - 500).toISOString() })],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].action, 'track-worker')
  assert.equal(decisions[0].reason, 'in-flight')
})

test('在途派发超时无进展 → 无进展告警', () => {
  const snapshot = {
    orders: [order('wo-stuck', 'open')],
    dispatches: [dispatch('dsp-stuck', 'running', { workOrderId: 'wo-stuck', sentAt: new Date(NOW - 50 * 60 * 1000).toISOString() })],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].action, 'alert')
  assert.equal(decisions[0].reason, 'worker-no-progress')
})

test('冻结/暂停的工作单（非 open）不告警', () => {
  const snapshot = {
    orders: [order('wo-frozen', 'accepted'), order('wo-done', 'rejected')],
    dispatches: [
      dispatch('dsp-frozen', 'failed', { workOrderId: 'wo-frozen' }),
      dispatch('dsp-done', 'failed', { workOrderId: 'wo-done' }),
    ],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 0, 'non-open orders must not be alerted')
})

test('可信回执完成（delivered + 回复 + 已匹配技能）→ 不告警', () => {
  const snapshot = {
    orders: [order('wo-done', 'open'), order('wo-auto', 'open')],
    dispatches: [
      dispatch('dsp-sync', 'delivered', { workOrderId: 'wo-done', responseExcerpt: '同步完成的最终答复', skills: ['demo-skill'] }),
      dispatch('dsp-auto', 'delivered', { workOrderId: 'wo-auto', responseExcerpt: '自动读回的答复', terminalSource: 'auto-readback', skills: ['demo-skill'] }),
    ],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 0, 'delivered evidence with a matched skill must suppress alerts')
})

test('失败不算交付：failed 派发 → 缺交付证据告警', () => {
  const snapshot = {
    orders: [order('wo-failed', 'open')],
    dispatches: [
      dispatch('dsp-f', 'failed', { workOrderId: 'wo-failed', responseExcerpt: '', skills: ['demo-skill'] }),
    ],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].reason, 'missing-delivery-evidence')
})

test('当前版本过滤：旧版本 delivered 不算当前版本交付', () => {
  const snapshot = {
    orders: [order('wo-ver', 'open', { currentVersion: 2 })],
    dispatches: [
      // Old version (v1) delivered with skill — history, not evidence for v2.
      dispatch('dsp-v1', 'delivered', { workOrderId: 'wo-ver', workOrderVersion: 1, responseExcerpt: '旧版交付', skills: ['demo-skill'] }),
    ],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].reason, 'missing-delivery-evidence', 'stale-version delivery must not count')
})

test('无技能真实成功：delivered + 可信回执 + skills 为空 → 不误报', () => {
  const snapshot = {
    orders: [order('wo-noskill', 'open')],
    dispatches: [
      dispatch('dsp-ns', 'delivered', { workOrderId: 'wo-noskill', responseExcerpt: '已完成的最终答复', skills: [] }),
    ],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 0, 'empty skills must NOT be treated as plan-only / no-tool')
})

test('有技能但无可信终态（未真正执行）→ 缺交付证据告警', () => {
  const snapshot = {
    orders: [order('wo-skills-unexec', 'open')],
    // Skills were attached at dispatch, but no trustworthy terminal reply was
    // ever produced (only a failed dispatch). Populated skills must NOT count
    // as execution/delivery.
    dispatches: [
      dispatch('dsp-su', 'failed', { workOrderId: 'wo-skills-unexec', responseExcerpt: '', skills: ['demo-skill'] }),
    ],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].reason, 'missing-delivery-evidence', 'populated skills must not count as executed delivery')
})

test('旧版本/旧步骤：非当前版本或非当前步骤的 delivered 不算交付', () => {
  const snapshot = {
    orders: [order('wo-step', 'open', { currentVersion: 2 })],
    dispatches: [
      // Old version (v1) delivered — history, not evidence for v2.
      dispatch('dsp-oldver', 'delivered', { workOrderId: 'wo-step', workOrderVersion: 1, stepId: 'step-1', responseExcerpt: '旧版交付', skills: ['demo-skill'] }),
    ],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].reason, 'missing-delivery-evidence', 'stale-version delivery must not count')
})

test('只计划无派发：open 工作单无任何派发记录 → 缺交付证据告警', () => {
  const snapshot = {
    orders: [order('wo-nodispatch', 'open')],
    dispatches: [],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].reason, 'missing-delivery-evidence')
  assert.equal(decisions[0].detail, '工作单无任何派发记录')
})

test('重复 tick：告警去重限频，同一决策在窗口内只发一次', () => {
  const snapshot = {
    orders: [order('wo-stuck', 'open')],
    dispatches: [dispatch('dsp-stuck', 'running', { workOrderId: 'wo-stuck', sentAt: new Date(NOW - 50 * 60 * 1000).toISOString() })],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  const shouldEmit = guard.createAlertThrottle(60000)
  assert.equal(shouldEmit(decisions[0]), true, 'first emission allowed')
  assert.equal(shouldEmit(decisions[0]), false, 'repeat within window throttled')
  // A different dispatch still gets its own emission slot.
  const other = { orderId: 'wo-stuck', dispatchId: 'dsp-stuck-2', reason: 'worker-no-progress' }
  assert.equal(shouldEmit(other), true, 'different key is not throttled by the first')
})

test('uncertain 属在途状态 → 只追踪，不误判为缺证据', () => {
  const snapshot = {
    orders: [order('wo-uncertain', 'open')],
    dispatches: [
      dispatch('dsp-u1', 'uncertain', { workOrderId: 'wo-uncertain', responseExcerpt: '结果未确认' }),
    ],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  // uncertain is an active status, so the guard only tracks it (never fabricates
  // a missing-evidence alert while a result is still outstanding).
  assert.equal(decisions[0].action, 'track-worker')
  assert.equal(decisions[0].reason, 'in-flight')
})

// --- v2 step-level assessment ---

test('v2 步骤：s1 done 且有 delivered，s2 pending 无派发 → 提示 s2 缺证据', () => {
  const snapshot = {
    orders: [steppedOrder('wo-steps', [
      { id: 's1', status: 'done' },
      { id: 's2', status: 'pending' },
    ], { currentVersion: 2 })],
    dispatches: [
      dispatch('dsp-s1', 'delivered', { workOrderId: 'wo-steps', workOrderVersion: 2, stepId: 's1', responseExcerpt: 's1 交付', skills: ['demo-skill'] }),
    ],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].reason, 'missing-step-evidence')
  assert.equal(decisions[0].stepId, 's2', 'the undelivered pending step s2 must be surfaced')
})

test('v2 步骤：缺版本（workOrderVersion 未标）的 delivered 不算 v2 证据 → 仍提示缺证据', () => {
  const snapshot = {
    orders: [steppedOrder('wo-nover', [
      { id: 's1', status: 'done' },
      { id: 's2', status: 'pending' },
    ], { currentVersion: 2 })],
    dispatches: [
      // delivered for s2 but with NO workOrderVersion recorded — must not count
      // as current-version (v2) evidence.
      dispatch('dsp-s2-nover', 'delivered', { workOrderId: 'wo-nover', workOrderVersion: null, stepId: 's2', responseExcerpt: 's2 交付（无版本）' }),
    ],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].reason, 'missing-step-evidence')
  assert.equal(decisions[0].stepId, 's2', 'a version-less record must not clear the pending step')
})

test('v2 步骤：带正确版本+步骤的 delivered 解除待验步骤告警', () => {
  const snapshot = {
    orders: [steppedOrder('wo-clear', [
      { id: 's1', status: 'pending' },
      { id: 's2', status: 'pending' },
    ], { currentVersion: 2 })],
    dispatches: [
      dispatch('dsp-s1', 'delivered', { workOrderId: 'wo-clear', workOrderVersion: 2, stepId: 's1', responseExcerpt: 's1 交付' }),
      dispatch('dsp-s2', 'delivered', { workOrderId: 'wo-clear', workOrderVersion: 2, stepId: 's2', responseExcerpt: 's2 交付', terminalSource: 'auto-readback' }),
    ],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 0, 'both pending steps have trustworthy current-version delivery -> no alert')
})

test('v2 步骤：旧版本 step delivered 不算当前版本证据', () => {
  const snapshot = {
    orders: [steppedOrder('wo-oldstep', [
      { id: 's1', status: 'pending' },
    ], { currentVersion: 2 })],
    dispatches: [
      dispatch('dsp-s1-v1', 'delivered', { workOrderId: 'wo-oldstep', workOrderVersion: 1, stepId: 's1', responseExcerpt: 'v1 交付' }),
    ],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].reason, 'missing-step-evidence', 'stale-version step delivery must not count')
})

test('已验收订单（非 open）带步骤也不告警', () => {
  const snapshot = {
    orders: [steppedOrder('wo-accepted', [
      { id: 's1', status: 'pending' },
    ], { currentVersion: 2, status: 'accepted' })],
    dispatches: [],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now: NOW })
  assert.equal(decisions.length, 0, 'an accepted order never alerts')
})
