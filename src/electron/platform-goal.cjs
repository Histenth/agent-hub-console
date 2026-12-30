'use strict'

// Host-owned goal and worker-event state for AgentHub's platform loop.
// The main Agent may plan, dispatch, and propose completion; the host is the
// only writer of a goal's completed status. Completion requires trusted task
// acceptance, no in-flight dispatches, no unhandled worker events, and no
// outstanding real-user gate. This module is file-backed and has no Electron
// dependency so it can be regression-tested directly.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const planModel = require('./platform-plan.cjs')

const VERSION = 1
const GOAL_STATUSES = new Set(['active', 'waiting_user', 'blocked', 'completed', 'cancelled'])
const MUTABLE_GOAL_STATUSES = new Set(['active', 'waiting_user', 'blocked', 'cancelled'])
const WORKER_EVENT_TYPES = new Set(['accepted', 'progress', 'tool_started', 'tool_completed', 'needs_input', 'stalled', 'final', 'failed', 'cancelled', 'state', 'needs_attention'])
const PROGRESS_EVENT_TYPES = new Set(['accepted', 'progress', 'tool_started', 'tool_completed', 'needs_input', 'final'])
const DECISION_EVENT_TYPES = new Set(['needs_input', 'final', 'failed', 'cancelled', 'needs_attention'])

function nowIso() { return new Date().toISOString() }
function clone(value) { return JSON.parse(JSON.stringify(value)) }
function newId(prefix) { return prefix + '-' + crypto.randomUUID() }
function cleanString(value) { return String(value ?? '').trim() }
function uniqueStrings(values) { return [...new Set((Array.isArray(values) ? values : []).map(cleanString).filter(Boolean))] }
function dateMs(value) { const parsed = Date.parse(String(value || '')); return Number.isFinite(parsed) ? parsed : 0 }
function isDecisionEvent(event) { return Boolean(event && DECISION_EVENT_TYPES.has(event.type)) }

function emptyState() { return { version: VERSION, nextSeq: 1, goals: [], events: [], incidents: [], lessons: [] } }

function validState(value) {
  return Boolean(value && typeof value === 'object' && value.version === VERSION &&
    Array.isArray(value.goals) && Array.isArray(value.events) &&
    Number.isInteger(value.nextSeq) && value.nextSeq >= 1)
}

class PlatformGoalStore {
  constructor(options = {}) {
    const file = options.file || options.path
    if (!file) throw new Error('PlatformGoalStore 需要 file 路径')
    this.file = path.resolve(String(file))
    this.state = this.read()
  }

  read() {
    if (!fs.existsSync(this.file)) return emptyState()
    let parsed
    try { parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) }
    catch (error) { throw new Error('平台目标状态文件损坏，拒绝自动清空：' + this.file + '：' + (error && error.message ? error.message : error)) }
    if (!validState(parsed)) throw new Error('平台目标状态文件格式无效，拒绝自动清空：' + this.file)
    if (!Array.isArray(parsed.incidents)) parsed.incidents = []
    if (!Array.isArray(parsed.lessons)) parsed.lessons = []
    return parsed
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const temporary = this.file + '.' + process.pid + '.' + Date.now() + '.tmp'
    try {
      fs.writeFileSync(temporary, JSON.stringify(this.state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(temporary, this.file)
    } finally {
      try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) } catch {}
    }
  }

  createGoal(input = {}) {
    const objective = cleanString(input.objective)
    const conversationId = cleanString(input.conversationId)
    if (!objective) throw new Error('目标 objective 不能为空')
    if (!conversationId) throw new Error('目标 conversationId 不能为空')
    const id = cleanString(input.id) || newId('goal')
    if (this.state.goals.some(goal => goal.id === id)) throw new Error('目标 ID 已存在：' + id)
    const now = input.createdAt || nowIso()
    const requiredTasks = uniqueStrings(input.requiredTasks)
    const goal = {
      id, conversationId,
      projectId: input.projectId ? cleanString(input.projectId) : null,
      projectRoot: input.projectRoot ? cleanString(input.projectRoot) : null,
      objective,
      constraints: uniqueStrings(input.constraints),
      acceptanceCriteria: uniqueStrings(input.acceptanceCriteria),
      requiredTasks,
      planReady: input.planReady === undefined ? requiredTasks.length > 0 : Boolean(input.planReady),
      status: 'active',
      createdAt: now, updatedAt: now,
      lastProgressAt: null, lastAutoContinueAt: null,
      autoContinueCount: 0, autoContinueWithoutProgress: 0,
      lastAlert: null,
      waitingFor: null, completedAt: null, completionEvidence: null,
      plan: null,
    }
    this.state.goals.push(goal)
    this.save()
    return clone(goal)
  }

  getGoal(goalId) {
    const found = this.state.goals.find(goal => goal.id === cleanString(goalId))
    return found ? clone(found) : null
  }

  listGoals(filter = {}) {
    return clone(this.state.goals.filter(goal =>
      (!filter.conversationId || goal.conversationId === cleanString(filter.conversationId)) &&
      (!filter.projectId || goal.projectId === cleanString(filter.projectId)) &&
      (!filter.status || goal.status === cleanString(filter.status))))
  }

  updateGoal(goalId, patch = {}) {
    const goal = this.state.goals.find(item => item.id === cleanString(goalId))
    if (!goal) throw new Error('找不到目标：' + goalId)
    if (patch.status === 'completed') throw new Error('目标完成必须由宿主完成校验后写入，不能通过 updateGoal 自报')
    if (patch.status && !MUTABLE_GOAL_STATUSES.has(patch.status)) throw new Error('无效的目标状态：' + patch.status)
    if (patch.status) goal.status = patch.status
    if (patch.planReady !== undefined) goal.planReady = Boolean(patch.planReady)
    if (Array.isArray(patch.requiredTasks)) goal.requiredTasks = uniqueStrings(patch.requiredTasks)
    if (Array.isArray(patch.acceptanceCriteria)) goal.acceptanceCriteria = uniqueStrings(patch.acceptanceCriteria)
    if (Array.isArray(patch.constraints)) goal.constraints = uniqueStrings(patch.constraints)
    if (patch.waitingFor !== undefined) goal.waitingFor = patch.waitingFor === null ? null : clone(patch.waitingFor)
    goal.updatedAt = nowIso()
    this.save()
    return clone(goal)
  }

  setPlan(goalId, requiredTasks, extra = {}) {
    return this.updateGoal(goalId, {
      requiredTasks,
      planReady: true,
      ...(Array.isArray(extra.acceptanceCriteria) ? { acceptanceCriteria: extra.acceptanceCriteria } : {}),
    })
  }


  // ---- Host-owned node/todo plan ----
  // The plan is separate from project task cards. Node completion is derived
  // from accepted/closed todos and real dependencies; no API can set a node to
  // done directly. Todo closure is persisted only after explicit validation.

  getGoalPlan(goalId) {
    const goal = this.state.goals.find(item => item.id === cleanString(goalId))
    if (!goal) throw new Error('找不到目标：' + goalId)
    if (!goal.plan) return null
    return { ...planModel.planProgress(goal.plan), updatedAt: goal.plan.updatedAt || null }
  }

  setGoalPlan(goalId, input = {}) {
    const goal = this.state.goals.find(item => item.id === cleanString(goalId))
    if (!goal) throw new Error('找不到目标：' + goalId)
    if (goal.status === 'completed') throw new Error('已完成目标不能改写计划')
    const existing = goal.plan
    if (existing && (existing.todos || []).some(todo => todo.status !== 'unassigned' || todo.dispatchId || todo.activeDispatchId)) {
      throw new Error('计划已有已分配或已开始待办，不能整体覆盖；请通过待办操作继续')
    }
    const normalized = planModel.normalizePlan(input)
    const validation = planModel.validatePlan(normalized)
    if (!validation.ok) throw new Error('计划校验失败：' + validation.errors.join('；'))
    const at = nowIso()
    goal.plan = { ...normalized, createdAt: existing && existing.createdAt || at, updatedAt: at }
    goal.planReady = true
    goal.updatedAt = at
    this.save()
    return this.getGoalPlan(goalId)
  }


  // Continuation todos may be discovered after execution starts. Appending is
  // validated against the live plan; replacing already-started todos is not.
  addGoalTodo(goalId, input = {}) {
    const goal = this._goalPlan(goalId)
    if (goal.status === 'completed') throw new Error('已完成目标不能追加待办')
    const todo = planModel.normalizeTodo(input)
    if (!todo.title) throw new Error('追加待办需要标题')
    if ((goal.plan.todos || []).some(item => item.id === todo.id)) throw new Error('待办 ID 已存在：' + todo.id)
    const candidate = { nodes: goal.plan.nodes, todos: [...goal.plan.todos, todo] }
    const validation = planModel.validatePlan(candidate)
    if (!validation.ok) throw new Error('追加待办校验失败：' + validation.errors.join('；'))
    const at = nowIso()
    goal.plan.todos.push(todo)
    goal.plan.updatedAt = at
    goal.planReady = true
    goal.updatedAt = at
    this.save()
    return this.getGoalPlan(goalId)
  }

  _goalPlan(goalId) {
    const goal = this.state.goals.find(item => item.id === cleanString(goalId))
    if (!goal) throw new Error('找不到目标：' + goalId)
    if (!goal.plan) throw new Error('目标尚未写入节点/待办计划：' + goalId)
    return goal
  }

  _goalTodo(goal, todoId) {
    const todo = (goal.plan.todos || []).find(item => item.id === cleanString(todoId))
    if (!todo) throw new Error('找不到待办：' + (todoId || ''))
    return todo
  }

  assignGoalTodo(goalId, todoId, input = {}) {
    const goal = this._goalPlan(goalId)
    const todo = this._goalTodo(goal, todoId)
    const owner = cleanString(input.owner || input.platformId)
    if (!owner) throw new Error('指定待办负责人需要 owner')
    if (planModel.todoIsResolved(goal.plan, todo)) throw new Error('已完成的待办不能重新分配：' + todo.id)
    if (todo.activeDispatchId) throw new Error('待办 ' + todo.id + ' 仍有在途派发，不能改派')
    if (todo.resolution) throw new Error('已有关闭标记的待办不能改派：' + todo.id)
    if (['in_progress', 'pending_acceptance', 'done'].includes(todo.status)) throw new Error('待办当前状态不能直接改派：' + todo.status)
    const at = nowIso()
    todo.owner = owner
    todo.status = 'assigned'
    todo.updatedAt = at
    goal.plan.updatedAt = at
    goal.updatedAt = at
    this.save()
    return this.getGoalPlan(goalId)
  }

  beginGoalTodoDispatch(goalId, todoId, input = {}) {
    const goal = this._goalPlan(goalId)
    const todo = this._goalTodo(goal, todoId)
    const dispatchId = cleanString(input.dispatchId)
    const platformId = cleanString(input.platformId)
    if (!dispatchId) throw new Error('开始待办派发需要 dispatchId')
    if (!platformId) throw new Error('开始待办派发需要 platformId')
    if (!todo.owner) throw new Error('待办尚未指定负责人：' + todo.id)
    if (todo.owner !== platformId) throw new Error('待办 ' + todo.id + ' 的负责人是 ' + todo.owner + '，不能派给 ' + platformId)
    if (planModel.todoIsResolved(goal.plan, todo)) throw new Error('已完成的待办不能再派发：' + todo.id)
    if (todo.resolution) throw new Error('已有关闭标记的待办不能再派发：' + todo.id)
    if (todo.activeDispatchId) throw new Error('待办 ' + todo.id + ' 已有在途派发：' + todo.activeDispatchId)
    if (!['assigned', 'blocked', 'failed'].includes(todo.status)) throw new Error('待办状态 ' + todo.status + ' 不能派发；先验收或重新分配')
    const at = nowIso()
    todo.dispatchId = dispatchId
    todo.activeDispatchId = dispatchId
    todo.attemptCount = Number(todo.attemptCount) + 1
    todo.dispatchHistory = Array.isArray(todo.dispatchHistory) ? todo.dispatchHistory : []
    todo.dispatchHistory.push({ dispatchId, platformId, at, outcome: 'dispatch-started' })
    todo.status = 'assigned'
    todo.updatedAt = at
    goal.plan.updatedAt = at
    goal.updatedAt = at
    this.save()
    return this.getGoalPlan(goalId)
  }

  // A local send that never reached the native platform is not a native
  // failure. Clear the active attempt so the same todo can be dispatched
  // again after the host has recorded why the send never happened.
  releaseGoalTodoDispatch(goalId, todoId, input = {}) {
    const goal = this._goalPlan(goalId)
    const todo = this._goalTodo(goal, todoId)
    const dispatchId = cleanString(input.dispatchId)
    if (!dispatchId || dispatchId !== todo.activeDispatchId) throw new Error('释放待办派发必须匹配当前活动派发')
    const at = input.at || nowIso()
    todo.activeDispatchId = null
    todo.status = todo.resolution ? todo.status : 'assigned'
    todo.dispatchHistory = Array.isArray(todo.dispatchHistory) ? todo.dispatchHistory : []
    todo.dispatchHistory.push({ dispatchId, at, outcome: 'host-send-failed', reason: cleanString(input.reason) || null })
    todo.updatedAt = at
    goal.plan.updatedAt = at
    goal.updatedAt = at
    this.save()
    return this.getGoalPlan(goalId)
  }

  updateGoalTodoProgress(goalId, todoId, input = {}) {
    const goal = this._goalPlan(goalId)
    const todo = this._goalTodo(goal, todoId)
    const dispatchId = cleanString(input.dispatchId)
    if (!dispatchId || dispatchId !== todo.activeDispatchId) throw new Error('待办进展必须来自当前活动派发')
    if (planModel.todoIsResolved(goal.plan, todo) || todo.resolution) throw new Error('已解决待办不能更新进展')
    const at = input.at || nowIso()
    todo.status = 'in_progress'
    todo.lastProgressAt = at
    todo.updatedAt = at
    goal.plan.updatedAt = at
    goal.updatedAt = at
    this.save()
    return this.getGoalPlan(goalId)
  }

  recordGoalTodoDelivery(goalId, todoId, input = {}) {
    const goal = this._goalPlan(goalId)
    const todo = this._goalTodo(goal, todoId)
    const dispatchId = cleanString(input.dispatchId)
    if (!dispatchId || dispatchId !== todo.activeDispatchId) throw new Error('待办交付必须来自当前活动派发')
    if (planModel.todoIsResolved(goal.plan, todo) || todo.resolution) throw new Error('已解决待办不能重复交付')
    const at = input.at || nowIso()
    todo.status = 'pending_acceptance'
    todo.activeDispatchId = null
    todo.dispatchHistory = Array.isArray(todo.dispatchHistory) ? todo.dispatchHistory : []
    todo.dispatchHistory.push({ dispatchId, at, outcome: 'delivered' })
    todo.deliveredAt = at
    todo.deliverySummary = cleanString(input.summary) || null
    todo.evidence = [...(Array.isArray(todo.evidence) ? todo.evidence : []), ...(Array.isArray(input.evidence) ? input.evidence.map(cleanString).filter(Boolean) : cleanString(input.evidence) ? [cleanString(input.evidence)] : [])]
    todo.updatedAt = at
    goal.plan.updatedAt = at
    goal.updatedAt = at
    this.save()
    return this.getGoalPlan(goalId)
  }

  recordGoalTodoFailure(goalId, todoId, input = {}) {
    const goal = this._goalPlan(goalId)
    const todo = this._goalTodo(goal, todoId)
    const dispatchId = cleanString(input.dispatchId)
    if (!dispatchId || dispatchId !== todo.activeDispatchId) throw new Error('待办失败必须来自当前活动派发')
    if (planModel.todoIsResolved(goal.plan, todo) || todo.resolution) throw new Error('已解决待办不能记录失败')
    const at = input.at || nowIso()
    todo.status = input.status === 'blocked' ? 'blocked' : 'failed'
    todo.activeDispatchId = null
    todo.dispatchHistory = Array.isArray(todo.dispatchHistory) ? todo.dispatchHistory : []
    todo.dispatchHistory.push({ dispatchId, at, outcome: todo.status, reason: cleanString(input.reason) || null })
    todo.failure = { dispatchId, reason: cleanString(input.reason) || '原生派发失败', at, source: cleanString(input.source) || 'worker' }
    todo.updatedAt = at
    goal.plan.updatedAt = at
    goal.updatedAt = at
    this.save()
    return this.getGoalPlan(goalId)
  }

  acceptGoalTodo(goalId, todoId, input = {}) {
    const goal = this._goalPlan(goalId)
    const todo = this._goalTodo(goal, todoId)
    if (todo.status !== 'pending_acceptance') throw new Error('只有待验收的待办可以通过：' + todo.id)
    if (todo.activeDispatchId) throw new Error('待办仍有在途派发，不能验收')
    const actor = cleanString(input.actor)
    if (!actor) throw new Error('待办验收必须标明验收人 actor')
    const at = input.at || nowIso()
    todo.status = 'done'
    todo.acceptedAt = at
    todo.acceptance = { decision: 'accepted', actor, reason: cleanString(input.reason), at }
    todo.updatedAt = at
    goal.plan.updatedAt = at
    goal.updatedAt = at
    this.save()
    return this.getGoalPlan(goalId)
  }

  rejectGoalTodo(goalId, todoId, input = {}) {
    const goal = this._goalPlan(goalId)
    const todo = this._goalTodo(goal, todoId)
    if (todo.status !== 'pending_acceptance') throw new Error('只有待验收的待办可以退回：' + todo.id)
    const actor = cleanString(input.actor)
    const reason = cleanString(input.reason)
    if (!actor) throw new Error('待办退回必须标明验收人 actor')
    if (!reason) throw new Error('待办退回必须填写原因')
    const at = input.at || nowIso()
    todo.status = 'assigned'
    todo.acceptance = { decision: 'rejected', actor, reason, at }
    todo.updatedAt = at
    goal.plan.updatedAt = at
    goal.updatedAt = at
    this.save()
    return this.getGoalPlan(goalId)
  }

  closeGoalTodoByContinuation(goalId, parentTodoId, input = {}) {
    const goal = this._goalPlan(goalId)
    const parent = this._goalTodo(goal, parentTodoId)
    const childId = cleanString(input.continuationTodoId || input.supersededBy)
    const child = this._goalTodo(goal, childId)
    if (input.confirmed !== true) throw new Error('关闭失败父待办必须由主 Agent 明确确认续作覆盖剩余验收范围')
    const confirmedBy = cleanString(input.confirmedBy || input.actor)
    if (!confirmedBy) throw new Error('关闭失败父待办必须记录确认来源')
    if (!['failed', 'blocked'].includes(parent.status)) throw new Error('只有失败或受阻的父待办可以由续作关闭：' + parent.status)
    if (parent.resolution) throw new Error('父待办已有resolution，不能重复关闭')
    if (child.id === parent.id) throw new Error('待办不能由自己关闭')
    if (child.status !== 'done') throw new Error('续作待办尚未验收通过，不能关闭父待办：' + child.id)
    if (child.continuedFromTodoId !== parent.id) throw new Error('续作待办没有指向该父待办的来源链：' + child.id)
    const at = input.at || nowIso()
    parent.resolution = planModel.CLOSURE_RESOLUTION
    parent.supersededBy = child.id
    parent.coverageConfirmedAt = at
    parent.coverageConfirmedBy = confirmedBy
    parent.coverageReason = cleanString(input.reason) || null
    parent.updatedAt = at
    goal.plan.updatedAt = at
    goal.updatedAt = at
    this.save()
    return this.getGoalPlan(goalId)
  }


  // ---- Minimal incident and lesson loop (V1.6 section 6 / 8.2) ----
  // Facts and root cause are separate. A lesson can only be created from a
  // confirmed root cause (or an explicitly verified manual record), never
  // from a simulated incident, and the same signature/scope reuses its lesson.

  recordIncident(goalId, input = {}) {
    const goal = this.state.goals.find(item => item.id === cleanString(goalId))
    if (!goal) throw new Error('找不到目标：' + goalId)
    const signature = cleanString(input.signature || input.errorSignature)
    if (!signature) throw new Error('事故必须记录 signature/errorSignature')
    let facts = null
    if (typeof input.facts === 'string' && cleanString(input.facts)) facts = { summary: cleanString(input.facts) }
    else if (input.facts && typeof input.facts === 'object' && !Array.isArray(input.facts) && Object.keys(input.facts).length) facts = clone(input.facts)
    else if (cleanString(input.summary)) facts = { summary: cleanString(input.summary) }
    if (!facts) throw new Error('事故必须记录事实（facts 或 summary），不能只写归因')
    const evidence = Array.isArray(input.evidence) ? input.evidence.map(cleanString).filter(Boolean) : cleanString(input.evidence) ? [cleanString(input.evidence)] : []
    const dispatchId = cleanString(input.dispatchId) || null
    const todoId = cleanString(input.todoId) || null
    const simulated = input.simulated === true
    const existing = (this.state.incidents || []).find(item => item.goalId === goal.id && item.signature === signature && item.dispatchId === dispatchId && item.todoId === todoId && item.simulated === simulated)
    if (existing) return clone(existing)
    const at = input.at || nowIso()
    const incident = {
      id: cleanString(input.id) || newId('incident'),
      goalId: goal.id, conversationId: goal.conversationId, projectId: goal.projectId || null,
      signature, facts, evidence, partialDeliverables: Array.isArray(input.partialDeliverables) ? input.partialDeliverables.map(cleanString).filter(Boolean) : [],
      dispatchId, todoId, platformId: cleanString(input.platformId), tool: cleanString(input.tool) || null,
      disposition: cleanString(input.disposition) || null,
      verification: cleanString(input.verification) || null,
      rootCause: { status: 'unknown', description: '', evidence: [], confirmedBy: null, confirmedAt: null },
      scope: { projectId: goal.projectId || null, platformId: cleanString(input.platformId) || null, tool: cleanString(input.tool) || null, errorSignature: signature },
      simulated,
      createdAt: at, updatedAt: at,
    }
    this.state.incidents.push(incident)
    this.save()
    return clone(incident)
  }

  confirmIncidentRootCause(incidentId, input = {}) {
    const incident = (this.state.incidents || []).find(item => item.id === cleanString(incidentId))
    if (!incident) throw new Error('找不到事故：' + (incidentId || ''))
    const description = cleanString(input.description || input.rootCause)
    const confirmedBy = cleanString(input.confirmedBy || input.actor)
    const evidence = Array.isArray(input.evidence) ? input.evidence.map(cleanString).filter(Boolean) : cleanString(input.evidence) ? [cleanString(input.evidence)] : []
    if (!description) throw new Error('确认根因需要 description')
    if (!confirmedBy) throw new Error('确认根因需要 confirmedBy')
    if (!evidence.length) throw new Error('确认根因需要至少一条证据')
    const at = input.at || nowIso()
    incident.rootCause = { status: 'confirmed', description, evidence, confirmedBy, confirmedAt: at }
    incident.updatedAt = at
    this.save()
    return clone(incident)
  }

  recordLesson(input = {}) {
    let incident = null
    if (cleanString(input.incidentId)) {
      incident = (this.state.incidents || []).find(item => item.id === cleanString(input.incidentId))
      if (!incident) throw new Error('找不到事故：' + input.incidentId)
      if (incident.simulated) throw new Error('模拟事故不能晋升为真实教训')
      if (incident.rootCause.status !== 'confirmed') throw new Error('事故根因尚未确认，不能生成教训')
    }
    if (input.simulated === true) throw new Error('模拟记录不能写为真实教训')
    if (input.verified !== true) throw new Error('教训必须经过验证并明确 verified=true')
    const signature = cleanString(input.signature || input.errorSignature || incident && incident.signature)
    const rootCause = cleanString(input.rootCause || incident && incident.rootCause && incident.rootCause.description)
    const action = cleanString(input.action)
    const verification = cleanString(input.verification || incident && incident.verification)
    if (!signature || !rootCause || !action || !verification) throw new Error('教训必须绑定错误签名、根因、动作和验证')
    const scope = {
      platformId: cleanString(input.platformId) || incident && incident.scope.platformId || null,
      tool: cleanString(input.tool) || incident && incident.scope.tool || null,
      errorSignature: signature,
      projectId: cleanString(input.projectId) || incident && incident.scope.projectId || null,
    }
    const existing = (this.state.lessons || []).find(item => item.signature === signature &&
      item.scope.platformId === scope.platformId && item.scope.tool === scope.tool && item.scope.projectId === scope.projectId)
    if (existing) return clone({ ...existing, reused: true })
    const at = input.at || nowIso()
    const lesson = {
      id: cleanString(input.id) || newId('lesson'), signature, rootCause, action, verification, scope,
      sourceIncidentId: incident ? incident.id : null,
      status: 'active', simulated: false, verified: true, verifiedAt: at, createdAt: at, updatedAt: at,
    }
    this.state.lessons.push(lesson)
    this.save()
    return clone(lesson)
  }

  listLessons(filter = {}) {
    const status = cleanString(filter.status) || 'active'
    return clone((this.state.lessons || []).filter(item =>
      (status === 'all' || item.status === status) &&
      (!filter.platformId || item.scope.platformId === cleanString(filter.platformId)) &&
      (!filter.tool || item.scope.tool === cleanString(filter.tool)) &&
      (!filter.errorSignature || item.scope.errorSignature === cleanString(filter.errorSignature)) &&
      (!filter.projectId || item.scope.projectId === cleanString(filter.projectId)) &&
      (!filter.signature || item.signature === cleanString(filter.signature))))
  }

  listIncidents(filter = {}) {
    return clone((this.state.incidents || []).filter(item =>
      (!filter.goalId || item.goalId === cleanString(filter.goalId)) &&
      (!filter.signature || item.signature === cleanString(filter.signature)) &&
      (filter.includeSimulated === true || !item.simulated)))
  }

  // Only the host calls this after it has verified task acceptance, in-flight
  // dispatches, undelivered events and real user gates. An empty evidence value
  // is rejected so a bare model-declared completion cannot be persisted.
  completeGoal(goalId, verification = {}) {
    const goal = this.state.goals.find(item => item.id === cleanString(goalId))
    if (!goal) throw new Error('找不到目标：' + goalId)
    if (goal.status === 'completed') return clone(goal)
    const verifiedBy = cleanString(verification.verifiedBy)
    if (!verifiedBy) throw new Error('目标完成校验必须标明 verifiedBy')
    if (verification.evidence === undefined || verification.evidence === null || verification.evidence === '') throw new Error('目标完成校验必须提供 evidence')
    goal.status = 'completed'
    goal.completedAt = verification.at || nowIso()
    goal.completionEvidence = clone({ verifiedBy, evidence: verification.evidence })
    goal.waitingFor = null
    goal.lastAlert = null
    goal.updatedAt = nowIso()
    this.save()
    return clone(goal)
  }

  appendEvent(input = {}) {
    const type = cleanString(input.type)
    if (!WORKER_EVENT_TYPES.has(type)) throw new Error('无效的 worker 事件类型：' + type)
    const goalId = input.goalId ? cleanString(input.goalId) : null
    const conversationId = cleanString(input.conversationId)
    if (!conversationId) throw new Error('worker 事件必须带 conversationId')
    const goal = goalId ? this.state.goals.find(item => item.id === goalId) : null
    if (goalId && !goal) throw new Error('worker 事件引用的目标不存在：' + goalId)
    if (input.id) {
      const existing = this.state.events.find(event => event.id === cleanString(input.id))
      if (existing) return clone(existing)
    }
    const dedupeKey = cleanString(input.dedupeKey)
    if (dedupeKey) {
      const existing = this.state.events.find(event => event.dedupeKey === dedupeKey)
      if (existing) return clone(existing)
    }
    const now = input.createdAt || nowIso()
    const event = {
      id: cleanString(input.id) || newId('wev'),
      seq: this.state.nextSeq++,
      conversationId, goalId,
      dispatchId: input.dispatchId ? cleanString(input.dispatchId) : null,
      platformId: input.platformId ? cleanString(input.platformId) : null,
      nativeSessionId: input.nativeSessionId ? cleanString(input.nativeSessionId) : null,
      taskId: input.taskId ? cleanString(input.taskId) : null,
      todoId: input.todoId ? cleanString(input.todoId) : null,
      executionUnit: input.executionUnit && typeof input.executionUnit === 'object' ? clone(input.executionUnit) : null,
      workOrderId: input.workOrderId ? cleanString(input.workOrderId) : null,
      workOrderVersion: input.workOrderVersion === undefined ? null : input.workOrderVersion,
      stepId: input.stepId ? cleanString(input.stepId) : null,
      type,
      payload: input.payload === undefined ? null : clone(input.payload),
      evidence: input.evidence === undefined ? null : clone(input.evidence),
      dedupeKey: dedupeKey || null,
      createdAt: now, deliveredAt: null, acknowledgedAt: null,
    }
    this.state.events.push(event)
    if (goal && PROGRESS_EVENT_TYPES.has(type)) {
      goal.lastProgressAt = now
      goal.autoContinueWithoutProgress = 0
      goal.lastAlert = null
      goal.updatedAt = now
    }
    this.save()
    return clone(event)
  }

  listEvents(filter = {}) {
    return clone(this.state.events.filter(event =>
      (!filter.conversationId || event.conversationId === cleanString(filter.conversationId)) &&
      (!filter.goalId || event.goalId === cleanString(filter.goalId)) &&
      (!filter.dispatchId || event.dispatchId === cleanString(filter.dispatchId)) &&
      (!filter.undeliveredOnly || !event.deliveredAt) &&
      (!filter.decisionOnly || DECISION_EVENT_TYPES.has(event.type)) &&
      (!filter.unacknowledgedOnly || !event.acknowledgedAt)))
  }

  markEventsDelivered(eventIds, at = nowIso()) {
    const ids = new Set((Array.isArray(eventIds) ? eventIds : [eventIds]).map(cleanString).filter(Boolean))
    let changed = 0
    for (const event of this.state.events) {
      if (!ids.has(event.id)) continue
      if (!event.deliveredAt) { event.deliveredAt = at; changed += 1 }
    }
    if (changed) this.save()
    return changed
  }

  markEventsAcknowledged(eventIds, at = nowIso()) {
    const ids = new Set((Array.isArray(eventIds) ? eventIds : [eventIds]).map(cleanString).filter(Boolean))
    const targets = this.state.events.filter(event => ids.has(event.id))
    for (const event of targets) {
      if (!event.deliveredAt) throw new Error('事件尚未投递给主 Agent，不能标记 acknowledged：' + event.id)
    }
    let changed = 0
    for (const event of targets) {
      if (!event.acknowledgedAt) { event.acknowledgedAt = at; changed += 1 }
    }
    if (changed) this.save()
    return changed
  }

  // Host-recorded verified progress (e.g. task card status changed). This is
  // separate from worker events and resets only the no-progress auto-continue
  // budget; it never changes completion status by itself.
  recordProgress(goalId, at = nowIso()) {
    const goal = this.state.goals.find(item => item.id === cleanString(goalId))
    if (!goal) throw new Error('找不到目标：' + goalId)
    goal.lastProgressAt = at
    goal.autoContinueWithoutProgress = 0
    goal.lastAlert = null
    goal.updatedAt = at
    this.save()
    return clone(goal)
  }

  recordAutoContinue(goalId, at = nowIso()) {
    const goal = this.state.goals.find(item => item.id === cleanString(goalId))
    if (!goal) throw new Error('找不到目标：' + goalId)
    goal.lastAutoContinueAt = at
    goal.autoContinueCount = Number(goal.autoContinueCount) + 1
    goal.autoContinueWithoutProgress = Number(goal.autoContinueWithoutProgress) + 1
    goal.updatedAt = at
    this.save()
    return clone(goal)
  }

  // Host goal-level alert (no-progress cap, failed completion check, ...).
  // Repeats are coalesced by the loop runtime; real progress clears it so the
  // next no-progress epoch is a fresh, visible alert.
  recordGoalAlert(goalId, alert = {}, at = nowIso()) {
    const goal = this.state.goals.find(item => item.id === cleanString(goalId))
    if (!goal) throw new Error('找不到目标：' + goalId)
    goal.lastAlert = { reason: cleanString(alert.reason) || 'unknown', at, decision: clone(alert.decision || null) }
    goal.updatedAt = at
    this.save()
    return clone(goal)
  }

  // A host alert describes an active-goal condition; leaving that condition
  // (waiting_user, completion) must not leave a stale banner in the UI.
  clearGoalAlert(goalId) {
    const goal = this.state.goals.find(item => item.id === cleanString(goalId))
    if (!goal) throw new Error('找不到目标：' + goalId)
    if (!goal.lastAlert) return clone(goal)
    goal.lastAlert = null
    goal.updatedAt = nowIso()
    this.save()
    return clone(goal)
  }
}

// Pure decision for the host scheduler. `taskStatuses`, `activeDispatchCount`,
// `undeliveredEventCount`, `openUserGates` and `readyWorkExists` must come from
// host-owned state, never from the model's self-report. A model's own goal
// completion is not consulted here.
function decideGoalLoop(goal, context = {}) {
  const now = Number(context.now) || Date.now()
  if (!goal) return { action: 'idle', reason: 'goal-missing' }
  if (goal.status !== 'active') return { action: 'idle', reason: 'goal-' + goal.status }
  const required = Array.isArray(goal.requiredTasks) ? goal.requiredTasks : []
  const taskStatuses = context.taskStatuses && typeof context.taskStatuses === 'object' ? context.taskStatuses : {}
  const pendingTasks = required.filter(taskId => cleanString(taskStatuses[taskId]) !== 'done')
  const plan = goal.plan && Array.isArray(goal.plan.nodes) && Array.isArray(goal.plan.todos) ? planModel.planProgress(goal.plan) : null
  const activeDispatchCount = Math.max(0, Number(context.activeDispatchCount) || 0)
  const pendingDecisionEventCount = Math.max(0, Number(context.pendingDecisionEventCount) || 0)
  const openUserGates = Math.max(0, Number(context.openUserGates) || 0)
  const mainAgentBusy = context.mainAgentBusy === true
  const budgetAllowed = context.budgetAllowed !== false
  const readyWorkExists = context.readyWorkExists === true
  const cooldownMs = Math.max(0, Number(context.autoContinueCooldownMs) || 0)
  const maxNoProgress = Math.max(1, Number(context.maxAutoContinueWithoutProgress) || 3)
  const base = { pendingTasks, requiredTaskCount: required.length, pendingPlanTodoCount: plan ? plan.pendingTodoCount : 0, pendingPlanNodeCount: plan ? plan.pendingNodeCount : 0, planComplete: plan ? plan.complete : null }

  if (!goal.planReady) {
    if (mainAgentBusy) return { ...base, action: 'wait', reason: 'main-agent-busy' }
    if (!budgetAllowed) return { ...base, action: 'wait', reason: 'budget-blocked' }
    return { ...base, action: 'wake_main_agent', reason: 'planning-needed' }
  }
  if (!required.length && !plan) return { ...base, action: 'alert', reason: 'no-required-tasks' }

  if (pendingTasks.length === 0 && (!plan || plan.complete) && activeDispatchCount === 0 && pendingDecisionEventCount === 0 && openUserGates === 0) {
    return { ...base, action: 'complete', reason: 'all-required-tasks-accepted-and-no-pending-work' }
  }
  if (!budgetAllowed) return { ...base, action: 'wait', reason: 'budget-blocked' }
  if (mainAgentBusy) return { ...base, action: 'wait', reason: 'main-agent-busy' }
  if (pendingDecisionEventCount > 0) return { ...base, action: 'wake_main_agent', reason: 'unhandled-worker-events' }
  if (activeDispatchCount > 0) return { ...base, action: 'wait', reason: 'workers-running' }
  if (openUserGates > 0 && !readyWorkExists) return { ...base, action: 'wait_user', reason: 'real-user-gate' }
  if (Number(goal.autoContinueWithoutProgress) >= maxNoProgress) return { ...base, action: 'alert', reason: 'no-progress' }
  const lastContinue = dateMs(goal.lastAutoContinueAt)
  if (lastContinue && now - lastContinue < cooldownMs) return { ...base, action: 'wait', reason: 'auto-continue-cooldown' }
  return { ...base, action: 'wake_main_agent', reason: openUserGates > 0 ? 'ready-work-while-user-gate-open' : 'goal-incomplete' }
}

module.exports = {
  VERSION, GOAL_STATUSES, MUTABLE_GOAL_STATUSES, WORKER_EVENT_TYPES, PROGRESS_EVENT_TYPES, DECISION_EVENT_TYPES,
  PlatformGoalStore, decideGoalLoop, dateMs, isDecisionEvent,
}
