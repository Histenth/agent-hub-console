import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ClipboardEvent as ReactClipboardEvent, DragEvent as ReactDragEvent, FormEvent, KeyboardEvent as ReactKeyboardEvent } from "react"
import { ArrowUp, Bot, ChevronDown, CircleAlert, Clock, Cpu, FileText, Gauge, Image as ImageIcon, ListChecks, Loader2, Paperclip, Play, Square, UsersRound, X } from "lucide-react"
import type { AgentHubDesktopApi, DesktopConversation, DesktopConversationAttachment, DesktopConversationMessage, DesktopConversationModel, DesktopConversationModelOptionsResult, DesktopConversationSummary, DesktopMainAgentEvent, DesktopMainAgentPermission, DesktopNativeChatItem, DesktopNativeHistoryResult, DesktopPlatformId, DesktopPlatformQuota, DesktopProjectInfo, DesktopSkillAssignment } from "../../../shared/desktop"
import type { AgentHubPlatformsApi, DesktopPlatformInfo } from "../../../shared/platforms"
import { dispatchStatusLabel, durationLabel, PLATFORM_NAMES, resolveEventDispatchStatus, timeLabel } from "../mvp-helpers"
import { isRefreshStale, shouldStartRefresh } from "../refresh-guard"
import { AgentIdentity, AgentRoles, DSH_WORKER_NOTE } from "./AgentRoles"
import { AgentModelFields } from "./AgentModelFields"
import { AssistantMarkdown } from "./AssistantMarkdown"
import { GoalAlertView, usePlatformSnapshot } from "./MvpGoalPlan"
import { resolvePlatform } from "../platform"
import { PlatformBadge } from "./PlatformBadge"
import { MvpDialog } from "./MvpDialog"
import { MvpSubagentThreads } from "./MvpSubagentThreads"

type MainPhase = "idle" | "starting" | "ready" | "busy" | "error" | "stopped"

const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024
const MAX_ATTACHMENT_TOTAL_BYTES = 40 * 1024 * 1024

interface MvpConversationViewProps {
  bridge: AgentHubDesktopApi
  platformBridge: AgentHubPlatformsApi | null
  conversationId: string
  project: DesktopProjectInfo | null
  platforms: DesktopPlatformInfo[]
  onConversationUpdated: (conversation: DesktopConversationSummary) => void
  onRefreshPlatforms: () => void | Promise<void>
}

function newMessageId(): string {
  return "m-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8)
}

function phaseText(phase: MainPhase, hasSavedSession: boolean, loading: boolean): string {
  if (loading) return "正在读取旧会话"
  if (phase === "busy") return "正在处理"
  if (phase === "starting") return "正在连接"
  if (phase === "ready") return "已就绪"
  if (phase === "error") return "连接异常"
  if (phase === "stopped") return "已停止"
  return hasSavedSession ? "旧会话 · 发送消息时恢复" : "发送消息开始对话"
}

type PendingAttachment = DesktopConversationAttachment & { previewUrl?: string }

function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const value = String(reader.result || "")
      const comma = value.indexOf(",")
      resolve(comma >= 0 ? value.slice(comma + 1) : value)
    }
    reader.onerror = () => reject(reader.error || new Error("读取文件失败"))
    reader.readAsDataURL(file)
  })
}

function attachmentSizeLabel(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return ""
  if (size < 1024) return size + " B"
  if (size < 1024 * 1024) return (size / 1024).toFixed(size < 10240 ? 1 : 0) + " KB"
  return (size / 1024 / 1024).toFixed(1) + " MB"
}

function MessageAttachments({ bridge, attachments }: { bridge: AgentHubDesktopApi; attachments: DesktopConversationAttachment[] }) {
  const [previews, setPreviews] = useState<Record<string, string>>({})
  const signature = attachments.filter(attachment => attachment.kind === "image").map(attachment => attachment.storedName).join("|")
  useEffect(() => {
    let cancelled = false
    for (const attachment of attachments) {
      if (attachment.kind !== "image" || attachment.previewDataUrl || previews[attachment.storedName]) continue
      void bridge.getAttachmentPreview(attachment.storedName).then(result => {
        if (!cancelled && result.ok && result.dataUrl) setPreviews(previous => previous[attachment.storedName] ? previous : { ...previous, [attachment.storedName]: result.dataUrl as string })
      }).catch(() => {})
    }
    return () => { cancelled = true }
  }, [bridge, signature])
  return (
    <div className="mvp-message-attachments">
      {attachments.map(attachment => {
        const preview = attachment.previewDataUrl || previews[attachment.storedName]
        return (
          <button key={attachment.id} type="button" className={"mvp-message-attachment" + (attachment.kind === "image" ? " is-image" : "")} title={attachment.name + (attachmentSizeLabel(attachment.size) ? " · " + attachmentSizeLabel(attachment.size) : "") + " · 点击打开"} onClick={() => { void bridge.openAttachment(attachment.storedName) }}>
            {attachment.kind === "image" && preview ? <img src={preview} alt={attachment.name} draggable={false} /> : attachment.kind === "image" ? <ImageIcon size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />}
            <span>{attachment.name}</span>
          </button>
        )
      })}
    </div>
  )
}

export function MvpConversationView({ bridge, platformBridge, conversationId, project, platforms, onConversationUpdated, onRefreshPlatforms }: MvpConversationViewProps) {
  const [conversation, setConversation] = useState<DesktopConversation | null>(null)
  const conversationRef = useRef<DesktopConversation | null>(null)
  const activeConversationIdRef = useRef(conversationId)
  const [messages, setMessages] = useState<DesktopConversationMessage[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [phase, setPhase] = useState<MainPhase>("idle")
  const [waitingWorker, setWaitingWorker] = useState<{ platformId: DesktopPlatformId; taskId?: string | null; dispatchId?: string | null } | null>(null)
  const [workerProgress, setWorkerProgress] = useState<Record<string, { state?: string; elapsedSec?: number; stalledSec?: number; message?: string }>>({})
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [permissionRequest, setPermissionRequest] = useState<DesktopMainAgentPermission | null>(null)
  const [workerBindings, setWorkerBindings] = useState<Record<string, { sessionId: string; title: string }>>({})
  const [nativePicker, setNativePicker] = useState<{ platformId: DesktopPlatformId; loading: boolean; error: string | null; items: DesktopNativeChatItem[]; currentId: string | null; busyId: string | null } | null>(null)
  const [nativePickerQuery, setNativePickerQuery] = useState("")
  const [permissionBusy, setPermissionBusy] = useState(false)
  const [activity, setActivity] = useState("")
  const [input, setInput] = useState("")
  const [sending, setSending] = useState(false)
  const snapshot = usePlatformSnapshot(bridge, conversationId)
  const [events, setEvents] = useState<DesktopSkillAssignment[]>([])
  const [eventsLoading, setEventsLoading] = useState(true)
  const [eventsError, setEventsError] = useState<string | null>(null)
  const [ledgerDispatchStatus, setLedgerDispatchStatus] = useState<Record<string, string>>({})
  const [workerFilter, setWorkerFilter] = useState<"all" | DesktopPlatformId>("all")
  const [quotas, setQuotas] = useState<DesktopPlatformQuota[]>([])
  const [launchingWorker, setLaunchingWorker] = useState<DesktopPlatformId | null>(null)
  const [workerNotice, setWorkerNotice] = useState("")
  const [showWorkers, setShowWorkers] = useState(false)
  const [workerDraft, setWorkerDraft] = useState<DesktopPlatformId[]>([])
  const [workerSaving, setWorkerSaving] = useState(false)
  const [workerError, setWorkerError] = useState<string | null>(null)
  const [workerModelDrafts, setWorkerModelDrafts] = useState<Partial<Record<DesktopPlatformId, DesktopConversationModel>>>({})
  const [workerModelCatalogs, setWorkerModelCatalogs] = useState<Partial<Record<DesktopPlatformId, DesktopConversationModelOptionsResult>>>({})
  const [workerModelErrors, setWorkerModelErrors] = useState<Partial<Record<DesktopPlatformId, string>>>({})
  const [workerModelLoading, setWorkerModelLoading] = useState<Partial<Record<DesktopPlatformId, boolean>>>({})
  const [nativeHistoryOpen, setNativeHistoryOpen] = useState(false)
  const [nativeHistoryLoading, setNativeHistoryLoading] = useState(false)
  const [nativeHistory, setNativeHistory] = useState<DesktopNativeHistoryResult | null>(null)
  const [cacheRebuildBusy, setCacheRebuildBusy] = useState(false)
  const [cacheRebuildNotice, setCacheRebuildNotice] = useState<string | null>(null)
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([])
  const [attachmentBusy, setAttachmentBusy] = useState(false)
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const [dragActive, setDragActive] = useState(false)
  const [modelSelection, setModelSelection] = useState<DesktopConversationModel>({})
  const [modelCatalog, setModelCatalog] = useState<DesktopConversationModelOptionsResult | null>(null)
  const [modelLoading, setModelLoading] = useState(false)
  const [modelDialog, setModelDialog] = useState<"model" | "effort" | null>(null)
  const [modelDraft, setModelDraft] = useState("")
  const [modelSaving, setModelSaving] = useState(false)
  const [modelError, setModelError] = useState<string | null>(null)
  const [modelErrorCode, setModelErrorCode] = useState<string | null>(null)
  const [modelNotice, setModelNotice] = useState("")
  const messagesRef = useRef<DesktopConversationMessage[]>([])
  const assistantRef = useRef<string | null>(null)
  const loadedRef = useRef(false)
  const dirtyRef = useRef(false)
  const saveVersionRef = useRef(0)
  const saveTimerRef = useRef<number | null>(null)
  const mainScrollRef = useRef<HTMLDivElement | null>(null)
  const eventsScrollRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const composerRef = useRef<HTMLFormElement | null>(null)
  const previewUrlsRef = useRef<string[]>([])
  const stickMainRef = useRef(true)
  const stickEventsRef = useRef(true)
  // Serial + stale-guard for the feed/ledger refresh. `inFlight` prevents the
  // 1400ms poll from overlapping a slow read; the conversation snapshot read at
  // entry is re-checked against activeConversationIdRef after every await so a
  // switched conversation can never write its stale events/ledger into the
  // newly-active conversation.
  const eventsRefreshInFlightRef = useRef(false)

  useEffect(() => { conversationRef.current = conversation }, [conversation])
  useEffect(() => { activeConversationIdRef.current = conversationId }, [conversationId])

  const saveNow = useCallback(async (next: DesktopConversationMessage[], notify = false) => {
    if (!loadedRef.current) return
    const version = saveVersionRef.current
    try {
      const result = await bridge.saveConversationMessages(conversationId, next)
      if (!result.ok || !result.conversation) { setError(result.error || "保存会话失败"); return }
      if (version !== saveVersionRef.current) return
      const summary = result.conversation
      const previous = conversationRef.current
      const previousTitle = previous ? previous.title : ""
      if (previous) {
        const merged: DesktopConversation = { ...previous, title: summary.title, updatedAt: summary.updatedAt, messageCount: summary.messageCount, archivedAt: summary.archivedAt, mainSessionId: summary.mainSessionId, mainModel: summary.mainModel ?? previous.mainModel ?? null }
        conversationRef.current = merged
        setConversation(merged)
      }
      dirtyRef.current = false
      if (notify || (previousTitle && summary.title !== previousTitle)) onConversationUpdated(summary)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [bridge, conversationId, onConversationUpdated])

  const scheduleSave = useCallback((next: DesktopConversationMessage[]) => {
    if (!loadedRef.current) return
    saveVersionRef.current += 1
    dirtyRef.current = true
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      void saveNow(next)
    }, 450)
  }, [saveNow])

  const flushSave = useCallback(() => {
    if (!loadedRef.current || !dirtyRef.current) return
    if (saveTimerRef.current !== null) { window.clearTimeout(saveTimerRef.current); saveTimerRef.current = null }
    dirtyRef.current = false
    saveVersionRef.current += 1
    void bridge.saveConversationMessages(conversationId, messagesRef.current).then(result => {
      if (result.ok && result.conversation) onConversationUpdated(result.conversation)
    }).catch(() => {})
  }, [bridge, conversationId, onConversationUpdated])

  const pushMessage = useCallback((role: DesktopConversationMessage["role"], text: string, attachments?: DesktopConversationAttachment[]) => {
    const message: DesktopConversationMessage = { id: newMessageId(), role, text, createdAt: new Date().toISOString(), ...(attachments && attachments.length ? { attachments } : {}) }
    const next = [...messagesRef.current, message]
    messagesRef.current = next
    setMessages(next)
    if (loadedRef.current) {
      saveVersionRef.current += 1
      dirtyRef.current = true
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = window.setTimeout(() => { saveTimerRef.current = null; void saveNow(messagesRef.current) }, 450)
    }
  }, [saveNow])

  const appendAssistant = useCallback((text: string) => {
    if (!text) return
    const previous = messagesRef.current
    const currentId = assistantRef.current
    let next: DesktopConversationMessage[]
    if (currentId && previous.some(message => message.id === currentId)) {
      next = previous.map(message => message.id === currentId ? { ...message, text: message.text + text } : message)
    } else {
      const id = newMessageId()
      assistantRef.current = id
      next = [...previous, { id, role: "assistant", text, createdAt: new Date().toISOString() }]
    }
    messagesRef.current = next
    setMessages(next)
    if (loadedRef.current) {
      saveVersionRef.current += 1
      dirtyRef.current = true
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = window.setTimeout(() => { saveTimerRef.current = null; void saveNow(messagesRef.current) }, 450)
    }
  }, [saveNow])

  const refreshEvents = useCallback(async () => {
    // Serial: never overlap a slow read with the next poll tick. A dropped tick
    // is fine — the interval will fire again.
    if (!shouldStartRefresh(eventsRefreshInFlightRef.current)) return
    eventsRefreshInFlightRef.current = true
    // Snapshot the conversation this refresh belongs to. After every await we
    // re-check it so a switched conversation never receives stale results.
    const forConversationId = conversationId
    try {
      const result = await bridge.listConversationEvents(forConversationId, 200)
      if (isRefreshStale(forConversationId, activeConversationIdRef.current)) return
      if (result.ok) { setEvents(result.events || []); setEventsError(null) }
      else setEventsError(result.error || "读取子 Agent 对话失败")
    } catch (caught) {
      if (isRefreshStale(forConversationId, activeConversationIdRef.current)) return
      setEventsError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      if (!isRefreshStale(forConversationId, activeConversationIdRef.current)) setEventsLoading(false)
    }
    // Pull the authoritative ledger status for THIS conversation's dispatches
    // so the feed can distinguish a platform-accepted send from a final reply.
    // Scope by conversationId to never read another conversation's dispatches.
    try {
      const ledger = await bridge.listDispatchLedger(200)
      if (isRefreshStale(forConversationId, activeConversationIdRef.current)) return
      if (ledger.ok && Array.isArray(ledger.dispatches)) {
        const statusById: Record<string, string> = {}
        for (const dispatch of ledger.dispatches) {
          if (!dispatch.id || !dispatch.status) continue
          if (dispatch.conversationId && dispatch.conversationId !== forConversationId) continue
          statusById[dispatch.id] = dispatch.status
        }
        setLedgerDispatchStatus(statusById)
      }
    } catch {} finally {
      eventsRefreshInFlightRef.current = false
    }
  }, [bridge, conversationId])

  const refreshQuotas = useCallback(async () => {
    try {
      const result = await bridge.getQuotas({ refresh: false })
      if (result.ok && result.platforms) setQuotas(result.platforms)
    } catch {}
  }, [bridge])

  useEffect(() => {
    let cancelled = false
    loadedRef.current = false
    dirtyRef.current = false
    messagesRef.current = []
    setMessages([])
    setLoading(true)
    setLoadError(null)
    setError(null)
    setActivity("")
    setInput("")
    setSending(false)
    setPhase("idle")
    setWaitingWorker(null)
    setWorkerProgress({})
    setSessionId(null)
    setQuotas([])
    setWorkerNotice("")
    setShowWorkers(false)
    setWorkerDraft([])
    setWorkerError(null)
    setWorkerSaving(false)
    setWorkerModelDrafts({})
    setWorkerModelCatalogs({})
    setWorkerModelErrors({})
    setWorkerModelLoading({})
    setNativeHistoryOpen(false)
    setNativeHistory(null)
    setNativeHistoryLoading(false)
    setCacheRebuildBusy(false)
    setCacheRebuildNotice(null)
    setWorkerFilter("all")
    setPendingAttachments([])
    setAttachmentBusy(false)
    setAttachmentError(null)
    setDragActive(false)
    setModelCatalog(null)
    setModelSelection({})
    setModelError(null)
    setModelNotice("")
    setModelDialog(null)
    setModelDraft("")
    setModelSaving(false)
    ;(async () => {
      try {
        const result = await bridge.readConversation(conversationId)
        if (cancelled) return
        if (!result.ok || !result.conversation) throw new Error(result.error || "读取会话失败")
        const record = result.conversation
        const initial = record.messages || []
        messagesRef.current = initial
        loadedRef.current = true
        setMessages(initial)
        setConversation(record)
        conversationRef.current = record
        setWorkerModelDrafts({ ...(record.workerModels || {}) })
        setModelSelection(record.mainModel || {})
        setSessionId(record.mainSessionId || null)
        setLoading(false)
        const status = await bridge.getMainAgentStatus().catch(() => null)
        if (!cancelled && status && status.running && status.sessionId) {
          setSessionId(status.sessionId)
          setPhase(status.busy ? "busy" : "ready")
        }
        if (!cancelled) setPermissionRequest(status && status.permission ? status.permission : null)
      } catch (caught) {
        if (!cancelled) {
          setLoadError(caught instanceof Error ? caught.message : String(caught))
          setLoading(false)
        }
      }
    })()
    void refreshEvents()
    void refreshQuotas()
    return () => { cancelled = true }
  }, [bridge, conversationId, refreshEvents, refreshQuotas])

  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') void refreshQuotas() }
    const timer = window.setInterval(tick, 60000)
    window.addEventListener('focus', tick)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', tick)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [refreshQuotas])

  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    textarea.style.height = "auto"
    textarea.style.height = Math.min(textarea.scrollHeight, 132) + "px"
  }, [input, loading])

  // Keep the last message above the floating composer as it grows with attachments.
  useEffect(() => {
    const composer = composerRef.current
    const pane = mainScrollRef.current
    if (!composer || !pane) return
    const apply = () => { pane.style.paddingBottom = Math.ceil(composer.getBoundingClientRect().height + 22) + "px" }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(composer)
    return () => observer.disconnect()
  }, [loading])

  useEffect(() => () => {
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url)
    previewUrlsRef.current = []
  }, [])

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) { window.clearTimeout(saveTimerRef.current); saveTimerRef.current = null }
      flushSave()
    }
  }, [flushSave])

  useEffect(() => {
    if (!bridge || typeof bridge.onMainAgentEvent !== "function") {
      setPhase("error")
      setError("当前客户端不支持主 Agent 会话")
      return
    }
    const unsubscribe = bridge.onMainAgentEvent((event: DesktopMainAgentEvent) => {
      if (event.type === "permission-request" && event.requestId) {
        setPermissionRequest({ requestId: event.requestId, title: event.title || "主 Agent 请求执行工具操作", detail: event.detail, options: Array.isArray(event.options) ? event.options : [] })
        setActivity("等待你决定是否授权这次工具操作")
        return
      }
      if (event.type === "permission-resolved" && event.requestId) {
        setPermissionRequest(current => current && current.requestId === event.requestId ? null : current)
        return
      }
      if (event.type === "status") {
        if (typeof event.sessionId === "string" || event.sessionId === null) setSessionId(event.sessionId || null)
        if (event.exited) { setPhase("error"); setError("主 Agent 进程已断开；已有消息保留，可以重新连接。"); return }
        if (event.stopped) { setPhase("stopped"); setActivity(""); return }
        if (event.starting) { setPhase("starting"); return }
        if (event.busy) { setPhase("busy"); return }
        if (event.running) { setPhase("ready"); setError(null); return }
      }
      if (event.type === "notice" && event.message) pushMessage("system", event.message)
      if (event.type === "worker-state") {
        if (event.state === "alert" && event.message) {
          setWaitingWorker(null)
          pushMessage("system", event.message)
          return
        }
        setWaitingWorker(event.state === "waiting"
          ? { platformId: (event.platformId || "workbuddy") as DesktopPlatformId, taskId: event.taskId || null, dispatchId: event.dispatchId || null }
          : null)
        return
      }
      if (event.type === "worker-result" && event.message) {
        const progressId = event.dispatchId
        if (progressId) {
          setWorkerProgress(current => {
            if (!current[progressId]) return current
            const next = { ...current }
            delete next[progressId]
            return next
          })
        }
        setWaitingWorker(null)
        pushMessage("system", event.message)
        return
      }
      if (event.type === "worker-progress") {
        const progressId = event.dispatchId
        if (progressId) {
          setWorkerProgress(current => ({
            ...current,
            [progressId]: { state: event.state, elapsedSec: event.elapsedSec, stalledSec: event.stalledSec, message: event.message },
          }))
        }
        return
      }
      if (event.type === "error") {
        const message = event.message || "主 Agent 出错"
        setError(message)
        pushMessage("system", "主 Agent 出错：" + message)
      }
      if (event.type === "update") {
        if (event.sessionUpdate === "agent_message_chunk" && event.text) appendAssistant(event.text)
        if (event.sessionUpdate === "agent_thought_chunk") setActivity("主 Agent 正在思考")
        else if (event.sessionUpdate === "tool_call" || event.sessionUpdate === "tool_call_update") {
          const detail = event.update && typeof event.update === "object" ? (event.update as { title?: string; kind?: string; status?: string }) : null
          const toolName = detail && (detail.title || detail.kind) ? "：" + (detail.title || detail.kind) : ""
          if (detail && detail.status === "failed") setActivity("主 Agent 的工具调用失败，正在处理")
          else if (detail && (detail.status === "completed" || detail.status === "success")) setActivity("主 Agent 已收到工具结果，正在继续")
          else setActivity("主 Agent 正在调用工具" + toolName)
        } else setActivity("")
      }
    })
    return unsubscribe
  }, [appendAssistant, bridge, pushMessage])

  useEffect(() => {
    // Fast poll while the main agent is actively working; a slower bounded poll
    // otherwise, so a worker's late ledger result still surfaces after the main
    // turn goes idle (the feed must keep tracking an in-flight dispatch).
    const fast = sending || phase === "busy" || phase === "starting"
    const interval = fast ? 1400 : 5000
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refreshEvents() }, interval)
    return () => window.clearInterval(timer)
  }, [phase, refreshEvents, sending])

  useEffect(() => {
    const el = mainScrollRef.current
    if (el && stickMainRef.current) el.scrollTop = el.scrollHeight
  }, [messages, activity, phase])

  useEffect(() => {
    const observer = new ResizeObserver(entries => {
      for (const { target } of entries) {
        const stick = target === mainScrollRef.current ? stickMainRef : stickEventsRef
        if (stick.current) target.scrollTop = target.scrollHeight
      }
    })
    if (mainScrollRef.current) observer.observe(mainScrollRef.current)
    if (eventsScrollRef.current) observer.observe(eventsScrollRef.current)
    return () => observer.disconnect()
  }, [])

  const workerIds = conversation?.group.workerPlatformIds || []
  const mainPlatformId = conversation?.group.mainPlatformId || null
  const mainInfo = mainPlatformId ? platforms.find(item => item.platformId === mainPlatformId) || null : null
  const mainName = mainPlatformId ? resolvePlatform(mainPlatformId).label : "主 Agent"
  const hasSavedSession = Boolean(conversation?.mainSessionId)
  const waitingWorkerLabel = waitingWorker ? resolvePlatform(waitingWorker.platformId).label : ""
  const mainAgentWaiting = Boolean(waitingWorker) && (phase === "ready" || phase === "idle")
  const mainPhaseLabel = mainAgentWaiting
    ? "等待 " + waitingWorkerLabel + " 完成" + (waitingWorker && waitingWorker.taskId ? " · " + waitingWorker.taskId : "")
    : phaseText(phase, hasSavedSession, loading)
  const mainHeaderStatus = mainAgentWaiting
    ? "等待 " + waitingWorkerLabel
    : phase === "idle" && hasSavedSession ? "旧会话" : mainPhaseLabel
  const mainHeaderTitle = mainPhaseLabel + (sessionId ? " · 会话 " + sessionId : "")
  const filteredEvents = useMemo(() => {
    const latest = new Map<string, DesktopSkillAssignment>()
    events.forEach((event, index) => {
      const key = event.dispatchId ? "dispatch:" + event.dispatchId : "event:" + index
      latest.set(key, event)
    })
    const unique = [...latest.values()].sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")))
    return workerFilter === "all" ? unique : unique.filter(event => event.platformId === workerFilter)
  }, [events, workerFilter])
  const filteredWorkers = useMemo(() => workerIds.map(platformId => ({ platformId, count: events.filter(event => event.platformId === platformId).length })), [events, workerIds])

  useEffect(() => {
    const el = eventsScrollRef.current
    if (el && stickEventsRef.current) el.scrollTop = el.scrollHeight
  }, [filteredEvents, workerFilter, activity, phase])

  const workerActivity = activity.match(/mcp__agenthub__(dsh|workbuddy|codex|doubao)_send/)?.[1]
  const runnable = mainPlatformId !== null && (mainInfo?.roleCapabilities?.main ?? ["dsh", "codex", "workbuddy", "doubao"].includes(mainPlatformId))
  const mainCanDispatch = mainInfo?.roleCapabilities?.dispatch !== false
  const workersBusy = sending || phase === "busy" || phase === "starting"
  const canSend = Boolean(conversation) && loadedRef.current && !loading && runnable && !sending && phase !== "busy" && phase !== "starting" && !attachmentBusy && (Boolean(input.trim()) || pendingAttachments.length > 0)

  const startMain = useCallback(async (): Promise<boolean> => {
    setError(null)
    setPhase("starting")
    try {
      const result = await bridge.startMainAgent()
      if (!result.ok) {
        setPhase("error")
        setError(result.error || "主 Agent 启动失败")
        return false
      }
      setSessionId(result.sessionId || null)
      setPhase(result.busy ? "busy" : "ready")
      const current = conversationRef.current
      if (current && result.sessionId && current.mainSessionId !== result.sessionId) {
        const next = { ...current, mainSessionId: result.sessionId }
        conversationRef.current = next
        setConversation(next)
      }
      return true
    } catch (caught) {
      setPhase("error")
      setError(caught instanceof Error ? caught.message : String(caught))
      return false
    }
  }, [bridge])

  const resolvePermission = useCallback(async (optionId: string | null) => {
    const request = permissionRequest
    if (!request || permissionBusy) return
    setPermissionBusy(true)
    try {
      const result = await bridge.resolveMainAgentPermission(request.requestId, optionId)
      if (!result.ok) setError(result.error || "无法处理授权请求")
      else setPermissionRequest(null)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setPermissionBusy(false)
    }
  }, [bridge, permissionBusy, permissionRequest])

  const send = useCallback(async () => {
    const text = input.trim()
    if (!canSend || (!text && !pendingAttachments.length) || !conversation) return
    const messageAttachments: DesktopConversationAttachment[] = pendingAttachments.map(attachment => ({
      id: attachment.id, name: attachment.name, mime: attachment.mime, kind: attachment.kind, size: attachment.size, storedName: attachment.storedName,
      ...(attachment.previewUrl ? { previewDataUrl: attachment.previewUrl } : {}),
    }))
    const outgoingAttachments: DesktopConversationAttachment[] = messageAttachments.map(attachment => ({
      id: attachment.id, name: attachment.name, mime: attachment.mime, kind: attachment.kind, size: attachment.size, storedName: attachment.storedName,
    }))
    assistantRef.current = null
    stickMainRef.current = true
    stickEventsRef.current = true
    pushMessage("user", text, messageAttachments)
    setInput("")
    setPendingAttachments([])
    setAttachmentError(null)
    setSending(true)
    setError(null)
    try {
      if (phase === "idle" || phase === "error" || phase === "stopped" || !sessionId) {
        const started = await startMain()
        if (!started) {
          pushMessage("system", "主 Agent 未能连接，消息没有发送成功。")
          return
        }
      }
      const result = await bridge.sendMainAgentMessage(text, outgoingAttachments)
      if (!result.ok) {
        const message = result.error || "主 Agent 响应失败"
        setError(message)
        pushMessage("system", "发送失败：" + message)
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setError(message)
      pushMessage("system", "发送失败：" + message)
    } finally {
      setSending(false)
      setActivity("")
      await saveNow(messagesRef.current, true)
      await Promise.allSettled([refreshEvents(), refreshQuotas()])
    }
  }, [bridge, canSend, conversation, input, pendingAttachments, phase, pushMessage, refreshEvents, refreshQuotas, saveNow, sending, sessionId, startMain])


  const handleSubmit = useCallback((event: FormEvent) => {
    event.preventDefault()
    void send()
  }, [send])

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void send()
    }
  }, [send])

  useEffect(() => {
    if (phase !== "stopped" || !workerIds.includes("dsh")) return
    // The ACP child can still be draining its session when Codex exits.
    const timer = window.setTimeout(() => { void refreshEvents() }, 3000)
    return () => window.clearTimeout(timer)
  }, [phase, refreshEvents, workerIds])

  const stopMain = useCallback(async () => {
    try {
      const result = await bridge.stopMainAgent()
      if (!result.ok) throw new Error(result.error || "停止主 Agent 失败")
      setPhase("stopped")
      setActivity("")
    }
    catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)) }
  }, [bridge])

  const launchWorker = useCallback(async (platformId: DesktopPlatformId) => {
    if (!platformBridge || launchingWorker) return
    setLaunchingWorker(platformId)
    setWorkerNotice("")
    try {
      const result = await platformBridge.launchPlatform(platformId)
      const message = result && result.message ? result.message : "正在启动子 Agent。"
      setWorkerNotice(message)
      await new Promise(resolve => setTimeout(resolve, 2500))
      await onRefreshPlatforms()
      window.setTimeout(() => setWorkerNotice(previous => previous === message ? "" : previous), 7000)
    } catch (caught) {
      setWorkerNotice(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLaunchingWorker(null)
    }
  }, [launchingWorker, onRefreshPlatforms, platformBridge])

  const loadWorkerModelOptions = useCallback(async (platformId: DesktopPlatformId, requestedModel?: string) => {
    setWorkerModelLoading(previous => ({ ...previous, [platformId]: true }))
    setWorkerModelErrors(previous => ({ ...previous, [platformId]: "" }))
    try {
      const result = await bridge.getConversationWorkerModelOptions(conversationId, platformId, requestedModel)
      if (!result.ok) throw new Error(result.error || "读取子 Agent 模型目录失败")
      setWorkerModelCatalogs(previous => ({ ...previous, [platformId]: result }))
    } catch (caught) {
      setWorkerModelErrors(previous => ({ ...previous, [platformId]: caught instanceof Error ? caught.message : String(caught) }))
    } finally {
      setWorkerModelLoading(previous => ({ ...previous, [platformId]: false }))
    }
  }, [bridge, conversationId])

  const openNativeHistory = useCallback(async () => {
    setNativeHistoryOpen(true)
    setNativeHistoryLoading(true)
    setNativeHistory(null)
    setCacheRebuildNotice(null)
    try {
      setNativeHistory(await bridge.getConversationNativeHistory(conversationId))
    } catch (caught) {
      setNativeHistory({ ok: false, error: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      setNativeHistoryLoading(false)
    }
  }, [bridge, conversationId])

  const rebuildNativeCache = useCallback(async () => {
    if (!nativeHistory || !nativeHistory.ok || cacheRebuildBusy) return
    if (nativeHistory.sourceIncomplete) {
      setCacheRebuildNotice("平台原生日志来源不完整（包含被跳过或无法解析的记录），当前本地缓存保持不变，不能重建。")
      return
    }
    if (sending || phase === "busy" || phase === "starting") {
      setCacheRebuildNotice("主 Agent 正在运行，请等待本轮结束后再重建本地缓存。")
      return
    }
    if (typeof window !== "undefined" && typeof window.confirm === "function" && !window.confirm("将用平台原生记录重建当前对话的 AgentHub 本地消息缓存。旧的本地缓存会先备份到本机；附件只会在角色和文本匹配时保留。确定继续？")) return
    setCacheRebuildBusy(true)
    setCacheRebuildNotice(null)
    if (saveTimerRef.current !== null) { window.clearTimeout(saveTimerRef.current); saveTimerRef.current = null }
    try {
      // Persist the latest in-memory messages first so the backend backup includes them.
      const saved = await bridge.saveConversationMessages(conversationId, messagesRef.current)
      if (!saved.ok) throw new Error(saved.error || "保存本地缓存失败")
      if (activeConversationIdRef.current !== conversationId) return
      saveVersionRef.current += 1
      dirtyRef.current = false
      const result = await bridge.rebuildConversationCache(conversationId)
      if (!result.ok || !result.conversation) throw new Error(result.error || "重建本地缓存失败")
      if (activeConversationIdRef.current !== conversationId) return
      const record = result.conversation
      const unmatched = (result.unmatchedLocalMessages || 0) + (result.unmatchedSystemMessages || 0)
      saveVersionRef.current += 1
      messagesRef.current = record.messages
      loadedRef.current = true
      setMessages(record.messages)
      setConversation(record)
      conversationRef.current = record
      const { messages: _rebuiltMessages, ...summary } = record
      onConversationUpdated(summary)
      setCacheRebuildNotice("已按平台原生记录重建 " + (result.rebuiltCount || 0) + " 条本地消息" +
        (result.preservedAttachments ? "，保留 " + result.preservedAttachments + " 个附件引用" : "") +
        (unmatched || result.unmatchedAttachments
          ? "；" + unmatched + " 条本地消息/系统提示未出现在原生记录中，已随旧缓存备份" + (result.unmatchedAttachments ? "（含 " + result.unmatchedAttachments + " 个附件引用）" : "")
          : "") +
        (result.ambiguousMessages ? "；" + result.ambiguousMessages + " 条因角色与文本重复，未自动保留附件/原时间" : "") +
        "。旧缓存备份：" + (result.backupFile || "本机 cache-backups") +
        (result.backupRetention && !result.backupRetention.error
          ? "；cache-backups 自动保留最近 " + result.backupRetention.limit + " 份、总量不超过 " + Math.round((result.backupRetention.maxBytes || 0) / (1024 * 1024)) + " MiB（至少保留刚创建的一份；本次清理 " + (result.backupRetention.removed || 0) + " 份）"
          : ""))
    } catch (caught) {
      if (activeConversationIdRef.current === conversationId) setCacheRebuildNotice(caught instanceof Error ? caught.message : String(caught))
    } finally {
      if (activeConversationIdRef.current === conversationId) setCacheRebuildBusy(false)
    }
  }, [bridge, conversationId, nativeHistory, cacheRebuildBusy, sending, phase, onConversationUpdated])
  const openNativePicker = useCallback(async (platformId: DesktopPlatformId) => {
    setNativePickerQuery("")
    setNativePicker({ platformId, loading: true, error: null, items: [], currentId: null, busyId: null })
    try {
      const result = await bridge.listNativeWorkerSessions(platformId)
      if (!result.ok) throw new Error(result.error || "读取原生会话失败")
      setNativePicker({ platformId, loading: false, error: null, items: Array.isArray(result.items) ? result.items : [], currentId: result.currentId || null, busyId: null })
    } catch (caught) {
      setNativePicker({ platformId, loading: false, error: caught instanceof Error ? caught.message : String(caught), items: [], currentId: null, busyId: null })
    }
  }, [bridge])

  const chooseNativeChat = useCallback(async (item: DesktopNativeChatItem) => {
    if (!nativePicker || nativePicker.busyId) return
    const platformId = nativePicker.platformId
    const platformLabel = resolvePlatform(platformId).label
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm('确认把当前对话的 ' + platformLabel + ' 子 Agent 目标切换到“' + (item.title || '未命名会话') + '”？从下一次派发开始生效；如果仍有在途或待核实的派发，将拒绝切换。')) return
    setNativePickerQuery("")
    setNativePicker(previous => previous ? { ...previous, busyId: item.id, error: null } : previous)
    try {
      const result = await bridge.bindNativeWorkerSession(conversationId, platformId, item.id)
      if (!result.ok) throw new Error(result.error || "绑定原生会话失败")
      setWorkerBindings(previous => ({ ...previous, [platformId]: { sessionId: item.id, title: item.title } }))
      setNativePicker(null)
      const notice = resolvePlatform(platformId).label + " 子 Agent 已切换到所选原生会话；从下次派发起生效。"
      setWorkerNotice(notice)
      window.setTimeout(() => setWorkerNotice(previous => previous === notice ? "" : previous), 7000)
    } catch (caught) {
      setNativePicker(previous => previous ? { ...previous, busyId: null, error: caught instanceof Error ? caught.message : String(caught) } : previous)
    }
  }, [bridge, conversationId, nativePicker])
  const openWorkerEditor = useCallback(() => {
    if (!conversation) return
    const ids = mainCanDispatch ? workerIds : []
    const savedModels = { ...(conversation.workerModels || {}) }
    setWorkerDraft(ids)
    setWorkerModelDrafts(savedModels)
    setWorkerModelCatalogs({})
    setWorkerModelErrors({})
    setWorkerModelLoading({})
    setWorkerError(null)
    setShowWorkers(true)
    setWorkerBindings({})
    void bridge.listDispatchLedger(120).then(result => {
      if (!result || !result.ok) return
      const bindings: Record<string, { sessionId: string; title: string }> = {}
      for (const binding of result.workerSessions || []) {
        if (binding.conversationId === conversationId && (binding.platformId === 'workbuddy' || binding.platformId === 'doubao')) bindings[binding.platformId] = { sessionId: binding.sessionId, title: binding.title || "" }
      }
      setWorkerBindings(bindings)
    }).catch(() => {})
    for (const platformId of ids) void loadWorkerModelOptions(platformId, savedModels[platformId] && savedModels[platformId].model || undefined)
  }, [bridge, conversation, conversationId, loadWorkerModelOptions, mainCanDispatch, workerIds])

  const toggleWorkerDraft = useCallback((platformId: DesktopPlatformId) => {
    setWorkerError(null)
    if (workerDraft.includes(platformId)) {
      setWorkerDraft(workerDraft.filter(id => id !== platformId))
      return
    }
    setWorkerDraft([...workerDraft, platformId])
    if (!workerModelCatalogs[platformId]) void loadWorkerModelOptions(platformId)
  }, [loadWorkerModelOptions, workerDraft, workerModelCatalogs, workerModelDrafts])

  const changeWorkerModel = useCallback((platformId: DesktopPlatformId, value: string) => {
    const option = (workerModelCatalogs[platformId]?.models || []).find(item => item.value === value)
    setWorkerModelDrafts(previous => ({ ...previous, [platformId]: value ? { model: value, modelLabel: option?.label || value } : {} }))
    setWorkerModelErrors(previous => ({ ...previous, [platformId]: "" }))
    void loadWorkerModelOptions(platformId, value || undefined)
  }, [loadWorkerModelOptions, workerModelCatalogs])

  const changeWorkerEffort = useCallback((platformId: DesktopPlatformId, value: string) => {
    const option = (workerModelCatalogs[platformId]?.efforts || []).find(item => item.value === value)
    setWorkerModelDrafts(previous => {
      const currentDraft = { ...(previous[platformId] || {}) }
      if (value) { currentDraft.effort = value; currentDraft.effortLabel = option?.label || value }
      else { delete currentDraft.effort; delete currentDraft.effortLabel }
      return { ...previous, [platformId]: currentDraft }
    })
  }, [workerModelCatalogs])

  const workerDirty = workerDraft.length !== workerIds.length || workerDraft.some(id => !workerIds.includes(id))
  const workerModelDirty = workerDraft.some(platformId => {
    const draft = workerModelDrafts[platformId] || {}
    const saved = (conversation && conversation.workerModels && conversation.workerModels[platformId]) || {}
    return (draft.model || "") !== (saved.model || "") || (draft.effort || "") !== (saved.effort || "")
  })

  const saveWorkers = useCallback(async () => {
    if (!conversation || workerSaving) return
    setWorkerSaving(true)
    setWorkerError(null)
    const applied: string[] = []
    try {
      let summary: DesktopConversationSummary | null = null
      if (workerDirty) {
        const result = await bridge.updateConversationWorkers(conversationId, workerDraft)
        if (!result.ok || !result.conversation) throw new Error(result.error || "更新子 Agent 失败")
        summary = result.conversation
        applied.push("团队与启用平台")
        if (workerFilter !== "all" && !summary.group.workerPlatformIds.includes(workerFilter)) setWorkerFilter("all")
      }
      for (const platformId of workerDraft) {
        const draft = workerModelDrafts[platformId] || {}
        const saved = (conversation.workerModels && conversation.workerModels[platformId]) || {}
        if ((draft.model || "") === (saved.model || "") && (draft.effort || "") === (saved.effort || "")) continue
        const result = await bridge.updateConversationWorkerModel(conversationId, platformId, { model: draft.model || "", effort: draft.effort || "" })
        if (!result.ok || !result.conversation) throw new Error(result.error || "保存子 Agent 模型失败")
        summary = result.conversation
        applied.push(resolvePlatform(platformId).label + " 模型")
      }
      if (summary) {
        const previous = conversationRef.current
        if (previous) {
          const merged: DesktopConversation = { ...previous, group: summary.group, workerModels: summary.workerModels, updatedAt: summary.updatedAt }
          conversationRef.current = merged
          setConversation(merged)
        }
        onConversationUpdated(summary)
      }
      setShowWorkers(false)
      const notice = workerDirty ? "子 Agent 已更新，下一条消息起生效。" : "子 Agent 模型设置已更新，下一条消息起生效。"
      setWorkerNotice(notice)
      window.setTimeout(() => setWorkerNotice(previous => previous === notice ? "" : previous), 7000)
      await refreshEvents()
    } catch (caught) {
      const failure = caught instanceof Error ? caught.message : String(caught)
      let restored = false
      try {
        // Team and per-platform models are saved as separate IPC calls. If a
        // later call fails, earlier calls already took effect; reload the real
        // saved state and tell the user exactly what happened instead of
        // leaving the modal showing an older or partially updated draft.
        const reloaded = await bridge.readConversation(conversationId)
        if (reloaded.ok && reloaded.conversation) {
          const record = reloaded.conversation
          conversationRef.current = record
          setConversation(record)
          setWorkerDraft((record.group.workerPlatformIds || []).filter(id => id !== record.group.mainPlatformId))
          setWorkerModelDrafts({ ...(record.workerModels || {}) })
          if (workerFilter !== "all" && !record.group.workerPlatformIds.includes(workerFilter)) setWorkerFilter("all")
          restored = true
        }
      } catch {}
      setWorkerError((applied.length ? "部分更改已生效（" + applied.join("、") + "）；" : "") + "保存失败：" + failure + (restored ? "。已重新读取当前实际配置。" : "。请刷新以确认实际配置。"))
    } finally {
      setWorkerSaving(false)
    }
  }, [bridge, conversation, conversationId, onConversationUpdated, refreshEvents, workerDirty, workerDraft, workerFilter, workerModelDrafts, workerSaving])

  const addFiles = useCallback(async (files: File[]) => {
    if (!files.length || attachmentBusy) return
    setAttachmentError(null)
    let total = pendingAttachments.reduce((sum, item) => sum + item.size, 0)
    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_BYTES) { setAttachmentError("单个附件不能超过 12MB：" + file.name); return }
      total += file.size
      if (total > MAX_ATTACHMENT_TOTAL_BYTES) { setAttachmentError("当前待发送附件总量不能超过 40MB"); return }
    }
    setAttachmentBusy(true)
    try {
      const payload = await Promise.all(files.map(async (file, index) => ({ name: file.name || ("粘贴附件-" + (index + 1)), mime: file.type || "application/octet-stream", dataBase64: await readFileBase64(file) })))
      const result = await bridge.importConversationAttachments(conversationId, payload)
      if (!result.ok || !result.attachments) throw new Error(result.error || "保存附件失败")
      const next = result.attachments.map((attachment, index) => {
        const file = files[index]
        let previewUrl: string | undefined
        if (attachment.kind === "image") { previewUrl = URL.createObjectURL(file); previewUrlsRef.current.push(previewUrl) }
        return { ...attachment, ...(previewUrl ? { previewUrl } : {}) }
      })
      setPendingAttachments(previous => [...previous, ...next])
    } catch (caught) {
      setAttachmentError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setAttachmentBusy(false)
      if (fileInputRef.current) fileInputRef.current.value = ""
    }
  }, [attachmentBusy, bridge, conversationId, pendingAttachments])

  const removePendingAttachment = useCallback((id: string) => {
    setPendingAttachments(previous => {
      const target = previous.find(item => item.id === id)
      if (target && target.previewUrl) {
        URL.revokeObjectURL(target.previewUrl)
        previewUrlsRef.current = previewUrlsRef.current.filter(url => url !== target.previewUrl)
      }
      return previous.filter(item => item.id !== id)
    })
  }, [])

  const handlePaste = useCallback((event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.files || [])
    if (!files.length) return
    event.preventDefault()
    void addFiles(files)
  }, [addFiles])

  const handleDragOver = useCallback((event: ReactDragEvent<HTMLElement>) => {
    if (!event.dataTransfer || !Array.from(event.dataTransfer.types || []).includes("Files")) return
    event.preventDefault()
    event.dataTransfer.dropEffect = "copy"
    setDragActive(true)
  }, [])

  const handleDragLeave = useCallback((event: ReactDragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragActive(false)
  }, [])

  const handleDrop = useCallback((event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault()
    setDragActive(false)
    const files = Array.from(event.dataTransfer?.files || [])
    if (files.length) void addFiles(files)
  }, [addFiles])

  const loadModelCatalog = useCallback(async (): Promise<DesktopConversationModelOptionsResult | null> => {
    setModelLoading(true)
    setModelError(null)
    setModelErrorCode(null)
    try {
      const result = await bridge.getConversationModelOptions(conversationId)
      if (!result.ok) {
        const failure = new Error(result.error || "读取平台模型失败") as Error & { code?: string }
        failure.code = result.errorCode
        throw failure
      }
      setModelCatalog(result)
      setModelSelection(result.current || {})
      return result
    } catch (caught) {
      setModelError(caught instanceof Error ? caught.message : String(caught))
      setModelErrorCode(caught && typeof (caught as { code?: string }).code === "string" ? (caught as { code?: string }).code || null : null)
      return null
    } finally {
      setModelLoading(false)
    }
  }, [bridge, conversationId])

  const openModelPicker = useCallback(async (mode: "model" | "effort") => {
    if (!conversation || workersBusy || attachmentBusy || modelLoading || modelSaving) return
    setModelDialog(mode)
    setModelDraft("")
    setModelCatalog(null)
    setModelError(null)
    setModelErrorCode(null)
    const result = await loadModelCatalog()
    if (result) setModelDraft(mode === "model" ? result.current?.model || "" : result.current?.effort || "")
  }, [attachmentBusy, conversation, loadModelCatalog, modelLoading, modelSaving, workersBusy])

  const saveModelChoice = useCallback(async () => {
    if (!conversation || !modelDialog || !modelCatalog || !modelDraft || modelSaving) return
    const mode = modelDialog
    const currentValue = mode === "model" ? modelCatalog.current?.model || "" : modelCatalog.current?.effort || ""
    if (modelDraft === currentValue) return
    setModelSaving(true)
    setModelError(null)
    try {
      const result = mode === "model"
        ? await bridge.updateConversationModel(conversationId, { model: modelDraft })
        : await bridge.updateConversationModel(conversationId, { effort: modelDraft })
      if (!result.ok || !result.conversation) throw new Error(result.error || "保存模型设置失败")
      const summary = result.conversation
      const previous = conversationRef.current
      if (previous) {
        const merged: DesktopConversation = { ...previous, mainModel: summary.mainModel ?? previous.mainModel ?? null }
        conversationRef.current = merged
        setConversation(merged)
      }
      onConversationUpdated(summary)
      setModelSelection(summary.mainModel || {})
      setModelCatalog(null)
      setModelDialog(null)
      setModelDraft("")
      const message = mode === "model" ? "模型已更新，下一条消息生效。" : "推理强度已更新，下一条消息生效。"
      setModelNotice(message)
      window.setTimeout(() => setModelNotice(previous => previous === message ? "" : previous), 4500)
    } catch (caught) {
      setModelError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setModelSaving(false)
    }
  }, [bridge, conversation, conversationId, modelCatalog, modelDialog, modelDraft, modelSaving, onConversationUpdated])

  const clearMainModel = useCallback(async () => {
    if (!conversation || !conversation.mainModel || modelSaving || modelLoading) return
    setModelSaving(true)
    setModelError(null)
    setModelErrorCode(null)
    try {
      const result = await bridge.clearConversationModel(conversationId)
      if (!result.ok || !result.conversation) throw new Error(result.error || "清除模型设置失败")
      const summary = result.conversation
      const previous = conversationRef.current
      if (previous) {
        const merged: DesktopConversation = { ...previous, mainModel: summary.mainModel ?? null }
        conversationRef.current = merged
        setConversation(merged)
      }
      onConversationUpdated(summary)
      setModelSelection(summary.mainModel || {})
      setModelCatalog(null)
      setModelDraft("")
      setModelNotice("已清除保存的主 Agent 模型设置；下一次连接将使用平台当前模型。")
      const reloaded = await loadModelCatalog()
      if (reloaded) setModelDraft(modelDialog === "model" ? reloaded.current?.model || "" : reloaded.current?.effort || "")
    } catch (caught) {
      setModelError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setModelSaving(false)
    }
  }, [bridge, conversation, conversationId, loadModelCatalog, modelDialog, modelLoading, modelSaving, onConversationUpdated])

  const resetMainSessionBinding = useCallback(async () => {
    if (!conversation || modelSaving || modelLoading) return
    setModelSaving(true)
    setModelError(null)
    setModelErrorCode(null)
    try {
      const result = await bridge.resetConversationSession(conversationId)
      if (!result.ok || !result.conversation) throw new Error(result.error || "解除旧会话绑定失败")
      const summary = result.conversation
      const previous = conversationRef.current
      if (previous) {
        const merged: DesktopConversation = { ...previous, mainSessionId: summary.mainSessionId ?? null, mainModel: summary.mainModel ?? previous.mainModel ?? null }
        conversationRef.current = merged
        setConversation(merged)
      }
      onConversationUpdated(summary)
      setModelSelection(summary.mainModel || {})
      setModelCatalog(null)
      setModelDraft("")
      setModelNotice("已解除旧会话绑定；平台旧记录仍保留，下一次连接会新建 DSH 会话。")
      const reloaded = await loadModelCatalog()
      if (reloaded) setModelDraft(modelDialog === "model" ? reloaded.current?.model || "" : reloaded.current?.effort || "")
    } catch (caught) {
      setModelError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setModelSaving(false)
    }
  }, [bridge, conversation, conversationId, loadModelCatalog, modelDialog, modelLoading, modelSaving, onConversationUpdated])

  useEffect(() => {
    if (!modelDialog || !modelCatalog || modelLoading) return
    const input = document.querySelector("dialog.mvp-modal-backdrop .mvp-model-option input") as HTMLInputElement | null
    if (input) input.focus({ preventScroll: true })
  }, [modelDialog, modelCatalog, modelLoading])
  const currentModelLabel = modelSelection.modelLabel || "模型"
  const currentEffortLabel = modelSelection.effortLabel || "推理强度"
  const showEffortButton = mainPlatformId !== "workbuddy" && (!modelCatalog || (modelCatalog.efforts || []).length > 0)
  const modelBusy = workersBusy || attachmentBusy || modelLoading || modelSaving
  const modelPickerOptions = modelDialog === "model" ? modelCatalog?.models || [] : modelCatalog?.efforts || []
  const modelPickerCurrent = modelDialog === "model" ? modelCatalog?.current?.model || "" : modelCatalog?.current?.effort || ""
  const mainSavedModelMismatch = Boolean(conversation?.mainModel && ((conversation.mainModel.model || "") !== (modelCatalog?.current?.model || "") || (conversation.mainModel.effort || "") !== (modelCatalog?.current?.effort || "")))
  const cwdMismatch = modelErrorCode === "DSH_RESUME_CWD_MISMATCH"
  return (
    <section className="mvp-view mvp-conversation-view" aria-label="会话">
      <header className="mvp-conversation-head">
        <div className="mvp-conversation-title">
          <h2>{conversation?.title || "新对话"}{conversation?.archivedAt ? <span className="mvp-badge">已归档</span> : null}</h2>
        </div>
        <div className="mvp-head-actions">
          {modelNotice ? <span className="mvp-model-notice" role="status">{modelNotice}</span> : null}
          {conversation ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void openNativeHistory() }} title="只读查看平台原生会话记录；主 Agent 的实际上下文来自平台">平台原生记录</button>
          ) : null}
          {conversation ? (
            <button type="button" className={"btn btn-sm mvp-team-button" + (mainCanDispatch ? "" : " is-readonly")} onClick={openWorkerEditor} disabled={mainCanDispatch && workersBusy} title={mainCanDispatch ? (workersBusy ? "请等待当前消息完成或先停止，再修改团队与模型" : "选择子 Agent，并设置各自的模型与推理强度；不新建对话") : "当前主 Agent 仅支持单 Agent；点击查看"}>
              <UsersRound size={14} aria-hidden="true" />{mainCanDispatch ? "团队与模型" : "仅主 Agent"}
            </button>
          ) : null}
        </div>
      </header>

      {loadError ? <div className="mvp-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{loadError}</span></div> : null}
      {error ? <div className="mvp-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{error}</span></div> : null}

      <div className={"mvp-conversation-grid" + (mainCanDispatch ? "" : " is-single")}>
        <section className={"mvp-panel mvp-chat-pane" + (dragActive ? " is-dragging" : "")} aria-label="主 Agent 和我的上下文" onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
          <header className="mvp-panel-head mvp-panel-head--compact">
            <div className="mvp-agent-heading">
              <h3>{mainPlatformId && <AgentIdentity id={mainPlatformId} iconDataUrl={mainInfo?.iconDataUrl} />}<span>主 Agent</span></h3>
              <span className="mvp-agent-status" title={mainHeaderTitle} aria-label={mainHeaderTitle}>
                <span className={"mvp-dot " + (mainAgentWaiting || phase === "busy" || phase === "starting" ? "is-starting" : (phase === "ready" ? "is-on" : "is-off"))} />
                <span className="mvp-agent-status-text">{mainHeaderStatus}</span>
              </span>
            </div>
            <div className="mvp-head-actions">
              {runnable && (phase === "idle" || phase === "error" || phase === "stopped") ? (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void startMain() }} disabled={loading || !conversation}><Play size={13} aria-hidden="true" />{hasSavedSession ? "恢复主 Agent" : "连接主 Agent"}</button>
              ) : null}
            </div>
          </header>
          {!runnable && conversation ? <div className="mvp-notice mvp-notice--warn">当前会话的主 Agent 暂不支持在 AgentHub 中继续。</div> : null}
          {snapshot.alert ? <GoalAlertView alert={snapshot.alert} /> : null}
          <div className="mvp-messages" role="log" aria-label="主对话" tabIndex={0} ref={mainScrollRef} onScroll={event => { const el = event.currentTarget; stickMainRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90 }}>
            {loading ? (
              <div className="mvp-list-empty"><Loader2 size={18} className="mvp-spin" aria-hidden="true" />正在读取旧会话…</div>
            ) : messages.length ? (
              messages.map(message => (
                <div key={message.id} className={"mvp-message mvp-message--" + message.role}>
                  <div className="mvp-role">
                    {message.role === "assistant" && mainInfo?.iconDataUrl ? <img className="mvp-role-icon" src={mainInfo.iconDataUrl} alt="" draggable={false} /> : null}
                    <strong>{message.role === "user" ? "我" : message.role === "system" ? "系统" : mainName}</strong>
                    <time dateTime={message.createdAt} title={timeLabel(message.createdAt)}>{timeLabel(message.createdAt)}</time>
                  </div>
                  <div className={"mvp-bubble mvp-bubble--" + message.role + (message.attachments && message.attachments.length ? " has-attachments" : "")}>
                    {message.role === "assistant" ? <AssistantMarkdown text={message.text} /> : message.role === "user" ? (
                      <>
                        {message.attachments && message.attachments.length ? <MessageAttachments bridge={bridge} attachments={message.attachments} /> : null}
                        {message.text ? <div>{message.text}</div> : null}
                      </>
                    ) : <div>{message.text}</div>}
                  </div>
                </div>
              ))
            ) : (
              <div className="mvp-empty">
                <Bot size={28} aria-hidden="true" />
                <p>{runnable ? "这里是主 Agent 与你的上下文。发送第一条消息后，对话会保存在这个项目下。" : "当前会话还没有可显示的消息。"}</p>
              </div>
            )}
            {activity || sending ? <div className="mvp-thinking" role="status"><Loader2 size={14} className="mvp-spin" aria-hidden="true" />{workerActivity ? "正在等待 " + resolvePlatform(workerActivity).label + " 返回" : activity || "正在处理…"}</div> : null}
          </div>
          <form ref={composerRef} className={"mvp-composer" + (dragActive ? " is-dragging" : "")} onSubmit={handleSubmit}>
            {attachmentError ? <div className="mvp-composer-error" role="alert"><CircleAlert size={13} aria-hidden="true" /><span>{attachmentError}</span></div> : null}
            {pendingAttachments.length ? (
              <div className="mvp-composer-attachments" aria-label="待发送附件">
                {pendingAttachments.map(attachment => (
                  <div key={attachment.id} className={"mvp-pending-attachment" + (attachment.kind === "image" ? " is-image" : "")} title={attachment.name}>
                    {attachment.kind === "image" && attachment.previewUrl ? <img src={attachment.previewUrl} alt={attachment.name} draggable={false} /> : attachment.kind === "image" ? <ImageIcon size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />}
                    <span>{attachment.name}</span>
                    {attachment.size ? <small>{attachmentSizeLabel(attachment.size)}</small> : null}
                    <button type="button" className="mvp-pending-remove" onClick={() => removePendingAttachment(attachment.id)} aria-label={"移除 " + attachment.name} title="移除附件"><X size={12} aria-hidden="true" /></button>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="mvp-composer-input-row">
              <textarea
                ref={textareaRef}
                value={input}
                onChange={event => setInput(event.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                disabled={loading || !conversation || !runnable}
                aria-label={"发送给 " + mainName + " 的消息"}
                placeholder={"给 " + mainName + " 发送消息…"}
                rows={1}
              />
            </div>
            <div className="mvp-composer-tools">
              <div className="mvp-composer-tools-left">
                <input ref={fileInputRef} type="file" multiple hidden onChange={event => { const files = Array.from(event.target.files || []); if (files.length) void addFiles(files) }} />
                <button type="button" className="mvp-composer-icon-button" onClick={() => fileInputRef.current?.click()} disabled={attachmentBusy || loading || !conversation || !runnable} title="添加文件或图片（也可拖拽或粘贴）" aria-label="添加文件或图片">{attachmentBusy ? <Loader2 size={14} className="mvp-spin" aria-hidden="true" /> : <Paperclip size={15} aria-hidden="true" />}</button>
                <button type="button" className="mvp-composer-select" onClick={() => { void openModelPicker("model") }} disabled={modelBusy || loading || !conversation || !runnable} title="选择当前对话实际使用的模型及其消耗档位"><Cpu size={13} aria-hidden="true" /><span>{currentModelLabel}</span><ChevronDown size={11} aria-hidden="true" /></button>
                {showEffortButton ? <button type="button" className="mvp-composer-select" onClick={() => { void openModelPicker("effort") }} disabled={modelBusy || loading || !conversation || !runnable} title="选择当前模型的推理强度"><Gauge size={13} aria-hidden="true" /><span>{currentEffortLabel}</span><ChevronDown size={11} aria-hidden="true" /></button> : null}
              </div>
              <div className="mvp-composer-tools-right">
                {sending || phase === "busy" || phase === "starting" ? (
                  <button type="button" className="mvp-send mvp-send--stop" onClick={() => { void stopMain() }} aria-label="停止生成" title="停止生成"><Square size={13} aria-hidden="true" /></button>
                ) : (
                  <button type="submit" className="mvp-send" disabled={!canSend} aria-label="发送" title="发送"><ArrowUp size={16} aria-hidden="true" /></button>
                )}
              </div>
            </div>
          </form>
        </section>

        <section className="mvp-panel mvp-subagent-pane" aria-label="子 Agent 对话与线程状态">
          <MvpSubagentThreads bridge={bridge} snapshot={snapshot} platforms={platforms} feedError={eventsError} onRefreshFeed={refreshEvents} conversationId={conversationId} feedEvents={events} feedLoading={eventsLoading} ledgerDispatchStatus={ledgerDispatchStatus} workerPlatformIds={workerIds as DesktopPlatformId[]} />
        </section>
      </div>


      {permissionRequest ? (
        <MvpDialog title="主 Agent 请求授权" busy={permissionBusy} onClose={() => { void resolvePermission(null) }}>
          <div style={{ display: "grid", gap: 10 }}>
            <p className="mvp-dialog-hint">DSH 主 Agent 想执行下面的工具操作。请明确选择允许或拒绝；AgentHub 不会自动替你决定。关闭窗口会取消这次请求。</p>
            <strong>{permissionRequest.title}</strong>
            {permissionRequest.detail ? <pre style={{ margin: 0, padding: 10, maxHeight: 180, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 12, background: "rgba(60,60,67,0.06)", borderRadius: 8 }}>{permissionRequest.detail}</pre> : null}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {permissionRequest.options.map(option => {
                const allowOnce = option.kind === "allow_once"
                const kindLabel = option.kind === "allow_once" ? "仅本次允许" : option.kind === "allow_always" ? "始终允许" : option.kind === "reject_once" ? "拒绝本次" : option.kind === "reject_always" ? "始终拒绝" : ""
                return (
                  <button key={option.optionId} type="button" className={"btn btn-sm " + (allowOnce ? "btn-primary" : "btn-ghost")} disabled={permissionBusy} onClick={() => { void resolvePermission(option.optionId) }} title={kindLabel || option.name}>
                    {option.name}{kindLabel ? "（" + kindLabel + "）" : ""}
                  </button>
                )
              })}
            </div>
            {permissionBusy ? <span className="mvp-muted">正在提交授权决定…</span> : null}
          </div>
        </MvpDialog>
      ) : null}
      {nativeHistoryOpen ? (
        <MvpDialog title="平台原生记录" busy={nativeHistoryLoading || cacheRebuildBusy} onClose={() => { if (!nativeHistoryLoading && !cacheRebuildBusy) { setNativeHistoryOpen(false); setCacheRebuildNotice(null) } }}>
          <p className="mvp-dialog-hint">主 Agent 的实际上下文由平台原生会话维护；AgentHub 中的消息显示只是 UI/检索缓存，不会反向写入平台。DSH/Codex 可以从原生记录重建本地缓存，旧缓存会先备份在本机 cache-backups 目录；自动保留最近 50 份、总量不超过 256 MiB（至少保留刚创建的一份）。</p>
          {nativeHistoryLoading ? <div className="mvp-model-loading" role="status"><Loader2 size={16} className="mvp-spin" aria-hidden="true" />正在读取平台原生记录…</div> : null}
          {!nativeHistoryLoading && nativeHistory && nativeHistory.ok ? (
            <>
              {nativeHistory.note ? <div className="mvp-notice">{nativeHistory.note}</div> : null}
              <div style={{ display: "grid", gap: 8, maxHeight: "52vh", overflowY: "auto", marginTop: 10 }}>
                {(nativeHistory.messages || []).length ? (nativeHistory.messages || []).slice(-80).map(message => (
                  <div key={message.id} className="mvp-activity-item">
                    <div className="mvp-activity-head"><strong>{message.role === "assistant" ? "平台助手" : "用户"}</strong><span className="mvp-activity-time">{message.createdAt ? timeLabel(message.createdAt) : ""}</span></div>
                    <div className="mvp-activity-detail" style={{ whiteSpace: "pre-wrap" }}>{message.text}</div>
                  </div>
                )) : <div className="mvp-list-empty">平台原生会话暂无可显示消息</div>}
              </div>
              <div className="mvp-meta" style={{ marginTop: 10 }}>{nativeHistory.platformId || "平台"} · {nativeHistory.sessionId || "未绑定会话"} · {nativeHistory.source || "native"}</div>
              {nativeHistory.platformId === "dsh" || nativeHistory.platformId === "codex" ? (
                nativeHistory.sourceIncomplete
                  ? <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>平台原生记录来源不完整（包含被跳过或无法解析的记录），无法保证完整重建；当前本地缓存保持不变。</span></div>
                  : nativeHistory.sourceTruncated || nativeHistory.hasTruncatedMessages
                    ? <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>平台原生记录包含被截断的内容，无法保证完整重建；当前本地缓存保持不变。</span></div>
                    : <div className="mvp-muted">重建只替换 AgentHub 的本地显示缓存，不会修改平台原生记录。附件和原时间仅在角色与文本匹配时保留；未匹配的本地消息仍会保存在备份中。</div>
              ) : (
                <div className="mvp-muted">WorkBuddy/豆包目前没有完整历史导出，只能查看原生记录，不能在此重建本地缓存。</div>
              )}
            </>
          ) : null}
          {!nativeHistoryLoading && nativeHistory && !nativeHistory.ok ? <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>{nativeHistory.error || "读取平台原生记录失败"}</span></div> : null}
          {cacheRebuildNotice ? <div className="mvp-notice" role="status">{cacheRebuildNotice}</div> : null}
          <div className="mvp-card-actions mvp-dialog-actions">
            {nativeHistory && nativeHistory.ok && (nativeHistory.platformId === "dsh" || nativeHistory.platformId === "codex") ? (
              <button type="button" className="btn btn-ghost btn-sm"
                onClick={() => { void rebuildNativeCache() }}
                disabled={cacheRebuildBusy || sending || phase === "busy" || phase === "starting" || Boolean(nativeHistory.sourceIncomplete || nativeHistory.sourceTruncated || nativeHistory.hasTruncatedMessages) || !(nativeHistory.messages || []).length}
                title={nativeHistory.sourceIncomplete ? "平台原生记录来源不完整，暂时不能重建" : nativeHistory.sourceTruncated || nativeHistory.hasTruncatedMessages ? "平台原生日志存在截断，暂时不能重建" : "旧缓存会先备份；只对角色和文本匹配的消息保留附件与时间"}>
                {cacheRebuildBusy ? "正在重建…" : "从原生记录重建本地缓存"}
              </button>
            ) : null}
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setNativeHistoryOpen(false); setCacheRebuildNotice(null) }} disabled={nativeHistoryLoading || cacheRebuildBusy}>关闭</button>
          </div>
        </MvpDialog>
      ) : null}

      {nativePicker ? (
        <MvpDialog title={"选择 " + resolvePlatform(nativePicker.platformId).label + " 原生会话"} busy={nativePicker.loading || Boolean(nativePicker.busyId)} onClose={() => { if (!nativePicker.loading && !nativePicker.busyId) setNativePicker(null) }}>
          <p className="mvp-dialog-hint">这里只列出该平台实际可访问的原生会话。选择后会立即把当前对话的 {resolvePlatform(nativePicker.platformId).label} 子 Agent 目标切换到该会话，从下一次派发起生效；每次派发前仍会校验平台确实停留在该会话。点击“使用此会话”后会再次确认目标标题。</p>
          <input className="mvp-dialog-input" value={nativePickerQuery} onChange={event => setNativePickerQuery(event.target.value)} placeholder="搜索会话标题或 ID" aria-label="搜索原生会话" disabled={nativePicker.loading || Boolean(nativePicker.busyId)} />
          {nativePicker.loading ? <div className="mvp-model-loading" role="status"><Loader2 size={16} className="mvp-spin" aria-hidden="true" />正在读取原生会话…</div> : null}
          {nativePicker.error ? <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>{nativePicker.error}</span></div> : null}
          {!nativePicker.loading && !nativePicker.error ? (
            nativePicker.items.length ? (() => {
              const query = nativePickerQuery.trim().toLowerCase()
              const matches = query ? nativePicker.items.filter(item => (String(item.title || '') + ' ' + item.id).toLowerCase().includes(query)) : nativePicker.items
              return matches.length ? (
              <div style={{ display: "grid", gap: 6, maxHeight: "46vh", overflowY: "auto", marginTop: 8 }} role="list">
                {matches.map(item => (
                  <button key={item.id} type="button" role="listitem" className="mvp-artifact-row" style={{ textAlign: "left", cursor: "pointer" }} disabled={Boolean(nativePicker.busyId)} onClick={() => { void chooseNativeChat(item) }}>
                    <div className="mvp-artifact-main">
                      <strong>{item.title || "未命名会话"}</strong>
                      <span>{item.id}{item.selected ? " · 平台当前打开" : ""}{workerBindings[nativePicker.platformId]?.sessionId === item.id ? " · 当前已绑定" : ""}</span>
                    </div>
                    <span className="mvp-badge">{nativePicker.busyId === item.id ? "绑定中…" : "使用此会话"}</span>
                  </button>
                ))}
              </div>
              ) : <div className="mvp-list-empty">{query ? '没有匹配的原生会话。' : '平台没有返回可选择的原生会话。请先在原生应用中打开会话列表后刷新。'}</div>
            })() : <div className="mvp-list-empty">平台没有返回可选择的原生会话。请先在原生应用中打开会话列表后刷新。</div>
          ) : null}
          <div className="mvp-card-actions mvp-dialog-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void openNativePicker(nativePicker.platformId) }} disabled={nativePicker.loading || Boolean(nativePicker.busyId)}>刷新列表</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNativePicker(null)} disabled={nativePicker.loading || Boolean(nativePicker.busyId)}>取消</button>
          </div>
        </MvpDialog>
      ) : null}
      {showWorkers && conversation ? (
        <MvpDialog title={mainCanDispatch ? "团队与模型" : "当前对话的团队"} busy={workerSaving} onClose={() => { if (!workerSaving) setShowWorkers(false) }}>
          <p className="mvp-dialog-hint">{mainCanDispatch ? "主 Agent 保持为 " + mainName + "；在下面这张角色表里直接勾选子 Agent、设置模型/推理强度并查看余额。应用后从下一次派发起生效，不新建对话。 WorkBuddy/豆包可选择已有原生会话；DSH/Codex 的会话由 AgentHub 自动管理，不需要选择。" : "当前主 Agent 尚未接入 AgentHub 子 Agent 派发，这个对话仍是单 Agent。"}</p>
          <AgentRoles
            platforms={platforms}
            draft={{ main: mainPlatformId, workers: workerDraft }}
            disabled={workerSaving || !mainCanDispatch}
            mainLocked
            onChange={next => {
              if (next.main !== mainPlatformId) return
              const nextWorkers = next.workers.filter(id => id !== mainPlatformId)
              for (const platformId of nextWorkers) {
                if (!workerDraft.includes(platformId) && !workerModelCatalogs[platformId]) void loadWorkerModelOptions(platformId)
              }
              setWorkerError(null)
              setWorkerDraft(nextWorkers)
            }}
            quotas={quotas}
            showBalance
            modelColumn
            renderModel={(platform, role) => {
              const platformId = platform.platformId
              if (role === "main") {
                const mainModelLabel = modelSelection.modelLabel || conversation.mainModel?.modelLabel || conversation.mainModel?.model || "沿用平台当前模型"
                const mainEffortLabel = modelSelection.effortLabel || conversation.mainModel?.effortLabel || ""
                return (
                  <div className="agent-model-fields">
                    <div className="agent-model-selects">
                      <div className="agent-model-field">
                        <span className="agent-model-label">模型</span>
                        <span className="agent-select">
                          <button type="button" className="agent-select-trigger" onClick={() => { setShowWorkers(false); void openModelPicker("model") }} disabled={workerSaving} aria-label="主 Agent 模型" title="修改主 Agent 模型">
                            <span className="agent-select-value">{mainModelLabel}</span>
                            <ChevronDown size={13} className="agent-select-chevron" aria-hidden="true" />
                          </button>
                        </span>
                      </div>
                      <div className="agent-model-field">
                        <span className="agent-model-label">推理强度</span>
                        <span className="agent-select">
                          {showEffortButton ? (
                            <button type="button" className="agent-select-trigger" onClick={() => { setShowWorkers(false); void openModelPicker("effort") }} disabled={workerSaving} aria-label="主 Agent 推理强度" title="修改主 Agent 推理强度">
                              <span className="agent-select-value">{mainEffortLabel || "沿用模型"}</span>
                              <ChevronDown size={13} className="agent-select-chevron" aria-hidden="true" />
                            </button>
                          ) : <button type="button" className="agent-select-trigger" disabled>平台不提供</button>}
                        </span>
                      </div>
                    </div>
                  </div>
                )
              }
              if (role !== "worker") return <span className="mvp-muted">未加入子 Agent</span>
              const catalog = workerModelCatalogs[platformId]
              const draft = workerModelDrafts[platformId] || {}
              return (
                <AgentModelFields
                  ariaPrefix={(platform.platformName || platformId) + " 子 Agent"}
                  catalog={catalog}
                  draft={draft}
                  loading={workerModelLoading[platformId]}
                  error={workerModelErrors[platformId] || null}
                  disabled={workerSaving}
                  onChangeModel={value => changeWorkerModel(platformId, value)}
                  onChangeEffort={value => changeWorkerEffort(platformId, value)}
                  onRetry={() => { void loadWorkerModelOptions(platformId, draft.model || undefined) }}
                />
              )
            }}
            sessionColumn
            renderSession={(platform, role) => {
              const id = platform.platformId
              if (role === "none") return <span className="agent-session-static">—</span>
              if (role === "main") return <span className="agent-session-static">{id === "workbuddy" || id === "doubao" ? "当前主会话由 AgentHub 管理" : "由 AgentHub 自动管理，无需选择"}</span>
              if (id !== "workbuddy" && id !== "doubao") return <span className="agent-session-static">由 AgentHub 自动管理，无需选择</span>
              const session = workerBindings[id]
              return (
                <div className="agent-model-binding">
                  <span className={"agent-model-binding-value" + (session ? "" : " is-empty")} title={session ? (session.title || session.sessionId) : "未绑定；首次派发会自动新建专属会话"}>
                    {session ? (session.title || "未命名会话") : "未绑定，首次派发新建专属会话"}
                  </span>
                  <button type="button" className="btn btn-ghost btn-sm agent-model-binding-action" aria-label="选择已有原生会话" onClick={() => { void openNativePicker(id) }} disabled={workerSaving}>{session ? "更换" : "选择"}</button>
                </div>
              )
            }}
          />
          {workerError ? <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>{workerError}</span></div> : null}
          <div className="mvp-card-actions mvp-dialog-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowWorkers(false)} disabled={workerSaving}>{mainCanDispatch ? "取消" : "关闭"}</button>
            {mainCanDispatch ? <button type="button" className="btn btn-primary btn-sm" onClick={() => { void saveWorkers() }} disabled={workerSaving || (!workerDirty && !workerModelDirty)}>
              {workerSaving ? <Loader2 size={13} className="mvp-spin" aria-hidden="true" /> : null}应用
            </button> : null}
          </div>
        </MvpDialog>
      ) : null}

      {modelDialog ? (
        <MvpDialog title={modelDialog === "model" ? "主 Agent 模型" : "主 Agent 推理强度"} busy={modelSaving} onClose={() => { if (!modelSaving) { setModelDialog(null); setModelDraft(""); setModelError(null); setModelErrorCode(null) } }}>
          <p className="mvp-dialog-hint">这里是主 Agent 的设置；子 Agent 的模型与推理强度在“团队与模型”中分别设置。</p>
          {modelLoading && !modelCatalog ? (
            <div className="mvp-model-loading" role="status"><Loader2 size={16} className="mvp-spin" aria-hidden="true" />正在读取 {mainName} 的模型目录…</div>
          ) : modelCatalog ? (
            <>
              <p className="mvp-dialog-hint">每个对话独立保存，从下一条消息起生效。</p>
              <div className="mvp-model-list" role="radiogroup" aria-label={modelDialog === "model" ? "模型" : "推理强度"}>
                {modelPickerOptions.map(option => (
                  <label key={option.value} className={"mvp-model-option" + (option.disabled ? " is-disabled" : "")} title={option.description || undefined}>
                    <input type="radio" name="conversation-model-option" checked={modelDraft === option.value} disabled={modelSaving || Boolean(option.disabled)} onChange={() => setModelDraft(option.value)} />
                    <span className="mvp-model-option-text"><strong>{option.label}</strong>{option.description ? <small>{option.description}</small> : null}</span>
                  </label>
                ))}
                {!modelPickerOptions.length ? <div className="mvp-model-empty">{modelDialog === "effort" ? "当前模型没有可选推理强度。" : "平台没有返回可用的模型。"}</div> : null}
              </div>
              {modelError ? <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>{modelError}</span></div> : null}
              <div className="mvp-card-actions mvp-dialog-actions">
                {mainSavedModelMismatch ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void clearMainModel() }} disabled={modelSaving || modelLoading}>清除已保存设置</button> : null}
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setModelDialog(null); setModelDraft(""); setModelError(null) }} disabled={modelSaving}>取消</button>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => { void saveModelChoice() }} disabled={modelSaving || !modelDraft || modelDraft === modelPickerCurrent}>{modelSaving ? <Loader2 size={13} className="mvp-spin" aria-hidden="true" /> : null}应用</button>
              </div>
            </>
          ) : (
            <>
              {modelError ? <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>{modelError}</span></div> : null}
              {cwdMismatch ? <p className="mvp-dialog-hint">旧 DSH 会话是在迁移前的项目目录创建的。可以解除本对话的旧会话绑定：平台旧记录仍保留，下一次连接会新建 DSH 会话，不会把旧会话改绑到当前目录。</p> : conversation?.mainModel ? <p className="mvp-dialog-hint">如果平台已移除之前保存的模型，可以清除本对话的主 Agent 模型设置；下一次连接会使用平台当前模型，之后可重新选择。</p> : null}
              <div className="mvp-card-actions mvp-dialog-actions">
                {cwdMismatch ? <button type="button" className="btn btn-primary btn-sm" onClick={() => { void resetMainSessionBinding() }} disabled={modelSaving || modelLoading}>{modelSaving ? <Loader2 size={13} className="mvp-spin" aria-hidden="true" /> : null}解除旧会话绑定并重试</button> : conversation?.mainModel ? <button type="button" className="btn btn-primary btn-sm" onClick={() => { void clearMainModel() }} disabled={modelSaving || modelLoading}>{modelSaving ? <Loader2 size={13} className="mvp-spin" aria-hidden="true" /> : null}清除已保存设置并重试</button> : null}
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setModelDialog(null); setModelError(null) }}>关闭</button>
              </div>
            </>
          )}
        </MvpDialog>
      ) : null}
    </section>
  )
}
