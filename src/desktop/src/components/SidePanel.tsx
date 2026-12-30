import { useEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent } from 'react'
import type { DesktopPlatformInfo } from '../../../shared/platforms'
import type {
  DesktopTask,
  DesktopPlatformId,
  DesktopTaskPane,
  DesktopProjectTask,
  DesktopProjectTasksResult,
  DesktopTaskStatus,
  DesktopWorkOrderStatus,
  OpenWindowInfo,
} from '../../../shared/desktop'
import {
  ChevronDown,
  Clock,
  Copy,
  FileText,
  GripVertical,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { EVENT_KIND_LABELS, ROLE_SHORT_LABELS, TASK_STATUSES, WORK_ORDER_STATUSES, taskStatusLabel } from '../taskMeta'
import { eventActor, formatCost, formatTime, formatTokens, roleLabel } from '../display'
import { WINDOW_DRAG_MIME } from '../dnd'
import { PlatformBadge } from './PlatformBadge'
import { resolvePlatform } from '../platform'

export type SideTab = 'progress' | 'platforms' | 'projects'

export interface PendingTarget {
  paneId: string
  label: string
}

interface SidePanelProps {
  task: DesktopTask
  tasks: DesktopTask[]
  windows: OpenWindowInfo[]
  onlineWindowIds: Set<string>
  windowsLoading: boolean
  windowsError: string | null
  platforms: DesktopPlatformInfo[]
  platformsLoading: boolean
  platformsError: string | null
  launchingPlatform: DesktopPlatformId | null
  activeTab: SideTab
  projectTasks: DesktopProjectTasksResult | null
  projectTasksLoading: boolean
  projectTasksError: string | null
  pendingTarget: PendingTarget | null
  draggingWindowId: string | null
  busyWindowId: string | null
  onTabChange: (tab: SideTab) => void
  onCancelTarget: () => void
  onPickWindow: (windowId: string) => void
  onRefreshWindows: () => void
  onLaunchPlatform: (platformId: DesktopPlatformId) => void
  onWindowDragStart: (windowId: string, event: DragEvent<HTMLElement>) => void
  onWindowDragEnd: () => void
  onSwitchTask: (taskId: string) => void
  onEditTask: () => void
  onDeleteTask: () => void
  onUpdateStatus: (status: DesktopTaskStatus) => void
  onRecordOutput: () => void
  onAddWorker: () => void
  onCreateWorkOrder: () => void
  onUpdateWorkOrderStatus: (workOrderId: string, status: DesktopWorkOrderStatus) => void
  onCopyHandoff: () => void
  onRecordUsage: () => void
  onRefreshProjectTasks: () => void
}

function paneStatus(pane: DesktopTaskPane, onlineWindowIds: Set<string>) {
  if (!pane.windowId) return pane.detachedAt ? 'detached' : 'empty'
  if (pane.takeoverAt) return 'takeover'
  return onlineWindowIds.has(pane.windowId) ? 'online' : 'offline'
}

function statusCopy(status: ReturnType<typeof paneStatus>): string {
  switch (status) {
    case 'takeover': return '人工接管'
    case 'empty': return '空窗格'
    case 'online': return '在线'
    case 'detached': return '已移出'
    default: return '已断开'
  }
}

function latestPaneEvent(task: DesktopTask, pane: DesktopTaskPane) {
  for (let i = task.events.length - 1; i >= 0; i -= 1) {
    const event = task.events[i]
    if (event.paneId === pane.id) return event
  }
  return null
}

function AgentRow({ role, pane, task, onlineWindowIds }: {
  role: 'main' | 'worker'
  pane: DesktopTaskPane | null
  task: DesktopTask
  onlineWindowIds: Set<string>
}) {
  if (!pane) {
    return (
      <div className="agent-row agent-row--empty">
        <span className={'role-chip role-chip--' + role}>{ROLE_SHORT_LABELS[role]}</span>
        <div className="agent-row-main">
          <div className="agent-row-title">未配置</div>
          <div className="agent-row-sub">{role === 'main' ? '还没有主 Agent 窗格' : '执行者窗格'}</div>
        </div>
      </div>
    )
  }
  const status = paneStatus(pane, onlineWindowIds)
  const latest = latestPaneEvent(task, pane)
  return (
    <div className={'agent-row' + (status === 'empty' ? ' agent-row--empty' : '')}>
      <span className={'role-chip role-chip--' + role}>{ROLE_SHORT_LABELS[role]}</span>
      <div className="agent-row-main">
        <div className="agent-row-title">
          {(pane.windowId || pane.detachedAt) && (pane.title || '').trim() !== (pane.platformName || '').trim() ? <PlatformBadge platformId={pane.platformId} platformName={pane.platformName} size="sm" /> : null}
          <span className="agent-row-name">{pane.windowId ? pane.title : pane.detachedAt ? (pane.title || pane.platformName || '平台窗口') : role === 'main' ? '等待接入主平台' : '等待接入执行者'}</span>
        </div>
        <div className="agent-row-sub">
          <span className={'status-pill status-pill--' + status}>{statusCopy(status)}</span>
          {latest ? <span className="agent-row-latest">{latest.text}</span> : null}
        </div>
      </div>
    </div>
  )
}

function EventItem({ event, output = false }: { event: DesktopTask['events'][number]; output?: boolean }) {
  return (
    <li className={'timeline-item' + (output ? ' timeline-item--output' : '')}>
      <span className="timeline-rail" aria-hidden="true" />
      <div className="timeline-dot" aria-hidden="true" />
      <div className="timeline-content">
        <div className="timeline-meta">
          <time dateTime={event.at}>{formatTime(event.at)}</time>
          <span className="timeline-actor">{eventActor(event)}</span>
          <span className={'timeline-kind timeline-kind--' + event.kind}>{EVENT_KIND_LABELS[event.kind]}</span>
        </div>
        <p className="timeline-text">{event.text}</p>
        {event.tokens || event.cost ? (
          <div className="timeline-usage">
            {event.tokens ? <span>{formatTokens(event.tokens)} tokens</span> : null}
            {event.cost ? <span>{formatCost(event.cost, event.currency)}</span> : null}
          </div>
        ) : null}
      </div>
    </li>
  )
}


const PROJECT_TASK_STATUS_LABELS: Record<string, string> = {
  open: '待开始',
  doing: '进行中',
  review: '待验收',
  blocked: '阻塞',
  done: '已完成',
}

function ProjectTaskPanel({ result, loading, error, onRefresh }: {
  result: DesktopProjectTasksResult | null
  loading: boolean
  error: string | null
  onRefresh: () => void
}) {
  return (
    <section className="side-section side-section--projects">
      <div className="section-head">
        <h3>项目任务</h3>
        <button type="button" className="section-action" onClick={onRefresh} disabled={loading}>
          <RefreshCw size={13} className={loading ? 'spin' : ''} aria-hidden="true" />
          刷新
        </button>
      </div>
      <p className="platform-hint">
        {result?.available
          ? '只读 · 来自 ' + (result.projectTitle || result.projectId) + ' 的项目任务板'
          : '项目任务板尚未接入'}
      </p>
      {error ? <div className="empty-note empty-note--error">{error}</div> : null}
      {loading && !result ? <div className="empty-note">正在读取项目任务…</div> : null}
      {result?.available && result.tasks.length ? (
        <div className="project-task-list">
          {result.tasks.map(task => (
            <ProjectTaskCard key={task.id} task={task} />
          ))}
        </div>
      ) : result?.available && !result.tasks.length ? (
        <div className="empty-note">项目任务目录里还没有任务卡。</div>
      ) : null}
    </section>
  )
}

function ProjectTaskCard({ task }: { task: DesktopProjectTask }) {
  const statusLabel = PROJECT_TASK_STATUS_LABELS[task.status] || task.status
  return (
    <details className={'project-task project-task--' + task.status}>
      <summary>
        <span className="project-task-id">{task.id}</span>
        <span className="project-task-title">{task.title}</span>
        {task.closure ? <span className="project-task-closure" title={'原状态保留：' + task.closure.rawStatus + ' · 主 Agent 已确认关闭'}>已由续作 {task.closure.resolvedBy} 完成</span> : null}
        <span className={'project-task-status project-task-status--' + task.status}>{statusLabel}</span>
      </summary>
      <div className="project-task-meta">
        负责人 {task.assignee}
        {task.updatedAt ? ' · 更新 ' + formatTime(task.updatedAt) : ''}
        {task.closure ? ' · 原状态 ' + task.closure.rawStatus + '，已由续作 ' + task.closure.resolvedBy + ' 覆盖剩余范围' : ''}
      </div>
      {task.sections.map(section => (
        <div className="project-task-section" key={section.heading}>
          <h4>{section.heading}</h4>
          <p>{section.body}</p>
        </div>
      ))}
    </details>
  )
}


function PlatformQuotaPanel({ task }: { task: DesktopTask }) {
  const quotaPlatforms = new Set(['dsh', 'codex', 'workbuddy', 'doubao'])
  const platforms = Array.from(new Map(
    task.panes
      .filter(pane => quotaPlatforms.has(pane.platformId))
      .map(pane => [pane.platformId, {
        platformId: pane.platformId,
        platformName: pane.platformName || pane.platformId,
      }]),
  ).values())
  return (
    <section className="platform-quota" aria-label="平台额度">
      <div className="platform-quota-head">
        <h3>平台额度</h3>
        <span>来源待接入</span>
      </div>
      {platforms.length ? (
        <div className="platform-quota-list">
          {platforms.map(platform => (
            <div className="platform-quota-row" key={platform.platformId + ':' + platform.platformName} title="余额来源尚未接入；接入账户后显示真实余额">
              <PlatformBadge platformId={platform.platformId} platformName={platform.platformName} size="sm" />
              <b>未知</b>
            </div>
          ))}
        </div>
      ) : (
        <p className="platform-quota-empty">拖入平台窗口后，在这里显示对应额度。</p>
      )}
    </section>
  )
}

export function SidePanel({
  task,
  tasks,
  windows,
  onlineWindowIds,
  windowsLoading,
  windowsError,
  platforms,
  platformsLoading,
  platformsError,
  launchingPlatform,
  activeTab,
  projectTasks,
  projectTasksLoading,
  projectTasksError,
  pendingTarget,
  draggingWindowId,
  busyWindowId,
  onTabChange,
  onCancelTarget,
  onPickWindow,
  onRefreshWindows,
  onLaunchPlatform,
  onWindowDragStart,
  onWindowDragEnd,
  onSwitchTask,
  onEditTask,
  onDeleteTask,
  onUpdateStatus,
  onRecordOutput,
  onAddWorker,
  onCreateWorkOrder,
  onUpdateWorkOrderStatus,
  onCopyHandoff,
  onRecordUsage,
  onRefreshProjectTasks,
}: SidePanelProps) {
  const [taskMenuOpen, setTaskMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!taskMenuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setTaskMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [taskMenuOpen])

  useEffect(() => {
    setTaskMenuOpen(false)
  }, [task.id])

  const mainPane = task.panes.find(pane => pane.role === 'main') ?? null
  const workerPanes = task.panes.filter(pane => pane.role === 'worker')
  const progressEvents = useMemo(
    () => task.events.filter(event => event.kind !== 'output').slice().reverse(),
    [task.events],
  )
  const outputEvents = useMemo(
    () => task.events.filter(event => event.kind === 'output').slice().reverse(),
    [task.events],
  )
  const totalTokens = task.events.reduce((sum, event) => sum + (event.tokens ?? 0), 0)
  const totalCost = task.events.reduce((sum, event) => sum + (event.cost ?? 0), 0)
  const currency = task.events.find(event => event.currency)?.currency
  const tokenBudget = task.budget?.tokens ?? null
  const costBudget = task.budget?.cost ?? null
  const budgetCurrency = task.budget?.currency ?? currency
  const attachmentByWindow = useMemo(() => {
    const map = new Map<string, { taskId: string; taskTitle: string }>()
    for (const item of tasks) {
      for (const pane of item.panes) {
        if (pane.windowId) map.set(pane.windowId, { taskId: item.id, taskTitle: item.title })
      }
    }
    return map
  }, [tasks])

  return (
    <aside className="side-panel" aria-label="任务进展与平台窗口">
      <div className="task-head">
        <div className="task-switcher" ref={menuRef}>
          <button
            type="button"
            className="task-switch-btn"
            onClick={() => setTaskMenuOpen(open => !open)}
            aria-expanded={taskMenuOpen}
            aria-label="切换工作区"
          >
            <div className="task-switch-copy">
              <span className="eyebrow">当前工作区</span>
              <span className="task-switch-title">{task.title}</span>
            </div>
            <ChevronDown size={16} aria-hidden="true" />
          </button>
          {taskMenuOpen ? (
            <div className="task-menu">
              <p className="task-menu-label">任务</p>
              <div className="task-menu-list">
                {tasks.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    className={'task-menu-item' + (item.id === task.id ? ' is-current' : '')}
                    onClick={() => {
                      setTaskMenuOpen(false)
                      if (item.id !== task.id) onSwitchTask(item.id)
                    }}
                  >
                    <span className="task-menu-item-title">{item.title}</span>
                    <span className="task-menu-item-status">{taskStatusLabel(item.status)}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
        <div className="task-head-actions">
          <button type="button" className="icon-btn" onClick={onCopyHandoff} aria-label="复制任务交接包" title="复制交接包，在新对话中继续当前工作区">
            <Copy size={14} aria-hidden="true" />
          </button>
          <button type="button" className="icon-btn" onClick={onEditTask} aria-label="编辑任务" title="编辑任务">
            <Pencil size={15} aria-hidden="true" />
          </button>
          <button type="button" className="icon-btn icon-btn--danger" onClick={onDeleteTask} aria-label="删除任务" title="删除任务">
            <Trash2 size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="task-status-row">
        <select
          className="status-select"
          value={task.status}
          onChange={event => onUpdateStatus(event.target.value as DesktopTaskStatus)}
          aria-label="任务状态"
        >
          {TASK_STATUSES.map(item => (
            <option key={item.value} value={item.value}>{item.label}</option>
          ))}
        </select>
        <div className="usage-wrap">
          <div className="usage-readout" title="只统计任务事件中真实记录的 token / 费用">
            {totalTokens || totalCost
              ? <>{totalTokens ? formatTokens(totalTokens) + ' tokens' : ''}{totalTokens && totalCost ? ' · ' : ''}{totalCost ? formatCost(totalCost, currency) : ''}</>
              : '成本未记录'}
          </div>
          <button type="button" className="usage-add" onClick={onRecordUsage} aria-label="记录用量" title="记录用量">＋</button>
        </div>
      </div>

      {tokenBudget != null || costBudget != null ? (
        <div className="budget-meters">
          {tokenBudget != null ? (
            <div className={'budget-meter' + (tokenBudget > 0 && totalTokens > tokenBudget ? ' is-over' : '')}>
              <div className="budget-meter-head">
                <span>Token</span>
                <em>{formatTokens(totalTokens)} / {formatTokens(tokenBudget)}</em>
              </div>
              <div className="budget-track">
                <div
                  className={'budget-fill' + (tokenBudget > 0 && totalTokens > tokenBudget ? ' is-over' : '')}
                  style={{ width: (tokenBudget > 0 ? Math.min(100, (totalTokens / tokenBudget) * 100) : totalTokens > 0 ? 100 : 0) + '%' }}
                />
              </div>
            </div>
          ) : null}
          {costBudget != null ? (
            <div className={'budget-meter' + (costBudget > 0 && totalCost > costBudget ? ' is-over' : '')}>
              <div className="budget-meter-head">
                <span>费用</span>
                <em>{formatCost(totalCost, budgetCurrency)} / {formatCost(costBudget, budgetCurrency)}</em>
              </div>
              <div className="budget-track">
                <div
                  className={'budget-fill' + (costBudget > 0 && totalCost > costBudget ? ' is-over' : '')}
                  style={{ width: (costBudget > 0 ? Math.min(100, (totalCost / costBudget) * 100) : totalCost > 0 ? 100 : 0) + '%' }}
                />
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {task.note ? <p className="task-note">{task.note}</p> : null}

      <div className="side-tabs" role="tablist" aria-label="侧栏视图">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'progress'}
          className={'side-tab' + (activeTab === 'progress' ? ' is-active' : '')}
          onClick={() => onTabChange('progress')}
        >
          进展
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'platforms'}
          className={'side-tab' + (activeTab === 'platforms' ? ' is-active' : '')}
          onClick={() => onTabChange('platforms')}
        >
          平台窗口
          <span className="side-tab-count">{windows.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'projects'}
          className={'side-tab' + (activeTab === 'projects' ? ' is-active' : '')}
          onClick={() => onTabChange('projects')}
        >
          项目任务
          <span className="side-tab-count">{projectTasks?.tasks.length ?? 0}</span>
        </button>
      </div>

      <div className="side-scroll">
        {activeTab === 'progress' ? (
          <>
            <section className="side-section">
              <div className="section-head">
                <h3>主 Agent</h3>
                <span className="section-kicker">规划者</span>
              </div>
              <AgentRow role="main" pane={mainPane} task={task} onlineWindowIds={onlineWindowIds} />
            </section>

            <section className="side-section">
              <div className="section-head">
                <h3>执行者</h3>
                <div className="section-head-tools">
                  <span className="section-kicker">{workerPanes.length ? workerPanes.length + ' 个窗格' : '等待配置'}</span>
                  <button type="button" className="section-action" onClick={onAddWorker}>
                    <Plus size={13} aria-hidden="true" />
                    新窗格
                  </button>
                </div>
              </div>
              {workerPanes.length ? (
                <div className="agent-list">
                  {workerPanes.map(pane => (
                    <AgentRow key={pane.id} role="worker" pane={pane} task={task} onlineWindowIds={onlineWindowIds} />
                  ))}
                </div>
              ) : (
                <div className="empty-note">还没有执行者。右侧点 ＋ 添加窗格，再把便宜/免费的模型拖进来。</div>
              )}
            </section>

            <section className="side-section">
              <div className="section-head">
                <h3>工作单</h3>
                <button type="button" className="section-action" onClick={onCreateWorkOrder}>
                  <Plus size={13} aria-hidden="true" />
                  新建
                </button>
              </div>
              {task.workOrders.length ? (
                <div className="work-order-list">
                  {task.workOrders.some(order => order.status === 'paused') ? (
                    <div className="freeze-note">人工接管已冻结工作单，等待主 Agent 重新确认。</div>
                  ) : null}
                  {task.workOrders.map(order => {
                    const target = task.panes.find(pane => pane.id === order.paneId)
                    return (
                      <div key={order.id} className={'work-order work-order--' + order.status}>
                        <div className="work-order-head">
                          <span className="work-order-title">{order.title}</span>
                          <select
                            className="work-order-status"
                            value={order.status}
                            onChange={event => onUpdateWorkOrderStatus(order.id, event.target.value as DesktopWorkOrderStatus)}
                            aria-label={'工作单状态：' + order.title}
                          >
                            {WORK_ORDER_STATUSES.map(item => (
                              <option key={item.value} value={item.value}>{item.label}</option>
                            ))}
                          </select>
                        </div>
                        <div className="work-order-target">
                          目标：{target ? target.platformName + ' · ' + roleLabel(target.role) : '未指派'}
                          {target && target.takeoverAt ? ' · 人工接管中' : ''}
                        </div>
                        {order.brief ? <p className="work-order-brief">{order.brief}</p> : null}
                        {order.acceptance ? <p className="work-order-acceptance">验收：{order.acceptance}</p> : null}
                      </div>
                    )
                  })}
                </div>
              ) : (
                <div className="empty-note">还没有工作单。主 Agent 的计划可以拆成可验收的小工作单，再交给执行者。</div>
              )}
            </section>

            <section className="side-section">
              <div className="section-head">
                <h3>项目进展</h3>
                <Clock size={14} aria-hidden="true" />
              </div>
              {progressEvents.length ? (
                <ol className="timeline">
                  {progressEvents.map(event => <EventItem key={event.id} event={event} />)}
                </ol>
              ) : (
                <div className="empty-note">接入平台后，接入、状态、派发和进展事件会出现在这里。</div>
              )}
            </section>

            <section className="side-section side-section--outputs">
              <div className="section-head">
                <h3>产出时间线</h3>
                <button type="button" className="section-action" onClick={onRecordOutput}>
                  <Plus size={13} aria-hidden="true" />
                  记录产出
                </button>
              </div>
              {outputEvents.length ? (
                <ol className="timeline timeline--output">
                  {outputEvents.map(event => <EventItem key={event.id} event={event} output />)}
                </ol>
              ) : (
                <div className="empty-output">
                  <FileText size={18} aria-hidden="true" />
                  <span>还没有产出记录。主 Agent / 执行者写入后，会按时间出现在这里。</span>
                </div>
              )}
            </section>
          </>
        ) : activeTab === 'platforms' ? (
          <>
            <section className="side-section side-section--platforms">
              <div className="section-head">
                <h3>打开的窗口</h3>
                <button
                  type="button"
                  className="section-action"
                  onClick={onRefreshWindows}
                  disabled={windowsLoading}
                >
                  <RefreshCw size={13} className={windowsLoading ? 'spin' : ''} aria-hidden="true" />
                  刷新
                </button>
              </div>
              <p className="platform-hint">窗口拖进来会自动识别平台；拖到右侧窗格或工作区任意位置，也可以点一下直接接入。</p>
              {pendingTarget ? (
                <div className="target-banner">
                  <div>
                    <span className="eyebrow">正在接入</span>
                    <strong>{pendingTarget.label}</strong>
                  </div>
                  <button type="button" className="text-btn text-btn--light" onClick={onCancelTarget}>取消</button>
                </div>
              ) : null}
              {windowsError ? <div className="empty-note empty-note--error">{windowsError}</div> : null}
              {windows.length ? (
                <div className="platform-list">
                  {windows.map(info => {
                    const attached = attachmentByWindow.get(info.windowId)
                    const inCurrentTask = attached?.taskId === task.id
                    const dragging = draggingWindowId === info.windowId
                    const busy = busyWindowId === info.windowId
                    return (
                      <button
                        key={info.windowId}
                        type="button"
                        className={
                          'platform-card' +
                          (attached ? ' is-attached' : '') +
                          (inCurrentTask ? ' is-current' : '') +
                          (dragging ? ' is-dragging' : '')
                        }
                        draggable={!attached && !busy}
                        disabled={Boolean(attached) || busy}
                        onClick={() => {
                          if (attached || busy) return
                          onPickWindow(info.windowId)
                        }}
                        onDragStart={event => {
                          if (attached || busy) {
                            event.preventDefault()
                            return
                          }
                          event.dataTransfer.setData(WINDOW_DRAG_MIME, info.windowId)
                          event.dataTransfer.setData('text/plain', info.windowId)
                          event.dataTransfer.effectAllowed = 'move'
                          onWindowDragStart(info.windowId, event)
                        }}
                        onDragEnd={onWindowDragEnd}
                      >
                        <span className="platform-drag" aria-hidden="true"><GripVertical size={15} /></span>
                        <span className="platform-card-main">
                          <span className="platform-card-title">
                            {(info.title || '').trim() !== resolvePlatform(info.platformId, info.platformName).label ? (
                              <PlatformBadge platformId={info.platformId} platformName={info.platformName} size="sm" />
                            ) : null}
                            <span>{info.title}</span>
                          </span>
                          <span className="platform-card-sub">
                            {attached ? '在任务「' + attached.taskTitle + '」中' : 'PID ' + info.pid}
                          </span>
                        </span>
                        <span className="platform-card-action">
                          {busy ? '接入中…' : attached ? (inCurrentTask ? '本任务' : '已占用') : '接入'}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <div className="empty-note">
                  {windowsLoading ? '正在查找窗口…' : '还没有检测到可接入的窗口。请打开一个应用后再点刷新。'}
                </div>
              )}
            </section>

          </>
        ) : (
          <ProjectTaskPanel
            result={projectTasks}
            loading={projectTasksLoading}
            error={projectTasksError}
            onRefresh={onRefreshProjectTasks}
          />
        )}
      </div>
      <PlatformQuotaPanel task={task} />
    </aside>
  )
}
