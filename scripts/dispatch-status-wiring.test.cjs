'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

// Behavioural test for the conversation feed's dispatch status resolution.
// We load the real mvp-helpers module (the same source the Electron UI imports,
// via Node's native TypeScript type-stripping) and drive the pure functions
// through actual sent→running→delivered transitions, a failed terminal, and a
// stale activity event that must not be re-labelled by the ledger. No static
// regex — only real function calls.
const { dispatchStatusLabel, resolveEventDispatchStatus, CONVERSATION_DISPATCH_LABELS } = require(path.resolve(__dirname, '../src/desktop/src/mvp-helpers.ts'))

test('every dispatch state maps to a distinct lifecycle label, and sent is never done', () => {
  assert.equal(dispatchStatusLabel('pending'), '排队中')
  assert.equal(dispatchStatusLabel('sent'), '平台已接受，等待结果')
  assert.equal(dispatchStatusLabel('running'), '回复中')
  assert.equal(dispatchStatusLabel('delivered'), '已完成')
  assert.equal(dispatchStatusLabel('failed'), '失败')
  assert.equal(dispatchStatusLabel('uncertain'), '结果不确定')
  assert.equal(dispatchStatusLabel('timedOut'), '等待超时')
  assert.equal(dispatchStatusLabel('cancelled'), '已取消')
  assert.equal(dispatchStatusLabel(undefined), '已记录')
  // The bug this fixes: sent must NOT read as done.
  assert.notEqual(dispatchStatusLabel('sent'), dispatchStatusLabel('delivered'))
  // All eight known statuses are covered.
  assert.deepEqual(Object.keys(CONVERSATION_DISPATCH_LABELS).sort(), ['cancelled', 'delivered', 'failed', 'pending', 'running', 'sent', 'timedOut', 'uncertain'])
})

test('the ledger status wins over a send event and tracks sent→running→delivered', () => {
  const dispatchId = 'dsp-transition'
  // Write-time event snapshot says "sent" (platform accepted).
  assert.equal(resolveEventDispatchStatus('sent', dispatchId, {}), 'sent')
  assert.equal(dispatchStatusLabel(resolveEventDispatchStatus('sent', dispatchId, {})), '平台已接受，等待结果')
  // Ledger advances to running.
  let ledger = { [dispatchId]: 'running' }
  assert.equal(resolveEventDispatchStatus('sent', dispatchId, ledger), 'running')
  assert.equal(dispatchStatusLabel(resolveEventDispatchStatus('sent', dispatchId, ledger)), '回复中')
  // Ledger advances to delivered — the event still says sent, but the feed
  // must show the final reply.
  ledger = { [dispatchId]: 'delivered' }
  assert.equal(resolveEventDispatchStatus('sent', dispatchId, ledger), 'delivered')
  assert.equal(dispatchStatusLabel(resolveEventDispatchStatus('sent', dispatchId, ledger)), '已完成')
})

test('a failed terminal in the ledger overrides the event snapshot', () => {
  const dispatchId = 'dsp-failed'
  const ledger = { [dispatchId]: 'failed' }
  assert.equal(resolveEventDispatchStatus('sent', dispatchId, ledger), 'failed')
  assert.equal(dispatchStatusLabel(resolveEventDispatchStatus('sent', dispatchId, ledger)), '失败')
})

test('a stale activity event without a dispatchId is never re-labelled by the ledger', () => {
  // No dispatchId: even if the ledger has other dispatches, this event keeps
  // its own status and can never be matched to (or overwritten by) a ledger
  // record from another dispatch.
  const ledger = { 'dsp-other': 'delivered' }
  assert.equal(resolveEventDispatchStatus('sent', null, ledger), 'sent')
  assert.equal(resolveEventDispatchStatus('sent', undefined, ledger), 'sent')
  // A dispatchId the ledger does not know also falls back to the event status.
  assert.equal(resolveEventDispatchStatus('sent', 'dsp-unknown', ledger), 'sent')
})

test('an empty or missing status degrades to the recorded fallback without throwing', () => {
  assert.equal(resolveEventDispatchStatus(undefined, null, {}), 'recorded')
  assert.equal(resolveEventDispatchStatus('', 'dsp-x', {}), 'recorded')
  assert.equal(dispatchStatusLabel('recorded'), 'recorded')
})
