import { useCallback, useEffect, useMemo, useState } from "react"
import { CircleAlert, Loader2, MessageSquarePlus, Pencil, Plus, RefreshCw, Save, UsersRound, Wallet } from "lucide-react"
import type { AgentHubDesktopApi, DesktopConversationModel, DesktopConversationModelOptionsResult, DesktopPlatformConnection, DesktopPlatformId, DesktopPlatformQuota, DesktopProjectConfig, DesktopProjectInfo } from "../../../shared/desktop"
import type { AgentHubPlatformsApi, DesktopPlatformInfo } from "../../../shared/platforms"
import { effectiveWorkers, matchesSavedRoles, rolesFromConfig, type RoleDraft } from "../mvp-helpers"
import { AgentRoles } from "./AgentRoles"
import { AgentModelFields } from "./AgentModelFields"
import { resolvePlatform } from "../platform"
import { MvpDialog } from "./MvpDialog"
import { MvpQuotaPanel } from "./MvpQuotaPanel"
import { MvpPlatformPathDialog } from "./MvpPlatformPathDialog"

const MODEL_PLATFORM_IDS: DesktopPlatformId[] = ["dsh", "codex", "workbuddy", "doubao"]

function cleanModelSelection(source: DesktopConversationModel | null | undefined): DesktopConversationModel {
  const result: DesktopConversationModel = {}
  if (!source || typeof source !== "object") return result
  for (const key of ["model", "modelLabel", "effort", "effortLabel"] as const) {
    const value = typeof source[key] === "string" ? source[key]!.trim() : ""
    if (value) result[key] = value
  }
  return result
}

function modelDefaultsKey(source: Partial<Record<DesktopPlatformId, DesktopConversationModel>> | null | undefined): string {
  const result: Partial<Record<DesktopPlatformId, DesktopConversationModel>> = {}
  if (!source || typeof source !== "object") return JSON.stringify(result)
  for (const id of MODEL_PLATFORM_IDS) {
    const selection = cleanModelSelection(source[id])
    if (Object.keys(selection).length) result[id] = selection
  }
  return JSON.stringify(result)
}

interface MvpProjectSettingsProps {
  bridge: AgentHubDesktopApi
  platformBridge: AgentHubPlatformsApi | null
  project: DesktopProjectInfo
  platforms: DesktopPlatformInfo[]
  onRefreshPlatforms: () => void | Promise<void>
  onNewConversation: () => void | Promise<void>
  onProjectRenamed?: () => void | Promise<void>
  draft: RoleDraft | null
  onDraftChange: (draft: RoleDraft | null) => void
  creating: boolean
}

function defaultSelection(platforms: DesktopPlatformInfo[]): RoleDraft {
  const installed = platforms.filter(platform => platform.installed)
  const main = installed.find(platform => platform.roleCapabilities?.main)?.platformId || null
  return {
    main,
    workers: installed.filter(platform => platform.roleCapabilities?.worker && platform.platformId !== main).map(platform => platform.platformId),
  }
}

export function MvpProjectSettings({ bridge, platformBridge, project, platforms, onRefreshPlatforms, onNewConversation, onProjectRenamed, draft, onDraftChange, creating }: MvpProjectSettingsProps) {
  const [config, setConfig] = useState<DesktopProjectConfig | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [suspended, setSuspended] = useState<DesktopPlatformId | null>(null)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [quotas, setQuotas] = useState<DesktopPlatformQuota[]>([])
  const [quotaLoading, setQuotaLoading] = useState(false)
  const [quotaError, setQuotaError] = useState<string | null>(null)
  const [showQuota, setShowQuota] = useState(false)
  const [modelDrafts, setModelDrafts] = useState<Partial<Record<DesktopPlatformId, DesktopConversationModel>>>({})
  const [modelCatalogs, setModelCatalogs] = useState<Partial<Record<DesktopPlatformId, DesktopConversationModelOptionsResult>>>({})
  const [modelErrors, setModelErrors] = useState<Partial<Record<DesktopPlatformId, string>>>({})
  const [modelLoading, setModelLoading] = useState<Partial<Record<DesktopPlatformId, boolean>>>({})
  const [modelRefreshToken, setModelRefreshToken] = useState(0)
  const [relaunchingModel, setRelaunchingModel] = useState<DesktopPlatformId | null>(null)
  const [showPlatformPath, setShowPlatformPath] = useState(false)
  const [showRename, setShowRename] = useState(false)
  const [renameValue, setRenameValue] = useState(project.title)
  const [renaming, setRenaming] = useState(false)
  const [renameError, setRenameError] = useState<string | null>(null)
  const installed = platforms.filter(platform => platform.installed)
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(""), 4500)
    return () => window.clearTimeout(timer)
  }, [notice])
  const roles = useMemo(() => rolesFromConfig(config), [config])
  const currentGroup = config?.platformGroups.find(item => item.id === config.currentGroupId) || null
  const savedModelDefaults = currentGroup?.modelDefaults || {}
  const savedSelection = suspended && suspended === roles.main
    ? { main: roles.main, workers: [...roles.workers, suspended] }
    : roles
  const selection = draft ?? (roles.hasGroup ? savedSelection : defaultSelection(platforms))
  const selectedMainInfo = platforms.find(item => item.platformId === selection.main)
  const mainSupportsDispatch = !selectedMainInfo || selectedMainInfo.roleCapabilities?.dispatch !== false
  const effectiveSelection = mainSupportsDispatch ? selection : { ...selection, workers: [] }
  const mainId = effectiveSelection.main
  const mainQuota = quotas.find(item => item.platformId === mainId) || null
  const workerIds = effectiveWorkers(effectiveSelection)
  const dirty = !matchesSavedRoles(effectiveSelection, roles)
  const modelDirty = modelDefaultsKey(modelDrafts) !== modelDefaultsKey(savedModelDefaults)
  const anyDirty = dirty || modelDirty
  const assignedPlatformIds = [effectiveSelection.main, ...effectiveWorkers(effectiveSelection)]
    .filter((id): id is DesktopPlatformId => Boolean(id))
    .filter(id => platforms.some(platform => platform.installed && platform.platformId === id))
  const assignedKey = assignedPlatformIds.join("|")
  const modelDraftKey = assignedPlatformIds.map(id => id + ":" + (modelDrafts[id]?.model || "")).join("|")
  const modelReadyKey = assignedPlatformIds.map(id => {
    const info = platforms.find(platform => platform.platformId === id)
    return id + ":" + (info?.installed ? "1" : "0") + ":" + (info?.automationReady ? "1" : "0")
  }).join("|")
  const mainReady = installed.some(item => item.platformId === mainId && item.roleCapabilities?.main)
  const workersReady = workerIds.every(id => installed.some(item => item.platformId === id && item.roleCapabilities?.worker))
  const locked = loading || saving || creating || Boolean(loadError)
  const canCreateConversation = roles.hasGroup && !anyDirty && mainReady && !locked
  const mainName = roles.main ? resolvePlatform(roles.main).label : "未配置"
  const workerNames = roles.workers.map(id => resolvePlatform(id).label).join("、") || "无"

  const loadConfig = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const result = await bridge.getProjectConfig(project.id)
      if (!result.ok || !result.config) throw new Error(result.error || "读取项目配置失败")
      const loadedConfig = result.config
      setConfig(loadedConfig)
      const group = loadedConfig.platformGroups.find(item => item.id === loadedConfig.currentGroupId)
      setModelDrafts({ ...(group?.modelDefaults || {}) })
      setModelCatalogs({})
      setModelErrors({})
      setModelLoading({})
      setModelRefreshToken(previous => previous + 1)
    } catch (caught) {
      setLoadError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }, [bridge, project.id])

  const loadQuotas = useCallback(async (options?: { refresh?: boolean; platformIds?: DesktopPlatformId[]; silent?: boolean }) => {
    if (!options?.silent) {
      setQuotaLoading(true)
      setQuotaError(null)
    }
    try {
      const result = await bridge.getQuotas(options || { refresh: false })
      if (result.ok && result.platforms) {
        if (options && Array.isArray(options.platformIds) && options.platformIds.length) {
          setQuotas(previous => {
            const next = [...previous]
            for (const item of result.platforms || []) {
              const index = next.findIndex(entry => entry.platformId === item.platformId)
              if (index >= 0) next[index] = item
              else next.push(item)
            }
            return next
          })
        } else setQuotas(result.platforms)
      } else if (result.error && !options?.silent) setQuotaError(result.error)
    } catch (caught) {
      if (!options?.silent) setQuotaError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      if (!options?.silent) setQuotaLoading(false)
    }
  }, [bridge])

  const loadProjectModelOptions = useCallback(async (platformId: DesktopPlatformId, requestedModel?: string) => {
    setModelLoading(previous => ({ ...previous, [platformId]: true }))
    setModelErrors(previous => ({ ...previous, [platformId]: "" }))
    try {
      const result = await bridge.getProjectModelOptions(project.id, platformId, requestedModel)
      if (!result.ok) throw new Error(result.error || "读取平台模型目录失败")
      setModelCatalogs(previous => ({ ...previous, [platformId]: result }))
    } catch (caught) {
      setModelErrors(previous => ({ ...previous, [platformId]: caught instanceof Error ? caught.message : String(caught) }))
    } finally {
      setModelLoading(previous => ({ ...previous, [platformId]: false }))
    }
  }, [bridge, project.id])

  async function relaunchForModel(platformId: DesktopPlatformId) {
    if (!platformBridge || relaunchingModel) return
    const label = resolvePlatform(platformId).label
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(
      '读取 ' + label + ' 的模型目录需要以自动化模式启动。这会关闭当前 ' + label + ' 窗口，再由 AgentHub 重新打开；' + label + ' 自己的聊天记录会保留。继续？'
    )) return
    setRelaunchingModel(platformId)
    setModelErrors(previous => ({ ...previous, [platformId]: '' }))
    try {
      const result = await platformBridge.relaunchPlatform(platformId)
      await onRefreshPlatforms()
      if (!result || !result.automationReady) {
        setModelErrors(previous => ({ ...previous, [platformId]: (result && result.message) || '平台自动化端口尚未就绪，请稍后刷新。' }))
      }
    } catch (caught) {
      setModelErrors(previous => ({ ...previous, [platformId]: caught instanceof Error ? caught.message : String(caught) }))
    } finally {
      setRelaunchingModel(null)
    }
  }

  useEffect(() => { void loadConfig() }, [loadConfig])
  useEffect(() => { void loadQuotas({ refresh: false }) }, [loadQuotas, project.id])

  // Load the real model catalog only for platforms that currently hold a role.
  // The token retriggers this after a config refresh cleared the cached catalogs.
  useEffect(() => {
    for (const platformId of assignedPlatformIds) {
      const info = platforms.find(platform => platform.platformId === platformId)
      if (!info?.installed) continue
      // Native apps need their automation bridge before a model catalog exists;
      // do not fire a 30 second timeout just to render the settings table.
      if ((platformId === "workbuddy" || platformId === "doubao") && !info.automationReady) continue
      if (!modelCatalogs[platformId] && !modelLoading[platformId]) {
        void loadProjectModelOptions(platformId, modelDrafts[platformId]?.model || undefined)
      }
    }
  }, [assignedKey, modelDraftKey, modelReadyKey, modelRefreshToken, loadProjectModelOptions])

  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') void loadQuotas({ refresh: false, silent: true }) }
    const timer = window.setInterval(tick, 60000)
    window.addEventListener('focus', tick)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', tick)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [loadQuotas])

  async function ensureConnection(platformId: DesktopPlatformId, working: DesktopProjectConfig): Promise<{ config: DesktopProjectConfig; connection: DesktopPlatformConnection }> {
    const group = working.platformGroups.find(item => item.id === working.currentGroupId)
    const assigned = new Set([group?.mainConnectionId, ...(group?.workerConnectionIds || [])])
    const matching = working.platformConnections.filter(item => item.platformId === platformId)
    const existing = matching.find(item => assigned.has(item.id)) ?? matching[0]
    if (existing) return { config: working, connection: existing }
    const platform = platforms.find(item => item.platformId === platformId)
    if (!platform) throw new Error("找不到平台：" + platformId)
    if (!platform.installed) throw new Error(platform.platformName + " 未安装，不能加入配置")
    const result = await bridge.savePlatformConnection(project.id, {
      platformId,
      platformName: platform.platformName,
      adapterId: platformId,
      displayName: platform.platformName,
      accountLabel: null,
      dataDir: null,
      executablePath: platform.executablePath,
      automationState: platformId === "dsh" || platformId === "codex"
        ? (platform.installed ? "available" : "disabled")
        : (platform.automationReady ? "available" : (platform.installed ? "missing" : "disabled")),
      capabilities: { read: true, send: Boolean(platform.roleCapabilities?.worker), readonly: !platform.roleCapabilities?.worker },
      balanceSource: { kind: "unknown", label: null },
      enabled: true,
    })
    if (!result.ok || !result.config || !result.connection) throw new Error(result.error || "保存平台连接失败")
    return { config: result.config, connection: result.connection }
  }

  async function saveAgents() {
    if (!config || locked || (!dirty && !modelDirty)) return
    setError(null)
    setNotice("")
    if (!mainId || !mainReady || !workersReady) { setError("请选择可用的主 Agent 并移除不可用的子 Agent。"); return }
    const invalidModels = assignedPlatformIds.filter(id => {
      const draft = modelDrafts[id]
      const catalog = modelCatalogs[id]
      return Boolean(draft?.model && catalog && !(catalog.models || []).some(option => option.value === draft.model))
    })
    if (invalidModels.length) {
      setError("请先修正已失效的模型设置：" + invalidModels.map(id => resolvePlatform(id).label).join("、") + "。选择“沿用平台”可清除失效的模型保存。")
      return
    }
    setSaving(true)
    onDraftChange(effectiveSelection)
    try {
      let working = config
      const main = await ensureConnection(mainId, working)
      working = main.config
      setConfig(working)
      const workers: DesktopPlatformConnection[] = []
      for (const platformId of workerIds) {
        const ensured = await ensureConnection(platformId, working)
        working = ensured.config
        setConfig(working)
        workers.push(ensured.connection)
      }
      const existingGroupId = roles.groupId
      // Role edits leave naming to the main process, which has the latest group.
      const saved = await bridge.savePlatformGroup(project.id, {
        ...(existingGroupId ? { id: existingGroupId } : {}),
        mainConnectionId: main.connection.id,
        workerConnectionIds: workers.map(connection => connection.id),
        modelDefaults: modelDrafts,
      })
      if (!saved.ok || !saved.config || !saved.group) throw new Error(saved.error || "保存项目配置失败")
      const current = saved.config.currentGroupId === saved.group.id ? saved : await bridge.setCurrentPlatformGroup(project.id, saved.group.id)
      if (!current.ok || !current.config) throw new Error(current.error || "设为当前配置失败")
      const savedConfig = current.config
      setConfig(savedConfig)
      const savedGroup = savedConfig.platformGroups.find(item => item.id === savedConfig.currentGroupId) || saved.group
      setModelDrafts({ ...(savedGroup.modelDefaults || {}) })
      setModelErrors({})
      setSuspended(null)
      onDraftChange(null)
      setNotice("已保存，仅影响之后的新对话。")
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setSaving(false)
    }
  }

  async function saveProjectName() {
    if (renaming) return
    const title = renameValue.replace(/\s+/g, " ").trim()
    if (!title) { setRenameError("请填写项目名称"); return }
    setRenaming(true)
    setRenameError(null)
    try {
      const result = await bridge.renameProject(project.id, title)
      if (!result.ok || !result.project) throw new Error(result.error || "重命名项目失败")
      setShowRename(false)
      if (typeof onProjectRenamed === "function") await onProjectRenamed()
    } catch (caught) {
      setRenameError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setRenaming(false)
    }
  }

  function updateDraft(next: RoleDraft, message: string) {
    setError(null)
    setNotice(message)
    // Switching back to the saved group can still suspend a checked worker.
    // Remember that preference without marking the unchanged group dirty.
    const unchanged = matchesSavedRoles(next, roles)
    setSuspended(unchanged && next.main && next.workers.includes(next.main) ? next.main : null)
    onDraftChange(unchanged ? null : next)
  }

  if (loading && !config) {
    return <section className="mvp-view"><div className="mvp-list-empty"><Loader2 size={18} className="mvp-spin" aria-hidden="true" />正在读取项目配置…</div></section>
  }

  return (
    <section className="mvp-view mvp-project-settings" aria-label="项目配置">
      <header className="mvp-view-head">
        <div>
          <div className="mvp-title-line">
            <h2>{project.title}</h2>
            <button type="button" className="mvp-title-edit" aria-label="重命名项目" title="重命名项目" onClick={() => { setRenameValue(project.title); setRenameError(null); setShowRename(true) }}><Pencil size={12} aria-hidden="true" /></button>
          </div>
        </div>
        <div className="mvp-head-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setNotice(""); void loadConfig(); void loadQuotas({ refresh: false }); void onRefreshPlatforms() }} disabled={loading || saving}><RefreshCw size={15} className={loading ? "mvp-spin" : undefined} aria-hidden="true" />刷新</button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => { void onNewConversation() }} disabled={!canCreateConversation} title={dirty ? "请先保存或撤销角色调整" : "使用已保存的配置新建对话"}><MessageSquarePlus size={16} aria-hidden="true" />新建对话</button>
        </div>
      </header>
      {loadError ? <div className="mvp-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{loadError}</span></div> : null}
      <div className="mvp-view-scroll">
        <div className="mvp-project-config-grid mvp-project-config-single">
          <section className="mvp-card mvp-agent-config-card" aria-label="角色分配与平台余额">
            <div className="mvp-card-head">
              <h3><UsersRound size={18} aria-hidden="true" />角色分配与余额</h3>
              <div className="mvp-card-head-actions">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setShowQuota(true); void loadQuotas({ refresh: false }) }} disabled={quotaLoading}><Wallet size={12} aria-hidden="true" />余额设置</button>
                <button type="button" className="btn btn-ghost btn-sm mvp-add-platform" onClick={() => setShowPlatformPath(true)} disabled={!platformBridge || locked}><Plus size={12} aria-hidden="true" />添加平台</button>
                <span className={"mvp-badge " + (anyDirty ? "mvp-badge--warn" : "mvp-badge--ok")} role="status">
                  {saving ? "保存中…" : anyDirty ? (roles.hasGroup ? "有未保存的更改" : "尚未保存") : "已保存"}
                </span>
              </div>
            </div>
            <p className="mvp-agent-role-hint mvp-muted">模型参数是之后新建对话的默认值；已有对话可在“团队与模型”里单独修改。余额就在每个平台名称右侧，点开可设置来源。</p>
            <AgentRoles
              platforms={platforms}
              draft={effectiveSelection}
              disabled={locked}
              onChange={updateDraft}
              quotas={quotas}
              quotaLoading={quotaLoading}
              showBalance
              onOpenQuota={() => { setShowQuota(true); void loadQuotas({ refresh: false }) }}
              modelColumn
              renderModel={(platform, role) => {
                if (role === "none") return <span className="mvp-muted">未分配</span>
                const platformId = platform.platformId
                const roleLabel = role === "main" ? "主 Agent" : "子 Agent"
                const draft = modelDrafts[platformId] || {}
                const catalog = modelCatalogs[platformId]
                const info = platforms.find(item => item.platformId === platformId)
                if (!info?.installed) return <span className="mvp-muted">平台未安装</span>
                if ((platformId === "workbuddy" || platformId === "doubao") && !info.automationReady && !catalog) {
                  return <div className="agent-model-unavailable">
                    <span className="mvp-muted">平台未就绪，启动后可读取模型</span>
                    {platformBridge ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void relaunchForModel(platformId) }} disabled={relaunchingModel === platformId || locked}>
                      {relaunchingModel === platformId ? '正在重启…' : (info.windowOpen ? '重启 ' : '启动 ') + resolvePlatform(platformId).label + ' 以读取模型'}
                    </button> : null}
                    {modelErrors[platformId] ? <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>{modelErrors[platformId]}</span></div> : null}
                  </div>
                }
                return (
                  <AgentModelFields
                    ariaPrefix={(platform.platformName || platformId) + " " + roleLabel}
                    catalog={catalog}
                    draft={draft}
                    loading={modelLoading[platformId]}
                    error={modelErrors[platformId] || null}
                    disabled={locked}
                    onChangeModel={value => {
                      const option = (catalog?.models || []).find(item => item.value === value)
                      setModelDrafts(previous => ({ ...previous, [platformId]: value ? { model: value, modelLabel: option?.label || value } : {} }))
                      setModelErrors(previous => ({ ...previous, [platformId]: "" }))
                      void loadProjectModelOptions(platformId, value || undefined)
                    }}
                    onChangeEffort={value => {
                      const option = (catalog?.efforts || []).find(item => item.value === value)
                      setModelDrafts(previous => {
                        const currentDraft = { ...(previous[platformId] || {}) }
                        if (value) { currentDraft.effort = value; currentDraft.effortLabel = option?.label || value }
                        else { delete currentDraft.effort; delete currentDraft.effortLabel }
                        return { ...previous, [platformId]: currentDraft }
                      })
                    }}
                    onRetry={() => { void loadProjectModelOptions(platformId, draft.model || undefined) }}
                  />
                )
              }}
            />
            {quotaError ? <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>{quotaError}</span></div> : null}
            {!mainReady && !loading && <p className="mvp-notice mvp-notice--warn">请选择可用的主 Agent。</p>}
            {!workersReady && <p className="mvp-notice mvp-notice--warn">请移除当前不可用的子 Agent。</p>}
            {mainId && mainQuota && (mainQuota.mode === 'unknown' || mainQuota.status === 'low' || mainQuota.status === 'empty' || mainQuota.stale) ? (
              <div className="mvp-notice mvp-notice--warn">
                <strong>{resolvePlatform(mainId).label}</strong> 是当前主 Agent：{mainQuota.mode === 'unknown' ? '未配置余额来源，AgentHub 无法自动核对主对话余额；可在「余额设置」手动录入。' : mainQuota.status === 'empty' ? '余额已耗尽，主对话可能随时中断。' : mainQuota.stale ? '余额可能已过期，请先核实。' : '余额' + (mainQuota.statusLabel || '偏低') + '，主对话可能很快中断。'}
              </div>
            ) : null}
            {error && <div className="mvp-error" role="alert"><CircleAlert size={15} aria-hidden="true" />{error}</div>}
            {anyDirty ? <div className="role-summary">
              <span>当前保存</span>
              <strong>{roles.hasGroup ? mainName + " 主 · " + workerNames + " 子" : "暂无配置"}</strong>
              {modelDirty ? <span>模型默认值有未保存更改</span> : null}
            </div> : null}
            <div className="role-feedback" role="status" aria-live="polite">
              {notice ? <p>{notice}</p> : anyDirty ? <p>{roles.hasGroup ? "保存或撤销后可新建对话。" : "先保存角色分配，再新建对话。"}</p> : null}
            </div>
            <div className="mvp-card-actions">
              {(draft || modelDirty) && <button type="button" className="btn btn-ghost btn-sm" disabled={locked} onClick={() => { onDraftChange(null); setSuspended(null); setNotice(""); setError(null); setModelDrafts({ ...savedModelDefaults }); setModelErrors({}) }}>撤销更改</button>}
              <button type="button" className="btn btn-primary btn-sm" onClick={() => { void saveAgents() }} disabled={locked || !anyDirty || !mainReady || !workersReady}>
                {saving ? <Loader2 className="mvp-spin" size={15} aria-hidden="true" /> : <Save size={15} aria-hidden="true" />}保存项目配置
              </button>
            </div>
          </section>
        </div>
      </div>

      {showQuota ? (
        <MvpDialog title="平台余额与设置" workspace onClose={() => setShowQuota(false)}>
          <MvpQuotaPanel bridge={bridge} platforms={platforms} quotas={quotas} loading={quotaLoading} error={quotaError} onRefreshAll={async () => { await loadQuotas({ refresh: true }) }} onRefreshPlatform={async platformId => { await loadQuotas({ refresh: true, platformIds: [platformId] }) }} onQuotasChanged={setQuotas} />
        </MvpDialog>
      ) : null}
      {showPlatformPath && platformBridge ? (
        <MvpPlatformPathDialog platformBridge={platformBridge} onClose={() => setShowPlatformPath(false)} onRegistered={onRefreshPlatforms} />
      ) : null}
      {showRename ? (
        <MvpDialog title="重命名项目" busy={renaming} onClose={() => { if (!renaming) setShowRename(false) }}>
          <form onSubmit={event => { event.preventDefault(); void saveProjectName() }}>
            <input className="mvp-dialog-input" value={renameValue} onChange={event => setRenameValue(event.target.value)} aria-label="项目名称" placeholder="项目名称" autoFocus maxLength={80} disabled={renaming} />
            {renameError ? <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>{renameError}</span></div> : null}
            <div className="mvp-card-actions mvp-dialog-actions">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setShowRename(false); setRenameError(null) }} disabled={renaming}>取消</button>
              <button type="submit" className="btn btn-primary btn-sm" disabled={renaming || !renameValue.trim()}>{renaming ? <Loader2 size={13} className="mvp-spin" aria-hidden="true" /> : null}保存名称</button>
            </div>
          </form>
        </MvpDialog>
      ) : null}
    </section>
  )
}
