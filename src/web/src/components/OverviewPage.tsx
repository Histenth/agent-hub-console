import { useMemo, type CSSProperties } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  Command,
  Flag,
  FolderKanban,
  Layers,
  ListChecks,
  MessagesSquare,
  UserRound,
  Users,
} from 'lucide-react'
import type {
  PlatformInfo,
  ProjectInfo,
  SessionSummary,
} from '../../../shared/types'
import type { Route } from '../hooks/useHashRoute'
import { formatDateTime, formatRelativeTime } from '../utils/format'
import {
  adapterLabel,
  findPlatform,
  isLeadEligible,
  leadCandidates,
  platformAccent,
  platformStatusLabel,
  platformStatusTone,
  sourceLabel,
  taskStatusTone,
} from '../utils/platform'
import { meaningfulParticipants, participantDisplayName } from '../utils/project'
import type { SessionSelection } from '../utils/session'
import { sessionActivityTime } from '../utils/session'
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

interface OverviewPageProps {
  platforms: PlatformInfo[] | null
  platformsError: string | null
  projects: ProjectInfo[] | null
  projectsError: string | null
  project: ProjectInfo | null
  projectLoading: boolean
  projectError: string | null
  sessions: SessionSummary[] | null
  sessionsError: string | null
  onNavigate: (route: Route) => void
  onOpenSession: (selection: SessionSelection) => void
  onLeadSave: (lead: string | null) => Promise<void>
  onRetry: () => void | Promise<void>
}

interface ExecutorView {
  key: string
  name: string
  adapter: string
  role: string
  scope?: string
  taskCount: number
}

function OverviewPlatformCard({ platform }: { platform: PlatformInfo }) {
  const accent = platformAccent(platform.adapter, platform.name)
  const eligible = isLeadEligible(platform)
  return (
    <article className="platform-card" style={{ '--accent': accent } as CSSProperties}>
      <div className="platform-card__top">
        <div className="platform-card__identity">
          <PlatformBadge adapter={platform.adapter} name={platform.name} size="md" />
          <div className="platform-card__name-wrap">
            <h3 className="platform-card__name">{platform.name}</h3>
            <p className="platform-card__meta">
              {adapterLabel(platform.adapter)} · {sourceLabel(platform.source)}
            </p>
          </div>
        </div>
        <StatusPill tone={platformStatusTone(platform.status)} dot>
          {platformStatusLabel(platform.status)}
        </StatusPill>
      </div>

      <p className="platform-card__desc">{platform.description || '暂无描述。'}</p>

      <dl className="platform-facts">
        <div>
          <dt>会话数</dt>
          <dd>{platform.sessionCount}</dd>
        </div>
        <div>
          <dt>最近会话</dt>
          <dd title={formatDateTime(platform.lastSessionAt)}>
            {formatRelativeTime(platform.lastSessionAt)}
          </dd>
        </div>
      </dl>

      <div className="platform-flags">
        {eligible && (
          <span className="flag flag--teal">
            <Flag size={11} aria-hidden="true" />
            可发起
          </span>
        )}
        {!platform.enabled && (
          <span className="flag">
            {platformStatusLabel('disabled')}
          </span>
        )}
      </div>

      <div className="cap-block">
        <span className="cap-block__label">Capabilities</span>
        {platform.capabilities.length > 0 ? (
          <div className="cap-list">
            {platform.capabilities.map((capability, index) => (
              <span className="cap-chip" key={`${capability}-${index}`} title={capability}>
                {capability}
              </span>
            ))}
          </div>
        ) : (
          <span className="muted">暂无能力标签</span>
        )}
      </div>
    </article>
  )
}

export function OverviewPage({
  platforms,
  platformsError,
  projects,
  projectsError,
  project,
  projectLoading,
  projectError,
  sessions,
  sessionsError,
  onNavigate,
  onOpenSession,
  onLeadSave,
  onRetry,
}: OverviewPageProps) {
  const leadPlatform = project?.lead
    ? platforms?.find((platform) => platform.id === project.lead)
    : undefined
  const leadEligible = leadPlatform ? isLeadEligible(leadPlatform) : false
  const tasks = project?.tasks ?? []
  const participants = project ? meaningfulParticipants(project.participants) : []

  const executors = useMemo<ExecutorView[]>(() => {
    if (!project) return []
    const views: ExecutorView[] = []
    const coveredRefs = new Set<string>()

    participants.forEach((participant, index) => {
      const known = findPlatform(platforms, participant.platform)
      const references = [participant.platform, known?.id, known?.name, known?.adapter].filter(
        (value): value is string => Boolean(value),
      )
      references.forEach((reference) => coveredRefs.add(reference.toLowerCase()))
      const taskCount = project.tasks.filter(
        (task) =>
          task.assignee &&
          references.some(
            (reference) => reference.toLowerCase() === task.assignee.trim().toLowerCase(),
          ),
      ).length
      views.push({
        key: `participant-${participant.platform}-${participant.role}-${index}`,
        name: participantDisplayName(participant, platforms),
        adapter: known?.adapter ?? participant.platform,
        role: participant.role || '参与方',
        scope: participant.scope || undefined,
        taskCount,
      })
    })

    const uncoveredAssignees = new Map<string, number>()
    project.tasks.forEach((task) => {
      const assignee = task.assignee?.trim()
      if (!assignee || coveredRefs.has(assignee.toLowerCase())) return
      uncoveredAssignees.set(assignee, (uncoveredAssignees.get(assignee) ?? 0) + 1)
    })
    uncoveredAssignees.forEach((taskCount, assignee) => {
      const known = findPlatform(platforms, assignee)
      views.push({
        key: `assignee-${assignee}`,
        name: known?.name ?? assignee,
        adapter: known?.adapter ?? assignee,
        role: '任务执行',
        taskCount,
      })
    })
    return views
  }, [project, platforms, participants])

  const taskStatusGroups = useMemo(() => {
    if (!project) return []
    const counts = new Map<string, number>()
    project.tasks.forEach((task) => {
      const status = task.status?.trim() || '未设置状态'
      counts.set(status, (counts.get(status) ?? 0) + 1)
    })
    return Array.from(counts.entries()).map(([status, count]) => ({ status, count }))
  }, [project])

  const recentSessions = useMemo(() => {
    if (!sessions) return []
    return [...sessions]
      .sort((left, right) => sessionActivityTime(right) - sessionActivityTime(left))
      .slice(0, 5)
  }, [sessions])

  const connectedCount = platforms?.filter((platform) => platform.status === 'connected').length ?? 0
  const leadCandidateCount = leadCandidates(platforms).length

  const projectRequestsInFlight =
    projectLoading || (projects === null && !projectError && !projectsError)
  const projectFailure = projectError ?? (projects === null ? projectsError : null)

  return (
    <div className="page">
      <PageHeader
        eyebrow="Overview"
        title="Overview"
        description="当前项目的指挥链、平台舰队、任务摘要与最近会话。谁在指挥、谁在执行，一眼看清。"
      />

      {project && projectError && (
        <InlineWarning onRetry={onRetry}>
          项目详情刷新失败，当前显示上一次的结果。
        </InlineWarning>
      )}

      {project ? (
        <>
          <div className="command-deck">
            <section
              className="command-card command-card--lead"
              aria-labelledby="overview-command-heading"
            >
              <div className="command-card__head">
                <div>
                  <p className="eyebrow">Command</p>
                  <h2 className="command-card__title" id="overview-command-heading">
                    谁在指挥
                  </h2>
                </div>
                <span className="command-card__index">01</span>
              </div>

              {leadPlatform ? (
                <div className="lead-hero">
                  <PlatformBadge
                    adapter={leadPlatform.adapter}
                    name={leadPlatform.name}
                    size="lg"
                  />
                  <div className="lead-hero__text">
                    <p className="lead-hero__label">当前发起人</p>
                    <p className="lead-hero__name">{leadPlatform.name}</p>
                    <p className="lead-hero__meta">
                      {adapterLabel(leadPlatform.adapter)} ·{' '}
                      {platformStatusLabel(leadPlatform.status)} ·{' '}
                      {sourceLabel(leadPlatform.source)}
                    </p>
                  </div>
                  <StatusPill tone={leadEligible ? 'teal' : 'amber'} size="sm" dot>
                    {leadEligible ? '可发起' : '不可用'}
                  </StatusPill>
                </div>
              ) : project.lead ? (
                <div className="lead-hero lead-hero--warn">
                  <AlertTriangle size={18} aria-hidden="true" />
                  <div className="lead-hero__text">
                    <p className="lead-hero__label">当前发起人不可用</p>
                    <p className="lead-hero__name">{project.lead}</p>
                  </div>
                  <StatusPill tone="amber" size="sm" dot>
                    不可用
                  </StatusPill>
                </div>
              ) : (
                <div className="empty-inline">
                  <Command size={16} aria-hidden="true" />
                  <span>尚未选择发起人。请在下方选择已安装、已启用且支持发起的平台。</span>
                </div>
              )}

              <div className="command-card__control">
                <LeadSelector
                  platforms={platforms}
                  lead={project.lead}
                  onSave={onLeadSave}
                  label="设置当前项目发起人"
                />
              </div>
              <p className="command-card__note">
                发起人只用于标识当前项目的主 Agent 平台，不会自动启动或切换任何 Agent。
              </p>
            </section>

            <section
              className="command-card command-card--execution"
              aria-labelledby="overview-execution-heading"
            >
              <div className="command-card__head">
                <div>
                  <p className="eyebrow eyebrow--amber">Execution</p>
                  <h2 className="command-card__title" id="overview-execution-heading">
                    谁在执行
                  </h2>
                </div>
                <span className="command-card__index">02</span>
              </div>

              {executors.length > 0 ? (
                <ul className="executor-list">
                  {executors.map((executor) => (
                    <li className="executor-row" key={executor.key}>
                      <span className="executor-main">
                        <PlatformBadge
                          adapter={executor.adapter}
                          name={executor.name}
                          size="sm"
                        />
                        <span className="executor-text">
                          <span className="executor-name">{executor.name}</span>
                          <span className="executor-role">
                            {executor.role}
                            {executor.scope ? ` · ${executor.scope}` : ''}
                          </span>
                        </span>
                      </span>
                      {executor.taskCount > 0 && (
                        <span className="executor-count">{executor.taskCount} 项任务</span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="empty-inline">
                  <Users size={16} aria-hidden="true" />
                  <span>当前项目还没有登记参与方或任务执行方。</span>
                </div>
              )}

              <div className="executor-foot">
                <span>{executors.length} 个执行方</span>
                <span>{tasks.length} 项任务</span>
              </div>
            </section>
          </div>

          <div className="stat-strip" role="group" aria-label="当前项目摘要">
            <div className="stat">
              <span className="stat-label">Platforms</span>
              <span className="stat-value">{platforms ? platforms.length : '—'}</span>
              <span className="stat-sub">
                {platforms
                  ? `${connectedCount} 已连接 · ${leadCandidateCount} 可发起`
                  : platformsError
                    ? '平台数据不可用'
                    : '读取中…'}
              </span>
            </div>
            <div className="stat">
              <span className="stat-label">Tasks</span>
              <span className="stat-value">{tasks.length}</span>
              <span className="stat-sub">
                {taskStatusGroups.length > 0
                  ? taskStatusGroups.map((group) => `${group.status} ${group.count}`).join(' · ')
                  : '尚无任务'}
              </span>
            </div>
            <div className="stat">
              <span className="stat-label">Participants</span>
              <span className="stat-value">{participants.length}</span>
              <span className="stat-sub">当前项目参与方</span>
            </div>
            <div className="stat">
              <span className="stat-label">Sessions</span>
              <span className="stat-value">{sessions ? sessions.length : '—'}</span>
              <span className="stat-sub">已载入的跨平台会话</span>
            </div>
          </div>
        </>
      ) : (
        <div className="panel overview-project-prompt">
          {projectRequestsInFlight ? (
            <div className="project-prompt-skeleton" role="status" aria-label="正在读取项目">
              <Skeleton width="30%" height={18} />
              <Skeleton width="62%" height={12} />
              <Skeleton width="44%" height={12} />
            </div>
          ) : projectFailure ? (
            <ErrorPanel
              title="项目数据加载失败"
              message={projectFailure}
              onRetry={onRetry}
            />
          ) : projects && projects.length === 0 ? (
            <EmptyState
              icon={<FolderKanban size={20} />}
              title="尚未发现项目"
              description="当前工作区中没有可展示的项目。你仍然可以查看平台舰队和最近会话。"
              action={
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => void onRetry()}
                >
                  重新扫描
                </button>
              }
            />
          ) : (
            <EmptyState
              icon={<FolderKanban size={20} />}
              title="选择一个项目"
              description="在顶部项目切换器中选择项目，查看它的任务摘要与发起人。"
            />
          )}
        </div>
      )}

      <section className="overview-section" aria-label="平台舰队">
        <SectionHeader
          title="平台舰队"
          subtitle="自动检测与手动接入的平台实例"
          action={
            <button
              type="button"
              className="link-btn"
              onClick={() => onNavigate('platforms')}
            >
              管理平台
              <ArrowUpRight size={13} aria-hidden="true" />
            </button>
          }
        />

        {platformsError && platforms !== null && (
          <InlineWarning onRetry={onRetry}>
            平台列表刷新失败，当前显示上一次的结果。
          </InlineWarning>
        )}

        {platforms === null && platformsError && (
          <ErrorPanel
            compact
            title="平台数据加载失败"
            message={platformsError}
            onRetry={onRetry}
          />
        )}

        {platforms === null && !platformsError && (
          <div className="platform-grid" role="status" aria-label="正在读取平台">
            {[0, 1, 2].map((item) => (
              <div className="platform-card platform-card--skeleton" key={item}>
                <div className="skeleton-row">
                  <Skeleton width={28} height={28} className="skeleton--round" />
                  <div className="skeleton-col">
                    <Skeleton width="54%" height={13} />
                    <Skeleton width="38%" height={10} />
                  </div>
                </div>
                <Skeleton width="88%" height={12} />
                <Skeleton width="64%" height={12} />
                <div className="skeleton-row">
                  <Skeleton width="30%" height={10} />
                  <Skeleton width="30%" height={10} />
                </div>
              </div>
            ))}
          </div>
        )}

        {platforms !== null && platforms.length === 0 && (
          <div className="panel">
            <EmptyState
              icon={<Layers size={22} />}
              title="尚未发现平台"
              description="Console 会自动检测本机平台，也可以在 Platforms 中手动接入一个实例。"
              action={
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => onNavigate('platforms')}
                >
                  管理平台
                </button>
              }
            />
          </div>
        )}

        {platforms !== null && platforms.length > 0 && (
          <div className="platform-grid">
            {platforms.map((platform) => (
              <OverviewPlatformCard key={platform.id} platform={platform} />
            ))}
          </div>
        )}
      </section>

      <div className={`overview-lower${project ? '' : ' overview-lower--single'}`}>
        {project && (
          <section className="panel overview-panel" aria-label="任务摘要">
            <SectionHeader
              title="任务摘要"
              subtitle={`当前项目 · ${project.title || project.slug}`}
              action={
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => onNavigate('projects')}
                >
                  查看全部
                  <ArrowUpRight size={13} aria-hidden="true" />
                </button>
              }
            />

            {project.tasks.length === 0 ? (
              <EmptyState
                compact
                icon={<ListChecks size={19} />}
                title="尚无任务"
                description="当前项目还没有任务卡。"
              />
            ) : (
              <div className="task-summary">
                <div className="task-status-summary">
                  {taskStatusGroups.map((group) => (
                    <StatusPill
                      key={group.status}
                      tone={taskStatusTone(group.status)}
                      size="sm"
                      dot
                    >
                      {group.status} · {group.count}
                    </StatusPill>
                  ))}
                </div>

                <ul className="task-mini-list">
                  {project.tasks.slice(0, 4).map((task, index) => (
                    <li key={`${task.id}-${index}`}>
                      <button
                        type="button"
                        className="task-mini"
                        onClick={() => onNavigate('projects')}
                      >
                        <StatusPill tone={taskStatusTone(task.status)} size="sm">
                          {task.status || '—'}
                        </StatusPill>
                        <span className="task-mini__title">{task.title || task.id}</span>
                        <span className="task-mini__assignee">
                          <UserRound size={11} aria-hidden="true" />
                          {task.assignee || '未分配'}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>

                {project.tasks.length > 4 && (
                  <p className="task-more">
                    还有 {project.tasks.length - 4} 项任务，可在 Projects 中查看全部。
                  </p>
                )}
              </div>
            )}
          </section>
        )}

        <section className="panel overview-panel" aria-label="最近会话">
          <SectionHeader
            title="最近会话"
            subtitle="跨平台 · 按最近更新时间"
            action={
              <button
                type="button"
                className="link-btn"
                onClick={() => onNavigate('sessions')}
              >
                打开 Sessions
                <ArrowUpRight size={13} aria-hidden="true" />
              </button>
            }
          />

          {sessionsError && sessions !== null && (
            <InlineWarning onRetry={onRetry}>
              会话列表刷新失败，当前显示上一次的结果。
            </InlineWarning>
          )}

          {sessions === null && sessionsError && (
            <ErrorPanel
              compact
              title="会话加载失败"
              message={sessionsError}
              onRetry={onRetry}
            />
          )}

          {sessions === null && !sessionsError && (
            <div className="session-mini-skeleton" role="status" aria-label="正在读取会话">
              {[0, 1, 2, 3].map((item) => (
                <div className="session-mini-skeleton__row" key={item}>
                  <Skeleton width={19} height={19} />
                  <div className="skeleton-col">
                    <Skeleton width="64%" height={12} />
                    <Skeleton width="42%" height={10} />
                  </div>
                </div>
              ))}
            </div>
          )}

          {sessions !== null && recentSessions.length === 0 && (
            <EmptyState
              compact
              icon={<MessagesSquare size={19} />}
              title="尚未发现会话"
              description="平台 home 路径下的会话会自动出现在这里。"
            />
          )}

          {sessions !== null && recentSessions.length > 0 && (
            <ul className="recent-session-list">
              {recentSessions.map((session) => {
                const known = findPlatform(platforms, session.platformId)
                const activity = session.updatedAt ?? session.createdAt
                return (
                  <li key={`${session.platformId}:${session.id}`}>
                    <button
                      type="button"
                      className="recent-session"
                      onClick={() =>
                        onOpenSession({
                          platformId: session.platformId,
                          sessionId: session.id,
                        })
                      }
                    >
                      <PlatformBadge
                        adapter={known?.adapter}
                        name={known?.name ?? session.platformId}
                        size="sm"
                      />
                      <span className="recent-session__text">
                        <span className="recent-session__title">
                          {session.title?.trim() || '未命名会话'}
                        </span>
                        <span className="recent-session__meta">
                          {known?.name ?? session.platformId} · {session.messageCount} 消息 ·{' '}
                          {session.toolCount} 工具
                        </span>
                      </span>
                      <span className="recent-session__time" title={formatDateTime(activity)}>
                        {formatRelativeTime(activity)}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  )
}
