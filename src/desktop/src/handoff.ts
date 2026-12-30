import type { DesktopTask, DesktopTaskPane } from '../../shared/desktop'
import { EVENT_KIND_LABELS, taskStatusLabel, workOrderStatusLabel } from './taskMeta'
import { formatCost, formatDayTime, formatTokens, roleLabel } from './display'

function paneLabel(pane: DesktopTaskPane | undefined): string {
  if (!pane) return '未指派'
  if (!pane.windowId) return roleLabel(pane.role) + ' · 未接入'
  return pane.platformName + ' · ' + roleLabel(pane.role) + ' · ' + pane.title
}

function connection(pane: DesktopTaskPane, onlineWindowIds: Set<string>): string {
  if (pane.takeoverAt) return '人工接管中'
  if (!pane.windowId) return '空窗格'
  return onlineWindowIds.has(pane.windowId) ? '在线' : '已断开'
}

/** A portable hand-off brief for continuing the task in a new native conversation. */
export function buildHandoff(task: DesktopTask, onlineWindowIds: Set<string>): string {
  const lines: string[] = []
  lines.push('# AgentHub 任务交接包')
  lines.push('')
  lines.push('生成时间：' + formatDayTime(new Date().toISOString()))
  lines.push('任务名称：' + task.title)
  lines.push('任务状态：' + taskStatusLabel(task.status))
  lines.push('任务说明：' + (task.note.trim() || '（未填写）'))
  lines.push('')
  lines.push('## 角色与窗口')
  const main = task.panes.find(pane => pane.role === 'main')
  const workers = task.panes.filter(pane => pane.role === 'worker')
  if (main) lines.push('- 主 Agent / 规划者：' + paneLabel(main) + '（' + connection(main, onlineWindowIds) + '）')
  else lines.push('- 主 Agent / 规划者：未配置')
  if (workers.length === 0) lines.push('- 执行者：未配置')
  for (const pane of workers) lines.push('- 执行者：' + paneLabel(pane) + '（' + connection(pane, onlineWindowIds) + '）')
  lines.push('')
  lines.push('## 工作单')
  const activeOrders = task.workOrders.filter(order => order.status !== 'done' && order.status !== 'superseded')
  if (activeOrders.length === 0) lines.push('- 暂无登记的工作单')
  for (const order of activeOrders) {
    const target = task.panes.find(pane => pane.id === order.paneId)
    lines.push('- [' + workOrderStatusLabel(order.status) + '] ' + order.title + ' → ' + paneLabel(target))
    if (order.brief.trim()) lines.push('  工作内容：' + order.brief.trim())
    if (order.acceptance.trim()) lines.push('  验收标准：' + order.acceptance.trim())
  }
  lines.push('')
  lines.push('## 预算与用量')
  const totalTokens = task.events.reduce((sum, event) => sum + (event.tokens ?? 0), 0)
  const totalCost = task.events.reduce((sum, event) => sum + (event.cost ?? 0), 0)
  const currency = task.budget?.currency ?? task.events.find(event => event.currency)?.currency ?? undefined
  if (task.budget?.tokens != null) lines.push('- Token：' + formatTokens(totalTokens) + ' / ' + formatTokens(task.budget.tokens))
  else if (totalTokens > 0) lines.push('- Token：' + formatTokens(totalTokens))
  if (task.budget?.cost != null) lines.push('- 费用：' + formatCost(totalCost, currency) + ' / ' + formatCost(task.budget.cost, currency))
  else if (totalCost > 0) lines.push('- 费用：' + formatCost(totalCost, currency))
  if (task.budget?.tokens == null && task.budget?.cost == null && totalTokens === 0 && totalCost === 0) lines.push('- 未设置预算，暂无用量记录')
  lines.push('')
  lines.push('## 最近进展')
  const recent = task.events.filter(event => event.kind !== 'output' && event.kind !== 'task-created').slice(-10)
  if (recent.length === 0) lines.push('- 暂无进展记录')
  for (const event of recent) {
    lines.push('- ' + formatDayTime(event.at) + ' ' + (event.platformName || roleLabel(event.role)) + ' [' + EVENT_KIND_LABELS[event.kind] + '] ' + event.text)
  }
  lines.push('')
  lines.push('## 最近产出')
  const outputs = task.events.filter(event => event.kind === 'output').slice(-10)
  if (outputs.length === 0) lines.push('- 暂无产出记录')
  for (const event of outputs) {
    lines.push('- ' + formatDayTime(event.at) + ' ' + (event.platformName || roleLabel(event.role)) + '：' + event.text)
  }
  lines.push('')
  lines.push('## 继续方式')
  lines.push('请在当前新对话中先阅读以上交接包，从尚未完成的工作单继续；不要重复已完成的步骤。')
  lines.push('如果目标或范围发生变化，请先更新计划与工作单，再继续执行。')
  return lines.join('\n')
}
