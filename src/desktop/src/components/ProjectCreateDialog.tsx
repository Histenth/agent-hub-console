import { useState } from 'react'
import { Modal } from './Modal'

interface ProjectCreateDialogProps {
  busy?: boolean
  onCancel: () => void
  onSubmit: (input: { name: string; description: string }) => void
}

export function ProjectCreateDialog({ busy, onCancel, onSubmit }: ProjectCreateDialogProps) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [error, setError] = useState<string | null>(null)

  function submit() {
    const trimmed = name.trim()
    if (!trimmed) {
      setError('项目名称不能为空')
      return
    }
    setError(null)
    onSubmit({ name: trimmed, description: description.trim() })
  }

  return (
    <Modal
      title="新建项目"
      eyebrow="AgentHub 项目"
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>取消</button>
          <button type="submit" form="project-create-form" className="btn btn-primary" disabled={busy || !name.trim()}>
            {busy ? '创建中…' : '创建项目'}
          </button>
        </>
      }
    >
      <form
        id="project-create-form"
        className="form-stack"
        onSubmit={(event) => { event.preventDefault(); submit() }}
      >
        <label className="field">
          <span>项目名称</span>
          <input
            autoFocus
            value={name}
            onChange={(event) => { setName(event.target.value); if (error) setError(null) }}
            placeholder="例如：内容运营工作台"
            maxLength={80}
            disabled={busy}
          />
        </label>
        <label className="field">
          <span>项目目标 <em>可选</em></span>
          <textarea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="这个项目要持续完成什么，主 Agent 负责什么。"
            rows={4}
            maxLength={2000}
            disabled={busy}
          />
        </label>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
        <p className="muted-note">项目会写入 AgentHub 项目库；创建后自动切换，并先配置平台连接和平台编组。</p>
      </form>
    </Modal>
  )
}
