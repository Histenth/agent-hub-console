import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw, Unplug } from 'lucide-react'
import type {
  PlatformCreateInput,
  PlatformInfo,
  PlatformUpdateInput,
  ProjectInfo,
  SessionSummary,
} from '../../shared/types'
import { api } from './api'
import { useHashRoute } from './hooks/useHashRoute'
import { OverviewPage } from './components/OverviewPage'
import { PlatformsPage } from './components/PlatformsPage'
import { ProjectsPage } from './components/ProjectsPage'
import { SessionsPage } from './components/SessionsPage'
import { Sidebar } from './components/Sidebar'
import { Toasts, type ToastKind, type ToastMessage } from './components/Toasts'
import { TopBar } from './components/TopBar'
import { getErrorMessage } from './utils/format'
import { findPlatform } from './utils/platform'
import type { SessionSelection } from './utils/session'

const STORAGE_KEY = 'agenthub.console.project'
const POLL_INTERVAL_MS = 20_000
const SESSION_LIMIT = 100

function readStoredProject(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

function storeProject(slug: string | null): void {
  try {
    if (slug) window.localStorage.setItem(STORAGE_KEY, slug)
    else window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Private mode or locked storage: the selection still works for this tab.
  }
}

interface ConnectionFailureProps {
  message: string
  onRetry: () => void | Promise<void>
}

function ConnectionFailure({ message, onRetry }: ConnectionFailureProps) {
  return (
    <div className="page">
      <div className="panel boot-failure">
        <div className="boot-failure__icon" aria-hidden="true">
          <Unplug size={26} />
        </div>
        <p className="eyebrow">Connection</p>
        <h1>无法连接 AgentHub Console 服务</h1>
        <p className="boot-failure__message">{message}</p>
        <p className="boot-failure__hint">
          请确认本地服务端正在运行，然后重试。界面通过同源 <code>/api</code> 读取所有数据。
        </p>
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => void onRetry()}
        >
          <RefreshCw size={15} aria-hidden="true" />
          重试连接
        </button>
      </div>
    </div>
  )
}

export default function App() {
  const [route, navigate] = useHashRoute()
  const [navOpen, setNavOpen] = useState(false)

  const [platforms, setPlatforms] = useState<PlatformInfo[] | null>(null)
  const [platformsError, setPlatformsError] = useState<string | null>(null)
  const [projects, setProjects] = useState<ProjectInfo[] | null>(null)
  const [projectsError, setProjectsError] = useState<string | null>(null)
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null)
  const [sessionsError, setSessionsError] = useState<string | null>(null)
  const [sessionsHasMore, setSessionsHasMore] = useState(false)
  const [sessionsLoadingMore, setSessionsLoadingMore] = useState(false)

  const [activeSlug, setActiveSlug] = useState<string | null>(() => readStoredProject())
  const [project, setProject] = useState<ProjectInfo | null>(null)
  const [projectError, setProjectError] = useState<string | null>(null)
  const [projectLoading, setProjectLoading] = useState(false)
  const [selection, setSelection] = useState<SessionSelection | null>(null)

  const [lastUpdated, setLastUpdated] = useState<Date | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [toasts, setToasts] = useState<ToastMessage[]>([])

  const activeSlugRef = useRef<string | null>(activeSlug)
  const projectsRef = useRef<ProjectInfo[] | null>(null)
  const platformsRequestRef = useRef(0)
  const projectsRequestRef = useRef(0)
  const sessionsRequestRef = useRef(0)
  const sessionsOffsetRef = useRef(0)
  const sessionsLoadingMoreRef = useRef(false)
  const projectRequestRef = useRef(0)
  const pollBusyRef = useRef(false)
  const refreshBusyRef = useRef(false)
  const toastIdRef = useRef(0)

  const pushToast = useCallback((kind: ToastKind, message: string) => {
    const id = ++toastIdRef.current
    setToasts((previous) => [...previous.slice(-3), { id, kind, message }])
    window.setTimeout(
      () => {
        setToasts((previous) => previous.filter((toast) => toast.id !== id))
      },
      kind === 'error' ? 8000 : 4500,
    )
  }, [])

  const dismissToast = useCallback((id: number) => {
    setToasts((previous) => previous.filter((toast) => toast.id !== id))
  }, [])

  const loadPlatforms = useCallback(async () => {
    const requestId = ++platformsRequestRef.current
    setPlatformsError(null)
    try {
      const data = await api.listPlatforms()
      if (requestId !== platformsRequestRef.current) return
      setPlatforms(data)
    } catch (error) {
      if (requestId !== platformsRequestRef.current) return
      setPlatformsError(getErrorMessage(error))
    }
  }, [])

  const loadProjects = useCallback(async () => {
    const requestId = ++projectsRequestRef.current
    setProjectsError(null)
    try {
      const data = await api.listProjects()
      if (requestId !== projectsRequestRef.current) return
      projectsRef.current = data
      setProjects(data)
    } catch (error) {
      if (requestId !== projectsRequestRef.current) return
      setProjectsError(getErrorMessage(error))
    }
  }, [])

  const loadSessions = useCallback(async () => {
    const requestId = ++sessionsRequestRef.current
    setSessionsError(null)
    sessionsLoadingMoreRef.current = false
    setSessionsLoadingMore(false)
    try {
      const data = await api.listSessions({ limit: SESSION_LIMIT, offset: 0 })
      if (requestId !== sessionsRequestRef.current) return
      sessionsOffsetRef.current = data.sessions.length
      setSessions(data.sessions)
      setSessionsHasMore(data.hasMore)
    } catch (error) {
      if (requestId !== sessionsRequestRef.current) return
      setSessionsError(getErrorMessage(error))
    }
  }, [])

  const loadMoreSessions = useCallback(async () => {
    if (sessionsLoadingMoreRef.current || !sessionsHasMore) return
    const requestId = sessionsRequestRef.current
    const offset = sessionsOffsetRef.current
    sessionsLoadingMoreRef.current = true
    setSessionsLoadingMore(true)
    try {
      const data = await api.listSessions({ limit: SESSION_LIMIT, offset })
      if (requestId !== sessionsRequestRef.current) return
      sessionsOffsetRef.current = offset + data.sessions.length
      setSessions((previous) => {
        const base = previous ?? []
        const seen = new Set(base.map((session) => session.platformId + ':' + session.id))
        return [...base, ...data.sessions.filter((session) => !seen.has(session.platformId + ':' + session.id))]
      })
      setSessionsHasMore(data.hasMore)
    } catch (error) {
      if (requestId !== sessionsRequestRef.current) return
      pushToast('error', '加载更多会话失败：' + getErrorMessage(error))
    } finally {
      if (requestId === sessionsRequestRef.current) {
        sessionsLoadingMoreRef.current = false
        setSessionsLoadingMore(false)
      }
    }
  }, [sessionsHasMore, pushToast])

  const loadProject = useCallback(
    async (slug: string, options: { clear?: boolean } = {}) => {
      const requestId = ++projectRequestRef.current
      if (options.clear) {
        setProject(null)
        setProjectError(null)
        setProjectLoading(true)
      } else {
        setProjectError(null)
      }

      try {
        const data = await api.getProject(slug)
        if (requestId !== projectRequestRef.current) return
        setProject(data)
        setProjectError(null)
        setProjectLoading(false)
        setProjects((previous) => {
          if (!previous) return previous
          let found = false
          const next = previous.map((item) => {
            if (item.slug === data.slug) {
              found = true
              return data
            }
            return item
          })
          return found ? next : previous
        })
      } catch (error) {
        if (requestId !== projectRequestRef.current) return
        setProjectLoading(false)
        setProjectError(getErrorMessage(error))
      }
    },
    [],
  )

  const refreshData = useCallback(async () => {
    const pending: Promise<void>[] = [loadPlatforms(), loadProjects(), loadSessions()]
    const slug = activeSlugRef.current
    if (slug && projectsRef.current !== null) {
      pending.push(loadProject(slug, { clear: false }))
    }
    await Promise.all(pending)
    setLastUpdated(new Date())
  }, [loadPlatforms, loadProjects, loadSessions, loadProject])

  const selectProject = useCallback((slug: string | null) => {
    activeSlugRef.current = slug
    setActiveSlug(slug)
    storeProject(slug)
  }, [])

  // Initial snapshot.
  useEffect(() => {
    void refreshData()
  }, [refreshData])

  // Background refresh every 20 seconds; never clears visible data or local input.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (pollBusyRef.current) return
      pollBusyRef.current = true
      void refreshData().finally(() => {
        pollBusyRef.current = false
      })
    }, POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [refreshData])

  useEffect(() => {
    setNavOpen(false)
  }, [route])

  useEffect(() => {
    activeSlugRef.current = activeSlug
  }, [activeSlug])

  useEffect(() => {
    document.getElementById('main-content')?.scrollTo({ top: 0 })
  }, [route])

  // Keep a valid project selected; never fabricate a default lead.
  useEffect(() => {
    if (projects === null) return
    const current = activeSlugRef.current
    if (current && projects.some((item) => item.slug === current)) return
    const stored = readStoredProject()
    const preferred =
      (stored && projects.some((item) => item.slug === stored) ? stored : null) ??
      projects[0]?.slug ??
      null
    if (preferred !== current) selectProject(preferred)
  }, [projects, selectProject])

  const projectsReady = projects !== null
  const activeSlugAvailable = Boolean(
    activeSlug && projects?.some((item) => item.slug === activeSlug),
  )

  // Reload the detail only when the selection (or its availability) actually changes.
  useEffect(() => {
    if (!activeSlug) {
      projectRequestRef.current += 1
      setProject(null)
      setProjectError(null)
      setProjectLoading(false)
      return
    }
    if (!projectsReady || !activeSlugAvailable) return
    void loadProject(activeSlug, { clear: true })
  }, [activeSlug, projectsReady, activeSlugAvailable, loadProject])

  const handleRefresh = useCallback(async () => {
    if (refreshBusyRef.current) return
    refreshBusyRef.current = true
    setRefreshing(true)
    try {
      try {
        await api.refreshAll()
      } catch (error) {
        pushToast('error', `刷新请求失败：${getErrorMessage(error)}`)
      }
      await refreshData()
    } finally {
      setRefreshing(false)
      refreshBusyRef.current = false
    }
  }, [pushToast, refreshData])

  const handleLeadSave = useCallback(
    async (lead: string | null) => {
      const slug = activeSlugRef.current
      if (!slug) {
        const message = '尚未选择项目。'
        pushToast('error', message)
        throw new Error(message)
      }
      try {
        const updated = await api.setProjectLead(slug, lead)
        if (activeSlugRef.current === updated.slug) {
          projectRequestRef.current += 1
          setProject(updated)
          setProjectError(null)
          setProjectLoading(false)
        }
        setProjects((previous) =>
          previous
            ? previous.map((item) => (item.slug === updated.slug ? updated : item))
            : previous,
        )
        const leadName = updated.lead
          ? findPlatform(platforms, updated.lead)?.name ?? updated.lead
          : null
        pushToast(
          'success',
          leadName ? `发起人已更新为「${leadName}」。` : '已清除项目发起人。',
        )
      } catch (error) {
        pushToast('error', `保存发起人失败：${getErrorMessage(error)}`)
        throw error
      }
    },
    [platforms, pushToast],
  )

  const handleCreatePlatform = useCallback(
    async (input: PlatformCreateInput) => {
      try {
        const created = await api.createPlatform(input)
        platformsRequestRef.current += 1
        setPlatformsError(null)
        setPlatforms((previous) => {
          const list = previous ?? []
          if (previous?.some((item) => item.id === created.id)) {
            return list.map((item) => (item.id === created.id ? created : item))
          }
          return [...list, created]
        })
        pushToast('success', `已添加平台「${created.name}」。`)
        void loadPlatforms()
        void loadSessions()
      } catch (error) {
        pushToast('error', `添加平台失败：${getErrorMessage(error)}`)
        throw error
      }
    },
    [loadPlatforms, loadSessions, pushToast],
  )

  const handleUpdatePlatform = useCallback(
    async (id: string, input: PlatformUpdateInput) => {
      try {
        const updated = await api.updatePlatform(id, input)
        platformsRequestRef.current += 1
        setPlatformsError(null)
        setPlatforms((previous) =>
          previous
            ? previous.map((item) => (item.id === updated.id ? updated : item))
            : previous,
        )
        pushToast(
          'success',
          input.enabled === true
            ? `已启用平台「${updated.name}」。`
            : input.enabled === false
              ? `已停用平台「${updated.name}」。`
              : `平台「${updated.name}」已更新。`,
        )
        void loadPlatforms()
      } catch (error) {
        pushToast('error', `更新平台失败：${getErrorMessage(error)}`)
        throw error
      }
    },
    [loadPlatforms, pushToast],
  )

  const handleDeletePlatform = useCallback(
    async (target: PlatformInfo) => {
      try {
        await api.deletePlatform(target.id)
        platformsRequestRef.current += 1
        setPlatformsError(null)
        setPlatforms((previous) =>
          previous ? previous.filter((item) => item.id !== target.id) : previous,
        )
        pushToast('success', `已删除平台实例「${target.name}」。`)
        void loadPlatforms()
        void loadProjects()
        void loadSessions()
        const slug = activeSlugRef.current
        if (slug) void loadProject(slug, { clear: false })
      } catch (error) {
        pushToast('error', `删除平台失败：${getErrorMessage(error)}`)
        throw error
      }
    },
    [loadPlatforms, loadProjects, loadProject, loadSessions, pushToast],
  )

  const handleOpenSession = useCallback(
    (next: SessionSelection) => {
      setSelection(next)
      navigate('sessions')
    },
    [navigate],
  )

  const handleSelectSession = useCallback((next: SessionSelection | null) => {
    setSelection(next)
  }, [])

  const syncIssue =
    platformsError || projectsError || sessionsError || projectError
      ? '部分数据刷新失败，当前展示上一次成功同步的数据。'
      : null

  const bootFailure =
    platforms === null &&
    projects === null &&
    sessions === null &&
    Boolean(platformsError || projectsError || sessionsError)
  const bootMessage =
    platformsError ?? projectsError ?? sessionsError ?? '请确认服务端正在运行。'

  const connectedPlatforms = platforms
    ? platforms.filter((item) => item.status === 'connected').length
    : 0

  const renderRoute = () => {
    if (route === 'sessions') {
      return (
        <SessionsPage
          platforms={platforms}
          sessions={sessions}
          sessionsError={sessionsError}
          selection={selection}
          onSelectSession={handleSelectSession}
          onRetry={refreshData}
          onToast={pushToast}
          hasMoreSessions={sessionsHasMore}
          loadingMoreSessions={sessionsLoadingMore}
          onLoadMore={loadMoreSessions}
        />
      )
    }
    if (route === 'projects') {
      return (
        <ProjectsPage
          projects={projects}
          projectsError={projectsError}
          activeSlug={activeSlug}
          project={project}
          projectLoading={projectLoading}
          projectError={projectError}
          platforms={platforms}
          onSelectProject={selectProject}
          onLeadSave={handleLeadSave}
          onRetry={refreshData}
        />
      )
    }
    if (route === 'platforms') {
      return (
        <PlatformsPage
          platforms={platforms}
          error={platformsError}
          onRetry={refreshData}
          onCreate={handleCreatePlatform}
          onUpdate={handleUpdatePlatform}
          onDelete={handleDeletePlatform}
        />
      )
    }
    return (
      <OverviewPage
        platforms={platforms}
        platformsError={platformsError}
        projects={projects}
        projectsError={projectsError}
        project={project}
        projectLoading={projectLoading}
        projectError={projectError}
        sessions={sessions}
        sessionsError={sessionsError}
        onNavigate={navigate}
        onOpenSession={handleOpenSession}
        onLeadSave={handleLeadSave}
        onRetry={refreshData}
      />
    )
  }

  return (
    <div className="app-shell">
      <a
        className="skip-link"
        href="#main-content"
        onClick={(event) => {
          event.preventDefault()
          const main = document.getElementById('main-content')
          main?.focus()
          main?.scrollIntoView({ block: 'start' })
        }}
      >
        跳到主要内容
      </a>

      <Sidebar
        route={route}
        open={navOpen}
        onClose={() => setNavOpen(false)}
        counts={{
          sessions: sessions?.length ?? null,
          projects: projects?.length ?? null,
          platforms: platforms?.length ?? null,
        }}
        platformStats={
          platforms ? { total: platforms.length, connected: connectedPlatforms } : null
        }
      />

      <div className="app-frame">
        <TopBar
          projects={projects}
          projectsError={projectsError}
          project={project}
          projectError={projectError}
          projectLoading={projectLoading}
          platforms={platforms}
          activeSlug={activeSlug}
          navOpen={navOpen}
          onOpenNav={() => setNavOpen(true)}
          onSelectProject={selectProject}
          onLeadSave={handleLeadSave}
          onRefresh={handleRefresh}
          refreshing={refreshing}
          lastUpdated={lastUpdated}
          syncIssue={syncIssue}
        />

        <main id="main-content" className="app-main" tabIndex={-1}>
          {bootFailure ? (
            <ConnectionFailure message={bootMessage} onRetry={refreshData} />
          ) : (
            renderRoute()
          )}
        </main>
      </div>

      <Toasts toasts={toasts} onDismiss={dismissToast} />
    </div>
  )
}
