'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PlatformGoalStore } = require('../src/electron/platform-goal.cjs')
const { startPlatformRuntimeServer, callPlatformRuntime } = require('../src/electron/platform-runtime-bridge.cjs')
const { createPlatformHostRuntime } = require('../src/electron/platform-host-runtime.cjs')

function fakeLedger() {
  const dispatches = new Map()
  const orders = new Map()
  let seq = 0
  return {
    hashText: text => 'hash-' + Buffer.from(String(text)).toString('hex').slice(0, 20),
    buildDedupeKey: input => [input.projectId, input.platformId, input.conversationId, input.taskId || '', input.requestHash].join('|'),
    findLatestByDedupeKey: (_root, key) => [...dispatches.values()].filter(item => item.dedupeKey === key).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0] || null,
    findBlockingGate: () => null,
    assertOrderDispatchTarget: () => null,
    beginDispatch: (_root, record) => { const at = record.at || new Date().toISOString(); const item = { ...record, id: 'dsp-' + (++seq), status: 'pending', createdAt: at, updatedAt: at }; dispatches.set(item.id, item); return item },
    beginDispatchGuarded(_root, record) { return this.beginDispatch(_root, record) },
    attachDispatchHandoff: (_root, id, handoff) => { const item = dispatches.get(id); if (item) item.handoff = handoff; return { id, handoff } },
    markDispatchSent: (_root, id, patch = {}) => { const item = dispatches.get(id); if (item) { item.status = 'sent'; item.sessionId = patch.sessionId || null; if (patch.handoff) item.handoff = patch.handoff; item.updatedAt = patch.at || new Date().toISOString() } return { id, status: 'sent' } },
    markDispatchRunning: (_root, id, patch = {}) => { const item = dispatches.get(id); if (item && !['delivered', 'failed', 'cancelled'].includes(item.status)) { item.status = 'running'; item.sessionId = patch.sessionId || item.sessionId || null; item.updatedAt = patch.at || new Date().toISOString() } return { id, status: 'running' } },
    finishDispatch: (_root, id, patch = {}) => { const item = dispatches.get(id); if (!item) return null; item.status = patch.status || 'failed'; item.responseExcerpt = patch.responseExcerpt || ''; item.error = patch.error || null; item.terminalSource = patch.terminalSource || null; if (patch.handoffResult) item.handoffResult = patch.handoffResult; if (patch.cancelSource) item.cancelSource = patch.cancelSource; item.updatedAt = patch.at || new Date().toISOString(); return item },
    snapshot: () => ({ dispatches: [...dispatches.values()] }),
    getOrder: (_root, id) => orders.get(id) || null,
    setOrderStep: (_root, id, input = {}) => { const order = orders.get(id); if (!order) throw new Error('找不到工作单：' + id); const version = (order.versions || []).find(item => item.version === order.currentVersion); const step = version && (version.steps || []).find(item => item.id === input.stepId); if (!step) throw new Error('找不到步骤：' + input.stepId); step.status = input.status; return order },
    _dispatches: dispatches, _orders: orders,
  }
}

function setup(adapterExtra = {}, hostExtra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-host-runtime-'))
  const store = new PlatformGoalStore({ file: path.join(root, 'state.json') })
  const goal = store.createGoal({ objective: '平台原生闭环', conversationId: 'conv-1', projectId: 'project-1', projectRoot: root, requiredTasks: ['T-1'] })
  const taskStatuses = { 'T-1': 'doing' }
  const mainMessages = []
  const adapterSends = []
  const ledger = fakeLedger()
  let phase = 0
  const adapter = {
    id: 'fake-platform',
    async send(input) { adapterSends.push(input); return { accepted: true, nativeSessionId: 'native-1', state: 'accepted' } },
    async observe() {
      if (phase === 0) return { nativeSessionId: 'native-1', state: 'generating', events: [{ type: 'progress', nativeEventId: 'progress-1', payload: { text: '正在执行工具' } }] }
      return { nativeSessionId: 'native-1', state: 'completed', events: [{ type: 'final', nativeEventId: 'final-1', payload: { text: '完整结果' } }] }
    },
    ...adapterExtra,
  }
  const conversation = { id: 'conv-1', projectId: 'project-1', projectRoot: root, group: { mainPlatformId: 'dsh', workerPlatformIds: ['fake-platform'] } }
  const host = createPlatformHostRuntime({
    store, adapters: { 'fake-platform': adapter }, ledger,
    resolveConversation: id => id === 'conv-1' ? conversation : null,
    mainAgent: { async isBusy() { return false }, async send(text, meta) { mainMessages.push({ text, meta }) ; return true } },
    getTaskStatuses: async () => ({ ...taskStatuses }),
    getTaskResolutions: async () => ({ resolved: {}, unresolved: {} }),
    getOpenUserGates: async () => [], getReadyWorkExists: async () => false, getBudgetAllowed: async () => true,
    ...hostExtra,
  })
  return { root, store, goal, host, adapter, ledger, mainMessages, adapterSends, taskStatuses, nextPhase() { phase = 1 }, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('host loop: loopback worker.send confirms receipt, progress never wakes main, one final is delivered, and completion needs accepted tasks', async () => {
  const t = setup()
  const server = await startPlatformRuntimeServer(new Map())
  try {
    t.host.attachToServer(server)
    const sent = await callPlatformRuntime(server, 'worker.send', { conversationId: 'conv-1', platformId: 'fake-platform', text: '执行 T-1', taskId: 'T-1' })
    assert.equal(sent.ok, true)
    assert.equal(sent.accepted, true)
    assert.equal(sent.nativeSessionId, 'native-1')
    assert.equal(t.mainMessages.length, 0)
    await t.host.runtime.tick()
    assert.equal(t.mainMessages.length, 0, 'progress must not wake the main agent')
    const progressState = await callPlatformRuntime(server, 'worker.status', { conversationId: 'conv-1' })
    assert.equal(progressState.sessions[0].state, 'generating')
    assert.ok(progressState.sessions[0].events.some(event => event.type === 'progress'))
    assert.equal(t.ledger._dispatches.get(sent.dispatchId).status, 'running')
    t.nextPhase()
    await t.host.runtime.tick()
    assert.equal(t.mainMessages.length, 1)
    assert.match(t.mainMessages[0].text, /完整结果/)
    assert.equal(t.ledger._dispatches.get(sent.dispatchId).status, 'delivered')
    assert.equal(t.goal.status, 'active')
    await t.host.runtime.tick()
    assert.equal(t.store.getGoal(t.goal.id).status, 'active', 'task is not accepted yet')
    t.taskStatuses['T-1'] = 'done'
    await t.host.runtime.tick()
    const completed = t.store.getGoal(t.goal.id)
    assert.equal(completed.status, 'completed')
    assert.equal(completed.completionEvidence.verifiedBy, 'host:platform-loop')
    assert.match(completed.completionEvidence.evidence.taskStatuses['T-1'], /done/)
  } finally { await server.close(); t.cleanup() }
})

test('host prevents duplicate dispatch for the same task/request and never sends twice', async () => {
  const t = setup()
  try {
    await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '执行 T-1', taskId: 'T-1' })
    await assert.rejects(t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '执行 T-1', taskId: 'T-1' }), /相同派发键/)
    assert.equal(t.ledger._dispatches.size, 1)
  } finally { t.cleanup() }
})

test('concurrent same-platform host dispatches are serialized and at most one reaches the adapter', async () => {
  const t = setup()
  try {
    const results = await Promise.allSettled([
      t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '并发任务 A', taskId: 'T-1' }),
      t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '并发任务 B', taskId: 'T-1' }),
    ])
    const fulfilled = results.filter(item => item.status === 'fulfilled')
    const rejected = results.filter(item => item.status === 'rejected')
    assert.equal(fulfilled.length, 1, 'only one concurrent same-platform dispatch may succeed')
    assert.equal(rejected.length, 1)
    assert.equal(t.adapterSends.length, 1, 'the second request must be rejected before reaching the adapter')
    assert.equal(t.ledger._dispatches.size, 1)
  } finally { t.cleanup() }
})

test('host registers a dispatch through beginDispatchGuarded so a freeze inserted during authorization is rejected', async () => {
  const t = setup()
  try {
    let guardedCalls = 0
    t.ledger.beginDispatchGuarded = function () {
      guardedCalls += 1
      throw new Error('存在未解决的决策门（gate-late）：授权期间新增冻结')
    }
    await assert.rejects(t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '授权期间冻结', taskId: 'T-1' }), /决策门/)
    assert.equal(guardedCalls, 1, 'host must register through the guarded entry, not the plain beginDispatch')
    assert.equal(t.adapterSends.length, 0, 'a dispatch rejected by the lock-internal gate check must never reach the adapter')
    assert.equal(t.ledger._dispatches.size, 0)
  } finally { t.cleanup() }
})

test('host keeps a queued dispatch pending when the adapter reports accepted=false and records uncertain send errors as uncertain', async () => {
  const queued = setup({ capabilities: { localFiles: true }, async send() { return { accepted: false, state: 'queued', nativeSessionId: 'native-q' } } })
  try {
    const sent = await queued.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '排队任务', taskId: 'T-1' })
    assert.equal(sent.ok, true)
    assert.equal(sent.accepted, false)
    const record = queued.ledger._dispatches.get(sent.dispatchId)
    assert.equal(record.status, 'pending', 'accepted=false is not a native receipt and must not be recorded as sent')
    assert.ok(record.handoff && record.handoff.mode === 'package', 'a queued dispatch must still carry its handoff so result.json acceptance checks are not skipped')
  } finally { queued.cleanup() }
  const uncertain = setup({ async send() { const error = new Error('原生接收未确认'); error.uncertain = true; error.sessionId = 'native-u'; throw error } })
  try {
    await assert.rejects(uncertain.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '不确定任务', taskId: 'T-1' }), /发送结果未确认/)
    const record = [...uncertain.ledger._dispatches.values()][0]
    assert.ok(record)
    assert.equal(record.status, 'uncertain', 'a submitted-but-unconfirmed send must not be recorded as failed')
  } finally { uncertain.cleanup() }
})

test('worker control APIs refuse a dispatch owned by another conversation', async () => {
  const t = setup()
  try {
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '控制归属任务', taskId: 'T-1' })
    const beforeStatus = t.ledger._dispatches.get(sent.dispatchId).status
    await assert.rejects(t.host.workerCancel({ conversationId: 'conv-other', dispatchId: sent.dispatchId, cancelSource: 'user' }), /不属于当前对话/)
    await assert.rejects(t.host.workerReply({ conversationId: 'conv-other', dispatchId: sent.dispatchId, text: '越权回复' }), /不属于当前对话/)
    await assert.rejects(t.host.workerOpenNative({ conversationId: 'conv-other', dispatchId: sent.dispatchId }), /不属于当前对话/)
    await assert.rejects(t.host.workerCancel({ dispatchId: sent.dispatchId }), /缺少 conversationId/)
    assert.equal(t.ledger._dispatches.get(sent.dispatchId).status, beforeStatus, 'the hostile control calls must not touch the dispatch')
  } finally { t.cleanup() }
})

test('host refuses to dispatch without a platform goal or outside the conversation worker group', async () => {
  const t = setup()
  try {
    await assert.rejects(t.host.workerSend({ conversationId: 'conv-1', platformId: 'unknown', text: 'x' }), /没有已注册|未在当前/)
    t.store.updateGoal(t.goal.id, { status: 'blocked' })
    await assert.rejects(t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: 'x' }), /没有平台 Goal|不在 active/)
  } finally { t.cleanup() }
})

test('only one in-flight dispatch per platform per goal is allowed to prevent overlapping budget consumption', async () => {
  const t = setup()
  try {
    await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '任务 A', taskId: 'T-1' })
    await assert.rejects(t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '任务 B', taskId: 'T-2' }), /已有在途派发/)
    assert.equal(t.ledger._dispatches.size, 1)
  } finally { t.cleanup() }
})

test('host completes from a validated continuation closure while retaining the superseded source status', async () => {
  const resolutions = {
    resolved: { 'T-1': { resolution: 'superseded_by_continuation', supersededBy: 'T-2', resolvedBy: 'T-2', chain: ['T-1', 'T-2'], rawStatus: 'superseded' } },
    unresolved: {},
  }
  const t = setup({}, { getTaskResolutions: async () => resolutions })
  try {
    t.taskStatuses['T-1'] = 'superseded'
    await t.host.runtime.tick()
    const completed = t.store.getGoal(t.goal.id)
    assert.equal(completed.status, 'completed')
    assert.equal(completed.completionEvidence.evidence.taskStatuses['T-1'], 'done')
    assert.equal(completed.completionEvidence.evidence.rawTaskStatuses['T-1'], 'superseded')
    assert.equal(completed.completionEvidence.evidence.taskResolutions['T-1'].resolution, 'superseded_by_continuation')
    assert.equal(completed.completionEvidence.evidence.taskResolutions['T-1'].supersededBy, 'T-2')
  } finally { t.cleanup() }
})

test('host does not complete when a superseded card has no validated done successor', async () => {
  const resolutions = { resolved: {}, unresolved: { 'T-1': { rawStatus: 'superseded', supersededBy: 'T-2', reason: 'successor-not-done' } } }
  const t = setup({}, { getTaskResolutions: async () => resolutions })
  try {
    t.taskStatuses['T-1'] = 'superseded'
    await t.host.runtime.tick()
    assert.equal(t.store.getGoal(t.goal.id).status, 'active')
    assert.equal(t.store.getGoal(t.goal.id).completionEvidence, null)
  } finally { t.cleanup() }
})

test('capable worker dispatch writes a handoff package and sends only a short manifest trigger', async () => {
  const t = setup({ capabilities: { localFiles: true } })
  try {
    const fullText = '完整任务正文：实现校验器，运行全部夹具并报告真实结果。'
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: fullText, taskId: 'T-1', acceptanceCriteria: ['必须实际运行 7 个夹具'] })
    assert.equal(sent.handoff.mode, 'package')
    assert.equal(sent.handoff.packageVersion, 1)
    assert.equal(fs.existsSync(sent.handoff.manifestPath), true)
    assert.equal(t.adapterSends.length, 1)
    assert.match(t.adapterSends[0].text, /manifest\.json/)
    assert.equal(t.adapterSends[0].text.includes(fullText), false)
    const manifest = JSON.parse(fs.readFileSync(sent.handoff.manifestPath, 'utf8'))
    assert.equal(manifest.dispatchId, sent.dispatchId)
    assert.equal(manifest.goalId, t.goal.id)
    assert.equal(manifest.taskId, 'T-1')
    const brief = fs.readFileSync(path.join(path.dirname(sent.handoff.manifestPath), 'brief.md'), 'utf8')
    const acceptance = fs.readFileSync(path.join(path.dirname(sent.handoff.manifestPath), 'acceptance.md'), 'utf8')
    assert.match(brief, /完整任务正文：实现校验器，运行全部夹具并报告真实结果。/)
    assert.match(acceptance, /必须实际运行 7 个夹具/)
    assert.equal(fs.existsSync(sent.handoff.resultPath), false)
    const dispatch = t.ledger._dispatches.get(sent.dispatchId)
    assert.equal(dispatch.handoff.mode, 'package')
    assert.equal(dispatch.handoff.manifestPath, sent.handoff.manifestPath)
  } finally { t.cleanup() }
})

test('worker without local file capability gets inline text and an explicit fallback record', async () => {
  const t = setup()
  try {
    const fullText = '这个平台没有声明本机文件能力，必须直接收到完整任务正文。'
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: fullText })
    assert.equal(sent.handoff.mode, 'inline')
    assert.equal(sent.handoff.reason, 'adapter-no-local-files')
    assert.equal(t.adapterSends[0].text, fullText)
    assert.equal(fs.existsSync(path.join(t.root, '.agenthub', 'handoffs')), false)
    assert.equal(t.ledger._dispatches.get(sent.dispatchId).handoff.mode, 'inline')
  } finally { t.cleanup() }
})

test('host attaches a valid result-list check to the delivered dispatch', async () => {
  const t = setup({ capabilities: { localFiles: true } })
  try {
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '执行并产出结果', taskId: 'T-1' })
    const manifest = JSON.parse(fs.readFileSync(sent.handoff.manifestPath, 'utf8'))
    const pkgDir = path.dirname(sent.handoff.manifestPath)
    fs.writeFileSync(path.join(pkgDir, 'outbox', 'product.txt'), 'real output', 'utf8')
    fs.writeFileSync(sent.handoff.resultPath, JSON.stringify({
      handoffId: manifest.handoffId, dispatchId: sent.dispatchId, packageVersion: 1, status: 'delivered',
      todos: [{ todoId: 'T-1', status: 'delivered', deliverables: ['outbox/product.txt'], evidence: ['ok'], notes: '' }], questions: [],
    }), 'utf8')
    t.nextPhase()
    await t.host.runtime.tick()
    const dispatch = t.ledger._dispatches.get(sent.dispatchId)
    assert.equal(dispatch.status, 'delivered')
    assert.equal(dispatch.handoffResult.ok, true)
    assert.equal(dispatch.handoffResult.todoCount, 1)
    const attention = t.store.listEvents({ dispatchId: sent.dispatchId }).filter(event => event.type === 'needs_attention' && event.payload && event.payload.reason === 'handoff-result-invalid')
    assert.equal(attention.length, 0)
  } finally { t.cleanup() }
})

test('host raises a host attention event when a delivered worker has no result list', async () => {
  const t = setup({ capabilities: { localFiles: true } })
  try {
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '执行但不写结果清单', taskId: 'T-1' })
    t.nextPhase()
    await t.host.runtime.tick()
    const dispatch = t.ledger._dispatches.get(sent.dispatchId)
    assert.equal(dispatch.status, 'delivered')
    assert.equal(dispatch.handoffResult.ok, false)
    assert.ok(dispatch.handoffResult.errors.some(error => error.code === 'result-missing'))
    const attention = t.store.listEvents({ dispatchId: sent.dispatchId }).filter(event => event.type === 'needs_attention' && event.payload && event.payload.reason === 'handoff-result-invalid')
    assert.equal(attention.length, 1)
    assert.equal(attention[0].evidence.source, 'host:handoff-result')
    assert.equal(attention[0].evidence.workerTerminal, true)
  } finally { t.cleanup() }
})

test('host exposes read-only handoff documents only through the dispatch ledger', async () => {
  const t = setup({ capabilities: { localFiles: true } })
  try {
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '读取交接包', taskId: 'T-1' })
    const missing = await t.host.handoffDocument({ conversationId: 'conv-1', dispatchId: sent.dispatchId, kind: 'result' })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /不存在|尚未生成/)
    fs.writeFileSync(sent.handoff.resultPath, JSON.stringify({ handoffId: 'x' }), 'utf8')
    const manifest = await t.host.handoffDocument({ conversationId: 'conv-1', dispatchId: sent.dispatchId, kind: 'manifest' })
    assert.equal(manifest.ok, true)
    assert.equal(manifest.readOnly, true)
    assert.match(manifest.text, /packageVersion/)
    const result = await t.host.handoffDocument({ conversationId: 'conv-1', dispatchId: sent.dispatchId, kind: 'result' })
    assert.equal(result.ok, true)
    assert.match(result.text, /handoffId/)
    await assert.rejects(() => t.host.handoffDocument({ conversationId: 'conv-1', dispatchId: sent.dispatchId, kind: '../main.cjs' }), /未知交接包文件类型/)
  } finally { t.cleanup() }
})

test('inline fallback dispatch has no fake handoff document entry', async () => {
  const t = setup()
  try {
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '内嵌任务' })
    const document = await t.host.handoffDocument({ conversationId: 'conv-1', dispatchId: sent.dispatchId, kind: 'brief' })
    assert.equal(document.ok, false)
    assert.equal(document.mode, 'inline')
    assert.match(document.error, /内嵌文本回退/)
  } finally { t.cleanup() }
})

test('plan-only goal completes only after todo delivery is accepted by the main agent', async () => {
  const t = setup()
  try {
    t.store.updateGoal(t.goal.id, { requiredTasks: [], planReady: true })
    await t.host.planSet({ conversationId: 'conv-1', nodes: [{ id: 'N1', title: '实现' }], todos: [{ id: 'T1', nodeId: 'N1', title: '实现并运行', deliverables: ['outbox/result.txt'], acceptanceCriteria: ['实际运行通过'] }] })
    await assert.rejects(() => t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', todoId: 'T1', text: '尚未分配负责人' }), /尚未指定负责人/)
    await assert.rejects(() => t.host.todoAccept({ conversationId: 'conv-1', todoId: 'T1', actor: 'main-agent', reason: '提前验收' }), /待验收/)
    await t.host.todoAssign({ conversationId: 'conv-1', todoId: 'T1', owner: 'workbuddy' }).catch(error => { if (!/编组/.test(error.message)) throw error })
    await t.host.todoAssign({ conversationId: 'conv-1', todoId: 'T1', owner: 'fake-platform' })
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', todoId: 'T1', text: '执行 T1', acceptanceCriteria: ['实际运行通过'] })
    assert.equal(sent.todoId, 'T1')
    t.nextPhase()
    await t.host.runtime.tick()
    const pending = await t.host.planGet({ conversationId: 'conv-1' })
    assert.equal(pending.plan.todos[0].status, 'pending_acceptance')
    assert.equal(pending.plan.complete, false)
    assert.equal(t.store.getGoal(t.goal.id).status, 'active')
    const accepted = await t.host.todoAccept({ conversationId: 'conv-1', todoId: 'T1', actor: 'main-agent', reason: '已独立核对结果' })
    assert.equal(accepted.plan.todos[0].status, 'done')
    assert.equal(accepted.plan.complete, true)
    await t.host.runtime.tick()
    const completed = t.store.getGoal(t.goal.id)
    assert.equal(completed.status, 'completed')
    assert.equal(completed.completionEvidence.evidence.plan.complete, true)
    assert.equal(completed.completionEvidence.evidence.plan.nodes[0].status, 'done')
  } finally { t.cleanup() }
})

test('invalid handoff result list blocks todo acceptance and leaves the goal active', async () => {
  const t = setup({ capabilities: { localFiles: true } })
  try {
    t.store.updateGoal(t.goal.id, { requiredTasks: [], planReady: true })
    await t.host.planSet({ conversationId: 'conv-1', nodes: [{ id: 'N1', title: '实现' }], todos: [{ id: 'T1', nodeId: 'N1', title: '带结果清单的交付' }] })
    await t.host.todoAssign({ conversationId: 'conv-1', todoId: 'T1', owner: 'fake-platform' })
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', todoId: 'T1', text: '执行并写 result.json' })
    t.nextPhase()
    await t.host.runtime.tick()
    const afterDelivery = await t.host.planGet({ conversationId: 'conv-1' })
    assert.equal(afterDelivery.plan.todos[0].status, 'pending_acceptance')
    const dispatch = t.ledger._dispatches.get(sent.dispatchId)
    assert.equal(dispatch.handoffResult.ok, false)
    await assert.rejects(() => t.host.todoAccept({ conversationId: 'conv-1', todoId: 'T1', actor: 'main-agent', reason: '未核对清单' }), /结果清单校验未通过/)
    assert.equal(t.store.getGoal(t.goal.id).status, 'active')
    assert.equal((await t.host.planGet({ conversationId: 'conv-1' })).plan.todos[0].status, 'pending_acceptance')
  } finally { t.cleanup() }
})

test('host records declared execution-unit capability and never assumes unknown is a single unit', async () => {
  const t = setup({ capabilities: { localFiles: false, executionUnit: { mode: 'single', internalActivityVisible: false, internalBudgetCovered: true, internalCancelCovered: true } } })
  const u = setup()
  try {
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '单执行体任务' })
    assert.equal(sent.executionUnit.mode, 'single')
    assert.equal(sent.executionUnit.internalBudgetCovered, true)
    const status = await t.host.workerStatus({ conversationId: 'conv-1' })
    assert.equal(status.sessions[0].executionUnit.mode, 'single')
    assert.equal(t.ledger._dispatches.get(sent.dispatchId).executionUnit.mode, 'single')
    const undeclared = await u.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '未声明能力的任务' })
    assert.equal(undeclared.executionUnit.mode, 'unknown')
    assert.equal(undeclared.executionUnit.internalCancelCovered, false)
  } finally { t.cleanup(); u.cleanup() }
})

test('user cancellation is recorded on the dispatch, event and blocked todo with source=user', async () => {
  let cancelled = false
  const t = setup({
    async cancel() { cancelled = true; return { ok: true } },
    async observe() { return cancelled ? { state: 'cancelled', nativeSessionId: 'native-1', events: [{ type: 'cancelled', nativeEventId: 'user-cancel-1', payload: {} }] } : { state: 'generating', nativeSessionId: 'native-1', events: [] } },
  })
  try {
    t.store.updateGoal(t.goal.id, { requiredTasks: [], planReady: true })
    await t.host.planSet({ conversationId: 'conv-1', nodes: [{ id: 'N1', title: '实现' }], todos: [{ id: 'T1', nodeId: 'N1', title: '用户取消测试' }] })
    await t.host.todoAssign({ conversationId: 'conv-1', todoId: 'T1', owner: 'fake-platform' })
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', todoId: 'T1', text: '将被用户取消' })
    await t.host.workerCancel({ conversationId: 'conv-1', dispatchId: sent.dispatchId, cancelSource: 'user' })
    await t.host.runtime.tick()
    const plan = await t.host.planGet({ conversationId: 'conv-1' })
    assert.equal(plan.plan.todos[0].status, 'blocked')
    assert.equal(plan.plan.todos[0].failure.source, 'user')
    assert.equal(plan.plan.todos[0].activeDispatchId, null)
    const dispatch = t.ledger._dispatches.get(sent.dispatchId)
    assert.equal(dispatch.status, 'cancelled')
    assert.equal(dispatch.cancelSource, 'user')
    const event = t.store.listEvents({ dispatchId: sent.dispatchId }).find(item => item.type === 'cancelled')
    assert.equal(event.payload.cancelSource, 'user')
  } finally { t.cleanup() }
})

test('a goal todo linked to a work-order step fills dispatch context and completes the step only on acceptance', async () => {
  const t = setup()
  try {
    t.store.updateGoal(t.goal.id, { requiredTasks: [], planReady: true })
    t.ledger._orders.set('wo-1', { id: 'wo-1', currentVersion: 1, status: 'open', versions: [{ version: 1, status: 'open', steps: [{ id: 'step-1', title: '实现', status: 'pending' }] }] })
    await t.host.planSet({ conversationId: 'conv-1', nodes: [{ id: 'N1', title: '工作单关联' }], todos: [{ id: 'T1', nodeId: 'N1', title: '步骤待办', workOrderId: 'wo-1', workOrderVersion: 1, stepId: 'step-1' }] })
    await t.host.todoAssign({ conversationId: 'conv-1', todoId: 'T1', owner: 'fake-platform' })
    await assert.rejects(() => t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', todoId: 'T1', workOrderId: 'wo-other', text: '错误工作单' }), /不一致/)
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', todoId: 'T1', text: '执行工作单步骤' })
    const dispatch = t.ledger._dispatches.get(sent.dispatchId)
    assert.equal(dispatch.workOrderId, 'wo-1')
    assert.equal(dispatch.workOrderVersion, 1)
    assert.equal(dispatch.stepId, 'step-1')
    t.nextPhase()
    await t.host.runtime.tick()
    assert.equal(t.ledger._orders.get('wo-1').versions[0].steps[0].status, 'pending', 'delivery is not acceptance')
    await t.host.todoAccept({ conversationId: 'conv-1', todoId: 'T1', actor: 'main-agent', reason: '已核对' })
    assert.equal(t.ledger._orders.get('wo-1').versions[0].steps[0].status, 'done')
    assert.equal((await t.host.planGet({ conversationId: 'conv-1' })).plan.todos[0].status, 'done')
  } finally { t.cleanup() }
})

test('host notifies onDispatchTerminal once with the native session id after delivery', async () => {
  const terminals = []
  const t = setup({}, { onDispatchTerminal: info => terminals.push(info) })
  const server = await startPlatformRuntimeServer(new Map())
  try {
    t.host.attachToServer(server)
    const sent = await callPlatformRuntime(server, 'worker.send', { conversationId: 'conv-1', platformId: 'fake-platform', text: '执行 T-1', taskId: 'T-1' })
    assert.equal(sent.ok, true)
    await t.host.runtime.tick()
    assert.equal(terminals.length, 0)
    t.nextPhase()
    await t.host.runtime.tick()
    assert.equal(terminals.length, 1)
    assert.equal(terminals[0].platformId, 'fake-platform')
    assert.equal(terminals[0].nativeSessionId, 'native-1')
    assert.equal(terminals[0].status, 'delivered')
    assert.equal(terminals[0].dispatchId, sent.dispatchId)
    assert.equal(terminals[0].projectRoot, t.root)
    await t.host.runtime.tick()
    assert.equal(terminals.length, 1, 'terminal callback must not repeat on later ticks')
  } finally { await server.close(); t.cleanup() }
})

// --- REAL-LEDGER-FREEZE-1230: host + real dispatch ledger rejects an authorization-time freeze ---

test('host with the real dispatch ledger rejects a dispatch frozen during authorization and never calls the adapter', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-host-real-ledger-'))
  try {
    const dispatchLedger = require('../src/electron/dispatch-ledger.cjs')
    const store = new PlatformGoalStore({ file: path.join(root, 'state.json') })
    store.createGoal({ objective: '真实账本', conversationId: 'conv-real', projectId: 'p-real', projectRoot: root, requiredTasks: ['T-1'] })
    let authorizeStarted = false
    let releaseAuthorization = null
    let sends = 0
    const adapter = {
      id: 'fake-platform',
      async send() { sends += 1; return { accepted: true, nativeSessionId: 'native-r', state: 'accepted' } },
      async observe() { return { state: 'generating', events: [] } },
    }
    const conversation = { id: 'conv-real', projectId: 'p-real', projectRoot: root, group: { mainPlatformId: 'dsh', workerPlatformIds: ['fake-platform'] } }
    const host = createPlatformHostRuntime({
      store, adapters: { 'fake-platform': adapter }, ledger: dispatchLedger,
      resolveConversation: id => id === 'conv-real' ? conversation : null,
      mainAgent: { async isBusy() { return false }, async send() { return true } },
      getTaskStatuses: async () => ({ 'T-1': 'doing' }),
      getTaskResolutions: async () => ({ resolved: {}, unresolved: {} }),
      getOpenUserGates: async () => [], getReadyWorkExists: async () => false, getBudgetAllowed: async () => true,
      authorizeDispatch: async () => { await new Promise(resolve => { authorizeStarted = true; releaseAuthorization = resolve }); return { ok: true } },
    })
    const pending = host.workerSend({ conversationId: 'conv-real', platformId: 'fake-platform', text: '授权期间冻结任务', taskId: 'T-1' })
    const started = Date.now()
    while (!authorizeStarted && Date.now() - started < 2000) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(authorizeStarted, 'authorization must be awaited')
    dispatchLedger.createGate(root, { kind: 'freeze', question: '授权期间新增冻结' })
    releaseAuthorization()
    await assert.rejects(pending, /决策门/)
    assert.equal(sends, 0, 'the frozen dispatch must not reach the adapter')
    assert.equal(dispatchLedger.snapshot(root).dispatches.length, 0, 'no pending dispatch may be recorded after the lock-internal freeze check fails')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- HOST-REAL-SINGLE-FLIGHT-1230: host + real ledger single-flight per conversation/platform ---

test('host with the real ledger rejects a second different task in the same conversation while the first dispatch is active', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-host-real-sf-'))
  try {
    const dispatchLedger = require('../src/electron/dispatch-ledger.cjs')
    const store = new PlatformGoalStore({ file: path.join(root, 'state.json') })
    store.createGoal({ objective: '真实单飞', conversationId: 'conv-sf', projectId: 'p-sf', projectRoot: root, requiredTasks: ['T-1'] })
    let sends = 0
    const adapter = { id: 'fake-platform', async send() { sends += 1; return { accepted: true, nativeSessionId: 'native-sf', state: 'accepted' } }, async observe() { return { state: 'generating', events: [] } } }
    const conversation = { id: 'conv-sf', projectId: 'p-sf', projectRoot: root, group: { mainPlatformId: 'dsh', workerPlatformIds: ['fake-platform'] } }
    const host = createPlatformHostRuntime({
      store, adapters: { 'fake-platform': adapter }, ledger: dispatchLedger,
      resolveConversation: id => id === 'conv-sf' ? conversation : null,
      mainAgent: { async isBusy() { return false }, async send() { return true } },
      getTaskStatuses: async () => ({ 'T-1': 'doing' }),
      getTaskResolutions: async () => ({ resolved: {}, unresolved: {} }),
      getOpenUserGates: async () => [], getReadyWorkExists: async () => false, getBudgetAllowed: async () => true,
    })
    // Simulate ANOTHER process registering an active dispatch for this conversation/platform.
    const otherProcess = dispatchLedger.beginDispatchGuarded(root, { at: new Date().toISOString(), platformId: 'fake-platform', conversationId: 'conv-sf', projectId: 'p-sf', text: '另一进程在途任务', conversationSingleFlight: true })
    assert.ok(otherProcess.id)
    await assert.rejects(host.workerSend({ conversationId: 'conv-sf', platformId: 'fake-platform', text: '本进程新任务', taskId: 'T-1' }), /该对话已有同平台在途派发/)
    assert.equal(sends, 0, 'the new task must be rejected before the adapter is called')
    assert.equal(dispatchLedger.snapshot(root).dispatches.length, 1, 'only the other process dispatch remains')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- HOST-RECONCILE-1230: close an orphan uncertain dispatch and release single-flight ---

test('host reconcile closes an orphan uncertain dispatch and releases the conversation single-flight lock', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-host-reconcile-'))
  try {
    const dispatchLedger = require('../src/electron/dispatch-ledger.cjs')
    const store = new PlatformGoalStore({ file: path.join(root, 'state.json') })
    store.createGoal({ objective: '结清旧派发', conversationId: 'conv-old', projectId: 'p-old', projectRoot: root, requiredTasks: ['T-1'] })
    let sends = 0
    const adapter = { id: 'fake-platform', async send() { sends += 1; return { accepted: true, nativeSessionId: 'native-new', state: 'accepted' } }, async observe() { return { state: 'generating', events: [] } } }
    const conversation = { id: 'conv-old', projectId: 'p-old', projectRoot: root, group: { mainPlatformId: 'dsh', workerPlatformIds: ['fake-platform'] } }
    const host = createPlatformHostRuntime({
      store, adapters: { 'fake-platform': adapter }, ledger: dispatchLedger,
      resolveConversation: id => id === 'conv-old' ? conversation : null,
      mainAgent: { async isBusy() { return false }, async send() { return true } },
      getTaskStatuses: async () => ({ 'T-1': 'doing' }),
      getTaskResolutions: async () => ({ resolved: {}, unresolved: {} }),
      getOpenUserGates: async () => [], getReadyWorkExists: async () => false, getBudgetAllowed: async () => true,
    })
    const old = dispatchLedger.beginDispatchGuarded(root, { at: new Date().toISOString(), platformId: 'fake-platform', conversationId: 'conv-old', projectId: 'p-old', text: '旧的在途任务', taskId: 'T-1', conversationSingleFlight: true })
    dispatchLedger.markDispatchSent(root, old.id, { sessionId: 'native-old' })
    dispatchLedger.markDispatchRunning(root, old.id, { sessionId: 'native-old' })
    dispatchLedger.auditExternalReceipt(root, { dispatchId: old.id, outcome: 'uncertain', source: 'fake-platform:adapter', message: 'old receipt', accepted: true })
    assert.equal(dispatchLedger.snapshot(root).dispatches.find(item => item.id === old.id).status, 'uncertain')
    await assert.rejects(host.workerSend({ conversationId: 'conv-old', platformId: 'fake-platform', text: '新的任务', taskId: 'T-1' }), /该对话已有同平台在途派发/)
    const reconciled = await host.workerReconcile({ conversationId: 'conv-old', dispatchId: old.id, resolution: 'delivered', reason: '旧报告已核对：artifacts/old-report.md' })
    assert.equal(reconciled.ok, true)
    assert.equal(reconciled.status, 'delivered')
    assert.equal(reconciled.resolvedBy, 'main-agent')
    const after = dispatchLedger.snapshot(root).dispatches.find(item => item.id === old.id)
    assert.equal(after.status, 'delivered')
    assert.equal(after.resolution, 'delivered')
    assert.match(after.resolutionReason, /旧报告已核对/)
    await assert.rejects(host.workerReconcile({ conversationId: 'conv-old', dispatchId: old.id, resolution: 'not-delivered', reason: '重试' }), /当前状态：delivered/)
    const sent = await host.workerSend({ conversationId: 'conv-old', platformId: 'fake-platform', text: '新的任务', taskId: 'T-1' })
    assert.equal(sent.ok, true)
    assert.equal(sends, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('host reconcile refuses a live worker, invalid resolution and missing evidence reason', async () => {
  const t = setup()
  try {
    const sent = await t.host.workerSend({ conversationId: 'conv-1', platformId: 'fake-platform', text: '仍在运行', taskId: 'T-1' })
    await assert.rejects(t.host.workerReconcile({ conversationId: 'conv-1', dispatchId: sent.dispatchId, resolution: 'not-delivered', reason: '人工核对' }), /仍有活动 Worker 会话/)
    await assert.rejects(t.host.workerReconcile({ conversationId: 'conv-1', dispatchId: sent.dispatchId, resolution: 'invalid', reason: '人工核对' }), /必须是 delivered 或 not-delivered/)
    await assert.rejects(t.host.workerReconcile({ conversationId: 'conv-1', dispatchId: sent.dispatchId, resolution: 'delivered', reason: '' }), /理由或证据/)
  } finally { t.cleanup() }
})

// --- OBSERVATION-ATTENTION-1230: a stale queued session with old real events still alerts ---

test('a queued session that already has an old real event produces one no-real-progress needs_attention and wakes the main agent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-attention-queued-'))
  try {
    const { WorkerSupervisor } = require('../src/electron/worker-supervisor.cjs')
    const { PlatformLoopRuntime } = require('../src/electron/platform-loop-runtime.cjs')
    const store = new PlatformGoalStore({ file: path.join(root, 'state.json') })
    const goal = store.createGoal({ objective: '旧 queued 会话', conversationId: 'conv-att', requiredTasks: ['T-1'] })
    const adapter = { id: 'fake-platform', async send() { return { accepted: true, state: 'accepted' } }, async observe() { return { state: 'generating', events: [] } } }
    const supervisor = new WorkerSupervisor({ store, adapter })
    const oldIso = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    supervisor.sessions.set('dsp-old', {
      dispatchId: 'dsp-old', conversationId: 'conv-att', goalId: goal.id, taskId: 'T-1', todoId: null,
      nativeSessionId: 'native-old', state: 'queued', terminal: false, createdAt: oldIso, stateChangedAt: new Date().toISOString(), lastObservedAt: new Date().toISOString(), cancelSource: null, executionUnit: null,
    })
    store.appendEvent({ conversationId: 'conv-att', goalId: goal.id, dispatchId: 'dsp-old', type: 'accepted', payload: { text: '旧证据' }, evidence: { source: 'native-session' }, createdAt: oldIso, dedupeKey: 'old-accepted' })
    const prompts = []
    const runtime = new PlatformLoopRuntime({
      store, supervisors: [supervisor],
      mainAgent: { async isBusy() { return false }, async send(text, meta) { prompts.push({ text, meta }); return true } },
      getGoalContext: async () => ({ taskStatuses: { 'T-1': 'doing' }, openUserGates: [], readyWorkExists: true, budgetAllowed: true }),
      attentionReceiptMs: 10, attentionNoProgressMs: 10, attentionUnavailableMs: 10, autoContinueCooldownMs: 0, maxAutoContinueWithoutProgress: 5,
    })
    await runtime.tick()
    const attention = store.listEvents({ conversationId: 'conv-att', goalId: goal.id }).filter(event => event.type === 'needs_attention')
    assert.equal(attention.length, 1, 'a queued session with old real events must still generate attention after the progress window')
    assert.equal(attention[0].payload.reason, 'no-real-progress')
    assert.equal(prompts.length, 1, 'the pending attention event must wake the main agent')
    assert.match(prompts[0].text, /no-real-progress|需要查证|无新的真实进展/)
    await runtime.tick()
    assert.equal(store.listEvents({ conversationId: 'conv-att', goalId: goal.id }).filter(event => event.type === 'needs_attention').length, 1, 'attention must be deduped')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- ATTENTION-REPEAT-1230: acknowledged attention re-alerts while still stuck ---

test('an acknowledged attention for a still-stuck queued session repeats only after the repeat cooldown', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-attention-repeat-'))
  try {
    const { WorkerSupervisor } = require('../src/electron/worker-supervisor.cjs')
    const { PlatformLoopRuntime } = require('../src/electron/platform-loop-runtime.cjs')
    const store = new PlatformGoalStore({ file: path.join(root, 'state.json') })
    const goal = store.createGoal({ objective: '重复提醒', conversationId: 'conv-rep', requiredTasks: ['T-1'] })
    const adapter = { id: 'fake-platform', async send() { return { accepted: true, state: 'queued' } }, async observe() { return { state: 'queued', events: [] } } }
    const supervisor = new WorkerSupervisor({ store, adapter })
    const oldIso = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    supervisor.sessions.set('dsp-old', { dispatchId: 'dsp-old', conversationId: 'conv-rep', goalId: goal.id, taskId: 'T-1', todoId: null, nativeSessionId: 'native-old', state: 'queued', terminal: false, createdAt: oldIso, stateChangedAt: new Date().toISOString(), lastObservedAt: new Date().toISOString(), cancelSource: null, executionUnit: null })
    store.appendEvent({ conversationId: 'conv-rep', goalId: goal.id, dispatchId: 'dsp-old', type: 'accepted', payload: { text: '旧证据' }, evidence: { source: 'native-session' }, createdAt: oldIso, dedupeKey: 'old-accepted' })
    const prompts = []
    const runtime = new PlatformLoopRuntime({
      store, supervisors: [supervisor],
      mainAgent: { async isBusy() { return false }, async send(text, meta) { prompts.push({ text, meta }); return true } },
      getGoalContext: async () => ({ taskStatuses: { 'T-1': 'doing' }, openUserGates: [], readyWorkExists: true, budgetAllowed: true }),
      attentionReceiptMs: 10, attentionNoProgressMs: 10, attentionUnavailableMs: 10, attentionRepeatMs: 60, autoContinueCooldownMs: 0, maxAutoContinueWithoutProgress: 5,
    })
    const attention = () => store.listEvents({ conversationId: 'conv-rep', goalId: goal.id }).filter(event => event.type === 'needs_attention')
    await runtime.tick()
    assert.equal(attention().length, 1)
    const first = attention()[0]
    store.markEventsDelivered([first.id]); store.markEventsAcknowledged([first.id])
    await runtime.tick()
    assert.equal(attention().length, 1, 'an acknowledged attention must not repeat before the cooldown')
    await new Promise(resolve => setTimeout(resolve, 80))
    await runtime.tick()
    assert.equal(attention().length, 2, 'a still-stuck session must re-alert after the cooldown')
    assert.equal(prompts.length >= 2, true, 'the repeated attention must wake the main agent again')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
