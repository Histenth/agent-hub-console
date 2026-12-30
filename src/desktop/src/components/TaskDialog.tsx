import { useState } from 'react'
import type { DesktopTask, DesktopTaskBudget, DesktopTaskStatus } from '../../../shared/desktop'
import { TASK_STATUSES } from '../taskMeta'
import { Modal } from './Modal'

interface TaskDialogProps {
  mode: 'create' | 'edit'
  task?: DesktopTask | null
  busy?: boolean
  onCancel: () => void
  onSubmit: (input: { title: string; note: string; status?: DesktopTaskStatus; budget?: DesktopTaskBudget }) => void
}

export function TaskDialog({ mode, task, busy, onCancel, onSubmit }: TaskDialogProps) {
  const [title, setTitle] = useState(task?.title ?? '')
  const [note, setNote] = useState(task?.note ?? '')
  const [status, setStatus] = useState<DesktopTaskStatus>(task?.status ?? 'todo')
  const [tokenBudget, setTokenBudget] = useState(task?.budget?.tokens != null ? String(task.budget.tokens) : '')
  const [costBudget, setCostBudget] = useState(task?.budget?.cost != null ? String(task.budget.cost) : '')
  const [currency, setCurrency] = useState(task?.budget?.currency ?? 'USD')
  const creating = mode === 'create'

  return (
    <Modal
      title={creating ? '开始一个新任务' : '编辑任务'}
      eyebrow={creating ? 'New task' : 'Task details'}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button type="submit" form="task-dialog-form" className="btn btn-primary" disabled={busy}>
            {busy ? '保存中…' : creating ? '创建任务' : '保存'}
          </button>
        </>
      }
    >
      <form
        id="task-dialog-form"
        className="form-stack"
        onSubmit={(event) => {
          event.preventDefault()
          if (!title.trim()) return
          onSubmit({
            title: title.trim(),
            note: note.trim(),
            status: creating ? undefined : status,
            budget: {
              tokens: tokenBudget.trim() && Number.isFinite(Number(tokenBudget)) ? Math.max(0, Number(tokenBudget)) : null,
              cost: costBudget.trim() && Number.isFinite(Number(costBudget)) ? Math.max(0, Number(costBudget)) : null,
              currency: tokenBudget.trim() || costBudget.trim() ? currency : null,
            },
          })
        }}
      >
        <label className="field">
          <span>任务名称</span>
          <input
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="例如：整理 12 月产品反馈"
            maxLength={120}
          />
        </label>
        <label className="field">
          <span>任务说明 <em>可选</em></span>
          <textarea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="写下目标、验收标准，或贴入主 Agent 已经给出的计划。"
            rows={5}
          />
        </label>
        {!creating ? (
          <label className="field">
            <span>任务状态</span>
            <select value={status} onChange={(event) => setStatus(event.target.value as DesktopTaskStatus)}>
              {TASK_STATUSES.map(item => (
                <option key={item.value} value={item.value}>{item.label}</option>
              ))}
            </select>
          </label>
        ) : null}
        <div className="budget-fields">
          <label className="field">
            <span>Token 上限 <em>可选</em></span>
            <input type="number" min="0" step="100" value={tokenBudget} onChange={event => setTokenBudget(event.target.value)} placeholder="例如 200000" />
          </label>
          <label className="field">
            <span>费用上限 <em>可选</em></span>
            <input type="number" min="0" step="0.01" value={costBudget} onChange={event => setCostBudget(event.target.value)} placeholder="例如 5" />
          </label>
          <label className="field field--currency">
            <span>币种</span>
            <select value={currency} onChange={event => setCurrency(event.target.value)}>
              <option value="USD">USD</option>
              <option value="CNY">CNY</option>
            </select>
          </label>
        </div>
      </form>
    </Modal>
  )
}
