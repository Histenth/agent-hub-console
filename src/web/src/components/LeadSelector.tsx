import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { AlertCircle, AlertTriangle, ChevronDown } from 'lucide-react'
import type { PlatformInfo } from '../../../shared/types'
import { getErrorMessage } from '../utils/format'
import { adapterLabel, leadCandidates } from '../utils/platform'
import { Spinner } from './ui'

interface LeadSelectorProps {
  platforms: PlatformInfo[] | null
  lead: string | null
  onSave: (lead: string | null) => Promise<void>
  label?: string
  hint?: ReactNode
  disabled?: boolean
}

/**
 * Shared lead control used by the top bar, overview and projects page.
 * Options are derived exclusively from installed + enabled + canLead platforms.
 */
export function LeadSelector({
  platforms,
  lead,
  onSave,
  label = '发起人',
  hint,
  disabled = false,
}: LeadSelectorProps) {
  const selectId = useId()
  const warningId = useId()
  const errorId = useId()
  const hintId = useId()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const candidates = useMemo(() => leadCandidates(platforms), [platforms])
  const current = lead ? platforms?.find((platform) => platform.id === lead) : undefined

  let unavailableReason: string | null = null
  if (platforms !== null && lead) {
    if (!current) unavailableReason = '平台已不存在'
    else if (!current.installed) unavailableReason = '未安装'
    else if (!current.enabled) unavailableReason = '已停用'
    else if (!current.canLead) unavailableReason = '不支持发起'
  }
  const unavailable = unavailableReason !== null
  const selectedValue = unavailable ? '' : (lead ?? '')
  const hintText =
    hint ?? (platforms !== null && candidates.length === 0 ? '没有已安装、已启用且支持发起的平台。' : null)
  const describedBy =
    [
      unavailable ? warningId : null,
      error ? errorId : null,
      hintText ? hintId : null,
    ]
      .filter(Boolean)
      .join(' ') || undefined

  useEffect(() => {
    setError(null)
  }, [lead])

  const saveLead = async (nextLead: string | null) => {
    setSaving(true)
    setError(null)
    try {
      await onSave(nextLead)
    } catch (saveError) {
      setError(getErrorMessage(saveError))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="lead-selector">
      <label className="field-label" htmlFor={selectId}>
        {label}
      </label>
      <div className="select-shell">
        <select
          id={selectId}
          className="select"
          value={selectedValue}
          onChange={(event) => void saveLead(event.target.value || null)}
          disabled={disabled || saving || platforms === null}
          aria-busy={saving || undefined}
          aria-describedby={describedBy}
        >
          <option value="">未选择发起人</option>
          {candidates.map((platform) => (
            <option key={platform.id} value={platform.id}>
              {platform.name} · {adapterLabel(platform.adapter)}
            </option>
          ))}
        </select>
        <span className="select-shell__icon" aria-hidden="true">
          {saving ? <Spinner /> : <ChevronDown size={15} />}
        </span>
      </div>
      {unavailable && (
        <div className="field-warning" id={warningId}>
          <AlertTriangle size={13} aria-hidden="true" />
          <span aria-live="polite">
            当前发起人「{current?.name ?? lead}」不可用（{unavailableReason}），请重新选择。
          </span>
          <button
            type="button"
            className="link-btn field-warning__action"
            onClick={() => void saveLead(null)}
            disabled={saving}
          >
            清除
          </button>
        </div>
      )}
      {error && (
        <p className="field-error" id={errorId} role="alert">
          <AlertCircle size={13} aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}
      {hintText && (
        <p className="field-hint" id={hintId}>
          {hintText}
        </p>
      )}
    </div>
  )
}
