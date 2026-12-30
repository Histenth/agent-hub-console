import type { DesktopConversationSummary, DesktopPlatformId, DesktopPlatformQuota, DesktopProjectConfig, DesktopProjectTask } from '../../shared/desktop'

export const TASK_WEIGHTS: Record<string, number> = { done: 1, review: 0.8, doing: 0.5, blocked: 0.25, paused: 0.25 }
export const PLATFORM_NAMES: Record<string, string> = { dsh: 'DeepSeek Harness', codex: 'Codex', workbuddy: 'WorkBuddy', doubao: '豆包' }

export interface ProjectRoles {
  main: DesktopPlatformId | null
  workers: DesktopPlatformId[]
  groupName: string
  groupId: string | null
  hasGroup: boolean
}

// Keep worker preferences while the main role temporarily takes precedence.
// Only the effective list may be persisted, never the draft itself.
export interface RoleDraft {
  main: DesktopPlatformId | null
  workers: DesktopPlatformId[]
}

export function effectiveWorkers(draft: RoleDraft) {
  return [...new Set(draft.workers.filter(id => id !== draft.main))]
}

export function matchesSavedRoles(draft: RoleDraft, saved: ProjectRoles) {
  const workers = effectiveWorkers(draft)
  return saved.hasGroup && saved.main === draft.main && workers.length === saved.workers.length &&
    workers.every(id => saved.workers.includes(id))
}

export const TASK_LABELS: Record<string, string> = {
  open: '待开始', todo: '待办', planning: '规划中', doing: '进行中', blocked: '阻塞',
  paused: '暂停', waiting: '等待中', review: '待验收', done: '已完成', superseded: '已替代',
}

// Dispatch ledger states shown in the conversation feed. Distinct from the
// task panel's wording (MvpTaskPanel keeps its own DISPATCH_STATUS_LABELS),
// this one spells out the queue/accept/wait/run/done/fail lifecycle so a
// `sent` (platform accepted, no final reply) is never shown as done.
export const CONVERSATION_DISPATCH_LABELS: Record<string, string> = {
  pending: '排队中',
  sent: '平台已接受，等待结果',
  running: '回复中',
  delivered: '已完成',
  failed: '失败',
  uncertain: '结果不确定',
  timedOut: '等待超时',
  cancelled: '已取消',
}

export function dispatchStatusLabel(status: string | undefined): string {
  if (!status) return '已记录'
  return CONVERSATION_DISPATCH_LABELS[status] || status
}

// Resolve the authoritative status shown for one feed event. When the event
// carries a dispatchId and the durable ledger knows that dispatch, the ledger
// status wins — a send event's write-time `sent` is only "accepted", and the
// real terminal state (running/delivered/failed/…) lives in the ledger. An
// event with no dispatchId, or a dispatch the ledger does not know, falls back
// to the event's own status so stale activity is never re-labelled.
export function resolveEventDispatchStatus(eventStatus: string | undefined, dispatchId: string | null | undefined, ledgerStatus: Record<string, string>): string {
  if (dispatchId && ledgerStatus && ledgerStatus[dispatchId]) return ledgerStatus[dispatchId]
  return eventStatus || 'recorded'
}

export function rolesFromConfig(config: DesktopProjectConfig | null): ProjectRoles {
  if (!config) return { main: null, workers: [], groupName: '未配置', groupId: null, hasGroup: false }
  const group = config.platformGroups.find(item => item.id === config.currentGroupId)
  if (!group) return { main: null, workers: [], groupName: '未配置', groupId: null, hasGroup: false }
  const byId = new Map(config.platformConnections.map(connection => [connection.id, connection]))
  const main = byId.get(group.mainConnectionId || '')?.platformId || null
  const workers = group.workerConnectionIds
    .map(connectionId => byId.get(connectionId)?.platformId)
    .filter((value): value is DesktopPlatformId => Boolean(value))
  return { main, workers, groupName: group.name, groupId: group.id, hasGroup: true }
}

export function taskProgressWeight(task: DesktopProjectTask): number {
  if (task.status === 'superseded') return task.closure?.resolution === 'superseded_by_continuation' ? 1 : 0
  return TASK_WEIGHTS[task.status] ?? 0
}

export function estimateTaskProgress(tasks: DesktopProjectTask[]) {
  if (!tasks.length) return { progress: 0, counts: new Map<string, number>() }
  const sum = tasks.reduce((total, task) => total + taskProgressWeight(task), 0)
  const counts = new Map<string, number>()
  for (const task of tasks) counts.set(task.status || 'unknown', (counts.get(task.status || 'unknown') || 0) + 1)
  return { progress: Math.round((sum / tasks.length) * 100), counts }
}

export function quotaPercent(quota: DesktopPlatformQuota | null): number | null {
  if (!quota) return null
  if (typeof quota.remainingPercent === 'number') return Math.max(0, Math.min(100, quota.remainingPercent))
  if (Array.isArray(quota.windows) && quota.windows.length) {
    const values = quota.windows.map(window => window.remainingPercent).filter(value => Number.isFinite(value))
    if (values.length) return Math.max(0, Math.min(100, Math.min(...values)))
  }
  return null
}

export function quotaStatusText(quota: DesktopPlatformQuota | null | undefined, loading = false): string {
  if (!quota) return loading ? '读取中' : '未知'
  if (quota.mode === 'unknown') return '未配置'
  if (quota.status === 'error') return '读取失败'
  if (quota.stale) return '待核实'
  if (quota.mode === 'auto' && quota.status === 'unknown' && !quota.error) return '尚未读取'
  return quota.statusLabel || '未知'
}

export interface QuotaMeter {
  key: string
  label: string
  valueLabel: string
  percent: number
  /** A known absolute balance without a total: the bar encodes availability, not a percentage. */
  qualitative: boolean
  title: string
  ariaLabel: string
}

function clampQuotaPercent(value: number): number {
  return Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0))
}

function knownQuotaNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function quotaNumberLabel(value: number): string {
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(value)
}

function quotaMeterTitle(resetsAt: string | null | undefined): string {
  if (!resetsAt) return ''
  const date = new Date(resetsAt)
  if (!Number.isFinite(date.getTime())) return ''
  return ' · 重置 ' + date.toLocaleString('zh-CN', { hour12: false })
}

/**
 * One visual grammar for every known quota value. Percentage windows get one
 * meter each; a known absolute balance without a total gets an availability
 * meter (full when positive), never a fabricated percentage.
 */
export function quotaMeters(quota: DesktopPlatformQuota | null | undefined, compact = false): QuotaMeter[] {
  if (!quota) return []
  const windows = Array.isArray(quota.windows) ? quota.windows : []
  if (windows.length) {
    return windows.filter(window => Number.isFinite(Number(window.remainingPercent))).map((window, index) => {
      const percent = clampQuotaPercent(Number(window.remainingPercent))
      const fullLabel = String(window.label || '窗口')
      const label = compact ? (fullLabel.replace(/窗口$/, '').trim() || fullLabel) : fullLabel
      return {
        key: 'window-' + (window.id || index),
        label,
        valueLabel: (compact ? '剩余 ' : '') + Math.round(percent) + '%',
        percent,
        qualitative: false,
        title: '剩余 ' + Math.round(percent) + '%' + quotaMeterTitle(window.resetsAt),
        ariaLabel: label + '剩余 ' + Math.round(percent) + '%',
      }
    })
  }
  const remainingPercent = knownQuotaNumber(quota.remainingPercent)
  if (remainingPercent !== null) {
    const percent = clampQuotaPercent(remainingPercent)
    const label = quota.mode === 'manual' ? '剩余' : '可用'
    return [{
      key: 'percent',
      label,
      valueLabel: Math.round(percent) + '%',
      percent,
      qualitative: false,
      title: '剩余 ' + Math.round(percent) + '%' + quotaMeterTitle(quota.resetsAt),
      ariaLabel: label + ' ' + Math.round(percent) + '%',
    }]
  }
  const credits = knownQuotaNumber(quota.credits)
  const remaining = knownQuotaNumber(quota.remaining)
  const rawValue = credits !== null ? credits : remaining
  if (rawValue === null) return []
  const total = knownQuotaNumber(quota.total)
  const unit = String(quota.unit || '').trim()
  const suffix = unit && unit !== '%' ? ' ' + unit : ''
  const valueLabel = total !== null && total > 0
    ? quotaNumberLabel(rawValue) + ' / ' + quotaNumberLabel(total) + suffix
    : quotaNumberLabel(rawValue) + suffix
  const label = quota.kind === 'credits' && /积分|credit/i.test(unit) ? '可用积分' : (quota.kind === 'credits' && /额度/.test(unit) ? '可用额度' : (quota.kind === 'credits' || quota.mode === 'manual' ? '可用余额' : '可用'))
  const reason = total === null ? '未提供总额，按可用状态显示' : ''
  return [{
    key: 'absolute',
    label,
    valueLabel,
    percent: rawValue > 0 ? 100 : 0,
    qualitative: true,
    title: reason,
    ariaLabel: valueLabel + (reason ? '，' + reason : ''),
  }]
}

export function timeLabel(value: string | null | undefined): string {
  if (!value) return '—'
  try { return new Date(value).toLocaleString('zh-CN', { hour12: false }) } catch { return value }
}

/** Compact sidebar timestamp: 刚刚 / N分钟前 / N小时前 / 昨天 / M月D日. */
export function conversationTimeLabel(value: string | null | undefined, now = Date.now()): string {
  if (!value) return ''
  const stamp = new Date(value).getTime()
  if (!Number.isFinite(stamp)) return ''
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  const age = Math.max(0, now - stamp)
  if (age < minute) return '刚刚'
  if (age < hour) return Math.floor(age / minute) + '分钟前'
  if (age < day) return Math.floor(age / hour) + '小时前'
  const date = new Date(stamp)
  const current = new Date(now)
  const today = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime()
  const thatDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const days = Math.round((today - thatDay) / day)
  if (days === 1) return '昨天'
  if (date.getFullYear() === current.getFullYear()) return (date.getMonth() + 1) + '月' + date.getDate() + '日'
  return date.getFullYear() + '/' + (date.getMonth() + 1) + '/' + date.getDate()
}

export interface SidebarProjectResult<T> {
  project: T
  conversations: DesktopConversationSummary[]
  projectMatched: boolean
}

/** Keep the project tree compact while searching: matching projects show all their conversations, otherwise only matching conversations. */
export function filterSidebarProjects<T extends { id: string; title?: string | null; name?: string | null }>(
  projects: T[],
  conversationsByProject: Map<string, DesktopConversationSummary[]>,
  query: string,
): SidebarProjectResult<T>[] {
  const needle = String(query || '').trim().toLocaleLowerCase()
  if (!needle) return projects.map(project => ({ project, conversations: conversationsByProject.get(project.id) || [], projectMatched: false }))
  const result: SidebarProjectResult<T>[] = []
  for (const project of projects) {
    const all = conversationsByProject.get(project.id) || []
    const title = String(project.title || project.name || '').toLocaleLowerCase()
    const projectMatched = title.includes(needle)
    const conversations = projectMatched ? all : all.filter(conversation => String(conversation.title || '新对话').toLocaleLowerCase().includes(needle))
    if (projectMatched || conversations.length) result.push({ project, conversations, projectMatched })
  }
  return result
}

export function durationLabel(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return ''
  const ms = Number(value)
  if (ms < 1000) return Math.round(ms) + 'ms'
  if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + 's'
  return Math.floor(ms / 60000) + 'm ' + Math.round((ms % 60000) / 1000) + 's'
}
