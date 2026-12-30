'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
// Fixtures explicitly opt into a temporary protected root. Never inherit the
// desktop host's orchestration directory in this isolated test process.
delete process.env.AGENTHUB_ORCHESTRATION_DIR
const ledger = require('../src/electron/dispatch-ledger.cjs')
const { createWorkBuddyMcpServer } = require('../src/electron/mcp-workbuddy-server.cjs')

const okQuota = async () => ({ status: 'ok', statusLabel: '充足', summary: '测试余额充足', source: 'test', updatedAt: new Date().toISOString() })
const goodAdapter = (counter) => ({
  status: async () => ({ available: true, busy: false, sessionId: 'wb-1' }),
  read: async () => ({ busy: false, sessionId: 'wb-1', messages: [] }),
  send: async ({ text }) => { counter.calls += 1; return { sent: true, text: 'REPLY:' + text.slice(0, 20), sessionId: 'wb-1', durationMs: 12 } },
})
function tempRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-dispatch-ledger-')) }
function makeServer(root, adapter, extra = {}) {
  return createWorkBuddyMcpServer({ adapter, projectRoot: root, duplicateWindowMs: 600000, getQuota: okQuota, listQuotas: async () => ({ platforms: [] }), confirmUserAction: async () => ({ approved: true }), ...extra })
}
let rpcId = 100
async function sendTool(server, args) {
  const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'workbuddy_send', arguments: args } })
  return response.result
}

test('writes pending before the adapter runs and keeps a delivered receipt after the call', async () => {
  const root = tempRoot()
  const counter = { calls: 0 }
  let seen = null
  const adapter = goodAdapter(counter)
  const realSend = adapter.send
  adapter.send = async (input) => {
    seen = ledger.snapshot(root).dispatches[0]
    return realSend(input)
  }
  try {
    const server = makeServer(root, adapter)
    const result = await sendTool(server, { text: '任务一', taskId: 'T-0004' })
    assert.equal(result.isError, false)
    assert.ok(seen, 'pending dispatch must exist before the adapter is called')
    assert.equal(seen.status, 'pending')
    assert.equal(seen.taskId, 'T-0004')
    const payload = JSON.parse(result.content[0].text)
    assert.equal(payload.attemptStatus, 'delivered')
    assert.ok(payload.dispatchId)
    const saved = ledger.snapshot(root).dispatches[0]
    assert.equal(saved.status, 'delivered')
    assert.equal(saved.sessionId, 'wb-1')
    assert.match(saved.responseExcerpt, /REPLY:/)
    assert.equal(saved.id, payload.dispatchId)
    assert.equal(counter.calls, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('same work order version and step stay deduplicated across a restart; an explicit retry chains to the old dispatch and a new version is allowed', async () => {
  const root = tempRoot()
  const counter = { calls: 0 }
  const attempt = { text: '实现验收步骤', taskId: 'T-0004', workOrderId: 'WO-1', workOrderVersion: 1, stepId: 'step-a' }
  try {
    ledger.createOrder(root, { id: 'WO-1', title: '去重验收工作单', taskId: 'T-0004', assignee: 'workbuddy' })
    const firstServer = makeServer(root, goodAdapter(counter))
    const first = await sendTool(firstServer, attempt)
    assert.equal(first.isError, false)
    const firstId = JSON.parse(first.content[0].text).dispatchId
    const restarted = makeServer(root, goodAdapter(counter))
    const duplicate = await sendTool(restarted, attempt)
    assert.equal(duplicate.isError, true)
    assert.match(duplicate.content[0].text, /未发送/)
    assert.match(duplicate.content[0].text, new RegExp(firstId))
    assert.equal(counter.calls, 1)
    const retry = await sendTool(restarted, { ...attempt, confirmRetry: true })
    assert.equal(retry.isError, false)
    assert.equal(counter.calls, 2)
    const all = ledger.snapshot(root).dispatches
    assert.equal(all.length, 2)
    assert.equal(all[0].retryOf, firstId, 'newest attempt points at the retried dispatch')
    ledger.submitOrderDelivery(root, 'WO-1', { description: '交付一版', submittedBy: 'workbuddy' })
    const rejected = ledger.reviewOrder(root, 'WO-1', { decision: 'reject', reason: '需要新版本重做', actor: 'main' })
    assert.equal(rejected.currentVersion, 2)
    const nextVersion = await sendTool(restarted, { ...attempt, workOrderVersion: 2 })
    assert.equal(nextVersion.isError, false)
    assert.equal(counter.calls, 3)
    assert.notEqual(ledger.snapshot(root).dispatches[0].dedupeKey, all[0].dedupeKey)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('an uncertain result blocks an automatic resend after restart and after the short duplicate window; confirmed retry is recorded separately', async () => {
  const root = tempRoot()
  let sends = 0
  const uncertainAdapter = {
    status: async () => ({ available: true, busy: true }),
    read: async () => ({ busy: true, messages: [] }),
    send: async () => { sends += 1; const error = new Error('等待响应超时'); error.uncertain = true; throw error },
  }
  try {
    const firstServer = makeServer(root, uncertainAdapter)
    const first = await sendTool(firstServer, { text: '不可自动重复的任务' })
    assert.equal(first.isError, true)
    assert.match(first.content[0].text, /dispatchId=/)
    const record = ledger.snapshot(root).dispatches[0]
    assert.equal(record.status, 'uncertain')
    await new Promise(resolve => setTimeout(resolve, 25))
    const restarted = makeServer(root, uncertainAdapter, { duplicateWindowMs: 1 })
    const blocked = await sendTool(restarted, { text: '不可自动重复的任务' })
    assert.equal(blocked.isError, true)
    assert.match(blocked.content[0].text, /未发送/)
    assert.equal(sends, 1)
    const retried = await sendTool(restarted, { text: '不可自动重复的任务', confirmRetry: true })
    assert.equal(retried.isError, true, 'the fake adapter still fails, but the retry was attempted')
    assert.equal(sends, 2)
    const records = ledger.snapshot(root).dispatches
    assert.equal(records.length, 2)
    assert.equal(records[0].retryOf, record.id)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a plain failure can be retried after the duplicate window, and the attempt is stored as failed', async () => {
  const root = tempRoot()
  let sends = 0
  let fail = true
  const adapter = {
    status: async () => ({ available: true, busy: false }),
    read: async () => ({ busy: false, messages: [] }),
    send: async () => { sends += 1; if (fail) throw new Error('平台未启动'); return { text: 'OK', sessionId: 'wb-1' } },
  }
  try {
    const server = makeServer(root, adapter, { duplicateWindowMs: 1 })
    const failed = await sendTool(server, { text: '普通失败的任务' })
    assert.equal(failed.isError, true)
    assert.equal(ledger.snapshot(root).dispatches[0].status, 'failed')
    fail = false
    await new Promise(resolve => setTimeout(resolve, 25))
    const retried = await sendTool(server, { text: '普通失败的任务' })
    assert.equal(retried.isError, false)
    assert.equal(sends, 2)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('refuses to call the platform when the dispatch ledger cannot be written', async () => {
  const root = tempRoot()
  const blocker = path.join(root, 'not-a-directory')
  fs.writeFileSync(blocker, 'x', 'utf8')
  let sends = 0
  const adapter = {
    status: async () => ({ available: true, busy: false }),
    read: async () => ({ busy: false, messages: [] }),
    send: async () => { sends += 1; return { sent: true } },
  }
  try {
    const server = makeServer(blocker, adapter, { dispatchLedger: ledger })
    const result = await sendTool(server, { text: '不能写入账本的任务' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /无法写入派发记录/)
    assert.equal(sends, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('decision gates first resolution wins, repeat is idempotent and conflicts are rejected', () => {
  const root = tempRoot()
  try {
    const gate = ledger.createGate(root, { taskId: 'T-0005', kind: 'human-takeover', question: '人工接管是否结束？', options: ['continue', 'stop'], reason: '人工接管中' })
    assert.equal(ledger.listGates(root, { openOnly: true }).length, 1)
    assert.throws(() => ledger.resolveGate(root, gate.id, 'stop', { actor: 'user', reason: '未确认' }), /明确确认/)
    const resolved = ledger.resolveGate(root, gate.id, 'stop', { actor: 'user', reason: '已确认停止', confirmed: true })
    assert.equal(resolved.status, 'resolved')
    assert.equal(ledger.resolveGate(root, gate.id, 'stop').resolution, 'stop')
    assert.throws(() => ledger.resolveGate(root, gate.id, 'continue'), /不能覆盖/)
    assert.throws(() => ledger.resolveGate(root, gate.id, 'maybe'), /不在可选答案/)
    assert.equal(ledger.listGates(root, { openOnly: true }).length, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a torn trailing ledger line is ignored while earlier receipts survive', () => {
  const root = tempRoot()
  try {
    const started = ledger.beginDispatch(root, { text: '已写入的记录', platformId: 'codex', dedupeKey: 'k1' })
    ledger.finishDispatch(root, started.id, { status: 'delivered', sessionId: 's1' })
    fs.appendFileSync(ledger.resolveLedgerPath(root), '{"type":"dispatch.finished","id":', 'utf8')
    const dispatches = ledger.snapshot(root).dispatches
    assert.equal(dispatches.length, 1)
    assert.equal(dispatches[0].status, 'delivered')
    const next = ledger.createOrder(root, { title: 'torn 之后继续写入', assignee: 'codex' })
    assert.ok(next, 'a new event must not be swallowed by a torn trailing line')
    assert.ok(ledger.getOrder(root, next.id))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a rejected work order creates a new version while the old version stays read-only', () => {
  const root = tempRoot()
  try {
    assert.throws(() => ledger.createOrder(root, { title: '  ' }), /必须有标题/)
    const order = ledger.createOrder(root, {
      title: '验证派发与验收', taskId: 'T-0004', acceptance: '指定会话收到工作单并有真实回执',
      steps: ['真实派发', '提交交付', '主 Agent 验收'],
    })
    assert.equal(order.currentVersion, 1)
    assert.equal(order.versions[0].steps.length, 3)
    assert.throws(() => ledger.reviewOrder(root, order.id, { decision: 'accept', actor: 'main' }), /只有已提交交付/)
    ledger.submitOrderDelivery(root, order.id, { description: '交付带 dispatch 回执', artifacts: ['artifacts/dispatch.json'], dispatchId: 'dsp-demo', submittedBy: 'codex' })
    assert.equal(ledger.getOrder(root, order.id).versions[0].status, 'submitted')
    assert.throws(() => ledger.reviewOrder(root, order.id, { decision: 'reject', actor: 'main' }), /必须填写原因/)
    const rejected = ledger.reviewOrder(root, order.id, { decision: 'reject', reason: '验收标准缺少代码版本引用', actor: 'main' })
    assert.equal(rejected.currentVersion, 2)
    assert.equal(rejected.status, 'open')
    assert.equal(rejected.versions[0].status, 'rejected')
    assert.equal(rejected.versions[0].review.reason, '验收标准缺少代码版本引用')
    assert.equal(rejected.versions[1].status, 'open')
    assert.equal(rejected.versions[1].revisionReason, '验收标准缺少代码版本引用')
    assert.ok(rejected.versions[1].steps.every(step => step.status === 'pending'))
    assert.throws(() => ledger.submitOrderDelivery(root, order.id, { version: 1, description: '旧版补交' }), /旧版本只读/)
    assert.throws(() => ledger.reviewOrder(root, order.id, { version: 1, decision: 'accept', actor: 'main' }), /旧版本只读/)
    ledger.submitOrderDelivery(root, order.id, { description: '新版交付', submittedBy: 'codex' })
    const accepted = ledger.reviewOrder(root, order.id, { decision: 'accept', actor: 'main' })
    assert.equal(accepted.status, 'accepted')
    assert.equal(accepted.versions[1].status, 'accepted')
    assert.equal(accepted.versions[1].review.actor, 'main')
    assert.equal(accepted.versions[0].status, 'rejected')
    assert.throws(() => ledger.submitOrderDelivery(root, order.id, { description: '通过后再改' }), /只读/)
    assert.throws(() => ledger.reviewOrder(root, order.id, { decision: 'accept', actor: 'main' }), /只有已提交交付/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('an open project or work-order gate blocks dispatch and acceptance until it is resolved', async () => {
  const root = tempRoot()
  const counter = { calls: 0 }
  try {
    const server = makeServer(root, goodAdapter(counter))
    const freeze = ledger.createGate(root, { kind: 'freeze', question: '人工接管中', reason: '用户正在手动操作' })
    const blocked = await sendTool(server, { text: '冻结期间不应发出' })
    assert.equal(blocked.isError, true)
    assert.match(blocked.content[0].text, /决策门/)
    assert.match(blocked.content[0].text, new RegExp(freeze.id))
    assert.equal(counter.calls, 0)
    assert.throws(() => ledger.resolveGate(root, freeze.id, 'resumed', { actor: 'user', reason: '未确认继续' }), /明确确认/)
    ledger.resolveGate(root, freeze.id, 'resumed', { actor: 'user', reason: '人工确认继续', confirmed: true })
    const allowed = await sendTool(server, { text: '解除冻结后发出' })
    assert.equal(allowed.isError, false)
    assert.equal(counter.calls, 1)

    const order = ledger.createOrder(root, { title: '带门控的工作单', taskId: 'T-0005', acceptance: '人工确认后才能验收' })
    ledger.submitOrderDelivery(root, order.id, { description: '已完成的工作', submittedBy: 'codex' })
    const orderGate = ledger.createGate(root, { kind: 'human-takeover', workOrderId: order.id, taskId: 'T-0005', question: '人工接管尚未结束' })
    assert.throws(() => ledger.reviewOrder(root, order.id, { decision: 'accept', actor: 'main' }), /决策门/)
    const scopedBlock = await sendTool(server, { text: '该工作单被冻结', workOrderId: order.id, workOrderVersion: 1, stepId: 'step-1' })
    assert.equal(scopedBlock.isError, true)
    assert.match(scopedBlock.content[0].text, /决策门/)
    assert.equal(counter.calls, 1)
    assert.throws(() => ledger.resolveGate(root, orderGate.id, 'handover-finished', { actor: 'user', reason: '未确认' }), /明确确认/)
    ledger.resolveGate(root, orderGate.id, 'handover-finished', { actor: 'user', reason: '已确认人工接管结束', confirmed: true })
    const accepted = ledger.reviewOrder(root, order.id, { decision: 'accept', actor: 'main' })
    assert.equal(accepted.status, 'accepted')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('the main-agent orchestration tool runs versioned reject/accept and requires explicit confirmation to resume a freeze', async () => {
  const root = tempRoot()
  const counter = { calls: 0 }
  try {
    const server = makeServer(root, goodAdapter(counter))
    const call = async (args) => {
      const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: args } })
      return response.result
    }
    const created = await call({ action: 'order-create', title: '端到端工作单', taskId: 'T-0006', brief: '真实派发并验收', acceptance: '有 dispatchId 与交付引用', steps: ['派发', '交付', '验收'] })
    assert.equal(created.isError, false)
    const order = JSON.parse(created.content[0].text).order
    assert.equal(order.currentVersion, 1)
    const listed = await call({ action: 'order-list', taskId: 'T-0006' })
    assert.equal(JSON.parse(listed.content[0].text).orders.length, 1)
    const delivered = await call({ action: 'order-deliver', orderId: order.id, description: '已实现', artifacts: ['scripts/dispatch-ledger.test.cjs'], dispatchId: 'dsp-demo' })
    assert.equal(JSON.parse(delivered.content[0].text).order.versions[0].status, 'submitted')
    const rejected = await call({ action: 'order-reject', orderId: order.id, reason: '缺少真实端到端记录' })
    assert.equal(rejected.isError, false)
    assert.equal(JSON.parse(rejected.content[0].text).order.currentVersion, 2)
    const freeze = await call({ action: 'freeze', reason: '人工接管中，先冻结新派发', taskId: 'T-0006' })
    assert.equal(freeze.isError, false)
    const gate = JSON.parse(freeze.content[0].text).gate
    const blocked = await sendTool(server, { text: '冻结时不能发出', workOrderId: order.id, workOrderVersion: 2, taskId: 'T-0006' })
    assert.equal(blocked.isError, true)
    assert.match(blocked.content[0].text, /决策门/)
    assert.equal(counter.calls, 0)
    const unconfirmed = await call({ action: 'resume', gateId: gate.id })
    assert.equal(unconfirmed.isError, true)
    assert.match(unconfirmed.content[0].text, /确认/)
    const resumed = await call({ action: 'resume', gateId: gate.id, confirmed: true, reason: '用户已确认接管结束' })
    assert.equal(resumed.isError, false)
    const allowed = await sendTool(server, { text: '恢复后执行新版', workOrderId: order.id, workOrderVersion: 2, taskId: 'T-0006' })
    assert.equal(allowed.isError, false)
    assert.equal(counter.calls, 1)
    await call({ action: 'order-deliver', orderId: order.id, description: '已提交待验收', dispatchId: JSON.parse(allowed.content[0].text).dispatchId })
    const secondFreeze = await call({ action: 'freeze', reason: '验收前人工检查', taskId: 'T-0006' })
    const blockedReview = await call({ action: 'order-accept', orderId: order.id, reason: '通过' })
    assert.equal(blockedReview.isError, true)
    assert.match(blockedReview.content[0].text, /决策门/)
    await call({ action: 'resume', gateId: JSON.parse(secondFreeze.content[0].text).gate.id, confirmed: true, reason: '检查完成' })
    await call({ action: 'order-deliver', orderId: order.id, description: '新版交付', dispatchId: JSON.parse(allowed.content[0].text).dispatchId })
    const accepted = await call({ action: 'order-accept', orderId: order.id, reason: '验收通过' })
    assert.equal(accepted.isError, false)
    assert.equal(JSON.parse(accepted.content[0].text).order.status, 'accepted')
    const summary = await call({ action: 'project-summary' })
    assert.equal(summary.isError, false)
    assert.equal(JSON.parse(summary.content[0].text).summary.ready, true)
    const capabilityList = await call({ action: 'capability-list' })
    assert.equal(capabilityList.isError, false)
    assert.equal(JSON.parse(capabilityList.content[0].text).platforms.length, 4)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('records sent after platform acceptance and before the final reply, and blocks duplicates while only sent', async () => {
  const root = tempRoot()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const adapter = {
    status: async () => ({ available: true, busy: true, sessionId: 'wb-9' }),
    read: async () => ({ busy: true, messages: [] }),
    send: async ({ onDispatched }) => {
      if (typeof onDispatched === 'function') onDispatched({ sessionId: 'wb-9' })
      await gate
      return { text: 'FINAL_AFTER_SENT', sessionId: 'wb-9' }
    },
  }
  try {
    const server = makeServer(root, adapter)
    const inFlight = sendTool(server, { text: '先发送再完成' })
    await new Promise(resolve => setTimeout(resolve, 30))
    const middle = ledger.snapshot(root).dispatches[0]
    assert.equal(middle.status, 'sent')
    assert.equal(middle.sessionId, 'wb-9')
    const duplicate = await sendTool(server, { text: '先发送再完成' })
    assert.equal(duplicate.isError, true)
    assert.match(duplicate.content[0].text, /未发送/)
    release()
    const result = await inFlight
    assert.equal(result.isError, false)
    assert.equal(JSON.parse(result.content[0].text).attemptStatus, 'delivered')
    assert.equal(ledger.snapshot(root).dispatches.length, 1)
    assert.equal(ledger.snapshot(root).dispatches[0].status, 'delivered')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a wait=false WorkBuddy send stays sent and is not reported as a final reply', async () => {
  const root = tempRoot()
  const adapter = {
    status: async () => ({ available: true, busy: false }),
    read: async () => ({ busy: false, messages: [] }),
    send: async () => ({ accepted: true, sent: true, wait: false, sessionId: 'wb-waitfalse' }),
  }
  try {
    const server = makeServer(root, adapter)
    const result = await sendTool(server, { text: '只发送不等待', wait: false })
    assert.equal(result.isError, false)
    const payload = JSON.parse(result.content[0].text)
    assert.equal(payload.attemptStatus, 'sent')
    assert.equal(ledger.snapshot(root).dispatches[0].status, 'sent')
    const callOrch = async (args) => {
      const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: args } })
      return response.result
    }
    const unconfirmed = await callOrch({ action: 'dispatch-resolve', dispatchId: payload.dispatchId, resolution: 'delivered', reason: '已从平台读到最终回复' })
    assert.equal(unconfirmed.isError, true)
    assert.match(unconfirmed.content[0].text, /confirmed=true/)
    assert.equal(ledger.snapshot(root).dispatches[0].status, 'sent')
    const resolved = await callOrch({ action: 'dispatch-resolve', dispatchId: payload.dispatchId, resolution: 'delivered', reason: '已从平台读到最终回复', confirmed: true })
    assert.equal(resolved.isError, false)
    assert.equal(ledger.snapshot(root).dispatches[0].status, 'delivered')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('project summary is generated only when every valid work order is accepted and no gate is open', () => {
  const root = tempRoot()
  try {
    assert.equal(ledger.projectSummary(root).ready, false)
    assert.equal(ledger.projectSummary(root).summary, null)
    const first = ledger.createOrder(root, { title: '第一张工作单', taskId: 'T-0006' })
    ledger.submitOrderDelivery(root, first.id, { description: '完成一', submittedBy: 'codex' })
    ledger.reviewOrder(root, first.id, { decision: 'accept', actor: 'main' })
    const one = ledger.projectSummary(root)
    assert.equal(one.ready, true)
    assert.equal(one.accepted, 1)
    assert.equal(one.summary.orders[0].id, first.id)
    assert.equal(one.summary.orders[0].acceptedVersion, 1)
    const second = ledger.createOrder(root, { title: '第二张工作单', taskId: 'T-0006' })
    const two = ledger.projectSummary(root)
    assert.equal(two.ready, false)
    assert.equal(two.pending.length, 1)
    assert.equal(two.summary, null)
    ledger.submitOrderDelivery(root, second.id, { description: '完成二', submittedBy: 'codex' })
    ledger.reviewOrder(root, second.id, { decision: 'accept', actor: 'main' })
    assert.equal(ledger.projectSummary(root).ready, true)
    const gate = ledger.createGate(root, { question: '发布前最后确认' })
    const blocked = ledger.projectSummary(root)
    assert.equal(blocked.ready, false)
    assert.equal(blocked.openGates.length, 1)
    assert.equal(blocked.summary, null)
    ledger.resolveGate(root, gate.id, 'ok', { actor: 'user' })
    const readyAgain = ledger.projectSummary(root)
    assert.equal(readyAgain.ready, true)
    assert.equal(readyAgain.summary.orders.length, 2)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('cross-platform transfer requires verified stop, no active dispatch, an available target and explicit confirmation; the old platform loses authority', async () => {
  const root = tempRoot()
  let codexCalls = 0
  let doubaoCalls = 0
  const codexAdapter = { send: async () => { codexCalls += 1; return { text: 'CODEX_OK' } } }
  const doubaoAdapter = { send: async () => { doubaoCalls += 1; return { text: 'DOUBAO_OK' } } }
  let targetReady = true
  const server = makeServer(root, goodAdapter({ calls: 0 }), {
    workerPlatforms: ['codex', 'doubao'], codexAdapter, doubaoAdapter,
    targetAvailability: async target => targetReady && ['codex', 'doubao'].includes(String(target)),
  })
  const call = async (name, args) => {
    const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } })
    return response.result
  }
  const orch = args => call('agenthub_orchestration', args)
  try {
    const created = await orch({ action: 'order-create', title: '跨平台转交验收', taskId: 'T-0005', assignee: 'codex', steps: ['步骤一', '步骤二'] })
    const order = JSON.parse(created.content[0].text).order
    const wrongVersion = await call('codex_send', { text: '错误版本不应发出', workOrderId: order.id, workOrderVersion: 99, taskId: 'T-0005' })
    assert.equal(wrongVersion.isError, true)
    assert.match(wrongVersion.content[0].text, /当前版本/)
    assert.equal(codexCalls, 0)
    const wrongPlatform = await call('doubao_send', { text: '豆包不应先执行', workOrderId: order.id, workOrderVersion: 1 })
    assert.equal(wrongPlatform.isError, true)
    assert.match(wrongPlatform.content[0].text, /没有调度权/)
    assert.equal(doubaoCalls, 0)
    const pending = ledger.beginDispatch(root, { platformId: 'codex', workOrderId: order.id, workOrderVersion: 1, taskId: 'T-0005', text: '在途派发', dedupeKey: 'manual-inflight' })
    const preview = await orch({ action: 'order-transfer-preview', orderId: order.id, toPlatform: 'doubao' })
    assert.equal(JSON.parse(preview.content[0].text).preview.activeDispatches.length, 1)
    assert.equal(JSON.parse(preview.content[0].text).targetAvailable, true)
    const claimedStop = await orch({ action: 'order-transfer', orderId: order.id, toPlatform: 'doubao', confirmed: true, stopConfirmed: true })
    assert.equal(claimedStop.isError, true)
    assert.match(claimedStop.content[0].text, /仅设置 stopConfirmed=true 是调用方声明|必须先由用户在 AgentHub 确认/)
    const requested = await orch({ action: 'order-stop-request', orderId: order.id, reason: '准备转交豆包' })
    assert.equal(requested.isError, false)
    const stop = JSON.parse(requested.content[0].text).stop
    assert.equal(stop.status, 'requested')
    assert.equal(stop.platformId, 'codex')
    const requestedPreview = await orch({ action: 'order-transfer-preview', orderId: order.id, toPlatform: 'doubao' })
    assert.equal(JSON.parse(requestedPreview.content[0].text).preview.stopConfirmed, false)
    assert.equal(JSON.parse(requestedPreview.content[0].text).preview.stopRequest.id, stop.id)
    const notYet = await orch({ action: 'order-transfer', orderId: order.id, toPlatform: 'doubao', confirmed: true })
    assert.equal(notYet.isError, true)
    assert.match(notYet.content[0].text, /停止请求尚未由用户.*确认/)
    const stopDone = await orch({ action: 'order-stop-confirm', orderId: order.id, confirmed: true })
    assert.equal(stopDone.isError, false)
    const confirmedStop = JSON.parse(stopDone.content[0].text).stop
    assert.equal(confirmedStop.status, 'confirmed')
    assert.equal(confirmedStop.confirmedBy, 'user')
    const active = await orch({ action: 'order-transfer', orderId: order.id, toPlatform: 'doubao', confirmed: true })
    assert.equal(active.isError, true)
    assert.match(active.content[0].text, /在途或结果不明/)
    ledger.finishDispatch(root, pending.id, { status: 'failed' })
    const noUser = await orch({ action: 'order-transfer', orderId: order.id, toPlatform: 'doubao' })
    assert.equal(noUser.isError, true)
    assert.match(noUser.content[0].text, /明确确认/)
    const unavailable = await orch({ action: 'order-transfer', orderId: order.id, toPlatform: 'workbuddy', confirmed: true })
    assert.equal(unavailable.isError, true)
    assert.match(unavailable.content[0].text, /不可用/)
    targetReady = false
    const previewDown = await orch({ action: 'order-transfer-preview', orderId: order.id, toPlatform: 'doubao' })
    assert.equal(JSON.parse(previewDown.content[0].text).targetAvailable, false)
    const targetDown = await orch({ action: 'order-transfer', orderId: order.id, toPlatform: 'doubao', confirmed: true })
    assert.equal(targetDown.isError, true)
    assert.match(targetDown.content[0].text, /不可用/)
    targetReady = true
    const moved = await orch({ action: 'order-transfer', orderId: order.id, toPlatform: 'doubao', confirmed: true, reason: '用户确认转交' })
    assert.equal(moved.isError, false)
    const movedPayload = JSON.parse(moved.content[0].text)
    assert.equal(movedPayload.order.assignee, 'doubao')
    assert.equal(movedPayload.preview.currentVersion, 1)
    assert.equal(movedPayload.order.currentVersion, 1)
    assert.equal(movedPayload.preview.stopConfirmed, true)
    assert.equal(movedPayload.order.transfers[0].stopRequestId, stop.id)
    assert.equal(movedPayload.order.transfers[0].stopConfirmedBy, 'user')
    const oldPlatform = await call('codex_send', { text: '旧平台不应再调度', workOrderId: order.id, workOrderVersion: 1 })
    assert.equal(oldPlatform.isError, true)
    assert.match(oldPlatform.content[0].text, /没有调度权/)
    assert.equal(codexCalls, 0)
    const newPlatform = await call('doubao_send', { text: '豆包继续执行', workOrderId: order.id, workOrderVersion: 1 })
    assert.equal(newPlatform.isError, false)
    assert.equal(doubaoCalls, 1)
    const ledgerOrder = ledger.getOrder(root, order.id)
    assert.equal(ledgerOrder.assignee, 'doubao')
    assert.equal(ledgerOrder.transfers.length, 1)
    assert.equal(ledgerOrder.transfers[0].fromPlatform, 'codex')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a step marked done is not dispatched again, and accepting a version completes all remaining steps', async () => {
  const root = tempRoot()
  const counter = { calls: 0 }
  try {
    const server = makeServer(root, goodAdapter(counter))
    const order = ledger.createOrder(root, { title: '步骤保护', taskId: 'T-0005', assignee: 'workbuddy', steps: ['步骤一', '步骤二'] })
    ledger.setOrderStep(root, order.id, { stepId: 'step-1', status: 'done', actor: 'main' })
    const blocked = await sendTool(server, { text: '不应重复已完成步骤', workOrderId: order.id, workOrderVersion: 1, stepId: 'step-1' })
    assert.equal(blocked.isError, true)
    assert.match(blocked.content[0].text, /已标记完成/)
    assert.equal(counter.calls, 0)
    ledger.setOrderStep(root, order.id, { stepId: 'step-2', status: 'in_progress', actor: 'main' })
    const allowed = await sendTool(server, { text: '执行步骤二', workOrderId: order.id, workOrderVersion: 1, stepId: 'step-2' })
    assert.equal(allowed.isError, false)
    assert.equal(counter.calls, 1)
    let current = ledger.getOrder(root, order.id)
    assert.deepEqual(current.versions[0].steps.map(step => step.status), ['done', 'in_progress'])
    ledger.submitOrderDelivery(root, order.id, { description: '全部步骤完成', submittedBy: 'workbuddy' })
    ledger.reviewOrder(root, order.id, { decision: 'accept', actor: 'main' })
    current = ledger.getOrder(root, order.id)
    assert.equal(current.status, 'accepted')
    assert.ok(current.versions[0].steps.every(step => step.status === 'done'))
    const afterAccept = await sendTool(server, { text: '已验收不再派发', workOrderId: order.id, workOrderVersion: 1, stepId: 'step-2' })
    assert.equal(afterAccept.isError, true)
    assert.match(afterAccept.content[0].text, /已验收通过/)
    assert.equal(counter.calls, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('external receipts are audited and only matching receipts for the current dispatch context advance state', () => {
  const root = tempRoot()
  try {
    const order = ledger.createOrder(root, { title: '回执审计验收', taskId: 'T-0004', assignee: 'workbuddy', steps: ['派发', '回传'] })
    const dispatch = ledger.beginDispatch(root, { platformId: 'workbuddy', workOrderId: order.id, workOrderVersion: 1, stepId: 'step-1', taskId: 'T-0004', text: '回执审计任务', dedupeKey: 'receipt-audit-demo' })
    const wrongOrder = ledger.auditExternalReceipt(root, { dispatchId: dispatch.id, outcome: 'delivered', workOrderId: 'wo-wrong', workOrderVersion: 1, stepId: 'step-1', source: 'test-worker' })
    assert.equal(wrongOrder.accepted, false)
    assert.match(wrongOrder.reason, /工作单 ID/)
    assert.equal(ledger.snapshot(root).dispatches.find(d => d.id === dispatch.id).status, 'pending')
    const wrongVersion = ledger.auditExternalReceipt(root, { dispatchId: dispatch.id, outcome: 'delivered', workOrderId: order.id, workOrderVersion: 2, stepId: 'step-1' })
    assert.equal(wrongVersion.accepted, false)
    assert.match(wrongVersion.reason, /版本/)
    const missingDispatch = ledger.auditExternalReceipt(root, { dispatchId: 'dsp_missing', outcome: 'delivered', workOrderId: order.id, workOrderVersion: 1, stepId: 'step-1' })
    assert.equal(missingDispatch.accepted, false)
    assert.match(missingDispatch.reason, /找不到/)
    const running = ledger.auditExternalReceipt(root, { dispatchId: dispatch.id, outcome: 'running', workOrderId: order.id, workOrderVersion: 1, stepId: 'step-1', sessionId: 's-1', message: 'worker started', source: 'test-worker' })
    assert.equal(running.accepted, true)
    assert.equal(ledger.snapshot(root).dispatches.find(d => d.id === dispatch.id).status, 'running')
    const delivered = ledger.auditExternalReceipt(root, { dispatchId: dispatch.id, outcome: 'delivered', workOrderId: order.id, workOrderVersion: 1, stepId: 'step-1', sessionId: 's-1', message: 'done', source: 'test-worker' })
    assert.equal(delivered.accepted, true)
    assert.equal(ledger.snapshot(root).dispatches.find(d => d.id === dispatch.id).status, 'delivered')
    const duplicateLate = ledger.auditExternalReceipt(root, { dispatchId: dispatch.id, outcome: 'failed', workOrderId: order.id, workOrderVersion: 1, stepId: 'step-1' })
    assert.equal(duplicateLate.accepted, false)
    assert.match(duplicateLate.reason, /已终结/)
    assert.equal(ledger.snapshot(root).dispatches.find(d => d.id === dispatch.id).status, 'delivered')
    const audit = ledger.snapshot(root).receipts
    assert.ok(audit.length >= 6)
    assert.ok(audit.some(item => item.accepted === true))
    assert.ok(audit.some(item => /工作单 ID/.test(item.reason)))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('manual delivery requires explicit confirmation, is marked as a manual credential, and can be reviewed', async () => {
  const root = tempRoot()
  try {
    const server = makeServer(root, goodAdapter({ calls: 0 }))
    const call = async (args) => {
      const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: args } })
      return response.result
    }
    const created = await call({ action: 'order-create', title: '人工投递验收', taskId: 'T-0004', assignee: 'workbuddy' })
    const order = JSON.parse(created.content[0].text).order
    assert.throws(() => ledger.manualDelivery(root, order.id, { description: '人工完成', confirmed: false }), /明确确认/)
    const unconfirmed = await call({ action: 'order-manual-deliver', orderId: order.id, description: '人工完成' })
    assert.equal(unconfirmed.isError, true)
    assert.match(unconfirmed.content[0].text, /明确确认/)
    const delivered = await call({ action: 'order-manual-deliver', orderId: order.id, description: '用户在外部平台人工完成并回贴结果', artifacts: ['manual:result.txt'], confirmed: true })
    assert.equal(delivered.isError, false)
    const payload = JSON.parse(delivered.content[0].text)
    assert.equal(payload.manual, true)
    assert.equal(payload.order.status, 'submitted')
    const delivery = payload.order.versions[0].deliveries[0]
    assert.equal(delivery.channel, 'manual')
    assert.equal(delivery.receiptType, 'manual-confirmation')
    assert.equal(delivery.manualCredential, 'user-confirmed')
    assert.equal(delivery.dispatchId, null)
    const accepted = ledger.reviewOrder(root, order.id, { decision: 'accept', actor: 'main' })
    assert.equal(accepted.status, 'accepted')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('records running only after the adapter reports execution evidence, blocks duplicates while running, then records the final reply', async () => {
  const root = tempRoot()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const adapter = {
    status: async () => ({ available: true, busy: true }),
    read: async () => ({ busy: true, messages: [] }),
    send: async ({ onDispatched, onRunning }) => {
      if (typeof onDispatched === 'function') onDispatched({ sessionId: 'wb-r' })
      if (typeof onRunning === 'function') onRunning({ sessionId: 'wb-r' })
      await gate
      return { text: 'RUNNING_FINAL', sessionId: 'wb-r' }
    },
  }
  try {
    const server = makeServer(root, adapter)
    const inFlight = sendTool(server, { text: '运行中状态验证' })
    await new Promise(resolve => setTimeout(resolve, 30))
    const middle = ledger.snapshot(root).dispatches[0]
    assert.equal(middle.status, 'running')
    assert.ok(middle.sentAt)
    assert.ok(middle.runningAt)
    const duplicate = await sendTool(server, { text: '运行中状态验证' })
    assert.equal(duplicate.isError, true)
    assert.match(duplicate.content[0].text, /未发送/)
    release()
    const result = await inFlight
    assert.equal(result.isError, false)
    assert.equal(JSON.parse(result.content[0].text).attemptStatus, 'delivered')
    assert.equal(ledger.snapshot(root).dispatches[0].status, 'delivered')
    assert.equal(ledger.snapshot(root).dispatches.length, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('single-run resume rechecks gates, next step, version and platform, and consumes its grant exactly once', () => {
  const root = tempRoot()
  try {
    const order = ledger.createOrder(root, { title: '单次续跑验收', taskId: 'T-0005', assignee: 'workbuddy', steps: ['第一步', '第二步'] })
    assert.throws(() => ledger.grantSingleResume(root, { orderId: order.id }), /明确开启/)
    const grant = ledger.grantSingleResume(root, { orderId: order.id, confirmed: true, actor: 'user', reason: '用户要求满足暂停条件后只跑下一步' })
    assert.equal(grant.status, 'pending')
    assert.throws(() => ledger.grantSingleResume(root, { orderId: order.id, confirmed: true, actor: 'user' }), /已有待领取/)
    const gate = ledger.createGate(root, { kind: 'freeze', workOrderId: order.id, question: '暂停条件' })
    assert.throws(() => ledger.claimSingleResume(root, grant.id, { availablePlatforms: ['workbuddy'], actor: 'main' }), /暂停原因/)
    assert.throws(() => ledger.resolveGate(root, gate.id, 'resumed', { actor: 'user' }), /明确确认/)
    ledger.resolveGate(root, gate.id, 'resumed', { actor: 'user', confirmed: true })
    assert.throws(() => ledger.claimSingleResume(root, grant.id, { availablePlatforms: ['codex'], actor: 'main' }), /不可用/)
    assert.throws(() => ledger.claimSingleResume(root, grant.id, { stepId: 'step-2', availablePlatforms: ['workbuddy'], actor: 'main' }), /只能从下一步/)
    const claimed = ledger.claimSingleResume(root, grant.id, { availablePlatforms: ['workbuddy'], actor: 'main' })
    assert.equal(claimed.status, 'claimed')
    assert.equal(claimed.stepId, 'step-1')
    assert.equal(claimed.platformId, 'workbuddy')
    assert.throws(() => ledger.claimSingleResume(root, grant.id, { availablePlatforms: ['workbuddy'], actor: 'main' }), /不能再次使用/)
    ledger.setOrderStep(root, order.id, { stepId: 'step-1', status: 'done', actor: 'main' })
    const secondGrant = ledger.grantSingleResume(root, { orderId: order.id, confirmed: true, actor: 'user' })
    const secondClaim = ledger.claimSingleResume(root, secondGrant.id, { availablePlatforms: ['workbuddy'], actor: 'main' })
    assert.equal(secondClaim.stepId, 'step-2')
    const versioned = ledger.createOrder(root, { title: '版本变化失效', taskId: 'T-0005', assignee: 'workbuddy', steps: ['一步'] })
    const staleGrant = ledger.grantSingleResume(root, { orderId: versioned.id, confirmed: true, actor: 'user' })
    ledger.submitOrderDelivery(root, versioned.id, { description: 'v1 交付', submittedBy: 'workbuddy' })
    ledger.reviewOrder(root, versioned.id, { decision: 'reject', reason: '需要重做', actor: 'main' })
    assert.throws(() => ledger.claimSingleResume(root, staleGrant.id, { availablePlatforms: ['workbuddy'], actor: 'main' }), /版本已变化/)
    assert.equal(ledger.listResumeGrants(root, { orderId: order.id }).length, 2)
    assert.equal(ledger.withLedgerLock(root, () => 42), 42)
    assert.equal(fs.existsSync(ledger.resolveLedgerPath(root) + '.lock'), false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('orchestration tool grants and claims a single-run resume only once', async () => {
  const root = tempRoot()
  try {
    const server = makeServer(root, goodAdapter({ calls: 0 }))
    const call = async (args) => {
      const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: args } })
      return response.result
    }
    const order = ledger.createOrder(root, { title: '工具单次续跑', taskId: 'T-0005', assignee: 'workbuddy', steps: ['一步'] })
    const noConfirm = await call({ action: 'resume-grant', orderId: order.id })
    assert.equal(noConfirm.isError, true)
    const granted = await call({ action: 'resume-grant', orderId: order.id, confirmed: true })
    assert.equal(granted.isError, false)
    const grant = JSON.parse(granted.content[0].text).grant
    assert.equal(grant.status, 'pending')
    const claimed = await call({ action: 'resume-claim', grantId: grant.id })
    assert.equal(claimed.isError, false)
    const payload = JSON.parse(claimed.content[0].text)
    assert.equal(payload.nextStep, 'step-1')
    assert.equal(payload.platformId, 'workbuddy')
    const second = await call({ action: 'resume-claim', grantId: grant.id })
    assert.equal(second.isError, true)
    assert.match(second.content[0].text, /不能再次使用/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('an exhausted-quota work order can be transferred to an available platform and dispatched there', async () => {
  const root = tempRoot()
  const counter = { calls: 0 }
  const codexAdapter = { send: async () => ({ text: 'CODEX_MUST_NOT_RUN' }) }
  let codexCalls = 0
  const realCodexSend = codexAdapter.send
  codexAdapter.send = async (input) => { codexCalls += 1; return realCodexSend(input) }
  const server = makeServer(root, goodAdapter(counter), {
    workerPlatforms: ['codex', 'workbuddy'],
    codexAdapter,
    targetAvailability: async target => String(target) === 'workbuddy',
    getQuota: async (platformId) => platformId === 'codex'
      ? { status: 'empty', statusLabel: '耗尽', summary: '0 积分', source: 'test' }
      : { status: 'ok', statusLabel: '充足', summary: '测试余额充足', source: 'test' },
  })
  const call = async (name, args) => {
    const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } })
    return response.result
  }
  const orch = args => call('agenthub_orchestration', args)
  try {
    const created = await orch({ action: 'order-create', title: '低额转交验收', taskId: 'T-0006', assignee: 'codex', steps: ['执行'] })
    const order = JSON.parse(created.content[0].text).order
    const blocked = await call('codex_send', { text: '低额 Codex 不应发出', workOrderId: order.id, workOrderVersion: 1, stepId: 'step-1' })
    assert.equal(blocked.isError, true)
    assert.match(blocked.content[0].text, /耗尽/)
    assert.equal(codexCalls, 0)
    const stopRequested = await orch({ action: 'order-stop-request', orderId: order.id, reason: 'Codex 余额耗尽' })
    assert.equal(stopRequested.isError, false)
    const stopConfirmed = await orch({ action: 'order-stop-confirm', orderId: order.id, confirmed: true, reason: '已核对 Codex 停止' })
    assert.equal(stopConfirmed.isError, false)
    assert.equal(JSON.parse(stopConfirmed.content[0].text).stop.confirmedBy, 'user')
    const transferred = await orch({ action: 'order-transfer', orderId: order.id, toPlatform: 'workbuddy', confirmed: true, reason: 'Codex 余额耗尽，用户确认转交 WorkBuddy' })
    assert.equal(transferred.isError, false)
    assert.equal(JSON.parse(transferred.content[0].text).order.assignee, 'workbuddy')
    const resumed = await call('workbuddy_send', { text: '由 WorkBuddy 继续执行', workOrderId: order.id, workOrderVersion: 1, stepId: 'step-1' })
    assert.equal(resumed.isError, false)
    assert.equal(counter.calls, 1)
    assert.equal(codexCalls, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a pending dispatch left by a crash blocks an automatic resend after restart and requires explicit confirmation', async () => {
  const root = tempRoot()
  const counter = { calls: 0 }
  try {
    const text = '崩溃前已写入但结果未知'
    // WorkBuddy's request key is the text plus a newline plus the (empty) skill list.
    const requestHash = ledger.hashText(text + '\n')
    const dedupeKey = ledger.buildDedupeKey({ projectId: path.basename(root), conversationId: '', platformId: 'workbuddy', requestHash })
    ledger.beginDispatch(root, { platformId: 'workbuddy', projectId: path.basename(root), conversationId: null, requestHash, dedupeKey, text })
    const restarted = makeServer(root, goodAdapter(counter))
    const blocked = await sendTool(restarted, { text })
    assert.equal(blocked.isError, true)
    assert.match(blocked.content[0].text, /未发送/)
    assert.equal(counter.calls, 0)
    const retried = await sendTool(restarted, { text, confirmRetry: true })
    assert.equal(retried.isError, false)
    assert.equal(counter.calls, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('running and timedOut dispatches are treated as active for transfer and single-run resume claims', () => {
  const root = tempRoot()
  try {
    const order = ledger.createOrder(root, { title: '在途状态覆盖', taskId: 'T-0005', assignee: 'workbuddy', steps: ['一步'] })
    const grant = ledger.grantSingleResume(root, { orderId: order.id, confirmed: true, actor: 'user' })
    const stop = ledger.requestOrderStop(root, order.id, { actor: 'main', reason: '准备转交 Codex' })
    assert.equal(stop.status, 'requested')
    assert.throws(() => ledger.transferOrder(root, order.id, { toPlatform: 'codex', stopConfirmed: true, targetAvailable: true, confirmed: true }), /停止请求尚未由用户.*确认/)
    assert.throws(() => ledger.confirmOrderStop(root, order.id, { confirmed: false }), /明确确认/)
    const confirmedStop = ledger.confirmOrderStop(root, order.id, { requestId: stop.id, confirmed: true, actor: 'user', note: '已核对平台停止' })
    assert.equal(confirmedStop.status, 'confirmed')
    for (const status of ['running', 'timedOut']) {
      const dispatch = ledger.beginDispatch(root, { platformId: 'workbuddy', workOrderId: order.id, workOrderVersion: 1, stepId: 'step-1', text: '在途 ' + status, dedupeKey: 'active-' + status })
      if (status === 'running') { ledger.markDispatchSent(root, dispatch.id); ledger.markDispatchRunning(root, dispatch.id) }
      else ledger.finishDispatch(root, dispatch.id, { status: 'timedOut' })
      assert.equal(ledger.snapshot(root).dispatches.find(d => d.id === dispatch.id).status, status)
      assert.match(ledger.assertOrderDispatchTarget(root, { workOrderId: order.id, workOrderVersion: 1, platformId: 'workbuddy' }), /已由用户确认停止/)
      assert.throws(() => ledger.transferOrder(root, order.id, { toPlatform: 'codex', targetAvailable: true, confirmed: true }), /在途或结果不明/)
      assert.throws(() => ledger.claimSingleResume(root, grant.id, { availablePlatforms: ['workbuddy'], actor: 'main' }), /在途或结果不明/)
      ledger.finishDispatch(root, dispatch.id, { status: 'failed' })
      assert.equal(ledger.snapshot(root).dispatches.find(d => d.id === dispatch.id).status, 'failed')
    }
    assert.throws(() => ledger.claimSingleResume(root, grant.id, { availablePlatforms: ['workbuddy'], actor: 'main' }), /已由用户确认停止/)
    const cancelled = ledger.cancelOrderStop(root, order.id, { confirmed: true, actor: 'user', reason: '暂不转交' })
    assert.equal(cancelled.status, 'cancelled')
    assert.throws(() => ledger.transferOrder(root, order.id, { toPlatform: 'codex', stopConfirmed: true, targetAvailable: true, confirmed: true }), /尚未由用户在 AgentHub 确认/)
    assert.equal(ledger.assertOrderDispatchTarget(root, { workOrderId: order.id, workOrderVersion: 1, platformId: 'workbuddy' }), null)
    const claimed = ledger.claimSingleResume(root, grant.id, { availablePlatforms: ['workbuddy'], actor: 'main' })
    assert.equal(claimed.stepId, 'step-1')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('finishDispatch cannot overwrite a terminal dispatch and dispatch-resolve handles only uncertain or timedOut work', async () => {
  const root = tempRoot()
  try {
    const terminal = ledger.beginDispatch(root, { platformId: 'workbuddy', text: '终态不可覆盖', dedupeKey: 'terminal-check' })
    ledger.markDispatchSent(root, terminal.id)
    ledger.auditExternalReceipt(root, { dispatchId: terminal.id, outcome: 'delivered', message: 'done' })
    const ignored = ledger.finishDispatch(root, terminal.id, { status: 'failed' })
    assert.equal(ignored.ignored, true)
    assert.equal(ledger.snapshot(root).dispatches.find(d => d.id === terminal.id).status, 'delivered')
    const enriched = ledger.finishDispatch(root, terminal.id, { status: 'delivered', responseExcerpt: '迟到的完整最终答复' })
    assert.equal(enriched.ignored, undefined)
    assert.equal(ledger.snapshot(root).dispatches.find(d => d.id === terminal.id).responseExcerpt, '迟到的完整最终答复')
    const stillIgnored = ledger.finishDispatch(root, terminal.id, { status: 'failed' })
    assert.equal(stillIgnored.ignored, true)
    assert.throws(() => ledger.resolveDispatch(root, terminal.id, 'not-delivered', { actor: 'user' }), /只有结果不明或超时/)
    const uncertain = ledger.beginDispatch(root, { platformId: 'workbuddy', text: '结果不明', dedupeKey: 'uncertain-check' })
    ledger.finishDispatch(root, uncertain.id, { status: 'uncertain', error: 'timeout' })
    const server = makeServer(root, goodAdapter({ calls: 0 }))
    const call = async (args) => {
      const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: args } })
      return response.result
    }
    const resolved = await call({ action: 'dispatch-resolve', dispatchId: uncertain.id, resolution: 'not-delivered', reason: '已检查平台会话，确认未送达' })
    assert.equal(resolved.isError, false)
    assert.equal(ledger.snapshot(root).dispatches.find(d => d.id === uncertain.id).status, 'failed')
    const conflict = await call({ action: 'dispatch-resolve', dispatchId: uncertain.id, resolution: 'delivered', reason: '相反结论' })
    assert.equal(conflict.isError, true)
    assert.match(conflict.content[0].text, /不同核实结论/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('gate-resolve always asks the real user for a human-takeover gate, and keeps the gate when refused', async () => {
  const root = tempRoot()
  try {
    let approved = false
    const server = makeServer(root, goodAdapter({ calls: 0 }), { confirmUserAction: async () => ({ approved }) })
    const callOrch = async (args) => {
      const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: args } })
      return response.result
    }
    const created = await callOrch({ action: 'freeze', reason: '用户人工接管，暂停新派发' })
    const gate = JSON.parse(created.content[0].text).gate
    const refused = await callOrch({ action: 'gate-resolve', gateId: gate.id, resolution: 'resumed' })
    assert.equal(refused.isError, true)
    assert.match(refused.content[0].text, /用户没有在 AgentHub 界面确认/)
    assert.equal(ledger.listGates(root, { openOnly: true }).length, 1)
    approved = true
    const allowed = await callOrch({ action: 'gate-resolve', gateId: gate.id, resolution: 'resumed', reason: '用户在 AgentHub 明确确认恢复' })
    assert.equal(allowed.isError, false)
    assert.equal(ledger.listGates(root, { openOnly: true }).length, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('design gates are internal technical choices: they resolve without a user prompt and never block dispatch', async () => {
  const root = tempRoot()
  try {
    const server = makeServer(root, goodAdapter({ calls: 0 }), { confirmUserAction: async () => { throw new Error('must not prompt the user for a design gate') } })
    const callOrch = async (args) => {
      const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: args } })
      return response.result
    }
    const created = await callOrch({ action: 'gate-create', kind: 'design', taskId: 'T-0022', question: '内部采用哪种可观测接入', options: ['统一事件流'] })
    const gate = JSON.parse(created.content[0].text).gate
    assert.equal(gate.kind, 'design')
    assert.equal(ledger.findBlockingGate(root, { taskId: 'T-0022' }), null)
    const resolved = await callOrch({ action: 'gate-resolve', gateId: gate.id, resolution: '统一事件流', reason: '主 Agent 技术选择' })
    assert.equal(resolved.isError, false)
    assert.equal(ledger.listGates(root, { openOnly: true }).length, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('MCP protected orchestration requires a real user decision, not only a model-supplied confirmed=true', async () => {
  const root = tempRoot()
  try {
    const noChannel = makeServer(root, goodAdapter({ calls: 0 }), { confirmUserAction: undefined })
    const call = async (server, args) => {
      const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: args } })
      return response.result
    }
    const frozen = await call(noChannel, { action: 'freeze', reason: '测试人工接管' })
    const gate = JSON.parse(frozen.content[0].text).gate
    const denied = await call(noChannel, { action: 'resume', gateId: gate.id, confirmed: true })
    assert.equal(denied.isError, true)
    assert.match(denied.content[0].text, /没有在 AgentHub 界面确认/)
    assert.equal(ledger.listGates(root, { openOnly: true }).length, 1)
    const manual = await call(noChannel, { action: 'order-manual-deliver', orderId: 'missing', description: '测试', confirmed: true })
    assert.equal(manual.isError, true)
    assert.match(manual.content[0].text, /没有在 AgentHub 界面确认/)
    const requested = []
    const rejecting = makeServer(root, goodAdapter({ calls: 0 }), { confirmUserAction: async request => { requested.push(request); return { approved: false } } })
    const rejected = await call(rejecting, { action: 'resume', gateId: gate.id, confirmed: true, reason: '模型自行填写确认' })
    assert.equal(rejected.isError, true)
    assert.equal(requested.length, 1)
    assert.equal(requested[0].action, 'resume')
    assert.match(requested[0].title, /恢复/)
    assert.equal(ledger.listGates(root, { openOnly: true }).length, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('native worker sessions are durable per AgentHub conversation and reused for later sends and reads', async () => {
  const root = tempRoot()
  const seenSends = []
  const seenReads = []
  const adapter = {
    status: async () => ({ available: true, busy: false, sessionId: 'wb-bound' }),
    read: async options => { seenReads.push(options); return { sessionId: options.workerSessionId || null, busy: false, messages: [] } },
    send: async input => {
      seenSends.push({ workerSessionId: input.workerSessionId || null, startNewWorkerConversation: input.startNewWorkerConversation === true })
      return { accepted: true, sent: true, text: 'OK', sessionId: input.workerSessionId || 'wb-bound' }
    },
  }
  try {
    const server = makeServer(root, adapter, { conversationId: 'conv-worker', workerPlatforms: ['workbuddy'] })
    const call = async (name, args) => {
      const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } })
      return response.result
    }
    const beforeBinding = await call('workbuddy_read', { limit: 2 })
    assert.equal(beforeBinding.isError, true)
    assert.match(beforeBinding.content[0].text, /还没有绑定 WorkBuddy 原生子 Agent 会话/)
    const first = await call('workbuddy_send', { text: '第一条独立会话任务' })
    assert.equal(first.isError, false)
    assert.deepEqual(seenSends[0], { workerSessionId: null, startNewWorkerConversation: true })
    const binding = ledger.workerSessionFor(root, { conversationId: 'conv-worker', platformId: 'workbuddy' })
    assert.equal(binding.sessionId, 'wb-bound')
    assert.equal(ledger.snapshot(root).workerSessions.length, 1)
    const read = await call('workbuddy_read', { limit: 2 })
    assert.equal(read.isError, false)
    assert.equal(seenReads[seenReads.length - 1].workerSessionId, 'wb-bound')
    const second = await call('workbuddy_send', { text: '第二条必须复用同一个原生会话' })
    assert.equal(second.isError, false)
    assert.deepEqual(seenSends[1], { workerSessionId: 'wb-bound', startNewWorkerConversation: false })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Doubao worker dispatch binds its own native conversation instead of adopting the currently open chat', async () => {
  const root = tempRoot()
  const seen = []
  const doubaoAdapter = { send: async input => {
    seen.push({ workerSessionId: input.workerSessionId || null, startNewWorkerConversation: input.startNewWorkerConversation === true })
    return { text: 'DOUBAO_OK', sessionId: input.workerSessionId || 'db-bound' }
  } }
  try {
    const server = makeServer(root, goodAdapter({ calls: 0 }), { conversationId: 'conv-db-worker', workerPlatforms: ['doubao'], doubaoAdapter })
    const call = async (name, args) => {
      const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } })
      return response.result
    }
    assert.equal((await call('doubao_send', { text: '豆包第一条独立会话任务' })).isError, false)
    assert.equal((await call('doubao_send', { text: '豆包第二条必须复用同一个原生会话' })).isError, false)
    assert.deepEqual(seen, [
      { workerSessionId: null, startNewWorkerConversation: true },
      { workerSessionId: 'db-bound', startNewWorkerConversation: false },
    ])
    assert.equal(ledger.workerSessionFor(root, { conversationId: 'conv-db-worker', platformId: 'doubao' }).sessionId, 'db-bound')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('stale work-order panels cannot accept or manually deliver a newer version, and old resume grants invalidate', () => {
  const root = tempRoot()
  try {
    const order = ledger.createOrder(root, { title: '版本绑定验收', taskId: 'T-0005', assignee: 'workbuddy', steps: ['执行'] })
    const oldGrant = ledger.grantSingleResume(root, { orderId: order.id, confirmed: true, actor: 'user', reason: 'v1 单次续跑' })
    ledger.submitOrderDelivery(root, order.id, { description: 'v1 交付', submittedBy: 'workbuddy' })
    ledger.reviewOrder(root, order.id, { decision: 'reject', reason: '需要重做', actor: 'user' })
    const newVersion = ledger.getOrder(root, order.id).currentVersion
    assert.equal(newVersion, 2)
    const invalidated = ledger.snapshot(root).resumeGrants.find(grant => grant.id === oldGrant.id)
    assert.equal(invalidated.status, 'invalidated')
    assert.throws(() => ledger.claimSingleResume(root, oldGrant.id, { availablePlatforms: ['workbuddy'], actor: 'main' }), /版本已变化/)
    assert.throws(() => ledger.grantSingleResume(root, { orderId: order.id, confirmed: true, actor: 'user', version: 1 }), /版本已变化/)
    const newGrant = ledger.grantSingleResume(root, { orderId: order.id, confirmed: true, actor: 'user', version: 2 })
    assert.equal(newGrant.status, 'pending')
    ledger.submitOrderDelivery(root, order.id, { description: 'v2 交付', submittedBy: 'workbuddy' })
    assert.throws(() => ledger.reviewOrder(root, order.id, { decision: 'accept', version: 1, actor: 'user' }), /旧版本只读/)
    assert.throws(() => ledger.manualDelivery(root, order.id, { confirmed: true, version: 1, actor: 'user', description: '旧面板人工投递' }), /旧版本只读/)
    const accepted = ledger.reviewOrder(root, order.id, { decision: 'accept', version: 2, actor: 'user' })
    assert.equal(accepted.status, 'accepted')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a pending dispatch left by a crash or restart can be manually verified without being sent again', () => {
  const root = tempRoot()
  try {
    const pending = ledger.beginDispatch(root, { platformId: 'workbuddy', text: '崩溃前状态不明', dedupeKey: 'pending-after-crash' })
    assert.equal(ledger.snapshot(root).dispatches.find(item => item.id === pending.id).status, 'pending')
    const verified = ledger.resolveDispatch(root, pending.id, 'not-delivered', { actor: 'user', reason: '重启后确认没有送达' })
    assert.equal(verified.status, 'failed')
    assert.equal(verified.resolution, 'not-delivered')
    const deliveredPending = ledger.beginDispatch(root, { platformId: 'workbuddy', text: '崩溃前可能已经送达', dedupeKey: 'pending-after-crash-delivered' })
    const delivered = ledger.resolveDispatch(root, deliveredPending.id, 'delivered', { actor: 'user', reason: '平台原生会话确认已有回复' })
    assert.equal(delivered.status, 'delivered')
    assert.equal(ledger.snapshot(root).dispatches.filter(item => item.id === deliveredPending.id).length, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('stop request pauses dispatch and a user-confirmed stop is bound to the execution platform and version', () => {
  const root = tempRoot()
  try {
    const order = ledger.createOrder(root, { title: '停止状态机验收', taskId: 'T-0005', assignee: 'codex', steps: ['一步'] })
    assert.throws(() => ledger.transferOrder(root, order.id, { toPlatform: 'doubao', confirmed: true, stopConfirmed: true, targetAvailable: true }), /尚未由用户在 AgentHub 确认/)
    const request = ledger.requestOrderStop(root, order.id, { actor: 'main', reason: '准备转交' })
    assert.equal(request.status, 'requested')
    assert.equal(ledger.requestOrderStop(root, order.id, { actor: 'main' }).reused, true)
    assert.match(ledger.assertOrderDispatchTarget(root, { workOrderId: order.id, workOrderVersion: 1, platformId: 'codex' }), /已请求停止当前执行平台/)
    assert.throws(() => ledger.transferOrder(root, order.id, { toPlatform: 'doubao', confirmed: true, targetAvailable: true }), /停止请求尚未由用户.*确认/)
    assert.throws(() => ledger.confirmOrderStop(root, order.id, { confirmed: false }), /明确确认/)
    const confirmed = ledger.confirmOrderStop(root, order.id, { requestId: request.id, confirmed: true, actor: 'user', note: '已在 Codex 会话核对停止' })
    assert.equal(confirmed.status, 'confirmed')
    assert.equal(confirmed.platformId, 'codex')
    assert.equal(confirmed.version, 1)
    assert.equal(confirmed.confirmedBy, 'user')
    assert.match(ledger.assertOrderDispatchTarget(root, { workOrderId: order.id, workOrderVersion: 1, platformId: 'codex' }), /已由用户确认停止/)
    assert.throws(() => ledger.confirmOrderStop(root, order.id, { requestId: request.id, confirmed: true }), /已由用户确认/)
    const moved = ledger.transferOrder(root, order.id, { toPlatform: 'doubao', stopRequestId: request.id, targetAvailable: true, confirmed: true, actor: 'main' })
    assert.equal(moved.assignee, 'doubao')
    assert.equal(moved.transfers[0].stopRequestId, request.id)
    assert.equal(moved.transfers[0].stopConfirmedBy, 'user')
    assert.equal(moved.transfers[0].stopConfirmedAt, confirmed.confirmedAt)
    assert.equal(ledger.assertOrderDispatchTarget(root, { workOrderId: order.id, workOrderVersion: 1, platformId: 'doubao' }), null)
    // The old platform's stop record does not authorize moving away from the new platform.
    assert.throws(() => ledger.transferOrder(root, order.id, { toPlatform: 'workbuddy', stopConfirmed: true, targetAvailable: true, confirmed: true }), /尚未由用户在 AgentHub 确认/)
    ledger.submitOrderDelivery(root, order.id, { description: '提交一版', submittedBy: 'doubao' })
    ledger.reviewOrder(root, order.id, { decision: 'reject', reason: '需要新版本', actor: 'main' })
    assert.equal(ledger.getOrder(root, order.id).currentVersion, 2)
    assert.throws(() => ledger.transferOrder(root, order.id, { toPlatform: 'workbuddy', stopConfirmed: true, targetAvailable: true, confirmed: true }), /尚未由用户在 AgentHub 确认/)
    const second = ledger.requestOrderStop(root, order.id, { actor: 'main', reason: '新版本重新停止' })
    assert.equal(second.version, 2)
    assert.equal(second.platformId, 'doubao')
    assert.equal(second.status, 'requested')
    // A new version must not release a platform the user already confirmed as stopped.
    const crossVersion = ledger.createOrder(root, { title: '跨版本停止保持', taskId: 'T-0005', assignee: 'codex', steps: ['一步'] })
    const crossStop = ledger.requestOrderStop(root, crossVersion.id, { actor: 'main', reason: '停止后生成新版本' })
    ledger.confirmOrderStop(root, crossVersion.id, { requestId: crossStop.id, confirmed: true, actor: 'user' })
    ledger.submitOrderDelivery(root, crossVersion.id, { description: '提交一版', submittedBy: 'codex' })
    ledger.reviewOrder(root, crossVersion.id, { decision: 'reject', reason: '需要新版本', actor: 'main' })
    assert.equal(ledger.getOrder(root, crossVersion.id).currentVersion, 2)
    assert.match(ledger.assertOrderDispatchTarget(root, { workOrderId: crossVersion.id, workOrderVersion: 2, platformId: 'codex' }), /已由用户确认停止/)
    const crossMoved = ledger.transferOrder(root, crossVersion.id, { toPlatform: 'doubao', stopRequestId: crossStop.id, targetAvailable: true, confirmed: true, actor: 'main' })
    assert.equal(crossMoved.assignee, 'doubao')
    assert.equal(crossMoved.transfers[0].stopConfirmedBy, 'user')
    assert.equal(ledger.assertOrderDispatchTarget(root, { workOrderId: crossVersion.id, workOrderVersion: 2, platformId: 'doubao' }), null)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('the protected orchestration root migrates a project ledger once and ignores later project-ledger edits', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    const created = ledger.createOrder(root, { title: '迁移前工作单', assignee: 'codex' })
    const legacyPath = path.join(root, '.agenthub', 'orchestration', 'dispatches.jsonl')
    assert.ok(fs.existsSync(legacyPath))
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    assert.ok(ledger.getOrder(root, created.id), 'the old project ledger is migrated into the protected root')
    const protectedPath = ledger.resolveLedgerPath(root)
    assert.ok(protectedPath.startsWith(override + path.sep))
    assert.ok(fs.existsSync(protectedPath))
    assert.notEqual(protectedPath, legacyPath)
    const protectedDir = path.dirname(protectedPath)
    const marker = JSON.parse(fs.readFileSync(path.join(protectedDir, 'ledger-state.json'), 'utf8'))
    assert.equal(marker.version, 1)
    assert.ok(marker.initialBytes > 0)
    assert.ok(marker.legacyArchived && fs.existsSync(path.join(protectedDir, marker.legacyArchived.file)))
    assert.equal(fs.existsSync(legacyPath), false, 'the migrated project ledger is archived and removed')
    const now = new Date().toISOString()
    fs.writeFileSync(legacyPath, JSON.stringify({ type: 'order.created', at: now, order: { id: 'forged-order', title: '伪造', status: 'open', currentVersion: 1, assignee: null, createdAt: now, updatedAt: now, versions: [] } }) + '\n')
    assert.equal(ledger.getOrder(root, 'forged-order'), null, 'later project-ledger edits must be ignored')
    assert.equal(fs.existsSync(legacyPath), false, 'a recreated project ledger is quarantined and removed')
    const moved = ledger.createOrder(root, { id: 'after-migration', title: '迁移后工作单', assignee: 'dsh' })
    assert.equal(moved.id, 'after-migration')
    assert.ok(ledger.getOrder(root, 'after-migration'))
    assert.ok(fs.readFileSync(protectedPath, 'utf8').includes('after-migration'))
    assert.equal(fs.existsSync(legacyPath), false, 'new events are written only to the protected ledger')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('a failed ledger migration is fail-closed and retries after the legacy cause is fixed', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    const created = ledger.createOrder(root, { title: '迁移失败重试', assignee: 'codex' })
    const legacyPath = path.join(root, '.agenthub', 'orchestration', 'dispatches.jsonl')
    const legacyContent = fs.readFileSync(legacyPath)
    fs.rmSync(legacyPath)
    fs.mkdirSync(legacyPath)
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    assert.throws(() => ledger.snapshot(root), /旧编排账本路径不是文件/)
    const files = fs.existsSync(override) ? fs.readdirSync(override, { recursive: true }).map(String) : []
    assert.equal(files.some(name => name.endsWith('dispatches.jsonl') || name.endsWith('ledger-state.json')), false, 'failure must not leave an empty protected ledger')
    assert.equal(files.some(name => name.endsWith('.initialize.lock')), false)
    fs.rmdirSync(legacyPath)
    fs.writeFileSync(legacyPath, legacyContent)
    assert.ok(ledger.getOrder(root, created.id), 'a later retry migrates the restored ledger')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('an empty stable target with a missing marker refuses to import a project legacy ledger', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    const created = ledger.createOrder(root, { title: '空稳定 target', assignee: 'codex' })
    const legacyPath = path.join(root, '.agenthub', 'orchestration', 'dispatches.jsonl')
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    const key = ledger.projectLedgerKey(root)
    const directory = path.join(override, key)
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, 'dispatches.jsonl'), '')
    assert.throws(() => ledger.getOrder(root, created.id), /稳定身份账本 target 存在但状态文件缺失，无法安全自动恢复（项目内存在非空旧账本）/)
    assert.equal(fs.existsSync(path.join(directory, 'ledger-state.json')), false)
    assert.ok(fs.existsSync(legacyPath), 'the project legacy is preserved for manual recovery')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})
test('an initialized protected ledger rejects missing or truncated data', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    const created = ledger.createOrder(root, { title: '受保护账本完整性', assignee: 'codex' })
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    assert.ok(ledger.getOrder(root, created.id))
    const target = ledger.resolveLedgerPath(root)
    const marker = JSON.parse(fs.readFileSync(path.join(path.dirname(target), 'ledger-state.json'), 'utf8'))
    const archive = path.join(path.dirname(target), marker.legacyArchived.file)
    fs.rmSync(target)
    assert.throws(() => ledger.snapshot(root), /受保护编排账本缺失/)
    fs.copyFileSync(archive, target)
    fs.writeFileSync(target, '')
    assert.throws(() => ledger.snapshot(root), /受保护编排账本被截断/)
    fs.copyFileSync(archive, target)
    assert.ok(ledger.getOrder(root, created.id))
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('a new process rejects a changed prefix in the protected ledger', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    ledger.createOrder(root, { title: '前缀校验', assignee: 'codex' })
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    assert.ok(ledger.snapshot(root))
    const target = ledger.resolveLedgerPath(root)
    const bytes = fs.readFileSync(target)
    bytes[0] = bytes[0] === 0x7b ? 0x5b : 0x7b
    fs.writeFileSync(target, bytes)
    const modulePath = path.join(__dirname, '..', 'src', 'electron', 'dispatch-ledger.cjs')
    const child = spawnSync(process.execPath, ['-e', 'const l=require(process.argv[1]);try{l.snapshot(process.argv[2]);process.exit(0)}catch(e){console.error(e.message);process.exit(3)}', modulePath, root], { env: { ...process.env, AGENTHUB_ORCHESTRATION_DIR: override }, encoding: 'utf8' })
    assert.equal(child.status, 3)
    assert.match(child.stderr, /受保护编排账本起始内容被修改/)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})
test('a protected ledger initialized empty rejects later truncation and garbage', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    ledger.createOrder(root, { title: '空账本初始化', assignee: 'codex' })
    const target = ledger.resolveLedgerPath(root)
    fs.writeFileSync(target, '', 'utf8')
    assert.throws(() => ledger.snapshot(root), /受保护编排账本被截断/)
    fs.writeFileSync(target, 'this is not ledger data\n', 'utf8')
    assert.throws(() => ledger.snapshot(root), /截断|损坏|起始内容被修改/)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('a migrated protected ledger rejects truncation back to its initial length', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    ledger.createOrder(root, { title: '迁移前', assignee: 'codex' })
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    ledger.createOrder(root, { title: '迁移后新增', assignee: 'codex' })
    const target = ledger.resolveLedgerPath(root)
    const marker = JSON.parse(fs.readFileSync(path.join(path.dirname(target), 'ledger-state.json'), 'utf8'))
    assert.ok(marker.expectedBytes > marker.initialBytes)
    fs.truncateSync(target, marker.initialBytes)
    assert.throws(() => ledger.snapshot(root), /受保护编排账本被截断/)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('the same process rejects later protected-ledger prefix tampering', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    ledger.createOrder(root, { title: '进程内篡改', assignee: 'codex' })
    const target = ledger.resolveLedgerPath(root)
    const bytes = fs.readFileSync(target)
    bytes[0] = bytes[0] === 0x7b ? 0x5b : 0x7b
    fs.writeFileSync(target, bytes)
    assert.throws(() => ledger.snapshot(root), /受保护编排账本起始内容被修改/)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('protected ledger read errors fail closed instead of returning an empty state', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  const originalRead = fs.readFileSync
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    ledger.createOrder(root, { title: '读取错误', assignee: 'codex' })
    const target = ledger.resolveLedgerPath(root)
    fs.readFileSync = function (file, ...args) {
      if (path.resolve(String(file)) === path.resolve(target)) {
        const error = new Error('simulated EBUSY')
        error.code = 'EBUSY'
        throw error
      }
      return originalRead.call(this, file, ...args)
    }
    assert.throws(() => ledger.snapshot(root), /无法读取受保护编排账本/)
  } finally {
    fs.readFileSync = originalRead
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('a zero-event protected ledger rejects non-empty torn garbage', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    const target = ledger.resolveLedgerPath(root)
    assert.equal(fs.statSync(target).size, 0)
    fs.writeFileSync(target, 'garbage-without-newline', 'utf8')
    assert.throws(() => ledger.snapshot(root), /受保护编排账本内容损坏/)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('two processes appending after a torn tail do not lose either event', async () => {
  const root = tempRoot()
  const override = tempRoot()
  const childDir = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    ledger.createOrder(root, { title: '并发基线', assignee: 'codex' })
    const target = ledger.resolveLedgerPath(root)
    fs.appendFileSync(target, '{"type":"order.created","order":', 'utf8')
    const modulePath = path.join(__dirname, '..', 'src', 'electron', 'dispatch-ledger.cjs')
    const childFile = path.join(childDir, 'append-child.cjs')
    fs.writeFileSync(childFile, [
      "const fs = require('node:fs')",
      "const path = require('node:path')",
      "const [modulePath, root, override, label, childDir] = process.argv.slice(2)",
      "process.env.AGENTHUB_ORCHESTRATION_DIR = override",
      "const ledger = require(modulePath)",
      "fs.writeFileSync(path.join(childDir, 'ready-' + label), '1')",
      "const other = path.join(childDir, 'ready-' + (label === 'A' ? 'B' : 'A'))",
      "const wait = Date.now() + 5000",
      "const waitArray = new Int32Array(new SharedArrayBuffer(4))",
      "while (!fs.existsSync(other) && Date.now() < wait) Atomics.wait(waitArray, 0, 0, 10)",
      "try {",
      "  const order = ledger.createOrder(root, { title: '并发-' + label, assignee: 'codex' })",
      "  process.stdout.write(JSON.stringify({ ok: true, label, id: order && order.id }) + '\\n')",
      "} catch (error) {",
      "  process.stderr.write(String(error && error.message || error) + '\\n')",
      "  process.exitCode = 1",
      "}",
    ].join('\n'), 'utf8')
    const runChild = (label) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [childFile, modulePath, root, override, label, childDir], {
        env: { ...process.env, AGENTHUB_ORCHESTRATION_DIR: override },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('error', reject)
      child.on('close', code => resolve({ code, stdout, stderr }))
    })
    const results = await Promise.all([runChild('A'), runChild('B')])
    const ids = []
    for (const result of results) {
      assert.equal(result.code, 0, result.stderr)
      const parsed = JSON.parse(result.stdout.trim().split('\n').pop())
      assert.ok(parsed.id, 'each process must get its own order id')
      ids.push(parsed.id)
    }
    const orders = ledger.snapshot(root).orders
    for (const id of ids) assert.ok(orders.some(order => order.id === id), 'both concurrent events must survive')
    assert.deepEqual(orders.map(order => order.title).sort(), ['并发-A', '并发-B', '并发基线'].sort())
    assert.equal(fs.statSync(target).size, JSON.parse(fs.readFileSync(path.join(path.dirname(target), 'ledger-state.json'), 'utf8')).expectedBytes)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
    fs.rmSync(childDir, { recursive: true, force: true })
  }
})

test('a same-volume project move reuses its protected ledger and ignores a forged legacy file', () => {
  const root = tempRoot()
  const override = tempRoot()
  const moved = path.join(path.dirname(root), path.basename(root) + '-moved-' + crypto.randomBytes(3).toString('hex'))
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    const created = ledger.createOrder(root, { title: '移动前工作单', assignee: 'codex' })
    const oldTarget = ledger.resolveLedgerPath(root)
    const markerFile = path.join(path.dirname(oldTarget), 'ledger-state.json')
    const before = JSON.parse(fs.readFileSync(markerFile, 'utf8'))
    assert.ok(before.directoryIdentity, 'a protected ledger records its trusted directory identity')
    fs.renameSync(root, moved)
    const legacyPath = path.join(moved, '.agenthub', 'orchestration', 'dispatches.jsonl')
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true })
    const now = new Date().toISOString()
    fs.writeFileSync(legacyPath, JSON.stringify({ type: 'order.created', at: now, order: { id: 'forged-after-move', title: '伪造', status: 'open', currentVersion: 1, assignee: null, createdAt: now, updatedAt: now, versions: [] } }) + '\n')
    const modulePath = path.join(__dirname, '..', 'src', 'electron', 'dispatch-ledger.cjs')
    const child = spawnSync(process.execPath, ['-e', "const l=require(process.argv[1]);const s=l.snapshot(process.argv[2]);console.log(JSON.stringify({ids:s.orders.map(o=>o.id),target:l.resolveLedgerPath(process.argv[2])}))", modulePath, moved], {
      env: { ...process.env, AGENTHUB_ORCHESTRATION_DIR: override },
      encoding: 'utf8',
    })
    assert.equal(child.status, 0, child.stderr)
    const parsed = JSON.parse(child.stdout.trim())
    assert.ok(parsed.ids.includes(created.id), 'the moved project still sees its protected ledger')
    assert.ok(!parsed.ids.includes('forged-after-move'), 'a forged legacy file must not be imported after a move')
    assert.equal(parsed.target, oldTarget)
    const after = JSON.parse(fs.readFileSync(markerFile, 'utf8'))
    assert.equal(after.projectRoot, fs.realpathSync.native(moved))
    assert.equal(after.projectKey, before.projectKey)
    assert.equal(after.directoryIdentity, before.directoryIdentity)
    assert.equal(fs.existsSync(legacyPath), false, 'the forged legacy is quarantined, not imported')
    assert.ok(ledger.getOrder(moved, created.id))
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    for (const candidate of [root, moved]) { try { fs.rmSync(candidate, { recursive: true, force: true }) } catch {} }
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('a different directory at the same path gets its own ledger', () => {
  const root = tempRoot()
  const override = tempRoot()
  const moved = path.join(path.dirname(root), path.basename(root) + '-old-' + crypto.randomBytes(3).toString('hex'))
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    const created = ledger.createOrder(root, { title: '原目录', assignee: 'codex' })
    const oldTarget = ledger.resolveLedgerPath(root)
    fs.renameSync(root, moved)
    fs.mkdirSync(root)
    assert.equal(ledger.snapshot(root).orders.length, 0, 'the new directory must not inherit the old ledger')
    const newTarget = ledger.resolveLedgerPath(root)
    assert.notEqual(newTarget, oldTarget)
    assert.equal(ledger.getOrder(root, created.id), null)
    assert.equal(fs.existsSync(oldTarget), true, 'the old project ledger stays under its own identity key')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    for (const candidate of [root, moved]) { try { fs.rmSync(candidate, { recursive: true, force: true }) } catch {} }
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('startup preparation refreshes identity on an existing marker and never creates a new ledger', () => {
  const root = tempRoot()
  const other = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    ledger.createOrder(root, { title: '身份补记', assignee: 'codex' })
    const target = ledger.resolveLedgerPath(root)
    const markerFile = path.join(path.dirname(target), 'ledger-state.json')
    const original = JSON.parse(fs.readFileSync(markerFile, 'utf8'))
    assert.ok(original.directoryIdentity)
    const originalIdentity = original.directoryIdentity
    delete original.directoryIdentity
    fs.writeFileSync(markerFile, JSON.stringify(original, null, 2) + '\n', 'utf8')
    const dirsBefore = fs.readdirSync(override).length
    assert.equal(ledger.prepareProjectLedger(root), true)
    assert.equal(JSON.parse(fs.readFileSync(markerFile, 'utf8')).directoryIdentity, originalIdentity)
    assert.equal(ledger.prepareProjectLedger(other), false)
    assert.equal(fs.readdirSync(override).length, dirsBefore, 'startup preparation must not create a new empty ledger')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(other, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('startup preparation migrates an old path-key protected ledger to the stable identity key', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    const created = ledger.createOrder(root, { title: '旧路径账本迁移', assignee: 'codex' })
    const stableTarget = ledger.resolveLedgerPath(root)
    const stableDir = path.dirname(stableTarget)
    const real = fs.realpathSync.native(root)
    const keyInput = process.platform === 'win32' ? real.toLowerCase() : real
    const oldKey = crypto.createHash('sha256').update(keyInput, 'utf8').digest('hex').slice(0, 24)
    const oldDir = path.join(override, oldKey)
    fs.renameSync(stableDir, oldDir)
    const oldMarker = path.join(oldDir, 'ledger-state.json')
    const marker = JSON.parse(fs.readFileSync(oldMarker, 'utf8'))
    const dirBirthMs = Number(fs.statSync(root, { bigint: true }).birthtimeNs / 1_000_000n)
    marker.createdAt = new Date(dirBirthMs + 1000).toISOString()
    marker.projectKey = oldKey
    delete marker.directoryIdentity
    fs.writeFileSync(oldMarker, JSON.stringify(marker, null, 2) + '\n', 'utf8')
    assert.throws(() => ledger.snapshot(root), /尚未迁移到目录身份密钥/, 'an old ledger must not be silently used or replaced')
    assert.equal(ledger.prepareProjectLedger(root), true)
    const stableKey = ledger.projectLedgerKey(root)
    const newMarkerFile = path.join(override, stableKey, 'ledger-state.json')
    const newMarker = JSON.parse(fs.readFileSync(newMarkerFile, 'utf8'))
    assert.equal(newMarker.projectKey, stableKey)
    assert.ok(newMarker.directoryIdentity)
    assert.ok(ledger.getOrder(root, created.id))
    assert.equal(fs.existsSync(oldDir), true, 'the old path-key ledger remains as a migration snapshot')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('an old path-key ledger is not inherited by a directory created at the same path later', () => {
  const root = tempRoot()
  const override = tempRoot()
  const oldDirProject = path.join(path.dirname(root), path.basename(root) + '-before-reuse-' + crypto.randomBytes(3).toString('hex'))
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    const created = ledger.createOrder(root, { title: '旧账本', assignee: 'codex' })
    const stableTarget = ledger.resolveLedgerPath(root)
    const stableDir = path.dirname(stableTarget)
    const real = fs.realpathSync.native(root)
    const keyInput = process.platform === 'win32' ? real.toLowerCase() : real
    const oldKey = crypto.createHash('sha256').update(keyInput, 'utf8').digest('hex').slice(0, 24)
    const oldDir = path.join(override, oldKey)
    fs.renameSync(stableDir, oldDir)
    const oldMarker = path.join(oldDir, 'ledger-state.json')
    const marker = JSON.parse(fs.readFileSync(oldMarker, 'utf8'))
    marker.createdAt = '2020-01-01T00:00:00.000Z'
    marker.projectKey = oldKey
    delete marker.directoryIdentity
    fs.writeFileSync(oldMarker, JSON.stringify(marker, null, 2) + '\n', 'utf8')
    fs.renameSync(root, oldDirProject)
    fs.mkdirSync(root)
    // Simulate an old version refreshing the marker file's filesystem birth time.
    const refreshedMarker = oldMarker + '.refresh'
    fs.copyFileSync(oldMarker, refreshedMarker)
    fs.renameSync(refreshedMarker, oldMarker)
    assert.equal(ledger.prepareProjectLedger(root), false, 'the reused path is not migrated from the old path-key ledger')
    assert.equal(ledger.getOrder(root, created.id), null)
    assert.equal(ledger.snapshot(root).orders.length, 0)
    assert.equal(fs.existsSync(oldDir), true, 'the old path-key ledger remains untouched for manual recovery')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    for (const candidate of [root, oldDirProject]) { try { fs.rmSync(candidate, { recursive: true, force: true }) } catch {} }
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('an old path-key ledger with a missing or corrupt marker fails closed', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    const created = ledger.createOrder(root, { title: '旧路径异常', assignee: 'codex' })
    const stableTarget = ledger.resolveLedgerPath(root)
    const stableDir = path.dirname(stableTarget)
    const real = fs.realpathSync.native(root)
    const keyInput = process.platform === 'win32' ? real.toLowerCase() : real
    const oldKey = crypto.createHash('sha256').update(keyInput, 'utf8').digest('hex').slice(0, 24)
    const oldDir = path.join(override, oldKey)
    fs.renameSync(stableDir, oldDir)
    const markerFile = path.join(oldDir, 'ledger-state.json')
    const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'))
    marker.projectKey = oldKey
    delete marker.directoryIdentity
    fs.writeFileSync(markerFile, JSON.stringify(marker, null, 2) + '\n', 'utf8')
    fs.rmSync(markerFile)
    assert.throws(() => ledger.prepareProjectLedger(root), /旧路径受保护编排账本异常，拒绝自动迁移/)
    assert.throws(() => ledger.snapshot(root), /旧路径受保护编排账本异常，拒绝自动迁移/)
    assert.equal(fs.existsSync(path.join(override, ledger.projectLedgerKey(root))), false, 'no new stable ledger may be created while the old state is unreadable')
    fs.writeFileSync(markerFile, '{broken', 'utf8')
    assert.throws(() => ledger.prepareProjectLedger(root), /旧路径受保护编排账本异常，拒绝自动迁移/)
    assert.throws(() => ledger.snapshot(root), /旧路径受保护编排账本异常，拒绝自动迁移/)
    assert.ok(fs.existsSync(path.join(oldDir, 'dispatches.jsonl')), 'the original old ledger is preserved for recovery')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('a stable target is recovered from its own data, not overwritten by an old path snapshot', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    ledger.createOrder(root, { title: '迁移前', assignee: 'codex' })
    const stableTarget = ledger.resolveLedgerPath(root)
    const stableDir = path.dirname(stableTarget)
    const real = fs.realpathSync.native(root)
    const keyInput = process.platform === 'win32' ? real.toLowerCase() : real
    const oldKey = crypto.createHash('sha256').update(keyInput, 'utf8').digest('hex').slice(0, 24)
    const oldDir = path.join(override, oldKey)
    fs.cpSync(stableDir, oldDir, { recursive: true })
    const oldMarkerFile = path.join(oldDir, 'ledger-state.json')
    const oldMarker = JSON.parse(fs.readFileSync(oldMarkerFile, 'utf8'))
    oldMarker.projectKey = oldKey
    delete oldMarker.directoryIdentity
    fs.writeFileSync(oldMarkerFile, JSON.stringify(oldMarker, null, 2) + '\n', 'utf8')
    ledger.createOrder(root, { title: '迁移后新增', assignee: 'codex' })
    const stableMarkerFile = path.join(stableDir, 'ledger-state.json')
    fs.rmSync(stableMarkerFile)
    const forgedLegacy = path.join(root, '.agenthub', 'orchestration', 'dispatches.jsonl')
    fs.mkdirSync(path.dirname(forgedLegacy), { recursive: true })
    const forgedAt = new Date().toISOString()
    fs.writeFileSync(forgedLegacy, JSON.stringify({ type: 'order.created', at: forgedAt, order: { id: 'forged-stable-recovery', title: '伪造恢复', status: 'open', currentVersion: 1, assignee: null, createdAt: forgedAt, updatedAt: forgedAt, versions: [] } }) + '\n')
    const modulePath = path.join(__dirname, '..', 'src', 'electron', 'dispatch-ledger.cjs')
    const child = spawnSync(process.execPath, ['-e', "const l=require(process.argv[1]);const ok=l.prepareProjectLedger(process.argv[2]);const s=l.snapshot(process.argv[2]);console.log(JSON.stringify({ok,titles:s.orders.map(o=>o.title)}))", modulePath, root], {
      env: { ...process.env, AGENTHUB_ORCHESTRATION_DIR: override },
      encoding: 'utf8',
    })
    assert.equal(child.status, 0, child.stderr)
    const parsed = JSON.parse(child.stdout.trim())
    assert.equal(parsed.ok, true)
    assert.deepEqual(parsed.titles.sort(), ['迁移前', '迁移后新增'].sort(), 'the stable target keeps post-migration events')
    assert.ok(!parsed.titles.includes('伪造恢复'), 'a forged project legacy file must not be imported during marker recovery')
    assert.ok(fs.existsSync(stableMarkerFile), 'the marker is rebuilt from the stable target')
    assert.ok(fs.existsSync(oldDir), 'the old path snapshot is left untouched')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('a temporary directory-identity failure does not switch an existing stable ledger to a path key', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  const originalStat = fs.statSync
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    const created = ledger.createOrder(root, { title: '身份读取失败', assignee: 'codex' })
    const stableTarget = ledger.resolveLedgerPath(root)
    const real = fs.realpathSync.native(root)
    const keyInput = process.platform === 'win32' ? real.toLowerCase() : real
    const pathKey = crypto.createHash('sha256').update(keyInput, 'utf8').digest('hex').slice(0, 24)
    fs.statSync = function (targetPath, options) {
      if (path.resolve(String(targetPath)) === path.resolve(real) && options && options.bigint) {
        const error = new Error('simulated directory identity read failure')
        error.code = 'EACCES'
        throw error
      }
      return originalStat.apply(this, arguments)
    }
    assert.throws(() => ledger.snapshot(root), /无法读取当前项目目录身份，拒绝使用受保护编排账本/)
    assert.equal(fs.existsSync(path.join(override, pathKey)), false, 'no second path-key ledger may be created')
    fs.statSync = originalStat
    assert.ok(ledger.getOrder(root, created.id))
    assert.ok(fs.existsSync(stableTarget))
  } finally {
    fs.statSync = originalStat
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('a whitespace-only stable target still detects a moved snapshot with events', () => {
  const root = tempRoot()
  const override = tempRoot()
  const moved = path.join(path.dirname(root), path.basename(root) + '-moved-' + crypto.randomBytes(3).toString('hex'))
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    ledger.createOrder(root, { title: '快照工作单', assignee: 'codex' })
    const stableTarget = ledger.resolveLedgerPath(root)
    const stableDir = path.dirname(stableTarget)
    const stableKey = path.dirname(stableTarget).split(path.sep).pop()
    const real = fs.realpathSync.native(root)
    const keyInput = process.platform === 'win32' ? real.toLowerCase() : real
    const oldPathKey = crypto.createHash('sha256').update(keyInput, 'utf8').digest('hex').slice(0, 24)
    const snapshotDir = path.join(override, oldPathKey)
    fs.cpSync(stableDir, snapshotDir, { recursive: true })
    const snapshotMarker = path.join(snapshotDir, 'ledger-state.json')
    const snapshot = JSON.parse(fs.readFileSync(snapshotMarker, 'utf8'))
    snapshot.projectKey = oldPathKey
    fs.writeFileSync(snapshotMarker, JSON.stringify(snapshot, null, 2) + '\n', 'utf8')
    fs.renameSync(root, moved)
    fs.writeFileSync(stableTarget, '\n\n', 'utf8')
    fs.rmSync(path.join(stableDir, 'ledger-state.json'))
    assert.throws(() => ledger.prepareProjectLedger(moved), /存在同一目录身份的非空账本快照/, 'semantic emptiness must still look for old identity snapshots')
    fs.writeFileSync(snapshotMarker, '{broken', 'utf8')
    assert.throws(() => ledger.prepareProjectLedger(moved), /存在同一目录身份的非空账本快照/, 'a corrupt snapshot marker must not hide snapshot events')
    fs.rmSync(snapshotMarker)
    assert.throws(() => ledger.prepareProjectLedger(moved), /存在同一目录身份的非空账本快照/, 'a missing snapshot marker must not hide snapshot events')
    assert.equal(fs.existsSync(path.join(stableDir, 'ledger-state.json')), false)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    for (const candidate of [root, moved]) { try { fs.rmSync(candidate, { recursive: true, force: true }) } catch {} }
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('the Electron main process supplies the protected orchestration root', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'electron', 'main.cjs'), 'utf8')
  assert.match(main, /process\.env\.AGENTHUB_ORCHESTRATION_DIR = path\.join\(app\.getPath\('userData'\), 'orchestration'\)/)
  assert.match(main, /dispatchLedger\.prepareProjectLedger\(project\.root\)/)
  const rememberedAt = main.indexOf('const remembered = readActiveProject(path.join(app.getPath(\'userData\'), \'active-project.json\'))')
  const prepareAt = main.indexOf('dispatchLedger.prepareProjectLedger(project.root)')
  assert.ok(rememberedAt > 0 && prepareAt > rememberedAt, 'the remembered project root must be set before startup ledger migration')
})

test('stop and transfer mutations are serialized by the ledger lock', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'electron', 'dispatch-ledger.cjs'), 'utf8').replace(/\r\n/g, '\n')
  for (const name of ['requestOrderStop', 'confirmOrderStop', 'cancelOrderStop', 'transferOrder']) {
    const wrapper = 'function ' + name + '(projectRoot, orderId, input = {}) {\n  return withLedgerLock(projectRoot, () => ' + name + 'Unlocked(projectRoot, orderId, input))'
    assert.ok(source.includes(wrapper), name + ' must serialize with the ledger lock')
  }
})
test('task detail stop state is scoped to the current transfer epoch', () => {
  const panel = fs.readFileSync(path.join(__dirname, '..', 'src', 'desktop', 'src', 'components', 'MvpTaskPanel.tsx'), 'utf8')
  const types = fs.readFileSync(path.join(__dirname, '..', 'src', 'shared', 'desktop.ts'), 'utf8')
  assert.match(panel, /item\.platformId === order\.assignee/)
  assert.match(panel, /item\.epoch/)
  assert.match(panel, /order\.transfers \? order\.transfers\.length : 0/)
  assert.match(types, /epoch\?: number/)
  assert.match(types, /transfers\?: DesktopOrderTransfer\[\]/)
  assert.match(panel, /最近转交：/)
  assert.match(panel, /latestTransfer/)
  assert.match(panel, /仅本工作单/)
})
test('stop confirmations are scoped to the current scheduling epoch and are not revived after transferring away and back', () => {
  const root = tempRoot()
  try {
    const order = ledger.createOrder(root, { title: '回环转交', taskId: 'T-0005', assignee: 'codex', steps: ['一步'] })
    const firstStop = ledger.requestOrderStop(root, order.id, { actor: 'main', reason: '第一次停止' })
    assert.equal(firstStop.epoch, 0)
    ledger.confirmOrderStop(root, order.id, { requestId: firstStop.id, confirmed: true, actor: 'user' })
    const toWorkBuddy = ledger.transferOrder(root, order.id, { toPlatform: 'workbuddy', stopRequestId: firstStop.id, targetAvailable: true, confirmed: true, actor: 'main' })
    assert.equal(toWorkBuddy.assignee, 'workbuddy')
    assert.equal(ledger.assertOrderDispatchTarget(root, { workOrderId: order.id, workOrderVersion: 1, platformId: 'workbuddy' }), null)
    const secondStop = ledger.requestOrderStop(root, order.id, { actor: 'main', reason: '第二次停止' })
    assert.equal(secondStop.epoch, 1)
    ledger.confirmOrderStop(root, order.id, { requestId: secondStop.id, confirmed: true, actor: 'user' })
    const backToCodex = ledger.transferOrder(root, order.id, { toPlatform: 'codex', stopRequestId: secondStop.id, targetAvailable: true, confirmed: true, actor: 'main' })
    assert.equal(backToCodex.assignee, 'codex')
    assert.equal(backToCodex.transfers.length, 2)
    assert.equal(ledger.assertOrderDispatchTarget(root, { workOrderId: order.id, workOrderVersion: 1, platformId: 'codex' }), null, 'the earlier Codex stop must not revive after returning to Codex')
    assert.throws(() => ledger.transferOrder(root, order.id, { toPlatform: 'workbuddy', stopConfirmed: true, targetAvailable: true, confirmed: true }), /尚未由用户在 AgentHub 确认/)
    const thirdStop = ledger.requestOrderStop(root, order.id, { actor: 'main', reason: '当前轮次重新停止' })
    assert.equal(thirdStop.epoch, 2)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
test('MCP stop confirmation requires an AgentHub user decision instead of the model flag alone', async () => {
  const root = tempRoot()
  try {
    const order = ledger.createOrder(root, { title: '用户确认停止', taskId: 'T-0005', assignee: 'codex', steps: ['一步'] })
    const request = ledger.requestOrderStop(root, order.id, { actor: 'main', reason: '模型请求停止' })
    const noChannel = createWorkBuddyMcpServer({ adapter: goodAdapter({ calls: 0 }), projectRoot: root, duplicateWindowMs: 600000, getQuota: okQuota, listQuotas: async () => ({ platforms: [] }), workerPlatforms: ['codex', 'doubao'], confirmUserAction: null })
    const rpc = async (server, args) => {
      const response = await server.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: args } })
      return response.result
    }
    const denied = await rpc(noChannel, { action: 'order-stop-confirm', orderId: order.id, confirmed: true })
    assert.equal(denied.isError, true)
    assert.match(denied.content[0].text, /没有在 AgentHub 界面确认/)
    assert.equal(ledger.getOrder(root, order.id).stopRequests[0].status, 'requested')
    const legacy = await rpc(noChannel, { action: 'order-transfer', orderId: order.id, toPlatform: 'doubao', confirmed: true, stopConfirmed: true })
    assert.equal(legacy.isError, true)
    assert.match(legacy.content[0].text, /必须先由用户在 AgentHub 确认|停止请求尚未由用户.*确认/)
    const approving = makeServer(root, goodAdapter({ calls: 0 }), { workerPlatforms: ['codex', 'doubao'], targetAvailability: async () => true })
    const approved = await rpc(approving, { action: 'order-stop-confirm', orderId: order.id, requestId: request.id, confirmed: true, reason: '已核对 Codex 已停止' })
    assert.equal(approved.isError, false)
    const stop = JSON.parse(approved.content[0].text).stop
    assert.equal(stop.status, 'confirmed')
    assert.equal(stop.confirmedBy, 'user')
    assert.equal(stop.confirmationNote, '已核对 Codex 已停止')
    const deniedCancel = await rpc(noChannel, { action: 'order-stop-cancel', orderId: order.id, confirmed: true })
    assert.equal(deniedCancel.isError, true)
    assert.match(deniedCancel.content[0].text, /没有在 AgentHub 界面确认/)
    assert.equal(ledger.getOrder(root, order.id).stopRequests[0].status, 'confirmed')
    const cancelled = await rpc(approving, { action: 'order-stop-cancel', orderId: order.id, requestId: request.id, confirmed: true, reason: '核对后无需转交' })
    assert.equal(cancelled.isError, false)
    assert.equal(JSON.parse(cancelled.content[0].text).stop.status, 'cancelled')
    assert.equal(ledger.getOrder(root, order.id).stopRequests[0].status, 'cancelled')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('an archive-only stable directory is not deleted during migration', () => {
  const root = tempRoot()
  const override = tempRoot()
  const previous = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = override
    ledger.createOrder(root, { title: '归档保护测试', assignee: 'codex' })
    const stableTarget = ledger.resolveLedgerPath(root)
    const stableDir = path.dirname(stableTarget)
    const real = fs.realpathSync.native(root)
    const keyInput = process.platform === 'win32' ? real.toLowerCase() : real
    const oldKey = crypto.createHash('sha256').update(keyInput, 'utf8').digest('hex').slice(0, 24)
    const oldDir = path.join(override, oldKey)
    fs.cpSync(stableDir, oldDir, { recursive: true })
    const oldMarkerFile = path.join(oldDir, 'ledger-state.json')
    const oldMarker = JSON.parse(fs.readFileSync(oldMarkerFile, 'utf8'))
    oldMarker.projectKey = oldKey
    delete oldMarker.directoryIdentity
    oldMarker.createdAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    fs.writeFileSync(oldMarkerFile, JSON.stringify(oldMarker, null, 2) + '\n', 'utf8')
    const archiveDir = path.join(stableDir, 'archive')
    fs.mkdirSync(archiveDir, { recursive: true })
    const archivedFile = path.join(archiveDir, 'legacy-only-record.jsonl')
    fs.writeFileSync(archivedFile, '{"type":"order.created","title":"仅存归档"}', 'utf8')
    fs.rmSync(path.join(stableDir, 'ledger-state.json'))
    fs.rmSync(stableTarget)
    assert.throws(() => ledger.prepareProjectLedger(root), /仍包含：archive；拒绝自动迁移覆盖/)
    assert.ok(fs.existsSync(archivedFile), 'the archive-only record must survive the failed migration')
    assert.ok(!fs.existsSync(path.join(stableDir, 'ledger-state.json')), 'no new empty marker may be written')
    assert.ok(!fs.existsSync(stableTarget), 'no empty target may be created')
    assert.ok(fs.existsSync(oldDir), 'the old path-key snapshot is left untouched')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR
    else process.env.AGENTHUB_ORCHESTRATION_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(override, { recursive: true, force: true })
  }
})

test('findAutoReconciledDelivery hands off only auto-reconciled, un-notified, fresh results', () => {
  const root = tempRoot()
  const now = Date.now()
  const conv = 'conv-handoff'
  const sid = 'wb-handoff'
  try {
    ledger.bindWorkerSession(root, { conversationId: conv, platformId: 'workbuddy', sessionId: sid, projectId: 'p', actor: 'adapter:workbuddy' })
    // 1. Auto-reconciled delivery: delivered with a reply, terminalSource
    // 'auto-readback', NO receiptId.
    const auto = ledger.beginDispatch(root, { platformId: 'workbuddy', conversationId: conv, projectId: 'p', text: '自动对账任务' })
    ledger.markDispatchSent(root, auto.id, { at: new Date(now - 5000).toISOString(), sessionId: sid })
    ledger.finishDispatch(root, auto.id, { status: 'delivered', sessionId: sid, responseExcerpt: '自动对账的最终答复', terminalSource: 'auto-readback', at: new Date(now).toISOString() })
    const found = ledger.findAutoReconciledDelivery(root, { conversationId: conv, platformId: 'workbuddy', sessionId: sid, nowMs: now, notifiedIds: new Set() })
    assert.ok(found, 'an auto-reconciled delivered dispatch must be found')
    assert.equal(found.id, auto.id)
    assert.equal(found.responseExcerpt, '自动对账的最终答复')
    const notified = ledger.findAutoReconciledDelivery(root, { conversationId: conv, platformId: 'workbuddy', sessionId: sid, nowMs: now, notifiedIds: new Set([auto.id]) })
    assert.equal(notified, null, 'an already-notified dispatch must be excluded')
    // 2. Synchronous success carries a receiptId and no auto-readback marker
    // -> excluded. Exclude the auto dispatch too so the synchronous one is the
    // only remaining candidate.
    const sync = ledger.beginDispatch(root, { platformId: 'workbuddy', conversationId: conv, projectId: 'p', text: '同步成功任务' })
    ledger.markDispatchSent(root, sync.id, { at: new Date(now - 5000).toISOString(), sessionId: sid })
    ledger.auditExternalReceipt(root, { dispatchId: sync.id, outcome: 'delivered', sessionId: sid, message: '同步成功的答复', source: 'workbuddy:adapter', actor: 'adapter:workbuddy', at: new Date(now).toISOString() })
    const syncFound = ledger.findAutoReconciledDelivery(root, { conversationId: conv, platformId: 'workbuddy', sessionId: sid, nowMs: now, notifiedIds: new Set([auto.id]) })
    assert.equal(syncFound, null, 'a synchronous success with a receiptId must not be re-notified')
    // 3. Stale auto-reconciled delivery outside the window -> excluded.
    const stale = ledger.beginDispatch(root, { platformId: 'workbuddy', conversationId: conv, projectId: 'p', text: '旧单任务' })
    ledger.markDispatchSent(root, stale.id, { at: new Date(now - 60 * 60 * 1000).toISOString(), sessionId: sid })
    ledger.finishDispatch(root, stale.id, { status: 'delivered', sessionId: sid, responseExcerpt: '旧单答复', terminalSource: 'auto-readback', at: new Date(now - 59 * 60 * 1000).toISOString() })
    const staleFound = ledger.findAutoReconciledDelivery(root, { conversationId: conv, platformId: 'workbuddy', sessionId: sid, nowMs: now, notifiedIds: new Set([auto.id]) })
    assert.equal(staleFound, null, 'a stale auto-reconciled delivery must be excluded')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a timeout that recorded a running/uncertain receipt, then reconciled, is still handed off exactly once', () => {
  const root = tempRoot()
  const now = Date.now()
  const conv = 'conv-timeout'
  const sid = 'wb-timeout'
  try {
    ledger.bindWorkerSession(root, { conversationId: conv, platformId: 'workbuddy', sessionId: sid, projectId: 'p', actor: 'adapter:workbuddy' })
    const dsp = ledger.beginDispatch(root, { platformId: 'workbuddy', conversationId: conv, projectId: 'p', text: '超时后对账任务' })
    ledger.markDispatchSent(root, dsp.id, { at: new Date(now - 60000).toISOString(), sessionId: sid })
    // The timeout path records a running receipt: this used to stamp a
    // receiptId that later hid a genuine late delivery.
    ledger.auditExternalReceipt(root, { dispatchId: dsp.id, outcome: 'running', sessionId: sid, message: '仍在运行', source: 'workbuddy:adapter', actor: 'adapter:workbuddy', at: new Date(now - 30000).toISOString() })
    // The MCP worker's tracking later reconciles the final reply: delivered,
    // terminalSource auto-readback, and crucially still carrying the earlier
    // receiptId.
    ledger.finishDispatch(root, dsp.id, { status: 'delivered', sessionId: sid, responseExcerpt: '超时后最终答复', terminalSource: 'auto-readback', at: new Date(now).toISOString() })
    const after = ledger.snapshot(root).dispatches.find(item => item.id === dsp.id)
    assert.equal(after.status, 'delivered')
    assert.equal(after.terminalSource, 'auto-readback')
    assert.ok(after.receiptId, 'the earlier running receipt must still be present, proving the hand-off no longer keys on !receiptId')
    const found = ledger.findAutoReconciledDelivery(root, { conversationId: conv, platformId: 'workbuddy', sessionId: sid, nowMs: now, notifiedIds: new Set() })
    assert.ok(found, 'a timeout-then-reconciled delivery must be found despite the earlier receiptId')
    assert.equal(found.id, dsp.id)
    const second = ledger.findAutoReconciledDelivery(root, { conversationId: conv, platformId: 'workbuddy', sessionId: sid, nowMs: now, notifiedIds: new Set([dsp.id]) })
    assert.equal(second, null, 'it must not be handed off a second time once notified')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('manual delivery and unmarked legacy finished records are never handed off', () => {
  const root = tempRoot()
  const now = Date.now()
  const conv = 'conv-manual'
  const sid = 'wb-manual'
  try {
    ledger.bindWorkerSession(root, { conversationId: conv, platformId: 'workbuddy', sessionId: sid, projectId: 'p', actor: 'adapter:workbuddy' })
    // 4. Manual delivery / legacy finished record: delivered with a reply but
    // no 'auto-readback' marker and no receiptId -> must be excluded.
    const manual = ledger.beginDispatch(root, { platformId: 'workbuddy', conversationId: conv, projectId: 'p', text: '人工/旧完成单' })
    ledger.markDispatchSent(root, manual.id, { at: new Date(now - 5000).toISOString(), sessionId: sid })
    ledger.finishDispatch(root, manual.id, { status: 'delivered', sessionId: sid, responseExcerpt: '人工或旧记录的答复', at: new Date(now).toISOString() })
    const found = ledger.findAutoReconciledDelivery(root, { conversationId: conv, platformId: 'workbuddy', sessionId: sid, nowMs: now, notifiedIds: new Set() })
    assert.equal(found, null, 'a delivered record without the auto-readback marker must not be mistaken for auto reconciliation')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('resume-grant and order-manual-deliver lock the version and reject when it changes during confirmation', async () => {
  const root = tempRoot()
  try {
    // A confirmation channel that revises the work order to v2 BEFORE approving,
    // simulating the user (or another process) rejecting to a new version while
    // the resume/manual-deliver dialog is still open.
    const reviseDuringConfirm = (orderId) => {
      ledger.submitOrderDelivery(root, orderId, { description: 'v1 交付', submittedBy: 'workbuddy' })
      ledger.reviewOrder(root, orderId, { decision: 'reject', reason: '确认前退回出新版本', actor: 'user' })
      return { approved: true }
    }
    // resume-grant: the version shown in the dialog (v1) must not silently land
    // on v2 once the order is revised while waiting.
    ledger.createOrder(root, { id: 'WO-versioned', title: '版本锁定', taskId: 'T-0005', assignee: 'workbuddy', steps: ['一步'] })
    const resumeServer = makeServer(root, goodAdapter({ calls: 0 }), {
      confirmUserAction: async () => reviseDuringConfirm('WO-versioned'),
    })
    const resumeCall = async (args) => {
      const response = await resumeServer.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: args } })
      return response.result
    }
    const resumeResult = await resumeCall({ action: 'resume-grant', orderId: 'WO-versioned', confirmed: true })
    assert.equal(resumeResult.isError, true, 'a resume grant whose version changed during confirmation must be rejected')
    assert.match(resumeResult.content[0].text, /版本|不一致|已变化/)

    // order-manual-deliver: same protection — the version locked in the dialog
    // must not land on the revised version.
    ledger.createOrder(root, { id: 'WO-manual', title: '人工投递版本', taskId: 'T-0005', assignee: 'workbuddy', steps: ['一步'] })
    const manualServer = makeServer(root, goodAdapter({ calls: 0 }), {
      confirmUserAction: async () => reviseDuringConfirm('WO-manual'),
    })
    const manualCall = async (args) => {
      const response = await manualServer.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: args } })
      return response.result
    }
    const manualResult = await manualCall({ action: 'order-manual-deliver', orderId: 'WO-manual', description: '人工完成', confirmed: true })
    assert.equal(manualResult.isError, true, 'a manual delivery whose version changed during confirmation must be rejected')
    assert.match(manualResult.content[0].text, /版本|不一致|旧版本/)

    // A manual delivery that omits the version must still lock to the current
    // version and, when the version does NOT change, succeed on that version.
    ledger.createOrder(root, { id: 'WO-stable', title: '稳定人工投递', taskId: 'T-0005', assignee: 'workbuddy', steps: ['一步'] })
    const stableServer = makeServer(root, goodAdapter({ calls: 0 }))
    const stableCall = async (args) => {
      const response = await stableServer.handleMessage({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'agenthub_orchestration', arguments: args } })
      return response.result
    }
    const stableResult = await stableCall({ action: 'order-manual-deliver', orderId: 'WO-stable', description: '人工完成', confirmed: true })
    assert.equal(stableResult.isError, false)
    assert.equal(JSON.parse(stableResult.content[0].text).order.currentVersion, 1)
    assert.equal(ledger.getOrder(root, 'WO-stable').versions[0].deliveries.length, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('beginDispatchGuarded re-checks stop, freeze and duplicate inside the ledger lock', () => {
  const root = tempRoot()
  try {
    // Stop: a confirmed stop for the current platform must block registration.
    const stopped = ledger.createOrder(root, { id: 'WO-stop', title: '停止阻断', taskId: 'T-0005', assignee: 'workbuddy', steps: ['一步'] })
    ledger.requestOrderStop(root, 'WO-stop', { actor: 'user' })
    assert.throws(() => ledger.beginDispatchGuarded(root, { platformId: 'workbuddy', workOrderId: 'WO-stop', workOrderVersion: 1, stepId: 'step-1', text: '不应派发' }), /停止/)

    // Freeze: an open freeze gate must block registration.
    const frozen = ledger.createOrder(root, { id: 'WO-frozen', title: '冻结阻断', taskId: 'T-0005', assignee: 'workbuddy', steps: ['一步'] })
    const gate = ledger.createGate(root, { kind: 'freeze', workOrderId: 'WO-frozen', question: '暂停' })
    assert.throws(() => ledger.beginDispatchGuarded(root, { platformId: 'workbuddy', workOrderId: 'WO-frozen', workOrderVersion: 1, stepId: 'step-1', text: '不应派发' }), /决策门/)
    ledger.resolveGate(root, gate.id, 'resumed', { actor: 'user', confirmed: true })

    // Duplicate: the same dedupe key already registered must block a second
    // registration, even when the caller checked outside the lock.
    const order = ledger.createOrder(root, { id: 'WO-dup', title: '重复阻断', taskId: 'T-0005', assignee: 'workbuddy', steps: ['一步'] })
    const first = ledger.beginDispatchGuarded(root, { platformId: 'workbuddy', workOrderId: 'WO-dup', workOrderVersion: 1, stepId: 'step-1', text: '同一任务', dedupeKey: 'dup-key-1' })
    assert.ok(first.id)
    assert.throws(() => ledger.beginDispatchGuarded(root, { platformId: 'workbuddy', workOrderId: 'WO-dup', workOrderVersion: 1, stepId: 'step-1', text: '同一任务', dedupeKey: 'dup-key-1' }), /相同派发键已有记录/)
    // A plain beginDispatch still records (it is the low-level path); the guard
    // is what the MCP server must use. Confirm the guard is idempotent-safe.
    assert.equal(ledger.snapshot(root).dispatches.filter(d => d.dedupeKey === 'dup-key-1').length, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a stop recorded between a lock-free check and registration is still rejected by the guarded registration', () => {
  const root = tempRoot()
  try {
    const order = ledger.createOrder(root, { id: 'WO-race', title: '交错', taskId: 'T-0005', assignee: 'workbuddy', steps: ['一步'] })
    // Simulate the interleaving: the caller would have checked the stop gate
    // (assertOrderDispatchTarget) BEFORE the other process recorded a stop, then
    // calls beginDispatchGuarded. The guard must re-read and reject.
    const preCheck = ledger.assertOrderDispatchTarget(root, { workOrderId: 'WO-race', workOrderVersion: 1, platformId: 'workbuddy', stepId: 'step-1' })
    assert.equal(preCheck, null, 'before the stop, dispatch looks allowed')
    // Another process records a stop in between.
    ledger.requestOrderStop(root, 'WO-race', { actor: 'user' })
    // The guarded registration must now reject, closing the race window.
    assert.throws(() => ledger.beginDispatchGuarded(root, { platformId: 'workbuddy', workOrderId: 'WO-race', workOrderVersion: 1, stepId: 'step-1', text: '竞态任务' }), /停止/)
    assert.equal(ledger.snapshot(root).dispatches.length, 0, 'no pending dispatch may survive the interleaved stop')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- LEDGER-LOCK-ATOMIC-1230: business checks and event append share one lock ---

test('freeze/gate creation waits on the shared business lock and never slips in beside a locked dispatch', () => {
  const root = tempRoot()
  try {
    const lockFile = ledger.resolveLedgerPath(root) + '.lock'
    fs.mkdirSync(path.dirname(lockFile), { recursive: true })
    fs.writeFileSync(lockFile, 'held-by-another-process', 'utf8')
    const started = Date.now()
    assert.throws(() => ledger.createGate(root, { kind: 'freeze', question: '冻结测试' }), /编排账本正被另一个操作占用/)
    assert.ok(Date.now() - started >= 1500, 'gate creation must wait for the shared business lock')
    assert.equal(ledger.listGates(root).length, 0, 'no gate may be appended while another process holds the business lock')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('beginDispatchGuarded re-checks the short duplicate window inside the lock even for a terminal record', () => {
  const root = tempRoot()
  try {
    const at = '2026-12-30T00:00:00.000Z'
    const record = { at, platformId: 'workbuddy', conversationId: 'conv-plain', projectId: 'p-plain', text: '普通请求', duplicateWindowMs: 600000 }
    const first = ledger.beginDispatchGuarded(root, record)
    assert.ok(first.id)
    ledger.finishDispatch(root, first.id, { status: 'delivered', at, responseExcerpt: 'ok' })
    assert.equal(ledger.snapshot(root).dispatches.length, 1)
    assert.throws(() => ledger.beginDispatchGuarded(root, { ...record, at: '2026-12-30T00:00:01.000Z' }), /相同派发键已有记录/, 'a recent terminal record must block an ordinary duplicate inside the lock')
    const again = ledger.beginDispatchGuarded(root, { ...record, at: '2026-12-30T00:10:01.000Z' })
    assert.ok(again.id, 'a terminal record older than the duplicate window may be dispatched again')
    assert.equal(ledger.snapshot(root).dispatches.length, 2)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a late delivery event for an old version is kept as audit but never flips the current work-order status', () => {
  const root = tempRoot()
  try {
    const order = ledger.createOrder(root, { title: '版本守卫', steps: ['步骤一'] })
    ledger.submitOrderDelivery(root, order.id, { description: 'v1 交付', submittedBy: 'codex' })
    ledger.reviewOrder(root, order.id, { decision: 'reject', reason: '需要重做', actor: 'lead' })
    const rejected = ledger.getOrder(root, order.id)
    assert.equal(rejected.currentVersion, 2)
    assert.equal(rejected.status, 'open')
    const lateAt = new Date().toISOString()
    const late = { type: 'order.delivery', at: lateAt, orderId: order.id, version: 1, delivery: { id: 'del_late_v1', description: '迟到的旧版交付', artifacts: [], dispatchId: null, submittedBy: 'codex', at: lateAt } }
    fs.appendFileSync(ledger.resolveLedgerPath(root), JSON.stringify(late) + '\n', 'utf8')
    const after = ledger.getOrder(root, order.id)
    assert.equal(after.currentVersion, 2)
    assert.equal(after.status, rejected.status, 'a late old-version delivery must not change the current work-order status')
    assert.equal(after.versions.find(version => version.version === 1).deliveries.some(delivery => delivery.id === 'del_late_v1'), true, 'the late delivery stays on the old version as audit history')
    assert.equal(after.versions.find(version => version.version === 2).status, 'open', 'the current version must not become submitted')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- TASK-SCOPE-RETRY-1230: task freeze follows the work order; retries re-check the target ---

test('a caller taskId that does not belong to the work order cannot bypass a task-level freeze', () => {
  const root = tempRoot()
  try {
    ledger.createOrder(root, { id: 'WO-task-scope', title: '归属', taskId: 'T-OWN', assignee: 'workbuddy', steps: ['一步'] })
    const gate = ledger.createGate(root, { kind: 'freeze', taskId: 'T-OWN', question: '任务冻结' })
    assert.match(ledger.assertOrderDispatchTarget(root, { workOrderId: 'WO-task-scope', workOrderVersion: 1, platformId: 'workbuddy', stepId: 'step-1', taskId: 'T-OTHER' }) || '', /任务归属不符/)
    const blocking = ledger.findBlockingGate(root, { workOrderId: 'WO-task-scope', taskId: 'T-OTHER' })
    assert.ok(blocking && blocking.id === gate.id, 'task freeze must follow the work order task, not the caller taskId')
    assert.throws(() => ledger.beginDispatchGuarded(root, { platformId: 'workbuddy', workOrderId: 'WO-task-scope', workOrderVersion: 1, stepId: 'step-1', taskId: 'T-OTHER', text: '绕过尝试' }), /任务归属不符|决策门/)
    assert.equal(ledger.snapshot(root).dispatches.length, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('two concurrent retries of the same old dispatch cannot both register because the lock re-checks the retry target', () => {
  const root = tempRoot()
  try {
    const at = '2026-12-30T00:00:00.000Z'
    const record = { at, platformId: 'workbuddy', conversationId: 'conv-retry', projectId: 'p-retry', text: '重试任务', duplicateWindowMs: 600000 }
    const original = ledger.beginDispatchGuarded(root, record)
    ledger.finishDispatch(root, original.id, { status: 'uncertain', at, error: 'timeout' })
    const firstRetry = ledger.beginDispatchGuarded(root, { ...record, at: '2026-12-30T00:01:00.000Z', confirmRetry: true, retryOf: original.id })
    assert.ok(firstRetry.id && firstRetry.id !== original.id)
    assert.throws(() => ledger.beginDispatchGuarded(root, { ...record, at: '2026-12-30T00:01:01.000Z', confirmRetry: true, retryOf: original.id }), /重试目标已变化/)
    assert.equal(ledger.snapshot(root).dispatches.length, 2, 'only the first retry may register')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- STEP-VERSION-1230: step writes carry the expected work-order version ---

test('setOrderStep rejects a writer that checked an older work-order version and accepts the current one', () => {
  const root = tempRoot()
  try {
    const order = ledger.createOrder(root, { title: '步骤版本', steps: ['一步'] })
    const first = ledger.setOrderStep(root, order.id, { stepId: 'step-1', status: 'in_progress', version: 1 })
    assert.equal(first.versions[0].steps[0].status, 'in_progress')
    ledger.submitOrderDelivery(root, order.id, { description: 'v1 提交' })
    ledger.reviewOrder(root, order.id, { decision: 'reject', reason: '重做', actor: 'lead' })
    assert.throws(() => ledger.setOrderStep(root, order.id, { stepId: 'step-1', status: 'done', version: 1 }), /版本已变化/)
    const stillV2 = ledger.getOrder(root, order.id).versions.find(item => item.version === 2)
    assert.equal(stillV2.steps[0].status, 'pending', 'the stale writer must not modify the new version step')
    const second = ledger.setOrderStep(root, order.id, { stepId: 'step-1', status: 'done', version: 2 })
    assert.equal(second.versions.find(item => item.version === 2).steps[0].status, 'done')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- SESSION-OCCUPANCY-1230: one native session may not carry two active guarded dispatches ---

test('beginDispatchGuarded rejects a second active dispatch for the same native session and allows one after terminal', () => {
  const root = tempRoot()
  try {
    const first = ledger.beginDispatchGuarded(root, { at: '2026-12-30T00:00:00.000Z', platformId: 'workbuddy', conversationId: 'conv-s', projectId: 'p', text: '会话占用1', sessionId: 'wb-one' })
    assert.equal(first.sessionId, 'wb-one')
    assert.throws(() => ledger.beginDispatchGuarded(root, { at: '2026-12-30T00:00:01.000Z', platformId: 'workbuddy', conversationId: 'conv-s', projectId: 'p', text: '会话占用2', sessionId: 'wb-one' }), /原生会话已被另一个在途派发占用/)
    const other = ledger.beginDispatchGuarded(root, { at: '2026-12-30T00:00:02.000Z', platformId: 'workbuddy', conversationId: 'conv-s', projectId: 'p', text: '另一会话', sessionId: 'wb-two' })
    assert.ok(other.id)
    ledger.finishDispatch(root, first.id, { status: 'delivered', at: '2026-12-30T00:00:03.000Z', responseExcerpt: 'ok' })
    const after = ledger.beginDispatchGuarded(root, { at: '2026-12-30T00:00:04.000Z', platformId: 'workbuddy', conversationId: 'conv-s', projectId: 'p', text: '释放后重派', sessionId: 'wb-one' })
    assert.ok(after.id, 'a terminal dispatch must release the native-session occupancy')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- RETRY-OF-SESSION-1230: an explicit retry of the session-owning dispatch is allowed ---

test('beginDispatchGuarded allows an explicit retryOf of the dispatch holding the session but still blocks an unrelated second dispatch', () => {
  const root = tempRoot()
  try {
    const first = ledger.beginDispatchGuarded(root, { at: '2026-12-30T00:00:00.000Z', platformId: 'workbuddy', conversationId: 'conv-s', projectId: 'p', text: '超时会话', sessionId: 'wb-one' })
    assert.throws(() => ledger.beginDispatchGuarded(root, { at: '2026-12-30T00:00:01.000Z', platformId: 'workbuddy', conversationId: 'conv-s', projectId: 'p', text: '无关同会话任务', sessionId: 'wb-one' }), /原生会话已被另一个在途派发占用/)
    const retry = ledger.beginDispatchGuarded(root, { at: '2026-12-30T00:00:02.000Z', platformId: 'workbuddy', conversationId: 'conv-s', projectId: 'p', text: '用户确认重试', sessionId: 'wb-one', confirmRetry: true, retryOf: first.id })
    assert.ok(retry.id && retry.id !== first.id, 'a deliberate retry of the session-owning dispatch must be allowed')
    assert.equal(retry.retryOf, first.id)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- CONVERSATION-SINGLE-FLIGHT-1230: one active host dispatch per conversation+platform ---

test('conversationSingleFlight blocks a second active dispatch for the same conversation and platform, even without a session id', () => {
  const root = tempRoot()
  try {
    const first = ledger.beginDispatchGuarded(root, { at: '2026-12-30T00:00:00.000Z', platformId: 'workbuddy', conversationId: 'conv-sf', projectId: 'p', text: '第一笔新会话', conversationSingleFlight: true })
    assert.ok(first.id)
    assert.throws(() => ledger.beginDispatchGuarded(root, { at: '2026-12-30T00:00:01.000Z', platformId: 'workbuddy', conversationId: 'conv-sf', projectId: 'p', text: '第二笔不同文本', conversationSingleFlight: true }), /该对话已有同平台在途派发/)
    const otherConversation = ledger.beginDispatchGuarded(root, { at: '2026-12-30T00:00:02.000Z', platformId: 'workbuddy', conversationId: 'conv-other', projectId: 'p', text: '另一对话', conversationSingleFlight: true })
    assert.ok(otherConversation.id)
    const otherPlatform = ledger.beginDispatchGuarded(root, { at: '2026-12-30T00:00:03.000Z', platformId: 'codex', conversationId: 'conv-sf', projectId: 'p', text: '同对话另一平台', conversationSingleFlight: true })
    assert.ok(otherPlatform.id)
    ledger.finishDispatch(root, first.id, { status: 'delivered', at: '2026-12-30T00:00:04.000Z', responseExcerpt: 'ok' })
    const after = ledger.beginDispatchGuarded(root, { at: '2026-12-30T00:00:05.000Z', platformId: 'workbuddy', conversationId: 'conv-sf', projectId: 'p', text: '终态后新任务', conversationSingleFlight: true })
    assert.ok(after.id, 'a terminal dispatch must release the conversation single-flight slot')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
