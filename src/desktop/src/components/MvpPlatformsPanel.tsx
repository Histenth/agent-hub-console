import { useMemo, useState } from 'react'
import { Check, CircleAlert, Loader2, Pencil, Plus, RefreshCw, Star, Trash2 } from 'lucide-react'
import type {
  AgentHubDesktopApi,
  DesktopPlatformConnection,
  DesktopPlatformGroup,
  DesktopPlatformId,
  DesktopProjectConfig,
} from '../../../shared/desktop'
import type { DesktopPlatformInfo } from '../../../shared/platforms'
import { PlatformBadge } from './PlatformBadge'

interface MvpPlatformsPanelProps {
  bridge: AgentHubDesktopApi
  platforms: DesktopPlatformInfo[]
  projectId: string
  config: DesktopProjectConfig
  onRefresh: () => Promise<void>
  onConfigChanged: (config: DesktopProjectConfig) => void
}

interface PlatformDraft {
  id: string | null
  name: string
  mainPlatformId: DesktopPlatformId | ''
  workerPlatformIds: DesktopPlatformId[]
}

function findConnection(config: DesktopProjectConfig, id: string | null): DesktopPlatformConnection | null {
  if (!id) return null
  return config.platformConnections.find(connection => connection.id === id) || null
}

function platformOfConnection(config: DesktopProjectConfig, id: string | null): DesktopPlatformId | '' {
  return findConnection(config, id)?.platformId || ''
}

function groupRoles(group: DesktopPlatformGroup, config: DesktopProjectConfig): { main: DesktopPlatformId | ''; workers: DesktopPlatformId[] } {
  return {
    main: platformOfConnection(config, group.mainConnectionId),
    workers: group.workerConnectionIds.map(id => platformOfConnection(config, id)).filter((id): id is DesktopPlatformId => Boolean(id)),
  }
}

function freshDraft(platforms: DesktopPlatformInfo[], config: DesktopProjectConfig): PlatformDraft {
  const installed = platforms.filter(platform => platform.installed)
  const main = installed.find(platform => platform.roleCapabilities?.main)?.platformId || installed[0]?.platformId || ''
  const workers = installed
    .filter(platform => platform.roleCapabilities?.worker && platform.platformId !== main)
    .map(platform => platform.platformId)
  return { id: null, name: '编组 ' + (config.platformGroups.length + 1), mainPlatformId: main, workerPlatformIds: workers }
}

function defaultDraft(platforms: DesktopPlatformInfo[], config: DesktopProjectConfig): PlatformDraft {
  const current = config.platformGroups.find(group => group.id === config.currentGroupId)
  if (current) {
    const roles = groupRoles(current, config)
    return { id: current.id, name: current.name, mainPlatformId: roles.main, workerPlatformIds: roles.workers }
  }
  return freshDraft(platforms, config)
}

function roleHint(platform: DesktopPlatformInfo): string {
  const roles: string[] = []
  if (platform.roleCapabilities?.main) roles.push('主 Agent')
  if (platform.roleCapabilities?.worker) roles.push('子 Agent')
  if (!roles.length) return '已检测 · 暂不支持自动控制'
  return roles.join(' / ') + ' · 可用'
}

function comboRunnable(draft: PlatformDraft, platforms: DesktopPlatformInfo[]): boolean {
  const main = platforms.find(platform => platform.platformId === draft.mainPlatformId)
  if (!main?.roleCapabilities?.main) return false
  if (!draft.workerPlatformIds.length) return false
  return draft.workerPlatformIds.every(platformId => {
    const worker = platforms.find(platform => platform.platformId === platformId)
    return Boolean(worker?.roleCapabilities?.worker) && platformId !== draft.mainPlatformId
  })
}

function displayName(platformId: DesktopPlatformId | '', platforms: DesktopPlatformInfo[]): string {
  if (!platformId) return '未选择'
  return platforms.find(platform => platform.platformId === platformId)?.platformName || platformId
}

export function MvpPlatformsPanel({ bridge, platforms, projectId, config, onRefresh, onConfigChanged }: MvpPlatformsPanelProps) {
  const [localConfig, setLocalConfig] = useState(config)
  const [draft, setDraft] = useState<PlatformDraft>(() => defaultDraft(platforms, config))
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const installed = useMemo(() => platforms.filter(platform => platform.installed), [platforms])
  const mainChoices = installed.filter(platform => platform.roleCapabilities?.main)
  const workerChoices = installed.filter(platform => platform.roleCapabilities?.worker && platform.platformId !== draft.mainPlatformId)
  const unsupported = installed.filter(platform => !platform.roleCapabilities?.main && !platform.roleCapabilities?.worker)
  const mainPlatform = platforms.find(platform => platform.platformId === draft.mainPlatformId) || null
  const runnable = comboRunnable(draft, platforms)

  function updateConfig(next: DesktopProjectConfig) {
    setLocalConfig(next)
    onConfigChanged(next)
  }

  async function reload() {
    setRefreshing(true)
    setError(null)
    try {
      await onRefresh()
      const result = await bridge.getProjectConfig(projectId)
      if (result.ok && result.config) {
        setLocalConfig(result.config)
        onConfigChanged(result.config)
      } else if (result.error) setError(result.error)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setRefreshing(false)
    }
  }

  function editGroup(group: DesktopPlatformGroup) {
    const roles = groupRoles(group, localConfig)
    setDraft({ id: group.id, name: group.name, mainPlatformId: roles.main, workerPlatformIds: roles.workers })
    setError(null)
    setNotice('')
  }

  function newGroup() {
    setDraft(freshDraft(platforms, localConfig))
    setError(null)
    setNotice('')
  }

  async function ensureConnection(platformId: DesktopPlatformId, current: DesktopProjectConfig): Promise<{ config: DesktopProjectConfig; connection: DesktopPlatformConnection }> {
    const existing = current.platformConnections.find(connection => connection.platformId === platformId)
    if (existing) return { config: current, connection: existing }
    const platform = platforms.find(item => item.platformId === platformId)
    if (!platform) throw new Error('找不到平台：' + platformId)
    if (!platform.installed) throw new Error(platform.platformName + ' 未安装，不能加入编组')
    const result = await bridge.savePlatformConnection(projectId, {
      platformId,
      platformName: platform.platformName,
      adapterId: platformId,
      displayName: platform.platformName,
      accountLabel: null,
      dataDir: null,
      executablePath: platform.executablePath,
      automationState: platformId === 'dsh'
        ? (platform.installed ? 'available' : 'disabled')
        : (platform.automationReady ? 'available' : (platform.installed ? 'missing' : 'disabled')),
      capabilities: {
        read: true,
        send: platformId === 'dsh' || Boolean(platform.roleCapabilities?.worker),
        readonly: platformId !== 'dsh' && !platform.roleCapabilities?.worker,
      },
      balanceSource: { kind: 'unknown', label: null },
      enabled: true,
    })
    if (!result.ok || !result.config || !result.connection) throw new Error(result.error || '保存平台连接失败')
    return { config: result.config, connection: result.connection }
  }

  async function saveGroup() {
    setError(null)
    setNotice('')
    const name = draft.name.trim()
    if (!name) { setError('请填写编组名称'); return }
    if (!draft.mainPlatformId) { setError('请选择一个主 Agent'); return }
    if (!platforms.find(platform => platform.platformId === draft.mainPlatformId)?.roleCapabilities?.main) { setError('所选平台目前不能作为主 Agent'); return }
    if (draft.workerPlatformIds.some(platformId => !platforms.find(platform => platform.platformId === platformId)?.roleCapabilities?.worker)) { setError('所选平台目前不能作为子 Agent'); return }
    if (draft.workerPlatformIds.includes(draft.mainPlatformId)) { setError('主 Agent 不能同时作为子 Agent'); return }
    setBusy(true)
    try {
      let working = localConfig
      const main = await ensureConnection(draft.mainPlatformId, working)
      working = main.config
      const workers: DesktopPlatformConnection[] = []
      for (const platformId of draft.workerPlatformIds) {
        const ensured = await ensureConnection(platformId, working)
        working = ensured.config
        workers.push(ensured.connection)
      }
      const saved = await bridge.savePlatformGroup(projectId, {
        ...(draft.id ? { id: draft.id } : {}),
        name,
        mainConnectionId: main.connection.id,
        workerConnectionIds: workers.map(connection => connection.id),
      })
      if (!saved.ok || !saved.config || !saved.group) throw new Error(saved.error || '保存平台编组失败')
      const current = await bridge.setCurrentPlatformGroup(projectId, saved.group.id)
      if (!current.ok || !current.config) throw new Error(current.error || '设为当前编组失败')
      updateConfig(current.config)
      setDraft({ id: saved.group.id, name: saved.group.name, mainPlatformId: draft.mainPlatformId, workerPlatformIds: workers.map(connection => connection.platformId) })
      setNotice('已保存并设为当前编组。主 Agent 会通过 AgentHub MCP 调用编组中选中的子 Agent。')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  async function makeCurrent(group: DesktopPlatformGroup) {
    setError(null)
    setNotice('')
    setBusy(true)
    try {
      const result = await bridge.setCurrentPlatformGroup(projectId, group.id)
      if (!result.ok || !result.config) throw new Error(result.error || '设为当前编组失败')
      updateConfig(result.config)
      setNotice('当前编组已切换为「' + group.name + '」。')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  async function removeGroup(group: DesktopPlatformGroup) {
    setError(null)
    setNotice('')
    setBusy(true)
    try {
      const result = await bridge.removePlatformGroup(projectId, group.id)
      if (!result.ok || !result.config) throw new Error(result.error || '删除编组失败')
      updateConfig(result.config)
      if (draft.id === group.id) setDraft(defaultDraft(platforms, result.config))
      setNotice('已删除编组「' + group.name + '」。')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="mvp-view" aria-label="平台与编组">
      <header className="mvp-view-head">
        <div>
          <span className="mvp-kicker">本机检测 · 项目编组</span>
          <h2>平台与编组</h2>
          <p>自动检测本机安装的 AI 平台，选择每一套编组的主 Agent 与子 Agent。编组保存在当前项目的 <code>desktop.json</code>，切换项目时相互隔离。</p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void reload() }} disabled={refreshing || busy}>
          {refreshing ? <Loader2 size={14} className="mvp-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
          重新检测
        </button>
      </header>
      <div className="mvp-view-scroll">
        {error ? <div className="mvp-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{error}</span></div> : null}
        {notice ? <div className="mvp-notice">{notice}</div> : null}

        <section className="mvp-card">
          <div className="mvp-card-head">
            <div>
              <span className="mvp-kicker">已检测 · {installed.length} 个已安装</span>
              <h3>本机 AI 平台</h3>
            </div>
          </div>
          <div className="mvp-platform-grid">
            {platforms.map(platform => (
              <div key={platform.platformId} className={'mvp-platform-card' + (platform.installed ? '' : ' is-missing')}>
                <div className="mvp-platform-head">
                  <PlatformBadge platformId={platform.platformId} platformName={platform.platformName} />
                  <span className={'mvp-dot ' + (platform.installed ? 'is-on' : 'is-off')} />
                </div>
                <strong>{platform.platformName}</strong>
                <span className="mvp-platform-state">
                  {platform.installed ? (platform.windowOpen ? '运行中' : '已安装') : '未安装'}
                  {platform.automationReady ? ' · 自动化就绪' : ''}
                </span>
                <span className="mvp-role-hint">{roleHint(platform)}</span>
                {platform.executablePath ? <code title={platform.executablePath}>{platform.executablePath}</code> : null}
              </div>
            ))}
          </div>
        </section>

        <div className="mvp-two-col">
          <section className="mvp-card">
            <div className="mvp-card-head">
              <div>
                <span className="mvp-kicker">已保存 · {localConfig.platformGroups.length} 套</span>
                <h3>项目编组</h3>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={newGroup} disabled={busy}><Plus size={14} aria-hidden="true" />新建编组</button>
            </div>
            {localConfig.platformGroups.length === 0 ? (
              <p className="mvp-muted">还没有保存的编组。右侧先选一名主 Agent 和需要的子 Agent，保存后即可在工作台按这套搭配显示。</p>
            ) : (
              <div className="mvp-group-list">
                {localConfig.platformGroups.map(group => {
                  const roles = groupRoles(group, localConfig)
                  const isCurrent = group.id === localConfig.currentGroupId
                  return (
                    <div key={group.id} className={'mvp-group' + (isCurrent ? ' is-current' : '')}>
                      <div className="mvp-group-main">
                        <strong>{group.name}</strong>
                        <span>主：{displayName(roles.main, platforms)}</span>
                        <span>子：{roles.workers.length ? roles.workers.map(id => displayName(id, platforms)).join('、') : '未配置'}</span>
                      </div>
                      <div className="mvp-group-actions">
                        {isCurrent ? <span className="mvp-badge mvp-badge--ok">当前</span> : <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void makeCurrent(group) }} disabled={busy}><Star size={13} aria-hidden="true" />设为当前</button>}
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => editGroup(group)} disabled={busy}><Pencil size={13} aria-hidden="true" />编辑</button>
                        <button type="button" className="btn btn-ghost btn-sm mvp-danger" onClick={() => { void removeGroup(group) }} disabled={busy}><Trash2 size={13} aria-hidden="true" />删除</button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>

          <section className="mvp-card">
            <div className="mvp-card-head">
              <div>
                <span className="mvp-kicker">{draft.id ? '编辑编组' : '新建编组'}</span>
                <h3>{draft.name || '未命名编组'}</h3>
              </div>
            </div>
            <label className="mvp-field">
              <span>编组名称</span>
              <input value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} maxLength={80} placeholder="例如：日常编码 / 文档分析" />
            </label>
            <div className="mvp-role-select">
              <div className="mvp-role-title"><strong>主 Agent</strong><span>选 1 个</span></div>
              <div className="mvp-role-options">
                {mainChoices.map(platform => {
                  const selected = draft.mainPlatformId === platform.platformId
                  return (
                    <button key={platform.platformId} type="button" className={'mvp-role-option' + (selected ? ' is-selected' : '')} onClick={() => setDraft({ ...draft, mainPlatformId: platform.platformId, workerPlatformIds: draft.workerPlatformIds.filter(id => id !== platform.platformId) })} disabled={busy}>
                      <span className="mvp-role-check">{selected ? <Check size={13} aria-hidden="true" /> : null}</span>
                      <span title={roleHint(platform)}><strong>{platform.platformName}</strong><small>{roleHint(platform)}</small></span>
                    </button>
                  )
                })}
                {!mainChoices.length ? <p className="mvp-muted">当前没有已接入的主 Agent 平台。</p> : null}
              </div>
            </div>
            <div className="mvp-role-select">
              <div className="mvp-role-title"><strong>子 Agent</strong><span>可多选</span></div>
              <div className="mvp-role-options">
                {workerChoices.map(platform => {
                  const selected = draft.workerPlatformIds.includes(platform.platformId)
                  return (
                    <button key={platform.platformId} type="button" className={'mvp-role-option' + (selected ? ' is-selected' : '')} onClick={() => setDraft({ ...draft, workerPlatformIds: selected ? draft.workerPlatformIds.filter(id => id !== platform.platformId) : [...draft.workerPlatformIds, platform.platformId] })} disabled={busy}>
                      <span className="mvp-role-check">{selected ? <Check size={13} aria-hidden="true" /> : null}</span>
                      <span title={roleHint(platform)}><strong>{platform.platformName}</strong><small>{roleHint(platform)}</small></span>
                    </button>
                  )
                })}
                {!workerChoices.length ? <p className="mvp-muted">当前没有已接入的子 Agent 平台。</p> : null}
              </div>
            </div>
            {unsupported.length ? <p className="mvp-muted">已检测但暂不能加入编组：{unsupported.map(platform => platform.platformName).join('、')}（控制适配器未接入）。</p> : null}
            {!runnable ? (
              <div className="mvp-notice mvp-notice--warn">
                四个平台都可担任主 Agent 或子 Agent：DSH / Codex 使用各自的程序化会话，WorkBuddy 通过 AgentHub MCP Hub 接入，豆包通过本地电脑终端接入；同一平台不能同时担任主 Agent 和子 Agent。
              </div>
            ) : null}
            <div className="mvp-card-actions">
              <button type="button" className="btn btn-primary btn-sm" onClick={() => { void saveGroup() }} disabled={busy || !draft.name.trim() || !mainPlatform}>
                {busy ? <Loader2 size={14} className="mvp-spin" aria-hidden="true" /> : <Check size={14} aria-hidden="true" />}保存并设为当前
              </button>
              <span className="mvp-muted">主 Agent：{displayName(draft.mainPlatformId, platforms)}；子 Agent：{draft.workerPlatformIds.length ? draft.workerPlatformIds.map(id => displayName(id, platforms)).join('、') : '未配置'}</span>
            </div>
          </section>
        </div>
      </div>
    </section>
  )
}
