import { useCallback, useEffect, useRef, useState } from "react"
import type { ReactNode } from "react"
import { ChevronDown, ChevronRight, ListTree } from "lucide-react"
import type { AgentHubDesktopApi, DesktopGoalAlert, DesktopGoalPlan, DesktopGoalTodo, DesktopPlatformId, DesktopPlatformWorkerStateResult } from "../../../shared/desktop"
import type { DesktopPlatformInfo } from "../../../shared/platforms"
import { resolvePlatform } from "../platform"
import { compactTaskTitle, goalPlanProgress, GOAL_NODE_TITLE_MAX, GOAL_TODO_TITLE_MAX } from "../task-flow-model"
import { AgentIdentity } from "./AgentRoles"

const NODE_LABELS: Record<string, string> = { not_started: "未开始", in_progress: "进行中", blocked: "受阻", done: "完成" }
const TODO_LABELS: Record<string, string> = { unassigned: "待分配", assigned: "待接收", in_progress: "进行中", pending_acceptance: "待验收", done: "完成", blocked: "受阻", failed: "失败" }
const ALERT_REASON_LABELS: Record<string, string> = {
  "no-progress": "连续自动继续没有产生新进展，宿主已停止自动继续并告警。",
  "no-required-tasks": "目标缺少必需任务或计划，宿主无法继续。",
  "no-completion-verifier": "宿主未配置完成校验器，不能写入完成。",
}

function ownerLabel(owner: string | null): string {
  if (!owner) return "待分配"
  return resolvePlatform(owner as Parameters<typeof resolvePlatform>[0]).label
}

function acceptanceLabel(acceptance: NonNullable<DesktopGoalTodo["acceptance"]>): string {
  const decision = acceptance.decision === "accepted" ? "通过" : acceptance.decision === "rejected" ? "退回" : acceptance.decision || "已记录"
  const actor = acceptance.actor === "main-agent" ? "主 Agent" : acceptance.actor || ""
  return decision + (actor ? " · " + actor : "")
}

// The conversation task flow is the current goal plan, not the project task
// cards. Progress, delivery details and execution records live together so
// the same task is not repeated in a project ledger, modal and thread list.
export function GoalPlanView({ plan, expanded = true, onToggle, renderTodoRecords, platforms = [] }: {
  plan: DesktopGoalPlan
  expanded?: boolean
  onToggle?: () => void
  renderTodoRecords?: (todoId: string) => ReactNode
  platforms?: DesktopPlatformInfo[]
}) {
  const { doneNodes, totalNodes, resolvedTodos, totalTodos, percent } = goalPlanProgress(plan)
  const current = plan.nodes.find(node => node.status === "in_progress") || plan.nodes.find(node => node.status === "blocked") || plan.nodes.find(node => node.status !== "done")
  const waiting = plan.todos.filter(todo => todo.status === "pending_acceptance").length
  const iconFor = (platformId: string | null) => platformId ? platforms.find(platform => platform.platformId === platformId)?.iconDataUrl : undefined
  const currentNodeTitle = current ? compactTaskTitle(current.title, GOAL_NODE_TITLE_MAX) : ""
  return (
    <section className="mvp-goal-plan" aria-label="节点工作流">
      <button type="button" className="mvp-goal-plan-toggle" onClick={onToggle} aria-expanded={expanded} aria-label={"节点工作流，" + percent + "%，已解决 " + resolvedTodos + "/" + totalTodos + " 项待办，节点 " + doneNodes + "/" + totalNodes} title={expanded ? "收起节点工作流" : "展开节点工作流"}>
        <ListTree size={14} aria-hidden="true" />
        <strong>节点工作流</strong>
        <div className="mvp-goal-plan-progress mvp-progress-bar" role="progressbar" aria-label="当前对话任务进展" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} title="按当前对话已解决待办/总待办计算"><span style={{ width: percent + "%" }} /></div>
        <span className="mvp-goal-plan-percent">{percent}%</span>
        <span className="mvp-goal-plan-count">已解决 {resolvedTodos}/{totalTodos}</span>
        <span className="mvp-goal-plan-count">节点 {doneNodes}/{totalNodes}</span>
        {waiting > 0 && <span className="mvp-plan-pending">{waiting} 项待验收</span>}
        {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
      </button>
      {!expanded && current && <button type="button" className="mvp-current-node" onClick={onToggle} title={current.title} aria-label={"当前节点：" + current.title + "，" + (NODE_LABELS[current.status] || current.status)}>
        <span>{NODE_LABELS[current.status] || current.status}</span><span>{currentNodeTitle}</span>
      </button>}
      {expanded ? (
        <div className="mvp-goal-plan-grid" role="region" aria-label="节点与待办" tabIndex={0}>
          {plan.nodes.map(node => {
            const todos = plan.todos.filter(todo => todo.nodeId === node.id)
            const nodeStatus = NODE_LABELS[node.status] || node.status
            const nodeTitle = compactTaskTitle(node.title, GOAL_NODE_TITLE_MAX)
            return (
              <details key={node.id} open={node.id === current?.id} className={"mvp-goal-node mvp-goal-node--" + node.status}>
                <summary className="mvp-goal-node-head" title={node.title} aria-label={node.title + "，" + todos.length + " 项待办，" + nodeStatus}><ChevronRight size={13} aria-hidden="true" /><strong>{nodeTitle}</strong><span className="mvp-goal-node-count">{todos.length} 项</span><span className="mvp-badge">{nodeStatus}</span></summary>
                {nodeTitle !== node.title ? <div className="mvp-goal-node-full-title">{node.title}</div> : null}
                {node.dependsOn.length > 0 && <div className="mvp-goal-node-meta">前置节点 {node.dependsOn.join("、")}</div>}
                <ul className="mvp-goal-todos">
                  {todos.map(todo => {
                    const records = renderTodoRecords ? renderTodoRecords(todo.id) : null
                    const deliverables = todo.deliverables || []
                    const inputs = todo.inputs || []
                    const criteria = todo.acceptanceCriteria || []
                    const hasDelivery = deliverables.length > 0 || inputs.length > 0 || criteria.length > 0 || Boolean(todo.acceptance) || Boolean(todo.failure)
                    const statusLabel = TODO_LABELS[todo.status] || todo.status
                    const platformLabel = todo.owner ? ownerLabel(todo.owner) : "未分配"
                    const displayTitle = compactTaskTitle(todo.title, GOAL_TODO_TITLE_MAX)
                    const titleClipped = displayTitle !== todo.title
                    const hasContent = hasDelivery || Boolean(records) || titleClipped
                    const summaryLabel = todo.title + "，" + platformLabel + "，" + statusLabel
                    const summary = (
                      <>
                        <span className="mvp-goal-todo-title" title={todo.title}>{displayTitle}</span>
                        <span className={"mvp-goal-todo-platform" + (todo.owner ? "" : " mvp-goal-todo-platform--empty")}>
                          {todo.owner ? <AgentIdentity id={todo.owner as DesktopPlatformId} iconDataUrl={iconFor(todo.owner)} /> : "未分配"}
                        </span>
                        <span className="mvp-badge">{statusLabel}</span>
                        {hasContent ? <ChevronRight size={13} aria-hidden="true" /> : <span className="mvp-goal-todo-disclosure" aria-hidden="true" />}
                      </>
                    )
                    return (
                      <li key={todo.id} id={"goal-todo-" + todo.id} tabIndex={-1} className={"mvp-goal-todo mvp-goal-todo--" + todo.status}>
                        {hasContent ? (
                          <details className="mvp-goal-todo-details">
                            <summary className="mvp-goal-todo-summary" title={todo.title} aria-label={summaryLabel}>{summary}</summary>
                            <div className="mvp-goal-todo-body">
                              {titleClipped ? <div className="mvp-goal-todo-line mvp-goal-todo-full"><span>标题</span><span>{todo.title}</span></div> : null}
                              {deliverables.length > 0 && <div className="mvp-goal-todo-line"><span>交付物</span><span>{deliverables.join("、")}</span></div>}
                              {inputs.length > 0 && <div className="mvp-goal-todo-line"><span>输入</span><span>{inputs.join("、")}</span></div>}
                              {criteria.length > 0 && <details className="mvp-goal-todo-criteria"><summary>验收标准 {criteria.length} 项</summary><ul>{criteria.map((item, index) => <li key={index}>{item}</li>)}</ul></details>}
                              {todo.acceptance && <div className="mvp-goal-todo-acceptance" title={todo.acceptance.reason || undefined}>验收：{acceptanceLabel(todo.acceptance)}</div>}
                              {todo.failure && (todo.failure.reason || todo.failure.source) && <div className="mvp-goal-todo-failure">受阻/失败原因：{todo.failure.reason || todo.failure.source}</div>}
                              {records}
                            </div>
                          </details>
                        ) : (
                          <div className="mvp-goal-todo-summary mvp-goal-todo-summary--static" title={todo.title} aria-label={summaryLabel}>{summary}</div>
                        )}
                        {todo.resolution === "superseded_by_continuation" ? <div className="mvp-goal-todo-closure">原状态保留 · 已由续作 {todo.supersededBy} 完成</div> : null}
                      </li>
                    )
                  })}
                </ul>
              </details>
            )
          })}
        </div>
      ) : null}
    </section>
  )
}

// Host goal-level alert persisted as goal.lastAlert. Shown at the top of the
// main Agent area so a stopped auto-continue loop is visible without opening
// the host state file; real progress clears it on the host side.
export function GoalAlertView({ alert }: { alert: DesktopGoalAlert }) {
  const reason = alert.decision && alert.decision.reason ? alert.decision.reason : alert.reason
  const detail = ALERT_REASON_LABELS[reason] || "宿主需要主 Agent 或用户处理这条目标。"
  const time = alert.at ? new Date(alert.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : ""
  return (
    <section className="mvp-goal-alert" role="status" aria-label="宿主告警">
      <strong>宿主告警</strong>
      <span className="mvp-goal-alert-reason">{reason}</span>
      <span className="mvp-goal-alert-detail">{detail}</span>
      {time ? <span className="mvp-goal-alert-time">{time}</span> : null}
    </section>
  )
}

// The parent is keyed by conversation ID. Both panes read one host snapshot.
export function usePlatformSnapshot(bridge: AgentHubDesktopApi, conversationId: string) {
  const [result, setResult] = useState<DesktopPlatformWorkerStateResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [lastUpdated, setLastUpdated] = useState<number | null>(null)
  const inflightRef = useRef(false)
  const refresh = useCallback(async () => {
    if (inflightRef.current) return
    inflightRef.current = true
    try {
      const next = await bridge.getPlatformWorkerState(conversationId)
      if (!next.ok) throw new Error(next.error || "读取线程状态失败")
      setResult(next)
      setLastUpdated(Date.now())
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取线程状态失败")
    } finally { inflightRef.current = false }
  }, [bridge, conversationId])
  useEffect(() => {
    const whenVisible = () => { if (!document.hidden) void refresh() }
    void refresh()
    const timer = window.setInterval(whenVisible, 4000)
    document.addEventListener("visibilitychange", whenVisible)
    const unsubscribe = bridge.onPlatformLoopAlert?.(whenVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", whenVisible)
      unsubscribe?.()
    }
  }, [bridge, refresh])
  const alert = result?.goal && result.goal.status === "active" ? result.goal.lastAlert || null : null
  return { result, alert, error, lastUpdated, refresh }
}

export function MvpGoalPlan({ plan, renderTodoRecords, platforms = [] }: { plan: DesktopGoalPlan | null; renderTodoRecords?: (todoId: string) => ReactNode; platforms?: DesktopPlatformInfo[] }) {
  const [expanded, setExpanded] = useState(true)
  if (!plan) return null
  return <GoalPlanView plan={plan} expanded={expanded} onToggle={() => setExpanded(previous => !previous)} renderTodoRecords={renderTodoRecords} platforms={platforms} />
}
