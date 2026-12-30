import { useId } from 'react'
import { ChevronDown, Menu, RefreshCw } from 'lucide-react'
import type { PlatformInfo, ProjectInfo } from '../../../shared/types'
import { formatClock } from '../utils/format'
import { projectStatusTone } from '../utils/platform'
import { LeadSelector } from './LeadSelector'
import { StatusPill } from './StatusPill'
import { Spinner } from './ui'

interface TopBarProps {
  projects: ProjectInfo[] | null
  projectsError: string | null
  project: ProjectInfo | null
  projectError: string | null
  projectLoading: boolean
  platforms: PlatformInfo[] | null
  activeSlug: string | null
  navOpen: boolean
  onOpenNav: () => void
  onSelectProject: (slug: string) => void
  onLeadSave: (lead: string | null) => Promise<void>
  onRefresh: () => void | Promise<void>
  refreshing: boolean
  lastUpdated: Date | null
  syncIssue: string | null
}

export function TopBar({
  projects,
  projectsError,
  project,
  projectError,
  projectLoading,
  platforms,
  activeSlug,
  navOpen,
  onOpenNav,
  onSelectProject,
  onLeadSave,
  onRefresh,
  refreshing,
  lastUpdated,
  syncIssue,
}: TopBarProps) {
  const projectSelectId = useId()

  const projectPlaceholder =
    projects === null
      ? projectsError
        ? '项目列表不可用'
        : '读取项目列表…'
      : projects.length === 0
        ? '暂无项目'
        : '选择项目…'

  const refreshTitle = refreshing
    ? '正在刷新…'
    : syncIssue
      ? '同步异常'
      : lastUpdated
        ? `已更新 ${formatClock(lastUpdated)}`
        : '正在连接…'
  const refreshSubtitle = syncIssue ?? (refreshing ? '正在拉取最新数据…' : '每 20 秒自动刷新')
  const refreshDotClass = refreshing
    ? 'is-busy'
    : syncIssue
      ? 'is-warn'
      : lastUpdated
        ? 'is-ok'
        : 'is-idle'
  const leadHint = project
    ? undefined
    : projectError
      ? '项目详情不可用，请重试或重新选择项目'
      : projectLoading
        ? '正在读取项目…'
        : '选择项目后可设置发起人'

  return (
    <header className="topbar" aria-label="工作区控制栏">
      <div className="topbar-inner">
        <div className="topbar-project-group">
          <button
            type="button"
            className="icon-btn topbar-menu"
            aria-label="打开导航菜单"
            aria-controls="app-sidebar"
            aria-expanded={navOpen}
            onClick={onOpenNav}
          >
            <Menu size={18} aria-hidden="true" />
          </button>

          <div className="topbar-control topbar-project">
            <label className="field-label" htmlFor={projectSelectId}>
              项目
            </label>
            <div className="topbar-control-row">
              <div className="select-shell select-shell--project">
                <select
                  id={projectSelectId}
                  className="select"
                  value={activeSlug ?? ''}
                  onChange={(event) => onSelectProject(event.target.value)}
                  disabled={projects === null || projects.length === 0}
                  aria-busy={projects === null && !projectsError ? true : undefined}
                >
                  <option value="" disabled>
                    {projectPlaceholder}
                  </option>
                  {projects?.map((item) => (
                    <option key={item.slug} value={item.slug}>
                      {item.title || item.slug}
                    </option>
                  ))}
                </select>
                <span className="select-shell__icon" aria-hidden="true">
                  <ChevronDown size={15} />
                </span>
              </div>
              {project ? (
                <StatusPill tone={projectStatusTone(project.status)} dot>
                  {project.status || '未设置状态'}
                </StatusPill>
              ) : projectLoading ? (
                <span className="topbar-loading">
                  <Spinner size={12} />
                  读取中
                </span>
              ) : null}
            </div>
          </div>
        </div>

        <div className="topbar-lead">
          <LeadSelector
            platforms={platforms}
            lead={project?.lead ?? null}
            onSave={onLeadSave}
            disabled={!project}
            label="发起人"
            hint={leadHint}
          />
        </div>

        <div className="topbar-refresh">
          <div className="refresh-status" title={syncIssue ?? undefined}>
            <span className={`refresh-dot ${refreshDotClass}`} aria-hidden="true" />
            <span className="refresh-text">
              <span className="refresh-title">{refreshTitle}</span>
              <span className="refresh-sub">{refreshSubtitle}</span>
            </span>
          </div>
          <button
            type="button"
            className="btn btn--secondary topbar-refresh-btn"
            onClick={() => void onRefresh()}
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            aria-label="刷新全部数据"
          >
            {refreshing ? <Spinner size={15} /> : <RefreshCw size={15} aria-hidden="true" />}
            Refresh
          </button>
        </div>
      </div>
    </header>
  )
}
