import { RefreshCw, Settings } from 'lucide-react'
import './project-gate.css'

interface ProjectSetupGateProps {
  projectTitle: string
  projectId: string
  projectRoot?: string
  loading: boolean
  error: string | null
  platformConnectionCount: number
  groupCount: number
  onOpenSettings: () => void
  onRetry: () => void
}

export function ProjectSetupGate({
  projectTitle, projectId, projectRoot, loading, error, platformConnectionCount, groupCount, onOpenSettings, onRetry,
}: ProjectSetupGateProps) {
  return (
    <div className="project-gate" role="main">
      <div className="project-gate-card">
        <span className="eyebrow">先配置项目与平台编组</span>
        <h1>{projectTitle || projectId || '未选择项目'}</h1>
        {loading ? (
          <p className="project-gate-copy"><RefreshCw size={16} className="spin" aria-hidden="true" />正在读取项目配置…</p>
        ) : error ? (
          <>
            <p className="project-gate-copy project-gate-error" role="alert">{error}</p>
            <div className="project-gate-actions">
              <button type="button" className="btn btn-ghost" onClick={onRetry}><RefreshCw size={15} aria-hidden="true" />重试</button>
            </div>
          </>
        ) : (
          <>
            <p className="project-gate-copy">先配置平台连接，并保存一套包含主 Agent 和执行者的平台编组，再将其设为当前。配置完成后才能进入项目工作台，由主 Agent 发起任务并形成记录。</p>
            <dl className="project-gate-stats">
              <div><dt>当前项目</dt><dd>{projectId || '未识别'}</dd></div>
              <div><dt>平台连接</dt><dd>{platformConnectionCount}</dd></div>
              <div><dt>平台编组</dt><dd>{groupCount}</dd></div>
            </dl>
            {projectRoot ? (
              <p className="project-gate-location">平台配置和项目工作区保存在 AgentHub 项目库：<code>{projectRoot}</code></p>
            ) : null}
            <div className="project-gate-actions">
              <button type="button" className="btn btn-primary" onClick={onOpenSettings}>
                <Settings size={15} aria-hidden="true" />
                打开项目设置
              </button>
              <button type="button" className="btn btn-ghost" onClick={onRetry}>
                <RefreshCw size={15} aria-hidden="true" />
                刷新
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
