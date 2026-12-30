import { useState } from 'react'
import { Modal } from './Modal'

interface UsageDialogProps {
  busy?: boolean
  onCancel: () => void
  onSubmit: (input: { tokens: number | null; cost: number | null; currency: string | null; note: string }) => void
}

function toNumber(value: string): number | null {
  if (!value.trim()) return null
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

export function UsageDialog({ busy, onCancel, onSubmit }: UsageDialogProps) {
  const [tokens, setTokens] = useState('')
  const [cost, setCost] = useState('')
  const [currency, setCurrency] = useState('USD')
  const [note, setNote] = useState('')

  return (
    <Modal
      title="记录用量"
      eyebrow="Usage"
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || (!tokens.trim() && !cost.trim())}
            onClick={() => onSubmit({
              tokens: toNumber(tokens),
              cost: toNumber(cost),
              currency: currency || null,
              note: note.trim(),
            })}
          >
            {busy ? '记录中…' : '记录用量'}
          </button>
        </>
      }
    >
      <div className="form-stack">
        <div className="budget-fields">
          <label className="field">
            <span>Tokens</span>
            <input type="number" min="0" step="100" value={tokens} onChange={event => setTokens(event.target.value)} placeholder="例如 4200" />
          </label>
          <label className="field">
            <span>费用</span>
            <input type="number" min="0" step="0.001" value={cost} onChange={event => setCost(event.target.value)} placeholder="例如 0.12" />
          </label>
          <label className="field field--currency">
            <span>币种</span>
            <select value={currency} onChange={event => setCurrency(event.target.value)}>
              <option value="USD">USD</option>
              <option value="CNY">CNY</option>
            </select>
          </label>
        </div>
        <label className="field">
          <span>说明 <em>可选</em></span>
          <textarea value={note} onChange={event => setNote(event.target.value)} rows={3} placeholder="来自哪个平台/哪一步；后续 API 接入后会自动记录。" />
        </label>
        <p className="form-hint">
          当前先支持手动补录平台显示的消耗；后续接入平台或 API 用量事件后会自动汇总到预算进度。
        </p>
      </div>
    </Modal>
  )
}
