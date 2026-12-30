import type { DesktopPlatformGoal, DesktopWorkerProcessEvent, DesktopWorkerSession } from "../../shared/desktop"

// Pure data-mapping helpers for the unified worker panel. Kept free of React /
// DOM so they can be unit-tested directly. Long silence is never mapped to a
// failure state: `stalled`/`unavailable` are non-terminal, and only a trusted
// `final`/`failed`/`cancelled` event is treated as a terminal outcome.

export const WORKER_STATE_LABELS: Record<string, string> = {
  queued: "排队中",
  accepted: "已接受",
  generating: "生成中",
  tool_running: "调用工具",
  needs_input: "等待输入",
  stalled: "暂无新内容",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  unavailable: "暂不可用",
}

export type WorkerTone = "ok" | "danger" | "warn" | "neutral"

export function workerStateLabel(state: string | null | undefined): string {
  if (!state) return "未知"
  return WORKER_STATE_LABELS[state] || state
}

export function workerStateTone(state: string | null | undefined): WorkerTone {
  if (!state) return "neutral"
  if (state === "completed") return "ok"
  if (state === "failed") return "danger"
  if (state === "cancelled" || state === "unavailable" || state === "stalled") return "warn"
  return "neutral"
}

export const TERMINAL_EVENT_TYPES = new Set(["final", "failed", "cancelled"])

export function isTerminalEvent(event: DesktopWorkerProcessEvent): boolean {
  return TERMINAL_EVENT_TYPES.has(event.type)
}

export function eventTitle(event: DesktopWorkerProcessEvent): string {
  switch (event.type) {
    case "accepted": return "已接受任务"
    case "progress": return "进展"
    case "tool_started": return "开始调用工具"
    case "tool_completed": return "工具调用完成"
    case "needs_input": return "需要输入"
    case "needs_attention": return "需要关注"
    case "stalled": return "暂无新内容"
    case "final": return "最终回复"
    case "failed": return "失败"
    case "cancelled": return "已取消"
    case "state": return "状态更新"
    default: return event.type || "事件"
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null
}

export function eventText(event: DesktopWorkerProcessEvent): string {
  const payload = asRecord(event.payload)
  if (!payload) return ""
  if (typeof payload.text === "string" && payload.text.trim()) return payload.text.trim()
  if (typeof payload.message === "string" && payload.message.trim()) return payload.message.trim()
  if (typeof payload.tool === "string" && payload.tool) return payload.tool
  if (typeof payload.kind === "string") return String(payload.kind)
  return ""
}

export function eventTool(event: DesktopWorkerProcessEvent): string {
  const payload = asRecord(event.payload)
  if (!payload) return ""
  if (typeof payload.tool === "string" && payload.tool) return payload.tool
  if (typeof payload.itemType === "string" && payload.itemType) return payload.itemType
  return ""
}

export function eventUsage(event: DesktopWorkerProcessEvent): { input?: number; output?: number } | null {
  const payload = asRecord(event.payload)
  const usage = payload ? asRecord(payload.usage) : null
  if (!usage) return null
  const input = Number.isFinite(Number(usage.input_tokens)) ? Number(usage.input_tokens) : undefined
  const output = Number.isFinite(Number(usage.output_tokens)) ? Number(usage.output_tokens) : undefined
  if (input === undefined && output === undefined) return null
  const result: { input?: number; output?: number } = {}
  if (input !== undefined) result.input = input
  if (output !== undefined) result.output = output
  return result
}

/** Latest trusted terminal event for a dispatch, if any. */
export function terminalEventFor(sessionEvents: DesktopWorkerProcessEvent[]): DesktopWorkerProcessEvent | null {
  for (let i = sessionEvents.length - 1; i >= 0; i -= 1) {
    if (isTerminalEvent(sessionEvents[i])) return sessionEvents[i]
  }
  return null
}

/** Latest human-visible text from a dispatch's events, regardless of event type. */
export function latestEventText(sessionEvents: DesktopWorkerProcessEvent[]): string {
  for (let i = sessionEvents.length - 1; i >= 0; i -= 1) {
    const text = eventText(sessionEvents[i])
    if (text) return text
  }
  return ""
}

/** Current tool/step name inferred from the most recent tool activity. */
export function currentToolFor(sessionEvents: DesktopWorkerProcessEvent[]): string {
  for (let i = sessionEvents.length - 1; i >= 0; i -= 1) {
    if (sessionEvents[i].type === "tool_started" || sessionEvents[i].type === "tool_completed") {
      const tool = eventTool(sessionEvents[i])
      if (tool) return tool
    }
  }
  return ""
}

export function elapsedBetween(from: string | null, to: string | null): number | null {
  if (!from || !to) return null
  const a = Date.parse(from)
  const b = Date.parse(to)
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null
  return b - a
}

export function durationMsLabel(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return ""
  if (value < 1000) return Math.round(value) + "ms"
  if (value < 60000) return (value / 1000).toFixed(value < 10000 ? 1 : 0) + "s"
  return Math.floor(value / 60000) + "m " + Math.round((value % 60000) / 1000) + "s"
}

export function goalLabel(goal: DesktopPlatformGoal | null | undefined): string {
  if (!goal) return ""
  const status = String(goal.status || "")
  if (status === "completed") return "目标已完成"
  if (status === "cancelled") return "目标已取消"
  if (status === "blocked") return "目标受阻"
  if (status === "waiting_user") return "等待用户确认"
  if (status === "active") return "目标进行中"
  return status || "目标"
}

export interface WorkerPanelEmptyState {
  empty: boolean
  reason: "no-goal-no-worker" | "none"
}

/** Empty-state decision: only empty when there is neither a goal nor any worker session. */
export function workerPanelEmptyState(goal: DesktopPlatformGoal | null, workers: DesktopWorkerSession[]): WorkerPanelEmptyState {
  const hasGoal = Boolean(goal)
  const hasWorkers = Array.isArray(workers) && workers.length > 0
  if (!hasGoal && !hasWorkers) return { empty: true, reason: "no-goal-no-worker" }
  return { empty: false, reason: "none" }
}
