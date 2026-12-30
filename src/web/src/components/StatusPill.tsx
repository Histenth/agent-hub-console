import type { ReactNode } from 'react'
import type { Tone } from '../utils/platform'

interface StatusPillProps {
  tone: Tone
  children: ReactNode
  dot?: boolean
  size?: 'sm' | 'md'
  title?: string
  className?: string
}

export function StatusPill({
  tone,
  children,
  dot = false,
  size = 'md',
  title,
  className = '',
}: StatusPillProps) {
  return (
    <span
      className={`status-pill status-pill--${tone}${size === 'sm' ? ' status-pill--sm' : ''}${className ? ` ${className}` : ''}`}
      title={title}
    >
      {dot && <span className="status-pill__dot" aria-hidden="true" />}
      <span>{children}</span>
    </span>
  )
}
