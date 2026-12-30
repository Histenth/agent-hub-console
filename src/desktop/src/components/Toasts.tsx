import { CheckCircle2, CircleAlert, Info, X } from 'lucide-react'
import type { DesktopToast, ToastTone } from '../useToasts'

interface ToastsProps {
  toasts: DesktopToast[]
  onDismiss: (id: number) => void
  placement?: 'dock' | 'sidebar' | 'screen'
}

const ICONS: Record<ToastTone, typeof Info> = {
  error: CircleAlert,
  info: Info,
  success: CheckCircle2,
}

export function Toasts({ toasts, onDismiss, placement = 'dock' }: ToastsProps) {
  if (toasts.length === 0) return null
  return (
    <section className={`toast-viewport toast-viewport--${placement}`} aria-label="通知">
      {toasts.map(toast => {
        const Icon = ICONS[toast.tone]
        return (
          <div
            key={toast.id}
            className={`toast toast--${toast.tone}`}
            role={toast.tone === 'error' ? 'alert' : 'status'}
          >
            <Icon size={16} className="toast-icon" aria-hidden="true" />
            <p className="toast-message">{toast.message}</p>
            <button
              type="button"
              className="toast-close"
              onClick={() => onDismiss(toast.id)}
              aria-label="关闭通知"
              title="关闭通知"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        )
      })}
    </section>
  )
}
