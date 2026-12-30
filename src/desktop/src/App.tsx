import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DesktopPlatformId, DesktopProjectConfig, DesktopProjectLibraryResult, DesktopProjectTasksResult, DesktopSkillOption, DesktopTaskBudget, DesktopTaskPane, DesktopTaskStatus, DesktopWorkOrderInput, DesktopWorkOrderStatus } from '../../shared/desktop'
import { useDesktopWorkspace } from './useDesktopWorkspace'
import { usePlatformMirror } from './usePlatformMirror'
import { useToasts } from './useToasts'
import { describeError } from './utils'
import { LoadErrorScreen, LoadingScreen, NoHostScreen } from './components/StatusScreens'
import { Modal } from './components/Modal'
import { DetachPaneDialog } from './components/DetachPaneDialog'
import { ProjectSetupGate } from './components/ProjectSetupGate'
import { ProjectCreateDialog } from './components/ProjectCreateDialog'
import { ProjectSettingsDialog } from './components/ProjectSettingsDialog'
import { RecordTaskDialog } from './components/RecordTaskDialog'
import { OutputDialog } from './components/OutputDialog'
import { SidePanel } from './components/SidePanel'
import type { PendingTarget, SideTab } from './components/SidePanel'
import { TaskCanvas } from './components/TaskCanvas'
import { TaskDialog } from './components/TaskDialog'
import { UsageDialog } from './components/UsageDialog'
import { WorkOrderDialog } from './components/WorkOrderDialog'
import { Toasts } from './components/Toasts'
import { TopBar } from './components/TopBar'
import { MvpWorkbench } from './components/MvpWorkbench'
import { buildHandoff } from './handoff'

type DialogState =
  | { kind: 'project-settings' }
  | { kind: 'create-project' }
  | { kind: 'record-task' }
  | { kind: 'edit-task'; taskId: string }
  | { kind: 'delete-task'; taskId: string }
  | { kind: 'output'; taskId: string }
  | { kind: 'work-order'; taskId: string }
  | { kind: 'detach-pane'; taskId: string; paneId: string }
  | { kind: 'usage'; taskId: string }
  | null

function LegacyApp() {
  const bridge = useMemo(
    () => (typeof window === 'undefined' ? null : window.agenthubDesktop ?? null),
    [],
  )
  const platformBridge = useMemo(
    () => (typeof window === 'undefined' ? null : window.agenthubPlatforms ?? null),
    [],
  )
  const { toasts, push, dismiss } = useToasts()
  const reportError = useCallback((message: string) => push(message, 'error'), [push])
  const ws = useDesktopWorkspace(bridge, reportError, platformBridge)
  const { state, windows, loading, loadError, windowsLoading, windowsError } = ws

  const [leftTab, setLeftTab] = useState<SideTab>('progress')
  const [projectTasks, setProjectTasks] = useState<DesktopProjectTasksResult | null>(null)
  const [projectTasksLoading, setProjectTasksLoading] = useState(false)
  const [projectTasksError, setProjectTasksError] = useState<string | null>(null)
  const [pendingTarget, setPendingTarget] = useState<PendingTarget | null>(null)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [zoom, setZoom] = useState(1)
  const [draggingWindowId, setDraggingWindowId] = useState<string | null>(null)
  const [busyWindowId, setBusyWindowId] = useState<string | null>(null)
  const [dialog, setDialog] = useState<DialogState>(null)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [projectLibrary, setProjectLibrary] = useState<DesktopProjectLibraryResult | null>(null)
  const [projectConfig, setProjectConfig] = useState<DesktopProjectConfig | null>(null)
  const [projectSetupLoading, setProjectSetupLoading] = useState(true)
  const [projectSetupError, setProjectSetupError] = useState<string | null>(null)
  const [projectSwitching, setProjectSwitching] = useState(false)
  const [taskSkills, setTaskSkills] = useState<DesktopSkillOption[]>([])

  const loadProjectTasks = useCallback(async () => {
    if (!bridge || typeof bridge.getProjectTasks !== 'function') return
    setProjectTasksLoading(true)
    try {
      const result = await bridge.getProjectTasks()
      setProjectTasks(result)
      setProjectTasksError(result.available ? result.error : (result.error || '未配置项目任务目录'))
    } catch (error) {
      setProjectTasksError(describeError(error, '读取项目任务失败'))
    } finally {
      setProjectTasksLoading(false)
    }
  }, [bridge])

  useEffect(() => {
    void loadProjectTasks()
  }, [loadProjectTasks])

  const supportsProjectSetup = Boolean(bridge && typeof bridge.getProjects === 'function' && typeof bridge.getProjectConfig === 'function')
  const loadProjectSetup = useCallback(async () => {
    if (!supportsProjectSetup || !bridge) { setProjectSetupLoading(false); return }
    setProjectSetupLoading(true)
    try {
      const library = await bridge.getProjects()
      setProjectLibrary(library)
      const project = library.projects.find(item => item.current) || null
      if (!project) {
        setProjectConfig(null)
        setProjectSetupError(library.available ? '当前没有选择 AgentHub 项目' : (library.error || '未找到 AgentHub 项目库'))
        return
      }
      const result = await bridge.getProjectConfig(project.id)
      if (!result.ok || !result.config) {
        setProjectConfig(null)
        setProjectSetupError(result.error || '无法读取项目配置')
        return
      }
      setProjectConfig(result.config)
      setProjectSetupError(null)
      if (typeof bridge.listTaskSkills === 'function') {
        try {
          const skillResult = await bridge.listTaskSkills(project.id)
          setTaskSkills(skillResult.ok && skillResult.skills ? skillResult.skills : [])
        } catch {
          setTaskSkills([])
        }
      } else setTaskSkills([])
    } catch (error) {
      setProjectConfig(null)
      setProjectSetupError(describeError(error, '读取项目配置失败'))
    } finally {
      setProjectSetupLoading(false)
    }
  }, [bridge, supportsProjectSetup])

  useEffect(() => {
    void loadProjectSetup()
  }, [loadProjectSetup])

  const activateProject = useCallback(async (projectId: string): Promise<boolean> => {
    if (!bridge || typeof bridge.setActiveProject !== 'function') return false
    setProjectSwitching(true)
    try {
      const result = await bridge.setActiveProject(projectId)
      if (!result.ok) throw new Error(result.error || '切换项目失败')
      setProjectConfig(null)
      await Promise.all([loadProjectSetup(), loadProjectTasks()])
      ws.retry()
      return true
    } catch (error) {
      reportError(describeError(error, '切换项目失败'))
      return false
    } finally {
      setProjectSwitching(false)
    }
  }, [bridge, loadProjectSetup, loadProjectTasks, reportError, ws])

  const handleSwitchProject = useCallback(async (projectId: string) => {
    if (!projectId || projectId === projectLibrary?.currentProjectId) return
    await activateProject(projectId)
  }, [activateProject, projectLibrary?.currentProjectId])

  const handleCreateProject = useCallback(async (input: { name: string; description: string }) => {
    if (!bridge || dialogBusy) return
    setDialogBusy(true)
    try {
      const created = await bridge.createProject(input)
      if (!created.ok || !created.project) throw new Error(created.error || '创建项目失败')
      const switched = await activateProject(created.project.id)
      if (!switched) return
      setDialog(null)
      push('项目已创建，先配置平台连接和平台编组。', 'success')
    } catch (error) {
      reportError(describeError(error, '创建项目失败'))
    } finally {
      setDialogBusy(false)
    }
  }, [activateProject, bridge, dialogBusy, push, reportError])

  const handleSideTabChange = useCallback((tab: SideTab) => {
    setLeftTab(tab)
    if (tab === 'projects') void loadProjectTasks()
  }, [loadProjectTasks])

  const [panesHidden, setPanesHidden] = useState(false)
  const hideReasonsRef = useRef<Set<string>>(new Set())

  const setHideReason = useCallback(
    (reason: string, hide: boolean) => {
      if (!bridge) return
      const reasons = hideReasonsRef.current
      const before = reasons.size > 0
      if (hide) reasons.add(reason)
      else reasons.delete(reason)
      const now = reasons.size > 0
      if (before === now) return
      setPanesHidden(now)
      try {
        bridge.setPanesHidden(now)
      } catch (error) {
        reportError('切换原生窗口显示状态失败：' + describeError(error, '未知错误'))
      }
    },
    [bridge, reportError],
  )

  const activeTask = useMemo(() => {
    if (!state?.activeTaskId) return null
    return state.tasks.find(task => task.id === state.activeTaskId) ?? null
  }, [state])
  const activeTaskId = activeTask?.id ?? null
  const onlineWindowIds = useMemo(() => new Set(windows.map(info => info.windowId)), [windows])
  const workbuddyAutomationReady = ws.platforms.some(platform => platform.platformId === 'workbuddy' && platform.automationReady)
  const conversationPaneIds = useMemo(() => new Set(
    (activeTask?.panes ?? [])
      .filter(pane => {
        if (!pane.windowId || !onlineWindowIds.has(pane.windowId)) return false
        if (pane.platformId === 'workbuddy') return workbuddyAutomationReady
        return pane.platformId === 'dsh' || pane.platformId === 'codex'
      })
      .map(pane => pane.id),
  ), [activeTask, onlineWindowIds, workbuddyAutomationReady])
  const mirror = usePlatformMirror({
    bridge: platformBridge,
    panes: activeTask?.panes ?? [],
    onlineWindowIds,
    platforms: ws.platforms,
    reportError,
  })


  // Keep a first task selected when legacy data has no active id.
  useEffect(() => {
    if (state && !state.activeTaskId && state.tasks.length > 0) {
      void ws.setActiveTask(state.tasks[0].id)
    }
  }, [state, ws.setActiveTask])

  // Temporary migration for the old auto-created placeholder. It is not a
  // project task; once the project has a valid group, the single legacy
  // workspace is labelled with the project name instead of "新任务".
  useEffect(() => {
    if (!state || state.tasks.length !== 1) return
    const task = state.tasks[0]
    if (task.title !== '新任务') return
    const group = projectConfig?.platformGroups.find(item => item.id === projectConfig.currentGroupId)
    if (!group || !projectConfig?.platformConnections.some(item => item.id === group.mainConnectionId)) return
    const projectTitle = projectLibrary?.projects.find(item => item.current)?.title
    if (!projectTitle || projectTitle === '新任务') return
    void ws.updateTask(task.id, { title: projectTitle })
  }, [state, projectConfig, projectLibrary, ws.updateTask])

  useEffect(() => {
    setPendingTarget(null)
    setLeftTab('progress')
    setPan({ x: 0, y: 0 })
    setZoom(1)
    setDraggingWindowId(null)
  }, [activeTaskId])

  useEffect(() => {
    if (leftTab === 'platforms' && activeTaskId) {
      void ws.refreshWindows()
      void ws.refreshPlatforms()
    }
  }, [leftTab, activeTaskId, ws.refreshWindows, ws.refreshPlatforms])

  useEffect(() => {
    const open = dialog !== null
    if (!open) return
    setHideReason('dialog', true)
    return () => setHideReason('dialog', false)
  }, [dialog !== null, setHideReason])

  useEffect(() => {
    if (!draggingWindowId) return
    setHideReason('window-drag', true)
    return () => setHideReason('window-drag', false)
  }, [draggingWindowId, setHideReason])

  useEffect(() => {
    if (!draggingWindowId) return
    const finish = () => setDraggingWindowId(null)
    window.addEventListener('dragend', finish, true)
    window.addEventListener('drop', finish, true)
    return () => {
      window.removeEventListener('dragend', finish, true)
      window.removeEventListener('drop', finish, true)
    }
  }, [draggingWindowId])

  useEffect(() => {
    if (!pendingTarget || !activeTask) return
    if (!activeTask.panes.some(pane => pane.id === pendingTarget.paneId)) setPendingTarget(null)
  }, [activeTask, pendingTarget])

  const attachToPane = useCallback(
    async (paneId: string, windowId: string): Promise<boolean> => {
      if (!activeTask) return false
      setBusyWindowId(windowId)
      try {
        const result = await ws.attachWindow(activeTask.id, paneId, windowId)
        if (!result) return false
        setPendingTarget(null)
        return true
      } finally {
        setBusyWindowId(null)
      }
    },
    [activeTask, ws.attachWindow],
  )

  const attachSmart = useCallback(
    async (windowId: string): Promise<boolean> => {
      if (!activeTask) return false
      const emptyMain = activeTask.panes.find(pane => pane.role === 'main' && !pane.windowId)
      if (emptyMain) return attachToPane(emptyMain.id, windowId)
      const emptyWorker = activeTask.panes.find(pane => pane.role === 'worker' && !pane.windowId)
      if (emptyWorker) return attachToPane(emptyWorker.id, windowId)

      const beforeIds = new Set(activeTask.panes.map(pane => pane.id))
      setBusyWindowId(windowId)
      try {
        const result = await ws.addSlot(activeTask.id, 'worker')
        if (!result) return false
        const nextTask = result.next.tasks.find(task => task.id === activeTask.id)
        const created = nextTask?.panes.find(pane => pane.role === 'worker' && !pane.windowId && !beforeIds.has(pane.id))
        if (!created) return false
        const attached = await ws.attachWindow(activeTask.id, created.id, windowId)
        if (!attached) return false
        setPendingTarget(null)
        return true
      } finally {
        setBusyWindowId(null)
      }
    },
    [activeTask, attachToPane, ws.addSlot, ws.attachWindow],
  )

  const handlePickWindow = useCallback(
    (windowId: string) => {
      if (pendingTarget) void attachToPane(pendingTarget.paneId, windowId)
      else void attachSmart(windowId)
    },
    [attachSmart, attachToPane, pendingTarget],
  )

  const handleAttachNewWorker = useCallback(
    async (windowId: string) => {
      if (!activeTask) return
      const beforeIds = new Set(activeTask.panes.map(pane => pane.id))
      setBusyWindowId(windowId)
      try {
        const result = await ws.addSlot(activeTask.id, 'worker')
        if (!result) return
        const nextTask = result.next.tasks.find(task => task.id === activeTask.id)
        const created = nextTask?.panes.find(pane => pane.role === 'worker' && !pane.windowId && !beforeIds.has(pane.id))
        if (created) await ws.attachWindow(activeTask.id, created.id, windowId)
      } finally {
        setBusyWindowId(null)
      }
    },
    [activeTask, ws.addSlot, ws.attachWindow],
  )

  const handleOpenTarget = useCallback((pane: DesktopTaskPane) => {
    const base = pane.role === 'main' ? '主 Agent' : '执行者'
    setPendingTarget({
      paneId: pane.id,
      label: base + ' · ' + (pane.windowId ? '重新接入平台窗口' : pane.role === 'main' ? '接入主平台' : '接入平台窗口'),
    })
    setLeftTab('platforms')
  }, [])

  const handleAddWorker = useCallback(() => {
    if (!activeTask) return
    void ws.addSlot(activeTask.id, 'worker')
  }, [activeTask, ws.addSlot])

  const handleRemovePane = useCallback(
    (paneId: string) => {
      if (!activeTask) return
      if (pendingTarget?.paneId === paneId) setPendingTarget(null)
      void ws.removePane(activeTask.id, paneId)
    },
    [activeTask, pendingTarget, ws.removePane],
  )

  const handleRequestDetach = useCallback((paneId: string) => {
    if (!activeTask) return
    setDialog({ kind: 'detach-pane', taskId: activeTask.id, paneId })
  }, [activeTask])

  const handleTakeOver = useCallback(
    (paneId: string) => {
      if (!activeTask) return
      void ws.takeOverPane(activeTask.id, paneId, '人工接管该窗格，旧工作单需要重新确认。')
    },
    [activeTask, ws.takeOverPane],
  )

  const handleResume = useCallback(
    (paneId: string) => {
      if (!activeTask) return
      void ws.resumePane(activeTask.id, paneId)
    },
    [activeTask, ws.resumePane],
  )

  const openEditTask = useCallback(() => {
    if (activeTask) setDialog({ kind: 'edit-task', taskId: activeTask.id })
  }, [activeTask])
  const openDeleteTask = useCallback(() => {
    if (activeTask) setDialog({ kind: 'delete-task', taskId: activeTask.id })
  }, [activeTask])
  const openOutput = useCallback(() => {
    if (activeTask) setDialog({ kind: 'output', taskId: activeTask.id })
  }, [activeTask])
  const openWorkOrder = useCallback(() => {
    if (activeTask) setDialog({ kind: 'work-order', taskId: activeTask.id })
  }, [activeTask])
  const openUsage = useCallback(() => {
    if (activeTask) setDialog({ kind: 'usage', taskId: activeTask.id })
  }, [activeTask])

  const switchTask = useCallback(
    (taskId: string) => {
      void ws.setActiveTask(taskId)
    },
    [ws.setActiveTask],
  )

  const updateStatus = useCallback(
    (status: DesktopTaskStatus) => {
      if (!activeTask) return
      void ws.updateTask(activeTask.id, { status })
    },
    [activeTask, ws.updateTask],
  )

  const handleCreateWorkOrder = async (input: DesktopWorkOrderInput) => {
    if (!dialogTask || dialogBusy) return
    setDialogBusy(true)
    try {
      const next = await ws.createWorkOrder(dialogTask.id, input)
      if (next) setDialog(null)
    } finally {
      setDialogBusy(false)
    }
  }

  const handleUpdateWorkOrderStatus = useCallback(
    (workOrderId: string, status: DesktopWorkOrderStatus) => {
      if (!activeTask) return
      void ws.updateWorkOrder(activeTask.id, workOrderId, { status })
    },
    [activeTask, ws.updateWorkOrder],
  )

  const handleCopyHandoff = useCallback(async () => {
    if (!activeTask || !bridge) return
    try {
      await bridge.copyText(buildHandoff(activeTask, onlineWindowIds))
      push('交接包已复制。在新对话里粘贴它即可继续当前任务。', 'success')
    } catch (error) {
      reportError('复制交接包失败：' + describeError(error, '未知错误'))
    }
  }, [activeTask, bridge, onlineWindowIds, push, reportError])

  const adjustZoom = useCallback((delta: number) => {
    setZoom(current => Math.min(2, Math.max(0.5, Math.round((current + delta) * 100) / 100)))
  }, [])
  const resetZoom = useCallback(() => setZoom(1), [])
  const resetStage = useCallback(() => {
    setPan({ x: 0, y: 0 })
    setZoom(1)
  }, [])

  const handleResizePane = useCallback(async (paneId: string, width: number | null, height: number | null) => {
    if (!activeTaskId) return null
    return ws.resizePane(activeTaskId, paneId, width, height)
  }, [activeTaskId, ws.resizePane])

  const handleLaunchPlatform = useCallback(async (platformId: DesktopPlatformId) => {
    const result = await ws.launchPlatform(platformId)
    if (result?.message) {
      push(result.message, result.launched || result.automationReady ? 'success' : 'error')
    }
  }, [ws, push])

  const handleStartWindowDrag = useCallback((windowId: string) => {
    setDraggingWindowId(windowId)
  }, [])

  const handleEndWindowDrag = useCallback(() => {
    setDraggingWindowId(null)
  }, [])

  const dialogTask = dialog && 'taskId' in dialog
    ? state?.tasks.find(task => task.id === dialog.taskId) ?? null
    : null
  const detachTarget = dialog?.kind === 'detach-pane' && dialogTask
    ? dialogTask.panes.find(pane => pane.id === dialog.paneId) ?? null
    : null

  if (!bridge) {
    return <NoHostScreen />
  }

  if (!state) {
    if (loading) return <LoadingScreen />
    return <LoadErrorScreen message={loadError ?? '无法读取任务状态'} onRetry={ws.retry} />
  }

  const currentProject = projectLibrary?.projects.find(item => item.current) || null
  const currentGroup = projectConfig?.platformGroups.find(item => item.id === projectConfig.currentGroupId) || null
  const currentMainConnection = currentGroup && projectConfig
    ? projectConfig.platformConnections.find(item => item.id === currentGroup.mainConnectionId) || null
    : null
  const projectConfigured = Boolean(currentGroup && currentMainConnection)
  const showProjectSetup = supportsProjectSetup && !projectConfigured
  const projectTitleForBar = currentProject?.title || projectTasks?.projectTitle || (projectTasksLoading ? '读取项目…' : '')
  const workspaceMainPane = activeTask?.panes.find(pane => pane.role === 'main') || null
  const canRecordTask = Boolean(currentGroup && currentMainConnection && currentMainConnection.enabled !== false && workspaceMainPane && workspaceMainPane.platformId === currentMainConnection.platformId)

  const closeDialog = () => {
    if (!dialogBusy) setDialog(null)
  }

  const handleEditTask = async (input: { title: string; note: string; status?: DesktopTaskStatus; budget?: DesktopTaskBudget }) => {
    if (!dialogTask || dialogBusy) return
    setDialogBusy(true)
    try {
      const next = await ws.updateTask(dialogTask.id, input)
      if (next) setDialog(null)
    } finally {
      setDialogBusy(false)
    }
  }

  const handleSubmitUsage = async (input: { tokens: number | null; cost: number | null; currency: string | null; note: string }) => {
    if (!dialogTask || dialogBusy) return
    setDialogBusy(true)
    try {
      const next = await ws.logEvent(dialogTask.id, {
        kind: 'usage',
        text: input.note || '记录了平台用量。',
        tokens: input.tokens ?? undefined,
        cost: input.cost ?? undefined,
        currency: input.currency ?? undefined,
      })
      if (next) setDialog(null)
    } finally {
      setDialogBusy(false)
    }
  }

  const handleSubmitOutput = async (text: string, paneId: string | null) => {
    if (!dialogTask || dialogBusy) return
    setDialogBusy(true)
    try {
      const next = await ws.logEvent(dialogTask.id, {
        kind: 'output',
        text,
        paneId: paneId ?? undefined,
      })
      if (next) setDialog(null)
    } finally {
      setDialogBusy(false)
    }
  }

  const handleConfirmDetach = async () => {
    if (!dialog || dialog.kind !== 'detach-pane' || !detachTarget || dialogBusy) return
    setDialogBusy(true)
    try {
      const next = await ws.detachPane(dialog.taskId, dialog.paneId)
      if (next) {
        if (pendingTarget?.paneId === dialog.paneId) setPendingTarget(null)
        push('已移出到桌面，窗格和断点保留。', 'success')
        setDialog(null)
      }
    } finally {
      setDialogBusy(false)
    }
  }

  const handleConfirmDelete = async () => {
    if (!dialog || dialog.kind !== 'delete-task' || dialogBusy) return
    setDialogBusy(true)
    try {
      const next = await ws.deleteTask(dialog.taskId)
      if (next) setDialog(null)
    } finally {
      setDialogBusy(false)
    }
  }

  const handleRecordTask = async (input: { requestId: string; title: string; description: string; skills: string[] }) => {
    if (!bridge || !currentProject || !activeTask || dialogBusy) return
    setDialogBusy(true)
    try {
      const result = await bridge.recordTask(currentProject.id, { ...input, workspaceId: activeTask.id })
      if (!result.ok || !result.taskId) throw new Error(result.error || '记录任务失败')
      setDialog(null)
      setLeftTab('projects')
      await loadProjectTasks()
      push(result.alreadyRecorded ? '任务 ' + result.taskId + ' 已存在。' : '已创建 ' + result.taskId + ' 及任务工作目录。', 'success')
    } catch (error) {
      reportError(describeError(error, '记录任务失败'))
    } finally {
      setDialogBusy(false)
    }
  }

  return (
    <div className="app">
      <TopBar
        activeTask={showProjectSetup ? null : activeTask}
        platformTabOpen={leftTab === 'platforms'}
        projectTitle={projectTitleForBar || undefined}
        projects={projectLibrary?.projects || []}
        currentProjectId={projectLibrary?.currentProjectId || null}
        projectSwitcherBusy={projectSwitching || dialogBusy}
        onSwitchProject={(projectId) => { void handleSwitchProject(projectId) }}
        onCreateProject={() => setDialog({ kind: 'create-project' })}
        onRecordTask={canRecordTask ? () => setDialog({ kind: 'record-task' }) : undefined}
        onShowPlatforms={() => setLeftTab('platforms')}
        onOpenProjectSettings={currentProject ? () => setDialog({ kind: 'project-settings' }) : undefined}
      />

      {showProjectSetup ? (
        <ProjectSetupGate
          projectTitle={currentProject?.title || projectTasks?.projectTitle || ''}
          projectId={currentProject?.id || projectTasks?.projectId || ''}
          projectRoot={currentProject?.root}
          loading={projectSetupLoading}
          error={projectSetupError}
          platformConnectionCount={projectConfig?.platformConnections.length || 0}
          groupCount={projectConfig?.platformGroups.length || 0}
          onOpenSettings={() => { if (currentProject) setDialog({ kind: 'project-settings' }) }}
          onRetry={() => { void loadProjectSetup() }}
        />
      ) : activeTask ? (
        <div className="app-body">
          <SidePanel
            task={activeTask}
            tasks={state.tasks}
            windows={windows}
            onlineWindowIds={onlineWindowIds}
            windowsLoading={windowsLoading}
            windowsError={windowsError}
            platforms={ws.platforms}
            platformsLoading={ws.platformsLoading}
            platformsError={ws.platformsError}
            launchingPlatform={ws.launchingPlatform}
            activeTab={leftTab}
            projectTasks={projectTasks}
            projectTasksLoading={projectTasksLoading}
            projectTasksError={projectTasksError}
            pendingTarget={pendingTarget}
            draggingWindowId={draggingWindowId}
            busyWindowId={busyWindowId}
            onTabChange={handleSideTabChange}
            onCancelTarget={() => setPendingTarget(null)}
            onPickWindow={handlePickWindow}
            onRefreshWindows={ws.refreshWindows}
            onLaunchPlatform={(platformId) => { void handleLaunchPlatform(platformId) }}
            onWindowDragStart={handleStartWindowDrag}
            onWindowDragEnd={handleEndWindowDrag}
            onSwitchTask={switchTask}
            onEditTask={openEditTask}
            onDeleteTask={openDeleteTask}
            onUpdateStatus={updateStatus}
            onRecordOutput={openOutput}
            onAddWorker={handleAddWorker}
            onCreateWorkOrder={openWorkOrder}
            onUpdateWorkOrderStatus={handleUpdateWorkOrderStatus}
            onCopyHandoff={() => { void handleCopyHandoff() }}
            onRecordUsage={openUsage}
            onRefreshProjectTasks={() => { void loadProjectTasks() }}
          />

          <TaskCanvas
            key={activeTask.id}
            bridge={bridge}
            platformBridge={platformBridge}
            conversationPaneIds={conversationPaneIds}
            task={activeTask}
            windows={windows}
            panesHidden={panesHidden}
            pendingTarget={pendingTarget}
            draggingWindowId={draggingWindowId}
            pan={pan}
            zoom={zoom}
            onPanChange={setPan}
            onZoomStep={adjustZoom}
            mirroredPaneIds={mirror.mirroredPaneIds}
            mirrorFrames={mirror.frames}
            mirrorCursors={mirror.cursors}
            mirrorEligiblePaneIds={mirror.eligiblePaneIds}
            nativeViewPaneIds={mirror.nativeViewPaneIds}
            onShowNativePane={(paneId) => mirror.setPaneNativeView(paneId, true)}
            onShowMirrorPane={(paneId) => mirror.setPaneNativeView(paneId, false)}
            onMirrorInput={mirror.sendInput}
            onMirrorResize={mirror.resizeMirror}
            onRequestDetach={handleRequestDetach}
            onResizePane={handleResizePane}
            onOpenTarget={handleOpenTarget}
            onAttachWindow={(paneId, windowId) => { void attachToPane(paneId, windowId) }}
            onAttachNewWorker={(windowId) => { void handleAttachNewWorker(windowId) }}
            onAddWorker={handleAddWorker}
            onRemovePane={handleRemovePane}
            onTakeOver={handleTakeOver}
            onResume={handleResume}
            onReportError={reportError}
          />
        </div>
      ) : (
        <div className="app-body app-body--preparing">
          <div className="preparing-note">项目已配置。主 Agent 发起任务后，项目任务会出现在这里。</div>
        </div>
      )}

      {dialog?.kind === 'record-task' && activeTask && currentProject && currentGroup && currentMainConnection && workspaceMainPane ? (
        <RecordTaskDialog
          projectTitle={currentProject.title}
          workspaceTitle={activeTask.title}
          groupName={currentGroup.name}
          mainPlatformName={currentMainConnection.displayName || currentMainConnection.platformName}
          mainSessionId={workspaceMainPane.sessionId || null}
          initialTitle={activeTask.title !== '新任务' && activeTask.title !== currentProject.title ? activeTask.title : ''}
          initialDescription={activeTask.note || ''}
          skills={taskSkills}
          busy={dialogBusy}
          onCancel={closeDialog}
          onSubmit={handleRecordTask}
        />
      ) : null}

      {dialog?.kind === 'create-project' ? (
        <ProjectCreateDialog
          busy={dialogBusy}
          onCancel={closeDialog}
          onSubmit={handleCreateProject}
        />
      ) : null}

      {dialog?.kind === 'project-settings' && currentProject ? (
        <ProjectSettingsDialog
          open
          projectId={currentProject.id}
          projectTitle={currentProject.title}
          platforms={ws.platforms}
          windows={windows}
          bridge={bridge}
          onClose={closeDialog}
          onSaved={(config) => { setProjectConfig(config); setProjectSetupError(null) }}
        />
      ) : null}

      {dialog?.kind === 'edit-task' && dialogTask ? (
        <TaskDialog
          mode="edit"
          task={dialogTask}
          busy={dialogBusy}
          onCancel={closeDialog}
          onSubmit={handleEditTask}
        />
      ) : null}

      {dialog?.kind === 'output' && dialogTask ? (
        <OutputDialog
          task={dialogTask}
          busy={dialogBusy}
          onCancel={closeDialog}
          onSubmit={handleSubmitOutput}
        />
      ) : null}

      {dialog?.kind === 'usage' && dialogTask ? (
        <UsageDialog
          busy={dialogBusy}
          onCancel={closeDialog}
          onSubmit={handleSubmitUsage}
        />
      ) : null}

      {dialog?.kind === 'work-order' && dialogTask ? (
        <WorkOrderDialog
          task={dialogTask}
          busy={dialogBusy}
          onCancel={closeDialog}
          onSubmit={handleCreateWorkOrder}
        />
      ) : null}

      {dialog?.kind === 'detach-pane' && dialogTask && detachTarget ? (
        <DetachPaneDialog
          task={dialogTask}
          pane={detachTarget}
          busy={dialogBusy}
          onCancel={closeDialog}
          onConfirm={() => { void handleConfirmDetach() }}
        />
      ) : null}

      {dialog?.kind === 'delete-task' && dialogTask ? (
        <Modal
          title="删除这个任务？"
          eyebrow="删除任务"
          onClose={closeDialog}
          footer={
            <>
              <button type="button" className="btn btn-ghost" onClick={closeDialog} disabled={dialogBusy}>取消</button>
              <button type="button" className="btn btn-danger" onClick={handleConfirmDelete} disabled={dialogBusy}>
                {dialogBusy ? '删除中…' : '删除任务'}
              </button>
            </>
          }
        >
          <p className="form-hint">
            任务「{dialogTask.title}」会从工作台移除，包含 {dialogTask.panes.filter(pane => pane.windowId).length} 个已接入窗口。
            原平台窗口会恢复原位，不会被关闭；任务时间线也会一并删除。
          </p>
        </Modal>
      ) : null}

      <Toasts toasts={toasts} onDismiss={dismiss} placement="screen" />
    </div>
  )
}

export default function App() {
return <MvpWorkbench />
}
