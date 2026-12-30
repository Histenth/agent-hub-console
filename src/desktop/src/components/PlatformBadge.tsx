import type { DesktopPlatformId } from '../../../shared/desktop'
import { resolvePlatform } from '../platform'

interface PlatformBadgeProps {
  platformId: DesktopPlatformId | string
  platformName?: string | null
  size?: 'sm' | 'md' | 'lg'
}

export function PlatformBadge({ platformId, platformName, size = 'md' }: PlatformBadgeProps) {
  const platform = resolvePlatform(platformId, platformName)
  return (
    <span
      className={`platform-badge platform-badge--${platform.tone} platform-badge--${size}`}
      title={`平台：${platform.label}`}
    >
      {platform.label}
    </span>
  )
}
