import type { CSSProperties } from 'react'
import { platformAccent, platformGlyph } from '../utils/platform'

export type PlatformBadgeSize = 'sm' | 'md' | 'lg'

interface PlatformBadgeProps {
  adapter?: string | null
  name: string
  size?: PlatformBadgeSize
}

/** Programmatic letter badge; no image assets or remote URLs. */
export function PlatformBadge({ adapter, name, size = 'md' }: PlatformBadgeProps) {
  const accent = platformAccent(adapter, name)
  return (
    <span
      className={`platform-badge platform-badge--${size}`}
      style={{ '--accent': accent } as CSSProperties}
      aria-hidden="true"
    >
      {platformGlyph(adapter, name)}
    </span>
  )
}
