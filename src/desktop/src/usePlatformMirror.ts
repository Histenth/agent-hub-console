import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DesktopTaskPane } from '../../shared/desktop'
import type {
  AgentHubPlatformsApi,
  DesktopMirrorCursor,
  DesktopMirrorFrame,
  DesktopMirrorInput,
  DesktopPlatformInfo,
} from '../../shared/platforms'

interface Options {
  bridge: AgentHubPlatformsApi | null
  panes: DesktopTaskPane[]
  onlineWindowIds: Set<string>
  platforms: DesktopPlatformInfo[]
  reportError: (message: string) => void
}

export interface PlatformMirrorState {
  frames: Record<string, DesktopMirrorFrame>
  cursors: Record<string, string>
  mirroredPaneIds: Set<string>
  nativeViewPaneIds: Set<string>
  eligiblePaneIds: Set<string>
  setPaneNativeView: (paneId: string, nativeView: boolean) => void
  sendInput: (paneId: string, input: DesktopMirrorInput) => void
  resizeMirror: (paneId: string, width: number, height: number) => void
}

/**
 * Starts a live, interactive screen mirror of the platform's native renderer.
 * The window host minimizes the source window while this state is active.
 * WorkBuddy is the only adapter wired for now; other platforms stay native.
 */
export function usePlatformMirror({
  bridge,
  panes,
  onlineWindowIds,
  platforms,
  reportError,
}: Options): PlatformMirrorState {
  const [frames, setFrames] = useState<Record<string, DesktopMirrorFrame>>({})
  const [cursors, setCursors] = useState<Record<string, string>>({})
  const [mirroredPaneIds, setMirroredPaneIds] = useState<Set<string>>(new Set())
  const [nativeViewPaneIds, setNativeViewPaneIds] = useState<Set<string>>(new Set())

  const activeRef = useRef<Map<string, string>>(new Map())
  const startingRef = useRef<Set<string>>(new Set())
  const wantedRef = useRef<Set<string>>(new Set())

  // Native windows are the product surface. The live screencast is kept in the
  // codebase for research/future opt-in use, but is intentionally disabled here.
  const MIRROR_ENABLED = false
  const workbuddyReady = MIRROR_ENABLED && platforms.some(platform => platform.platformId === 'workbuddy' && platform.automationReady)
  const eligiblePanes = useMemo(
    () => panes.filter(pane => {
      if (!pane.windowId || pane.platformId !== 'workbuddy') return false
      if (!workbuddyReady) return false
      return onlineWindowIds.has(pane.windowId)
    }),
    [panes, workbuddyReady, onlineWindowIds],
  )
  // One WorkBuddy page target is exposed by the CDP port; mirror one visible pane.
  const targetPane = eligiblePanes[0] || null
  const eligiblePaneIds = useMemo(
    () => new Set(targetPane ? [targetPane.id] : []),
    [targetPane],
  )
  const eligibleSignature = eligiblePanes.map(pane => pane.id + ':' + pane.windowId).join('|')
  const nativeSignature = [...nativeViewPaneIds].sort().join(',')
  const targetWanted = Boolean(targetPane && !nativeViewPaneIds.has(targetPane.id))
  const targetId = targetPane?.id || null
  const targetWindowId = targetPane?.windowId || null
  const targetTitle = targetPane?.title || ''

  useEffect(() => {
    if (!bridge) return
    const wanted = targetWanted && targetId ? new Set([targetId]) : new Set<string>()
    wantedRef.current = wanted

    for (const paneId of [...activeRef.current.keys()]) {
      if (wanted.has(paneId)) continue
      activeRef.current.delete(paneId)
      startingRef.current.delete(paneId)
      void bridge.stopMirror(paneId).catch(() => {})
      setMirroredPaneIds(previous => {
        if (!previous.has(paneId)) return previous
        const next = new Set(previous)
        next.delete(paneId)
        return next
      })
      setFrames(previous => {
        if (!(paneId in previous)) return previous
        const next = { ...previous }
        delete next[paneId]
        return next
      })
      setCursors(previous => {
        if (!(paneId in previous)) return previous
        const next = { ...previous }
        delete next[paneId]
        return next
      })
    }

    if (!targetWanted || !targetId || !targetWindowId) return
    if (activeRef.current.has(targetId) || startingRef.current.has(targetId)) return

    startingRef.current.add(targetId)
    void bridge.startMirror(targetId, 'workbuddy', targetTitle).then(result => {
      if (result.ok && wantedRef.current.has(targetId)) {
        activeRef.current.set(targetId, targetWindowId)
        setMirroredPaneIds(previous => {
          if (previous.has(targetId)) return previous
          const next = new Set(previous)
          next.add(targetId)
          return next
        })
      } else {
        if (!result.ok && result.error) reportError('嵌入 WorkBuddy 失败：' + result.error)
        setFrames(previous => { if (!(targetId in previous)) return previous; const next = { ...previous }; delete next[targetId]; return next })
        setCursors(previous => { if (!(targetId in previous)) return previous; const next = { ...previous }; delete next[targetId]; return next })
        setNativeViewPaneIds(previous => {
          if (previous.has(targetId)) return previous
          const next = new Set(previous)
          next.add(targetId)
          return next
        })
        void bridge.stopMirror(targetId).catch(() => {})
      }
    }).catch((error: unknown) => {
      reportError('嵌入 WorkBuddy 失败：' + (error instanceof Error ? error.message : String(error)))
      setFrames(previous => { if (!(targetId in previous)) return previous; const next = { ...previous }; delete next[targetId]; return next })
      setCursors(previous => { if (!(targetId in previous)) return previous; const next = { ...previous }; delete next[targetId]; return next })
      setNativeViewPaneIds(previous => {
        if (previous.has(targetId)) return previous
        const next = new Set(previous)
        next.add(targetId)
        return next
      })
    }).finally(() => {
      startingRef.current.delete(targetId)
    })
  }, [bridge, eligibleSignature, targetId, targetWindowId, targetTitle, targetWanted, nativeSignature, workbuddyReady, reportError])

  useEffect(() => {
    if (!bridge) return
    return bridge.onMirrorFrame(frame => {
      // The first screencast frame can arrive before startMirror resolves.
      // Accept frames while starting so static pages do not stay on a blank pane.
      if (!activeRef.current.has(frame.paneId) && !startingRef.current.has(frame.paneId)) return
      setFrames(previous => ({ ...previous, [frame.paneId]: frame }))
    })
  }, [bridge])

  useEffect(() => {
    if (!bridge) return
    return bridge.onMirrorCursor((cursor: DesktopMirrorCursor) => {
      if (!activeRef.current.has(cursor.paneId) && !startingRef.current.has(cursor.paneId)) return
      setCursors(previous => previous[cursor.paneId] === cursor.cursor ? previous : ({ ...previous, [cursor.paneId]: cursor.cursor }))
    })
  }, [bridge])

  useEffect(() => {
    if (!bridge) return
    return () => {
      for (const paneId of [...activeRef.current.keys()]) {
        activeRef.current.delete(paneId)
        void bridge.stopMirror(paneId).catch(() => {})
      }
    }
  }, [bridge])

  const setPaneNativeView = useCallback((paneId: string, nativeView: boolean) => {
    setNativeViewPaneIds(previous => {
      const has = previous.has(paneId)
      if (nativeView === has) return previous
      const next = new Set(previous)
      if (nativeView) next.add(paneId)
      else next.delete(paneId)
      return next
    })
  }, [])

  const sendInput = useCallback((paneId: string, input: DesktopMirrorInput) => {
    if (!bridge) return
    void bridge.sendMirrorInput(paneId, input).catch(() => {})
  }, [bridge])

  const resizeMirror = useCallback((paneId: string, width: number, height: number) => {
    if (!bridge) return
    void bridge.resizeMirror(paneId, width, height).catch(() => {})
  }, [bridge])

  return {
    frames,
    cursors,
    mirroredPaneIds,
    nativeViewPaneIds,
    eligiblePaneIds,
    setPaneNativeView,
    sendInput,
    resizeMirror,
  }
}
