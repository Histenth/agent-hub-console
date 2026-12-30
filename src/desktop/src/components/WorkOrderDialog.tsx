import { useMemo, useState } from 'react'
import type { DesktopTask, DesktopWorkOrderInput } from '../../../shared/desktop'
import { roleLabel } from '../display'
import { Modal } from './Modal'

interface WorkOrderDialogProps {
  task: DesktopTask
  busy?: boolean
  onCancel: () => void
  onSubmit: (input: DesktopWorkOrderInput) => void
}

export function WorkOrderDialog({ task, busy, onCancel, onSubmit }: WorkOrderDialogProps) {
  const targets = useMemo(() => task.panes.filter(pane => Boolean(pane.windowId)), [task.panes])
  const defaultTarget = targets.find(pane => pane.role === 'worker')?.id ?? targets.find(pane => pane.role === 'main')?.id ?? ''
  const [title, setTitle] = useState('')
  const [paneId, setPaneId] = useState(defaultTarget)
  const [brief, setBrief] = useState('')
  const [acceptance, setAcceptance] = useState('')

  return (
    <Modal
      title="新建工作单"
      eyebrow="Work order"
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !title.trim()}
            onClick={() => onSubmit({
              title: title.trim(),
              brief: brief.trim(),
              acceptance: acceptance.trim(),
              paneId: paneId || null,
            })}
          >
            {busy ? '保存中…' : '登记工作单'}
          </button>
        </>
      }
    >
      <div className="form-stack">
        <label className="field">
          <span>工作单标题</span>
          <input
            autoFocus
            value={title}
            onChange={event => setTitle(event.target.value)}
            placeholder="例如：补齐竞品价格表来源链接"
            maxLength={180}
          />
        </label>
        <label className="field">
          <span>目标窗格 <em>可选</em></span>
          <select value={paneId} onChange={event => setPaneId(event.target.value)}>
            <option value="">暂不指派</option>
            {targets.map(pane => (
              <option key={pane.id} value={pane.id}>
                {pane.platformName || pane.platformId} · {roleLabel(pane.role)} · {pane.title}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>工作内容 <em>可选</em></span>
          <textarea
            value={brief}
            onChange={event => setBrief(event.target.value)}
            rows={4}
            placeholder="写清楚要做什么、涉及哪些文件或范围、有哪些限制。"
          />
        </label>
        <label className="field">
          <span>验收标准 <em>可选</em></span>
          <textarea
            value={acceptance}
            onChange={event => setAcceptance(event.target.value)}
            rows={3}
            placeholder="例如：3 列表格、来源可打开、不修改其他段落。"
          />
        </label>
        <p className="form-hint">
          工作单先登记到任务账本，状态默认是「待派发」。后续接入主 Agent 的派发与平台控制后，它会自动送到目标窗格。
        </p>
      </div>
    </Modal>
  )
}
