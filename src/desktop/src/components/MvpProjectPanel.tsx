import { useCallback, useEffect, useMemo, useState } from 'react'
import { BookOpen, CircleAlert, Clock, FolderOpen, History, Loader2, Plus, RefreshCw } from 'lucide-react'
import type {
  AgentHubDesktopApi,
  DesktopPlatformId,
  DesktopProjectInfo,
  DesktopProjectSessionHistory,
  DesktopProjectSessionSummary,
  DesktopProjectTask,
} from '../../../shared/desktop'
import { PlatformBadge } from './PlatformBadge'
import { ProjectDescription } from './AssistantMarkdown'

interface MvpProjectPanelProps {
  bridge: AgentHubDesktopApi
  projects: DesktopProjectInfo[]
  projectId: string
  projectTitle: string
  projectRoot: string
  groupName: string
  mainName: string
  workerNames: string
  onContinueSession?: (detail: DesktopProjectSessionHistory) => Promise<{ ok: boolean; error?: string }>
  onSelectProject?: (projectId: string) => void
  onNewProject?: () => void
  onRefresh?: () => void | Promise<void>
}

type ProjectTab = 'tasks' | 'sessions'

function timeLabel(value: string | null | undefined): string {
  if (!value) return '时间未知'
  try { return new Date(value).toLocaleString('zh-CN', { hour12: false }) } catch { return value }
}

function sessionKey(session: DesktopProjectSessionSummary): string {
  return session.platformId + ':' + session.id
}

function statusClass(status: string): string {
  if (status === 'done') return 'mvp-badge--ok'
  if (status === 'blocked' || status === 'paused') return 'mvp-badge--warn'
  return ''
}

export function MvpProjectPanel({ bridge, projects, projectId, projectTitle, projectRoot, groupName, mainName, workerNames, onContinueSession, onSelectProject, onNewProject, onRefresh }: MvpProjectPanelProps) {
  const [tab, setTab] = useState<ProjectTab>('tasks')
  const [tasks, setTasks] = useState<DesktopProjectTask[]>([])
  const [meta, setMeta] = useState<DesktopProjectInfo | null>(null)
  const [sessions, setSessions] = useState<DesktopProjectSessionSummary[]>([])
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [selectedSessionKey, setSelectedSessionKey] = useState<string | null>(null)
  const [sessionDetail, setSessionDetail] = useState<DesktopProjectSessionHistory | null>(null)
  const [sessionLoading, setSessionLoading] = useState(false)
  const [sessionError, setSessionError] = useState<string | null>(null)
  const [continueBusy, setContinueBusy] = useState(false)
  const [continueError, setContinueError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      // Task cards and project metadata render as soon as they arrive. Session
      // listing reads the local DSH/Codex stores and may take a few seconds on
      // this machine, so it must not hold the whole review page hostage.
      const taskWork = bridge.getProjectTasks().then(taskResult => {
        setTasks(Array.isArray(taskResult.tasks) ? taskResult.tasks : [])
      })
      const projectWork = typeof bridge.getProjects === 'function'
        ? bridge.getProjects().then(projectResult => {
            const projects = projectResult && Array.isArray(projectResult.projects) ? projectResult.projects : []
            setMeta(projects.find(project => project.id === projectId) || projects.find(project => project.current) || null)
          })
        : Promise.resolve()
      const sessionWork = typeof bridge.listProjectSessions === 'function'
        ? bridge.listProjectSessions().then(sessionResult => {
            setSessions(Array.isArray(sessionResult.sessions) ? sessionResult.sessions : [])
            if (sessionResult && sessionResult.ok === false && sessionResult.error) setSessionError(sessionResult.error)
          })
        : Promise.resolve()
      const results = await Promise.allSettled([taskWork, projectWork, sessionWork])
      const failure = results.find(result => result.status === 'rejected')
      if (failure && failure.status === 'rejected') throw failure.reason
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }, [bridge, projectId])

  useEffect(() => { void load() }, [load])

  const selectedTask = useMemo(() => tasks.find(task => task.id === selectedTaskId) || tasks[0] || null, [tasks, selectedTaskId])
  const taskCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const task of tasks) counts.set(task.status || 'unknown', (counts.get(task.status || 'unknown') || 0) + 1)
    return [...counts.entries()]
  }, [tasks])
  const selectedSession = sessions.find(session => sessionKey(session) === selectedSessionKey) || null

  async function openSession(session: DesktopProjectSessionSummary) {
    setSelectedSessionKey(sessionKey(session))
    setSessionDetail(null)
    setSessionError(null)
    setSessionLoading(true)
    try {
      const result = await bridge.readProjectSession(session.platformId, session.id)
      if (!result || result.ok === false) throw new Error(result && result.error ? result.error : '读取会话失败')
      setSessionDetail(result)
    } catch (caught) {
      setSessionError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setSessionLoading(false)
    }
  }

  async function continueSession() {
    if (!sessionDetail || !onContinueSession) return
    setContinueBusy(true)
    setContinueError(null)
    try {
      const result = await onContinueSession(sessionDetail)
      if (!result.ok) setContinueError(result.error || '继续会话失败')
    } catch (caught) {
      setContinueError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setContinueBusy(false)
    }
  }

  return (
    <section className="mvp-view" aria-label="项目回顾">
      <header className="mvp-view-head">
        <div>
          <span className="mvp-kicker">AgentHub 项目库</span>
          <h2>项目</h2>
          <p>项目里保存任务卡和会话。选择左侧项目查看资料、任务卡和属于它的 DSH/Codex 会话；WorkBuddy 会话保留在 WorkBuddy 应用内。</p>
        </div>
        <div className="mvp-head-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={onNewProject}><Plus size={14} aria-hidden="true" />新建项目</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void (async () => { await onRefresh?.(); await load() })() }} disabled={loading}>
            {loading ? <Loader2 size={14} className="mvp-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}刷新
          </button>
        </div>
      </header>
      <div className="mvp-view-scroll">
        <div className="mvp-projects-layout">
          <aside className="mvp-projects-sidebar">
            <div className="mvp-list-group-title">全部项目<span>{projects.length}</span></div>
            {projects.map(project => (
              <button key={project.id} type="button" className={'mvp-project-item' + (project.id === projectId || project.current ? ' is-selected' : '')} onClick={() => { if (project.id !== projectId) onSelectProject?.(project.id) }}>
                <strong>{project.title || project.name}</strong>
                <span>{project.status || 'active'}{project.id === projectId || project.current ? ' · 当前' : ''}</span>
                <ProjectDescription text={project.description} compact />
              </button>
            ))}
            {!projects.length ? <p className="mvp-muted">还没有项目，点击上方「新建项目」开始。</p> : null}
          </aside>
          <div className="mvp-project-detail">
        {error ? <div className="mvp-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{error}</span></div> : null}
        <div className="mvp-card mvp-project-summary">
          <div className="mvp-project-summary-head">
            <div>
              <span className="mvp-kicker">项目状态</span>
              <h3>{meta?.title || projectTitle}</h3>
            </div>
            <span className='mvp-badge'>{meta?.status || 'active'}</span>
          </div>
          <ProjectDescription text={meta?.description} />
          <div className="mvp-doc-meta mvp-project-meta">
            <span><FolderOpen size={12} aria-hidden="true" /> <code>{meta?.root || projectRoot}</code></span>
            <span>当前编组：{groupName}</span>
            <span>主 Agent：{mainName}</span>
            <span>子 Agent：{workerNames}</span>
          </div>
          <div className="mvp-stat-row mvp-project-stats">
            <span><strong>{tasks.length}</strong> 张任务卡</span>
            {taskCounts.map(([status, count]) => <span key={status}><strong>{count}</strong> {status}</span>)}
            <span><strong>{sessions.length}</strong> 个可回顾会话</span>
          </div>
        </div>
        <div className="mvp-tabs" role="tablist" aria-label="项目回顾类型">
          <button type="button" role="tab" aria-selected={tab === 'tasks'} className={'mvp-tab' + (tab === 'tasks' ? ' is-active' : '')} onClick={() => setTab('tasks')}><BookOpen size={13} aria-hidden="true" />任务卡</button>
          <button type="button" role="tab" aria-selected={tab === 'sessions'} className={'mvp-tab' + (tab === 'sessions' ? ' is-active' : '')} onClick={() => setTab('sessions')}><History size={13} aria-hidden="true" />会话回顾</button>
        </div>
        {tab === 'tasks' ? (
          <div className="mvp-split">
            <aside className="mvp-split-list">
              {loading && !tasks.length ? <div className="mvp-list-empty"><Loader2 size={16} className="mvp-spin" aria-hidden="true" />正在读取任务卡…</div> : null}
              {!loading && !tasks.length ? <div className="mvp-list-empty"><BookOpen size={20} aria-hidden="true" />项目里还没有任务卡</div> : null}
              {tasks.map(task => (
                <button key={task.id} type="button" className={'mvp-list-item' + (selectedTask?.id === task.id ? ' is-selected' : '')} onClick={() => setSelectedTaskId(task.id)}>
                  <span className="mvp-list-item-title">{task.title || task.id}</span>
                  <span className="mvp-list-item-meta">{task.id} · {task.assignee || '未分配'} · {task.created || '时间未知'}</span>
                  <span className={'mvp-badge ' + statusClass(task.status)}>{task.status || 'unknown'}</span>
                </button>
              ))}
            </aside>
            <article className="mvp-split-doc">
              {selectedTask ? (
                <>
                  <header className="mvp-doc-head">
                    <div>
                      <span className="mvp-kicker">任务卡 · {selectedTask.id}</span>
                      <h3>{selectedTask.title}</h3>
                    </div>
                    <span className={'mvp-badge ' + statusClass(selectedTask.status)}>{selectedTask.status || 'unknown'}</span>
                  </header>
                  <div className="mvp-doc-meta">
                    <span>负责人：{selectedTask.assignee || '未分配'}</span>
                    <span>创建：{selectedTask.created || '未知'}</span>
                    {selectedTask.updatedAt ? <span>更新：{timeLabel(selectedTask.updatedAt)}</span> : null}
                    {selectedTask.closure ? <span>原状态 {selectedTask.closure.rawStatus} · 已由续作 {selectedTask.closure.resolvedBy} 完成</span> : null}
                  </div>
                  {selectedTask.sections.map((section, index) => (
                    <section key={index} className="mvp-task-section">
                      <h4>{section.heading}</h4>
                      <div className="mvp-task-body">{section.body}</div>
                    </section>
                  ))}
                </>
              ) : <div className="mvp-list-empty"><BookOpen size={22} aria-hidden="true" />选择左侧任务卡查看内容</div>}
            </article>
          </div>
        ) : (
          <div className="mvp-split">
            <aside className="mvp-split-list">
              {loading && !sessions.length ? <div className="mvp-list-empty"><Loader2 size={16} className="mvp-spin" aria-hidden="true" />正在读取项目会话…</div> : null}
              {!loading && !sessions.length ? <div className="mvp-list-empty"><History size={20} aria-hidden="true" />还没有属于当前项目的 DSH/Codex 会话</div> : null}
              {sessions.map(session => (
                <button key={sessionKey(session)} type="button" className={'mvp-list-item' + (selectedSessionKey === sessionKey(session) ? ' is-selected' : '')} onClick={() => { void openSession(session) }}>
                  <span className="mvp-list-item-title"><PlatformBadge platformId={session.platformId} size="sm" />{session.title || session.id.slice(0, 8)}</span>
                  <span className="mvp-list-item-meta"><Clock size={11} aria-hidden="true" /> {timeLabel(session.updatedAt)} · {session.messageCount} 条消息 · {session.toolCount} 次工具</span>
                  <span className="mvp-skill-desc">{session.preview}</span>
                </button>
              ))}
            </aside>
            <article className="mvp-split-doc">
              {sessionLoading ? <div className="mvp-list-empty"><Loader2 size={16} className="mvp-spin" aria-hidden="true" />正在读取会话…</div> : null}
              {sessionError ? <div className="mvp-error"><CircleAlert size={15} aria-hidden="true" /><span>{sessionError}</span></div> : null}
              {!sessionLoading && !sessionDetail && !selectedSession ? <div className="mvp-list-empty"><History size={22} aria-hidden="true" />选择左侧会话查看只读回顾</div> : null}
              {sessionDetail ? (
                <>
                  <header className="mvp-doc-head">
                    <div>
                      <span className="mvp-kicker">只读回顾 · {sessionDetail.platformId === 'dsh' ? 'DeepSeek Harness' : 'Codex'}</span>
                      <h3>{sessionDetail.title || sessionDetail.sessionId?.slice(0, 8) || '会话'}</h3>
                    </div>
                    <span className="mvp-badge">{sessionDetail.messages?.length || 0} 条消息</span>
                  </header>
                  <div className="mvp-doc-meta">
                    <span>会话：<code>{sessionDetail.sessionId}</code></span>
                    {sessionDetail.session?.updatedAt ? <span>更新：{timeLabel(sessionDetail.session.updatedAt)}</span> : null}
                    <span>只读 · 原会话仍在平台保存</span>
                  </div>
                  {sessionDetail.sourceIncomplete ? (
                    <div className="mvp-notice mvp-notice--warn" role="status">平台原生日志包含被跳过或无法解析的记录；这只是只读回顾，不能视为完整转录。</div>
                  ) : sessionDetail.sourceTruncated || sessionDetail.hasTruncatedMessages ? (
                    <div className="mvp-notice mvp-notice--warn" role="status">平台原生日志已被截断或包含被截断的消息；这只是只读回顾，可能缺少部分内容。</div>
                  ) : null}
                  {Number(sessionDetail.omittedMessages || 0) > 0 ? (
                    <div className="mvp-notice" role="status">当前只显示最近 {sessionDetail.messages?.length || 0} 条，原生记录共 {sessionDetail.totalMessages ?? '未知'} 条；完整记录仍在平台保存。</div>
                  ) : null}
                  {continueError ? <div className="mvp-error mvp-rule-notice"><CircleAlert size={14} aria-hidden="true" /><span>{continueError}</span></div> : null}
                  <div className="mvp-rule-actions">
                    {sessionDetail.platformId === 'dsh' && onContinueSession ? (
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => { void continueSession() }} disabled={continueBusy}>
                        {continueBusy ? <Loader2 size={13} className="mvp-spin" aria-hidden="true" /> : null}在主 Agent 继续此会话
                      </button>
                    ) : sessionDetail.platformId === 'dsh' ? (
                      <span className="mvp-muted">当前客户端不支持继续该会话</span>
                    ) : (
                      <span className="mvp-muted">Codex 会话目前只支持回顾，暂不能从 AgentHub 继续</span>
                    )}
                    <span className="mvp-muted">主 Agent 会恢复原会话上下文，随后可继续发送消息</span>
                  </div>
                  <div className="mvp-history">
                    {(sessionDetail.messages || []).map(message => (
                      <div key={message.id} className={'mvp-history-message mvp-history-message--' + message.role}>
                        <span className="mvp-role">{message.role === 'user' ? '用户' : '助手'}</span>
                        {message.status ? <span className="mvp-badge">{message.status}</span> : null}
                        <div>{message.text}</div>
                      </div>
                    ))}
                  </div>
                </>
              ) : null}
            </article>
          </div>
        )}
          </div>
        </div>
      </div>
    </section>
  )
}
