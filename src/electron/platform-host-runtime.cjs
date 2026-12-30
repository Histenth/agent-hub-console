'use strict'

// Host-owned platform loop service. It is the single coordinator for goals,
// native worker adapters, the dispatch ledger, the persistent event queue and
// the main Agent. MCP/session children only reach it through the authenticated
// loopback bridge; they never write platform state files themselves.

const fs = require('node:fs')
const path = require('node:path')
const dispatchLedger = require('./dispatch-ledger.cjs')
const { PlatformGoalStore, isDecisionEvent } = require('./platform-goal.cjs')
const { WorkerSupervisor, TERMINAL_STATES } = require('./worker-supervisor.cjs')
const { PlatformLoopRuntime } = require('./platform-loop-runtime.cjs')
const { adapterSupportsLocalFiles, createHandoffPackage, verifyHandoffResult } = require('./handoff-package.cjs')
const planModel = require('./platform-plan.cjs')

function clean(value) { return String(value ?? '').trim() }
function nowIso() { return new Date().toISOString() }
function limit(value, max = 12000) { const text = String(value ?? ''); return text.length > max ? text.slice(0, max) + '…' : text }

function executionUnitForAdapter(adapter) {
  const value = adapter && adapter.capabilities && adapter.capabilities.executionUnit
  if (!value || !['single', 'team'].includes(value.mode)) {
    return { mode: 'unknown', internalActivityVisible: false, internalBudgetCovered: false, internalCancelCovered: false }
  }
  return {
    mode: value.mode,
    internalActivityVisible: value.internalActivityVisible === true,
    internalBudgetCovered: value.internalBudgetCovered === true,
    internalCancelCovered: value.internalCancelCovered === true,
  }
}

function createPlatformHostRuntime(options = {}) {
  if (!(options.store instanceof PlatformGoalStore)) throw new Error('createPlatformHostRuntime 需要 PlatformGoalStore')
  if (typeof options.resolveConversation !== 'function') throw new Error('createPlatformHostRuntime 需要 resolveConversation')
  if (!options.mainAgent || typeof options.mainAgent.send !== 'function') throw new Error('createPlatformHostRuntime 需要主 Agent 发送入口')
  if (!options.adapters || typeof options.adapters !== 'object') throw new Error('createPlatformHostRuntime 需要 WorkerAdapter')
  const store = options.store
  const ledger = options.ledger || dispatchLedger
  const resolveConversation = options.resolveConversation
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now()
  const getQuota = typeof options.getQuota === 'function' ? options.getQuota : null
  const authorizeDispatch = typeof options.authorizeDispatch === 'function' ? options.authorizeDispatch : null
  const getTaskStatuses = typeof options.getTaskStatuses === 'function' ? options.getTaskStatuses : async () => ({})
  const getTaskResolutions = typeof options.getTaskResolutions === 'function' ? options.getTaskResolutions : async () => ({})
  const getOpenUserGates = typeof options.getOpenUserGates === 'function' ? options.getOpenUserGates : async () => []
  const getBudgetAllowed = typeof options.getBudgetAllowed === 'function' ? options.getBudgetAllowed : async () => true
  const getReadyWorkExists = typeof options.getReadyWorkExists === 'function' ? options.getReadyWorkExists : async () => false
  const adapters = Object.values(options.adapters).filter(Boolean)
  const supervisors = adapters.map(adapter => new WorkerSupervisor({ store, adapter }))
  const byPlatform = new Map(supervisors.map(supervisor => [supervisor.adapter.id, supervisor]))
  const report = (level, message, extra = {}) => {
    if (typeof options.onAlert === 'function') { try { options.onAlert({ level, message, ...extra }) } catch {} }
  }
  const onDispatchTerminal = typeof options.onDispatchTerminal === 'function' ? options.onDispatchTerminal : null

  function conversationFor(conversationId) {
    const id = clean(conversationId)
    if (!id) throw new Error('缺少 conversationId')
    const conversation = resolveConversation(id)
    if (!conversation) throw new Error('找不到 AgentHub 会话：' + id)
    return conversation
  }

  function goalForConversation(conversationId, goalId) {
    if (clean(goalId)) {
      const goal = store.getGoal(goalId)
      if (!goal) throw new Error('找不到平台目标：' + goalId)
      if (goal.conversationId !== clean(conversationId)) throw new Error('目标不属于当前会话')
      return goal
    }
    const goals = store.listGoals({ conversationId })
      .filter(goal => goal.status === 'active' || goal.status === 'waiting_user')
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    return goals[0] || null
  }

  function findDispatchSession(dispatchId) {
    for (const supervisor of supervisors) {
      const session = supervisor.session(dispatchId)
      if (session) return { supervisor, session }
    }
    return null
  }

  function dispatchSnapshot(projectRoot) {
    try { return ledger.snapshot(projectRoot) } catch { return { dispatches: [] } }
  }

  function planTodoForDispatch(session) {
    if (!session || !session.todoId || !session.goalId) return null
    const goal = store.getGoal(session.goalId)
    if (!goal || !goal.plan) return null
    const todo = (goal.plan.todos || []).find(item => item.id === session.todoId)
    return todo ? { goal, todo } : null
  }

  async function syncLedger() {
    const snapshots = new Map()
    for (const supervisor of supervisors) {
      for (const session of supervisor.listSessions()) {
        let conversation, projectRoot
        try { conversation = conversationFor(session.conversationId); projectRoot = conversation.projectRoot } catch { continue }
        if (!projectRoot) continue
        if (!snapshots.has(projectRoot)) snapshots.set(projectRoot, dispatchSnapshot(projectRoot))
        const dispatch = snapshots.get(projectRoot).dispatches.find(item => item.id === session.dispatchId)
        if (!dispatch) continue
        if (TERMINAL_STATES.has(session.state)) {
          if (['delivered', 'failed', 'cancelled'].includes(dispatch.status)) continue
          const terminalEvent = store.listEvents({ conversationId: session.conversationId, goalId: session.goalId || undefined, dispatchId: session.dispatchId })
            .filter(event => ['final', 'failed', 'cancelled'].includes(event.type))
            .sort((a, b) => b.seq - a.seq)[0] || null
          const status = session.state === 'completed' ? 'delivered' : session.state === 'cancelled' ? 'cancelled' : 'failed'
          const payload = terminalEvent && terminalEvent.payload || {}
          const linkedPlan = planTodoForDispatch(session)
          let handoffResult = null
          if (status === 'delivered' && dispatch.handoff && dispatch.handoff.mode === 'package') {
            const verification = verifyHandoffResult(dispatch.handoff, {
              handoffId: dispatch.handoff.handoffId, dispatchId: session.dispatchId, packageVersion: dispatch.handoff.packageVersion,
            })
            handoffResult = {
              checkedAt: nowIso(), ok: verification.ok, errors: verification.errors,
              manifestPath: verification.manifestPath, resultPath: verification.resultPath,
              packageHashMatched: verification.packageHashMatched,
              resultStatus: verification.result && verification.result.status || null,
              todoCount: verification.result && Array.isArray(verification.result.todos) ? verification.result.todos.length : null,
            }
            if (!verification.ok) {
              try {
                store.appendEvent({
                  conversationId: session.conversationId, goalId: session.goalId, dispatchId: session.dispatchId,
                  platformId: supervisor.adapter.id, nativeSessionId: session.nativeSessionId || null,
                  taskId: session.taskId || null, todoId: session.todoId || null, workOrderId: session.workOrderId || null,
                  workOrderVersion: session.workOrderVersion === undefined ? null : session.workOrderVersion, stepId: session.stepId || null,
                  type: 'needs_attention',
                  payload: {
                    reason: 'handoff-result-invalid',
                    message: '子 Agent 已交付，但宿主核对交接包或 outbox/result.json 未通过；请按错误清单查证，不能直接当作验收完成。',
                    errors: verification.errors, manifestPath: verification.manifestPath, resultPath: verification.resultPath,
                  },
                  evidence: { source: 'host:handoff-result', workerTerminal: true, packageHashMatched: verification.packageHashMatched },
                  dedupeKey: ['attention', 'handoff-result', session.dispatchId, 'invalid'].join(':'),
                })
              } catch (error) {
                report('error', '记录交接包结果校验提醒失败：' + (error && error.message ? error.message : String(error)), { stage: 'handoff-result', dispatchId: session.dispatchId })
              }
            }
          }
          if (linkedPlan && !['completed', 'cancelled'].includes(linkedPlan.goal.status) && linkedPlan.todo.activeDispatchId === session.dispatchId) {
            try {
              if (status === 'delivered') {
                const evidence = []
                if (clean(payload.text)) evidence.push('final: ' + String(payload.text).slice(0, 2000))
                if (handoffResult) evidence.push('handoff-result: ' + (handoffResult.ok ? 'valid' : 'invalid'))
                store.recordGoalTodoDelivery(linkedPlan.goal.id, linkedPlan.todo.id, {
                  dispatchId: session.dispatchId, at: nowIso(), summary: clean(payload.text).slice(0, 1000), evidence,
                })
              } else {
                store.recordGoalTodoFailure(linkedPlan.goal.id, linkedPlan.todo.id, {
                  dispatchId: session.dispatchId, at: nowIso(), status: status === 'cancelled' ? 'blocked' : 'failed',
                  reason: clean(payload.error || payload.message) || (status === 'cancelled' ? '子 Agent 已取消' : '原生适配器报告失败'),
                  source: status === 'cancelled' ? (clean(session.cancelSource || payload.cancelSource) || 'platform') : 'adapter-event',
                })
                if (linkedPlan.todo.workOrderId && linkedPlan.todo.stepId && typeof ledger.getOrder === 'function' && typeof ledger.setOrderStep === 'function') {
                  const order = ledger.getOrder(projectRoot, linkedPlan.todo.workOrderId)
                  if (order && Number(linkedPlan.todo.workOrderVersion) === Number(order.currentVersion)) {
                    ledger.setOrderStep(projectRoot, linkedPlan.todo.workOrderId, { stepId: linkedPlan.todo.stepId, status: 'blocked', actor: 'host:worker-terminal', version: order.currentVersion })
                  }
                }
              }
            } catch (error) {
              report('error', '同步待办终态失败：' + (error && error.message ? error.message : String(error)), { stage: 'plan-todo-terminal', dispatchId: session.dispatchId, todoId: session.todoId })
            }
          }
          try {
            ledger.finishDispatch(projectRoot, session.dispatchId, {
              at: nowIso(), status, sessionId: session.nativeSessionId || null,
              responseExcerpt: status === 'delivered' ? (payload.text || '') : (payload.error || payload.text || ''),
              error: status === 'failed' ? (payload.error || '原生适配器报告失败') : null,
              terminalSource: 'adapter-event',
              durationMs: Date.parse(terminalEvent && terminalEvent.createdAt || '') - Date.parse(dispatch.createdAt || '') || null,
              handoffResult,
              ...(status === 'cancelled' ? { cancelSource: clean(session.cancelSource || payload.cancelSource) || 'platform' } : {}),
            })
          } catch {}
          if (onDispatchTerminal) {
            const info = {
              platformId: supervisor.adapter.id, dispatchId: session.dispatchId, nativeSessionId: session.nativeSessionId || null,
              conversationId: session.conversationId, projectRoot, goalId: session.goalId || null, taskId: session.taskId || null,
              todoId: session.todoId || null, status, terminalSource: 'adapter-event', handoffResult,
            }
            try {
              const pending = onDispatchTerminal(info)
              if (pending && typeof pending.catch === 'function') pending.catch(error => report('error', '派发终态归档钩子失败：' + (error && error.message ? error.message : String(error)), { stage: 'on-dispatch-terminal', dispatchId: session.dispatchId }))
            } catch (error) {
              report('error', '派发终态归档钩子失败：' + (error && error.message ? error.message : String(error)), { stage: 'on-dispatch-terminal', dispatchId: session.dispatchId })
            }
          }
          continue
        }
        if (['generating', 'tool_running', 'needs_input'].includes(session.state)) {
          const progressPlan = planTodoForDispatch(session)
          if (progressPlan && progressPlan.todo.status === 'assigned' && progressPlan.todo.activeDispatchId === session.dispatchId) {
            try { store.updateGoalTodoProgress(progressPlan.goal.id, progressPlan.todo.id, { dispatchId: session.dispatchId, at: nowIso() }) }
            catch (error) { report('error', '同步待办进展失败：' + (error && error.message ? error.message : String(error)), { stage: 'plan-todo-progress', dispatchId: session.dispatchId, todoId: session.todoId }) }
          }
          if (['pending', 'sent'].includes(dispatch.status)) {
            try { ledger.markDispatchRunning(projectRoot, session.dispatchId, { at: nowIso(), sessionId: session.nativeSessionId || null }) } catch {}
          }
        }
      }
    }
    persistRecovery()
  }


  // ---- Host restart recovery ----
  // Only the host writes this file. In-flight worker sessions and each adapter's
  // opaque observation cursor are saved here. A restart must reattach to the
  // same native session, never send the dispatch again. If an adapter cannot be
  // reattached, the dispatch is cancelled with explicit host-restart evidence
  // and reported to the main Agent as a decision event rather than dropped.
  const recoveryFile = options.recoveryFile
    ? path.resolve(String(options.recoveryFile))
    : (store.file ? path.join(path.dirname(store.file), 'workers.json') : null)

  function recoverySnapshots() {
    const sessions = []
    for (const supervisor of supervisors) {
      for (const session of supervisor.activeSessions()) {
        const adapterState = typeof supervisor.adapter.exportState === 'function' ? supervisor.adapter.exportState(session.dispatchId) : null
        sessions.push({ ...session, platformId: supervisor.adapter.id, adapterState })
      }
    }
    return { version: 1, updatedAt: nowIso(), sessions }
  }

  function persistRecovery() {
    if (!recoveryFile) return
    try {
      fs.mkdirSync(path.dirname(recoveryFile), { recursive: true })
      const temporary = recoveryFile + '.' + process.pid + '.' + Date.now() + '.tmp'
      fs.writeFileSync(temporary, JSON.stringify(recoverySnapshots(), null, 2) + '\n', 'utf8')
      fs.renameSync(temporary, recoveryFile)
    } catch (error) {
      report('error', '保存 Worker 重启恢复状态失败：' + (error && error.message ? error.message : String(error)), { stage: 'recovery-save' })
    }
  }

  function recoverFromDisk() {
    if (!recoveryFile || !fs.existsSync(recoveryFile)) return { restored: 0, cancelled: 0, skipped: 0 }
    let data
    try {
      data = JSON.parse(fs.readFileSync(recoveryFile, 'utf8'))
      if (!data || data.version !== 1 || !Array.isArray(data.sessions)) throw new Error('格式无效')
    } catch (error) {
      const archive = recoveryFile + '.corrupt-' + Date.now()
      try { fs.renameSync(recoveryFile, archive) } catch {}
      report('alert', 'Worker 重启恢复文件损坏，已归档且没有静默清空；平台重新开始记录：' + archive, { stage: 'recovery-read' })
      return { restored: 0, cancelled: 0, skipped: 0, error: error && error.message ? error.message : String(error), archive }
    }
    let restored = 0, cancelled = 0, skipped = 0
    for (const snapshot of data.sessions) {
      const dispatchId = clean(snapshot && snapshot.dispatchId)
      const conversationId = clean(snapshot && snapshot.conversationId)
      const goalId = clean(snapshot && snapshot.goalId)
      const platformId = clean(snapshot && snapshot.platformId)
      if (!dispatchId || !conversationId || !goalId || !platformId) { skipped += 1; continue }
      const goal = store.getGoal(goalId)
      if (!goal || ['completed', 'cancelled'].includes(goal.status)) { skipped += 1; continue }
      const supervisor = byPlatform.get(platformId)
      if (!supervisor) { skipped += 1; continue }
      try {
        if (typeof supervisor.adapter.restore !== 'function') throw new Error('该平台适配器不支持重启恢复')
        const rehydrated = supervisor.adapter.restore(snapshot)
        if (rehydrated && rehydrated.supported === false) throw new Error(rehydrated.reason || '适配器拒绝恢复')
        supervisor.restoreSession(snapshot)
        restored += 1
      } catch (error) {
        const message = '宿主重启后无法恢复在途 ' + platformId + ' 派发 ' + dispatchId + '（未重发）：' + (error && error.message ? error.message : String(error))
        try {
          store.appendEvent({
            conversationId, goalId, dispatchId, platformId,
            nativeSessionId: snapshot.nativeSessionId || null,
            taskId: snapshot.taskId || null, todoId: snapshot.todoId || null, workOrderId: snapshot.workOrderId || null, stepId: snapshot.stepId || null,
            type: 'cancelled',
            payload: { reason: 'host-restart-unrecoverable', message, cancelSource: 'host-restart' },
            evidence: { source: 'host-restart', recoverable: false, previousState: snapshot.state || null },
            dedupeKey: platformId + ':' + dispatchId + ':host-restart-unrecoverable',
          })
        } catch {}
        try {
          const conversation = conversationFor(conversationId)
          if (conversation && conversation.projectRoot) ledger.finishDispatch(conversation.projectRoot, dispatchId, {
            at: nowIso(), status: 'cancelled', sessionId: snapshot.nativeSessionId || null,
            error: message, terminalSource: 'host-restart-unrecoverable',
          })
        } catch {}
        if (snapshot.todoId) {
          try {
            const goal = store.getGoal(goalId)
            const todo = goal && goal.plan && (goal.plan.todos || []).find(item => item.id === snapshot.todoId)
            if (todo && todo.activeDispatchId === dispatchId) {
              store.recordGoalTodoFailure(goalId, snapshot.todoId, { dispatchId, status: 'blocked', reason: 'host-restart-unrecoverable', source: 'host-restart' })
            }
          } catch (error) { report('error', '重启取消后同步待办受阻失败：' + (error && error.message ? error.message : String(error)), { stage: 'recovery', dispatchId, todoId: snapshot.todoId }) }
        }
        report('alert', message, { stage: 'recovery', dispatchId, platformId, goalId })
        cancelled += 1
      }
    }
    persistRecovery()
    return { restored, cancelled, skipped }
  }

  function activeDispatchCount(goalId) {
    let count = 0
    for (const supervisor of supervisors) count += supervisor.activeSessions().filter(session => session.goalId === goalId).length
    return count
  }

  async function getGoalContext(goal) {
    const rawStatuses = await getTaskStatuses(goal)
    const rawResolutions = await getTaskResolutions(goal)
    const rawTaskStatuses = rawStatuses && typeof rawStatuses === 'object' ? rawStatuses : {}
    const required = Array.isArray(goal.requiredTasks) ? goal.requiredTasks : []
    const rawResolved = rawResolutions && rawResolutions.resolved && typeof rawResolutions.resolved === 'object' ? rawResolutions.resolved : {}
    const rawUnresolved = rawResolutions && rawResolutions.unresolved && typeof rawResolutions.unresolved === 'object' ? rawResolutions.unresolved : {}
    const taskResolutions = { resolved: {}, unresolved: {} }
    for (const taskId of required) {
      const item = rawResolved[taskId]
      if (item && clean(item.resolution) === 'superseded_by_continuation' && clean(item.supersededBy)) taskResolutions.resolved[taskId] = item
      else if (rawUnresolved[taskId]) taskResolutions.unresolved[taskId] = rawUnresolved[taskId]
    }
    const taskStatuses = { ...rawTaskStatuses }
    for (const taskId of Object.keys(taskResolutions.resolved)) taskStatuses[taskId] = 'done'
    const openUserGates = await getOpenUserGates(goal)
    const readyWorkExists = await getReadyWorkExists(goal)
    const budgetAllowed = await getBudgetAllowed(goal)
    const plan = goal.plan ? planModel.planProgress(goal.plan) : null
    return {
      taskStatuses,
      rawTaskStatuses,
      taskResolutions,
      plan: plan ? { complete: plan.complete, pendingTodoCount: plan.pendingTodoCount, pendingNodeCount: plan.pendingNodeCount, resolvedTodoCount: plan.resolvedTodoCount, nodes: plan.nodes.map(node => ({ id: node.id, title: node.title, status: node.status, dependsOn: node.dependsOn })), todos: plan.todos.map(todo => ({ id: todo.id, nodeId: todo.nodeId, title: todo.title, owner: todo.owner, status: todo.status, resolution: todo.resolution || null, supersededBy: todo.supersededBy || null, failure: todo.failure || null })) } : null,
      openUserGates: Array.isArray(openUserGates) ? openUserGates : [],
      readyWorkExists: Boolean(readyWorkExists),
      budgetAllowed: budgetAllowed !== false,
    }
  }

  async function verifyGoalCompletion(goal, context) {
    const statuses = context.taskStatuses || {}
    const rawStatuses = context.rawTaskStatuses || statuses
    const resolutions = context.taskResolutions || { resolved: {}, unresolved: {} }
    const required = Array.isArray(goal.requiredTasks) ? goal.requiredTasks : []
    const plan = goal.plan && Array.isArray(goal.plan.nodes) && Array.isArray(goal.plan.todos) ? planModel.planProgress(goal.plan) : null
    const unfinished = required.filter(taskId => clean(statuses[taskId]) !== 'done')
    if (!required.length && !plan) return { ok: false, reason: 'no-required-tasks' }
    if (unfinished.length) return { ok: false, reason: 'required-tasks-unfinished', tasks: unfinished }
    if (plan && !plan.complete) {
      return {
        ok: false, reason: 'plan-incomplete',
        pendingTodoIds: plan.todos.filter(todo => !planModel.todoIsResolved(goal.plan, todo)).map(todo => todo.id),
        pendingNodeIds: plan.nodes.filter(node => node.status !== 'done').map(node => node.id),
      }
    }
    if (activeDispatchCount(goal.id) > 0) return { ok: false, reason: 'workers-in-flight' }
    const pending = store.listEvents({ goalId: goal.id, conversationId: goal.conversationId, decisionOnly: true, unacknowledgedOnly: true })
    if (pending.length) return { ok: false, reason: 'unhandled-worker-events' }
    if (Array.isArray(context.openUserGates) && context.openUserGates.length) return { ok: false, reason: 'open-user-gates' }
    return {
      ok: true, evidence: {
        requiredTasks: goal.requiredTasks,
        taskStatuses: Object.fromEntries(goal.requiredTasks.map(taskId => [taskId, clean(statuses[taskId])])),
        rawTaskStatuses: Object.fromEntries(goal.requiredTasks.map(taskId => [taskId, clean(rawStatuses[taskId])])),
        taskResolutions: Object.fromEntries(goal.requiredTasks.filter(taskId => resolutions.resolved[taskId]).map(taskId => [taskId, resolutions.resolved[taskId]])),
        unresolvedTaskResolutions: Object.fromEntries(required.filter(taskId => resolutions.unresolved[taskId]).map(taskId => [taskId, resolutions.unresolved[taskId]])),
        plan: plan ? { complete: plan.complete, nodes: plan.nodes.map(node => ({ id: node.id, title: node.title, status: node.status, dependsOn: node.dependsOn })), todos: plan.todos.map(todo => ({ id: todo.id, nodeId: todo.nodeId, title: todo.title, owner: todo.owner, status: todo.status, resolution: todo.resolution || null, supersededBy: todo.supersededBy || null, acceptedAt: todo.acceptedAt || null })) } : null,
        openUserGates: 0, unhandledEvents: 0, inFlightWorkers: 0, verifiedAt: nowIso(),
      },
    }
  }

  const mainAgent = {
    async isBusy() {
      if (typeof options.mainAgent.isBusy !== 'function') return false
      return Boolean(await options.mainAgent.isBusy())
    },
    async send(text, meta) {
      if (typeof options.canHandleGoal === 'function' && meta && meta.goal && !(await options.canHandleGoal(meta.goal))) return false
      return options.mainAgent.send(text, meta)
    },
  }

  const runtime = new PlatformLoopRuntime({
    store, supervisors, mainAgent,
    canHandleGoal: options.canHandleGoal,
    getGoalContext,
    verifyGoalCompletion,
    onSupervisorsPolled: syncLedger,
    autoContinueCooldownMs: options.autoContinueCooldownMs,
    attentionReceiptMs: options.attentionReceiptMs,
    attentionNoProgressMs: options.attentionNoProgressMs,
    attentionUnavailableMs: options.attentionUnavailableMs,
    attentionRepeatMs: options.attentionRepeatMs,
    maxAutoContinueWithoutProgress: options.maxAutoContinueWithoutProgress,
    pollIntervalMs: options.pollIntervalMs,
    onError: (error, context) => report('error', error && error.message ? error.message : String(error), context || {}),
    onAlert: (goal, decision, context) => report('alert', '平台目标需要处理：' + (decision && decision.reason ? decision.reason : 'unknown'), { goalId: goal.id, decision }),
    onEventDelivered: options.onEventDelivered,
    onAutoContinue: options.onAutoContinue,
    onGoalCompleted: options.onGoalCompleted,
  })

  async function createGoal(params = {}) {
    const conversation = conversationFor(params.conversationId)
    return store.createGoal({
      ...params, conversationId: conversation.id, projectId: conversation.projectId || null, projectRoot: conversation.projectRoot || null,
    })
  }

  async function goalState(params = {}) {
    const conversation = conversationFor(params.conversationId)
    const goal = goalForConversation(conversation.id, params.goalId)
    if (!goal) return { goal: null, events: [], workers: [] }
    const events = store.listEvents({ conversationId: conversation.id, goalId: goal.id }).slice(-200)
    const workers = []
    for (const supervisor of supervisors) {
      for (const session of supervisor.listSessions()) {
        if (session.goalId !== goal.id) continue
        workers.push({ ...session, platformId: supervisor.adapter.id, lastEvents: store.listEvents({ dispatchId: session.dispatchId, goalId: goal.id }).slice(-8) })
      }
    }
    return { goal, plan: goal ? store.getGoalPlan(goal.id) : null, events, workers }
  }

  // Serialize dispatch preparation+send per conversation+platform: two requests
  // can both pass the lock-free pre-checks/quota wait/authorization, then both
  // reach the adapter. The mutex keeps the whole guarded path single-flight.
  const dispatchLocks = new Map()
  function withDispatchLock(key, work) {
    const previous = dispatchLocks.get(key) || Promise.resolve()
    const run = previous.then(() => work())
    const tail = run.then(() => undefined, () => undefined)
    dispatchLocks.set(key, tail)
    tail.then(() => { if (dispatchLocks.get(key) === tail) dispatchLocks.delete(key) })
    return run
  }
  async function workerSend(params = {}) {
    const key = clean(params.conversationId) + '|' + clean(params.platformId)
    return withDispatchLock(key, () => workerSendUnlocked(params))
  }
  async function workerSendUnlocked(params = {}) {
    const conversation = conversationFor(params.conversationId)
    const platformId = clean(params.platformId)
    if (!platformId) throw new Error('worker_send 需要 platformId')
    const workers = conversation.group && Array.isArray(conversation.group.workerPlatformIds) ? conversation.group.workerPlatformIds : []
    if (!workers.includes(platformId)) throw new Error('平台未在当前主 Agent 编组中启用为子 Agent：' + platformId)
    const supervisor = byPlatform.get(platformId)
    if (!supervisor) throw new Error('没有已注册的原生 WorkerAdapter：' + platformId)
    const executionUnit = executionUnitForAdapter(supervisor.adapter)
    const text = clean(params.text)
    if (!text) throw new Error('worker_send 的 text 不能为空')
    const goal = goalForConversation(conversation.id, params.goalId)
    if (!goal) throw new Error('当前会话没有平台 Goal，不能派发')
    if (goal.status !== 'active') throw new Error('平台目标不在 active 状态，不能派发：' + goal.id)
    const projectRoot = conversation.projectRoot
    if (!projectRoot) throw new Error('当前会话没有项目目录')
    const attempt = {
      taskId: params.taskId ? String(params.taskId) : null,
      todoId: params.todoId ? String(params.todoId) : null,
      workOrderId: params.workOrderId ? String(params.workOrderId) : null,
      workOrderVersion: params.workOrderVersion === undefined || params.workOrderVersion === null || params.workOrderVersion === '' || !Number.isFinite(Number(params.workOrderVersion)) ? null : Number(params.workOrderVersion),
      stepId: params.stepId ? String(params.stepId) : null,
    }
    if (attempt.todoId) {
      const plan = goal.plan ? store.getGoalPlan(goal.id) : null
      if (!plan) throw new Error('指定了 todoId，但目标没有节点/待办计划')
      const todo = plan.todos.find(item => item.id === attempt.todoId)
      if (!todo) throw new Error('目标计划中没有该待办：' + attempt.todoId)
      if (!todo.owner) throw new Error('待办尚未指定负责人：' + attempt.todoId)
      if (todo.owner !== platformId) throw new Error('待办 ' + attempt.todoId + ' 的负责人是 ' + todo.owner + '，不能派给 ' + platformId)
      if (planModel.todoIsResolved(goal.plan, todo)) throw new Error('待办已完成，不能再派发：' + attempt.todoId)
      if (todo.activeDispatchId) throw new Error('待办已有在途派发：' + todo.activeDispatchId)
      if (!['assigned', 'blocked', 'failed'].includes(todo.status)) throw new Error('待办状态 ' + todo.status + ' 不能派发；先验收或重新分配')
      if (todo.workOrderId) {
        if (attempt.workOrderId && attempt.workOrderId !== todo.workOrderId) throw new Error('待办 ' + attempt.todoId + ' 关联工作单 ' + todo.workOrderId + '，与派发的 ' + attempt.workOrderId + ' 不一致')
        if (todo.stepId && attempt.stepId && attempt.stepId !== todo.stepId) throw new Error('待办 ' + attempt.todoId + ' 关联步骤 ' + todo.stepId + '，与派发的 ' + attempt.stepId + ' 不一致')
        if (todo.workOrderVersion !== null && attempt.workOrderVersion !== null && Number(todo.workOrderVersion) !== Number(attempt.workOrderVersion)) throw new Error('待办 ' + attempt.todoId + ' 关联工作单版本 ' + todo.workOrderVersion + '，与派发的 ' + attempt.workOrderVersion + ' 不一致')
        attempt.workOrderId = todo.workOrderId
        if (todo.workOrderVersion !== null) attempt.workOrderVersion = todo.workOrderVersion
        if (todo.stepId) attempt.stepId = todo.stepId
      }
    }
    if (ledger.findBlockingGate) {
      const blockingGate = ledger.findBlockingGate(projectRoot, { workOrderId: attempt.workOrderId, taskId: attempt.taskId })
      if (blockingGate) throw new Error('存在未解决的决策门（' + blockingGate.id + '）：' + (blockingGate.reason || blockingGate.question))
    }
    if (ledger.assertOrderDispatchTarget) {
      const problem = ledger.assertOrderDispatchTarget(projectRoot, { ...attempt, platformId })
      if (problem) throw new Error(problem)
    }
    const requestHash = ledger.hashText(text)
    const dedupeKey = ledger.buildDedupeKey({ projectId: conversation.projectId || projectRoot, conversationId: conversation.id, platformId, requestHash, ...attempt })
    const previous = ledger.findLatestByDedupeKey(projectRoot, dedupeKey)
    if (previous && params.confirmRetry !== true) {
      throw new Error('相同派发键已有记录（dispatchId=' + previous.id + '，状态=' + previous.status + '）。未重复发送；确认前一次未送达后，才可设置 confirmRetry=true。')
    }
    // Budget/concurrency guard: one in-flight dispatch per platform per goal.
    // Different platforms may still run concurrently. This prevents a second
    // same-platform dispatch from overlapping consumption while the first is
    // still running; the caller must wait for its platform event or resolve it.
    const activeSamePlatform = supervisor.activeSessions().filter(session => session.goalId === goal.id)
    if (activeSamePlatform.length) {
      throw new Error('该平台在此平台目标下已有在途派发（' + activeSamePlatform.map(session => session.dispatchId).join('、') + '）。为避免同平台重叠消费预算和重复执行，本次未发送；请等待宿主回传结果，或先核对现有派发。')
    }
    const quota = getQuota ? await getQuota(platformId, { refresh: true, autoRefresh: true, projectRoot }) : null
    if (quota && quota.status === 'empty') throw new Error('平台额度已耗尽，未发送：' + platformId)
    if (authorizeDispatch) {
      const authorization = await authorizeDispatch({ platformId, conversation, goal, quota, request: params })
      if (!authorization || authorization.ok !== true) throw new Error((authorization && authorization.reason) || '当前派发未获授权')
    }
    let boundWorkerSessionId = params.workerSessionId || null
    if (!boundWorkerSessionId && typeof ledger.workerSessionFor === 'function') {
      try { const binding = ledger.workerSessionFor(projectRoot, { conversationId: conversation.id, platformId }); boundWorkerSessionId = binding && binding.sessionId ? binding.sessionId : null } catch {}
    }
    let dispatch
    try {
      // Register under the SAME business lock the ledger guards use: the host's
      // earlier checks ran before quota reads and user authorization, so a freeze
      // or another dispatch may have appeared in the meantime. Re-check atomically.
      dispatch = ledger.beginDispatchGuarded(projectRoot, {
        at: nowIso(), platformId, conversationId: conversation.id, projectId: conversation.projectId || null,
        ...attempt, dedupeKey, requestHash, text, executionUnit, confirmRetry: params.confirmRetry === true,
        retryOf: previous && params.confirmRetry === true ? previous.id : null, dedupeStrict: true, conversationSingleFlight: true, sessionId: boundWorkerSessionId,
      })
    } catch (error) { throw new Error('无法写入派发记录，未发送：' + (error && error.message ? error.message : String(error))) }
    let todoDispatchStarted = false
    if (attempt.todoId) {
      try {
        store.beginGoalTodoDispatch(goal.id, attempt.todoId, { dispatchId: dispatch.id, platformId: platformId })
        todoDispatchStarted = true
      } catch (error) {
        const message = error && error.message ? error.message : String(error)
        try { ledger.finishDispatch(projectRoot, dispatch.id, { at: nowIso(), status: 'failed', error: 'plan-todo: ' + message, terminalSource: 'host-send' }) } catch {}
        const failure = new Error('待办不能开始派发（dispatchId=' + dispatch.id + '）：' + message)
        failure.dispatchId = dispatch.id
        throw failure
      }
    }
    const releaseTodoDispatch = (reason) => {
      if (!todoDispatchStarted) return
      try { store.releaseGoalTodoDispatch(goal.id, attempt.todoId, { dispatchId: dispatch.id, reason }) } catch {}
      todoDispatchStarted = false
    }
    let handoff = { mode: 'inline', reason: 'adapter-no-local-files' }
    let outboundText = text
    if (adapterSupportsLocalFiles(supervisor.adapter)) {
      try {
        const pkg = createHandoffPackage({
          projectRoot, goal, dispatch, text, acceptanceCriteria: params.acceptanceCriteria, skills: params.skills || [], now: nowIso(),
        })
        handoff = {
          mode: 'package', handoffId: pkg.handoffId, packageVersion: pkg.packageVersion, dir: pkg.dir, relativeDir: pkg.relativeDir,
          manifestPath: pkg.manifestPath, briefPath: pkg.briefPath, acceptancePath: pkg.acceptancePath, resultPath: pkg.resultPath,
          packageHash: pkg.packageHash, triggerToken: pkg.triggerToken,
        }
        outboundText = pkg.triggerText
      } catch (error) {
        const message = error && error.message ? error.message : String(error)
        releaseTodoDispatch('handoff-package: ' + message)
        try { ledger.finishDispatch(projectRoot, dispatch.id, { at: nowIso(), status: 'failed', error: 'handoff-package: ' + message, terminalSource: 'host-send' }) } catch {}
        const failure = new Error('无法生成交接包，未发送（dispatchId=' + dispatch.id + '）：' + message)
        failure.dispatchId = dispatch.id
        throw failure
      }
    }
    let result
    try {
      result = await runtime.sendWorker(platformId, {
        dispatchId: dispatch.id, conversationId: conversation.id, goalId: goal.id, projectRoot, projectId: conversation.projectId || null,
        taskId: attempt.taskId, todoId: attempt.todoId, workOrderId: attempt.workOrderId, workOrderVersion: attempt.workOrderVersion, stepId: attempt.stepId, executionUnit,
        text: outboundText, cwd: projectRoot, workerSessionId: boundWorkerSessionId, modelSelection: params.modelSelection || null, skills: params.skills || [],
      })
    } catch (error) {
      const message = error && error.message ? error.message : String(error)
      const uncertain = Boolean(error && (error.uncertain || error.deliveryUnconfirmed))
      if (uncertain) {
        // The native message may already have been submitted. Never mark it failed
        // or release the todo (that would let the host send it again); keep the
        // dispatch uncertain and the todo bound to it until it is verified.
        try {
          if (typeof ledger.auditExternalReceipt === 'function') ledger.auditExternalReceipt(projectRoot, { at: nowIso(), dispatchId: dispatch.id, outcome: 'uncertain', workOrderId: attempt.workOrderId, workOrderVersion: attempt.workOrderVersion, stepId: attempt.stepId, sessionId: (error && error.sessionId) || null, message, source: 'host-send', actor: 'host' })
          else ledger.finishDispatch(projectRoot, dispatch.id, { at: nowIso(), status: 'uncertain', error: message, terminalSource: 'host-send' })
        } catch (receiptError) { report('error', '无法写入不确定派发回执：' + (receiptError && receiptError.message ? receiptError.message : String(receiptError)), { stage: 'host-send-uncertain', dispatchId: dispatch.id }) }
        const failure = new Error('子 Agent 发送结果未确认（dispatchId=' + dispatch.id + '）：' + message + '。消息可能已送达，未判失败、未释放待办；请先核对原生会话，不要自动重发。')
        failure.dispatchId = dispatch.id
        failure.uncertain = true
        throw failure
      }
      releaseTodoDispatch(message)
      try { ledger.finishDispatch(projectRoot, dispatch.id, { at: nowIso(), status: 'failed', error: message, terminalSource: 'host-send' }) } catch {}
      const failure = new Error('子 Agent 未接收本次派发（dispatchId=' + dispatch.id + '）：' + message)
      failure.dispatchId = dispatch.id
      throw failure
    }
    if (result.accepted === false && handoff && handoff.mode === 'package' && typeof ledger.attachDispatchHandoff === 'function') {
      // queued skips markDispatchSent, but the handoff must still be on the
      // ledger — otherwise completion/acceptance would skip result.json checks.
      try { ledger.attachDispatchHandoff(projectRoot, dispatch.id, handoff) }
      catch (error) { report('error', '登记排队派发交接包失败：' + (error && error.message ? error.message : String(error)), { stage: 'host-send-handoff', dispatchId: dispatch.id }) }
    }
    try {
      // accepted=false (queued) is NOT a native receipt: the ledger must stay
      // pending until the supervisor later observes the same session generating.
      if (result.accepted !== false) {
        ledger.markDispatchSent(projectRoot, dispatch.id, { at: nowIso(), sessionId: result.nativeSessionId || null, handoff })
        if (result.state && result.state !== 'queued') ledger.markDispatchRunning(projectRoot, dispatch.id, { at: nowIso(), sessionId: result.nativeSessionId || null })
      }
    } catch (receiptError) {
      report('error', '登记派发发送状态失败：' + (receiptError && receiptError.message ? receiptError.message : String(receiptError)), { stage: 'host-send-receipt', dispatchId: dispatch.id })
    }
    persistRecovery()
    return { ok: true, dispatchId: dispatch.id, goalId: goal.id, platformId, todoId: attempt.todoId, executionUnit, nativeSessionId: result.nativeSessionId || null, state: result.state || 'accepted', accepted: result.accepted !== false, handoff: handoff.mode === 'package' ? { mode: 'package', manifestPath: handoff.manifestPath, resultPath: handoff.resultPath, packageVersion: handoff.packageVersion } : handoff, note: result.accepted === false ? '原生接收尚未确认；宿主会继续读取同一原生会话，不会按超时判失败。' : '已由宿主接收；最终结果会作为平台事件自动回传，不要重复派发。' }
  }

  async function workerStatus(params = {}) {
    const conversation = conversationFor(params.conversationId)
    const goal = goalForConversation(conversation.id, params.goalId)
    const dispatchId = clean(params.dispatchId)
    const sessions = []
    for (const supervisor of supervisors) {
      for (const session of supervisor.listSessions()) {
        if (session.conversationId !== conversation.id) continue
        if (params.goalId && session.goalId !== clean(params.goalId)) continue
        if (dispatchId && session.dispatchId !== dispatchId) continue
        sessions.push({ ...session, platformId: supervisor.adapter.id, events: store.listEvents({ dispatchId: session.dispatchId, goalId: session.goalId || undefined }).slice(-20), ledger: ledger.snapshot(conversation.projectRoot).dispatches.find(item => item.id === session.dispatchId) || null })
      }
    }
    return { goal: goal ? { id: goal.id, status: goal.status, requiredTasks: goal.requiredTasks } : null, plan: goal ? store.getGoalPlan(goal.id) : null, sessions, events: goal ? store.listEvents({ conversationId: conversation.id, goalId: goal.id }).slice(-50) : [] }
  }

  function findOwnedDispatchSession(params = {}) {
    const conversationId = clean(params.conversationId)
    if (!conversationId) throw new Error('缺少 conversationId，无法核对派发归属')
    const found = findDispatchSession(clean(params.dispatchId))
    if (!found) throw new Error('找不到该派发：' + params.dispatchId)
    if (clean(found.session.conversationId) !== conversationId) throw new Error('该派发不属于当前对话，拒绝操作')
    return found
  }

  async function workerReply(params = {}) {
    const found = findOwnedDispatchSession(params)
    return found.supervisor.reply(clean(params.dispatchId), clean(params.text))
  }

  async function workerCancel(params = {}) {
    const found = findOwnedDispatchSession(params)
    const cancelSource = ['user', 'main-agent'].includes(clean(params.cancelSource)) ? clean(params.cancelSource) : 'main-agent'
    return found.supervisor.cancel(clean(params.dispatchId), { cancelSource })
  }

  // Close a legacy/ambiguous dispatch that no longer has a live supervisor
  // session. This is deliberately narrower than a general ledger edit: it only
  // accepts ambiguous states and a reason, records actor=main-agent, and uses
  // the existing resolveDispatch audit event. A live worker must be handled
  // through status/cancel instead of being overwritten here.
  async function workerReconcile(params = {}) {
    const conversation = conversationFor(params.conversationId)
    const projectRoot = conversation.projectRoot
    if (!projectRoot) throw new Error('当前对话没有项目目录')
    const dispatchId = clean(params.dispatchId)
    if (!dispatchId) throw new Error('worker_reconcile 需要 dispatchId')
    const resolution = clean(params.resolution)
    if (!['delivered', 'not-delivered'].includes(resolution)) throw new Error('reconcile 的 resolution 必须是 delivered 或 not-delivered')
    const reason = clean(params.reason)
    if (!reason) throw new Error('reconcile 需要给出核实理由或证据')
    const current = ledger.snapshot(projectRoot).dispatches.find(item => item.id === dispatchId)
    if (!current) throw new Error('找不到派发记录：' + dispatchId)
    if (current.conversationId && clean(current.conversationId) !== conversation.id) throw new Error('该派发不属于当前对话，拒绝收口')
    const live = findDispatchSession(dispatchId)
    if (live && live.session && live.session.terminal !== true) throw new Error('该派发仍有活动 Worker 会话，不能用 reconcile；请先走 worker.status/cancel')
    if (!['pending', 'uncertain', 'timedOut'].includes(current.status)) throw new Error('只有 pending/uncertain/timedOut 且无活动 Worker 的旧派发可以 reconcile；当前状态：' + current.status)
    const updated = ledger.resolveDispatch(projectRoot, dispatchId, resolution, { actor: 'main-agent', reason })
    return { ok: true, conversationId: conversation.id, dispatchId, previousStatus: current.status, resolution, status: updated && updated.status, resolvedBy: updated && updated.resolvedBy, resolvedAt: updated && updated.resolvedAt, resolutionReason: updated && updated.resolutionReason }
  }

  async function workerOpenNative(params = {}) {
    const found = findOwnedDispatchSession(params)
    return found.supervisor.openNative(clean(params.dispatchId))
  }

  function goalAndConversationForPlan(params = {}) {
    const conversation = conversationFor(params.conversationId)
    const goal = goalForConversation(conversation.id, params.goalId)
    if (!goal) throw new Error('当前会话没有可用的平台目标')
    return { conversation, goal }
  }

  function assertPlanOwners(conversation, params = {}) {
    const workers = conversation.group && Array.isArray(conversation.group.workerPlatformIds) ? conversation.group.workerPlatformIds : []
    const owners = []
    if (params.owner || params.platformId) owners.push(clean(params.owner || params.platformId))
    for (const todo of Array.isArray(params.todos) ? params.todos : []) { if (todo && typeof todo === 'object' && (todo.owner || todo.assignee)) owners.push(clean(todo.owner || todo.assignee)) }
    for (const owner of owners) { if (owner && !workers.includes(owner)) throw new Error('负责人不在当前主 Agent 编组中：' + owner) }
  }

  async function planGet(params = {}) {
    const { goal } = goalAndConversationForPlan(params)
    return { ok: true, goalId: goal.id, plan: store.getGoalPlan(goal.id) }
  }

  async function planSet(params = {}) {
    const { conversation, goal } = goalAndConversationForPlan(params)
    assertPlanOwners(conversation, params)
    const plan = store.setGoalPlan(goal.id, { nodes: params.nodes, todos: params.todos })
    return { ok: true, goalId: goal.id, plan }
  }

  async function planAddTodo(params = {}) {
    const { conversation, goal } = goalAndConversationForPlan(params)
    assertPlanOwners(conversation, params)
    const plan = store.addGoalTodo(goal.id, params)
    return { ok: true, goalId: goal.id, plan }
  }

  function goalForLearning(params = {}) {
    const conversation = conversationFor(params.conversationId)
    const explicitId = clean(params.goalId)
    if (explicitId) {
      const goal = store.getGoal(explicitId)
      if (!goal) throw new Error('找不到目标：' + explicitId)
      if (goal.conversationId !== conversation.id) throw new Error('目标不属于当前会话')
      return { conversation, goal }
    }
    const goal = store.listGoals({ conversationId: conversation.id }).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0] || null
    return { conversation, goal }
  }

  async function learningRecordIncident(params = {}) {
    const { goal } = goalForLearning(params)
    if (!goal) throw new Error('记录事故需要会话内目标')
    return { ok: true, incident: store.recordIncident(goal.id, params) }
  }

  async function learningConfirmRootCause(params = {}) {
    conversationFor(params.conversationId)
    return { ok: true, incident: store.confirmIncidentRootCause(params.incidentId, params) }
  }

  async function learningAddLesson(params = {}) {
    const conversation = conversationFor(params.conversationId)
    return { ok: true, lesson: store.recordLesson({ ...params, projectId: params.projectId || conversation.projectId || null }) }
  }

  async function learningList(params = {}) {
    const conversation = conversationFor(params.conversationId)
    return { ok: true, lessons: store.listLessons({ ...params, projectId: params.projectId || conversation.projectId || null }) }
  }

  async function todoAssign(params = {}) {
    const { conversation, goal } = goalAndConversationForPlan(params)
    const owner = clean(params.owner || params.platformId)
    if (!owner) throw new Error('assign 需要 owner/platformId')
    const workers = conversation.group && Array.isArray(conversation.group.workerPlatformIds) ? conversation.group.workerPlatformIds : []
    if (!workers.includes(owner)) throw new Error('负责人不在当前主 Agent 编组中：' + owner)
    const plan = store.assignGoalTodo(goal.id, params.todoId, { owner })
    return { ok: true, goalId: goal.id, plan }
  }

  async function todoAccept(params = {}) {
    const { goal } = goalAndConversationForPlan(params)
    const plan = store.getGoalPlan(goal.id)
    const todo = plan && plan.todos.find(item => item.id === clean(params.todoId))
    if (!todo) throw new Error('找不到待办：' + (params.todoId || ''))
    const dispatch = todo.dispatchId && goal.projectRoot ? dispatchSnapshot(goal.projectRoot).dispatches.find(item => item.id === todo.dispatchId) : null
    if (dispatch && dispatch.handoff && dispatch.handoff.mode === 'package') {
      if (!dispatch.handoffResult) throw new Error('交接包结果清单尚未完成宿主校验，不能验收：' + dispatch.id)
      if (!dispatch.handoffResult.ok) throw new Error('交接包结果清单校验未通过，不能验收；请按 needs_attention 中的错误处理：' + dispatch.handoffResult.errors.map(item => item.code).join('、'))
    }
    const actor = clean(params.actor) || 'main-agent'
    let linkedStep = null
    if (todo.workOrderId && todo.stepId && typeof ledger.getOrder === 'function' && typeof ledger.setOrderStep === 'function') {
      const order = ledger.getOrder(goal.projectRoot, todo.workOrderId)
      if (!order) throw new Error('待办关联的工作单不存在：' + todo.workOrderId)
      if (Number(todo.workOrderVersion) !== Number(order.currentVersion)) throw new Error('待办关联的工作单版本已变化或未记录版本：' + todo.workOrderId)
      const version = (order.versions || []).find(item => item.version === Number(order.currentVersion))
      const step = version && (version.steps || []).find(item => item.id === todo.stepId)
      if (!step) throw new Error('待办关联的工作单步骤不存在：' + todo.stepId)
      linkedStep = { orderId: order.id, stepId: step.id, previous: step.status, version: order.currentVersion }
    }
    if (linkedStep) ledger.setOrderStep(goal.projectRoot, linkedStep.orderId, { stepId: linkedStep.stepId, status: 'done', actor, version: linkedStep.version })
    let updated
    try {
      updated = store.acceptGoalTodo(goal.id, params.todoId, { actor, reason: params.reason })
    } catch (error) {
      if (linkedStep) { try { ledger.setOrderStep(goal.projectRoot, linkedStep.orderId, { stepId: linkedStep.stepId, status: linkedStep.previous, actor, version: linkedStep.version }) } catch {} }
      throw error
    }
    return { ok: true, goalId: goal.id, plan: updated }
  }

  async function todoReject(params = {}) {
    const { goal } = goalAndConversationForPlan(params)
    const updated = store.rejectGoalTodo(goal.id, params.todoId, { actor: clean(params.actor) || 'main-agent', reason: params.reason })
    return { ok: true, goalId: goal.id, plan: updated }
  }

  async function todoCloseContinuation(params = {}) {
    const { goal } = goalAndConversationForPlan(params)
    if (params.confirmed !== true) throw new Error('关闭失败父待办必须明确 confirmed=true，并由主 Agent 确认续作覆盖剩余验收范围')
    const updated = store.closeGoalTodoByContinuation(goal.id, params.parentTodoId || params.todoId, {
      continuationTodoId: params.continuationTodoId, confirmed: true,
      confirmedBy: clean(params.confirmedBy) || 'main-agent', reason: params.reason,
    })
    return { ok: true, goalId: goal.id, plan: updated }
  }
  const HANDOFF_DOCUMENT_KEYS = { manifest: 'manifestPath', brief: 'briefPath', acceptance: 'acceptancePath', result: 'resultPath' }
  async function handoffDocument(params = {}) {
    const conversation = conversationFor(params.conversationId)
    const dispatchId = clean(params.dispatchId)
    const kind = clean(params.kind)
    if (!HANDOFF_DOCUMENT_KEYS[kind]) throw new Error('未知交接包文件类型：' + kind)
    const dispatch = dispatchSnapshot(conversation.projectRoot).dispatches.find(item => item.id === dispatchId)
    if (!dispatch) throw new Error('找不到该派发：' + dispatchId)
    const handoff = dispatch.handoff
    if (!handoff || handoff.mode !== 'package') return { ok: false, kind, mode: handoff && handoff.mode || 'inline', error: '该派发使用内嵌文本回退，没有本机交接包' }
    const filePath = clean(handoff[HANDOFF_DOCUMENT_KEYS[kind]])
    const packageDir = clean(handoff.dir)
    if (!filePath || !packageDir) throw new Error('该派发缺少交接包文件路径')
    const packageRoot = path.resolve(packageDir)
    const resolved = path.resolve(filePath)
    if (resolved !== packageRoot && !resolved.startsWith(packageRoot + path.sep)) throw new Error('交接包文件越出本派发目录')
    if (!fs.existsSync(resolved)) return { ok: false, kind, path: resolved, error: '文件尚未生成或不存在：' + path.basename(resolved) }
    const stat = fs.statSync(resolved)
    if (!stat.isFile()) throw new Error('交接包条目不是文件')
    if (stat.size > 2 * 1024 * 1024) return { ok: false, kind, path: resolved, error: '交接包文件超过 2 MiB，未在界面中打开' }
    return { ok: true, kind, path: resolved, name: path.basename(resolved), readOnly: true, text: fs.readFileSync(resolved, 'utf8') }
  }

  const handlers = new Map([
    ['goal.list', async params => store.listGoals({ conversationId: params.conversationId, projectId: params.projectId, status: params.status })],
    ['goal.get', async params => store.getGoal(params.goalId)],
    ['goal.create', createGoal],
    ['goal.state', goalState],
    ['goal.events', async params => store.listEvents(params || {})],
    ['goal.resume', async params => runtime.resumeGoal(params.goalId)],
    ['plan.get', planGet],
    ['plan.set', planSet],
    ['plan.add-todo', planAddTodo],
    ['todo.assign', todoAssign],
    ['todo.accept', todoAccept],
    ['todo.reject', todoReject],
    ['todo.close-continuation', todoCloseContinuation],
    ['learning.record-incident', learningRecordIncident],
    ['learning.confirm-root-cause', learningConfirmRootCause],
    ['learning.add-lesson', learningAddLesson],
    ['learning.list', learningList],
    ['worker.send', workerSend],
    ['worker.status', workerStatus],
    ['worker.reply', workerReply],
    ['worker.cancel', workerCancel],
    ['worker.reconcile', workerReconcile],
    ['worker.open-native', workerOpenNative],
    ['handoff.read', handoffDocument],
  ])

  let attached = false
  return {
    store, runtime, supervisors, ledger,
    send: runtime.sendWorker.bind(runtime),
    workerSend, workerStatus, workerReply, workerCancel, workerReconcile, workerOpenNative, handoffDocument, goalState, createGoal, syncLedger,
    planGet, planSet, planAddTodo, todoAssign, todoAccept, todoReject, todoCloseContinuation,
    learningRecordIncident, learningConfirmRootCause, learningAddLesson, learningList,
    attachToServer(server) {
      if (!server || typeof server.register !== 'function') throw new Error('需要 loopback runtime server')
      for (const [method, handler] of handlers) server.register(method, handler)
      attached = true
      return server
    },
    start(intervalMs) { const recovery = recoverFromDisk(); runtime.start(intervalMs); return recovery },
    recoverFromDisk, persistRecovery,
    stop() { runtime.stop() },
    get attached() { return attached },
  }
}

module.exports = { createPlatformHostRuntime }
