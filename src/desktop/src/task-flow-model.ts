import type { DesktopGoalPlan, DesktopGoalTodo } from "../../shared/desktop"
import type { SubagentThread, SubagentThreadDispatch } from "./subagent-threads-model"

export const GOAL_TODO_TITLE_MAX = 26
export const GOAL_NODE_TITLE_MAX = 34

// Keep compact task labels bounded by real characters instead of only relying
// on CSS width. The returned label, including the ellipsis, never exceeds the
// limit; callers keep the original title in title/aria-label and in the body.
export function compactTaskTitle(title: string, maxLength: number): string {
  const trimmed = String(title || "").trim()
  const characters = Array.from(trimmed)
  if (characters.length <= maxLength) return trimmed
  if (maxLength <= 0) return ""
  return characters.slice(0, maxLength - 1).join("").trimEnd() + "…"
}

export interface TaskRecordGroup {
  thread: SubagentThread
  dispatches: SubagentThreadDispatch[]
}

export interface OrphanRecordGroup {
  key: string
  platformId: string
  nativeSessionId: string | null
  dispatches: SubagentThreadDispatch[]
  lastAt: string | null
}

export function goalTodoResolved(plan: DesktopGoalPlan, todo: DesktopGoalTodo): boolean {
  if (todo.status === "done") return true
  if (todo.resolution === "superseded_by_continuation" && todo.supersededBy) {
    return plan.todos.some(item => item.id === todo.supersededBy && item.status === "done")
  }
  return false
}

export function filterGoalPlan(plan: DesktopGoalPlan | null, platformFilter = "all"): DesktopGoalPlan | null {
  if (!plan) return null
  if (!platformFilter || platformFilter === "all") return plan
  const owner = platformFilter.toLowerCase()
  const todos = plan.todos.filter(todo => (todo.owner || "").toLowerCase() === owner)
  const nodeIds = new Set(todos.map(todo => todo.nodeId))
  const nodes = plan.nodes.filter(node => nodeIds.has(node.id))
  const resolved = todos.filter(todo => goalTodoResolved(plan, todo)).length
  const pending = todos.filter(todo => !goalTodoResolved(plan, todo)).length
  return {
    ...plan,
    nodes,
    todos,
    complete: nodes.length > 0 && pending === 0 && nodes.every(node => node.status === "done"),
    pendingTodoCount: pending,
    pendingNodeCount: nodes.filter(node => node.status !== "done").length,
    resolvedTodoCount: resolved,
    readyTodoIds: plan.readyTodoIds.filter(id => todos.some(todo => todo.id === id)),
  }
}

export function goalPlanProgress(plan: DesktopGoalPlan | null) {
  const todos = plan?.todos || []
  const nodes = plan?.nodes || []
  const resolvedTodos = plan?.resolvedTodoCount || 0
  return {
    resolvedTodos,
    totalTodos: todos.length,
    doneNodes: nodes.filter(node => node.status === "done").length,
    totalNodes: nodes.length,
    percent: todos.length ? Math.round((resolvedTodos / todos.length) * 100) : 0,
  }
}

// Map each dispatch to the todo it delivered. The todo itself is the stable
// owner of the record; unmatched dispatches stay visible as a separate history
// group instead of becoming a second copy of the task list.
export function taskRecordGroups(threads: SubagentThread[], plan: DesktopGoalPlan | null): { recordsByTodo: Map<string, TaskRecordGroup[]>; orphanGroups: OrphanRecordGroup[] } {
  const recordsByTodo = new Map<string, TaskRecordGroup[]>()
  const orphanGroups: OrphanRecordGroup[] = []
  const planTodos = plan?.todos || []
  const todoById = new Map(planTodos.map(todo => [todo.id, todo]))
  for (const thread of threads) {
    const todoGroups = new Map<string, SubagentThreadDispatch[]>()
    const orphans: SubagentThreadDispatch[] = []
    for (const dispatch of thread.dispatches) {
      let todoId = dispatch.session?.todoId && todoById.has(dispatch.session.todoId) ? dispatch.session.todoId : null
      if (!todoId) {
        const matched = planTodos.find(todo => todo.dispatchId === dispatch.dispatchId || todo.activeDispatchId === dispatch.dispatchId)
        if (matched) todoId = matched.id
      }
      if (!todoId) {
        const linked = thread.todoIds.filter(id => todoById.has(id))
        if (linked.length === 1) todoId = linked[0]
      }
      if (todoId) {
        const list = todoGroups.get(todoId) || []
        list.push(dispatch)
        todoGroups.set(todoId, list)
      } else {
        orphans.push(dispatch)
      }
    }
    for (const [todoId, dispatches] of todoGroups) {
      const list = recordsByTodo.get(todoId) || []
      list.push({ thread, dispatches })
      recordsByTodo.set(todoId, list)
    }
    if (orphans.length) {
      const lastAt = orphans.map(dispatch => dispatch.lastAt).filter(Boolean).sort((a, b) => String(b).localeCompare(String(a)))[0] || null
      orphanGroups.push({ key: thread.key, platformId: thread.platformId, nativeSessionId: thread.nativeSessionId, dispatches: orphans, lastAt })
    }
  }
  return { recordsByTodo, orphanGroups }
}
