import type { DesktopPaneRole, DesktopTaskEvent } from '../../shared/desktop'
import { ROLE_LABELS } from './taskMeta'

export function roleLabel(role: DesktopPaneRole | string | null | undefined): string {
  if (role === 'main') return ROLE_LABELS.main
  if (role === 'worker') return ROLE_LABELS.worker
  return '系统'
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

const dayTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

export function formatTime(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return timeFormat.format(date)
}

export function formatDayTime(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return dayTimeFormat.format(date)
}

export function eventActor(event: DesktopTaskEvent): string {
  if (event.platformName) return event.platformName
  if (event.platformId && event.platformId !== 'unknown') return event.platformId
  if (event.role) return roleLabel(event.role)
  return 'AgentHub'
}

export function formatTokens(tokens: number): string {
  return new Intl.NumberFormat('zh-CN').format(tokens)
}

export function formatCost(cost: number, currency?: string | null): string {
  const symbol = !currency || currency === 'USD' ? '$' : currency === 'CNY' ? '¥' : ''
  return symbol + cost.toFixed(cost < 0.01 ? 4 : 2)
}
