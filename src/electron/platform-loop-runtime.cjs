'use strict'

// Host-owned goal loop runtime. It connects the platform goal store, the
// per-worker WorkerSupervisor contracts and the AgentHub main Agent session.
// The main Agent receives only host-verified worker events or a generic
// 'goal still incomplete' continuation prompt; the runtime never sends a
// step-by-step business plan and never accepts a model-declared completion.

const { PlatformGoalStore, decideGoalLoop, isDecisionEvent } = require('./platform-goal.cjs')
const { WorkerSupervisor } = require('./worker-supervisor.cjs')

function clean(value) { return String(value ?? '').trim() }
function limit(value, max = 12000) { const text = String(value ?? ''); return text.length > max ? text.slice(0, max) + '…' : text }
function gateList(value) { return Array.isArray(value) ? value : [] }
function nonNegativeMs(value, fallback) { const numeric = Number(value); return Number.isFinite(numeric) && numeric >= 0 ? numeric : fallback }

class PlatformLoopRuntime {
  constructor(options = {}) {
    if (!(options.store instanceof PlatformGoalStore)) throw new Error('PlatformLoopRuntime 需要 PlatformGoalStore')
    this.store = options.store
    this.supervisors = new Map()
    for (const supervisor of options.supervisors || []) this.addSupervisor(supervisor)
    this.mainAgent = options.mainAgent || null
    this.canHandleGoal = typeof options.canHandleGoal === 'function' ? options.canHandleGoal : null
    if (typeof options.getGoalContext !== 'function') throw new Error('PlatformLoopRuntime 需要 getGoalContext')
    this.getGoalContext = options.getGoalContext
    this.verifyGoalCompletion = typeof options.verifyGoalCompletion === 'function' ? options.verifyGoalCompletion : null
    this.onError = typeof options.onError === 'function' ? options.onError : null
    this.onAlert = typeof options.onAlert === 'function' ? options.onAlert : null
    this.onGoalCompleted = typeof options.onGoalCompleted === 'function' ? options.onGoalCompleted : null
    this.onGoalWaitingUser = typeof options.onGoalWaitingUser === 'function' ? options.onGoalWaitingUser : null
    this.onAutoContinue = typeof options.onAutoContinue === 'function' ? options.onAutoContinue : null
    this.onSupervisorsPolled = typeof options.onSupervisorsPolled === 'function' ? options.onSupervisorsPolled : null
    this.onEventDelivered = typeof options.onEventDelivered === 'function' ? options.onEventDelivered : null
    this.clock = typeof options.clock === 'function' ? options.clock : () => Date.now()
    const cooldownValue = Number(options.autoContinueCooldownMs)
    this.autoContinueCooldownMs = Number.isFinite(cooldownValue) ? Math.max(0, cooldownValue) : 30000
    this.maxAutoContinueWithoutProgress = Math.max(1, Number(options.maxAutoContinueWithoutProgress) || 3)
    this.maxEventsPerMessage = Math.max(1, Number(options.maxEventsPerMessage) || 20)
    this.pollIntervalMs = Math.max(1000, Number(options.pollIntervalMs) || 5000)
    this.attentionReceiptMs = nonNegativeMs(options.attentionReceiptMs, 10 * 60 * 1000)
    this.attentionNoProgressMs = nonNegativeMs(options.attentionNoProgressMs, 30 * 60 * 1000)
    this.attentionUnavailableMs = nonNegativeMs(options.attentionUnavailableMs, 10 * 60 * 1000)
    // After the main agent acknowledged an attention event but the worker is
    // still stuck, re-alert after this cooldown rather than blocking forever.
    this.attentionRepeatMs = nonNegativeMs(options.attentionRepeatMs, 10 * 60 * 1000)
    this.deliveryBlockedUntil = 0
    this.deliveryFailureCount = 0
    this.ticking = false
    this.timer = null
    this.pollTimer = null
    this.polling = false
    this.taskSignatures = new Map()
    this.alertSignatures = new Map()
  }

  addSupervisor(supervisor) {
    if (!(supervisor instanceof WorkerSupervisor)) throw new Error('需要 WorkerSupervisor')
    this.supervisors.set(supervisor.adapter.id, supervisor)
    return supervisor
  }

  supervisor(adapterId) { return this.supervisors.get(clean(adapterId)) || null }

  // Called by the unified worker-send entry point. The dispatchId and goalId
  // are host-owned identifiers; the native session/thread is bound later.
  async sendWorker(adapterId, input = {}) {
    const supervisor = this.supervisor(adapterId)
    if (!supervisor) throw new Error('没有已注册的 WorkerAdapter：' + adapterId)
    const goalId = clean(input.goalId)
    const goal = goalId ? this.store.getGoal(goalId) : null
    if (!goal) throw new Error('worker 派发必须关联一个已存在的平台 Goal')
    if (goal.status !== 'active') throw new Error('目标不在 active 状态，不能派发：' + goalId)
    return supervisor.send(input)
  }

  activeDispatchCount(goalId) {
    let count = 0
    for (const supervisor of this.supervisors.values()) {
      count += supervisor.activeSessions().filter(session => session.goalId === goalId).length
    }
    return count
  }

  pendingDecisionEvents(goal) {
    return this.store.listEvents({
      goalId: goal.id, conversationId: goal.conversationId, decisionOnly: true, unacknowledgedOnly: true,
    }).sort((a, b) => a.seq - b.seq)
  }

  attentionPolicy(session) {
    const state = session && session.state
    if (state === 'queued') return { reason: 'receipt-unconfirmed', thresholdMs: this.attentionReceiptMs, anchor: 'state' }
    if (['accepted', 'generating', 'tool_running', 'stalled'].includes(state)) return { reason: 'no-real-progress', thresholdMs: this.attentionNoProgressMs, anchor: 'event' }
    if (state === 'unavailable') return { reason: 'unavailable', thresholdMs: this.attentionUnavailableMs, anchor: 'state' }
    return null
  }

  attentionMessage(reason) {
    if (reason === 'receipt-unconfirmed') return '宿主统一观察窗口已超过，仍未收到原生接收证据；请查证当前状态。不要重发，也不要仅凭超时改派。'
    if (reason === 'unavailable') return '宿主持续无法读取原生状态；请查证。读取失败不是失败，不要据此判定崩溃或改派。'
    return '宿主统一观察窗口内没有新的真实进展；请查证原生状态和证据。等待不是失败。'
  }

  // Host-derived decision event. It never changes the worker state or task terminal
  // state, and its dedupe key includes the last real event and the current state
  // transition, so a repeated poll cannot spam and a new state/evidence can re-arm it.
  async emitAttentionEvents() {
    const now = this.clock()
    for (const supervisor of this.supervisors.values()) {
      for (const session of supervisor.activeSessions()) {
        let policy = this.attentionPolicy(session)
        if (!policy) continue
        const goalId = clean(session.goalId)
        const conversationId = clean(session.conversationId)
        const dispatchId = clean(session.dispatchId)
        if (!goalId || !conversationId || !dispatchId) continue
        const goal = this.store.getGoal(goalId)
        if (!goal || goal.status !== 'active') continue
        const events = this.store.listEvents({ goalId, conversationId, dispatchId })
        const latest = [...events].reverse().find(event => event.type !== 'needs_attention') || null
        if (policy.reason === 'receipt-unconfirmed' && latest) {
          // Receipt evidence exists, yet the session still reports queued (for
          // example a restored stale snapshot). Receipt-unconfirmed can never fire
          // again, so monitor it as long-running no-progress instead of blocking
          // the goal forever with zero attention events.
          policy = { reason: 'no-real-progress', thresholdMs: this.attentionNoProgressMs, anchor: 'event' }
        }
        // Must be evaluated AFTER the policy switch above, otherwise a queued
        // session reclassified to no-real-progress never finds its prior event.
        const priorAttention = [...events].reverse().find(event => event.type === 'needs_attention' && event.payload && event.payload.reason === policy.reason) || null
        if (priorAttention) {
          const handled = priorAttention.acknowledgedAt || priorAttention.deliveredAt || null
          const priorAt = Date.parse(String(priorAttention.createdAt || priorAttention.at || ''))
          const latestAt = latest ? Date.parse(String(latest.createdAt || latest.at || '')) : NaN
          // New real progress since the last attention re-arms the observation
          // immediately; the repeat cooldown only applies when nothing changed.
          const progressedSince = Number.isFinite(latestAt) && Number.isFinite(priorAt) && latestAt > priorAt
          if (!progressedSince && (!handled || !Number.isFinite(priorAt) || now - priorAt < this.attentionRepeatMs)) continue
        }
        const anchorIso = policy.anchor === 'state'
          ? (session.stateChangedAt || session.createdAt)
          : (latest ? latest.createdAt : (session.stateChangedAt || session.createdAt))
        const sinceMs = Date.parse(String(anchorIso || ''))
        if (!Number.isFinite(sinceMs) || now - sinceMs < policy.thresholdMs) continue
        const dedupeKey = ['attention', supervisor.adapter.id, dispatchId, policy.reason, session.stateChangedAt || session.createdAt || '', latest ? latest.seq : 'none'].concat(priorAttention ? [priorAttention.seq] : []).join(':')
        this.store.appendEvent({
          conversationId, goalId, dispatchId, platformId: supervisor.adapter.id,
          nativeSessionId: session.nativeSessionId || null, taskId: session.taskId || null, todoId: session.todoId || null,
          workOrderId: session.workOrderId || null,
          workOrderVersion: session.workOrderVersion === undefined ? null : session.workOrderVersion,
          stepId: session.stepId || null,
          type: 'needs_attention', createdAt: new Date(now).toISOString(),
          payload: { reason: policy.reason, workerState: session.state, message: this.attentionMessage(policy.reason), elapsedMs: now - sinceMs, thresholdMs: policy.thresholdMs, anchorAt: anchorIso || null },
          evidence: { source: 'host:platform-loop', observedAt: new Date(now).toISOString(), notTerminal: true, stateChangedAt: session.stateChangedAt || null, lastRealEventSeq: latest ? latest.seq : null, lastRealEventAt: latest ? latest.createdAt : null },
          dedupeKey,
        })
      }
    }
  }
  buildEventPrompt(goal, events, context) {
    const lines = [
      '【AgentHub 平台事件】以下事件是宿主从各子 Agent 原生会话核验后交付的事实，不是新的用户目标。',
      '目标：' + goal.objective,
      '真实用户门：' + (gateList(context.openUserGates).length ? JSON.stringify(gateList(context.openUserGates).map(gate => gate && (gate.id || gate.question || gate))) : '无'),
      '请根据下面的事件和任务卡更新/验收/决定下一步；不要重复派发已有 dispatch，不要根据等待时长判定失败。',
      '若事件 type=needs_attention：这是宿主观察提醒，只表示需要查证，不是失败或终态。先核对当前原生状态和证据；原派发仍可能运行时不要重发或改派同一待办，等待、同线程询问或请求取消都必须有依据。',
      '事件（按平台序号）：',
    ]
    for (const event of events) {
      lines.push('- seq=' + event.seq + ' type=' + event.type + ' dispatch=' + (event.dispatchId || '') + ' task=' + (event.taskId || '') + ' todo=' + (event.todoId || '') + ' platform=' + (event.platformId || '') + ' nativeSession=' + (event.nativeSessionId || '') + '\n  payload=' + limit(JSON.stringify(event.payload)) + '\n  evidence=' + limit(JSON.stringify(event.evidence)))
    }
    return lines.join('\n')
  }

  buildContinuePrompt(goal, context, decision) {
    const statuses = context.taskStatuses && typeof context.taskStatuses === 'object' ? context.taskStatuses : {}
    const taskLines = (Array.isArray(goal.requiredTasks) ? goal.requiredTasks : []).map(taskId => taskId + '=' + (clean(statuses[taskId]) || 'missing'))
    const gateLines = gateList(context.openUserGates).length ? JSON.stringify(gateList(context.openUserGates).map(gate => gate && (gate.id || gate.question || gate))) : '无'
    const plan = context.plan || null
    const planLine = plan ? ('节点 ' + plan.nodes.length + '，待办已解决 ' + plan.resolvedTodoCount + '/' + plan.todos.length + '，未完成/待验收待办 ' + plan.pendingTodoCount + '，未完成节点 ' + plan.pendingNodeCount + '；使用 agenthub_plan get 查看详情并对交付执行 accept/reject') : '尚未写入节点/待办计划；请先用 agenthub_plan set 写入节点、待办和依赖'
    const userCancelled = plan ? (plan.todos || []).filter(todo => todo.failure && todo.failure.source === 'user' && todo.status !== 'done' && todo.resolution !== 'superseded_by_continuation').map(todo => todo.id) : []
    const cancelLine = userCancelled.length ? '用户已取消的待办：' + userCancelled.join('、') + '。未经用户明确要求恢复，不得重新派发或改派这些待办；先把取消事实和处置告知用户。' : '无用户取消待办'
    return [
      '【AgentHub 宿主自动继续】宿主检测到该目标未完成，目前无在途派发、无待处理事件。请根据平台目标和任务卡自行继续推进，不要停在计划，也不要等待外部监管再发指令。',
      '目标：' + goal.objective,
      '约束：' + (Array.isArray(goal.constraints) && goal.constraints.length ? goal.constraints.join('；') : '无'),
      '验收标准：' + (Array.isArray(goal.acceptanceCriteria) && goal.acceptanceCriteria.length ? goal.acceptanceCriteria.join('；') : '见任务卡'),
      '任务状态：' + (taskLines.length ? taskLines.join('，') : '未设置 requiredTasks'),
      '节点/待办计划：' + planLine,
      '取消边界：' + cancelLine,
      '真实用户门：' + gateLines,
      '触发原因：' + decision.reason,
      '请自行拆解、派发、验收并更新任务卡；如果确实需要真实用户决定，只能创建必要且具体的真实用户门，不得把内部设计选择变成用户门。不要自己宣布项目完成，宿主会核验任务/在途/事件/用户门后写入完成。',
    ].join('\n')
  }

  async reportError(error, context = {}) {
    if (this.onError) { try { this.onError(error, context) } catch {} }
  }

  // Goal-level alerts describe a condition, not a single event. Include the
  // progress/auto-continue epoch so real progress re-arms the same reason,
  // then the pending-work signature so a changed decision alerts again. Without
  // this the same alert fires on every 5s poll tick and floods the log/renderer.
  claimGoalAlert(goal, decision) {
    const reason = clean(decision && decision.reason) || 'unknown'
    const key = JSON.stringify({
      epoch: String(goal.lastProgressAt || '') + '|' + String(goal.autoContinueWithoutProgress || 0),
      reason,
      pendingTasks: Array.isArray(decision && decision.pendingTasks) ? decision.pendingTasks : [],
      pendingPlanTodoCount: decision && Number.isFinite(Number(decision.pendingPlanTodoCount)) ? Number(decision.pendingPlanTodoCount) : null,
      pendingPlanNodeCount: decision && Number.isFinite(Number(decision.pendingPlanNodeCount)) ? Number(decision.pendingPlanNodeCount) : null,
      planComplete: Boolean(decision && decision.planComplete),
    })
    if (this.alertSignatures.get(goal.id) === key) return false
    this.alertSignatures.set(goal.id, key)
    return true
  }

  async emitGoalAlert(goal, decision, context) {
    if (!this.claimGoalAlert(goal, decision)) return false
    try { this.store.recordGoalAlert(goal.id, { reason: decision && decision.reason ? decision.reason : 'unknown', decision: decision || null }) } catch {}
    if (this.onAlert) { try { await this.onAlert(goal, decision, context) } catch {} }
    return true
  }

  async pollSupervisors() {
    if (this.polling) return
    this.polling = true
    try {
      for (const supervisor of this.supervisors.values()) {
        try { await supervisor.pollAll() } catch (error) { await this.reportError(error, { stage: 'poll', adapterId: supervisor.adapter.id }) }
      }
      try { await this.emitAttentionEvents() } catch (error) { await this.reportError(error, { stage: 'attention' }) }
      if (this.onSupervisorsPolled) { try { await this.onSupervisorsPolled() } catch (error) { await this.reportError(error, { stage: 'post-poll-sync' }) } }
    } finally { this.polling = false }
  }

  async sendToMainAgent(text, meta) {
    if (!this.mainAgent) throw new Error('没有可用的主 Agent 入口')
    if (typeof this.mainAgent.send !== 'function') throw new Error('主 Agent 入口缺少 send')
    return this.mainAgent.send(text, meta)
  }

  async mainAgentBusy() {
    if (!this.mainAgent) return true
    if (typeof this.mainAgent.isBusy === 'function') return Boolean(await this.mainAgent.isBusy())
    return false
  }

  async tick() {
    if (this.ticking) return { skipped: 'already-ticking' }
    this.ticking = true
    const report = { deliveredEvents: [], sentAutoContinue: [], completedGoals: [], waitingGoals: [], alerts: [] }
    try {
      await this.pollSupervisors()
      if (!this.mainAgent) return report
      if (this.clock() < this.deliveryBlockedUntil) return report
      if (await this.mainAgentBusy()) return report
      const activeGoals = this.store.listGoals({ status: 'active' })
      for (const goal of activeGoals) {
        if (this.canHandleGoal && !(await this.canHandleGoal(goal))) continue
        const pending = this.pendingDecisionEvents(goal)
        if (pending.length) {
          const events = pending.slice(0, this.maxEventsPerMessage)
          const context = await this.getGoalContext(goal)
          const prompt = this.buildEventPrompt(goal, events, context)
          let sent = false
          try {
            sent = await this.sendToMainAgent(prompt, { kind: 'events', goal, events })
          } catch (error) {
            this.deliveryFailureCount += 1
            this.deliveryBlockedUntil = this.clock() + Math.min(5 * 60 * 1000, 60000 * Math.pow(2, this.deliveryFailureCount - 1))
            await this.reportError(error, { stage: 'event-delivery', goalId: goal.id, dispatchIds: events.map(event => event.dispatchId) })
            return report
          }
          if (sent === false) {
            this.deliveryFailureCount += 1
            this.deliveryBlockedUntil = this.clock() + 60000
            await this.reportError(new Error('主 Agent 未接受事件交付'), { stage: 'event-delivery', goalId: goal.id })
            return report
          }
          this.deliveryFailureCount = 0
          this.deliveryBlockedUntil = 0
          this.store.markEventsDelivered(events.map(event => event.id))
          this.store.markEventsAcknowledged(events.map(event => event.id))
          report.deliveredEvents.push(...events.map(event => event.id))
          if (this.onEventDelivered) { try { await this.onEventDelivered(goal, events) } catch {} }
          return report
        }
        const context = await this.getGoalContext(goal)
        const taskStatuses = context.taskStatuses && typeof context.taskStatuses === 'object' ? context.taskStatuses : {}
        const gateIds = gateList(context.openUserGates).map(gate => gate && (gate.id || gate.question || gate) || '').sort()
        const signature = JSON.stringify({ requiredTasks: goal.requiredTasks, taskStatuses, gateIds })
        if (this.taskSignatures.has(goal.id) && this.taskSignatures.get(goal.id) !== signature) {
          this.store.recordProgress(goal.id)
        }
        this.taskSignatures.set(goal.id, signature)
        const decision = decideGoalLoop(goal, {
          taskStatuses, openUserGates: gateIds.length, readyWorkExists: Boolean(context.readyWorkExists),
          budgetAllowed: context.budgetAllowed !== false,
          activeDispatchCount: this.activeDispatchCount(goal.id),
          pendingDecisionEventCount: pending.length,
          mainAgentBusy: false,
          now: this.clock(), autoContinueCooldownMs: this.autoContinueCooldownMs,
          maxAutoContinueWithoutProgress: this.maxAutoContinueWithoutProgress,
        })
        if (decision.action === 'complete') {
          if (!this.verifyGoalCompletion) {
            if (await this.emitGoalAlert(goal, { reason: 'no-completion-verifier' }, context)) report.alerts.push({ goalId: goal.id, reason: 'no-completion-verifier' })
            continue
          }
          let verdict
          try { verdict = await this.verifyGoalCompletion(goal, context) }
          catch (error) { verdict = { ok: false, reason: error && error.message ? error.message : String(error) } }
          if (!verdict || verdict.ok !== true) {
            const reason = verdict && verdict.reason ? verdict.reason : 'completion-verification-failed'
            if (await this.emitGoalAlert(goal, { reason }, context)) report.alerts.push({ goalId: goal.id, reason })
            continue
          }
          const completed = this.store.completeGoal(goal.id, { verifiedBy: 'host:platform-loop', evidence: verdict.evidence || { requiredTasks: goal.requiredTasks, taskStatuses } })
          this.alertSignatures.delete(goal.id)
          report.completedGoals.push(goal.id)
          if (this.onGoalCompleted) { try { await this.onGoalCompleted(completed) } catch {} }
          continue
        }
        if (decision.action === 'wait_user') {
          const waitingFor = { reason: decision.reason, gateIds }
          this.store.updateGoal(goal.id, { status: 'waiting_user', waitingFor })
          try { this.store.clearGoalAlert(goal.id) } catch {}
          this.alertSignatures.delete(goal.id)
          report.waitingGoals.push(goal.id)
          if (this.onGoalWaitingUser) { try { await this.onGoalWaitingUser(goal, waitingFor) } catch {} }
          continue
        }
        if (decision.action === 'alert') {
          if (await this.emitGoalAlert(goal, decision, context)) report.alerts.push({ goalId: goal.id, reason: decision.reason })
          continue
        }
        if (decision.action === 'wake_main_agent') {
          const prompt = this.buildContinuePrompt(goal, context, decision)
          let sent = false
          try { sent = await this.sendToMainAgent(prompt, { kind: 'auto-continue', goal, decision }) }
          catch (error) { await this.reportError(error, { stage: 'auto-continue', goalId: goal.id }); return report }
          if (sent === false) { await this.reportError(new Error('主 Agent 未接受自动继续'), { stage: 'auto-continue', goalId: goal.id }); return report }
          this.store.recordAutoContinue(goal.id)
          report.sentAutoContinue.push(goal.id)
          if (this.onAutoContinue) { try { await this.onAutoContinue(goal, decision) } catch {} }
          return report
        }
      }
      return report
    } catch (error) {
      await this.reportError(error, { stage: 'tick' })
      return report
    } finally {
      this.ticking = false
    }
  }

  start(intervalMs = this.pollIntervalMs) {
    if (this.timer) return
    const delay = Math.max(1000, Number(intervalMs) || this.pollIntervalMs)
    this.timer = setInterval(() => { void this.tick() }, delay)
    if (typeof this.timer.unref === 'function') this.timer.unref()
    // Worker polling is independent of main-Agent turns. A slow sendMessage
    // must never stop native worker progress/final events from being observed
    // and persisted; delivery to the main Agent still queues on its busy state.
    this.pollTimer = setInterval(() => { void this.pollSupervisors() }, delay)
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref()
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null }
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null }
  }

  async resumeGoal(goalId) {
    const goal = this.store.getGoal(goalId)
    if (!goal) throw new Error('找不到目标：' + goalId)
    this.taskSignatures.delete(goal.id)
    return this.store.updateGoal(goal.id, { status: 'active', waitingFor: null })
  }
}

module.exports = { PlatformLoopRuntime }
