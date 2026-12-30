import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ClipboardEvent as ReactClipboardEvent, CompositionEvent, DragEvent, InputEvent as ReactInputEvent, KeyboardEvent as ReactKeyboardEvent, PointerEvent, WheelEvent } from 'react'
import type {
  AgentHubDesktopApi,
  DesktopTask,
  DesktopTaskPane,
  OpenWindowInfo,
} from '../../../shared/desktop'
import type { AgentHubPlatformsApi, DesktopMirrorFrame, DesktopMirrorInput } from '../../../shared/platforms'
import { Plus, Hand, RefreshCw, X } from 'lucide-react'
import { hasWindowDragPayload, readWindowDragId } from '../dnd'
import { roleLabel } from '../display'
import { ROLE_SHORT_LABELS } from '../taskMeta'
import { usePaneFrameSync } from '../usePaneFrameSync'
import { PlatformBadge } from './PlatformBadge'
import { ConversationPane } from './ConversationPane'
import type { PendingTarget } from './SidePanel'

const PAD = 14
const GAP = 14
const MAIN = { width: 760, height: 560 }
const WORKER = { width: 600, height: 490 }
const ADD = { width: 600, height: 142 }

/** Offline visual test only. Native and mirrored panes keep their original renderers. */
interface FlowPreview {
  header: (pane: DesktopTaskPane) => import('react').ReactNode
  content: (pane: DesktopTaskPane) => import('react').ReactNode
  active: (pane: DesktopTaskPane) => boolean
  stacked?: boolean
}

interface TaskCanvasProps {
  preview?: FlowPreview
  bridge: AgentHubDesktopApi | null
  platformBridge?: AgentHubPlatformsApi | null
  conversationPaneIds?: Set<string>
  task: DesktopTask
  windows: OpenWindowInfo[]
  panesHidden: boolean
  pendingTarget: PendingTarget | null
  draggingWindowId: string | null
  pan: { x: number; y: number }
  zoom: number
  onPanChange: (pan: { x: number; y: number }) => void
  onZoomStep: (delta: number) => void
  mirroredPaneIds: Set<string>
  mirrorFrames: Record<string, DesktopMirrorFrame>
  mirrorCursors: Record<string, string>
  mirrorEligiblePaneIds: Set<string>
  nativeViewPaneIds: Set<string>
  onShowNativePane: (paneId: string) => void
  onShowMirrorPane: (paneId: string) => void
  onMirrorInput: (paneId: string, input: DesktopMirrorInput) => void
  onMirrorResize: (paneId: string, width: number, height: number) => void
  onRequestDetach: (paneId: string) => void
  onResizePane: (paneId: string, width: number | null, height: number | null) => Promise<unknown> | void
  onOpenTarget: (pane: DesktopTaskPane) => void
  onAttachWindow: (paneId: string, windowId: string) => void
  onAttachNewWorker: (windowId: string) => void
  onAddWorker: () => void
  onRemovePane: (paneId: string) => void
  onTakeOver: (paneId: string) => void
  onResume: (paneId: string) => void
  onReportError: (message: string) => void
}

interface PaneCardProps {
  preview?: FlowPreview
  pane: DesktopTaskPane
  role: 'main' | 'worker'
  online: boolean
  panesHidden: boolean
  pending: boolean
  conversation?: boolean
  platformBridge?: AgentHubPlatformsApi | null
  style: CSSProperties
  onOpenTarget: (pane: DesktopTaskPane) => void
  onAttachWindow: (paneId: string, windowId: string) => void
  onRemovePane: (paneId: string) => void
  onTakeOver: (paneId: string) => void
  onResume: (paneId: string) => void
  mirrorFrame: DesktopMirrorFrame | null
  mirrorCursor: string
  mirroring: boolean
  mirrorEligible: boolean
  nativeView: boolean
  zoom: number
  paneWidth: number
  paneHeight: number
  onResizePreview: (paneId: string, width: number, height: number) => void
  onResizeEnd: (paneId: string, width: number, height: number) => void
  onResetSize: (paneId: string) => void
  onShowNativePane: (paneId: string) => void
  onShowMirrorPane: (paneId: string) => void
  onMirrorInput: (paneId: string, input: DesktopMirrorInput) => void
  onMirrorResize: (paneId: string, width: number, height: number) => void
  onRequestDetach: (paneId: string) => void
}

function ResizeHandles({
  paneId,
  role,
  width,
  height,
  zoom,
  onPreview,
  onEnd,
  onResetSize,
}: {
  paneId: string
  role: 'main' | 'worker'
  width: number
  height: number
  zoom: number
  onPreview: (paneId: string, width: number, height: number) => void
  onEnd: (paneId: string, width: number, height: number) => void
  onResetSize: (paneId: string) => void
}) {
  const dragRef = useRef<{
    pointerId: number
    mode: 'right' | 'bottom' | 'corner'
    startX: number
    startY: number
    startWidth: number
    startHeight: number
    width: number
    height: number
  } | null>(null)
  const minWidth = role === 'main' ? 360 : 280
  const minHeight = role === 'main' ? 260 : 220

  const start = (mode: 'right' | 'bottom' | 'corner') => (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      pointerId: event.pointerId,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: width,
      startHeight: height,
      width,
      height,
    }
  }

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault()
    event.stopPropagation()
    const dx = (event.clientX - drag.startX) / zoom
    const dy = (event.clientY - drag.startY) / zoom
    if (drag.mode === 'right' || drag.mode === 'corner') drag.width = Math.max(minWidth, drag.startWidth + dx)
    if (drag.mode === 'bottom' || drag.mode === 'corner') drag.height = Math.max(minHeight, drag.startHeight + dy)
    onPreview(paneId, drag.width, drag.height)
  }

  const finish = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    dragRef.current = null
    event.preventDefault()
    event.stopPropagation()
    onEnd(paneId, drag.width, drag.height)
  }

  return (
    <>
      <div
        className="pane-resize pane-resize--right"
        title="拖动改变宽度"
        onPointerDown={start('right')}
        onPointerMove={move}
        onPointerUp={finish}
        onPointerCancel={finish}
      />
      <div
        className="pane-resize pane-resize--bottom"
        title="拖动改变高度"
        onPointerDown={start('bottom')}
        onPointerMove={move}
        onPointerUp={finish}
        onPointerCancel={finish}
      />
      <div
        className="pane-resize pane-resize--corner"
        title="拖动改变容器尺寸"
        onPointerDown={start('corner')}
        onPointerMove={move}
        onPointerUp={finish}
        onPointerCancel={finish}
        onDoubleClick={(event) => { event.preventDefault(); event.stopPropagation(); onResetSize(paneId) }}
      />
    </>
  )
}

function MirrorSurface({
  paneId,
  frame,
  cursor,
  onInput,
  onResize,
}: {
  paneId: string
  frame: DesktopMirrorFrame
  cursor: string
  onInput: (paneId: string, input: DesktopMirrorInput) => void
  onResize: (paneId: string, width: number, height: number) => void
}) {
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const pointerRef = useRef<number | null>(null)
  const keyInputRef = useRef<HTMLTextAreaElement | null>(null)
  const composingRef = useRef(false)
  const ignoreInputRef = useRef(false)
  const hoverRef = useRef({ x: 0, y: 0, timer: null as number | null, lastAt: 0 })

  useEffect(() => {
    const element = wrapperRef.current
    if (!element) return
    let timer: number | null = null
    let lastWidth = 0
    let lastHeight = 0
    const observer = new ResizeObserver(entries => {
      const entry = entries[0]
      if (!entry) return
      const width = Math.round(entry.contentRect.width)
      const height = Math.round(entry.contentRect.height)
      if (width < 200 || height < 160 || (width === lastWidth && height === lastHeight)) return
      lastWidth = width
      lastHeight = height
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        onResize(paneId, width, height)
      }, 120)
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [paneId, onResize])

  const sourcePoint = (clientX: number, clientY: number) => {
    const rect = wrapperRef.current?.getBoundingClientRect()
    if (!rect || rect.width < 1 || rect.height < 1) return { x: 0, y: 0 }
    return {
      x: Math.max(0, Math.min(frame.width, ((clientX - rect.left) / rect.width) * frame.width)),
      y: Math.max(0, Math.min(frame.height, ((clientY - rect.top) / rect.height) * frame.height)),
    }
  }

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    if (!wrapperRef.current) return
    event.preventDefault()
    event.stopPropagation()
    const rect = wrapperRef.current.getBoundingClientRect()
    if (keyInputRef.current) {
      keyInputRef.current.style.left = Math.max(0, Math.min(rect.width - 1, event.clientX - rect.left)) + 'px'
      keyInputRef.current.style.top = Math.max(0, Math.min(rect.height - 1, event.clientY - rect.top)) + 'px'
      keyInputRef.current.focus({ preventScroll: true })
    }
    wrapperRef.current.setPointerCapture(event.pointerId)
    pointerRef.current = event.pointerId
    const point = sourcePoint(event.clientX, event.clientY)
    onInput(paneId, { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 })
  }

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerRef.current === event.pointerId) {
      event.preventDefault()
      event.stopPropagation()
      const point = sourcePoint(event.clientX, event.clientY)
      onInput(paneId, { type: 'mouseMoved', ...point, button: 'none', buttons: 1 })
      return
    }
    const hover = hoverRef.current
    hover.x = event.clientX
    hover.y = event.clientY
    if (hover.timer !== null) return
    const wait = Math.max(0, 30 - (performance.now() - hover.lastAt))
    hover.timer = window.setTimeout(() => {
      hover.timer = null
      hover.lastAt = performance.now()
      const point = sourcePoint(hover.x, hover.y)
      onInput(paneId, { type: 'mouseMoved', ...point, button: 'none', buttons: 0 })
    }, wait)
  }

  const handlePointerLeave = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerRef.current !== null) return
    const hover = hoverRef.current
    if (hover.timer !== null) {
      window.clearTimeout(hover.timer)
      hover.timer = null
    }
    event.preventDefault()
    event.stopPropagation()
    onInput(paneId, { type: 'mouseMoved', x: -1, y: -1, button: 'none', buttons: 0 })
  }

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerRef.current !== event.pointerId) return
    if (wrapperRef.current?.hasPointerCapture(event.pointerId)) {
      wrapperRef.current.releasePointerCapture(event.pointerId)
    }
    pointerRef.current = null
    event.preventDefault()
    event.stopPropagation()
    const point = sourcePoint(event.clientX, event.clientY)
    onInput(paneId, { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 })
  }

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey) return
    event.preventDefault()
    event.stopPropagation()
    const point = sourcePoint(event.clientX, event.clientY)
    onInput(paneId, { type: 'mouseWheel', ...point, deltaX: event.deltaX, deltaY: event.deltaY, modifiers: 0 })
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || composingRef.current) return
    const special = ['Backspace', 'Delete', 'Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']
    if (!special.includes(event.key)) return
    event.preventDefault()
    const modifiers = (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
    const payload = { key: event.key, code: event.code || event.key, keyCode: event.keyCode, modifiers }
    onInput(paneId, { type: 'keyDown', ...payload })
    onInput(paneId, { type: 'keyUp', ...payload })
  }

  const handleInput = (event: ReactInputEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || ignoreInputRef.current) return
    const value = event.currentTarget.value
    if (!value) return
    onInput(paneId, { type: 'insertText', text: value })
    event.currentTarget.value = ''
  }

  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const text = event.clipboardData.getData('text/plain')
    if (!text) return
    event.preventDefault()
    onInput(paneId, { type: 'insertText', text })
  }

  const handleCompositionStart = () => { composingRef.current = true }

  const handleCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false
    const text = event.data || event.currentTarget.value
    if (text) onInput(paneId, { type: 'insertText', text })
    event.currentTarget.value = ''
    ignoreInputRef.current = true
    window.setTimeout(() => { ignoreInputRef.current = false }, 0)
  }

  return (
    <div
      ref={wrapperRef}
      className="pane-mirror"
      data-pane-mirror
      onPointerDown={handlePointerDown}
      style={{ cursor: cursor === 'auto' ? 'default' : cursor }}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onWheel={handleWheel}
      onContextMenu={event => event.preventDefault()}
      aria-label="嵌入的平台界面"
    >
      <img src={frame.dataUrl} alt="" draggable={false} />
      <textarea
        ref={keyInputRef}
        className="pane-mirror-key-input"
        tabIndex={-1}
        aria-hidden="true"
        spellCheck={false}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
      />
    </div>
  )
}

function PaneCard({
  preview,
  pane,
  role,
  online,
  panesHidden,
  pending,
  conversation = false,
  platformBridge,
  style,
  onOpenTarget,
  onAttachWindow,
  onRemovePane,
  onTakeOver,
  onResume,
  mirrorFrame,
  mirrorCursor,
  mirroring,
  mirrorEligible,
  nativeView,
  zoom,
  paneWidth,
  paneHeight,
  onResizePreview,
  onResizeEnd,
  onResetSize,
  onShowNativePane,
  onShowMirrorPane,
  onMirrorInput,
  onMirrorResize,
  onRequestDetach,
}: PaneCardProps) {
  const [dragOver, setDragOver] = useState(false)
  const connected = Boolean(pane.windowId && online)
  const disconnected = Boolean(pane.windowId) && !online
  const detached = !pane.windowId && Boolean(pane.detachedAt)
  const custom = preview?.active(pane)
  const attachable = !custom && (!pane.windowId || disconnected)
  const acceptsDrop = attachable || (custom && !pane.windowId)
  // Enumerating a top-level HWND says nothing about its position or the selected session.
  const hasPicture = connected && mirroring && !!mirrorFrame
  const waiting = mirroring || (mirrorEligible && !nativeView)
  const status = detached ? 'detached' : !pane.windowId ? 'empty' : !online ? 'offline' : pane.takeoverAt ? 'takeover' : 'online'
  const unifiedConversation = conversation && connected
  const readOnlyConversation = unifiedConversation && (pane.platformId === 'dsh' || pane.platformId === 'codex')
  const statusText = detached ? '已移出' : !pane.windowId ? '空窗格' : !online ? '已断开' : pane.takeoverAt ? '人工接管'
    : unifiedConversation ? (readOnlyConversation ? '只读同步' : '平台后台') : hasPicture ? '镜像画面' : waiting ? '等待画面' : '原生窗口'
  const statusHint = detached ? '窗口已归还桌面；窗格、尺寸和工作单保留，可重新接入。'
    : !connected ? undefined : readOnlyConversation ? '只读显示 ' + (pane.platformName || '平台') + ' 的真实会话；继续输入请在平台窗口进行。'
    : unifiedConversation ? '实际对话在 ' + (pane.platformName || '平台') + ' 内执行；这里同步显示消息，并可把输入发回平台。'
    : hasPicture ? '操作前请核对镜像中的原会话。显示画面不代表工作单已接收。'
    : waiting ? '正在等待平台返回首帧。' : '原生窗口已放入窗格，可直接点击操作。'
  const sameLabel = (pane.platformName || '').trim() === (pane.title || '').trim()

  const handleOpen = () => {
    if (attachable) onOpenTarget(pane)
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!acceptsDrop) return
    if (!dragSessionActive(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setDragOver(true)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!acceptsDrop || (preview && !dragSessionActive(event))) return
    event.preventDefault()
    setDragOver(false)
    const windowId = readWindowDragId(event.dataTransfer)
    if (windowId) onAttachWindow(pane.id, windowId)
  }

  return (
    <article
      className={
        'pane-card pane-card--' + role +
        (connected ? ' is-connected' : '') +
        (disconnected ? ' is-offline' : '') +
        (unifiedConversation ? ' is-conversation' : '') +
        (pending ? ' is-target' : '') +
        (dragOver ? ' is-drag-over' : '')
      }
      style={style}
      data-pane-card
    >
      {preview ? preview.header(pane) : (
      <header className="pane-head">
        <div className="pane-head-main">
          <span className={'role-chip role-chip--' + role}>{ROLE_SHORT_LABELS[role]}</span>
          {pane.platformId && pane.platformId !== 'unknown' && (pane.windowId || detached) && !sameLabel ? (
            <PlatformBadge platformId={pane.platformId} platformName={pane.platformName} size="sm" />
          ) : null}
          <span className="pane-title" title={pane.title || undefined}>
            {pane.windowId ? pane.title : detached ? (pane.title || pane.platformName || '平台窗口') : role === 'main' ? '等待接入主平台' : '等待接入执行者'}
          </span>
        </div>
        <div className="pane-head-actions">
          <span className={'status-pill status-pill--' + status} title={statusHint}>{statusText}</span>
          {attachable ? (
            <button type="button" className="pane-action" onClick={handleOpen}>
              <Plus size={13} aria-hidden="true" />
              {disconnected || detached ? '重新接入' : '接入'}
            </button>
          ) : null}
          {pane.windowId ? (
            <button type="button" className="pane-action" onClick={() => onRequestDetach(pane.id)} title="将窗口移出到桌面；窗格、尺寸和工作单保留">
              移出
            </button>
          ) : null}
          {pane.windowId ? (
            pane.takeoverAt ? (
              <button type="button" className="pane-action pane-action--warm" onClick={() => onResume(pane.id)}>
                恢复协同
              </button>
            ) : (
              <button type="button" className="pane-action" onClick={() => onTakeOver(pane.id)} title="标记你正在人工接管这个窗格">
                <Hand size={13} aria-hidden="true" />
                接管
              </button>
            )
          ) : null}
          <button
            type="button"
            className="icon-btn icon-btn--small"
            onClick={() => onRemovePane(pane.id)}
            aria-label="移除窗格"
            title="移除窗格"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </header>)}
      <div
        className="pane-body"
        data-pane-body
        data-pane-id={pane.id}
        data-no-pan={attachable || custom ? '' : undefined}
        onClick={attachable ? handleOpen : undefined}
        onDragOver={handleDragOver}
        onDragEnter={handleDragOver}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
        role={attachable ? 'button' : undefined}
        tabIndex={attachable ? 0 : undefined}
        onKeyDown={attachable ? event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            handleOpen()
          }
        } : undefined}
      >
        {custom && preview ? preview.content(pane) : detached ? (
          <div className="pane-empty pane-empty--detached">
            <span className="pane-plus" aria-hidden="true">
              <RefreshCw size={21} />
            </span>
            <span className="pane-empty-title">{pane.platformName || '平台窗口'} 已移出到桌面</span>
            <span className="pane-empty-sub">窗格、尺寸和断点保留；点击重新接入，或直接使用原平台窗口。</span>
          </div>
        ) : !pane.windowId ? (
          <div className="pane-empty">
            <span className="pane-plus" aria-hidden="true">
              <Plus size={role === 'main' ? 28 : 22} />
            </span>
            <span className="pane-empty-title">{role === 'main' ? '接入主平台' : '接入执行者'}</span>
            <span className="pane-empty-sub">{preview?.stacked ? '点击选择平台窗口' : '点击选择，或从左侧“平台窗口”拖进来'}</span>
          </div>
        ) : disconnected ? (
          <div className="pane-empty pane-empty--offline">
            <span className="pane-plus" aria-hidden="true">
              <RefreshCw size={21} />
            </span>
            <span className="pane-empty-title">平台窗口已断开</span>
            <span className="pane-empty-sub">点击重新接入；任务状态和时间线会保留</span>
          </div>
        ) : unifiedConversation ? (
          <ConversationPane
            bridge={platformBridge || null}
            platformId={pane.platformId}
            platformName={pane.platformName || pane.title || '平台'}
            preferredTitle={pane.title}
            live={pane.platformId === 'workbuddy'}
          />
        ) : mirroring ? (
          mirrorFrame ? (
            <MirrorSurface paneId={pane.id} frame={mirrorFrame} cursor={mirrorCursor} onInput={onMirrorInput} onResize={onMirrorResize} />
          ) : (
            <div className="pane-veil">
              <span>正在嵌入 {pane.platformName}</span>
              <small>正在等待首帧，请先不要输入</small>
            </div>
          )
        ) : panesHidden ? (
          <div className="pane-veil">
            <span>原生窗口暂隐</span>
            <small>拖拽 / 弹层结束后回来</small>
          </div>
        ) : null}
      </div>
      {preview ? (
        <ResizeHandles
          paneId={pane.id}
          role={role}
          width={paneWidth}
          height={paneHeight}
          zoom={zoom}
          onPreview={onResizePreview}
          onEnd={onResizeEnd}
          onResetSize={onResetSize}
        />
      ) : null}
    </article>
  )
}

function dragSessionActive(event: DragEvent<HTMLElement>): boolean {
  return hasWindowDragPayload(event.dataTransfer)
}

export function TaskCanvas({
  preview,
  bridge,
  platformBridge,
  conversationPaneIds,
  task,
  windows,
  panesHidden,
  pendingTarget,
  draggingWindowId,
  pan,
  zoom,
  onPanChange,
  onZoomStep,
  mirroredPaneIds,
  mirrorFrames,
  mirrorCursors,
  mirrorEligiblePaneIds,
  nativeViewPaneIds,
  onShowNativePane,
  onShowMirrorPane,
  onMirrorInput,
  onMirrorResize,
  onRequestDetach,
  onResizePane,
  onOpenTarget,
  onAttachWindow,
  onAttachNewWorker,
  onAddWorker,
  onRemovePane,
  onTakeOver,
  onResume,
  onReportError,
}: TaskCanvasProps) {
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const panSessionRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null)
  const [panning, setPanning] = useState(false)
  const [addDragOver, setAddDragOver] = useState(false)
  const [canvasDragOver, setCanvasDragOver] = useState(false)
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 })
  const [resizeDrafts, setResizeDrafts] = useState<Record<string, { width: number; height: number }>>({})

  const onlineWindowIds = useMemo(() => new Set(windows.map(info => info.windowId)), [windows])
  const hostMirroredPaneIds = useMemo(
    () => new Set([...(mirroredPaneIds || []), ...(conversationPaneIds || [])]),
    [mirroredPaneIds, conversationPaneIds],
  )
  const manualCanvas = Boolean(preview)
  const mainPane = task.panes.find(pane => pane.role === 'main') ?? null
  const workerPanes = task.panes.filter(pane => pane.role === 'worker')
  const workerCount = workerPanes.length
  const scale = manualCanvas ? zoom : 1
  const pad = PAD * scale
  const gap = GAP * scale

  useEffect(() => {
    const element = canvasRef.current
    if (!element) return
    const measure = () => {
      const rect = element.getBoundingClientRect()
      setCanvasSize(previous => (
        Math.abs(previous.width - rect.width) < 0.5 && Math.abs(previous.height - rect.height) < 0.5
          ? previous
          : { width: rect.width, height: rect.height }
      ))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const compact = !bridge && !!preview
  const count = Math.min(2, Math.max(1, workerPanes.length))
  const fit = useMemo(() => {
    const width = canvasSize.width || 1406
    const height = canvasSize.height || 887
    const availableWidth = Math.max(300, width - PAD * 2 - GAP)
    if (compact) {
      const mainWidth = Math.max(360, availableWidth * .56)
      const mainHeight = Math.max(380, height - PAD * 2 - 44)
      return { mainWidth, mainHeight, workerWidth: Math.max(280, availableWidth - mainWidth),
        workerHeight: Math.max(224, (mainHeight - 64 - GAP * count) / count), addHeight: 64 }
    }
    if (!manualCanvas) {
      // Native-window mode fills the available board. The host follows these
      // pane rects, so no free canvas or manual zoom is needed.
      const mainWidth = Math.max(360, availableWidth * 0.56)
      const workerWidth = Math.max(260, availableWidth - mainWidth)
      const innerHeight = Math.max(240, height - PAD * 2)
      const addHeight = Math.min(142, Math.max(56, Math.round(innerHeight * 0.17)))
      const workerHeight = workerCount
        ? Math.max(80, Math.floor((innerHeight - addHeight - GAP * workerCount) / workerCount))
        : addHeight
      return { mainWidth, workerWidth, mainHeight: innerHeight, workerHeight, addHeight }
    }
    const mainWidth = Math.min(MAIN.width, Math.max(380, availableWidth * 0.56))
    const workerWidth = Math.min(WORKER.width, Math.max(280, availableWidth - mainWidth))
    const mainHeight = Math.min(MAIN.height, Math.max(380, height - PAD * 2))
    const workerHeight = Math.min(WORKER.height, Math.max(300, height - PAD * 2 - ADD.height - GAP - 8))
    return { mainWidth, workerWidth, mainHeight, workerHeight, addHeight: ADD.height }
  }, [canvasSize, compact, count, manualCanvas, workerCount])

  const paneSize = (pane: DesktopTaskPane | null, fallbackWidth: number, fallbackHeight: number) => {
    if (!pane) return { width: fallbackWidth, height: fallbackHeight }
    if (!manualCanvas) return { width: fallbackWidth, height: fallbackHeight }
    const draft = resizeDrafts[pane.id]
    return {
      width: draft?.width ?? pane.width ?? fallbackWidth,
      height: draft?.height ?? pane.height ?? fallbackHeight,
    }
  }
  const mainSize = paneSize(mainPane, fit.mainWidth, fit.mainHeight)
  const workerSizes = workerPanes.map(pane => ({ pane, ...paneSize(pane, fit.workerWidth, fit.workerHeight) }))
  const laneWidth = Math.max(fit.workerWidth, ...workerSizes.map(item => item.width))
  const workerX = pad + mainSize.width * scale + gap
  let cursorY = pad
  const workerLayouts = workerSizes.map(item => {
    const layout = { ...item, top: cursorY }
    cursorY += item.height * scale + gap
    return layout
  })
  const addY = workerLayouts.length ? cursorY : pad
  const addHeight = fit.addHeight * scale
  const worldHeight = Math.max(pad + mainSize.height * scale, addY + addHeight) + pad
  const worldWidth = workerX + laneWidth * scale + pad

  const handleResizePreview = useCallback((paneId: string, width: number, height: number) => {
    setResizeDrafts(previous => ({ ...previous, [paneId]: { width, height } }))
  }, [])

  const handleResizeEnd = useCallback(async (paneId: string, width: number, height: number) => {
    setResizeDrafts(previous => ({ ...previous, [paneId]: { width, height } }))
    try {
      await onResizePane(paneId, width, height)
    } finally {
      setResizeDrafts(previous => {
        if (!(paneId in previous)) return previous
        const next = { ...previous }
        delete next[paneId]
        return next
      })
    }
  }, [onResizePane])

  const handleResizeReset = useCallback((paneId: string) => {
    setResizeDrafts(previous => {
      if (!(paneId in previous)) return previous
      const next = { ...previous }
      delete next[paneId]
      return next
    })
    void onResizePane(paneId, null, null)
  }, [onResizePane])

  usePaneFrameSync({
    bridge,
    canvasRef,
    activeTaskId: task.id,
    panes: task.panes,
    mirroredPaneIds: hostMirroredPaneIds,
    syncToken: pan.x + ':' + pan.y,
    hidden: panesHidden,
    onSyncError: onReportError,
  })

  useEffect(() => {
    // Keep the canvas reachable after a task changes; the parent resets pan too.
    panSessionRef.current = null
    setPanning(false)
  }, [task.id])

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!manualCanvas) return
    if (compact && preview?.stacked) return
    if (event.button !== 0 && event.button !== 1) return
    const target = event.target as Element | null
    if (!target) return
    if (target.closest('button, a, input, select, textarea')) return
    if (event.button === 0 && target.closest('[data-no-pan], [data-pane-mirror]')) return
    if (!event.currentTarget.contains(target)) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    panSessionRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: pan.x,
      originY: pan.y,
    }
    setPanning(true)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const session = panSessionRef.current
    if (!session || session.pointerId !== event.pointerId) return
    onPanChange({
      x: session.originX + event.clientX - session.startX,
      y: session.originY + event.clientY - session.startY,
    })
  }

  const finishPan = (event: PointerEvent<HTMLDivElement>) => {
    const session = panSessionRef.current
    if (!session) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    panSessionRef.current = null
    setPanning(false)
  }

  const handleCanvasWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (!manualCanvas) return
    if (compact && preview?.stacked) return
    if (!event.ctrlKey && !event.metaKey) return
    event.preventDefault()
    onZoomStep(event.deltaY > 0 ? -0.05 : 0.05)
  }

  const handleAddDragOver = (event: DragEvent<HTMLElement>) => {
    if (!dragSessionActive(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setAddDragOver(true)
  }

  const handleAddDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault()
    setAddDragOver(false)
    const windowId = readWindowDragId(event.dataTransfer)
    if (windowId) onAttachNewWorker(windowId)
  }

  const handleCanvasDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || !dragSessionActive(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setCanvasDragOver(true)
  }

  const handleCanvasDrop = (event: DragEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) {
      setCanvasDragOver(false)
      return
    }
    event.preventDefault()
    setCanvasDragOver(false)
    const windowId = readWindowDragId(event.dataTransfer)
    if (windowId) onAttachNewWorker(windowId)
  }

  return (
    <div
      ref={canvasRef}
      className={'canvas-viewport' + (manualCanvas ? '' : ' canvas-viewport--auto') + (panning ? ' is-panning' : '') + (draggingWindowId ? ' is-dragging-window' : '') + (canvasDragOver ? ' is-drag-over' : '')}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishPan}
      onPointerCancel={finishPan}
      onWheel={handleCanvasWheel}
      onDragOver={handleCanvasDragOver}
      onDragLeave={() => setCanvasDragOver(false)}
      onDrop={handleCanvasDrop}
      aria-label="任务窗口区"
    >
      <div
        className="canvas-world"
        style={{ width: worldWidth, height: worldHeight, transform: manualCanvas ? 'translate3d(' + pan.x + 'px,' + pan.y + 'px,0)' : undefined }}
      >
        {mainPane ? (
          <PaneCard
            preview={bridge ? undefined : preview}
            pane={mainPane}
            role="main"
            online={Boolean(mainPane.windowId && onlineWindowIds.has(mainPane.windowId))}
            panesHidden={panesHidden}
            pending={pendingTarget?.paneId === mainPane.id}
            style={{ left: pad, top: pad, width: mainSize.width * scale, height: mainSize.height * scale }}
            onOpenTarget={onOpenTarget}
            onAttachWindow={onAttachWindow}
            onRemovePane={onRemovePane}
            onTakeOver={onTakeOver}
            onResume={onResume}
            mirrorFrame={mirrorFrames[mainPane.id] ?? null}
            mirrorCursor={mirrorCursors[mainPane.id] || 'default'}
            mirroring={mirroredPaneIds.has(mainPane.id)}
            conversation={Boolean(conversationPaneIds?.has(mainPane.id))}
            platformBridge={platformBridge || null}
            mirrorEligible={mirrorEligiblePaneIds.has(mainPane.id)}
            nativeView={nativeViewPaneIds.has(mainPane.id)}
            onShowNativePane={onShowNativePane}
            onShowMirrorPane={onShowMirrorPane}
            onMirrorInput={onMirrorInput}
            onMirrorResize={onMirrorResize}
            onRequestDetach={onRequestDetach}
            zoom={zoom}
            paneWidth={mainSize.width}
            paneHeight={mainSize.height}
            onResizePreview={handleResizePreview}
            onResizeEnd={handleResizeEnd}
            onResetSize={handleResizeReset}
          />
        ) : (
          <div className="pane-card pane-card--main pane-card--missing" style={{ left: pad, top: pad, width: mainSize.width * scale, height: mainSize.height * scale }} data-no-pan>
            <div className="pane-empty">
              <span className="pane-empty-title">主 Agent 窗格尚未建立</span>
            </div>
          </div>
        )}

        {workerLayouts.map(layout => (
          <PaneCard
            preview={bridge ? undefined : preview}
            key={layout.pane.id}
            pane={layout.pane}
            role="worker"
            online={Boolean(layout.pane.windowId && onlineWindowIds.has(layout.pane.windowId))}
            panesHidden={panesHidden}
            pending={pendingTarget?.paneId === layout.pane.id}
            style={{ left: workerX, top: layout.top, width: layout.width * scale, height: layout.height * scale }}
            onOpenTarget={onOpenTarget}
            onAttachWindow={onAttachWindow}
            onRemovePane={onRemovePane}
            onTakeOver={onTakeOver}
            onResume={onResume}
            mirrorFrame={mirrorFrames[layout.pane.id] ?? null}
            mirrorCursor={mirrorCursors[layout.pane.id] || 'default'}
            mirroring={mirroredPaneIds.has(layout.pane.id)}
            conversation={Boolean(conversationPaneIds?.has(layout.pane.id))}
            platformBridge={platformBridge || null}
            mirrorEligible={mirrorEligiblePaneIds.has(layout.pane.id)}
            nativeView={nativeViewPaneIds.has(layout.pane.id)}
            onShowNativePane={onShowNativePane}
            onShowMirrorPane={onShowMirrorPane}
            onMirrorInput={onMirrorInput}
            onMirrorResize={onMirrorResize}
            onRequestDetach={onRequestDetach}
            zoom={zoom}
            paneWidth={layout.width}
            paneHeight={layout.height}
            onResizePreview={handleResizePreview}
            onResizeEnd={handleResizeEnd}
            onResetSize={handleResizeReset}
          />
        ))}

        <div
          className={'add-worker' + (addDragOver ? ' is-drag-over' : '')}
          style={{ left: workerX, top: addY, width: laneWidth * scale, height: addHeight }}
          data-no-pan
        >
          <button
            type="button"
            className="add-worker-button"
            onClick={onAddWorker}
            onDragOver={handleAddDragOver}
            onDragEnter={handleAddDragOver}
            onDragLeave={() => setAddDragOver(false)}
            onDrop={handleAddDrop}
            title="点击新增一个执行者 + 卡片，也可以直接把平台窗口拖到这里"
          >
            <span className="add-worker-plus" aria-hidden="true"><Plus size={20} /></span>
            <span className="add-worker-copy">
              <strong>新增一个执行者窗格</strong>
              <small>点击后右侧会多出一张空白 ＋ 卡片；把平台窗口拖到工作区任意位置也可以</small>
            </span>
          </button>
        </div>
      </div>
      {manualCanvas ? (
        <div className="canvas-hint" aria-hidden="true">
          <span>拖动标题栏/空白处平移 · 拖动边角调整容器 · Ctrl+滚轮缩放</span>
        </div>
      ) : null}
    </div>
  )
}
