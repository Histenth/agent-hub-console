import { useState } from 'react'
import { CircleAlert, Loader2, RefreshCw, Wallet } from 'lucide-react'
import type { AgentHubDesktopApi, DesktopPlatformId, DesktopPlatformQuota, DesktopQuotaMode } from '../../../shared/desktop'
import type { DesktopPlatformInfo } from '../../../shared/platforms'
import { QuotaMeters } from './QuotaMeters'
import { quotaStatusText } from '../mvp-helpers'

interface MvpQuotaPanelProps {
  bridge: AgentHubDesktopApi
  platforms: DesktopPlatformInfo[]
  quotas: DesktopPlatformQuota[]
  loading: boolean
  error: string | null
  onRefreshAll: () => Promise<void>
  onRefreshPlatform: (platformId: DesktopPlatformId) => Promise<void>
  onQuotasChanged: (quotas: DesktopPlatformQuota[]) => void
}

interface QuotaForm {
  mode: DesktopQuotaMode
  remaining: string
  total: string
  unit: string
  resetsAt: string
  note: string
}

const AUTO_SUPPORTED: DesktopPlatformId[] = ['dsh', 'workbuddy', 'codex', 'doubao']
const UNIT_OPTIONS = ['积分', '次', '%', '美元']

function formatTime(value: string | null | undefined): string {
  if (!value) return '未读取'
  try { return new Date(value).toLocaleString('zh-CN', { hour12: false }) } catch { return value }
}

function toLocalInput(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

function formFromQuota(quota: DesktopPlatformQuota | null, platformId: DesktopPlatformId): QuotaForm {
  const manual = quota && quota.source === 'manual'
  return {
    mode: quota?.mode || 'unknown',
    remaining: manual && quota.remaining !== null ? String(quota.remaining) : '',
    total: manual && quota.total !== null ? String(quota.total) : '',
    unit: manual && quota.unit ? quota.unit : '积分',
    resetsAt: manual ? toLocalInput(quota.resetsAt) : '',
    note: manual && quota.note ? quota.note : '',
  }
}

export function MvpQuotaPanel({ bridge, platforms, quotas, loading, error, onRefreshAll, onRefreshPlatform, onQuotasChanged }: MvpQuotaPanelProps) {
  const [editing, setEditing] = useState<DesktopPlatformId | null>(null)
  const [form, setForm] = useState<QuotaForm>({ mode: 'unknown', remaining: '', total: '', unit: '积分', resetsAt: '', note: '' })
  const [busy, setBusy] = useState(false)
  const [busyPlatform, setBusyPlatform] = useState<DesktopPlatformId | null>(null)
  const [notice, setNotice] = useState('')
  const [localError, setLocalError] = useState<string | null>(null)

  function openEditor(platformId: DesktopPlatformId) {
    const quota = quotas.find(item => item.platformId === platformId) || null
    setEditing(platformId)
    setForm(formFromQuota(quota, platformId))
    setNotice('')
    setLocalError(null)
  }

  async function refreshPlatform(platformId: DesktopPlatformId) {
    setBusyPlatform(platformId)
    setLocalError(null)
    try { await onRefreshPlatform(platformId) } finally { setBusyPlatform(null) }
  }

  async function save() {
    if (!editing) return
    setBusy(true)
    setLocalError(null)
    setNotice('')
    try {
      const manual = form.mode === 'manual'
        ? {
            remaining: form.remaining.trim() === '' ? null : Number(form.remaining),
            total: form.total.trim() === '' ? null : Number(form.total),
            unit: form.unit.trim() || '积分',
            resetsAt: form.resetsAt ? new Date(form.resetsAt).toISOString() : null,
            note: form.note.trim() || null,
          }
        : undefined
      const result = await bridge.setQuotaMode(editing, form.mode, manual)
      if (!result.ok || !result.platforms) throw new Error(result.error || '保存余额失败')
      onQuotasChanged(result.platforms)
      setEditing(null)
      setNotice('余额来源已保存。')
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="mvp-view" aria-label="平台余额">
      <header className="mvp-view-head">
        <div>
          <p>余额会在派发前核对。</p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void onRefreshAll() }} disabled={loading}>
          {loading ? <Loader2 size={14} className="mvp-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}刷新全部
        </button>
      </header>
      <div className="mvp-view-scroll">
        {error ? <div className="mvp-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{error}</span></div> : null}
        {localError ? <div className="mvp-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{localError}</span></div> : null}
        {notice ? <div className="mvp-notice">{notice}</div> : null}
        <div className="mvp-stat-row">
          <span><Wallet size={14} aria-hidden="true" />{quotas.filter(item => item.status === 'ok' && !item.stale).length} 个平台充足</span>
          <span>{quotas.filter(item => !item.stale && (item.status === 'low' || item.status === 'empty')).length} 个预警</span>
          <span>{quotas.filter(item => item.mode === 'unknown').length} 个未配置</span>
          <span>{quotas.filter(item => item.mode !== 'unknown' && (item.stale || item.status === 'unknown' || item.status === 'error')).length} 个余额待核实</span>
        </div>
        <div className="mvp-quota-grid">
          {platforms.map(platform => {
            const quota = quotas.find(item => item.platformId === platform.platformId) || null
            const status = quota?.status || 'unknown'
            const visualStatus = quota?.stale && status !== 'error' && quota?.mode !== 'unknown' ? 'stale' : status
            const stalePrefix = visualStatus === 'stale' ? '待核实：' : ''
            const autoSupported = AUTO_SUPPORTED.includes(platform.platformId)
            const isEditing = editing === platform.platformId
            return (
              <article key={platform.platformId} className={'mvp-card mvp-quota-card mvp-quota-card--' + visualStatus}>
                <div className="mvp-card-head">
                  <div>
                    <span className="mvp-kicker">{platform.platformName}</span>
                    <h3>{quota ? (quota.mode === 'unknown' ? '未配置余额来源' : quota.status === 'error' ? '读取失败' : (quota.mode === 'auto' && quota.status === 'unknown' && !quota.error) ? '尚未读取余额' : stalePrefix + (quota.summary || '上次余额')) : '未知'}</h3>
                  </div>
                  <span className={'mvp-badge mvp-quota-badge mvp-quota-badge--' + visualStatus}>{quotaStatusText(quota)}</span>
                </div>
                <div className="mvp-quota-meta">
                  {quota?.mode === 'unknown'
                    ? <span>余额来源：未配置或未启用</span>
                    : <><span>来源：{quota?.sourceLabel || (quota?.mode === 'manual' ? '手动录入' : '自动读取')}</span><span>更新：{formatTime(quota?.updatedAt)}</span></>}
                  {quota?.plan ? <span>套餐：{quota.plan}</span> : null}
                  {quota?.mode === 'auto' && !autoSupported ? <span>暂无自动适配器</span> : null}
                </div>
                {quota?.stale ? <div className="mvp-notice mvp-notice--warn mvp-quota-warn">余额可能已过期，派发前请刷新或核实。</div> : null}
                {quota?.error ? <div className="mvp-error mvp-quota-error"><CircleAlert size={14} aria-hidden="true" /><span>{quota.error}</span></div> : null}
                {quota?.note ? <p className="mvp-muted">{quota.note}</p> : null}
                <QuotaMeters quota={quota} />
                <div className="mvp-card-actions">
                  {autoSupported ? (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void refreshPlatform(platform.platformId) }} disabled={busyPlatform !== null || quota?.mode !== 'auto'}>
                      {busyPlatform === platform.platformId ? <Loader2 size={13} className="mvp-spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}读取当前余额
                    </button>
                  ) : null}
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => openEditor(platform.platformId)} disabled={busy}>{isEditing ? '正在编辑' : '设置余额来源'}</button>
                </div>
                {isEditing ? (
                  <div className="mvp-quota-editor">
                    <label className="mvp-field"><span>余额来源</span>
                      <select value={form.mode} onChange={event => setForm({ ...form, mode: event.target.value as DesktopQuotaMode })}>
                        <option value="manual">手动录入</option>
                        <option value="auto" disabled={!autoSupported}>自动读取{autoSupported ? '' : '（暂无适配器）'}</option>
                        <option value="unknown">未知 / 暂不启用</option>
                      </select>
                    </label>
                    {form.mode === 'manual' ? (
                      <>
                        <div className="mvp-quota-form-row">
                          <label className="mvp-field"><span>剩余额度</span><input value={form.remaining} onChange={event => setForm({ ...form, remaining: event.target.value })} inputMode="decimal" placeholder="例如 4777.09" /></label>
                          <label className="mvp-field"><span>总额度（可选）</span><input value={form.total} onChange={event => setForm({ ...form, total: event.target.value })} inputMode="decimal" placeholder="用于计算剩余比例" /></label>
                        </div>
                        <div className="mvp-quota-form-row">
                          <label className="mvp-field"><span>单位</span><input value={form.unit} onChange={event => setForm({ ...form, unit: event.target.value })} list="mvp-quota-units" /></label>
                          <label className="mvp-field"><span>重置时间（可选）</span><input type="datetime-local" value={form.resetsAt} onChange={event => setForm({ ...form, resetsAt: event.target.value })} /></label>
                        </div>
                        <datalist id="mvp-quota-units">{UNIT_OPTIONS.map(unit => <option key={unit} value={unit} />)}</datalist>
                        <label className="mvp-field"><span>备注（可选）</span><input value={form.note} onChange={event => setForm({ ...form, note: event.target.value })} placeholder="余额来源、核对时间等" /></label>
                      </>
                    ) : null}
                    {form.mode === 'auto' ? <p className="mvp-muted">{platform.platformId === 'dsh' ? '通过 DSH 自己的账户服务读取钱包余额。' : platform.platformId === 'doubao' ? '读取豆包设置中的可用额度（首次会短暂打开设置）。' : platform.platformId === 'workbuddy' ? '将读取 WorkBuddy 账号菜单中的积分余额（会短暂打开/关闭菜单）。' : '将调用 Codex app-server 的 account/rateLimits/read 读取 5 小时窗口与周额度；网络或登录不可用时显示读取失败。'}</p> : null}
                    <div className="mvp-card-actions">
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => { void save() }} disabled={busy}>{busy ? <Loader2 size={14} className="mvp-spin" aria-hidden="true" /> : null}保存</button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setEditing(null); setLocalError(null) }} disabled={busy}>取消</button>
                    </div>
                  </div>
                ) : null}
              </article>
            )
          })}
        </div>
      </div>
    </section>
  )
}
