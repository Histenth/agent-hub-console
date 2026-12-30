import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Loader2, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import type {
  AgentHubDesktopApi,
  DesktopAutomationState,
  DesktopBalanceKind,
  DesktopPlatformConnection,
  DesktopPlatformGroup,
  DesktopPlatformId,
  DesktopProjectConfig,
  DesktopProjectConfigResult,
  OpenWindowInfo,
} from '../../../shared/desktop'
import type { DesktopPlatformInfo } from '../../../shared/platforms'
import { describeError } from '../utils'
import { PlatformBadge } from './PlatformBadge'
import './project-settings.css'

export type ProjectSettingsTab = 'connections' | 'groups'

export interface ProjectSettingsDialogProps {
  open: boolean
  projectId: string
  projectTitle: string
  platforms: DesktopPlatformInfo[]
  windows: OpenWindowInfo[]
  bridge: AgentHubDesktopApi
  onClose: () => void
  onSaved: (config: DesktopProjectConfig) => void
  /** Optional tab to show when the dialog opens. Defaults to the connections tab. */
  initialTab?: ProjectSettingsTab
}

const AUTOMATION_OPTIONS: ReadonlyArray<{ value: DesktopAutomationState; label: string }> = [
  { value: 'unknown', label: '未检测' },
  { value: 'available', label: '可用' },
  { value: 'missing', label: '缺失' },
  { value: 'error', label: '异常' },
  { value: 'disabled', label: '已停用' },
]

const BALANCE_OPTIONS: ReadonlyArray<{ value: DesktopBalanceKind; label: string }> = [
  { value: 'unknown', label: '未知' },
  { value: 'manual', label: '手动' },
  { value: 'adapter', label: '适配器' },
  { value: 'none', label: '无' },
]

function automationLabel(value: DesktopAutomationState): string {
  switch (value) {
    case 'available': return '可用'
    case 'missing': return '缺失'
    case 'error': return '异常'
    case 'disabled': return '已停用'
    default: return '未检测'
  }
}

function automationPillClass(value: DesktopAutomationState): string {
  switch (value) {
    case 'available': return 'ps-pill--ok'
    case 'missing': return 'ps-pill--warn'
    case 'error': return 'ps-pill--error'
    default: return 'ps-pill--off'
  }
}

function balanceKindLabel(value: DesktopBalanceKind): string {
  switch (value) {
    case 'manual': return '手动'
    case 'adapter': return '适配器'
    case 'none': return '无'
    default: return '未知'
  }
}

function balanceSourceLabel(source: DesktopPlatformConnection['balanceSource']): string {
  const label = source.label?.trim()
  const kind = balanceKindLabel(source.kind)
  return label ? kind + ' · ' + label : kind
}

function connectionLabel(connection: DesktopPlatformConnection): string {
  return connection.displayName || connection.platformName || connection.platformId
}

/** Whitelisted update payload: credentials never leave or enter this payload. */
function existingConnectionPatch(
  connection: DesktopPlatformConnection,
  patch: Partial<Pick<DesktopPlatformConnection, 'enabled'>> = {},
): Partial<DesktopPlatformConnection> {
  return {
    id: connection.id,
    platformId: connection.platformId,
    platformName: connection.platformName,
    adapterId: connection.adapterId,
    displayName: connection.displayName,
    accountLabel: connection.accountLabel,
    dataDir: connection.dataDir,
    executablePath: connection.executablePath,
    automationState: connection.automationState,
    capabilities: { ...connection.capabilities },
    balanceSource: { ...connection.balanceSource },
    enabled: patch.enabled ?? connection.enabled,
  }
}

interface PlatformChoice {
  platformId: DesktopPlatformId
  platformName: string
  installed: boolean
  windowOpen: boolean
  automationReady: boolean
  executablePath: string | null
}

/**
 * The adapter list only contains platforms that are installed, have an open
 * window, or back an existing connection being edited. The full platform
 * definition list returned by the main process is never shown.
 */
function buildPlatformChoices(
  platforms: DesktopPlatformInfo[],
  windows: OpenWindowInfo[],
  keepConnection: DesktopPlatformConnection | null,
): PlatformChoice[] {
  const choices = new Map<DesktopPlatformId, PlatformChoice>()
  const windowPlatformIds = new Set(windows.map(window => window.platformId))

  for (const platform of platforms) {
    const windowOpen = platform.windowOpen || windowPlatformIds.has(platform.platformId)
    if (!platform.installed && !windowOpen) continue
    choices.set(platform.platformId, {
      platformId: platform.platformId,
      platformName: platform.platformName,
      installed: platform.installed,
      windowOpen,
      automationReady: platform.automationReady,
      executablePath: platform.executablePath,
    })
  }

  for (const window of windows) {
    if (window.platformId === 'unknown' || choices.has(window.platformId)) continue
    const info = platforms.find(platform => platform.platformId === window.platformId)
    choices.set(window.platformId, {
      platformId: window.platformId,
      platformName: info?.platformName || window.platformName || String(window.platformId),
      installed: Boolean(info?.installed),
      windowOpen: true,
      automationReady: Boolean(info?.automationReady),
      executablePath: info?.executablePath ?? null,
    })
  }

  if (keepConnection && !choices.has(keepConnection.platformId)) {
    // Keep an existing connection editable even when its platform is not
    // currently installed or open. It is never offered for new connections.
    choices.set(keepConnection.platformId, {
      platformId: keepConnection.platformId,
      platformName: keepConnection.platformName || keepConnection.platformId,
      installed: false,
      windowOpen: false,
      automationReady: keepConnection.automationState === 'available',
      executablePath: keepConnection.executablePath,
    })
  }

  return Array.from(choices.values())
}

interface ConnectionFormState {
  id: string | null
  platformId: DesktopPlatformId | ''
  platformName: string
  adapterId: string
  displayName: string
  accountLabel: string
  dataDir: string
  executablePath: string
  automationState: DesktopAutomationState
  read: boolean
  send: boolean
  readonly: boolean
  balanceKind: DesktopBalanceKind
  balanceLabel: string
  enabled: boolean
}

interface ConnectionEditorProps {
  initial: DesktopPlatformConnection | null
  connections: DesktopPlatformConnection[]
  platforms: DesktopPlatformInfo[]
  windows: OpenWindowInfo[]
  busy: boolean
  onSubmit: (payload: Partial<DesktopPlatformConnection>) => void
  onCancel: () => void
}

function ConnectionEditor({
  initial,
  connections,
  platforms,
  windows,
  busy,
  onSubmit,
  onCancel,
}: ConnectionEditorProps) {
  const editing = Boolean(initial)
  const choices = useMemo(
    () => buildPlatformChoices(platforms, windows, initial),
    [platforms, windows, initial],
  )
  const [form, setForm] = useState<ConnectionFormState>(() => {
    const first = choices[0] ?? null
    if (initial) {
      return {
        id: initial.id,
        platformId: initial.platformId,
        platformName: initial.platformName,
        adapterId: initial.adapterId,
        displayName: initial.displayName,
        accountLabel: initial.accountLabel ?? '',
        dataDir: initial.dataDir ?? '',
        executablePath: initial.executablePath ?? '',
        automationState: initial.automationState,
        read: initial.capabilities.read,
        send: initial.capabilities.send,
        readonly: initial.capabilities.readonly,
        balanceKind: initial.balanceSource.kind,
        balanceLabel: initial.balanceSource.label ?? '',
        enabled: initial.enabled,
      }
    }
    return {
      id: null,
      platformId: first?.platformId ?? '',
      platformName: first?.platformName ?? '',
      adapterId: first?.platformId ?? '',
      displayName: first?.platformName ?? '',
      accountLabel: '',
      dataDir: '',
      executablePath: first?.executablePath ?? '',
      automationState: first?.automationReady ? 'available' : 'unknown',
      read: false,
      send: false,
      readonly: false,
      balanceKind: 'unknown',
      balanceLabel: '',
      enabled: true,
    }
  })

  const currentPlatform = choices.find(choice => choice.platformId === form.platformId) ?? null
  const balanceLabelEditable = form.balanceKind === 'manual' || form.balanceKind === 'adapter'

  const errors: string[] = []
  if (!form.platformId) {
    errors.push(choices.length === 0 ? '没有可用的平台适配器：请先安装平台或打开平台窗口' : '请选择平台适配器')
  }
  if (form.displayName.trim() === '') errors.push('显示名称不能为空')
  if (form.platformId && !currentPlatform) errors.push('所选平台适配器当前不可用，请重新选择')
  if (form.platformId) {
    const duplicate = connections.find(connection =>
      connection.id !== form.id &&
      connection.platformId === form.platformId &&
      (connection.accountLabel || '') === (form.accountLabel.trim() || '') &&
      (connection.dataDir || '') === (form.dataDir.trim() || ''))
    if (duplicate) errors.push('相同平台、账号和数据目录的连接已存在：' + connectionLabel(duplicate))
  }

  function changePlatform(nextPlatformId: string) {
    const next = choices.find(choice => choice.platformId === nextPlatformId)
    if (!next) return
    setForm(previous => {
      const platformChanged = previous.platformId !== next.platformId
      const previousChoice = choices.find(choice => choice.platformId === previous.platformId) ?? null
      return {
        ...previous,
        platformId: next.platformId,
        platformName: next.platformName,
        adapterId: platformChanged ? next.platformId : previous.adapterId,
        displayName: previous.id
          ? previous.displayName
          : (!previous.displayName.trim() || previous.displayName === previousChoice?.platformName
            ? next.platformName
            : previous.displayName),
        executablePath: platformChanged ? (next.executablePath ?? '') : previous.executablePath,
        automationState: platformChanged ? (next.automationReady ? 'available' : 'unknown') : previous.automationState,
      }
    })
  }

  function changeCapability(key: 'read' | 'send' | 'readonly', value: boolean) {
    setForm(previous => {
      if (key === 'read') return { ...previous, read: value, readonly: value ? previous.readonly : false }
      if (key === 'send') return { ...previous, send: value, readonly: value ? false : previous.readonly }
      return { ...previous, readonly: value, read: value ? true : previous.read, send: value ? false : previous.send }
    })
  }

  function submit() {
    if (busy || errors.length > 0) return
    const choice = choices.find(item => item.platformId === form.platformId)
    if (!form.platformId || !choice) return
    const payload: Partial<DesktopPlatformConnection> = {
      ...(form.id ? { id: form.id } : {}),
      platformId: form.platformId,
      platformName: form.platformName || choice.platformName,
      adapterId: form.adapterId || form.platformId,
      displayName: form.displayName.trim(),
      accountLabel: form.accountLabel.trim() || null,
      dataDir: form.dataDir.trim() || null,
      executablePath: form.executablePath.trim() || null,
      automationState: form.automationState,
      capabilities: { read: form.read, send: form.send, readonly: form.readonly },
      balanceSource: {
        kind: form.balanceKind,
        label: balanceLabelEditable ? (form.balanceLabel.trim() || null) : null,
      },
      enabled: form.enabled,
    }
    onSubmit(payload)
  }

  return (
    <section className="ps-editor" aria-label={editing ? '编辑平台连接' : '新增平台连接'}>
      <header className="ps-editor-head">
        <h4>{editing ? '编辑平台连接' : '新增平台连接'}</h4>
        {editing && initial ? <span className="ps-pill ps-pill--off">{connectionLabel(initial)}</span> : null}
      </header>
      <form
        noValidate
        onSubmit={event => {
          event.preventDefault()
          submit()
        }}
      >
        <div className="ps-form-grid">
          <label className="ps-field">
            <span className="ps-field-label">平台适配器 <em>必填</em></span>
            <select
              value={form.platformId}
              onChange={event => changePlatform(event.target.value)}
              disabled={busy || choices.length === 0}
            >
              {choices.length === 0 ? <option value="">没有可用的平台适配器</option> : null}
              {choices.map(choice => (
                <option key={choice.platformId} value={choice.platformId}>
                  {choice.platformName}（{choice.platformId}）
                </option>
              ))}
            </select>
            <span className="ps-field-hint">
              {choices.length === 0
                ? '只列出已安装或已打开窗口的平台应用。请先安装平台或打开平台窗口，然后重新打开项目设置。'
                : currentPlatform
                  ? '检测：' + (currentPlatform.installed ? '已安装' : '未检测到安装') +
                    ' · ' + (currentPlatform.windowOpen ? '窗口已打开' : '窗口未打开') +
                    ' · ' + (currentPlatform.automationReady ? '自动化端口就绪' : '自动化端口未就绪')
                  : '请选择一个平台适配器。'}
            </span>
          </label>

          <label className="ps-field">
            <span className="ps-field-label">显示名称 <em>必填</em></span>
            <input
              type="text"
              value={form.displayName}
              onChange={event => setForm(previous => ({ ...previous, displayName: event.target.value }))}
              placeholder="例如：WorkBuddy 工作账号"
              maxLength={120}
              disabled={busy}
            />
          </label>

          <label className="ps-field">
            <span className="ps-field-label">账号标识 <em>可选</em></span>
            <input
              type="text"
              value={form.accountLabel}
              onChange={event => setForm(previous => ({ ...previous, accountLabel: event.target.value }))}
              placeholder="例如：工作账号 / 个人账号"
              maxLength={160}
              disabled={busy}
            />
          </label>

          <label className="ps-field">
            <span className="ps-field-label">自动化状态</span>
            <select
              value={form.automationState}
              onChange={event => setForm(previous => ({ ...previous, automationState: event.target.value as DesktopAutomationState }))}
              disabled={busy}
            >
              {AUTOMATION_OPTIONS.map(option => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </label>

          <label className="ps-field ps-field--wide">
            <span className="ps-field-label">数据目录 <em>可选</em></span>
            <input
              type="text"
              value={form.dataDir}
              onChange={event => setForm(previous => ({ ...previous, dataDir: event.target.value }))}
              placeholder="平台保存本地数据的目录"
              maxLength={1000}
              disabled={busy}
            />
          </label>

          <label className="ps-field ps-field--wide">
            <span className="ps-field-label">可执行文件 <em>可选</em></span>
            <input
              type="text"
              value={form.executablePath}
              onChange={event => setForm(previous => ({ ...previous, executablePath: event.target.value }))}
              placeholder="本地平台应用的启动程序路径"
              maxLength={1000}
              disabled={busy}
            />
          </label>

          <label className="ps-field">
            <span className="ps-field-label">余额来源</span>
            <select
              value={form.balanceKind}
              onChange={event => setForm(previous => ({ ...previous, balanceKind: event.target.value as DesktopBalanceKind }))}
              disabled={busy}
            >
              {BALANCE_OPTIONS.map(option => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </label>

          <label className="ps-field">
            <span className="ps-field-label">余额来源说明 <em>可选</em></span>
            <input
              type="text"
              value={form.balanceLabel}
              onChange={event => setForm(previous => ({ ...previous, balanceLabel: event.target.value }))}
              placeholder={balanceLabelEditable ? '例如：月度套餐 / 本机查询脚本' : '未知或无来源时无需填写'}
              maxLength={200}
              disabled={busy || !balanceLabelEditable}
            />
          </label>

          <fieldset className="ps-fieldset">
            <legend className="ps-legend">能力（读取 / 发送）</legend>
            <div className="ps-checks">
              <label className="ps-check">
                <input
                  type="checkbox"
                  checked={form.read}
                  onChange={event => changeCapability('read', event.target.checked)}
                  disabled={busy}
                />
                <span className="ps-check-copy">
                  <span className="ps-check-title">可读取会话</span>
                  <span className="ps-check-sub">允许通过适配器读取平台的真实会话。</span>
                </span>
              </label>
              <label className="ps-check">
                <input
                  type="checkbox"
                  checked={form.send}
                  onChange={event => changeCapability('send', event.target.checked)}
                  disabled={busy}
                />
                <span className="ps-check-copy">
                  <span className="ps-check-title">可发送消息</span>
                  <span className="ps-check-sub">允许从 AgentHub 把输入写入平台会话。</span>
                </span>
              </label>
              <label className="ps-check">
                <input
                  type="checkbox"
                  checked={form.readonly}
                  onChange={event => changeCapability('readonly', event.target.checked)}
                  disabled={busy}
                />
                <span className="ps-check-copy">
                  <span className="ps-check-title">只读模式</span>
                  <span className="ps-check-sub">关闭输入入口，仅展示平台真实会话。</span>
                </span>
              </label>
            </div>
          </fieldset>

          <label className="ps-check ps-field--wide">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={event => setForm(previous => ({ ...previous, enabled: event.target.checked }))}
              disabled={busy}
            />
            <span className="ps-check-copy">
              <span className="ps-check-title">启用此连接</span>
              <span className="ps-check-sub">停用后编组仍可保留引用，但该连接不能用于新的绑定和任务。</span>
            </span>
          </label>
        </div>

        {errors.length > 0 ? (
          <div className="ps-validation" role="alert">
            <ul>
              {errors.map(error => <li key={error}>{error}</li>)}
            </ul>
          </div>
        ) : null}

        <p className="ps-note ps-note--warn">
          凭据不保存在项目配置中。这里不会接受或写入令牌、密码、密钥或授权信息；平台的登录和账号仍由平台自己保存。
        </p>

        <div className="ps-editor-actions">
          <div className="ps-editor-actions-left" />
          <div className="ps-editor-actions-right">
            <button type="button" className="ps-btn ps-btn--ghost" onClick={onCancel} disabled={busy}>取消</button>
            <button type="submit" className="ps-btn ps-btn--primary" disabled={busy || errors.length > 0}>
              {busy ? <Loader2 size={14} className="ps-spin" aria-hidden="true" /> : null}
              {busy ? '保存中…' : editing ? '保存平台连接' : '添加平台连接'}
            </button>
          </div>
        </div>
      </form>
    </section>
  )
}

interface ConnectionCardProps {
  connection: DesktopPlatformConnection
  referencingGroups: string[]
  busy: boolean
  actionsDisabled: boolean
  onEdit: () => void
  onToggleEnabled: () => void
  onDelete: () => void
}

function ConnectionCard({
  connection,
  referencingGroups,
  busy,
  actionsDisabled,
  onEdit,
  onToggleEnabled,
  onDelete,
}: ConnectionCardProps) {
  const blocked = busy || actionsDisabled
  const name = connectionLabel(connection)
  return (
    <article className={'ps-card' + (connection.enabled ? '' : ' ps-card--disabled')}>
      <header className="ps-card-head">
        <div className="ps-card-title">
          <PlatformBadge platformId={connection.platformId} platformName={connection.platformName} size="sm" />
          <span className="ps-card-name">{name}</span>
        </div>
        <span className={'ps-pill ' + (connection.enabled ? 'ps-pill--ok' : 'ps-pill--off')}>
          {connection.enabled ? '已启用' : '已停用'}
        </span>
      </header>

      <dl className="ps-facts">
        <div className="ps-fact">
          <dt>适配器</dt>
          <dd>{connection.adapterId || connection.platformId}</dd>
        </div>
        <div className="ps-fact">
          <dt>账号标识</dt>
          <dd>{connection.accountLabel?.trim() || '未填写'}</dd>
        </div>
        <div className="ps-fact">
          <dt>自动化</dt>
          <dd><span className={'ps-pill ' + automationPillClass(connection.automationState)}>{automationLabel(connection.automationState)}</span></dd>
        </div>
        <div className="ps-fact">
          <dt>余额来源</dt>
          <dd>{balanceSourceLabel(connection.balanceSource)}</dd>
        </div>
        <div className="ps-fact">
          <dt>读取 / 发送能力</dt>
          <dd className="ps-capabilities">
            <span className={'ps-chip ' + (connection.capabilities.read ? 'ps-chip--ok' : 'ps-chip--off')}>
              {connection.capabilities.read ? '可读取' : '不可读取'}
            </span>
            <span className={'ps-chip ' + (connection.capabilities.send ? 'ps-chip--ok' : 'ps-chip--off')}>
              {connection.capabilities.send ? '可发送' : '不可发送'}
            </span>
            {connection.capabilities.readonly ? <span className="ps-chip">只读</span> : null}
          </dd>
        </div>
        <div className="ps-fact">
          <dt>数据目录</dt>
          <dd className="ps-fact-value">{connection.dataDir?.trim() || '未填写'}</dd>
        </div>
        <div className="ps-fact ps-fact--wide">
          <dt>可执行文件</dt>
          <dd className="ps-fact-value">{connection.executablePath?.trim() || '未填写'}</dd>
        </div>
      </dl>

      <footer className="ps-card-foot">
        <span className="ps-card-refs">
          {referencingGroups.length > 0
            ? '被编组引用：' + referencingGroups.join('、')
            : '未被平台编组引用'}
        </span>
        <span className="ps-card-actions">
          <button
            type="button"
            className="ps-btn ps-btn--ghost ps-btn--sm"
            onClick={onEdit}
            disabled={blocked}
            aria-label={'编辑平台连接 ' + name}
          >
            <Pencil size={13} aria-hidden="true" />
            编辑
          </button>
          <button
            type="button"
            className="ps-btn ps-btn--ghost ps-btn--sm"
            onClick={onToggleEnabled}
            disabled={blocked}
            aria-label={(connection.enabled ? '停用' : '启用') + '平台连接 ' + name}
          >
            {connection.enabled ? '停用' : '启用'}
          </button>
          <button
            type="button"
            className="ps-btn ps-btn--danger-ghost ps-btn--sm"
            onClick={onDelete}
            disabled={blocked}
            aria-label={'删除平台连接 ' + name}
          >
            <Trash2 size={13} aria-hidden="true" />
            删除
          </button>
        </span>
      </footer>
    </article>
  )
}

interface GroupDraft {
  id: string | null
  name: string
  mainConnectionId: string | null
  workerConnectionIds: string[]
  disabledAt: string | null
}

function draftFromGroup(group: DesktopPlatformGroup): GroupDraft {
  return {
    id: group.id,
    name: group.name,
    mainConnectionId: group.mainConnectionId,
    workerConnectionIds: [...group.workerConnectionIds],
    disabledAt: group.disabledAt,
  }
}

function blankGroupDraft(name: string): GroupDraft {
  return {
    id: null,
    name,
    mainConnectionId: null,
    workerConnectionIds: [],
    disabledAt: null,
  }
}

function pickGroup(config: DesktopProjectConfig): DesktopPlatformGroup | null {
  const current = config.currentGroupId
    ? config.platformGroups.find(group => group.id === config.currentGroupId)
    : null
  return current ?? config.platformGroups[0] ?? null
}

function suggestGroupName(groups: DesktopPlatformGroup[]): string {
  const names = new Set(groups.map(group => group.name.trim().toLowerCase()))
  for (let index = 1; index < 10000; index += 1) {
    const candidate = '编组 ' + index
    if (!names.has(candidate.toLowerCase())) return candidate
  }
  return '编组'
}

function validateGroupDraft(draft: GroupDraft, config: DesktopProjectConfig): string[] {
  const errors: string[] = []
  const name = draft.name.trim()
  if (!name) {
    errors.push('编组名称不能为空')
  } else if (name.length > 80) {
    errors.push('编组名称不能超过 80 个字符')
  } else if (config.platformGroups.some(group =>
    group.id !== draft.id && group.name.trim().toLowerCase() === name.toLowerCase())) {
    errors.push('平台编组名称不能重复：' + name)
  }

  const connectionIds = new Set(config.platformConnections.map(connection => connection.id))
  if (!draft.mainConnectionId) {
    errors.push('请选择一名主 Agent 连接')
  } else if (!connectionIds.has(draft.mainConnectionId)) {
    errors.push('主 Agent 连接不存在，请重新选择')
  }

  if (draft.mainConnectionId && draft.workerConnectionIds.includes(draft.mainConnectionId)) {
    errors.push('主 Agent 不能同时作为执行者')
  }
  if (new Set(draft.workerConnectionIds).size !== draft.workerConnectionIds.length) {
    errors.push('执行者连接不能重复')
  }
  if (draft.workerConnectionIds.some(id => !connectionIds.has(id))) {
    errors.push('执行者中有不存在的连接，请重新选择')
  }
  return errors
}

interface GroupEditorProps {
  draft: GroupDraft
  persisted: DesktopPlatformGroup | null
  connections: DesktopPlatformConnection[]
  errors: string[]
  dirty: boolean
  busy: boolean
  isCurrent: boolean
  onPatch: (patch: Partial<GroupDraft>) => void
  onSave: () => void
  onSetCurrent: () => void
  onDiscard: () => void
  onDelete: () => void
  onGoToConnections: () => void
}

function GroupEditor({
  draft,
  persisted,
  connections,
  errors,
  dirty,
  busy,
  isCurrent,
  onPatch,
  onSave,
  onSetCurrent,
  onDiscard,
  onDelete,
  onGoToConnections,
}: GroupEditorProps) {
  const mainConnection = connections.find(connection => connection.id === draft.mainConnectionId) ?? null
  const cannotSetCurrentReason = !draft.id
    ? '请先保存编组'
    : dirty
      ? '请先保存编组修改'
      : persisted?.disabledAt
        ? '已停用的编组不能设为当前'
        : isCurrent
          ? '这已经是当前编组'
          : ''

  return (
    <section className="ps-editor ps-group-editor" aria-label={persisted ? '编辑平台编组' : '新建平台编组'}>
      <header className="ps-editor-head">
        <h4>{persisted ? '编辑平台编组' : '新建平台编组'}</h4>
        <div className="ps-editor-badges">
          {dirty ? <span className="ps-pill ps-pill--warn">未保存</span> : null}
          {isCurrent ? <span className="ps-pill ps-pill--ok">当前编组</span> : null}
          {persisted?.disabledAt ? <span className="ps-pill ps-pill--off">已停用</span> : null}
        </div>
      </header>

      <form
        noValidate
        onSubmit={event => {
          event.preventDefault()
          if (!busy && errors.length === 0) onSave()
        }}
      >
        <div className="ps-form-grid">
          <label className="ps-field ps-field--wide">
            <span className="ps-field-label">编组名称 <em>必填</em></span>
            <input
              type="text"
              value={draft.name}
              onChange={event => onPatch({ name: event.target.value })}
              placeholder="例如：编组一 / 日常协作"
              maxLength={80}
              disabled={busy}
            />
          </label>

          <label className="ps-field ps-field--wide">
            <span className="ps-field-label">主 Agent <em>唯一必选</em></span>
            <select
              value={draft.mainConnectionId ?? ''}
              onChange={event => onPatch({ mainConnectionId: event.target.value || null })}
              disabled={busy || connections.length === 0}
            >
              <option value="">{connections.length > 0 ? '选择主 Agent 连接' : '暂无平台连接'}</option>
              {connections.map(connection => (
                <option key={connection.id} value={connection.id}>
                  {connectionLabel(connection)} · {connection.platformName}{connection.enabled ? '' : '（已停用）'}
                </option>
              ))}
            </select>
            {mainConnection && !mainConnection.enabled ? (
              <span className="ps-field-hint">所选主 Agent 连接已停用；保存后仍保留引用，但在启用前不能用于任务。</span>
            ) : (
              <span className="ps-field-hint">每一套编组必须有且只有一名主 Agent。</span>
            )}
          </label>

          <fieldset className="ps-fieldset">
            <legend className="ps-legend">执行者 <em>可选多个</em></legend>
            {connections.length === 0 ? (
              <div className="ps-inline-empty">
                还没有平台连接。
                <button type="button" className="ps-link-btn" onClick={onGoToConnections}>前往平台连接</button>
              </div>
            ) : (
              <div className="ps-check-grid">
                {connections.map(connection => {
                  const isMain = draft.mainConnectionId === connection.id
                  const checked = draft.workerConnectionIds.includes(connection.id)
                  return (
                    <label key={connection.id} className={'ps-check' + (isMain ? ' ps-check--disabled' : '')}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy || isMain}
                        onChange={event => {
                          const next = event.target.checked
                            ? [...draft.workerConnectionIds, connection.id]
                            : draft.workerConnectionIds.filter(id => id !== connection.id)
                          onPatch({ workerConnectionIds: next })
                        }}
                      />
                      <span className="ps-check-copy">
                        <span className="ps-check-title">{connectionLabel(connection)}</span>
                        <span className="ps-check-sub">
                          {connection.platformName}
                          {connection.accountLabel ? ' · ' + connection.accountLabel : ''}
                          {isMain ? ' · 主 Agent' : ''}
                          {connection.enabled ? '' : ' · 已停用'}
                        </span>
                      </span>
                    </label>
                  )
                })}
              </div>
            )}
          </fieldset>
        </div>

        {errors.length > 0 ? (
          <div className="ps-validation" role="alert">
            <ul>
              {errors.map(error => <li key={error}>{error}</li>)}
            </ul>
          </div>
        ) : null}

        <div className="ps-editor-actions">
          <div className="ps-editor-actions-left">
            {persisted ? (
              <button type="button" className="ps-btn ps-btn--danger-ghost" onClick={onDelete} disabled={busy}>
                <Trash2 size={14} aria-hidden="true" />
                删除编组
              </button>
            ) : null}
            {dirty ? (
              <button type="button" className="ps-btn ps-btn--ghost" onClick={onDiscard} disabled={busy}>
                放弃修改
              </button>
            ) : null}
          </div>
          <div className="ps-editor-actions-right">
            <button
              type="button"
              className="ps-btn"
              onClick={onSetCurrent}
              disabled={busy || Boolean(cannotSetCurrentReason)}
              title={cannotSetCurrentReason || '将这套编组设为新任务使用的当前编组'}
            >
              {isCurrent ? '当前编组' : '设为当前编组'}
            </button>
            <button type="submit" className="ps-btn ps-btn--primary" disabled={busy || errors.length > 0}>
              {busy ? <Loader2 size={14} className="ps-spin" aria-hidden="true" /> : null}
              {busy ? '保存中…' : '保存编组'}
            </button>
          </div>
        </div>
      </form>
    </section>
  )
}

interface GroupListItemProps {
  group: DesktopPlatformGroup
  selected: boolean
  current: boolean
  mainLabel: string
  disabled: boolean
  onSelect: () => void
}

function GroupListItem({ group, selected, current, mainLabel, disabled, onSelect }: GroupListItemProps) {
  return (
    <button
      type="button"
      className={'ps-group-item' + (selected ? ' is-selected' : '')}
      onClick={onSelect}
      disabled={disabled}
      title={disabled ? '请先保存或放弃当前编辑，再切换编组' : undefined}
      aria-current={current ? 'true' : undefined}
    >
      <span className="ps-group-item-main">
        <span className="ps-group-name">{group.name}</span>
        <span className="ps-group-meta">
          主 Agent：{mainLabel} · 执行者 {group.workerConnectionIds.length}
        </span>
      </span>
      <span className="ps-group-badges">
        {current ? <span className="ps-pill ps-pill--ok">当前</span> : null}
        {group.disabledAt ? <span className="ps-pill ps-pill--off">已停用</span> : null}
      </span>
    </button>
  )
}

interface ConfirmDialogProps {
  title: string
  message: string
  confirmLabel: string
  blocked: boolean
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}

function ConfirmDialog({ title, message, confirmLabel, blocked, busy, onCancel, onConfirm }: ConfirmDialogProps) {
  return (
    <div
      className="ps-confirm-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !busy) onCancel()
      }}
    >
      <section className="ps-confirm" role="alertdialog" aria-modal="true" aria-labelledby="ps-confirm-title">
        <h3 id="ps-confirm-title">{title}</h3>
        <p>{message}</p>
        <div className="ps-confirm-actions">
          <button type="button" className="ps-btn ps-btn--ghost" onClick={onCancel} disabled={busy}>
            {blocked ? '关闭' : '取消'}
          </button>
          <button type="button" className="ps-btn ps-btn--danger" onClick={onConfirm} disabled={busy || blocked}>
            {busy ? <Loader2 size={14} className="ps-spin" aria-hidden="true" /> : null}
            {busy ? '删除中…' : blocked ? '无法删除' : confirmLabel}
          </button>
        </div>
      </section>
    </div>
  )
}

export function ProjectSettingsDialog({
  open,
  projectId,
  projectTitle,
  platforms,
  windows,
  bridge,
  onClose,
  onSaved,
  initialTab = 'connections',
}: ProjectSettingsDialogProps) {
  const titleId = useId()
  const connectionsTabId = useId() + '-connections'
  const groupsTabId = useId() + '-groups'
  const [tab, setTab] = useState<ProjectSettingsTab>(initialTab)
  const [reloadKey, setReloadKey] = useState(0)
  const [config, setConfig] = useState<DesktopProjectConfig | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [connectionEditor, setConnectionEditor] = useState<{ id: string | null } | null>(null)
  const [groupDraft, setGroupDraft] = useState<GroupDraft | null>(null)
  const [groupDirty, setGroupDirty] = useState(false)
  const [confirm, setConfirm] = useState<{ kind: 'connection' | 'group'; id: string; name: string } | null>(null)

  const busyRef = useRef(false)
  const loadSeqRef = useRef(0)
  const retryRef = useRef<(() => void) | null>(null)

  function resetGroupSelection(nextConfig: DesktopProjectConfig) {
    const preferred = pickGroup(nextConfig)
    setGroupDraft(preferred ? draftFromGroup(preferred) : null)
    setGroupDirty(false)
  }

  useEffect(() => {
    if (!open) return
    const seq = ++loadSeqRef.current
    setTab(initialTab)
    setConfig(null)
    setLoading(true)
    setLoadError(null)
    setRefreshing(false)
    setBusy(false)
    busyRef.current = false
    setActionError(null)
    setNotice(null)
    setConnectionEditor(null)
    setGroupDraft(null)
    setGroupDirty(false)
    setConfirm(null)
    retryRef.current = null

    if (!projectId) {
      setLoading(false)
      setLoadError('缺少项目标识，无法读取项目配置')
      return () => { loadSeqRef.current += 1 }
    }

    void (async () => {
      try {
        const result = await bridge.getProjectConfig(projectId)
        if (seq !== loadSeqRef.current) return
        if (!result || result.ok !== true || !result.config) {
          throw new Error(result?.error || '无法读取项目配置')
        }
        setConfig(result.config)
        resetGroupSelection(result.config)
      } catch (error) {
        if (seq !== loadSeqRef.current) return
        setConfig(null)
        setLoadError(describeError(error, '读取项目配置失败'))
      } finally {
        if (seq === loadSeqRef.current) setLoading(false)
      }
    })()

    return () => { loadSeqRef.current += 1 }
  }, [open, projectId, bridge, initialTab, reloadKey])

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (busyRef.current) return
      if (confirm) {
        setConfirm(null)
        return
      }
      onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, confirm, onClose])

  useEffect(() => {
    if (!open || !config || !connectionEditor?.id) return
    if (!config.platformConnections.some(connection => connection.id === connectionEditor.id)) {
      setConnectionEditor(null)
    }
  }, [open, config, connectionEditor])

  const pending = busy || refreshing

  async function refreshConfig() {
    if (!open || refreshing || busy || loading) return
    const seq = ++loadSeqRef.current
    setRefreshing(true)
    setActionError(null)
    setNotice(null)
    retryRef.current = () => { void refreshConfig() }
    try {
      const result = await bridge.getProjectConfig(projectId)
      if (seq !== loadSeqRef.current) return
      if (!result || result.ok !== true || !result.config) {
        throw new Error(result?.error || '无法读取项目配置')
      }
      setConfig(result.config)
      resetGroupSelection(result.config)
      setConnectionEditor(null)
      setNotice('项目配置已刷新')
      retryRef.current = null
    } catch (error) {
      if (seq !== loadSeqRef.current) return
      setActionError('刷新项目配置失败：' + describeError(error, '未知错误'))
    } finally {
      if (seq === loadSeqRef.current) setRefreshing(false)
    }
  }

  async function runMutation<T extends DesktopProjectConfigResult>(
    label: string,
    work: () => Promise<T>,
    onSuccess?: (result: T) => void,
  ) {
    if (busyRef.current || refreshing) return
    busyRef.current = true
    setBusy(true)
    setActionError(null)
    setNotice(null)
    retryRef.current = () => { void runMutation(label, work, onSuccess) }
    try {
      const result = await work()
      if (!result || result.ok !== true || !result.config) {
        throw new Error(result?.error || label)
      }
      const nextConfig = result.config
      setConfig(nextConfig)
      onSaved(nextConfig)
      onSuccess?.(result)
      retryRef.current = null
    } catch (error) {
      setActionError(label + '：' + describeError(error, '操作未完成'))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  async function saveConnection(payload: Partial<DesktopPlatformConnection>) {
    if (busyRef.current) return
    void runMutation(
      payload.id ? '保存平台连接失败' : '新增平台连接失败',
      () => bridge.savePlatformConnection(projectId, payload),
      () => {
        setConnectionEditor(null)
        setNotice(payload.id ? '平台连接已更新' : '平台连接已添加')
      },
    )
  }

  function toggleConnection(connection: DesktopPlatformConnection) {
    if (busyRef.current) return
    const nextEnabled = !connection.enabled
    void runMutation(
      nextEnabled ? '启用平台连接失败' : '停用平台连接失败',
      () => bridge.savePlatformConnection(projectId, existingConnectionPatch(connection, { enabled: nextEnabled })),
      () => setNotice(nextEnabled ? '平台连接已启用' : '平台连接已停用'),
    )
  }

  function handleConfirmDelete() {
    if (!confirm) return
    const target = confirm
    setConfirm(null)
    if (target.kind === 'connection') {
      void runMutation(
        '删除平台连接失败',
        () => bridge.removePlatformConnection(projectId, target.id),
        () => setNotice('平台连接已删除'),
      )
      return
    }
    void runMutation(
      '删除平台编组失败',
      () => bridge.removePlatformGroup(projectId, target.id),
      result => {
        setNotice('平台编组已删除')
        resetGroupSelection(result.config!)
      },
    )
  }

  function handleNewGroup() {
    if (!config || busyRef.current || groupDirty) return
    setGroupDraft(blankGroupDraft(suggestGroupName(config.platformGroups)))
    setGroupDirty(true)
  }

  function handleSelectGroup(groupId: string) {
    if (!config || busyRef.current || groupDirty) return
    const group = config.platformGroups.find(item => item.id === groupId)
    if (!group) return
    setGroupDraft(draftFromGroup(group))
    setGroupDirty(false)
  }

  function patchGroupDraft(patch: Partial<GroupDraft>) {
    setGroupDraft(previous => {
      if (!previous) return previous
      const next: GroupDraft = { ...previous, ...patch }
      if (patch.mainConnectionId !== undefined && next.mainConnectionId) {
        next.workerConnectionIds = next.workerConnectionIds.filter(id => id !== next.mainConnectionId)
      }
      if (patch.workerConnectionIds) {
        next.workerConnectionIds = Array.from(new Set(patch.workerConnectionIds))
          .filter(id => id !== next.mainConnectionId)
      }
      return next
    })
    setGroupDirty(true)
  }

  function handleDiscardGroup() {
    if (!groupDraft) return
    if (groupDraft.id && config) {
      const original = config.platformGroups.find(group => group.id === groupDraft.id)
      setGroupDraft(original ? draftFromGroup(original) : null)
    } else {
      setGroupDraft(null)
    }
    setGroupDirty(false)
  }

  function handleSaveGroup() {
    if (!groupDraft || !config) return
    const errors = validateGroupDraft(groupDraft, config)
    if (errors.length > 0) return
    const payload: Partial<DesktopPlatformGroup> = {
      ...(groupDraft.id ? { id: groupDraft.id } : {}),
      name: groupDraft.name.trim(),
      mainConnectionId: groupDraft.mainConnectionId,
      workerConnectionIds: [...groupDraft.workerConnectionIds],
    }
    const wasNew = !groupDraft.id
    void runMutation(
      wasNew ? '新建平台编组失败' : '保存平台编组失败',
      () => bridge.savePlatformGroup(projectId, payload),
      result => {
        const saved = result.group ?? result.config!.platformGroups.find(group =>
          group.name.trim().toLowerCase() === (payload.name || '').trim().toLowerCase()) ?? null
        if (saved) {
          setGroupDraft(draftFromGroup(saved))
        } else {
          resetGroupSelection(result.config!)
        }
        setGroupDirty(false)
        setNotice(wasNew ? '平台编组已创建' : '平台编组已保存')
      },
    )
  }

  function handleSetCurrentGroup() {
    if (!groupDraft?.id || groupDirty || !config) return
    const groupId = groupDraft.id
    const groupName = groupDraft.name.trim()
    void runMutation(
      '设为当前平台编组失败',
      () => bridge.setCurrentPlatformGroup(projectId, groupId),
      () => setNotice('已将「' + (groupName || '平台编组') + '」设为当前平台编组'),
    )
  }

  if (!open) return null

  const isInitialLoading = loading || (!config && !loadError)
  const connections = config?.platformConnections ?? []
  const groups = config?.platformGroups ?? []
  const currentGroup = config
    ? groups.find(group => group.id === config.currentGroupId) ?? null
    : null
  const currentGroupName = isInitialLoading ? '读取中…' : config ? (currentGroup?.name ?? '未设置') : '—'
  const editingConnection = connectionEditor?.id
    ? connections.find(connection => connection.id === connectionEditor.id) ?? null
    : null
  const persistedGroup = groupDraft?.id
    ? groups.find(group => group.id === groupDraft.id) ?? null
    : null
  const isCurrentGroup = Boolean(groupDraft?.id && config?.currentGroupId === groupDraft.id)
  const groupErrors = groupDraft && config ? validateGroupDraft(groupDraft, config) : []

  const connectionById = new Map(connections.map(connection => [connection.id, connection]))
  const groupsByConnection = new Map<string, string[]>()
  for (const group of groups) {
    const referencedIds = [group.mainConnectionId, ...group.workerConnectionIds]
      .filter((id): id is string => Boolean(id))
    for (const connectionId of referencedIds) {
      const names = groupsByConnection.get(connectionId) ?? []
      if (!names.includes(group.name)) names.push(group.name)
      groupsByConnection.set(connectionId, names)
    }
  }

  const groupListDisabled = pending || groupDirty
  const addConnectionDisabled = pending || Boolean(connectionEditor)
  const rowActionsDisabled = pending || Boolean(connectionEditor)
  const refreshDisabled = pending || Boolean(connectionEditor) || groupDirty
  const newGroupDisabled = pending || groupDirty
  const projectLabel = projectTitle.trim() || projectId || '未选择项目'
  const projectSubtitle = projectTitle.trim() && projectId && projectTitle.trim() !== projectId
    ? projectTitle.trim() + ' · ' + projectId
    : projectLabel

  let confirmView: { title: string; message: string; confirmLabel: string; blocked: boolean } | null = null
  if (confirm && config) {
    if (confirm.kind === 'connection') {
      const connection = connections.find(item => item.id === confirm.id) ?? null
      if (connection) {
        const savedRefs = groupsByConnection.get(connection.id) ?? []
        const draftRefs = Boolean(groupDraft && groupDirty &&
          (groupDraft.mainConnectionId === connection.id || groupDraft.workerConnectionIds.includes(connection.id)))
        const reasons: string[] = []
        if (savedRefs.length > 0) reasons.push('平台编组：' + savedRefs.join('、'))
        if (draftRefs) reasons.push('当前打开的编组草稿')
        confirmView = {
          title: '删除平台连接？',
          message: reasons.length > 0
            ? '连接「' + connectionLabel(connection) + '」正被引用（' + reasons.join('；') + '）。请先从这些编组中移除引用后再删除。'
            : '删除后无法恢复；项目中的平台编组将不再能引用连接「' + connectionLabel(connection) + '」。',
          confirmLabel: '删除连接',
          blocked: reasons.length > 0,
        }
      }
    } else {
      const group = groups.find(item => item.id === confirm.id) ?? null
      if (group) {
        const isCurrent = config.currentGroupId === group.id
        confirmView = {
          title: '删除平台编组？',
          message: (isCurrent
            ? '「' + group.name + '」是当前编组，删除后当前编组会被清空。'
            : '删除「' + group.name + '」后无法恢复。') +
            '已启动任务如果记录了启动时快照，不会被修改。',
          confirmLabel: '删除编组',
          blocked: false,
        }
      }
    }
  }

  return (
    <div
      className="ps-overlay"
      role="presentation"
      onMouseDown={event => {
        if (event.target !== event.currentTarget) return
        if (busyRef.current) return
        if (confirm) {
          setConfirm(null)
          return
        }
        onClose()
      }}
    >
      <section
        className="ps-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || loading || refreshing}
      >
        <header className="ps-head">
          <div className="ps-head-main">
            <p className="ps-eyebrow">AgentHub 项目设置</p>
            <h2 className="ps-title" id={titleId}>项目设置</h2>
            <p className="ps-subtitle">{projectSubtitle}</p>
            <div className="ps-head-meta">
              <span className="ps-current">
                当前编组 <strong>{currentGroupName}</strong>
              </span>
              {busy || refreshing ? (
                <span className="ps-busy" role="status">
                  <Loader2 size={13} className="ps-spin" aria-hidden="true" />
                  {busy ? '正在保存…' : '正在刷新…'}
                </span>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            className="ps-close"
            onClick={onClose}
            disabled={busy}
            aria-label="关闭项目设置"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="ps-tabs" role="tablist" aria-label="项目设置">
          <button
            type="button"
            role="tab"
            id={connectionsTabId}
            aria-selected={tab === 'connections'}
            aria-controls={connectionsTabId + '-panel'}
            className="ps-tab"
            onClick={() => setTab('connections')}
            disabled={!config || isInitialLoading}
          >
            平台连接
            {config ? <span className="ps-tab-count">{connections.length}</span> : null}
          </button>
          <button
            type="button"
            role="tab"
            id={groupsTabId}
            aria-selected={tab === 'groups'}
            aria-controls={groupsTabId + '-panel'}
            className="ps-tab"
            onClick={() => setTab('groups')}
            disabled={!config || isInitialLoading}
          >
            平台编组
            {config ? <span className="ps-tab-count">{groups.length}</span> : null}
          </button>
        </div>

        {actionError || notice ? (
          <div className="ps-alerts">
            {actionError ? (
              <div className="ps-alert ps-alert--error" role="alert">
                <span className="ps-alert-text">{actionError}</span>
                {retryRef.current ? (
                  <button
                    type="button"
                    className="ps-btn ps-btn--sm"
                    onClick={() => retryRef.current?.()}
                    disabled={pending}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    重试
                  </button>
                ) : null}
              </div>
            ) : null}
            {notice ? (
              <div className="ps-alert ps-alert--success" role="status">
                <span className="ps-alert-text">{notice}</span>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="ps-body">
          {isInitialLoading ? (
            <div className="ps-state" role="status">
              <Loader2 size={22} className="ps-spin" aria-hidden="true" />
              <strong>正在读取项目配置…</strong>
              <p>平台连接和平台编组来自项目目录中的 desktop.json。</p>
            </div>
          ) : loadError ? (
            <div className="ps-state ps-state--error" role="alert">
              <strong>无法读取项目配置</strong>
              <p>{loadError}</p>
              <div className="ps-state-actions">
                <button
                  type="button"
                  className="ps-btn ps-btn--primary"
                  onClick={() => setReloadKey(key => key + 1)}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  重试
                </button>
              </div>
            </div>
          ) : config ? (
            <>
              <div
                className="ps-panel"
                id={connectionsTabId + '-panel'}
                role="tabpanel"
                aria-labelledby={connectionsTabId}
                hidden={tab !== 'connections'}
              >
                <header className="ps-section-head">
                  <div>
                    <h3>平台连接</h3>
                    <p>这些连接属于当前项目。编组只引用连接，不复制账号或自动化配置。</p>
                  </div>
                  <div className="ps-actions">
                    <button
                      type="button"
                      className="ps-btn"
                      onClick={() => { void refreshConfig() }}
                      disabled={refreshDisabled}
                      title={refreshDisabled && !pending
                        ? '请先保存或关闭当前编辑，再刷新项目配置'
                        : undefined}
                    >
                      {refreshing
                        ? <Loader2 size={14} className="ps-spin" aria-hidden="true" />
                        : <RefreshCw size={14} aria-hidden="true" />}
                      刷新
                    </button>
                    <button
                      type="button"
                      className="ps-btn ps-btn--primary"
                      onClick={() => setConnectionEditor({ id: null })}
                      disabled={addConnectionDisabled}
                    >
                      <Plus size={15} aria-hidden="true" />
                      新增连接
                    </button>
                  </div>
                </header>

                {connectionEditor ? (
                  editingConnection || connectionEditor.id === null ? (
                    <ConnectionEditor
                      key={connectionEditor.id ?? 'new'}
                      initial={editingConnection}
                      connections={connections}
                      platforms={platforms}
                      windows={windows}
                      busy={pending}
                      onSubmit={payload => { void saveConnection(payload) }}
                      onCancel={() => { if (!pending) setConnectionEditor(null) }}
                    />
                  ) : null
                ) : null}

                {connections.length === 0 && !connectionEditor ? (
                  <div className="ps-empty">
                    <strong>还没有平台连接</strong>
                    <span>添加本项目实际使用的平台账号；没有连接时，平台编组也无法选择主 Agent。</span>
                  </div>
                ) : connections.length > 0 ? (
                  <div className="ps-connection-grid">
                    {connections.map(connection => (
                      <ConnectionCard
                        key={connection.id}
                        connection={connection}
                        referencingGroups={groupsByConnection.get(connection.id) ?? []}
                        busy={pending}
                        actionsDisabled={rowActionsDisabled}
                        onEdit={() => setConnectionEditor({ id: connection.id })}
                        onToggleEnabled={() => toggleConnection(connection)}
                        onDelete={() => setConfirm({
                          kind: 'connection',
                          id: connection.id,
                          name: connectionLabel(connection),
                        })}
                      />
                    ))}
                  </div>
                ) : null}

                <p className="ps-note">
                  平台连接配置保存在当前项目的 desktop.json；窗口句柄、进程号和登录凭据不会写入项目配置。
                </p>
              </div>

              <div
                className="ps-panel"
                id={groupsTabId + '-panel'}
                role="tabpanel"
                aria-labelledby={groupsTabId}
                hidden={tab !== 'groups'}
              >
                <header className="ps-section-head">
                  <div>
                    <h3>平台编组</h3>
                    <p>每套编组必须有一名主 Agent，执行者可选多个；当前编组只用于之后启动的新任务。</p>
                  </div>
                  <div className="ps-actions">
                    <button
                      type="button"
                      className="ps-btn ps-btn--primary"
                      onClick={handleNewGroup}
                      disabled={newGroupDisabled}
                      title={groupDirty ? '请先保存或放弃当前编组修改' : undefined}
                    >
                      <Plus size={15} aria-hidden="true" />
                      新建编组
                    </button>
                  </div>
                </header>

                <div className="ps-current-banner">
                  <span className="ps-current-label">当前编组</span>
                  <strong className="ps-current-value">{currentGroup?.name ?? '未设置'}</strong>
                  {currentGroup ? (
                    <span className="ps-current-meta">
                      主 Agent：{connectionById.get(currentGroup.mainConnectionId ?? '')?.displayName ?? '未配置'}
                      {currentGroup.disabledAt ? ' · 已停用' : ''}
                    </span>
                  ) : (
                    <span className="ps-current-meta">请在下方选择一套编组并设为当前</span>
                  )}
                </div>

                {groups.length === 0 && !groupDraft ? (
                  <div className="ps-empty">
                    <strong>还没有平台编组</strong>
                    <span>先配置平台连接，再新建一套包含主 Agent 和执行者的编组，并将其设为当前。</span>
                    <button
                      type="button"
                      className="ps-btn ps-btn--primary"
                      onClick={handleNewGroup}
                      disabled={newGroupDisabled}
                    >
                      <Plus size={15} aria-hidden="true" />
                      新建平台编组
                    </button>
                  </div>
                ) : (
                  <div className="ps-split">
                    <div className="ps-group-list" role="group" aria-label="平台编组列表">
                      {groups.length === 0 ? (
                        <div className="ps-empty ps-empty--small">
                          <strong>还没有已保存的编组</strong>
                          <span>保存后才会出现在这里。</span>
                        </div>
                      ) : groups.map(group => (
                        <GroupListItem
                          key={group.id}
                          group={group}
                          selected={groupDraft?.id === group.id}
                          current={config.currentGroupId === group.id}
                          mainLabel={connectionById.get(group.mainConnectionId ?? '')?.displayName ?? '未配置'}
                          disabled={groupListDisabled}
                          onSelect={() => handleSelectGroup(group.id)}
                        />
                      ))}
                    </div>
                    {groupDraft ? (
                      <GroupEditor
                        draft={groupDraft}
                        persisted={persistedGroup}
                        connections={connections}
                        errors={groupErrors}
                        dirty={groupDirty}
                        busy={pending}
                        isCurrent={isCurrentGroup}
                        onPatch={patchGroupDraft}
                        onSave={handleSaveGroup}
                        onSetCurrent={handleSetCurrentGroup}
                        onDiscard={handleDiscardGroup}
                        onDelete={() => {
                          if (groupDraft.id) {
                            setConfirm({
                              kind: 'group',
                              id: groupDraft.id,
                              name: persistedGroup?.name ?? groupDraft.name,
                            })
                          }
                        }}
                        onGoToConnections={() => setTab('connections')}
                      />
                    ) : (
                      <div className="ps-empty">
                        <strong>选择一套平台编组</strong>
                        <span>从左侧选择编组，或使用“新建编组”。</span>
                      </div>
                    )}
                  </div>
                )}

                <p className="ps-note">
                  切换当前编组不会改动已启动任务的启动时快照；之后启动的新任务使用切换后的当前编组。
                </p>
              </div>
            </>
          ) : null}
        </div>

        {confirm && confirmView ? (
          <ConfirmDialog
            title={confirmView.title}
            message={confirmView.message}
            confirmLabel={confirmView.confirmLabel}
            blocked={confirmView.blocked}
            busy={busy}
            onCancel={() => { if (!busy) setConfirm(null) }}
            onConfirm={handleConfirmDelete}
          />
        ) : null}
      </section>
    </div>
  )
}
