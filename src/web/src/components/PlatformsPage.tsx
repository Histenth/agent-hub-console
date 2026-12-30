import { useState, type CSSProperties } from 'react'
import {
  Flag,
  HardDrive,
  Layers,
  Lock,
  Plus,
  Power,
  PowerOff,
  Trash2,
} from 'lucide-react'
import type {
  PlatformCreateInput,
  PlatformInfo,
  PlatformUpdateInput,
} from '../../../shared/types'
import { formatDateTime, formatRelativeTime, getErrorMessage } from '../utils/format'
import {
  adapterLabel,
  isLeadEligible,
  platformAccent,
  platformStatusLabel,
  platformStatusTone,
  sourceLabel,
} from '../utils/platform'
import { AddPlatformModal } from './AddPlatformModal'
import { ConfirmDialog } from './ConfirmDialog'
import { PlatformBadge } from './PlatformBadge'
import { StatusPill } from './StatusPill'
import {
  EmptyState,
  ErrorPanel,
  InlineWarning,
  PageHeader,
  SectionHeader,
  Skeleton,
  Spinner,
} from './ui'

interface PlatformsPageProps {
  platforms: PlatformInfo[] | null
  error: string | null
  onRetry: () => void | Promise<void>
  onCreate: (input: PlatformCreateInput) => Promise<void>
  onUpdate: (id: string, input: PlatformUpdateInput) => Promise<void>
  onDelete: (platform: PlatformInfo) => Promise<void>
}

interface PlatformManageCardProps {
  platform: PlatformInfo
  pending: boolean
  onToggle: (platform: PlatformInfo) => void
  onDelete: (platform: PlatformInfo) => void
}

function PlatformManageCard({ platform, pending, onToggle, onDelete }: PlatformManageCardProps) {
  const accent = platformAccent(platform.adapter, platform.name)
  const eligible = isLeadEligible(platform)
  const isManual = platform.source === 'manual'

  return (
    <article
      className="platform-card platform-manage-card"
      style={{ '--accent': accent } as CSSProperties}
    >
      <div className="platform-card__top">
        <div className="platform-card__identity">
          <PlatformBadge adapter={platform.adapter} name={platform.name} size="lg" />
          <div className="platform-card__name-wrap">
            <h3 className="platform-card__name">{platform.name}</h3>
            <p className="platform-card__meta">
              {adapterLabel(platform.adapter)} · {sourceLabel(platform.source)}
            </p>
          </div>
        </div>
        <StatusPill tone={platformStatusTone(platform.status)} dot>
          {platformStatusLabel(platform.status)}
        </StatusPill>
      </div>

      <p className="platform-card__desc">{platform.description || '暂无描述。'}</p>

      <div className="platform-flags">
        {eligible && (
          <span className="flag flag--teal">
            <Flag size={11} aria-hidden="true" />
            可发起
          </span>
        )}
        {!platform.enabled && (
          <span className="flag">
            <PowerOff size={11} aria-hidden="true" />
            已停用
          </span>
        )}
      </div>

      <div className="home-path">
        <HardDrive size={14} aria-hidden="true" />
        {platform.home ? (
          <code title={platform.home}>{platform.home}</code>
        ) : (
          <span className="home-path__empty">未提供 home 路径</span>
        )}
      </div>

      <dl className="platform-facts">
        <div>
          <dt>会话数</dt>
          <dd>{platform.sessionCount}</dd>
        </div>
        <div>
          <dt>最近会话</dt>
          <dd title={formatDateTime(platform.lastSessionAt)}>
            {formatRelativeTime(platform.lastSessionAt)}
          </dd>
        </div>
        <div>
          <dt>版本</dt>
          <dd>{platform.version ?? '—'}</dd>
        </div>
      </dl>

      <div className="cap-block">
        <span className="cap-block__label">Capabilities</span>
        {platform.capabilities.length > 0 ? (
          <div className="cap-list">
            {platform.capabilities.map((capability, index) => (
              <span className="cap-chip" key={`${capability}-${index}`} title={capability}>
                {capability}
              </span>
            ))}
          </div>
        ) : (
          <span className="muted">暂无能力标签</span>
        )}
      </div>

      <div className="platform-actions">
        {isManual ? (
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => onToggle(platform)}
              disabled={pending}
              aria-label={`${platform.enabled ? '停用' : '启用'}平台 ${platform.name}`}
            >
              {pending ? (
                <Spinner size={13} />
              ) : platform.enabled ? (
                <PowerOff size={13} aria-hidden="true" />
              ) : (
                <Power size={13} aria-hidden="true" />
              )}
              {pending ? '处理中…' : platform.enabled ? '停用' : '启用'}
            </button>
            <button
              type="button"
              className="btn btn--danger btn--sm platform-delete"
              onClick={() => onDelete(platform)}
            >
              <Trash2 size={13} aria-hidden="true" />
              删除
            </button>
          </>
        ) : (
          <span className="platform-lock">
            <Lock size={12} aria-hidden="true" />
            自动检测的平台由 Console 管理，不可停用或删除
          </span>
        )}
      </div>
    </article>
  )
}

function PlatformSkeleton() {
  return (
    <div className="platform-manage-grid" role="status" aria-label="正在读取平台">
      {[0, 1, 2, 3].map((item) => (
        <div className="platform-card platform-card--skeleton" key={item}>
          <div className="skeleton-row">
            <Skeleton width={40} height={40} className="skeleton--round-lg" />
            <div className="skeleton-col">
              <Skeleton width="52%" height={13} />
              <Skeleton width="36%" height={10} />
            </div>
          </div>
          <Skeleton width="88%" height={12} />
          <Skeleton width="64%" height={12} />
          <Skeleton height={42} />
          <div className="skeleton-row">
            <Skeleton width="26%" height={28} />
            <Skeleton width="26%" height={28} />
          </div>
        </div>
      ))}
    </div>
  )
}

export function PlatformsPage({
  platforms,
  error,
  onRetry,
  onCreate,
  onUpdate,
  onDelete,
}: PlatformsPageProps) {
  const [addOpen, setAddOpen] = useState(false)
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set())
  const [deleteTarget, setDeleteTarget] = useState<PlatformInfo | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const handleToggle = async (platform: PlatformInfo) => {
    if (pendingIds.has(platform.id)) return
    setPendingIds((previous) => new Set(previous).add(platform.id))
    try {
      await onUpdate(platform.id, { enabled: !platform.enabled })
    } catch {
      // App surfaces the failure with a toast; keep the card interactive afterwards.
    } finally {
      setPendingIds((previous) => {
        const next = new Set(previous)
        next.delete(platform.id)
        return next
      })
    }
  }

  const openDelete = (platform: PlatformInfo) => {
    setDeleteError(null)
    setDeleteTarget(platform)
  }

  const closeDelete = () => {
    if (deleteBusy) return
    setDeleteTarget(null)
    setDeleteError(null)
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleteBusy(true)
    setDeleteError(null)
    try {
      await onDelete(deleteTarget)
      setDeleteTarget(null)
    } catch (deleteFailure) {
      setDeleteError(getErrorMessage(deleteFailure))
    } finally {
      setDeleteBusy(false)
    }
  }

  const detected = platforms?.filter((platform) => platform.source === 'detected') ?? []
  const manual = platforms?.filter((platform) => platform.source !== 'detected') ?? []

  const renderCard = (platform: PlatformInfo) => (
    <PlatformManageCard
      key={platform.id}
      platform={platform}
      pending={pendingIds.has(platform.id)}
      onToggle={(item) => void handleToggle(item)}
      onDelete={openDelete}
    />
  )

  return (
    <div className="page">
      <PageHeader
        eyebrow="Platforms"
        title="Platforms"
        description="查看自动检测到的平台与你手动接入的实例，管理启用状态、home 路径与平台来源。"
        actions={
          <button type="button" className="btn btn--primary" onClick={() => setAddOpen(true)}>
            <Plus size={15} aria-hidden="true" />
            Add platform
          </button>
        }
      />

      {platforms === null && !error && <PlatformSkeleton />}

      {platforms === null && error && (
        <ErrorPanel
          title="平台列表加载失败"
          message={error}
          onRetry={onRetry}
        />
      )}

      {platforms !== null && (
        <>
          {error && (
            <InlineWarning onRetry={onRetry}>
              平台列表刷新失败，当前显示上一次的结果。
            </InlineWarning>
          )}

          {platforms.length === 0 ? (
            <div className="panel">
              <EmptyState
                icon={<Layers size={22} />}
                title="尚未发现平台"
                description="Console 会自动检测本机已安装的平台。你也可以通过 Add platform 手动接入一个带 home 路径的实例。"
                action={
                  <button
                    type="button"
                    className="btn btn--primary"
                    onClick={() => setAddOpen(true)}
                  >
                    <Plus size={15} aria-hidden="true" />
                    Add platform
                  </button>
                }
              />
            </div>
          ) : (
            <div className="platform-groups">
              <section className="platform-group">
                <SectionHeader
                  title="自动检测"
                  subtitle="由 Console 从本机环境扫描发现"
                  action={<span className="chip">{detected.length} 个实例</span>}
                />
                {detected.length > 0 ? (
                  <div className="platform-manage-grid">{detected.map(renderCard)}</div>
                ) : (
                  <div className="platform-group-empty">未检测到内置平台。</div>
                )}
              </section>

              <section className="platform-group">
                <SectionHeader
                  title="手动实例"
                  subtitle="由你提供 home 路径接入的实例"
                  action={<span className="chip">{manual.length} 个实例</span>}
                />
                {manual.length > 0 ? (
                  <div className="platform-manage-grid">{manual.map(renderCard)}</div>
                ) : (
                  <div className="platform-group-empty">
                    <span>尚未手动接入平台实例。</span>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => setAddOpen(true)}
                    >
                      Add platform
                    </button>
                  </div>
                )}
              </section>
            </div>
          )}
        </>
      )}

      <AddPlatformModal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onCreate={onCreate}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除平台实例"
        confirmLabel="删除平台"
        busy={deleteBusy}
        error={deleteError}
        onConfirm={confirmDelete}
        onClose={closeDelete}
      >
        {deleteTarget && (
          <p className="confirm-message">
            确定要删除平台实例「<strong>{deleteTarget.name}</strong>」吗？删除后该实例将不再出现在
            Console 中，也不会出现在发起人选项里。此操作无法撤销。
          </p>
        )}
      </ConfirmDialog>
    </div>
  )
}
