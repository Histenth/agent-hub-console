import type { CSSProperties, ReactNode } from 'react'
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react'

interface PageHeaderProps {
  eyebrow: string
  title: string
  description?: ReactNode
  actions?: ReactNode
}

export function PageHeader({ eyebrow, title, description, actions }: PageHeaderProps) {
  return (
    <header className="page-head">
      <div className="page-head__text">
        <p className="eyebrow">{eyebrow}</p>
        <h1 className="page-title">{title}</h1>
        {description && <p className="page-subtitle">{description}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  )
}

interface SectionHeaderProps {
  title: string
  subtitle?: ReactNode
  action?: ReactNode
}

export function SectionHeader({ title, subtitle, action }: SectionHeaderProps) {
  return (
    <div className="section-head">
      <div className="section-head__text">
        <h2 className="section-title">{title}</h2>
        {subtitle && <p className="section-subtitle">{subtitle}</p>}
      </div>
      {action && <div className="section-action">{action}</div>}
    </div>
  )
}

interface EmptyStateProps {
  icon: ReactNode
  title: string
  description?: ReactNode
  action?: ReactNode
  compact?: boolean
}

export function EmptyState({ icon, title, description, action, compact = false }: EmptyStateProps) {
  return (
    <div className={`empty-state${compact ? ' empty-state--compact' : ''}`}>
      <div className="empty-state__icon" aria-hidden="true">
        {icon}
      </div>
      <h3>{title}</h3>
      {description && <p>{description}</p>}
      {action && <div className="empty-state__action">{action}</div>}
    </div>
  )
}

interface ErrorPanelProps {
  title?: string
  message: string
  onRetry?: () => void | Promise<void>
  retryLabel?: string
  compact?: boolean
}

export function ErrorPanel({
  title = '加载失败',
  message,
  onRetry,
  retryLabel = '重试',
  compact = false,
}: ErrorPanelProps) {
  return (
    <div className={`error-panel${compact ? ' error-panel--compact' : ''}`} role="alert">
      <AlertTriangle size={17} className="error-panel__icon" aria-hidden="true" />
      <div className="error-panel__content">
        <h3>{title}</h3>
        <p>{message}</p>
        {onRetry && (
          <div className="error-panel__actions">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => void onRetry()}
            >
              <RefreshCw size={13} aria-hidden="true" />
              {retryLabel}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

interface InlineWarningProps {
  children: ReactNode
  onRetry?: () => void | Promise<void>
  retryLabel?: string
}

export function InlineWarning({ children, onRetry, retryLabel = '重试' }: InlineWarningProps) {
  return (
    <div className="warning-banner" role="status">
      <AlertTriangle size={14} className="warning-banner__icon" aria-hidden="true" />
      <span className="warning-banner__text">{children}</span>
      {onRetry && (
        <button
          type="button"
          className="link-btn warning-banner__action"
          onClick={() => void onRetry()}
        >
          {retryLabel}
        </button>
      )}
    </div>
  )
}

interface SkeletonProps {
  width?: string | number
  height?: number
  className?: string
}

export function Skeleton({ width, height = 12, className = '' }: SkeletonProps) {
  const style: CSSProperties = { width, height }
  return <span className={`skeleton${className ? ` ${className}` : ''}`} style={style} aria-hidden="true" />
}

interface SpinnerProps {
  size?: number
  className?: string
}

export function Spinner({ size = 14, className = '' }: SpinnerProps) {
  return <Loader2 size={size} className={`spin${className ? ` ${className}` : ''}`} aria-hidden="true" />
}
