import { useEffect } from 'react'
import {
  AlertTriangle,
  Clock,
  Command,
  Folder,
  FolderKanban,
  ListChecks,
  UserRound,
  Users,
} from 'lucide-react'
import type { PlatformInfo, ProjectInfo } from '../../../shared/types'
import {
  formatDateTime,
  formatRelativeTime,
} from '../utils/format'
import {
  adapterLabel,
  findPlatform,
  isLeadEligible,
  platformStatusLabel,
  projectStatusTone,
  sourceLabel,
  taskStatusTone,
} from '../utils/platform'
import { meaningfulParticipants, participantDisplayName } from '../utils/project'
import { LeadSelector } from './LeadSelector'
import { PlatformBadge } from './PlatformBadge'
import { StatusPill } from './StatusPill'
import {
  EmptyState,
  ErrorPanel,
  InlineWarning,
  PageHeader,
  SectionHeader,
  Skeleton,
} from './ui'

interface ProjectsPageProps {
  projects: ProjectInfo[] | null
  projectsError: string | null
  activeSlug: string | null
  project: ProjectInfo | null
  projectLoading: boolean
  projectError: string | null
  platforms: PlatformInfo[] | null
  onSelectProject: (slug: string) => void
  onLeadSave: (lead: string | null) => Promise<void>
  onRetry: () => void | Promise<void>
}

function ProjectListSkeleton() {
  return (
    <div className="projects-layout" role="status" aria-label="正在读取项目">
      <aside className="panel project-list-pane">
        <div className="project-list-skeleton">
          {[0, 1, 2, 3].map((item) => (
            <div className="project-list-skeleton__item" key={item}>
              <Skeleton width="66%" height={13} />
              <Skeleton width="44%" height={10} />
            </div>
          ))}
        </div>
      </aside>
      <div className="project-detail">
        <div className="panel project-hero">
          <Skeleton width="32%" height={22} />
          <Skeleton width="74%" height={12} />
          <Skeleton width="50%" height={12} />
        </div>
        <div className="project-detail-grid">
          <div className="panel detail-card">
            <Skeleton width="34%" height={14} />
            <Skeleton height={40} />
            <Skeleton width="68%" height={10} />
          </div>
          <div className="panel detail-card">
            <Skeleton width="34%" height={14} />
            <Skeleton height={42} />
            <Skeleton height={42} />
          </div>
        </div>
        <div className="panel detail-card">
          <Skeleton width="24%" height={14} />
          <Skeleton height={82} />
        </div>
      </div>
    </div>
  )
}

function ProjectDetailSkeleton() {
  return (
    <div className="project-detail" role="status" aria-label="正在读取项目详情">
      <div className="panel project-hero">
        <Skeleton width="32%" height={22} />
        <Skeleton width="74%" height={12} />
        <Skeleton width="50%" height={12} />
      </div>
      <div className="project-detail-grid">
        <div className="panel detail-card">
          <Skeleton width="34%" height={14} />
          <Skeleton height={40} />
          <Skeleton width="68%" height={10} />
        </div>
        <div className="panel detail-card">
          <Skeleton width="34%" height={14} />
          <Skeleton height={42} />
          <Skeleton height={42} />
        </div>
      </div>
      <div className="panel detail-card">
        <Skeleton width="24%" height={14} />
        <Skeleton height={82} />
      </div>
    </div>
  )
}

export function ProjectsPage({
  projects,
  projectsError,
  activeSlug,
  project,
  projectLoading,
  projectError,
  platforms,
  onSelectProject,
  onLeadSave,
  onRetry,
}: ProjectsPageProps) {
  const leadPlatform = project?.lead
    ? platforms?.find((platform) => platform.id === project.lead)
    : undefined
  const participants = project ? meaningfulParticipants(project.participants) : []

  // On desktop, bring the fresh detail into view when the project changes.
  useEffect(() => {
    if (!activeSlug || typeof window === 'undefined') return
    if (!window.matchMedia('(min-width: 901px)').matches) return
    const main = document.getElementById('main-content')
    if (main && main.scrollTop > 0) main.scrollTo({ top: 0 })
  }, [activeSlug])

  return (
    <div className="page">
      <PageHeader
        eyebrow="Projects"
        title="Projects"
        description="查看项目目标、任务卡与参与方，并为当前项目选择发起人（主 Agent 平台）。"
      />

      {projects === null && !projectsError && <ProjectListSkeleton />}

      {projects === null && projectsError && (
        <ErrorPanel
          title="项目列表加载失败"
          message={projectsError}
          onRetry={onRetry}
        />
      )}

      {projects !== null && projects.length === 0 && (
        <div className="panel">
          <EmptyState
            icon={<FolderKanban size={22} />}
            title="尚未发现项目"
            description="当前工作区中没有可展示的项目。项目配置出现后，这里会自动列出。"
            action={
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => void onRetry()}
              >
                重新扫描
              </button>
            }
          />
        </div>
      )}

      {projects !== null && projects.length > 0 && (
        <div className="projects-layout">
          <aside className="panel project-list-pane" aria-label="项目列表">
            <SectionHeader title="项目" subtitle={`${projects.length} 个项目`} />
            {projectsError && (
              <InlineWarning onRetry={onRetry}>
                项目列表刷新失败，当前显示上一次的结果。
              </InlineWarning>
            )}
            <div className="project-list-scroll">
              {projects.map((item) => {
                const selected = item.slug === activeSlug
                const itemLead = findPlatform(platforms, item.lead)
                return (
                  <button
                    key={item.slug}
                    type="button"
                    className={`project-list-item${selected ? ' is-active' : ''}`}
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => onSelectProject(item.slug)}
                  >
                    <span className="project-list-item__top">
                      <span className="project-list-item__title">
                        {item.title || item.slug}
                      </span>
                      <StatusPill
                        tone={projectStatusTone(item.status)}
                        size="sm"
                        title={item.status}
                      >
                        {item.status || '—'}
                      </StatusPill>
                    </span>
                    <span className="project-list-item__meta">
                      <span>
                        <ListChecks size={11} aria-hidden="true" />
                        {item.tasks.length} 任务
                      </span>
                      <span>
                        <Users size={11} aria-hidden="true" />
                        {meaningfulParticipants(item.participants).length} 参与方
                      </span>
                    </span>
                    <span className="project-list-item__lead">
                      {item.lead ? (
                        <>
                          <PlatformBadge
                            adapter={itemLead?.adapter ?? item.lead}
                            name={itemLead?.name ?? item.lead}
                            size="sm"
                          />
                          <span>{itemLead?.name ?? item.lead}</span>
                        </>
                      ) : (
                        <>
                          <Command size={11} aria-hidden="true" />
                          <span>未指定发起人</span>
                        </>
                      )}
                    </span>
                  </button>
                )
              })}
            </div>
          </aside>

          <div className="project-detail">
            {projectLoading && <ProjectDetailSkeleton />}

            {!projectLoading && projectError && !project && (
              <ErrorPanel
                title="项目详情加载失败"
                message={projectError}
                onRetry={onRetry}
              />
            )}

            {!projectLoading && !projectError && !project && (
              <div className="panel">
                <EmptyState
                  icon={<FolderKanban size={22} />}
                  title="选择一个项目"
                  description="在项目列表中或顶部项目切换器中选择项目，查看它的目标、任务与参与方。"
                />
              </div>
            )}

            {!projectLoading && project && (
              <>
                {projectError && (
                  <InlineWarning onRetry={onRetry}>
                    项目详情刷新失败，当前显示上一次的结果。
                  </InlineWarning>
                )}

                <section className="panel project-hero">
                  <p className="eyebrow">Project</p>
                  <div className="project-hero__title-row">
                    <h2 className="project-title">{project.title || project.slug}</h2>
                    <span className="chip chip--mono">{project.slug}</span>
                    <StatusPill tone={projectStatusTone(project.status)} dot>
                      {project.status || '未设置状态'}
                    </StatusPill>
                  </div>
                  <p className={`project-goal${project.goal ? '' : ' is-empty'}`}>
                    {project.goal || '尚未填写项目目标。'}
                  </p>
                  <div className="project-meta">
                    {project.path && (
                      <span className="project-meta__item" title={project.path}>
                        <Folder size={13} aria-hidden="true" />
                        <code>{project.path}</code>
                      </span>
                    )}
                    <span className="project-meta__item">
                      <Clock size={13} aria-hidden="true" />
                      更新于 {formatDateTime(project.updatedAt)}
                      {project.updatedAt ? ` · ${formatRelativeTime(project.updatedAt)}` : ''}
                    </span>
                  </div>
                </section>

                <div className="project-detail-grid">
                  <section className="panel detail-card">
                    <SectionHeader title="发起人" subtitle="当前项目的主 Agent 平台" />

                    {leadPlatform ? (
                      <div className="lead-current">
                        <PlatformBadge
                          adapter={leadPlatform.adapter}
                          name={leadPlatform.name}
                          size="md"
                        />
                        <div className="lead-current__text">
                          <span className="lead-current__name">{leadPlatform.name}</span>
                          <span className="lead-current__meta">
                            {adapterLabel(leadPlatform.adapter)} ·{' '}
                            {platformStatusLabel(leadPlatform.status)} ·{' '}
                            {sourceLabel(leadPlatform.source)}
                          </span>
                        </div>
                        <StatusPill
                          tone={isLeadEligible(leadPlatform) ? 'teal' : 'amber'}
                          size="sm"
                        >
                          {isLeadEligible(leadPlatform) ? '可发起' : '不可用'}
                        </StatusPill>
                      </div>
                    ) : project.lead ? (
                      <div className="lead-current lead-current--warn">
                        <AlertTriangle size={14} aria-hidden="true" />
                        <span>当前发起人引用的平台不可用：{project.lead}</span>
                      </div>
                    ) : (
                      <p className="lead-empty">
                        尚未选择发起人。发起人只作为当前项目的协调者标识，不会自动启动任何 Agent。
                      </p>
                    )}

                    <LeadSelector
                      platforms={platforms}
                      lead={project.lead}
                      onSave={onLeadSave}
                      label="设置发起人"
                    />
                  </section>

                  <section className="panel detail-card">
                    <SectionHeader
                      title="参与方"
                      subtitle={
                        participants.length > 0
                          ? `${participants.length} 个参与方`
                          : '协作角色与范围'
                      }
                    />
                    {participants.length === 0 ? (
                      <EmptyState
                        compact
                        icon={<Users size={19} />}
                        title="暂无参与方"
                        description="该项目尚未登记参与平台。"
                      />
                    ) : (
                      <ul className="participant-list">
                        {participants.map((participant, index) => {
                          const known = findPlatform(platforms, participant.platform)
                          const displayName = participantDisplayName(participant, platforms)
                          return (
                            <li
                              className="participant-row"
                              key={`${participant.platform}-${participant.role}-${index}`}
                            >
                              <PlatformBadge
                                adapter={known?.adapter ?? participant.platform}
                                name={known?.name ?? participant.platform}
                                size="sm"
                              />
                              <div className="participant-info">
                                <div className="participant-line">
                                  <span className="participant-name">{displayName}</span>
                                  {participant.role && (
                                    <span className="chip">{participant.role}</span>
                                  )}
                                </div>
                                {participant.scope && (
                                  <p className="participant-scope">{participant.scope}</p>
                                )}
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </section>
                </div>

                <section className="panel detail-card">
                  <SectionHeader
                    title="任务"
                    subtitle={
                      project.tasks.length > 0
                        ? `${project.tasks.length} 项任务`
                        : '任务卡列表'
                    }
                  />
                  {project.tasks.length === 0 ? (
                    <EmptyState
                      compact
                      icon={<ListChecks size={19} />}
                      title="暂无任务"
                      description="该项目还没有任务卡。"
                    />
                  ) : (
                    <div className="task-grid">
                      {project.tasks.map((task, index) => {
                        const assigneePlatform = findPlatform(platforms, task.assignee)
                        return (
                          <article className="task-card" key={`${task.id}-${index}`}>
                            <div className="task-card__head">
                              <span className="task-id" title={task.id}>
                                #{task.id}
                              </span>
                              <StatusPill tone={taskStatusTone(task.status)} size="sm" dot>
                                {task.status || '未设置状态'}
                              </StatusPill>
                            </div>
                            <h3 className="task-title">{task.title || task.id}</h3>
                            {task.description && (
                              <p className="task-desc">{task.description}</p>
                            )}
                            <div className="task-footer">
                              <span className="task-assignee">
                                {assigneePlatform ? (
                                  <PlatformBadge
                                    adapter={assigneePlatform.adapter}
                                    name={assigneePlatform.name}
                                    size="sm"
                                  />
                                ) : (
                                  <UserRound size={13} aria-hidden="true" />
                                )}
                                <span>{task.assignee || '未分配'}</span>
                              </span>
                            </div>
                            {task.path && (
                              <p className="task-path" title={task.path}>
                                <Folder size={11} aria-hidden="true" />
                                <span>{task.path}</span>
                              </p>
                            )}
                          </article>
                        )
                      })}
                    </div>
                  )}
                </section>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
