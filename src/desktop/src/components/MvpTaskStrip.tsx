import { ChartNoAxesCombined, ChevronRight, RefreshCw } from "lucide-react"
import type { DesktopProjectTask } from "../../../shared/desktop"
import { estimateTaskProgress, TASK_LABELS } from "../mvp-helpers"

interface Props {
  tasks: DesktopProjectTask[]
  loading: boolean
  error: string | null
  onOpen: () => void
  onRefresh?: () => void
  refreshing?: boolean
  embedded?: boolean
}

export function MvpTaskStrip({ tasks, loading, error, onOpen, onRefresh, refreshing = false, embedded = false }: Props) {
  const { progress, counts } = estimateTaskProgress(tasks)
  return (
    <section className={"mvp-task-strip" + (embedded ? " mvp-task-strip--embedded" : " mvp-card")} aria-label="任务进展" aria-busy={loading}>
      <div className="mvp-task-strip-main">
        <h3><ChartNoAxesCombined size={18} aria-hidden="true" />任务进展</h3>
        {tasks.length ? <>
          <strong>{progress}%</strong>
          <div className="mvp-progress-bar" role="progressbar" aria-label="项目任务进展" aria-valuenow={progress} title="按任务卡状态加权估算：已完成/已替代 100%，待验收 80%，进行中 50%，阻塞/暂停 25%">
            <span style={{ width: progress + "%" }} />
          </div>
          <div className="mvp-task-strip-counts">
            {[...counts].map(([status, count]) => <span key={status}>{TASK_LABELS[status] || status} <b>{count}</b></span>)}
            <span className="mvp-task-strip-note" title="按任务卡状态加权平均：已完成/已替代 100%，待验收 80%，进行中 50%，阻塞/暂停 25%">按状态加权估算</span>
          </div>
        </> : !error && <span className="mvp-muted">{loading ? "正在读取任务…" : "暂无任务"}</span>}
        {error && <span className="mvp-task-strip-error" role="alert">{error}</span>}
      </div>
      <div className="mvp-task-strip-actions">
        {onRefresh ? <button type="button" className="btn btn-ghost btn-sm mvp-task-refresh" onClick={onRefresh} disabled={refreshing} title="刷新任务进展与子 Agent 对话" aria-label="刷新任务进展与子 Agent 对话"><RefreshCw size={14} className={refreshing ? "mvp-spin" : undefined} aria-hidden="true" /></button> : null}
        <button type="button" className="btn btn-ghost btn-sm" onClick={onOpen}>任务详情<ChevronRight size={14} aria-hidden="true" /></button>
      </div>
    </section>
  )
}
