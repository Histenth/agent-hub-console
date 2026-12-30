import { useState } from 'react'
import type { DesktopTask } from '../../../shared/desktop'
import { roleLabel } from '../display'
import { Modal } from './Modal'

interface OutputDialogProps {
  task: DesktopTask
  busy?: boolean
  onCancel: () => void
  onSubmit: (text: string, paneId: string | null) => void
}

export function OutputDialog({ task, busy, onCancel, onSubmit }: OutputDialogProps) {
  const [text, setText] = useState('')
  const [paneId, setPaneId] = useState('')
  const filledPanes = task.panes.filter(pane => pane.windowId)

  return (
    <Modal
      title="记录一条产出"
      eyebrow="Output"
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !text.trim()}
            onClick={() => onSubmit(text.trim(), paneId || null)}
          >
            {busy ? '记录中…' : '记录产出'}
          </button>
        </>
      }
    >
      <div className="form-stack">
        <label className="field">
          <span>产出了什么</span>
          <textarea
            autoFocus
            value={text}
            onChange={event => setText(event.target.value)}
            rows={5}
            placeholder="例如：生成 12 月复盘报告 v2，并写入 outputs/2026-12-review.md"
          />
        </label>
        <label className="field">
          <span>来源 <em>可选</em></span>
          <select value={paneId} onChange={event => setPaneId(event.target.value)}>
            <option value="">人工记录</option>
            {filledPanes.map(pane => (
              <option key={pane.id} value={pane.id}>
                {pane.platformName || pane.platformId} · {roleLabel(pane.role)}
              </option>
            ))}
          </select>
        </label>
        <p className="form-hint">
          后续接入主/子 Agent 的自动产出后，这一栏会由事件流自动填充；现在可以先将真实产物补录到任务时间线。
        </p>
      </div>
    </Modal>
  )
}
