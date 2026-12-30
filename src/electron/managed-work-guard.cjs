'use strict'

// Observation-and-decision guard for managed work orders.
//
// This is the *observe + decide* half of the manager-guard concept, adapted to
// the AgentHub host. It reads only host-owned state (the dispatch ledger
// snapshot) and real ledger receipts; it never invents state from model
// arguments, never requests the model, and never auto-dispatches. It is a pure
// function over a snapshot so it can be unit-tested without any Electron
// runtime or file access.
//
// What it does NOT do (by design, this task):
//   - no `continue-once`: automatic continuation needs a real internal call
//     point plus re-check + atomic claim + budget re-validation, which is a
//     separate step. A missing user resume-grant must never be fabricated.
//   - no model invocation, no fabricated user message, no auto re-dispatch.

const ACTIVE_STATUSES = new Set(['pending', 'sent', 'running', 'uncertain', 'timedOut'])
// Only a trustworthy delivered reply counts as delivery evidence. A failed
// dispatch is NOT delivery — it produced no verifiable result and must not be
// treated as if it did.
const DELIVERED_STATUSES = new Set(['delivered'])

function parseTime(value) {
  if (!value) return 0
  const t = Date.parse(value)
  return Number.isFinite(t) ? t : 0
}

// A trustworthy terminal delivery receipt. `skills` is deliberately NOT part of
// the judgement — an empty skills list does not mean "no tool / plan-only", and
// a populated skills list does not mean the skill was executed. Reply content is
// never guessed. A failed dispatch is never delivery.
function isTrustedDelivery(dispatch) {
  return DELIVERED_STATUSES.has(dispatch.status) && (dispatch.responseExcerpt || dispatch.terminalSource === 'auto-readback')
}

// A dispatch can only serve as evidence for a current-version step when it
// carries an explicit version matching the order's current version AND an
// explicit step id matching that step. A record with no recorded version is
// NOT promoted to current-version success.
function boundToCurrentStep(dispatch, currentVersion, stepId) {
  if (dispatch.workOrderVersion === null || dispatch.workOrderVersion === undefined) return false
  if (Number(dispatch.workOrderVersion) !== Number(currentVersion)) return false
  return String(dispatch.stepId || '') === String(stepId)
}

// Decide what the host should do about a single managed work order, based on
// the dispatches bound to it and the current time. Returns a single decision
// object, or null when the order needs no attention.
//
//   order       — a ledger order (has id, status, currentVersion, versions[]...)
//   dispatches  — all dispatches (already filtered to this project)
//   now         — current epoch ms
//   idleLimitMs — how long an in-flight dispatch may run before it is "no progress"
//
// Delivery evidence is a trustworthy terminal receipt only, and for orders with
// steps it is judged per pending step: a current-version delivery bound to the
// right step clears that step's alert; anything else does not.
function assessOrder(order, dispatches, now, idleLimitMs) {
  if (!order || !order.id) return null
  // Already accepted (or otherwise terminal) orders need no reminder.
  if (order.status !== 'open') return null

  const own = dispatches.filter(dispatch => dispatch.workOrderId === order.id)
  const newest = own[0] // dispatches are sorted newest-first by snapshot()

  const version = (order.versions || []).find(item => Number(item.version) === Number(order.currentVersion)) || null
  const steps = version && Array.isArray(version.steps) ? version.steps : []

  if (steps.length > 0) return assessSteps(order, own, steps, newest, now, idleLimitMs)
  return assessLegacyOrder(order, own, newest, now, idleLimitMs)
}

// Orders that carry explicit steps: assess per pending step. A step is pending
// when its status is not 'done'. Only a current-version dispatch bound to that
// exact step and carrying a trustworthy delivery clears it; a step with no such
// receipt is missing evidence, and an in-flight dispatch bound to it only
// tracks progress.
function assessSteps(order, own, steps, newest, now, idleLimitMs) {
  const currentVersion = Number(order.currentVersion)
  const pendingSteps = steps.filter(step => step.status !== 'done')
  if (!pendingSteps.length) return null

  let missingStep = null
  let inFlightStep = null
  let inFlightDispatch = null

  for (const step of pendingSteps) {
    const bound = own.filter(dispatch => boundToCurrentStep(dispatch, currentVersion, step.id))
    if (bound.some(isTrustedDelivery)) continue // this step is delivered
    const inflight = bound.find(dispatch => ACTIVE_STATUSES.has(dispatch.status))
    if (inflight) {
      if (!inFlightDispatch) { inFlightDispatch = inflight; inFlightStep = step }
      continue
    }
    if (!missingStep) missingStep = step
  }

  // A pending step with neither delivery nor an in-flight dispatch is a
  // concrete gap — surface it first.
  if (missingStep) {
    return { orderId: order.id, dispatchId: newest ? newest.id : null, stepId: missingStep.id, action: 'alert', reason: 'missing-step-evidence', detail: '待处理步骤 ' + missingStep.id + '（' + (missingStep.title || missingStep.id) + '）缺交付证据' }
  }
  if (inFlightDispatch) {
    const base = parseTime(inFlightDispatch.sentAt) || parseTime(inFlightDispatch.runningAt) || parseTime(inFlightDispatch.createdAt)
    const sinceMs = base ? now - base : 0
    if (sinceMs > idleLimitMs) {
      return { orderId: order.id, dispatchId: inFlightDispatch.id, stepId: inFlightStep.id, action: 'alert', reason: 'worker-no-progress', detail: '步骤 ' + inFlightStep.id + ' 在途超时无进展' }
    }
    return { orderId: order.id, dispatchId: inFlightDispatch.id, stepId: inFlightStep.id, action: 'track-worker', reason: 'in-flight', detail: '步骤 ' + inFlightStep.id + ' 在途，仅追踪' }
  }
  return null
}

// Legacy orders with no steps (pre-step work orders): keep the older behaviour.
// Any trustworthy delivery on the current version (or with no recorded version)
// counts as delivered; a missing version is NOT upgraded to current-version
// success but here, with no steps to bind to, it still counts as "some delivery"
// for backward compatibility.
function assessLegacyOrder(order, own, newest, now, idleLimitMs) {
  const ownCurrent = own.filter(dispatch =>
    dispatch.workOrderVersion === null || dispatch.workOrderVersion === undefined || Number(dispatch.workOrderVersion) === Number(order.currentVersion))
  if (!ownCurrent.length) {
    return { orderId: order.id, action: 'alert', reason: 'missing-delivery-evidence', detail: '工作单无任何派发记录' }
  }
  const inFlight = ownCurrent.find(dispatch => ACTIVE_STATUSES.has(dispatch.status))
  if (inFlight) {
    const base = parseTime(inFlight.sentAt) || parseTime(inFlight.runningAt) || parseTime(inFlight.createdAt)
    const sinceMs = base ? now - base : 0
    if (sinceMs > idleLimitMs) {
      return { orderId: order.id, dispatchId: inFlight.id, action: 'alert', reason: 'worker-no-progress', detail: '在途派发超时无进展' }
    }
    return { orderId: order.id, dispatchId: inFlight.id, action: 'track-worker', reason: 'in-flight', detail: '在途，仅追踪' }
  }
  const delivered = ownCurrent.some(isTrustedDelivery)
  if (delivered) return null
  return { orderId: order.id, dispatchId: newest ? newest.id : null, action: 'alert', reason: 'missing-delivery-evidence', detail: '工作单已终结但无可信交付证据（失败不算交付）' }
}

// Observe every managed work order in the snapshot and return the decisions
// that need surfacing. Ordinary chat dispatches (no workOrderId) are ignored —
// only explicitly managed work orders are assessed, matching the requirement
// that normal conversation is never gated or alerted.
//
//   snapshot     — dispatchLedger.snapshot(projectRoot) result
//   options.now  — epoch ms (defaults to Date.now())
//   options.idleLimitMs — no-progress threshold (default 45 min)
function assessManagedWorkState(snapshot, options = {}) {
  const now = Number(options.now) || Date.now()
  const idleLimitMs = Number(options.idleLimitMs) || 45 * 60 * 1000
  const orders = Array.isArray(snapshot && snapshot.orders) ? snapshot.orders : []
  const dispatches = Array.isArray(snapshot && snapshot.dispatches) ? snapshot.dispatches : []
  const decisions = []
  for (const order of orders) {
    const decision = assessOrder(order, dispatches, now, idleLimitMs)
    if (decision) decisions.push(decision)
  }
  return decisions
}

// De-duplicate + throttle alerts so the UI is not spammed on every tick.
// Keeps a small in-memory map of "reason|orderId|dispatchId" -> last emitted
// epoch ms. Returns true when the alert should be emitted now.
function createAlertThrottle(intervalMs = 60000) {
  const last = new Map()
  return function shouldEmit(decision) {
    const key = [decision.reason, decision.orderId || '', decision.dispatchId || ''].join('|')
    const now = Date.now()
    const prev = last.get(key) || 0
    if (now - prev < intervalMs) return false
    last.set(key, now)
    return true
  }
}

module.exports = {
  ACTIVE_STATUSES,
  DELIVERED_STATUSES,
  assessOrder,
  assessManagedWorkState,
  createAlertThrottle,
}
