import { useMemo, useState } from 'react'
import { BookOpen, CircleAlert, Loader2, Pencil, RefreshCw, Save, Search, X } from 'lucide-react'
import type { DesktopKnowledgeResult, DesktopPlatformRuleEntry, DesktopRuleEntry, DesktopSaveRuleResult } from '../../../shared/desktop'

type RuleDoc = DesktopRuleEntry | DesktopPlatformRuleEntry

interface MvpRulesPanelProps {
  knowledge: DesktopKnowledgeResult | null
  loading: boolean
  error: string | null
  onRefresh: () => void | Promise<void>
  onSaveRule?: (relativePath: string, content: string, baseSha256: string) => Promise<DesktopSaveRuleResult>
}

function isPlatformRule(rule: RuleDoc): rule is DesktopPlatformRuleEntry {
  return 'platformId' in rule
}

export function MvpRulesPanel({ knowledge, loading, error, onRefresh, onSaveRule }: MvpRulesPanelProps) {
  const [scope, setScope] = useState('全部')
  const [category, setCategory] = useState('全部分类')
  const [search, setSearch] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [saveError, setSaveError] = useState<string | null>(null)
  const rules = knowledge?.rules || []
  const platformRules = knowledge?.platformRules || []
  const all: RuleDoc[] = useMemo(() => [...rules, ...platformRules], [rules, platformRules])
  const scopes = useMemo(() => ['全部', ...new Set(all.map(rule => rule.scope))], [all])
  const categories = useMemo(() => ['全部分类', ...new Set(all.map(rule => rule.category || '其他'))], [all])
  const visible = useMemo(() => {
    const wanted = search.trim().toLowerCase()
    return all.filter(rule => {
      if (scope !== '全部' && rule.scope !== scope) return false
      if (category !== '全部分类' && (rule.category || '其他') !== category) return false
      if (!wanted) return true
      return [rule.title, rule.relativePath, rule.category, rule.content].join(' ').toLowerCase().includes(wanted)
    })
  }, [all, category, scope, search])
  const groups = useMemo(() => {
    const map = new Map<string, RuleDoc[]>()
    for (const rule of visible) {
      const key = rule.category || '其他'
      if (!map.has(key)) map.set(key, [])
      map.get(key)!.push(rule)
    }
    return [...map.entries()]
  }, [visible])
  const selected = visible.find(rule => rule.id === selectedId) || visible[0] || null
  const editing = Boolean(selected && editingId === selected.id)
  const canEdit = Boolean(selected && !isPlatformRule(selected) && onSaveRule)

  function startEdit() {
    if (!selected || !canEdit) return
    setEditingId(selected.id)
    setDraft(selected.content)
    setNotice('')
    setSaveError(null)
  }

  async function save() {
    if (!selected || !onSaveRule) return
    setSaving(true)
    setSaveError(null)
    setNotice('')
    try {
      const result = await onSaveRule(selected.relativePath, draft, selected.sha256)
      if (!result || !result.ok) throw new Error(result && result.error ? result.error : '保存规则失败')
      setEditingId(null)
      if (result.render && result.render.ok === false) {
        setNotice('源文件已保存，但平台规则生成失败：' + (result.render.error || '未知错误') + '。修复后请重新保存。备份：' + (result.backup || ''))
      } else {
        setNotice('已保存并重新生成平台规则。原文件备份：' + (result.backup || ''))
      }
      await Promise.resolve(onRefresh())
    } catch (caught) {
      setSaveError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="mvp-view" aria-label="规则">
      <header className="mvp-view-head">
        <div>
          <h2>规则</h2>
          <p>保存通用规则时会备份原文件并重新生成各平台入口。平台项目规则仅供查看。</p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void onRefresh() }} disabled={loading}>
          {loading ? <Loader2 size={14} className="mvp-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}刷新
        </button>
      </header>
      <div className="mvp-view-scroll">
        {error ? <div className="mvp-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{error}</span></div> : null}
        <div className="mvp-stat-row">
          <span><strong>{rules.length}</strong> 条通用规则</span>
          <span><strong>{platformRules.length}</strong> 条平台项目规则</span>
          <span>规则版本 <code>{knowledge?.rulesVersion || '未读取'}</code></span>
          <span>按分类分组 · {categories.length - 1} 类</span>
        </div>
        <div className="mvp-split">
          <aside className="mvp-split-list">
            <div className="mvp-rule-toolbar">
              <label className="mvp-search"><Search size={13} aria-hidden="true" /><input aria-label="搜索规则" value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索规则标题、路径或内容" /></label>
              <select value={category} onChange={event => setCategory(event.target.value)} aria-label="规则分类">
                {categories.map(item => <option key={item} value={item}>{item}</option>)}
              </select>
            </div>
            <div className="mvp-tabs" role="group" aria-label="规则范围">
              {scopes.map(item => (
                <button key={item} type="button" aria-pressed={scope === item} className={'mvp-tab' + (scope === item ? ' is-active' : '')} onClick={() => setScope(item)}>{item}</button>
              ))}
            </div>
            {loading && !all.length ? <div className="mvp-list-empty"><Loader2 size={16} className="mvp-spin" aria-hidden="true" />正在读取规则…</div> : null}
            {!loading && !visible.length ? <div className="mvp-list-empty"><BookOpen size={20} aria-hidden="true" />没有匹配的规则</div> : null}
            {groups.map(([groupName, items]) => (
              <div key={groupName} className="mvp-rule-group">
                <div className="mvp-list-group-title">{groupName}<span>{items.length}</span></div>
                {items.map(rule => (
                  <button key={rule.id} type="button" aria-pressed={selected?.id === rule.id} className={'mvp-list-item' + (selected?.id === rule.id ? ' is-selected' : '')} onClick={() => { setSelectedId(rule.id); setEditingId(null); setNotice(''); setSaveError(null) }}>
                    <span className="mvp-list-item-title">{rule.title}</span>
                    <span className="mvp-list-item-meta">
                      {isPlatformRule(rule) ? rule.platformName + ' · ' + rule.project : rule.scopeLabel}
                    </span>
                    <code>{rule.relativePath}</code>
                  </button>
                ))}
              </div>
            ))}
          </aside>
          <article className="mvp-split-doc">
            {selected ? (
              <>
                <header className="mvp-doc-head">
                  <div>
                    <span className="mvp-kicker">{isPlatformRule(selected) ? '平台项目规则 · 只读' : selected.scopeLabel + ' · ' + (selected.category || '其他')}</span>
                    <h3>{selected.title}</h3>
                  </div>
                  <span className="mvp-badge">{selected.relativePath}</span>
                </header>
                <div className="mvp-doc-meta">
                  <span>更新：{new Date(selected.updatedAt).toLocaleString('zh-CN', { hour12: false })}</span>
                  <span>SHA-256：<code>{selected.sha256.slice(0, 16)}</code></span>
                  <span>{selected.size.toLocaleString('zh-CN')} 字符</span>
                </div>
                {notice ? <div className="mvp-notice mvp-rule-notice">{notice}</div> : null}
                {saveError ? <div className="mvp-error mvp-rule-notice"><CircleAlert size={14} aria-hidden="true" /><span>{saveError}</span></div> : null}
                <div className="mvp-rule-actions">
                  {canEdit && !editing ? <button type="button" className="btn btn-primary btn-sm" onClick={startEdit}><Pencil size={13} aria-hidden="true" />编辑规则</button> : null}
                  {!isPlatformRule(selected) && !onSaveRule ? <span className="mvp-muted">当前客户端不支持编辑规则</span> : null}
                  {isPlatformRule(selected) ? <span className="mvp-muted">平台项目规则请在对应平台项目中修改</span> : null}
                </div>
                {editing ? (
                  <>
                    <textarea className="mvp-rule-editor" value={draft} onChange={event => setDraft(event.target.value)} spellCheck={false} aria-label="编辑规则内容" />
                    <div className="mvp-rule-actions">
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => { void save() }} disabled={saving}>{saving ? <Loader2 size={13} className="mvp-spin" aria-hidden="true" /> : <Save size={13} aria-hidden="true" />}保存并重新生成平台规则</button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setEditingId(null); setDraft(''); setNotice(''); setSaveError(null) }} disabled={saving}><X size={13} aria-hidden="true" />取消</button>
                    </div>
                  </>
                ) : (
                  <pre className="mvp-doc-body">{selected.content}</pre>
                )}
              </>
            ) : <div className="mvp-list-empty"><BookOpen size={22} aria-hidden="true" />选择左侧规则查看内容</div>}
          </article>
        </div>
      </div>
    </section>
  )
}
