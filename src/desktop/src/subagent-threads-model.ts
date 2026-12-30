import type { DesktopGoalPlan, DesktopSkillAssignment, DesktopWorkerProcessEvent, DesktopWorkerSession } from '../../shared/desktop'

export interface SubagentThreadDispatch {
  dispatchId: string
  platformId: string
  session: DesktopWorkerSession | null
  feed: DesktopSkillAssignment | null
  workerEvents: DesktopWorkerProcessEvent[]
  status: string
  request: string
  response: string
  lastAt: string | null
}

export interface SubagentThread {
  key: string
  platformId: string
  nativeSessionId: string | null
  sessions: DesktopWorkerSession[]
  dispatches: SubagentThreadDispatch[]
  active: boolean
  statusState: string
  lastAt: string | null
  todoIds: string[]
}

const TERMINAL_BAD = new Set(['failed', 'cancelled', 'unavailable'])

function clean(value: unknown): string { return String(value ?? '').trim() }
function timeMs(value: unknown): number { const parsed = Date.parse(String(value || '')); return Number.isFinite(parsed) ? parsed : 0 }
function threadKey(platformId: string, nativeSessionId: string | null, dispatchId: string): string {
  return platformId + '|' + (nativeSessionId || 'dispatch:' + dispatchId)
}

export function groupSubagentThreads(
  workers: DesktopWorkerSession[],
  feedEvents: DesktopSkillAssignment[],
  workerEvents: DesktopWorkerProcessEvent[],
  ledgerStatus: Record<string, string> = {},
  plan: DesktopGoalPlan | null = null,
): SubagentThread[] {
  const sessionByDispatch = new Map<string, DesktopWorkerSession>()
  const threadMap = new Map<string, { platformId: string; nativeSessionId: string | null; sessions: DesktopWorkerSession[]; feed: Map<string, DesktopSkillAssignment>; feedOrder: string[] }>()
  for (const session of workers) {
    if (!session || !session.dispatchId) continue
    sessionByDispatch.set(session.dispatchId, session)
    const platformId = clean(session.platformId) || 'agent'
    const key = threadKey(platformId, clean(session.nativeSessionId) || null, session.dispatchId)
    if (!threadMap.has(key)) threadMap.set(key, { platformId, nativeSessionId: clean(session.nativeSessionId) || null, sessions: [], feed: new Map(), feedOrder: [] })
    threadMap.get(key)!.sessions.push(session)
  }
  const latestFeed = new Map<string, DesktopSkillAssignment>()
  feedEvents.forEach((event, index) => {
    if (!event) return
    const key = event.dispatchId ? 'dispatch:' + event.dispatchId : 'index:' + index
    latestFeed.set(key, event)
  })
  for (const [feedKey, event] of latestFeed) {
    const dispatchId = clean(event.dispatchId)
    const matched = dispatchId ? sessionByDispatch.get(dispatchId) : null
    const platformId = clean(event.platformId || matched && matched.platformId) || 'agent'
    const nativeSessionId = matched ? clean(matched.nativeSessionId) || null : clean(event.sessionId) || null
    const key = matched ? threadKey(platformId, nativeSessionId, dispatchId) : threadKey(platformId, nativeSessionId, dispatchId || feedKey)
    if (!threadMap.has(key)) threadMap.set(key, { platformId, nativeSessionId, sessions: [], feed: new Map(), feedOrder: [] })
    const thread = threadMap.get(key)!
    const feedId = dispatchId || 'feed-only:' + feedKey
    if (!thread.feed.has(feedId)) thread.feedOrder.push(feedId)
    thread.feed.set(feedId, event)
  }
  const eventsByDispatch = new Map<string, DesktopWorkerProcessEvent[]>()
  for (const event of workerEvents) {
    if (!event || !event.dispatchId) continue
    const list = eventsByDispatch.get(event.dispatchId) || []
    list.push(event)
    eventsByDispatch.set(event.dispatchId, list)
  }
  const planTodos = plan && Array.isArray(plan.todos) ? plan.todos : []
  const threads: SubagentThread[] = []
  for (const [key, group] of threadMap) {
    const dispatches: SubagentThreadDispatch[] = []
    const coveredFeed = new Set<string>()
    for (const session of group.sessions) {
      const dispatchId = session.dispatchId
      const feed = group.feed.get(dispatchId) || null
      if (feed) coveredFeed.add(dispatchId)
      const workerList = eventsByDispatch.get(dispatchId) || []
      const status = clean((session.ledger && session.ledger.status) || ledgerStatus[dispatchId] || (feed && feed.status) || session.state) || '未知'
      const lastAt = [session.createdAt, feed && feed.at, ...workerList.map(event => event.createdAt)].filter(Boolean).sort((a, b) => timeMs(b) - timeMs(a))[0] || null
      dispatches.push({
        dispatchId, platformId: clean(session.platformId) || group.platformId, session, feed, workerEvents: workerList, status,
        request: clean(feed && feed.request) || clean(session.ledger && session.ledger.requestExcerpt),
        response: clean(feed && feed.response), lastAt,
      })
    }
    for (const feedId of group.feedOrder) {
      if (coveredFeed.has(feedId)) continue
      const feed = group.feed.get(feedId)!
      const dispatchId = clean(feed.dispatchId) || feedId
      const status = clean(feed.status || ledgerStatus[dispatchId]) || '未知'
      dispatches.push({
        dispatchId, platformId: clean(feed.platformId) || group.platformId, session: null, feed, workerEvents: [], status,
        request: clean(feed.request), response: clean(feed.response), lastAt: feed.at || null,
      })
    }
    dispatches.sort((a, b) => timeMs(a.lastAt) - timeMs(b.lastAt))
    const sessions = [...group.sessions].sort((a, b) => timeMs(a.createdAt) - timeMs(b.createdAt))
    const active = sessions.some(session => !session.terminal && !TERMINAL_BAD.has(clean(session.state)))
    const latestSession = [...sessions].reverse().find(session => !session.terminal) || [...sessions].reverse()[0] || null
    const statusState = latestSession ? clean(latestSession.state || 'unknown') : 'unknown'
    const ownTodos = new Set(sessions.map(session => clean(session.todoId)).filter(Boolean))
    const todoIds = planTodos.filter(todo => {
      if (ownTodos.has(todo.id)) return true
      if (dispatches.some(item => item.dispatchId === todo.activeDispatchId || item.dispatchId === todo.dispatchId)) return true
      return false
    }).map(todo => todo.id)
    const lastAt = [
      ...sessions.map(session => session.createdAt),
      ...dispatches.map(dispatch => dispatch.lastAt),
    ].filter(Boolean).sort((a, b) => timeMs(b) - timeMs(a))[0] || null
    threads.push({
      key, platformId: group.platformId, nativeSessionId: group.nativeSessionId, sessions, dispatches, active, statusState, lastAt,
      todoIds: [...new Set(todoIds)],
    })
  }
  // Dispatches recorded in the host plan but absent from the conversation feed
  // and active supervisors (for example unified agenthub_worker history) still
  // belong to the thread area: expose them as read-only history threads so the
  // main plan can locate them and their todo can point back to the plan.
  const coveredDispatchIds = new Set(threads.flatMap(thread => thread.dispatches.map(dispatch => dispatch.dispatchId)))
  for (const todo of planTodos) {
    const dispatchId = clean(todo.activeDispatchId) || clean(todo.dispatchId)
    if (!dispatchId || coveredDispatchIds.has(dispatchId)) continue
    coveredDispatchIds.add(dispatchId)
    const platformId = clean(todo.owner) || 'agent'
    const status = clean(todo.status) || 'unknown'
    const lastAt = clean(todo.acceptedAt) || null
    threads.push({
      key: 'plan|' + platformId + '|' + dispatchId,
      platformId,
      nativeSessionId: null,
      sessions: [],
      dispatches: [{
        dispatchId, platformId, session: null, feed: null, workerEvents: [], status,
        request: clean(todo.title), response: '', lastAt,
      }],
      active: false,
      statusState: status,
      lastAt,
      todoIds: [todo.id],
    })
  }
  return threads.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1
    return timeMs(b.lastAt) - timeMs(a.lastAt)
  })
}
