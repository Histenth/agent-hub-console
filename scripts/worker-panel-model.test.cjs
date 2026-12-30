'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

// Offline behaviour tests for the unified worker panel's pure data mapping.
// Loaded via Node's native TS type-stripping; real function calls, no React.
const {
  workerStateLabel, workerStateTone, isTerminalEvent, eventTitle, eventText,
  eventTool, eventUsage, terminalEventFor, latestEventText, currentToolFor,
  elapsedBetween, durationMsLabel, goalLabel, workerPanelEmptyState,
} = require(path.resolve(__dirname, '../src/desktop/src/worker-panel-model.ts'))

function event(type, payload = null, extra = {}) {
  return {
    id: extra.id || 'e-' + Math.random().toString(36).slice(2),
    seq: extra.seq || 0,
    conversationId: 'conv-1',
    goalId: 'goal-1',
    dispatchId: extra.dispatchId || 'dsp-1',
    platformId: extra.platformId || 'codex',
    nativeSessionId: extra.nativeSessionId || null,
    taskId: null, workOrderId: null, workOrderVersion: null, stepId: null,
    type, payload, evidence: null, dedupeKey: null,
    createdAt: extra.createdAt || '2026-12-29T10:00:00.000Z',
    deliveredAt: null, acknowledgedAt: null,
  }
}

test('worker state labels cover the full unified contract and never map silence to failure', () => {
  assert.equal(workerStateLabel('queued'), '排队中')
  assert.equal(workerStateLabel('accepted'), '已接受')
  assert.equal(workerStateLabel('generating'), '生成中')
  assert.equal(workerStateLabel('tool_running'), '调用工具')
  assert.equal(workerStateLabel('needs_input'), '等待输入')
  assert.equal(workerStateLabel('stalled'), '暂无新内容')
  assert.equal(workerStateLabel('completed'), '已完成')
  assert.equal(workerStateLabel('failed'), '失败')
  assert.equal(workerStateLabel('cancelled'), '已取消')
  assert.equal(workerStateLabel('unavailable'), '暂不可用')
  assert.equal(workerStateLabel(undefined), '未知')
  assert.equal(workerStateLabel('some-new-state'), 'some-new-state')
})

test('tone never marks stalled/unavailable as failure', () => {
  assert.equal(workerStateTone('completed'), 'ok')
  assert.equal(workerStateTone('failed'), 'danger')
  assert.equal(workerStateTone('stalled'), 'warn')
  assert.equal(workerStateTone('unavailable'), 'warn')
  assert.equal(workerStateTone('cancelled'), 'warn')
  assert.equal(workerStateTone('generating'), 'neutral')
})

test('only final/failed/cancelled are terminal events', () => {
  assert.equal(isTerminalEvent(event('final')), true)
  assert.equal(isTerminalEvent(event('failed')), true)
  assert.equal(isTerminalEvent(event('cancelled')), true)
  assert.equal(isTerminalEvent(event('progress')), false)
  assert.equal(isTerminalEvent(event('tool_started')), false)
  assert.equal(isTerminalEvent(event('tool_completed')), false)
  assert.equal(isTerminalEvent(event('stalled')), false)
  assert.equal(isTerminalEvent(event('needs_input')), false)
  assert.equal(isTerminalEvent(event('accepted')), false)
})

test('event text extracts text then message then tool then kind', () => {
  assert.equal(eventText(event('final', { text: '  结果  ' })), '结果')
  assert.equal(eventText(event('failed', { message: 'boom' })), 'boom')
  assert.equal(eventText(event('tool_started', { tool: 'bash' })), 'bash')
  assert.equal(eventText(event('progress', { kind: 'turn.started' })), 'turn.started')
  assert.equal(eventText(event('progress', { kind: 'x', text: '' })), 'x')
})

test('event tool and usage are extracted from payload', () => {
  assert.equal(eventTool(event('tool_started', { tool: 'read_file' })), 'read_file')
  assert.equal(eventTool(event('progress', { itemType: 'agent_message' })), 'agent_message')
  assert.deepEqual(eventUsage(event('progress', { usage: { input_tokens: 12, output_tokens: 34 } })), { input: 12, output: 34 })
  assert.deepEqual(eventUsage(event('progress', { usage: { input_tokens: 5 } })), { input: 5 })
  assert.equal(eventUsage(event('progress', {})), null)
})

test('terminalEventFor returns the latest trusted terminal event only', () => {
  const events = [
    event('accepted', null, { seq: 1 }),
    event('progress', { kind: 'x' }, { seq: 2 }),
    event('final', { text: 'done' }, { seq: 3 }),
  ]
  const terminal = terminalEventFor(events)
  assert.equal(terminal.type, 'final')
  assert.equal(terminalEventFor([event('progress', null, { seq: 1 })]), null)
})

test('latestEventText and currentToolFor scan backward over a dispatch', () => {
  const events = [
    event('accepted', null, { seq: 1 }),
    event('tool_started', { tool: 'bash' }, { seq: 2 }),
    event('progress', { text: 'partial' }, { seq: 3 }),
  ]
  assert.equal(latestEventText(events), 'partial')
  assert.equal(currentToolFor(events), 'bash')
})

test('elapsedBetween and durationMsLabel are safe and non-negative', () => {
  assert.equal(elapsedBetween(null, 'x'), null)
  assert.equal(elapsedBetween('2026-12-29T10:00:00.000Z', '2026-12-29T10:00:00.500Z'), 500)
  assert.equal(elapsedBetween('2026-12-29T10:00:01.000Z', '2026-12-29T10:00:00.000Z'), null)
  assert.equal(durationMsLabel(500), '500ms')
  assert.equal(durationMsLabel(1500), '1.5s')
  assert.equal(durationMsLabel(65000), '1m 5s')
  assert.equal(durationMsLabel(null), '')
})

test('goal label maps host goal statuses', () => {
  assert.equal(goalLabel(null), '')
  assert.equal(goalLabel({ id: 'g', status: 'active' }), '目标进行中')
  assert.equal(goalLabel({ id: 'g', status: 'completed' }), '目标已完成')
  assert.equal(goalLabel({ id: 'g', status: 'waiting_user' }), '等待用户确认')
  assert.equal(goalLabel({ id: 'g', status: 'blocked' }), '目标受阻')
  assert.equal(goalLabel({ id: 'g', status: 'cancelled' }), '目标已取消')
})

test('empty state only when there is neither a goal nor any worker', () => {
  assert.deepEqual(workerPanelEmptyState(null, []), { empty: true, reason: 'no-goal-no-worker' })
  assert.deepEqual(workerPanelEmptyState({ id: 'g', status: 'active' }, []), { empty: false, reason: 'none' })
  assert.deepEqual(workerPanelEmptyState(null, [{ dispatchId: 'd', state: 'accepted' }]), { empty: false, reason: 'none' })
})

test('needs_attention is a visible, non-terminal host attention event', () => {
  assert.equal(eventTitle(event('needs_attention', { reason: 'receipt-unconfirmed', message: '宿主观察窗口已超过，请查证' })), '需要关注')
  assert.equal(isTerminalEvent(event('needs_attention', null)), false)
  assert.equal(eventText(event('needs_attention', { message: '查询原生状态，不要重发' })), '查询原生状态，不要重发')
})
