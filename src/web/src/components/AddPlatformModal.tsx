import { useEffect, useId, useState, type FormEvent } from 'react'
import { AlertCircle, Plus } from 'lucide-react'
import type { PlatformAdapter, PlatformCreateInput } from '../../../shared/types'
import { getErrorMessage } from '../utils/format'
import { Modal } from './Modal'
import { PlatformBadge } from './PlatformBadge'
import { Spinner } from './ui'

interface AdapterOption {
  value: PlatformAdapter
  name: string
  hint: string
}

const ADAPTER_OPTIONS: AdapterOption[] = [
  {
    value: 'codex',
    name: 'Codex',
    hint: '读取 Codex home 下的 rollout 会话记录',
  },
  {
    value: 'workbuddy',
    name: 'WorkBuddy',
    hint: '读取 WorkBuddy home 下的会话记录',
  },
  {
    value: 'dsh',
    name: 'DSH',
    hint: '通过 AgentHub journal 读取 DSH 会话',
  },
]

interface AddPlatformModalProps {
  open: boolean
  onClose: () => void
  onCreate: (input: PlatformCreateInput) => Promise<void>
}

interface FieldErrors {
  adapter?: string
  home?: string
}

export function AddPlatformModal({ open, onClose, onCreate }: AddPlatformModalProps) {
  const nameId = useId()
  const nameHintId = useId()
  const homeId = useId()
  const homeHintId = useId()
  const homeErrorId = useId()
  const adapterErrorId = useId()

  const [name, setName] = useState('')
  const [adapter, setAdapter] = useState<PlatformAdapter | null>(null)
  const [home, setHome] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})

  useEffect(() => {
    if (!open) return
    setName('')
    setAdapter(null)
    setHome('')
    setSubmitting(false)
    setFormError(null)
    setFieldErrors({})
  }, [open])

  const chooseAdapter = (value: PlatformAdapter) => {
    setAdapter(value)
    setFormError(null)
    setFieldErrors((previous) => ({ ...previous, adapter: undefined }))
  }

  const changeHome = (value: string) => {
    setHome(value)
    setFormError(null)
    setFieldErrors((previous) => ({ ...previous, home: undefined }))
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting) return

    const trimmedName = name.trim()
    const trimmedHome = home.trim()
    const selectedAdapter = adapter
    const nextErrors: FieldErrors = {}
    if (!selectedAdapter) nextErrors.adapter = '请选择一个适配器。'
    if (!trimmedHome) nextErrors.home = '请填写 home 路径。'
    setFieldErrors(nextErrors)
    setFormError(null)
    if (!selectedAdapter || !trimmedHome) return

    setSubmitting(true)
    try {
      const payload: PlatformCreateInput = { adapter: selectedAdapter, home: trimmedHome }
      if (trimmedName) payload.name = trimmedName
      await onCreate(payload)
      onClose()
    } catch (error) {
      setFormError(getErrorMessage(error))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={open}
      title="Add platform"
      eyebrow="Platforms"
      description="手动接入一个平台实例。Console 将读取该 home 路径下的会话记录。"
      onClose={onClose}
      closeDisabled={submitting}
    >
      <form className="form" onSubmit={(event) => void handleSubmit(event)} noValidate>
        {formError && (
          <div className="form-error" role="alert">
            <AlertCircle size={15} aria-hidden="true" />
            <span>{formError}</span>
          </div>
        )}

        <fieldset
          className="adapter-fieldset"
          aria-describedby={fieldErrors.adapter ? adapterErrorId : undefined}
        >
          <legend className="field-label">
            适配器 <span className="field-flag">必填</span>
          </legend>
          <div className="adapter-grid">
            {ADAPTER_OPTIONS.map((option) => {
              const selected = adapter === option.value
              return (
                <label
                  key={option.value}
                  className={`adapter-option${selected ? ' is-selected' : ''}`}
                >
                  <input
                    type="radio"
                    name="adapter"
                    value={option.value}
                    checked={selected}
                    onChange={() => chooseAdapter(option.value)}
                    disabled={submitting}
                    required
                    data-autofocus={option.value === 'codex' ? true : undefined}
                  />
                  <span className="adapter-option__radio" aria-hidden="true" />
                  <PlatformBadge adapter={option.value} name={option.name} size="md" />
                  <span className="adapter-option__text">
                    <span className="adapter-option__name">{option.name}</span>
                    <span className="adapter-option__hint">{option.hint}</span>
                  </span>
                </label>
              )
            })}
          </div>
          {fieldErrors.adapter && (
            <p className="field-error" id={adapterErrorId} role="alert">
              <AlertCircle size={13} aria-hidden="true" />
              <span>{fieldErrors.adapter}</span>
            </p>
          )}
        </fieldset>

        <div className="field">
          <label className="field-label" htmlFor={nameId}>
            名称 <span className="field-flag field-flag--muted">可选</span>
          </label>
          <input
            id={nameId}
            className="text-input"
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：我的 Codex 工作区"
            autoComplete="off"
            maxLength={80}
            disabled={submitting}
            aria-describedby={nameHintId}
          />
          <p className="field-hint" id={nameHintId}>
            留空时使用适配器的默认显示名称。
          </p>
        </div>

        <div className="field">
          <label className="field-label" htmlFor={homeId}>
            Home 路径 <span className="field-flag">必填</span>
          </label>
          <input
            id={homeId}
            className="text-input text-input--mono"
            type="text"
            value={home}
            onChange={(event) => changeHome(event.target.value)}
            placeholder="例如 C:/agents/codex"
            autoComplete="off"
            spellCheck={false}
            required
            disabled={submitting}
            aria-invalid={fieldErrors.home ? true : undefined}
            aria-describedby={fieldErrors.home ? `${homeHintId} ${homeErrorId}` : homeHintId}
          />
          <p className="field-hint" id={homeHintId}>
            必填。Console 只扫描该目录下的会话记录，不会修改平台数据，也不会把内容上传到别处。
          </p>
          {fieldErrors.home && (
            <p className="field-error" id={homeErrorId} role="alert">
              <AlertCircle size={13} aria-hidden="true" />
              <span>{fieldErrors.home}</span>
            </p>
          )}
        </div>

        <div className="modal-actions">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => {
              if (!submitting) onClose()
            }}
            disabled={submitting}
          >
            取消
          </button>
          <button type="submit" className="btn btn--primary" disabled={submitting}>
            {submitting ? <Spinner size={14} /> : <Plus size={15} aria-hidden="true" />}
            Add platform
          </button>
        </div>
      </form>
    </Modal>
  )
}
