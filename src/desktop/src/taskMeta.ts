import type { DesktopTaskEventKind, DesktopTaskStatus, DesktopWorkOrderStatus } from '../../shared/desktop'

export const TASK_STATUSES: ReadonlyArray<{ value: DesktopTaskStatus; label: string }> = [
  { value: 'todo', label: '待办' },
  { value: 'planning', label: '规划中' },
  { value: 'doing', label: '执行中' },
  { value: 'waiting', label: '等待中' },
  { value: 'blocked', label: '受阻' },
  { value: 'paused', label: '已暂停' },
  { value: 'done', label: '已完成' },
]

const STATUS_LABELS: Record<DesktopTaskStatus, string> = {
  todo: '待办',
  planning: '规划中',
  doing: '执行中',
  waiting: '等待中',
  blocked: '受阻',
  paused: '已暂停',
  done: '已完成',
}

export function taskStatusLabel(status: DesktopTaskStatus | string): string {
  return STATUS_LABELS[status as DesktopTaskStatus] ?? '未知状态'
}

export const EVENT_KIND_LABELS: Record<DesktopTaskEventKind, string> = {
  'task-created': '创建',
  plan: '计划',
  dispatch: '派发',
  progress: '进展',
  output: '产出',
  'human-takeover': '人工接管',
  'human-resume': '恢复协同',
  'agent-connected': '接入',
  'agent-disconnected': '断开',
  detached: '移出',
  'task-status': '状态',
  'usage': '用量',
  'work-order': '工作单',
  note: '记录',
}

export const WORK_ORDER_STATUSES: ReadonlyArray<{ value: DesktopWorkOrderStatus; label: string }> = [
  { value: 'queued', label: '待派发' },
  { value: 'active', label: '进行中' },
  { value: 'blocked', label: '受阻' },
  { value: 'done', label: '已完成' },
  { value: 'paused', label: '已冻结' },
  { value: 'superseded', label: '已取代' },
]

const WORK_ORDER_LABELS: Record<DesktopWorkOrderStatus, string> = {
  queued: '待派发', active: '进行中', blocked: '受阻', done: '已完成', paused: '已冻结', superseded: '已取代',
}

export function workOrderStatusLabel(status: DesktopWorkOrderStatus | string): string {
  return WORK_ORDER_LABELS[status as DesktopWorkOrderStatus] ?? '未知'
}

export const ROLE_LABELS = {
  main: '主 Agent',
  worker: '执行者',
} as const

export const ROLE_SHORT_LABELS = {
  main: 'MAIN',
  worker: 'WORKER',
} as const
