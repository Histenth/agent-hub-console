import { useMemo, useState } from 'react'
import { CircleAlert, Library, Loader2, RefreshCw, Sparkles } from 'lucide-react'
import type { DesktopKnowledgeResult } from '../../../shared/desktop'

interface MvpSkillsPanelProps {
  knowledge: DesktopKnowledgeResult | null
  loading: boolean
  error: string | null
  onRefresh: () => void
}

function timeLabel(value: string): string {
  try { return new Date(value).toLocaleString('zh-CN', { hour12: false }) } catch { return value }
}

export function MvpSkillsPanel({ knowledge, loading, error, onRefresh }: MvpSkillsPanelProps) {
  const [selectedName, setSelectedName] = useState<string | null>(null)
  const skills = knowledge?.skills || []
  const assignments = (knowledge?.skillAssignments || []).filter(item => Array.isArray(item.skills) && item.skills.length > 0)
  const selected = useMemo(() => skills.find(skill => skill.name === selectedName) || skills[0] || null, [skills, selectedName])

  return (
    <section className="mvp-view" aria-label="技能">
      <header className="mvp-view-head">
        <div>
          <h2>技能</h2>
          <p>浏览只读技能库。主 Agent 会在派发任务时按需选用技能，选择结果会记录在下方。</p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onRefresh} disabled={loading}>
          {loading ? <Loader2 size={14} className="mvp-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}刷新
        </button>
      </header>
      <div className="mvp-view-scroll">
        {error ? <div className="mvp-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{error}</span></div> : null}
        <details className="mvp-muted" style={{ marginBottom: 10 }}>
          <summary>给 Agent 的接口</summary>
          <p>主 Agent 通过 <code>workbuddy_skills</code> 读取技能，再用 <code>workbuddy_send</code> 传入 <code>skills</code>。</p>
        </details>
        <div className="mvp-stat-row">
          <span><strong>{skills.length}</strong> 个可用技能</span>
          <span>库路径 <code>{knowledge?.skillLibrary || '未读取'}</code></span>
          <span><strong>{assignments.length}</strong> 条最近分配记录</span>
        </div>

        <section className="mvp-card mvp-assignments">
          <div className="mvp-card-head">
            <div>
              <span className="mvp-kicker">由主 Agent 决定</span>
              <h3>最近分配给子 Agent 的技能</h3>
            </div>
          </div>
          {assignments.length === 0 ? (
            <p className="mvp-muted"><Sparkles size={14} aria-hidden="true" />还没有分配记录。主 Agent 派发任务并选用技能后，记录会出现在这里。</p>
          ) : (
            <div className="mvp-assignment-list">
              {assignments.slice(0, 8).map((item, index) => (
                <div key={item.at + '-' + index} className="mvp-assignment">
                  <div className="mvp-assignment-head">
                    <span className="mvp-badge">{timeLabel(item.at)}</span>
                    <span className={'mvp-badge ' + (item.status === 'sent' ? 'mvp-badge--ok' : 'mvp-badge--warn')}>{item.status || '已记录'}</span>
                    {item.target ? <span className="mvp-muted">{item.target}</span> : null}
                  </div>
                  <div className="mvp-chips">
                    {(item.skills || []).map(skill => <code key={skill} className="mvp-chip">{skill}</code>)}
                  </div>
                  {item.request ? <span className="mvp-assignment-request" title={item.request}>{item.request}</span> : null}
                </div>
              ))}
            </div>
          )}
        </section>

        <div className="mvp-split">
          <aside className="mvp-split-list">
            {loading && !skills.length ? <div className="mvp-list-empty"><Loader2 size={16} className="mvp-spin" aria-hidden="true" />正在读取技能…</div> : null}
            {!loading && !skills.length ? <div className="mvp-list-empty"><Library size={20} aria-hidden="true" /><span>技能库为空或未找到</span><span className="mvp-muted">把含 SKILL.md 的文件夹放入技能库后点刷新。</span></div> : null}
            {skills.map(skill => (
              <button key={skill.id} type="button" aria-pressed={selected?.name === skill.name} className={'mvp-list-item' + (selected?.name === skill.name ? ' is-selected' : '')} onClick={() => setSelectedName(skill.name)}>
                <span className="mvp-list-item-title"><Library size={14} aria-hidden="true" />{skill.name}</span>
                <span className="mvp-skill-desc">{skill.description || '（没有 description）'}</span>
                <code>{skill.folder}</code>
              </button>
            ))}
          </aside>
          <article className="mvp-split-doc">
            {selected ? (
              <>
                <header className="mvp-doc-head">
                  <div>
                    <span className="mvp-kicker">技能 · {selected.folder}</span>
                    <h3>{selected.name}</h3>
                  </div>
                  <span className="mvp-badge">{selected.files.length} 个文件</span>
                  {selected.truncated ? <span className="mvp-badge mvp-badge--warn">内容已截断</span> : null}
                </header>
                {selected.description ? <p className="mvp-skill-summary">{selected.description}</p> : null}
                <div className="mvp-doc-meta">
                  <span>路径：<code>{selected.source}</code></span>
                  <span>SHA-256：<code>{selected.sha256.slice(0, 16)}</code></span>
                  <span>{selected.size.toLocaleString('zh-CN')} 字符</span>
                </div>
                {selected.files.length > 1 ? (
                  <div className="mvp-chips mvp-skill-files">
                    {selected.files.slice(0, 12).map(file => <code key={file} className="mvp-chip">{file}</code>)}
                    {selected.files.length > 12 ? <span className="mvp-muted">+{selected.files.length - 12} 个文件</span> : null}
                  </div>
                ) : null}
                <pre className="mvp-doc-body">{selected.content}</pre>
              </>
            ) : <div className="mvp-list-empty"><Library size={22} aria-hidden="true" />选择左侧技能查看 SKILL.md</div>}
          </article>
        </div>
      </div>
    </section>
  )
}
