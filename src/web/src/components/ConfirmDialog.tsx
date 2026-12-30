import type { ReactNode } from 'react'
import { AlertCircle, Trash2 } from 'lucide-react'
import { Modal } from './Modal'
import { Spinner } from './ui'

interface ConfirmDialogProps {
  open: boolean
  title: string
  eyebrow?: string
  confirmLabel?: string
  busy?: boolean
  error?: string | null
  onConfirm: () => void | Promise<void>
  onClose: () => void
  children: ReactNode
}

/** Small destructive-action confirmation dialog. Focus starts on Cancel. */
export function ConfirmDialog({
  open,
  title,
  eyebrow = 'Confirm',
  confirmLabel = '确认',
  busy = false,
  error,
  onConfirm,
  onClose,
  children,
}: ConfirmDialogProps) {
  return (
    <Modal
      open={open}
      title={title}
      eyebrow={eyebrow}
      onClose={onClose}
      closeDisabled={busy}
      size="sm"
    >
      <div className="confirm-body">{children}</div>
      {error && (
        <div className="form-error" role="alert">
          <AlertCircle size={15} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
      <div className="modal-actions">
        <button
          type="button"
          className="btn btn--ghost"
          onClick={onClose}
          disabled={busy}
          data-autofocus
        >
          取消
        </button>
        <button
          type="button"
          className="btn btn--danger"
          onClick={() => void onConfirm()}
          disabled={busy}
        >
          {busy ? <Spinner size={14} /> : <Trash2 size={14} aria-hidden="true" />}
          {confirmLabel}
        </button>
      </div>
    </Modal>
  )
}
