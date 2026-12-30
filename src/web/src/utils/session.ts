import type { EventKind, SessionDetail } from '../../../shared/types'
import { formatDateTime } from './format'

/** Identifies a session across the sessions page and overview shortcuts. */
export interface SessionSelection {
  platformId: string
  sessionId: string
}

const EVENT_KIND_LABELS: Record<EventKind, string> = {
  user: '用户',
  assistant: '助手',
  tool_call: '工具调用',
  tool_result: '工具结果',
  reasoning: '推理',
  status: '状态',
  system: '系统',
}

export function eventKindLabel(kind: EventKind | string): string {
  return (EVENT_KIND_LABELS as Record<string, string>)[kind] ?? kind
}

export function sessionActivityTime(session: { updatedAt: string | null; createdAt: string | null }): number {
  const stamp = session.updatedAt ?? session.createdAt
  if (!stamp) return 0
  const parsed = new Date(stamp).getTime()
  return Number.isNaN(parsed) ? 0 : parsed
}

/** Build a Markdown transcript suitable for pasting into an issue or note. */
export function buildSessionMarkdown(detail: SessionDetail): string {
  const { session, events } = detail
  const lines: string[] = []

  lines.push(`# ${session.title || '未命名会话'}`, '')
  lines.push(`- 平台：${detail.platformName}`)
  lines.push(`- 会话 ID：\`${session.id}\``)
  lines.push(`- 来源：${detail.source}`)
  if (session.cwd) lines.push(`- 工作目录：\`${session.cwd}\``)
  if (session.agentName) lines.push(`- Agent：${session.agentName}`)
  lines.push(`- 创建时间：${formatDateTime(session.createdAt)}`)
  lines.push(`- 更新时间：${formatDateTime(session.updatedAt)}`)
  lines.push(`- 消息数：${session.messageCount}`)
  lines.push(`- 工具调用数：${session.toolCount}`)
  lines.push(`- 事件数：${events.length}`)
  if (detail.truncated) lines.push('- 注意：会话较长，服务端返回的事件已截断。')
  lines.push('', '---')

  events.forEach((event, index) => {
    const meta: string[] = []
    if (event.ts) meta.push(formatDateTime(event.ts))
    if (event.toolName) meta.push(`工具：${event.toolName}`)
    if (event.role) meta.push(`角色：${event.role}`)
    if (event.truncated) meta.push('内容已截断')

    lines.push('', `## ${index + 1}. ${eventKindLabel(event.kind)}`)
    if (event.title) lines.push(`**${event.title}**`)
    if (meta.length > 0) lines.push(`_${meta.join(' · ')}_`)
    lines.push('', event.text || '（无文本内容）')
  })

  return `${lines.join('\n')}\n`
}
