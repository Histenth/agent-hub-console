import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  AgentHubDesktopApi,
  DesktopEventInput,
  DesktopPaneRole,
  DesktopPlatformId,
  DesktopTaskPatch,
  DesktopTaskState,
  DesktopWorkOrderInput,
  DesktopWorkOrderPatch,
  OpenWindowInfo,
} from '../../shared/desktop'
import { describeError } from './utils'
import type { AgentHubPlatformsApi, DesktopPlatformInfo, DesktopPlatformLaunchResult } from '../../shared/platforms'

export type ErrorReporter = (message: string) => void

export interface MutationResult {
  next: DesktopTaskState
  applied: boolean
}

export interface DesktopWorkspace {
  state: DesktopTaskState | null
  loading: boolean
  loadError: string | null
  windows: OpenWindowInfo[]
  windowsLoaded: boolean
  windowsLoading: boolean
  windowsError: string | null
  platforms: DesktopPlatformInfo[]
  platformsLoading: boolean
  platformsError: string | null
  launchingPlatform: DesktopPlatformId | null
  isPending: (key: string) => boolean
  retry: () => void
  refreshWindows: () => void
  refreshPlatforms: () => Promise<void>
  launchPlatform: (platformId: DesktopPlatformId) => Promise<DesktopPlatformLaunchResult | null>
  createTask: (input: { title: string; note?: string; budget?: import('../../shared/desktop').DesktopTaskBudget }) => Promise<string | null>
  updateTask: (taskId: string, patch: DesktopTaskPatch) => Promise<DesktopTaskState | null>
  deleteTask: (taskId: string) => Promise<DesktopTaskState | null>
  setActiveTask: (taskId: string | null) => Promise<DesktopTaskState | null>
  addPane: (taskId: string, windowId: string) => Promise<MutationResult | null>
  addSlot: (taskId: string, role: DesktopPaneRole) => Promise<MutationResult | null>
  attachWindow: (taskId: string, paneId: string, windowId: string) => Promise<MutationResult | null>
  resizePane: (taskId: string, paneId: string, width: number | null, height: number | null) => Promise<DesktopTaskState | null>
  detachPane: (taskId: string, paneId: string) => Promise<DesktopTaskState | null>
  removePane: (taskId: string, paneId: string) => Promise<DesktopTaskState | null>
  takeOverPane: (taskId: string, paneId: string, message?: string) => Promise<DesktopTaskState | null>
  resumePane: (taskId: string, paneId: string) => Promise<DesktopTaskState | null>
  logEvent: (taskId: string, input: DesktopEventInput) => Promise<DesktopTaskState | null>
  createWorkOrder: (taskId: string, input: DesktopWorkOrderInput) => Promise<DesktopTaskState | null>
  updateWorkOrder: (taskId: string, workOrderId: string, patch: DesktopWorkOrderPatch) => Promise<DesktopTaskState | null>
}

/**
 * Reads the task workspace exclusively through the Electron preload contract.
 * State only changes through getState()/mutation responses and the main
 * process' onStateChanged/onWindowsChanged broadcasts — there is no polling.
 */
export function useDesktopWorkspace(
  bridge: AgentHubDesktopApi | null,
  reportError: ErrorReporter,
  platformBridge: AgentHubPlatformsApi | null = null,
): DesktopWorkspace {
  const [state, setState] = useState<DesktopTaskState | null>(null)
  const [loading, setLoading] = useState<boolean>(Boolean(bridge))
  const [loadError, setLoadError] = useState<string | null>(null)
  const [windows, setWindows] = useState<OpenWindowInfo[]>([])
  const [windowsLoaded, setWindowsLoaded] = useState(false)
  const [windowsLoading, setWindowsLoading] = useState<boolean>(Boolean(bridge))
  const [windowsError, setWindowsError] = useState<string | null>(null)
  const [platforms, setPlatforms] = useState<DesktopPlatformInfo[]>([])
  const [platformsLoading, setPlatformsLoading] = useState<boolean>(Boolean(platformBridge))
  const [platformsError, setPlatformsError] = useState<string | null>(null)
  const [launchingPlatform, setLaunchingPlatform] = useState<DesktopPlatformId | null>(null)
  const [pending, setPending] = useState<Record<string, number>>({})

  const stateRef = useRef<DesktopTaskState | null>(null)
  const seqRef = useRef(0)
  const appliedSeqRef = useRef(0)
  const windowsSeqRef = useRef(0)
  const appliedWindowsSeqRef = useRef(0)
  const platformsSeqRef = useRef(0)

  const changePending = useCallback((key: string, delta: number) => {
    setPending(previous => {
      const count = (previous[key] ?? 0) + delta
      if (count <= 0) {
        if (!(key in previous)) return previous
        const next = { ...previous }
        delete next[key]
        return next
      }
      return { ...previous, [key]: count }
    })
  }, [])

  /**
   * Adopts a state snapshot. Mutation responses carry a sequence number so a
   * late response can never overwrite a snapshot that was adopted later.
   */
  const adopt = useCallback((next: DesktopTaskState, seq?: number): boolean => {
    if (seq !== undefined) {
      if (seq < appliedSeqRef.current) return false
      appliedSeqRef.current = seq
    }
    stateRef.current = next
    setState(next)
    setLoading(false)
    setLoadError(null)
    return true
  }, [])

  const fetchState = useCallback(async (): Promise<void> => {
    if (!bridge) return
    const seq = ++seqRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const next = await bridge.getState()
      if (!next || !Array.isArray(next.tasks)) {
        throw new Error('主进程返回了无效的任务状态')
      }
      adopt(next, seq)
    } catch (error) {
      const message = describeError(error, '无法读取任务状态')
      if (!stateRef.current) {
        setLoadError(message)
      } else {
        reportError(`同步任务状态失败：${message}`)
      }
    } finally {
      setLoading(false)
    }
  }, [bridge, adopt, reportError])

  const loadWindows = useCallback(
    async (mode: 'get' | 'refresh'): Promise<void> => {
      if (!bridge) return
      const seq = ++windowsSeqRef.current
      setWindowsLoading(true)
      if (mode === 'refresh') setWindowsError(null)
      try {
        const list = mode === 'refresh' ? await bridge.refreshWindows() : await bridge.getWindows()
        if (!Array.isArray(list)) throw new Error('主进程返回了无效的窗口列表')
        if (seq >= appliedWindowsSeqRef.current) {
          appliedWindowsSeqRef.current = seq
          setWindows(list)
          setWindowsLoaded(true)
          setWindowsError(null)
        }
      } catch (error) {
        const message = describeError(error, '无法读取窗口列表')
        if (seq >= appliedWindowsSeqRef.current) {
          setWindowsError(message)
          if (mode === 'refresh') reportError(`刷新窗口列表失败：${message}`)
        }
      } finally {
        if (seq === windowsSeqRef.current) setWindowsLoading(false)
      }
    },
    [bridge, reportError],
  )

  const loadPlatforms = useCallback(async (): Promise<void> => {
    if (!platformBridge) return
    const seq = ++platformsSeqRef.current
    setPlatformsLoading(true)
    try {
      const list = await platformBridge.getPlatforms()
      if (!Array.isArray(list)) throw new Error('主进程返回了无效的平台列表')
      if (seq === platformsSeqRef.current) {
        setPlatforms(list)
        setPlatformsError(null)
      }
    } catch (error) {
      if (seq === platformsSeqRef.current) {
        setPlatformsError(describeError(error, '无法读取平台列表'))
      }
    } finally {
      if (seq === platformsSeqRef.current) setPlatformsLoading(false)
    }
  }, [platformBridge])

  useEffect(() => {
    if (!bridge) {
      setLoading(false)
      setWindowsLoading(false)
      setPlatformsLoading(false)
      return
    }

    const subscribe = (label: string, attach: () => () => void): (() => void) => {
      try {
        const off = attach()
        return typeof off === 'function' ? off : () => {}
      } catch (error) {
        reportError(`订阅${label}失败：${describeError(error, '未知错误')}`)
        return () => {}
      }
    }

    const offState = subscribe('任务状态', () =>
      bridge.onStateChanged(next => {
        if (!next || !Array.isArray(next.tasks)) return
        // Event payloads are authoritative snapshots from the main process.
        adopt(next, seqRef.current)
      }),
    )

    const offWindows = subscribe('窗口列表', () =>
      bridge.onWindowsChanged(next => {
        if (!Array.isArray(next)) return
        // A broadcast is fresher than every read that was already in flight.
        appliedWindowsSeqRef.current = windowsSeqRef.current + 1
        setWindows(next)
        setWindowsLoaded(true)
        setWindowsError(null)
        setWindowsLoading(false)
        void loadPlatforms()
      }),
    )

    const offError = subscribe('主进程错误', () =>
      bridge.onError(message => {
        if (typeof message === 'string' && message.trim()) reportError(message.trim())
      }),
    )

    void fetchState()
    void loadWindows('get')
    void loadPlatforms()

    return () => {
      offState()
      offWindows()
      offError()
    }
  }, [bridge, platformBridge, adopt, reportError, fetchState, loadWindows, loadPlatforms])

  const runMutation = useCallback(
    async (
      key: string,
      action: (api: AgentHubDesktopApi) => Promise<DesktopTaskState>,
      label: string,
    ): Promise<MutationResult | null> => {
      if (!bridge) return null
      const seq = ++seqRef.current
      changePending(key, 1)
      try {
        const next = await action(bridge)
        if (!next || !Array.isArray(next.tasks)) {
          throw new Error('主进程返回了无效的任务状态')
        }
        const applied = adopt(next, seq)
        return { next, applied }
      } catch (error) {
        reportError(`${label}：${describeError(error, '操作未完成')}`)
        return null
      } finally {
        changePending(key, -1)
      }
    },
    [bridge, reportError, changePending, adopt],
  )

  const createTask = useCallback(
    async (input: { title: string; note?: string; budget?: import('../../shared/desktop').DesktopTaskBudget }): Promise<string | null> => {
      const previousIds = new Set((stateRef.current?.tasks ?? []).map(task => task.id))
      const result = await runMutation('task:create', api => api.createTask(input), '创建任务失败')
      if (!result) return null
      const created = result.next.tasks.find(task => !previousIds.has(task.id))
      if (!created) {
        reportError('创建任务失败：主进程返回的状态中没有新任务。')
        return null
      }
      if (result.next.activeTaskId !== created.id) {
        // Some hosts leave activation to the renderer; make the new task current.
        await runMutation('task:active', api => api.setActiveTask(created.id), '切换到新任务失败')
      }
      return created.id
    },
    [runMutation, reportError],
  )

  const updateTask = useCallback(
    async (taskId: string, patch: DesktopTaskPatch): Promise<DesktopTaskState | null> => {
      const result = await runMutation(
        `task:update:${taskId}`,
        api => api.updateTask(taskId, patch),
        '更新任务失败',
      )
      return result?.next ?? null
    },
    [runMutation],
  )

  const deleteTask = useCallback(
    async (taskId: string): Promise<DesktopTaskState | null> => {
      const result = await runMutation(
        `task:delete:${taskId}`,
        api => api.deleteTask(taskId),
        '删除任务失败',
      )
      return result?.next ?? null
    },
    [runMutation],
  )

  const setActiveTask = useCallback(
    async (taskId: string | null): Promise<DesktopTaskState | null> => {
      if ((stateRef.current?.activeTaskId ?? null) === taskId) return stateRef.current
      const result = await runMutation(
        'task:active',
        api => api.setActiveTask(taskId),
        '切换任务失败',
      )
      return result?.next ?? null
    },
    [runMutation],
  )

  const addPane = useCallback(
    (taskId: string, windowId: string): Promise<MutationResult | null> =>
      runMutation(
        `window:add:${windowId}`,
        api => api.addPane(taskId, windowId),
        '添加窗口失败',
      ),
    [runMutation],
  )

  const addSlot = useCallback(
    (taskId: string, role: DesktopPaneRole): Promise<MutationResult | null> =>
      runMutation(`slot:add:${role}`, api => api.addSlot(taskId, role), '新增窗格失败'),
    [runMutation],
  )

  const attachWindow = useCallback(
    (taskId: string, paneId: string, windowId: string): Promise<MutationResult | null> =>
      runMutation(
        `window:attach:${paneId}:${windowId}`,
        api => api.attachWindow(taskId, paneId, windowId),
        '接入平台窗口失败',
      ),
    [runMutation],
  )

  const resizePane = useCallback(
    async (taskId: string, paneId: string, width: number | null, height: number | null): Promise<DesktopTaskState | null> => {
      const result = await runMutation(
        `pane:resize:${paneId}`,
        api => api.resizePane(taskId, paneId, width, height),
        '调整容器尺寸失败',
      )
      return result?.next ?? null
    },
    [runMutation],
  )

  const detachPane = useCallback(
    async (taskId: string, paneId: string): Promise<DesktopTaskState | null> => {
      const result = await runMutation(
        `pane:detach:${paneId}`,
        api => api.detachPane(taskId, paneId),
        '移出窗口失败',
      )
      return result?.next ?? null
    },
    [runMutation],
  )

  const takeOverPane = useCallback(
    async (taskId: string, paneId: string, message?: string): Promise<DesktopTaskState | null> => {
      const result = await runMutation(
        `pane:takeover:${paneId}`,
        api => api.takeOverPane(taskId, paneId, message),
        '标记人工接管失败',
      )
      return result?.next ?? null
    },
    [runMutation],
  )

  const resumePane = useCallback(
    async (taskId: string, paneId: string): Promise<DesktopTaskState | null> => {
      const result = await runMutation(
        `pane:resume:${paneId}`,
        api => api.resumePane(taskId, paneId),
        '恢复协同失败',
      )
      return result?.next ?? null
    },
    [runMutation],
  )

  const logEvent = useCallback(
    async (taskId: string, input: DesktopEventInput): Promise<DesktopTaskState | null> => {
      const result = await runMutation(
        `task:event:${input.kind}`,
        api => api.logEvent(taskId, input),
        '记录产出失败',
      )
      return result?.next ?? null
    },
    [runMutation],
  )

  const createWorkOrder = useCallback(
    async (taskId: string, input: DesktopWorkOrderInput): Promise<DesktopTaskState | null> => {
      const result = await runMutation(
        'work-order:create',
        api => api.createWorkOrder(taskId, input),
        '创建工作单失败',
      )
      return result?.next ?? null
    },
    [runMutation],
  )

  const updateWorkOrder = useCallback(
    async (taskId: string, workOrderId: string, patch: DesktopWorkOrderPatch): Promise<DesktopTaskState | null> => {
      const result = await runMutation(
        `work-order:update:${workOrderId}`,
        api => api.updateWorkOrder(taskId, workOrderId, patch),
        '更新工作单失败',
      )
      return result?.next ?? null
    },
    [runMutation],
  )

  const removePane = useCallback(
    async (taskId: string, paneId: string): Promise<DesktopTaskState | null> => {
      const result = await runMutation(
        `pane:remove:${paneId}`,
        api => api.removePane(taskId, paneId),
        '移除窗口失败',
      )
      return result?.next ?? null
    },
    [runMutation],
  )

  const refreshWindows = useCallback(() => {
    void loadWindows('refresh')
    void loadPlatforms()
  }, [loadWindows, loadPlatforms])

  const launchPlatform = useCallback(async (platformId: DesktopPlatformId): Promise<DesktopPlatformLaunchResult | null> => {
    if (!platformBridge) return null
    setLaunchingPlatform(platformId)
    try {
      const result = await platformBridge.launchPlatform(platformId)
      void loadPlatforms()
      return result
    } catch (error) {
      reportError('启动平台失败：' + describeError(error, '操作未完成'))
      return null
    } finally {
      setLaunchingPlatform(null)
    }
  }, [platformBridge, loadPlatforms, reportError])

  const retry = useCallback(() => {
    setLoadError(null)
    void fetchState()
    void loadWindows('get')
    void loadPlatforms()
  }, [fetchState, loadWindows, loadPlatforms])

  const isPending = useCallback((key: string) => (pending[key] ?? 0) > 0, [pending])

  return {
    state,
    loading,
    loadError,
    windows,
    windowsLoaded,
    windowsLoading,
    windowsError,
    platforms,
    platformsLoading,
    platformsError,
    launchingPlatform,
    isPending,
    retry,
    refreshWindows,
    refreshPlatforms: loadPlatforms,
    launchPlatform,
    createTask,
    updateTask,
    deleteTask,
    setActiveTask,
    addPane,
    addSlot,
    attachWindow,
    resizePane,
    detachPane,
    removePane,
    takeOverPane,
    resumePane,
    logEvent,
    createWorkOrder,
    updateWorkOrder,
  }
}
