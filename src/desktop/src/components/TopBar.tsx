import type { DesktopProjectInfo, DesktopTask } from '../../../shared/desktop'
import { BrandMark } from './Brand'
import { FilePlus, LayoutGrid, Plus, Settings } from 'lucide-react'

interface TopBarProps {
  activeTask: DesktopTask | null
  platformTabOpen: boolean
  projectTitle?: string
  projects?: DesktopProjectInfo[]
  currentProjectId?: string | null
  projectSwitcherBusy?: boolean
  onSwitchProject?: (projectId: string) => void
  onCreateProject?: () => void
  onRecordTask?: () => void
  onShowPlatforms: () => void
  onOpenProjectSettings?: () => void
}

export function TopBar({ activeTask, platformTabOpen, projectTitle, projects, currentProjectId, projectSwitcherBusy, onSwitchProject, onCreateProject, onRecordTask, onShowPlatforms, onOpenProjectSettings }: TopBarProps) {
  return (
    <header className="topbar">
      <div className="topbar-brand">
        <BrandMark size={25} />
        <div className="topbar-brand-copy">
          <span className="topbar-brand-name">AgentHub</span>
          <span className="topbar-brand-sub">多平台工作台</span>
        </div>
      </div>

      {projects && projects.length > 0 && onSwitchProject ? (
        <label className="topbar-project" title="切换 AgentHub 项目">
          <span>项目</span>
          <select
            value={currentProjectId || ''}
            onChange={(event) => onSwitchProject(event.target.value)}
            disabled={projectSwitcherBusy}
            aria-label="切换项目"
          >
            {currentProjectId ? null : <option value="">选择项目</option>}
            {projects.map(project => <option key={project.id} value={project.id}>{project.title}</option>)}
          </select>
        </label>
      ) : projectTitle ? (
        <div className="topbar-project" title={projectTitle}>
          <span>项目</span>
          <strong>{projectTitle}</strong>
        </div>
      ) : null}
      {onCreateProject ? (
        <button
          type="button"
          className="icon-btn topbar-project-new"
          onClick={onCreateProject}
          aria-label="新建项目"
          title="新建 AgentHub 项目"
        >
          <Plus size={16} aria-hidden="true" />
        </button>
      ) : null}

      <div className="topbar-actions">
        {activeTask && onRecordTask ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onRecordTask}>
            <FilePlus size={15} aria-hidden="true" />
            记录为任务
          </button>
        ) : null}
        {activeTask ? (
          <>
            <button
              type="button"
              className={'btn btn-ghost btn-sm' + (platformTabOpen ? ' is-active' : '')}
              onClick={onShowPlatforms}
            >
              <LayoutGrid size={15} aria-hidden="true" />
              平台窗口
            </button>
          </>
        ) : null}
        {onOpenProjectSettings ? (
          <button type="button" className="btn btn-primary btn-sm" onClick={onOpenProjectSettings}>
            <Settings size={15} aria-hidden="true" />
            项目设置
          </button>
        ) : null}
      </div>
    </header>
  )
}
