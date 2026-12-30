import { useLayoutEffect, useRef, type ReactNode } from "react"
import { X } from "lucide-react"

interface Props {
  title: string
  children: ReactNode
  workspace?: boolean
  busy?: boolean
  onClose: () => void
}

export function MvpDialog({ title, children, workspace, busy, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    if (!workspace) element.querySelector("input")?.focus()
    return () => element.close()
  }, [workspace])

  return (
    <dialog ref={dialog} className="mvp-modal-backdrop" aria-label={title}
      onCancel={event => { event.preventDefault(); if (!busy) onClose() }}
      onClick={event => { if (event.target === event.currentTarget && !busy) onClose() }}>
      <div className={"mvp-modal" + (workspace ? " mvp-modal--workspace" : "")}>
        <header className="mvp-modal-topbar">
          <h2>{title}</h2>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} disabled={busy} aria-label={"关闭" + title}><X size={16} aria-hidden="true" /></button>
        </header>
        {workspace ? <div className="mvp-modal-content">{children}</div> : children}
      </div>
    </dialog>
  )
}
