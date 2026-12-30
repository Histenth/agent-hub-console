'use strict'

// The one platform-neutral worker contract. A platform adapter only converts
// its native application/session into this contract; the host owns the state
// machine, dispatch identity, event queue, wait/transport semantics, main-Agent
// wakeup and UI. Platform adapters must never impose their own wait time,
// timeout=failure rule, event ordering or completion semantics.

const { WORKER_EVENT_TYPES, PlatformGoalStore } = require('./platform-goal.cjs')

const WORKER_STATES = new Set(['queued', 'accepted', 'generating', 'tool_running', 'needs_input', 'stalled', 'completed', 'failed', 'cancelled', 'unavailable'])
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled'])
const TERMINAL_EVENT_STATE = { final: 'completed', failed: 'failed', cancelled: 'cancelled' }

function clean(value) { return String(value ?? '').trim() }

function validateWorkerAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new Error('WorkerAdapter 必须是对象')
  if (!clean(adapter.id)) throw new Error('WorkerAdapter 必须有稳定的 id')
  if (typeof adapter.send !== 'function') throw new Error('WorkerAdapter ' + adapter.id + ' 缺少 send')
  if (typeof adapter.observe !== 'function') throw new Error('WorkerAdapter ' + adapter.id + ' 缺少 observe')
  for (const method of ['reply', 'cancel', 'openNative']) {
    if (adapter[method] !== undefined && typeof adapter[method] !== 'function') throw new Error('WorkerAdapter ' + adapter.id + ' 的 ' + method + ' 必须是函数')
  }
  return adapter
}

function eventInput(event, adapterId, dispatchId, session, fallbackSessionId) {
  if (!event || typeof event !== 'object') throw new Error('Adapter ' + adapterId + ' 返回了无效事件')
  const type = clean(event.type)
  if (!WORKER_EVENT_TYPES.has(type)) throw new Error('Adapter ' + adapterId + ' 返回了未定义事件类型：' + type)
  if (type === 'needs_attention') throw new Error('Adapter ' + adapterId + ' 不能生成宿主级 needs_attention 事件；请返回真实状态或 stalled/unavailable')
  const nativeEventId = clean(event.nativeEventId || event.id)
  if (!nativeEventId) throw new Error('Adapter ' + adapterId + ' 的事件缺少稳定的 nativeEventId/id；无法去重')
  const eventSessionId = clean(event.nativeSessionId || fallbackSessionId) || null
  if (eventSessionId && session.nativeSessionId && eventSessionId !== session.nativeSessionId) {
    throw new Error('Adapter ' + adapterId + ' 在同一个 dispatch 内切换了原生会话：' + session.nativeSessionId + ' -> ' + eventSessionId)
  }
  if (TERMINAL_EVENT_STATE[type] && !eventSessionId) throw new Error('Adapter ' + adapterId + ' 的终态事件缺少原生 session/threadId，不能作为完成/失败证据')
  let payload = event.payload === undefined ? null : event.payload
  if (type === 'cancelled') {
    const base = payload && typeof payload === 'object' && !Array.isArray(payload) ? { ...payload } : (payload === null || payload === undefined ? {} : { message: String(payload) })
    payload = { ...base, cancelSource: session.cancelSource || 'platform' }
  }
  return {
    conversationId: session.conversationId, goalId: session.goalId || null,
    dispatchId, platformId: adapterId, nativeSessionId: eventSessionId,
    taskId: session.taskId || null,
    todoId: session.todoId || null,
    executionUnit: session.executionUnit || null,
    workOrderId: session.workOrderId || null,
    workOrderVersion: session.workOrderVersion === undefined ? null : session.workOrderVersion,
    stepId: session.stepId || null,
    type,
    payload,
    evidence: event.evidence === undefined ? null : event.evidence,
    dedupeKey: adapterId + ':' + dispatchId + ':' + nativeEventId,
    createdAt: event.at || event.createdAt || new Date().toISOString(),
  }
}

class WorkerSupervisor {
  constructor(options = {}) {
    this.adapter = validateWorkerAdapter(options.adapter)
    if (!(options.store instanceof PlatformGoalStore)) throw new Error('WorkerSupervisor 需要平台 Goal/事件 store')
    this.store = options.store
    this.sessions = new Map() // keyed by host dispatchId, never by native sessionId
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date().toISOString()
  }

  session(dispatchId) { return this.sessions.get(clean(dispatchId)) || null }
  listSessions() { return [...this.sessions.values()].map(session => ({ ...session })) }
  activeSessions() { return this.listSessions().filter(session => !TERMINAL_STATES.has(session.state)) }

  activeNativeOwner(nativeSessionId, excludeDispatchId) {
    const nativeId = clean(nativeSessionId)
    if (!nativeId) return null
    for (const session of this.sessions.values()) {
      if (session.dispatchId === excludeDispatchId) continue
      if (TERMINAL_STATES.has(session.state)) continue
      if (session.nativeSessionId === nativeId) return session
    }
    return null
  }

  // send only confirms that the native adapter accepted/queued the task. It
  // must not wait for a final answer. A native session/thread may be assigned
  // later through observe events (e.g. Codex CLI thread.started).
  async send(input = {}) {
    const dispatchId = clean(input.dispatchId)
    const conversationId = clean(input.conversationId)
    if (!dispatchId) throw new Error('worker_send 必须带由宿主账本生成的 dispatchId')
    if (!conversationId) throw new Error('worker_send 必须带 conversationId')
    if (!String(input.text || '').trim()) throw new Error('worker_send 的 text 不能为空')
    if (this.sessions.has(dispatchId)) throw new Error('该 dispatchId 已经绑定 worker，不能重复发送')
    // Refuse BEFORE the native send when the caller names a session another live
    // dispatch already owns (e.g. same conversation reused across goals).
    const expectedSession = clean(input.workerSessionId)
    if (expectedSession && this.activeNativeOwner(expectedSession, dispatchId)) throw new Error('原生会话已被另一个在途派发占用：' + expectedSession)
    const result = await this.adapter.send({ ...input, dispatchId, conversationId, goalId: input.goalId || null }) || {}
    const returnedState = clean(result.state)
    if (returnedState && !WORKER_STATES.has(returnedState)) throw new Error('Adapter ' + this.adapter.id + ' 返回了未定义状态：' + returnedState)
    if (returnedState && TERMINAL_STATES.has(returnedState)) throw new Error('Adapter ' + this.adapter.id + ' 的 send 不能返回终态；最终结果必须来自 observe 的原生事件')
    const session = {
      dispatchId, conversationId, goalId: input.goalId || null,
      taskId: input.taskId || null, todoId: input.todoId || null, executionUnit: input.executionUnit && typeof input.executionUnit === 'object' ? input.executionUnit : null, workOrderId: input.workOrderId || null,
      cancelSource: null,
      workOrderVersion: input.workOrderVersion === undefined ? null : input.workOrderVersion,
      stepId: input.stepId || null,
      nativeSessionId: clean(result.nativeSessionId || result.sessionId) || null,
      state: returnedState || (result.accepted === false ? 'queued' : 'accepted'),
      terminal: false, lastObservedAt: null, createdAt: this.clock(), stateChangedAt: this.clock(),
    }
    if (session.nativeSessionId && this.activeNativeOwner(session.nativeSessionId, dispatchId)) {
      throw new Error('原生会话已被另一个在途派发占用：' + session.nativeSessionId)
    }
    this.sessions.set(dispatchId, session)
    return { dispatchId, nativeSessionId: session.nativeSessionId, state: session.state, accepted: result.accepted !== false }
  }

  // Read one native snapshot. Errors are an availability problem, not a task
  // failure; no failed terminal event is fabricated. Only stable native events
  // are written to the persistent event queue.
  async poll(dispatchId) {
    const key = clean(dispatchId)
    const session = this.sessions.get(key)
    if (!session) throw new Error('未知的 worker dispatch：' + key)
    if (session.terminal) return { dispatchId: key, nativeSessionId: session.nativeSessionId, state: session.state, eventsAdded: 0, terminal: true }
    const previousState = session.state
    let snapshot
    try {
      snapshot = await this.adapter.observe({
        dispatchId: key, sessionId: session.nativeSessionId, nativeSessionId: session.nativeSessionId,
        conversationId: session.conversationId, goalId: session.goalId,
      })
    } catch (error) {
      if (session.state !== 'unavailable') session.stateChangedAt = this.clock()
      session.state = 'unavailable'
      session.lastObservedAt = this.clock()
      return { dispatchId: key, state: 'unavailable', eventsAdded: 0, terminal: false, error: error && error.message ? error.message : String(error) }
    }
    if (!snapshot || typeof snapshot !== 'object') throw new Error('Adapter ' + this.adapter.id + ' 的 observe 未返回快照')
    const rawState = clean(snapshot.state)
    if (rawState && !WORKER_STATES.has(rawState)) throw new Error('Adapter ' + this.adapter.id + ' 返回了未定义状态：' + rawState)
    const observedNative = clean(snapshot.nativeSessionId || snapshot.sessionId)
    if (observedNative) {
      if (session.nativeSessionId && observedNative !== session.nativeSessionId) {
        throw new Error('Adapter ' + this.adapter.id + ' 在同一个 dispatch 内切换了原生会话：' + session.nativeSessionId + ' -> ' + observedNative)
      }
      if (this.activeNativeOwner(observedNative, key)) throw new Error('原生会话已被另一个在途派发占用：' + observedNative)
      session.nativeSessionId = observedNative
    }
    const events = Array.isArray(snapshot.events) ? snapshot.events : []
    const existingKeys = new Set(this.store.listEvents({ conversationId: session.conversationId, dispatchId: key, goalId: session.goalId || undefined }).map(event => event.dedupeKey))
    let added = 0
    let terminalFromEvent = null
    for (const event of events) {
      const input = eventInput(event, this.adapter.id, key, session, session.nativeSessionId)
      if (input.nativeSessionId && !session.nativeSessionId) {
        if (this.activeNativeOwner(input.nativeSessionId, key)) throw new Error('原生会话已被另一个在途派发占用：' + input.nativeSessionId)
        session.nativeSessionId = input.nativeSessionId
      }
      if (input.type === 'final' || input.type === 'failed' || input.type === 'cancelled') terminalFromEvent = TERMINAL_EVENT_STATE[input.type]
      if (!existingKeys.has(input.dedupeKey)) { added += 1; existingKeys.add(input.dedupeKey) }
      this.store.appendEvent(input)
    }
    if (terminalFromEvent) {
      if (!session.nativeSessionId) throw new Error('Adapter ' + this.adapter.id + ' 的终态事件没有可核验的原生 session/threadId')
      session.terminal = true
      session.state = terminalFromEvent
    } else {
      if (TERMINAL_STATES.has(rawState)) throw new Error('Adapter ' + this.adapter.id + ' 报告了终态 ' + rawState + '，但没有对应的最终/失败/取消事件；不能据此结束任务')
      if (rawState) session.state = rawState
    }
    if (session.state !== previousState) session.stateChangedAt = this.clock()
    session.lastObservedAt = this.clock()
    return { dispatchId: key, nativeSessionId: session.nativeSessionId, state: session.state, eventsAdded: added, terminal: session.terminal }
  }

  async pollAll() {
    const results = []
    for (const session of this.activeSessions()) results.push(await this.poll(session.dispatchId))
    return results
  }

  async reply(dispatchId, text, extra = {}) {
    const session = this.sessions.get(clean(dispatchId))
    if (!session) throw new Error('未知的 worker dispatch：' + dispatchId)
    if (session.terminal) throw new Error('已终态的 worker 不能再答复')
    if (typeof this.adapter.reply !== 'function') throw new Error('Adapter ' + this.adapter.id + ' 不支持子 Agent 中途提问的答复')
    if (!String(text || '').trim()) throw new Error('答复内容不能为空')
    return this.adapter.reply({ dispatchId: session.dispatchId, sessionId: session.nativeSessionId, nativeSessionId: session.nativeSessionId, conversationId: session.conversationId, goalId: session.goalId, text: String(text), ...extra })
  }

  // Restore one active dispatch from the host recovery snapshot. This is the
  // only way to recreate a worker session without sending a second time. The
  // adapter is responsible for proving it can observe the same native thread;
  // this method only validates the platform-neutral identifiers and state.
  restoreSession(snapshot = {}) {
    const dispatchId = clean(snapshot.dispatchId)
    const conversationId = clean(snapshot.conversationId)
    const goalId = clean(snapshot.goalId)
    const nativeSessionId = clean(snapshot.nativeSessionId) || null
    if (!dispatchId || !conversationId || !goalId) throw new Error('恢复 Worker 需要 dispatchId、conversationId 和 goalId')
    if (this.sessions.has(dispatchId)) throw new Error('Worker 会话已经存在：' + dispatchId)
    const state = clean(snapshot.state) || 'accepted'
    if (!WORKER_STATES.has(state) || TERMINAL_STATES.has(state)) throw new Error('恢复 Worker 的状态无效或已终态：' + state)
    if (nativeSessionId && this.activeNativeOwner(nativeSessionId, dispatchId)) throw new Error('恢复会重复占用原生会话：' + nativeSessionId)
    const session = {
      dispatchId, conversationId, goalId,
      taskId: snapshot.taskId || null,
      todoId: snapshot.todoId || null,
      executionUnit: snapshot.executionUnit && typeof snapshot.executionUnit === 'object' ? snapshot.executionUnit : null,
      cancelSource: clean(snapshot.cancelSource) || null,
      workOrderId: snapshot.workOrderId || null,
      workOrderVersion: snapshot.workOrderVersion === undefined ? null : snapshot.workOrderVersion,
      stepId: snapshot.stepId || null,
      nativeSessionId, state, terminal: false,
      lastObservedAt: snapshot.lastObservedAt || null,
      stateChangedAt: snapshot.stateChangedAt || snapshot.createdAt || this.clock(),
      createdAt: snapshot.createdAt || this.clock(),
    }
    this.sessions.set(dispatchId, session)
    return { ...session }
  }

  async cancel(dispatchId, extra = {}) {
    const session = this.sessions.get(clean(dispatchId))
    if (!session) throw new Error('未知的 worker dispatch：' + dispatchId)
    if (session.terminal) return { dispatchId: session.dispatchId, state: session.state, alreadyTerminal: true }
    if (typeof this.adapter.cancel !== 'function') throw new Error('Adapter ' + this.adapter.id + ' 不支持取消')
    const cancelSource = clean(extra.cancelSource || extra.source) || 'main-agent'
    if (!['user', 'main-agent', 'host-restart'].includes(cancelSource)) throw new Error('无效的取消来源：' + cancelSource)
    session.cancelSource = cancelSource
    return this.adapter.cancel({ dispatchId: session.dispatchId, sessionId: session.nativeSessionId, nativeSessionId: session.nativeSessionId, conversationId: session.conversationId, ...extra, cancelSource })
  }

  async openNative(dispatchId, extra = {}) {
    const session = this.sessions.get(clean(dispatchId))
    if (!session) throw new Error('未知的 worker dispatch：' + dispatchId)
    if (typeof this.adapter.openNative !== 'function') throw new Error('Adapter ' + this.adapter.id + ' 不支持打开原生会话')
    return this.adapter.openNative({ dispatchId: session.dispatchId, sessionId: session.nativeSessionId, nativeSessionId: session.nativeSessionId, conversationId: session.conversationId, ...extra })
  }
}

module.exports = { WORKER_STATES, TERMINAL_STATES, validateWorkerAdapter, WorkerSupervisor }
