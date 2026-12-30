import type { EventKind, TranscriptEvent } from '../../../shared/types'
import {
  Activity,
  Brain,
  ChevronRight,
  Info,
  Settings2,
  Sparkles,
  Terminal,
  UserRound,
  Wrench,
  type LucideIcon,
} from 'lucide-react'
import { formatDateTime, formatEventTime, truncateText } from '../utils/format'
import { eventKindLabel } from '../utils/session'

const EVENT_ICONS: Record<EventKind, LucideIcon> = {
  user: UserRound,
  assistant: Sparkles,
  tool_call: Wrench,
  tool_result: Terminal,
  reasoning: Brain,
  status: Activity,
  system: Settings2,
}

const COLLAPSE_THRESHOLD = 700
const PREVIEW_LENGTH = 140

function eventIcon(kind: EventKind): LucideIcon {
  return EVENT_ICONS[kind] ?? Info
}

function EventBody({ event }: { event: TranscriptEvent }) {
  const text = event.text ?? ''
  const isToolText = event.kind === 'tool_call' || event.kind === 'tool_result'
  const textClassName = `event-text${isToolText ? ' event-text--mono' : ''}`
  const displayText = text || '（无内容）'
  const collapsible = event.kind === 'tool_result' || text.length > COLLAPSE_THRESHOLD

  if (!collapsible) {
    return <div className={textClassName}>{displayText}</div>
  }

  return (
    <details className="event-details">
      <summary>
        <ChevronRight size={14} className="event-details__chevron" aria-hidden="true" />
        <span className="event-details__preview">{truncateText(text, PREVIEW_LENGTH) || '（无内容）'}</span>
        <span className="event-details__meta">
          {event.truncated ? '已截断 · ' : ''}
          {text.length.toLocaleString('zh-CN')} 字符
        </span>
      </summary>
      <div className="event-details__body">
        <div className={textClassName}>{displayText}</div>
        {event.truncated && (
          <p className="event-truncated">原始内容较长，服务端已截断；以上为返回内容。</p>
        )}
      </div>
    </details>
  )
}

function EventItem({ event }: { event: TranscriptEvent }) {
  const Icon = eventIcon(event.kind)
  const showTitle = Boolean(event.title && event.title.trim() !== (event.text ?? '').trim())
  return (
    <li className="timeline-event" data-kind={event.kind}>
      <div className="timeline-event__rail" aria-hidden="true">
        <span className="timeline-node">
          <Icon size={15} />
        </span>
      </div>
      <div className="event-card">
        <div className="event-head">
          <span className="event-kind">{eventKindLabel(event.kind)}</span>
          <code className="event-kind-code">{event.kind}</code>
          {event.toolName && (
            <span className="event-tool">
              <Wrench size={11} aria-hidden="true" />
              {event.toolName}
            </span>
          )}
          {showTitle && <span className="event-title">{event.title}</span>}
          {event.truncated && <span className="event-truncated-badge">已截断</span>}
          {event.ts && (
            <time className="event-time" dateTime={event.ts} title={formatDateTime(event.ts)}>
              {formatEventTime(event.ts)}
            </time>
          )}
        </div>
        <EventBody event={event} />
      </div>
    </li>
  )
}

/** Full event timeline with per-kind markers and collapsible long/tool content. */
export function SessionTimeline({ events }: { events: TranscriptEvent[] }) {
  return (
    <div className="timeline-wrap">
      <div className="timeline-head">
        <div>
          <p className="eyebrow">Timeline</p>
          <h3 className="timeline-title">事件时间线</h3>
        </div>
        <span className="timeline-count">{events.length} 个事件</span>
      </div>

      {events.length === 0 ? (
        <div className="timeline-empty">
          <Activity size={18} aria-hidden="true" />
          <p>该会话没有解析出可展示的事件。</p>
        </div>
      ) : (
        <ol className="timeline" aria-label="事件时间线">
          {events.map((event, index) => (
            <EventItem key={`${event.id || 'event'}-${index}`} event={event} />
          ))}
        </ol>
      )}
    </div>
  )
}
