import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ChevronRight, CircleAlert, Copy, ListChecks, Loader2, Network, RefreshCw, Square } from "lucide-react"
import type { AgentHubDesktopApi, DesktopHandoffDocumentKind, DesktopPlatformId, DesktopSkillAssignment, DesktopWorkerSession } from "../../../shared/desktop"
import { conversationTimeLabel, dispatchStatusLabel, timeLabel } from "../mvp-helpers"
import { resolvePlatform } from "../platform"
import { AgentIdentity } from "./AgentRoles"
import type { DesktopPlatformInfo } from "../../../shared/platforms"
import { MvpGoalPlan } from "./MvpGoalPlan"
import type { usePlatformSnapshot } from "./MvpGoalPlan"
import { MvpDialog } from "./MvpDialog"
import { currentToolFor, eventText, eventTitle, goalLabel, latestEventText, terminalEventFor, workerStateLabel, workerStateTone } from "../worker-panel-model"
import { groupSubagentThreads } from "../subagent-threads-model"
import { filterGoalPlan, taskRecordGroups, type OrphanRecordGroup } from "../task-flow-model"

interface MvpSubagentThreadsProps {
  bridge: AgentHubDesktopApi
  conversationId: string
  feedEvents: DesktopSkillAssignment[]
  feedLoading: boolean
  snapshot: ReturnType<typeof usePlatformSnapshot>
  platforms: DesktopPlatformInfo[]
  feedError: string | null
  onRefreshFeed: () => Promise<void>
  ledgerDispatchStatus: Record<string, string>
  workerPlatformIds: DesktopPlatformId[]
}

type ThreadDocumentView = {
  title: string
  loading: boolean
  error: string | null
  path?: string
  text?: string
}

function dispatchTone(status: string): string {
  if (status === "delivered") return "ok"
  if (status === "failed") return "danger"
  if (["cancelled", "timedOut", "uncertain"].includes(status)) return "warn"
  return "neutral"
}

function badgeToneClass(tone: string): string {
  return tone === "ok" ? "mvp-badge--ok" : tone === "danger" ? "mvp-badge--danger" : tone === "warn" ? "mvp-badge--warn" : ""
}

function DispatchEntry({ dispatch, onOpenDocument, onCancel, cancelling }: {
  dispatch: ReturnType<typeof groupSubagentThreads>[number]["dispatches"][number]
  onOpenDocument: (dispatchId: string, kind: DesktopHandoffDocumentKind, label: string) => void
  onCancel: (session: DesktopWorkerSession) => void
  cancelling: boolean
}) {
  const session = dispatch.session
  const platform = resolvePlatform(dispatch.platformId)
  const terminalEvent = terminalEventFor(dispatch.workerEvents)
  const questions = dispatch.workerEvents.filter(event => event.type === "needs_input")
  const currentTool = currentToolFor(dispatch.workerEvents)
  const lastText = latestEventText(dispatch.workerEvents)
  const response = dispatch.response || (terminalEvent ? eventText(terminalEvent) : "")
  const handoff = session?.ledger?.handoff
  const checked = session?.ledger?.handoffResult
  const state = session ? workerStateLabel(session.state) : dispatchStatusLabel(dispatch.status)
  const tone = session ? workerStateTone(session.state) : dispatchTone(dispatch.status)
  const open = (kind: DesktopHandoffDocumentKind, label: string) => onOpenDocument(dispatch.dispatchId, kind, label)
  return (
    <article className="mvp-thread-dispatch" tabIndex={-1} id={"thread-dispatch-" + dispatch.dispatchId}>
      <div className="mvp-thread-dispatch-head">
        <div className="mvp-thread-dispatch-id">
          <code title={dispatch.dispatchId}>{dispatch.dispatchId}</code>
          {dispatch.lastAt ? <time dateTime={dispatch.lastAt}>{timeLabel(dispatch.lastAt)}</time> : null}
        </div>
        <span className={"mvp-badge " + badgeToneClass(tone)}>{state}</span>
      </div>
      {session?.taskId ? <div className="mvp-worker-card-meta">任务 <code>{session.taskId}</code></div> : null}
      {session?.executionUnit ? <div className="mvp-worker-card-meta">执行单元 · {session.executionUnit.mode === "team" ? "平台团队" : session.executionUnit.mode === "single" ? "单执行体" : "未声明"} · 内部活动{session.executionUnit.internalActivityVisible ? "可读" : "不可读"} · 预算{session.executionUnit.internalBudgetCovered ? "覆盖" : "未声明"} · 取消{session.executionUnit.internalCancelCovered ? "覆盖" : "未声明"}</div> : null}
      {currentTool ? <div className="mvp-worker-card-meta">当前步骤 · {currentTool}</div> : null}
      {dispatch.request ? <div className="mvp-dialog-bubble mvp-dialog-bubble--request"><span>主 Agent 派发</span><div>{dispatch.request}</div></div> : null}
      {questions.map(question => <div key={question.id} className="mvp-dialog-bubble mvp-dialog-bubble--reply"><span>子 Agent 提问</span><div>{eventText(question) || eventTitle(question)}</div></div>)}
      {response && (terminalEvent?.type === "failed" || terminalEvent?.type === "cancelled" || ["failed", "cancelled", "timedOut"].includes(dispatch.status))
        ? <div className="mvp-worker-card-terminal is-failed">{state} · {response}</div>
        : response ? <div className="mvp-dialog-bubble mvp-dialog-bubble--reply"><span>{platform.label} 回复</span><div>{response}</div></div> : null}
      {!response && session && lastText && !terminalEvent ? <div className="mvp-worker-card-recent">{lastText}</div> : null}
      {dispatch.workerEvents.length > 0 && (
        <details className="mvp-thread-events">
          <summary>过程记录 · {dispatch.workerEvents.length} 条</summary>
          {dispatch.workerEvents.map(event => (
            <div key={event.id}>
              <span>{eventTitle(event)} · {timeLabel(event.createdAt)}</span>
              {event !== terminalEvent && event.type !== "needs_input" && eventText(event)}
            </div>
          ))}
        </details>
      )}
      {handoff?.mode === "package" ? (
        <div className="mvp-worker-card-docs" aria-label="交接包与结果清单">
          <span className="mvp-worker-card-docs-label">交接包</span>
          <button type="button" className="mvp-worker-doc-button" onClick={() => open("manifest", "manifest.json")}>manifest</button>
          <button type="button" className="mvp-worker-doc-button" onClick={() => open("brief", "任务说明")}>任务说明</button>
          <button type="button" className="mvp-worker-doc-button" onClick={() => open("acceptance", "验收标准")}>验收标准</button>
          <button type="button" className="mvp-worker-doc-button" onClick={() => open("result", "结果清单")}>结果清单</button>
          {checked ? <span className={"mvp-worker-card-check" + (checked.ok ? " is-ok" : " is-invalid")} title={checked.ok ? "宿主已核对标识、版本与 outbox 产物" : checked.errors.map(issue => issue.message).join("；")}>{checked.ok ? "清单校验通过" : "清单校验未通过"}</span> : null}
        </div>
      ) : handoff?.mode === "inline" ? <div className="mvp-worker-card-meta">内嵌文本派发 · {handoff.reason === "adapter-no-local-files" ? "平台未声明本机文件能力" : "无本机交接包"}</div> : null}
      {session && !session.terminal ? <div className="mvp-worker-card-actions"><button type="button" className="mvp-worker-doc-button mvp-worker-cancel-button" onClick={() => onCancel(session)} disabled={cancelling} title="由真实用户确认后请求平台停止该原生会话；不会自动重新派发"><Square size={11} aria-hidden="true" />{cancelling ? "正在请求停止…" : "请求停止"}</button></div> : null}
    </article>
  )
}

function SessionLabel({ id }: { id: string | null }) {
  const [note, setNote] = useState("")
  useEffect(() => {
    if (!note) return
    const timer = window.setTimeout(() => setNote(""), 1600)
    return () => window.clearTimeout(timer)
  }, [note])
  if (!id) return null
  return <div className="mvp-thread-session">
    <code title={id}>{id}</code>
    <button className="btn btn-ghost btn-sm" type="button" title="复制原生会话 ID" aria-label="复制原生会话 ID"
      onClick={async () => {
        try { await navigator.clipboard.writeText(id); setNote("已复制") }
        catch { setNote("请手动复制") }
      }}><Copy size={12} aria-hidden="true" />{note}</button>
  </div>
}

function HistoryGroup({ group, icon, onOpenDocument, onCancel, cancellingId }: {
  group: OrphanRecordGroup
  icon?: string | null
  onOpenDocument: (dispatchId: string, kind: DesktopHandoffDocumentKind, label: string) => void
  onCancel: (session: DesktopWorkerSession) => void
  cancellingId: string | null
}) {
  const latest = group.dispatches[group.dispatches.length - 1]
  return (
    <details className="mvp-history-group">
      <summary className="mvp-history-summary">
        <AgentIdentity id={group.platformId as DesktopPlatformId} iconDataUrl={icon} />
        <span>{group.dispatches.length} 次派发</span>
        {latest && <span className={"mvp-badge " + badgeToneClass(dispatchTone(latest.status))}>{dispatchStatusLabel(latest.status)}</span>}
        {group.lastAt && <time title={timeLabel(group.lastAt)}>{conversationTimeLabel(group.lastAt)}</time>}
        <ChevronRight size={14} aria-hidden="true" />
      </summary>
      <div className="mvp-history-body">
        {group.nativeSessionId ? <SessionLabel id={group.nativeSessionId} /> : null}
        {group.dispatches.map(dispatch => <DispatchEntry key={dispatch.dispatchId} dispatch={dispatch} onOpenDocument={onOpenDocument} onCancel={onCancel} cancelling={cancellingId === dispatch.dispatchId} />)}
      </div>
    </details>
  )
}

export function MvpSubagentThreads({ bridge, platforms, snapshot, onRefreshFeed, feedError, conversationId, feedEvents, feedLoading, ledgerDispatchStatus, workerPlatformIds }: MvpSubagentThreadsProps) {
  const { result, refresh, error, lastUpdated } = snapshot
  const { workers = [], events = [], goal = null, plan = null } = result || {}
  const loading = !result && !error
  const [refreshing, setRefreshing] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [documentView, setDocumentView] = useState<ThreadDocumentView | null>(null)
  const [cancellingId, setCancellingId] = useState<string | null>(null)
  const [platformFilter, setPlatformFilter] = useState("all")
  const [showHistory, setShowHistory] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)

  const openDocument = useCallback(async (dispatchId: string, kind: DesktopHandoffDocumentKind, label: string) => {
    setDocumentView({ title: label, loading: true, error: null })
    try {
      const result = await bridge.readHandoffDocument(conversationId, dispatchId, kind)
      if (!result.ok) throw new Error(result.error || "读取交接包文件失败")
      setDocumentView({ title: label, loading: false, error: null, path: result.path || "", text: result.text || "" })
    } catch (err) { setDocumentView({ title: label, loading: false, error: err instanceof Error ? err.message : String(err) }) }
  }, [bridge, conversationId])

  const cancelWorker = useCallback(async (session: DesktopWorkerSession) => {
    if (!session.dispatchId || cancellingId) return
    if (typeof window === "undefined" || typeof window.confirm !== "function") return
    const platform = resolvePlatform(session.platformId).label
    if (!window.confirm("确认真实用户取消 " + platform + " 的派发 " + session.dispatchId + "？\n这会请求平台停止原生会话，保留已有事件与证据，宿主不会自动重新派发该待办。")) return
    setCancellingId(session.dispatchId)
    setActionError(null)
    try {
      const result = await bridge.cancelPlatformWorker(conversationId, session.dispatchId)
      if (!result.ok) throw new Error(result.error || "平台拒绝了停止请求")
      await refresh()
    } catch (err) { setActionError(err instanceof Error ? err.message : String(err)) }
    finally { setCancellingId(null) }
  }, [bridge, cancellingId, conversationId, refresh])

  const threads = useMemo(() => groupSubagentThreads(workers, feedEvents, events, ledgerDispatchStatus, plan), [workers, feedEvents, events, ledgerDispatchStatus, plan])
  const platformOptions = useMemo(() => {
    const ids = new Set<string>(workerPlatformIds)
    threads.forEach(thread => ids.add(thread.platformId))
    for (const todo of plan?.todos || []) { if (todo.owner) ids.add(todo.owner) }
    return [...ids]
  }, [workerPlatformIds, threads, plan])
  const { recordsByTodo, orphanGroups } = useMemo(() => taskRecordGroups(threads, plan), [threads, plan])
  const filteredPlan = useMemo(() => filterGoalPlan(plan, platformFilter), [plan, platformFilter])
  const flowPlan = filteredPlan && filteredPlan.nodes.length > 0 ? filteredPlan : null
  const visibleOrphans = platformFilter === "all" ? orphanGroups : orphanGroups.filter(group => group.platformId === platformFilter)
  const hasPlan = Boolean(plan && (plan.nodes?.length || plan.todos?.length))
  const hasActivity = hasPlan || threads.length > 0
  const filterLabel = platformFilter === "all" ? "" : resolvePlatform(platformFilter as DesktopPlatformId).label
  const waiting = feedLoading && !threads.length && !plan
  const iconFor = (id: string) => platforms.find(platform => platform.platformId === id)?.iconDataUrl

  const renderTodoRecords = useCallback((todoId: string) => {
    const groups = recordsByTodo.get(todoId) || []
    const count = groups.reduce((total, group) => total + group.dispatches.length, 0)
    if (!count) return null
    return (
      <details className="mvp-todo-record-details">
        <summary>执行记录 {count}</summary>
        <div className="mvp-todo-record-list">
          {groups.map(group => (
            <div key={group.thread.key} className="mvp-todo-record-group">
              {group.thread.nativeSessionId ? <SessionLabel key={group.thread.key + "-session"} id={group.thread.nativeSessionId} /> : null}
              {group.dispatches.map(dispatch => <DispatchEntry key={dispatch.dispatchId} dispatch={dispatch} onOpenDocument={openDocument} onCancel={cancelWorker} cancelling={cancellingId === dispatch.dispatchId} />)}
            </div>
          ))}
        </div>
      </details>
    )
  }, [recordsByTodo, openDocument, cancelWorker, cancellingId])

  const selectPlatform = (id: string) => {
    setPlatformFilter(id)
    setShowHistory(false)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }

  return (
    <div className="mvp-worker-embed" aria-label="任务流程与执行记录">
      <header className="mvp-panel-head mvp-panel-head--compact">
        <h3><Network size={14} aria-hidden="true" />任务流程</h3>
        <div className="mvp-head-actions">
          {goal ? <span title={goal.requiredTasks?.length ? "所需任务 " + goal.requiredTasks.length + " 项" : undefined}>{goalLabel(goal)}</span> : null}
          <button type="button" className="btn btn-ghost btn-sm" disabled={refreshing} aria-label="刷新任务流程与执行记录"
            title={lastUpdated ? "刷新 · 上次更新 " + timeLabel(new Date(lastUpdated).toISOString()) : "刷新任务流程与执行记录"}
            onClick={async () => {
              setRefreshing(true)
              try { await Promise.all([refresh(), onRefreshFeed()]) } finally { setRefreshing(false) }
            }}><RefreshCw size={13} aria-hidden="true" /></button>
        </div>
      </header>
      {(error || feedError || actionError) && <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>{actionError || error || feedError}</span></div>}
      {!loading && !waiting && hasActivity ? (
        <div className="mvp-subagent-tabs" role="group" aria-label="按平台筛选任务流程与执行记录">
          {["all", ...platformOptions].map(id => (
            <button key={id} type="button" aria-pressed={platformFilter === id} className={"mvp-tab " + (platformFilter === id ? "is-active" : "")} onClick={() => selectPlatform(id)}>
              {id === "all" ? "全部" : resolvePlatform(id).label}
            </button>
          ))}
        </div>
      ) : null}
      <div className="mvp-worker-scroll" ref={scrollRef} role="region" aria-label="任务流程与执行记录" tabIndex={0}>
        {loading || waiting ? (
          <div className="mvp-list-empty" role="status">正在读取任务流程与线程…</div>
        ) : !hasActivity ? (
          <div className="mvp-worker-embed-empty"><ListChecks size={18} aria-hidden="true" />此对话尚无任务流程或子 Agent 记录。</div>
        ) : (
          <>
            {flowPlan ? <MvpGoalPlan plan={flowPlan} platforms={platforms} renderTodoRecords={renderTodoRecords} /> : null}
            {visibleOrphans.length ? (
              flowPlan ? (
                <>
                  <button type="button" className={"mvp-history-toggle" + (showHistory ? " is-open" : "")} aria-expanded={showHistory} onClick={() => setShowHistory(previous => !previous)}>
                    <ChevronRight size={14} aria-hidden="true" />其他执行记录<span>{visibleOrphans.length}</span>
                  </button>
                  {showHistory ? <div className="mvp-other-records">{visibleOrphans.map(group => <HistoryGroup key={group.key} group={group} icon={iconFor(group.platformId)} onOpenDocument={openDocument} onCancel={cancelWorker} cancellingId={cancellingId} />)}</div> : null}
                </>
              ) : (
                <div className="mvp-history-block">
                  <div className="mvp-history-title">执行记录</div>
                  {visibleOrphans.map(group => <HistoryGroup key={group.key} group={group} icon={iconFor(group.platformId)} onOpenDocument={openDocument} onCancel={cancelWorker} cancellingId={cancellingId} />)}
                </div>
              )
            ) : null}
            {!flowPlan && !visibleOrphans.length ? <div className="mvp-worker-embed-empty"><ListChecks size={18} aria-hidden="true" />{plan ? (filterLabel ? filterLabel + " 当前没有节点待办或执行记录。" : "当前筛选下没有节点待办或执行记录。") : "此对话尚无任务流程或子 Agent 记录。"}</div> : null}
          </>
        )}
      </div>
      {documentView ? (
        <MvpDialog title={"交接包 · " + documentView.title} workspace onClose={() => setDocumentView(null)}>
          <div className="mvp-handoff-doc">
            {documentView.loading ? <div className="mvp-model-loading" role="status"><Loader2 size={16} className="mvp-spin" aria-hidden="true" />正在读取文件…</div> : null}
            {documentView.error ? <div className="mvp-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{documentView.error}</span></div> : null}
            {!documentView.loading && !documentView.error ? (
              <>
                <div className="mvp-handoff-doc-meta"><span>只读 · 宿主生成</span><code title={documentView.path}>{documentView.path}</code></div>
                <pre>{documentView.text}</pre>
              </>
            ) : null}
          </div>
        </MvpDialog>
      ) : null}
    </div>
  )
}
