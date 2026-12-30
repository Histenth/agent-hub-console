import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { ArrowUp, RefreshCw, Sparkles } from 'lucide-react'
import type { DesktopPlatformId } from '../../../shared/desktop'
import type {
  AgentHubPlatformsApi,
  DesktopConversationMessage,
  DesktopConversationSession,
} from '../../../shared/platforms'

interface ConversationPaneProps {
  bridge: AgentHubPlatformsApi | null
  platformId: DesktopPlatformId
  platformName: string
  preferredTitle?: string
  live?: boolean
}

function describeConversationError(error: unknown, platformName: string, live: boolean): string {
  const raw = error instanceof Error ? error.message : String(error ?? '未知错误')
  if (live && /ECONNREFUSED|fetch failed|ECONNRESET|connect|9333/i.test(raw)) {
    return '暂时连不上 ' + platformName + ' 的本地自动化端口。请确认平台正在运行，并且是在 AgentHub 里以自动化模式启动的。'
  }
  const text = raw.replace(/^Error invoking remote method '[^']+':\s*/i, '').trim()
  return text.slice(0, 260) || '无法读取平台会话'
}

export function ConversationPane({ bridge, platformId, platformName, preferredTitle, live = platformId === 'workbuddy' }: ConversationPaneProps) {
  const readOnlyByPlatform = platformId !== 'workbuddy'
  const [messages, setMessages] = useState<DesktopConversationMessage[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [hasInput, setHasInput] = useState(!readOnlyByPlatform)
  const [readOnly, setReadOnly] = useState(readOnlyByPlatform)
  const [sessionId, setSessionId] = useState<string | undefined>(undefined)
  const [sessionTitle, setSessionTitle] = useState('')
  const [sessionOptions, setSessionOptions] = useState<DesktopConversationSession[]>([])
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [awaiting, setAwaiting] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const sequenceRef = useRef(0)
  const sessionIdRef = useRef<string | undefined>(undefined)
  const awaitingBaselineRef = useRef<number | null>(null)

  const refresh = useCallback(async (requestedSessionId?: string): Promise<void> => {
    if (!bridge) return
    const sequence = ++sequenceRef.current
    try {
      const result = await bridge.readConversation(platformId, preferredTitle, requestedSessionId ?? sessionIdRef.current)
      if (sequence !== sequenceRef.current) return
      if (!result.ok) {
        setError(describeConversationError(result.error || '无法读取平台会话', platformName, live))
        setLoading(false)
        return
      }
      if (result.sessionId) {
        sessionIdRef.current = result.sessionId
        setSessionId(result.sessionId)
      }
      setSessionTitle(result.session?.title || '')
      setSessionOptions(Array.isArray(result.sessions) ? result.sessions : [])
      setReadOnly(Boolean(result.readOnly) || readOnlyByPlatform)
      const incoming = Array.isArray(result.messages) ? result.messages : []
      if (awaitingBaselineRef.current !== null && incoming.length !== awaitingBaselineRef.current) {
        awaitingBaselineRef.current = null
        setAwaiting(false)
      }
      setMessages(incoming)
      setBusy(Boolean(result.busy))
      setHasInput(!readOnlyByPlatform && result.hasInput !== false)
      setError(null)
      setLoading(false)
    } catch (caught) {
      if (sequence !== sequenceRef.current) return
      setError(describeConversationError(caught, platformName, live))
      setLoading(false)
    }
  }, [bridge, live, platformId, platformName, preferredTitle, readOnlyByPlatform])

  useEffect(() => {
    sessionIdRef.current = undefined
    setSessionId(undefined)
    setSessionOptions([])
    setSessionTitle('')
  }, [platformId, preferredTitle])

  useEffect(() => {
    let cancelled = false
    let timer: number | undefined
    const tick = async () => {
      if (cancelled) return
      if (document.visibilityState === 'visible') await refresh()
      if (cancelled) return
      timer = window.setTimeout(tick, 1400)
    }
    if (live) void tick()
    else void refresh()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [live, refresh])

  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    element.scrollTop = element.scrollHeight
  }, [messages.length, busy, sending, awaiting, error, sessionId])

  useEffect(() => {
    if (!awaiting) return
    const timer = window.setTimeout(() => {
      awaitingBaselineRef.current = null
      setAwaiting(false)
    }, 15000)
    return () => window.clearTimeout(timer)
  }, [awaiting])

  useEffect(() => {
    const element = textareaRef.current
    if (!element) return
    element.style.height = '0px'
    element.style.height = Math.min(120, element.scrollHeight) + 'px'
  }, [draft])

  const submit = async () => {
    const text = draft.trim()
    if (!text || !bridge || readOnly || sending || busy || awaiting || error || !hasInput) return
    setSending(true)
    try {
      const result = await bridge.submitMessage(platformId, text)
      if (!result.ok) {
        setError(describeConversationError(result.error || '平台没有接收消息', platformName, true))
        return
      }
      setDraft('')
      awaitingBaselineRef.current = messages.length
      setAwaiting(true)
      await refresh()
    } catch (caught) {
      setError(describeConversationError(caught, platformName, true))
    } finally {
      setSending(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submit()
    }
  }

  return (
    <div className="conversation-shell">
      {readOnly ? (
        <div className="conversation-readonly-bar">
          <span className="conversation-readonly-tag">只读</span>
          <span className="conversation-readonly-session" title={sessionTitle || undefined}>{sessionTitle || platformName + ' 真实会话'}</span>
          {sessionOptions.length > 1 ? (
            <select
              className="conversation-session-select"
              value={sessionId || ''}
              onChange={event => {
                const next = event.target.value
                if (next) void refresh(next)
              }}
              aria-label="选择平台会话"
              title="选择要只读显示的平台会话"
            >
              {sessionOptions.map(session => (
                <option key={session.id} value={session.id}>{session.title || session.id}</option>
              ))}
            </select>
          ) : null}
          <button type="button" className="conversation-refresh" onClick={() => void refresh(sessionIdRef.current)} title="刷新平台会话">
            <RefreshCw size={13} aria-hidden="true" />
            刷新
          </button>
        </div>
      ) : null}
      <div className="conversation-scroll" ref={scrollRef} aria-live="polite">
        {loading && messages.length === 0 ? (
          <div className="conversation-empty">
            <span className="conversation-empty-icon"><RefreshCw size={18} className="spin" aria-hidden="true" /></span>
            <strong>正在读取 {platformName} 的真实会话…</strong>
            <small>{readOnly ? '会话来自平台记录，AgentHub 只读展示。' : platformName + ' 在后台执行；这里只同步它的消息。'}</small>
          </div>
        ) : messages.length === 0 ? (
          <div className="conversation-empty">
            <span className="conversation-empty-icon"><Sparkles size={18} aria-hidden="true" /></span>
            <strong>{readOnly ? '这个会话没有可显示的消息' : '还没有消息'}</strong>
            <small>{readOnly ? '继续对话请在 ' + platformName + ' 平台窗口里输入。' : '在下方输入。消息会写入 ' + platformName + ' 的真实会话，由平台继续执行。'}</small>
          </div>
        ) : messages.map((message, index) => (
          <div className={'conversation-message conversation-message--' + message.role} key={(message.id || 'message') + '-' + index}>
            {message.role === 'assistant' ? (
              <span className="conversation-avatar" aria-hidden="true"><Sparkles size={14} /></span>
            ) : null}
            <div className="conversation-bubble">
              {message.role === 'assistant' && message.status ? (
                <span className="conversation-message-status">{message.status}</span>
              ) : null}
              {message.text ? <span className="conversation-text">{message.text}</span> : null}
            </div>
          </div>
        ))}
        {busy ? (
          <div className="conversation-message conversation-message--assistant">
            <span className="conversation-avatar" aria-hidden="true"><Sparkles size={14} /></span>
            <div className="conversation-bubble conversation-typing">
              <span className="conversation-typing-label">{platformName} 正在回复</span>
              <span className="conversation-dots" aria-hidden="true"><i /><i /><i /></span>
            </div>
          </div>
        ) : null}
        {awaiting ? (
          <div className="conversation-awaiting">已发送到 {platformName}，等待平台会话同步…</div>
        ) : null}
        {sending ? (
          <div className="conversation-awaiting">正在写入 {platformName} 会话…</div>
        ) : null}
      </div>
      {error ? (
        <div className="conversation-error" role="alert">
          <span>{error}</span>
          <button type="button" className="conversation-error-retry" onClick={() => void refresh(sessionIdRef.current)} disabled={sending}>
            <RefreshCw size={13} aria-hidden="true" />
            重试
          </button>
        </div>
      ) : null}
      {readOnly ? null : (
        <form
          className="conversation-compose"
          onSubmit={event => {
            event.preventDefault()
            void submit()
          }}
        >
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            rows={1}
            maxLength={8000}
            placeholder={'给 ' + platformName + ' 发消息…'}
            disabled={!bridge || !hasInput || sending || Boolean(error)}
            aria-label={'给 ' + platformName + ' 发消息'}
          />
          <button
            type="submit"
            className="conversation-send"
            disabled={!draft.trim() || sending || busy || awaiting || Boolean(error) || !hasInput}
            aria-label="发送到平台"
            title="发送到平台；实际执行与记录在平台"
          >
            <ArrowUp size={17} aria-hidden="true" />
          </button>
        </form>
      )}
    </div>
  )
}
