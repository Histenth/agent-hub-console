import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import {
  ArrowLeft,
  Check,
  Clock,
  Copy,
  MessageSquare,
  MessagesSquare,
  Search,
  Wrench,
  X,
} from 'lucide-react'
import type { PlatformInfo, SessionDetail, SessionSummary } from '../../../shared/types'
import { api } from '../api'
import { copyToClipboard } from '../utils/copy'
import {
  formatDateTime,
  formatRelativeTime,
  getErrorMessage,
  truncateText,
} from '../utils/format'
import { findPlatform, platformAccent } from '../utils/platform'
import { buildSessionMarkdown, sessionActivityTime, type SessionSelection } from '../utils/session'
import type { ToastKind } from './Toasts'
import { PlatformBadge } from './PlatformBadge'
import { SessionTimeline } from './SessionTimeline'
import {
  EmptyState,
  ErrorPanel,
  InlineWarning,
  PageHeader,
  Skeleton,
} from './ui'

interface SessionsPageProps {
  platforms: PlatformInfo[] | null
  sessions: SessionSummary[] | null
  sessionsError: string | null
  selection: SessionSelection | null
  onSelectSession: (selection: SessionSelection | null) => void
  onRetry: () => void | Promise<void>
  onToast: (kind: ToastKind, message: string) => void
  hasMoreSessions: boolean
  loadingMoreSessions: boolean
  onLoadMore: () => void | Promise<void>
}

interface PlatformFilterOption {
  id: string
  name: string
  adapter?: string
  count: number
}

function SessionListSkeleton() {
  return (
    <div className="session-list-skeleton" role="status" aria-label="正在加载会话列表">
      {[0, 1, 2, 3, 4].map((item) => (
        <div className="session-skeleton-item" key={item}>
          <div className="session-skeleton-item__top">
            <Skeleton width={19} height={19} />
            <Skeleton width="62%" height={12} />
          </div>
          <Skeleton width="84%" height={10} />
          <Skeleton width="70%" height={10} />
        </div>
      ))}
    </div>
  )
}

function DetailSkeleton() {
  return (
    <div className="detail-skeleton" role="status" aria-label="正在加载会话详情">
      <Skeleton width="26%" height={10} />
      <Skeleton height={64} />
      <div className="timeline-skeleton">
        {[0, 1, 2].map((item) => (
          <div className="timeline-skeleton__row" key={item}>
            <Skeleton width={28} height={28} className="skeleton--round" />
            <div className="timeline-skeleton__card">
              <Skeleton width="34%" height={11} />
              <Skeleton height={12} />
              <Skeleton width="72%" height={12} />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

function SessionDetailMeta({ detail }: { detail: SessionDetail }) {
  const { session, events } = detail
  return (
    <div className="session-meta-grid">
      <div className="meta-card meta-card--wide">
        <span className="meta-label">工作目录 / cwd</span>
        <span className="meta-value meta-value--path">{session.cwd || '—'}</span>
      </div>
      <div className="meta-card">
        <span className="meta-label">来源</span>
        <span className="meta-value">
          <span className="chip">{detail.source}</span>
        </span>
      </div>
      <div className="meta-card">
        <span className="meta-label">消息 / 工具 / 事件</span>
        <span className="meta-value meta-value--mono">
          {session.messageCount} / {session.toolCount} / {events.length}
        </span>
      </div>
      <div className="meta-card">
        <span className="meta-label">创建时间</span>
        <span className="meta-value">{formatDateTime(session.createdAt)}</span>
      </div>
      <div className="meta-card">
        <span className="meta-label">更新时间</span>
        <span className="meta-value">{formatDateTime(session.updatedAt)}</span>
      </div>
      {session.parentSessionId && (
        <div className="meta-card">
          <span className="meta-label">父会话</span>
          <span className="meta-value meta-value--path">{session.parentSessionId}</span>
        </div>
      )}
    </div>
  )
}

export function SessionsPage({
  platforms,
  sessions,
  sessionsError,
  selection,
  onSelectSession,
  onRetry,
  onToast,
  hasMoreSessions,
  loadingMoreSessions,
  onLoadMore,
}: SessionsPageProps) {
  const [filter, setFilter] = useState<string>('all')
  const [query, setQuery] = useState('')
  const [detail, setDetail] = useState<SessionDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [detailNonce, setDetailNonce] = useState(0)
  const [copied, setCopied] = useState(false)
  const detailScrollRef = useRef<HTMLDivElement>(null)

  const selectedPlatformId = selection?.platformId ?? null
  const selectedSessionId = selection?.sessionId ?? null
  const normalizedQuery = query.trim().toLowerCase()

  const filterOptions = useMemo<PlatformFilterOption[]>(() => {
    const counts = new Map<string, number>()
    sessions?.forEach((session) => {
      counts.set(session.platformId, (counts.get(session.platformId) ?? 0) + 1)
    })

    const options: PlatformFilterOption[] = []
    const seen = new Set<string>()
    platforms?.forEach((platform) => {
      seen.add(platform.id)
      options.push({
        id: platform.id,
        name: platform.name,
        adapter: platform.adapter,
        count: counts.get(platform.id) ?? 0,
      })
    })
    sessions?.forEach((session) => {
      if (seen.has(session.platformId)) return
      seen.add(session.platformId)
      const known = findPlatform(platforms, session.platformId)
      options.push({
        id: session.platformId,
        name: known?.name ?? session.platformId,
        adapter: known?.adapter,
        count: counts.get(session.platformId) ?? 0,
      })
    })
    return options
  }, [platforms, sessions])

  useEffect(() => {
    if (filter !== 'all' && !filterOptions.some((option) => option.id === filter)) {
      setFilter('all')
    }
  }, [filter, filterOptions])

  const visibleSessions = useMemo(() => {
    if (!sessions) return []
    return [...sessions]
      .filter((session) => filter === 'all' || session.platformId === filter)
      .filter((session) => {
        if (!normalizedQuery) return true
        return [session.title, session.preview, session.id, session.cwd, session.agentName].some(
          (value) => value?.toLowerCase().includes(normalizedQuery),
        )
      })
      .sort((left, right) => sessionActivityTime(right) - sessionActivityTime(left))
  }, [sessions, filter, normalizedQuery])

  const selectedSummary = useMemo(() => {
    if (!selection) return null
    return (
      sessions?.find(
        (session) => session.platformId === selection.platformId && session.id === selection.sessionId,
      ) ?? null
    )
  }, [sessions, selection])

  useEffect(() => {
    if (!selectedPlatformId || !selectedSessionId) {
      setDetail(null)
      setDetailError(null)
      setDetailLoading(false)
      return
    }
    let cancelled = false
    setDetail(null)
    setDetailError(null)
    setDetailLoading(true)
    api
      .getSession(selectedPlatformId, selectedSessionId)
      .then((data) => {
        if (cancelled) return
        setDetail(data)
        setDetailLoading(false)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setDetailError(getErrorMessage(error))
        setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedPlatformId, selectedSessionId, detailNonce])

  useEffect(() => {
    setCopied(false)
    detailScrollRef.current?.scrollTo({ top: 0 })
  }, [selectedPlatformId, selectedSessionId])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 2000)
    return () => window.clearTimeout(timer)
  }, [copied])

  const handleCopy = useCallback(async () => {
    if (!detail) return
    try {
      await copyToClipboard(buildSessionMarkdown(detail))
      setCopied(true)
      onToast('success', '对话已复制为 Markdown 文本。')
    } catch (error) {
      onToast('error', `复制失败：${getErrorMessage(error)}`)
    }
  }, [detail, onToast])

  const hasNarrowing = filter !== 'all' || normalizedQuery.length > 0
  const clearNarrowing = useCallback(() => {
    setFilter('all')
    setQuery('')
  }, [])

  const headerSummary = detail?.session ?? selectedSummary
  const headerPlatformName =
    detail?.platformName ??
    (selectedPlatformId
      ? findPlatform(platforms, selectedPlatformId)?.name ?? selectedPlatformId
      : '未知平台')
  const headerAdapter =
    findPlatform(platforms, selectedPlatformId)?.adapter ??
    headerSummary?.platformId ??
    selectedPlatformId ??
    ''
  const headerTitle = headerSummary?.title?.trim() || (detailLoading ? '读取会话…' : '未命名会话')
  const listCount = visibleSessions.length
  const loadedCount = sessions?.length ?? 0

  return (
    <div className="page page--sessions">
      <PageHeader
        eyebrow="Sessions"
        title="Sessions"
        description="浏览跨平台会话，从发起、推理、工具调用到结果返回，完整查看处理过程。"
      />

      <div className={`sessions-grid${selection ? ' has-selection' : ''}`}>
        <section className="panel session-list-pane" aria-label="会话列表">
          <div className="session-list-controls">
            <div className="filter-row" role="group" aria-label="按平台筛选会话">
              <button
                type="button"
                className={`filter-chip${filter === 'all' ? ' is-active' : ''}`}
                aria-pressed={filter === 'all'}
                onClick={() => setFilter('all')}
              >
                <span className="filter-chip__label">All</span>
                <span className="filter-chip__count">{loadedCount}</span>
              </button>
              {filterOptions.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className={`filter-chip${filter === option.id ? ' is-active' : ''}`}
                  aria-pressed={filter === option.id}
                  onClick={() => setFilter(option.id)}
                >
                  <span
                    className="filter-chip__dot"
                    style={{ backgroundColor: platformAccent(option.adapter, option.name) } as CSSProperties}
                    aria-hidden="true"
                  />
                  <span className="filter-chip__label">{option.name}</span>
                  <span className="filter-chip__count">{option.count}</span>
                </button>
              ))}
            </div>

            <div className="search-shell">
              <Search size={15} className="search-shell__icon" aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索标题、内容、cwd 或会话 ID"
                aria-label="搜索会话"
                autoComplete="off"
                spellCheck={false}
              />
              {query && (
                <button
                  type="button"
                  className="search-clear"
                  aria-label="清除搜索"
                  onClick={() => setQuery('')}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          {sessions !== null && (
            <div className="session-list-summary">
              <span>
                {hasNarrowing
                  ? `${listCount} / ${loadedCount} 个会话`
                  : `${loadedCount} 个会话`}
              </span>
              <span className="session-list-summary__hint">
                {hasMoreSessions ? `已加载最近 ${loadedCount} 条 · 可继续加载` : `已加载 ${loadedCount} 条`}
              </span>
            </div>
          )}

          {sessions !== null && sessionsError && (
            <div className="session-list-warning">
              <InlineWarning onRetry={onRetry}>
                会话列表刷新失败，当前显示上一次的结果。
              </InlineWarning>
            </div>
          )}

          {sessions === null && !sessionsError && <SessionListSkeleton />}

          {sessions === null && sessionsError && (
            <div className="session-list-state">
              <ErrorPanel
                compact
                title="会话列表加载失败"
                message={sessionsError}
                onRetry={onRetry}
              />
            </div>
          )}

          {sessions !== null && sessions.length === 0 && (
            <div className="session-list-state">
              <EmptyState
                compact
                icon={<MessagesSquare size={19} />}
                title="尚未发现会话"
                description="平台 home 路径下出现会话记录后，这里会自动展示。"
                action={
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => void onRetry()}
                  >
                    重新扫描
                  </button>
                }
              />
            </div>
          )}

          {sessions !== null && sessions.length > 0 && listCount === 0 && (
            <div className="session-list-state">
              <EmptyState
                compact
                icon={<Search size={19} />}
                title="没有匹配的会话"
                description="换一个关键词，或清除平台筛选后再试。"
                action={
                  hasNarrowing ? (
                    <button type="button" className="btn btn--secondary btn--sm" onClick={clearNarrowing}>
                      清除筛选和搜索
                    </button>
                  ) : undefined
                }
              />
            </div>
          )}

          {sessions !== null && listCount > 0 && (
            <div className="session-list-scroll">
              {visibleSessions.map((session) => {
                const known = findPlatform(platforms, session.platformId)
                const isSelected =
                  selection?.platformId === session.platformId && selection?.sessionId === session.id
                const activity = session.updatedAt ?? session.createdAt
                return (
                  <button
                    key={`${session.platformId}:${session.id}`}
                    type="button"
                    className={`session-item${isSelected ? ' is-active' : ''}`}
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() =>
                      onSelectSession({ platformId: session.platformId, sessionId: session.id })
                    }
                  >
                    <span className="session-item__top">
                      <PlatformBadge
                        adapter={known?.adapter}
                        name={known?.name ?? session.platformId}
                        size="sm"
                      />
                      <span className="session-item__title" title={session.title || session.id}>
                        {session.title?.trim() || '未命名会话'}
                      </span>
                    </span>
                    <span className="session-item__meta">
                      <span title={formatDateTime(activity)}>
                        <Clock size={11} aria-hidden="true" />
                        {formatRelativeTime(activity)}
                      </span>
                      <span>
                        <MessageSquare size={11} aria-hidden="true" />
                        {session.messageCount} 消息
                      </span>
                      <span>
                        <Wrench size={11} aria-hidden="true" />
                        {session.toolCount} 工具
                      </span>
                    </span>
                    {session.preview && (
                      <span className="session-item__preview">{truncateText(session.preview, 170)}</span>
                    )}
                  </button>
                )
              })}
            </div>
          )}

          {sessions !== null && listCount > 0 && hasMoreSessions && (
            <div className="session-list-more">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={loadingMoreSessions}
                onClick={() => void onLoadMore()}
              >
                {loadingMoreSessions ? '正在加载…' : '加载更多会话'}
              </button>
            </div>
          )}
        </section>

        <section className="panel session-detail-pane" aria-label="会话详情">
          {!selection ? (
            <div className="detail-placeholder">
              <div className="detail-placeholder__icon" aria-hidden="true">
                <MessagesSquare size={22} />
              </div>
              <h2>选择一个会话</h2>
              <p>在左侧选择会话，查看标题、工作目录、来源与完整的事件时间线。</p>
            </div>
          ) : (
            <>
              <div className="session-detail-head">
                <button
                  type="button"
                  className="icon-btn detail-back"
                  aria-label="返回会话列表"
                  onClick={() => onSelectSession(null)}
                >
                  <ArrowLeft size={17} aria-hidden="true" />
                </button>
                <div className="session-detail-title-wrap">
                  <div className="session-detail-badges">
                    <PlatformBadge
                      adapter={headerAdapter}
                      name={headerPlatformName}
                      size="sm"
                    />
                    <span>{headerPlatformName}</span>
                    {headerSummary?.agentName && (
                      <span className="chip">{headerSummary.agentName}</span>
                    )}
                  </div>
                  <h2 className="session-detail-title">{headerTitle}</h2>
                </div>
                <button
                  type="button"
                  className={`btn btn--secondary btn--sm session-copy-btn${copied ? ' is-copied' : ''}`}
                  onClick={() => void handleCopy()}
                  disabled={!detail}
                  title="复制为 Markdown 文本"
                >
                  {copied ? (
                    <Check size={14} aria-hidden="true" />
                  ) : (
                    <Copy size={14} aria-hidden="true" />
                  )}
                  {copied ? '已复制' : '复制对话'}
                </button>
                <span className="sr-only" role="status">
                  {copied ? '对话已复制到剪贴板' : ''}
                </span>
              </div>

              <div className="session-detail-scroll" ref={detailScrollRef}>
                {detailLoading && <DetailSkeleton />}

                {!detailLoading && detailError && (
                  <ErrorPanel
                    title="会话详情加载失败"
                    message={detailError}
                    onRetry={() => setDetailNonce((value) => value + 1)}
                    retryLabel="重新加载会话"
                  />
                )}

                {!detailLoading && detail && (
                  <>
                    <SessionDetailMeta detail={detail} />
                    {detail.truncated && (
                      <InlineWarning>
                        会话较长，服务端返回的事件已截断；下面仅展示已返回的事件。
                      </InlineWarning>
                    )}
                    <SessionTimeline events={detail.events} />
                  </>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  )
}
