import { useCallback, useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import type {
  AgentHubDesktopApi,
  DesktopPaneFrame,
  DesktopTaskPane,
  DesktopViewportClip,
} from '../../shared/desktop'
import { describeError } from './utils'

interface PaneFrameSyncOptions {
  bridge: AgentHubDesktopApi | null
  /** The visible canvas viewport; its rect clips host windows. */
  canvasRef: RefObject<HTMLDivElement | null>
  activeTaskId: string | null
  panes: DesktopTaskPane[]
  /** Panes whose source window is minimized and mirrored in-page. */
  mirroredPaneIds?: Set<string>
  /** Changes when the canvas pans, so native windows follow the transform. */
  syncToken?: string | number
  /** While true (drag/modal) the main process owns visibility; skip frames. */
  hidden: boolean
  onSyncError: (message: string) => void
}

/**
 * Keeps the main process informed about the full CSS-pixel rectangle of every
 * filled pane body of the active task, together with the visible canvas clip.
 * The host positions real windows and clips them with a window region; the
 * renderer never resizes a window to the visible sliver. There is no polling:
 * syncs are triggered by ResizeObserver, layout, pan, window resize and task
 * changes.
 */
export function usePaneFrameSync({
  bridge,
  canvasRef,
  activeTaskId,
  panes,
  mirroredPaneIds,
  syncToken = 0,
  hidden,
  onSyncError,
}: PaneFrameSyncOptions): void {
  const panesRef = useRef(panes)
  const mirroredRef = useRef(mirroredPaneIds || new Set<string>())
  const hiddenRef = useRef(hidden)
  panesRef.current = panes
  mirroredRef.current = mirroredPaneIds || new Set<string>()
  hiddenRef.current = hidden

  const rafRef = useRef<number | null>(null)
  const forceRef = useRef(false)
  const lastKeyRef = useRef<string | null>(null)
  const lastErrorAtRef = useRef(0)

  const signature = panes.map(pane => `${pane.id}:${pane.windowId ?? ''}`).join('|')
    + '|mirror:' + [...(mirroredPaneIds || [])].sort().join(',')

  const schedule = useCallback(
    (force = false) => {
      if (force) forceRef.current = true
      if (rafRef.current !== null) return
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null
        if (!bridge || hiddenRef.current) return
        const forceNow = forceRef.current
        forceRef.current = false

        const frames: DesktopPaneFrame[] = []
        let clip: DesktopViewportClip | null = null
        const container = canvasRef.current
        if (container) {
          const canvasRect = container.getBoundingClientRect()
          const clipLeft = Math.max(canvasRect.left, 0)
          const clipTop = Math.max(canvasRect.top, 0)
          const clipRight = Math.min(canvasRect.right, window.innerWidth)
          const clipBottom = Math.min(canvasRect.bottom, window.innerHeight)
          clip = {
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            x: Math.round(clipLeft),
            y: Math.round(clipTop),
            width: Math.max(0, Math.round(clipRight - clipLeft)),
            height: Math.max(0, Math.round(clipBottom - clipTop)),
          }
          const paneById = new Map(panesRef.current.map(pane => [pane.id, pane]))
          const bodies = container.querySelectorAll<HTMLElement>('[data-pane-body]')
          bodies.forEach(body => {
            const paneId = body.dataset.paneId
            if (!paneId) return
            const pane = paneById.get(paneId)
            if (!pane || !pane.windowId) return
            const rect = body.getBoundingClientRect()
            if (rect.width < 1 || rect.height < 1) return
            frames.push({
              paneId: pane.id,
              windowId: pane.windowId,
              x: Math.round(rect.left),
              y: Math.round(rect.top),
              width: Math.max(1, Math.round(rect.width)),
              height: Math.max(1, Math.round(rect.height)),
              mirrored: mirroredRef.current.has(pane.id),
            })
          })
        }

        const key = frames
          .map(frame => `${frame.paneId}:${frame.windowId}:${frame.x}:${frame.y}:${frame.width}:${frame.height}:${frame.mirrored ? 'mirror' : 'native'}`)
          .join('|') + (clip ? `|${clip.x},${clip.y},${clip.width},${clip.height},${clip.viewportWidth},${clip.viewportHeight}` : '|noclip')
        if (!forceNow && key === lastKeyRef.current) return
        lastKeyRef.current = key
        try {
          bridge.syncPanes(frames, clip)
        } catch (error) {
          lastKeyRef.current = null
          const now = Date.now()
          if (now - lastErrorAtRef.current > 4000) {
            lastErrorAtRef.current = now
            onSyncError(`同步窗口位置失败：${describeError(error, '未知错误')}`)
          }
        }
      })
    },
    [bridge, canvasRef, onSyncError],
  )

  useEffect(() => {
    schedule(true)
    const container = canvasRef.current
    if (!bridge || !container) return

    const observer = new ResizeObserver(() => schedule())
    observer.observe(container)
    container.querySelectorAll<HTMLElement>('[data-pane-body]').forEach(body => observer.observe(body))

    const onScroll = () => schedule()
    const onResize = () => schedule()
    container.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)

    let cancelled = false
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) schedule()
      })
    }

    return () => {
      cancelled = true
      observer.disconnect()
      container.removeEventListener('scroll', onScroll)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [bridge, canvasRef, schedule, activeTaskId, signature])

  useEffect(() => {
    schedule(true)
  }, [syncToken, schedule])

  useEffect(() => {
    if (!hidden) schedule(true)
  }, [hidden, activeTaskId, signature, schedule])

  useEffect(
    () => () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    },
    [],
  )
}
