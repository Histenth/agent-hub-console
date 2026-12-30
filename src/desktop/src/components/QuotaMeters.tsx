import type { DesktopPlatformQuota } from '../../../shared/desktop'
import { quotaMeters } from '../mvp-helpers'

export function QuotaMeters({ quota, compact = false }: { quota: DesktopPlatformQuota | null | undefined; compact?: boolean }) {
  const meters = quotaMeters(quota, compact)
  if (!meters.length) return null
  return (
    <div className={'mvp-meter-list' + (compact ? ' is-compact' : '')}>
      {meters.map(meter => (
        <div className={'mvp-meter' + (meter.qualitative ? ' is-qualitative' : '')} key={meter.key} title={meter.title || undefined}>
          <div className="mvp-meter-head"><span>{meter.label}</span><strong>{meter.valueLabel}</strong></div>
          <div className="mvp-meter-track" role="progressbar" aria-label={meter.ariaLabel} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(meter.percent)}>
            <span style={{ width: meter.percent + '%' }} />
          </div>
        </div>
      ))}
    </div>
  )
}
