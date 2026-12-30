import { useCallback, useEffect, useRef, useState } from 'react'
import { Archive, ChevronRight, CircleAlert, Search, X } from 'lucide-react'
import type { AgentHubDesktopApi, DesktopPlatformArchiveMatch, DesktopPlatformArchiveReadResult, DesktopPlatformArchiveResult, DesktopPlatformArchiveSearchResult } from '../../../shared/desktop'
import type { DesktopPlatformInfo } from '../../../shared/platforms'
import { AgentIdentity } from './AgentRoles'
import { MvpDialog } from './MvpDialog'
import './mvp-archive.css'

const PLATFORMS = ['dsh', 'codex', 'workbuddy', 'doubao'] as const

interface MvpArchivePanelProps { bridge: AgentHubDesktopApi; platforms?: DesktopPlatformInfo[] }

function dateLabel(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return ''
  return new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

export function MvpArchivePanel({ bridge, platforms = [] }: MvpArchivePanelProps) {
  const [selected, setSelected] = useState<string[]>([...PLATFORMS])
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<DesktopPlatformArchiveResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [searching, setSearching] = useState(true)
  const [searchResult, setSearchResult] = useState<DesktopPlatformArchiveSearchResult | null>(null)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [current, setCurrent] = useState<DesktopPlatformArchiveMatch | null>(null)
  const [record, setRecord] = useState<DesktopPlatformArchiveReadResult | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const searchSequence = useRef(0)
  const appliedQuery = useRef('')
  const readSequence = useRef(0)

  function identity(platform: string) {
    const id = PLATFORMS.find(item => item === platform)
    return id ? <AgentIdentity id={id} iconDataUrl={platforms.find(item => item.platformId === id)?.iconDataUrl} /> : platform
  }

  const search = useCallback(async (value: string) => {
    const sequence = ++searchSequence.current
    const term = value.trim()
    appliedQuery.current = term
    setSubmitted(term)
    setSearching(true)
    setSearchError(null)
    try {
      const next = await bridge.searchPlatformArchive({ query: term, limit: 20 })
      if (!next || next.ok === false) throw new Error(next?.error || '检索归档失败')
      if (sequence === searchSequence.current) setSearchResult(next)
    } catch (caught) {
      if (sequence === searchSequence.current) setSearchError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      if (sequence === searchSequence.current) setSearching(false)
    }
  }, [bridge])

  useEffect(() => {
    void search('')
    return () => { searchSequence.current++ }
  }, [search])

  function clearSearch() {
    setQuery('')
    input.current?.focus()
    void search('')
  }

  async function run() {
    if (running || !selected.length) return
    setRunning(true)
    setError(null)
    setResult(null)
    try {
      const next = await bridge.archivePlatformSessions({ platforms: selected })
      if (next?.platforms?.length) setResult(next)
      if (!next || next.ok === false) setError(next?.error || '部分会话未能归档，请查看结果。')
      if (next?.ok || next?.platforms?.some(item => item.archived)) void search(appliedQuery.current)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally { setRunning(false) }
  }

  async function openDocument(match: DesktopPlatformArchiveMatch) {
    const sequence = ++readSequence.current
    setCurrent(match)
    setReadError(null)
    setRecord(null)
    try {
      const next = await bridge.readPlatformArchive(match.platform, match.sessionId, { maxChars: 12000 })
      if (!next || next.ok === false) throw new Error(next?.error || '读取归档失败')
      if (sequence === readSequence.current) setRecord(next)
    } catch (caught) {
      if (sequence === readSequence.current) setReadError(caught instanceof Error ? caught.message : String(caught))
    }
  }

  const matches = searchResult?.matches || []
  return (
    <section className="mvp-view mvp-archive" aria-label="归档">
      <header className="mvp-view-head">
        <div><h2>归档</h2><p>查阅各平台的会话副本和关联产出，原始会话保持不变。</p></div>
      </header>
      <div className="archive-grid">
        <section className="archive-library mvp-card" aria-label="归档检索">
          <form role="search" onSubmit={event => { event.preventDefault(); void search(query) }}>
            <div className="mvp-search">
              <Search size={14} aria-hidden="true" />
              <input aria-label="搜索归档会话" ref={input} value={query} onChange={event => {
                const value = event.target.value
                setQuery(value)
                if (!value && submitted) void search('')
              }} placeholder="搜索会话标题、正文、项目或会话 ID" />
              {query ? <button type="button" aria-label="清空检索" onClick={clearSearch}><X size={13} aria-hidden="true" /></button> : null}
            </div>
            <button type="submit" className="btn btn-ghost btn-sm" disabled={searching}>检索</button>
          </form>
          <header className="archive-heading">
            <h3>{submitted ? '检索结果' : '最近归档'}</h3>
            {!searchError && !searching ? <span>{submitted ? '显示 ' + matches.length + ' 条' : '共 ' + (searchResult?.total ?? matches.length) + ' 条'}</span> : null}
          </header>
          <div className="archive-list" key={submitted} aria-busy={searching}>
            {searching ? <div className="archive-empty" role="status">正在检索归档…</div> : searchError ? (
              <div className="archive-empty" role="alert"><CircleAlert size={14} /><span>{searchError}</span><button className="btn btn-ghost btn-sm" onClick={() => { void search(submitted) }}>重试</button></div>
            ) : matches.length ? matches.map(match => (
              <button type="button" className="archive-row" key={match.platform + ':' + match.sessionId} onClick={() => { void openDocument(match) }}>
                <span className="archive-row-meta">
                  {identity(match.platform)}
                  {match.linkedProject ? <span>{match.linkedProject}</span> : null}
                  {match.artifactCount > 0 ? <span>{match.artifactCount} 项产出</span> : null}
                  <time title={match.importedAt || match.updatedAt || ''}>{dateLabel(match.importedAt || match.updatedAt)}</time>
                </span>
                <strong>{match.title || match.sessionId}</strong>
                {match.match === 'transcript' && match.snippet ? <span className="archive-snippet">{match.snippet}</span> : null}
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            )) : (
              <div className="archive-empty" role="status">
                {submitted ? <Search size={20} /> : <Archive size={20} />}
                <strong>{submitted ? '没有匹配的会话' : '还没有归档会话'}</strong>
                {submitted ? <button type="button" className="btn btn-ghost btn-sm" onClick={clearSearch}>查看最近归档</button> : <span>选择平台并开始归档，会话副本会显示在这里。</span>}
              </div>
            )}
            {!searching && !searchError && searchResult?.truncated ? <p className="archive-note">{submitted ? '仅显示本次检索范围内的结果，可尝试更具体的关键词。' : '显示最近 20 条，查找更早的会话请使用检索。'}</p> : null}
          </div>
        </section>

        <aside className="archive-actions" aria-label="归档管理">
          <section className="mvp-card">
            <header className="archive-heading"><h3>归档平台</h3><span>已选 {selected.length} / {PLATFORMS.length}</span></header>
            <div className="archive-sources">
              {PLATFORMS.map(id => (
                <label key={id}>{identity(id)}
                  <input type="checkbox" disabled={running} checked={selected.includes(id)}
                    onChange={() => setSelected(previous => previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id])} />
                </label>
              ))}
            </div>
            <button type="button" className="btn btn-primary btn-sm archive-run" onClick={() => { void run() }} disabled={running || !selected.length}>
              <Archive size={14} aria-hidden="true" />{running ? '正在归档…' : '归档所选平台'}
            </button>
            <details>
              <summary>归档范围与保存位置</summary>
              <p>DSH、Codex 和 WorkBuddy 每个平台最多 500 条。豆包仅包含当前自动化实例侧栏可见的会话。内容未变化时自动跳过。</p>
              <p>副本保存在 <code>{result?.home || 'AGENTHUB_HOME'}/记忆/平台会话/</code>。项目产出仅保留引用。</p>
            </details>
            {error ? <div className="mvp-error" role="alert"><CircleAlert size={14} /><span>{error}</span></div> : null}
          </section>
          {result ? (
            <section className="mvp-card archive-result" role="status">
              <header className="archive-heading"><h3>本次归档</h3><time>{dateLabel(result.finishedAt)}</time></header>
              {result.platforms?.map(item => (
                <div key={item.platform}>
                  {identity(item.platform)}
                  <p>归档 {item.archived} · 跳过 {item.skipped} · <span className={item.failed ? 'has-failures' : ''}>失败 {item.failed}</span></p>
                  {item.skippedReason ? <p>{item.skippedReason}</p> : null}
                  {item.errors?.length ? <details><summary>查看失败原因</summary>{item.errors.map((entry, index) => <p key={index}>{entry.sessionId} {entry.error}</p>)}</details> : null}
                </div>
              ))}
            </section>
          ) : null}
        </aside>
      </div>
      {current ? (
        <MvpDialog title="归档会话" workspace onClose={() => { readSequence.current++; setCurrent(null) }}>
          <div className="archive-reader" tabIndex={0}>
            <h3>{current.title || current.sessionId}</h3>
            <div>{identity(current.platform)} <code>{current.sessionId}</code></div>
            {readError ? <div role="alert">{readError}</div> : !record ? <p role="status">正在读取会话…</p> : (
              <>
                {record.outputs?.count ? <p>项目产出 {record.outputs.count} 项 · {record.outputs.artifactsRoot}</p> : null}
                {record.transcriptTruncated ? <p>仅预览前 12,000 个字符，完整记录见 <code>{record.dir}/transcript.md</code></p> : null}
                <pre>{record.transcript || '这条会话没有可显示的正文。'}</pre>
              </>
            )}
          </div>
        </MvpDialog>
      ) : null}
    </section>
  )
}
