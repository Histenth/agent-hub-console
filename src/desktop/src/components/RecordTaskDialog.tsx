import { useState } from 'react'
import type { DesktopSkillOption } from '../../../shared/desktop'
import { Modal } from './Modal'

interface RecordTaskDialogProps {
  projectTitle: string
  workspaceTitle: string
  groupName: string
  mainPlatformName: string
  mainSessionId: string | null
  initialTitle: string
  initialDescription: string
  skills: DesktopSkillOption[]
  busy?: boolean
  onCancel: () => void
  onSubmit: (input: { requestId: string; title: string; description: string; skills: string[] }) => void
}

function makeRequestId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch {}
  return 'record-' + Date.now() + '-' + Math.random().toString(36).slice(2)
}

export function RecordTaskDialog({
  projectTitle, workspaceTitle, groupName, mainPlatformName, mainSessionId, initialTitle, initialDescription, skills, busy, onCancel, onSubmit,
}: RecordTaskDialogProps) {
  const [requestId] = useState(makeRequestId)
  const [title, setTitle] = useState(initialTitle)
  const [description, setDescription] = useState(initialDescription)
  const [selectedSkills, setSelectedSkills] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)

  function submit() {
    const trimmed = title.trim()
    if (!trimmed) {
      setError('任务名称不能为空')
      return
    }
    setError(null)
    onSubmit({ requestId, title: trimmed, description: description.trim(), skills: selectedSkills })
  }

  return (
    <Modal
      title="记录为任务"
      eyebrow="项目任务与任务目录"
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>取消</button>
          <button type="submit" form="record-task-form" className="btn btn-primary" disabled={busy || !title.trim()}>
            {busy ? '记录中…' : '记录任务'}
          </button>
        </>
      }
    >
      <form
        id="record-task-form"
        className="form-stack"
        onSubmit={(event) => { event.preventDefault(); submit() }}
      >
        <p className="muted-note">
          把当前工作区的主 Agent 会话记录为项目任务。会生成任务卡和一个唯一工作目录 `tasks/T-xxxx/`，包含 README、TASK、manifest、技能与文档目录。
        </p>
        {!mainSessionId ? (
          <p className="form-warning" role="note">
            当前主 Agent 会话没有稳定会话 ID，本次按“用户确认记录”写入，不会声称已自动识别。自动建卡和准确恢复要等适配器提供稳定会话 ID。
          </p>
        ) : null}
        <dl className="record-task-context">
          <div><dt>项目</dt><dd>{projectTitle}</dd></div>
          <div><dt>当前工作区</dt><dd>{workspaceTitle}</dd></div>
          <div><dt>平台编组</dt><dd>{groupName}</dd></div>
          <div><dt>主 Agent</dt><dd>{mainPlatformName}</dd></div>
        </dl>
        <label className="field">
          <span>任务名称</span>
          <input
            autoFocus
            value={title}
            onChange={(event) => { setTitle(event.target.value); if (error) setError(null) }}
            placeholder="例如：整理 12 月三平台反馈并给出改版建议"
            maxLength={160}
            disabled={busy}
          />
        </label>
        <label className="field">
          <span>任务说明 <em>可选</em></span>
          <textarea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="目标、输入、验收标准或主 Agent 已经给出的计划。"
            rows={5}
            maxLength={8000}
            disabled={busy}
          />
        </label>
        <fieldset className="record-skills">
          <legend>任务技能 <em>可选</em></legend>
          {skills.length > 0 ? (
            <div className="record-skill-options">
              {skills.map(skill => (
                <label key={skill.name} className="record-skill-option">
                  <input
                    type="checkbox"
                    checked={selectedSkills.includes(skill.name)}
                    onChange={(event) => setSelectedSkills(previous => event.target.checked ? [...previous, skill.name] : previous.filter(name => name !== skill.name))}
                    disabled={busy}
                  />
                  <span><strong>{skill.name}</strong>{skill.description ? <small>{skill.description}</small> : null}</span>
                </label>
              ))}
            </div>
          ) : <p className="muted-note">当前公共技能库没有找到技能。主 Agent 后续可从技能库补充。</p>}
          <p className="muted-note">选中的技能会复制到任务目录并记录哈希，运行中不随公共库变更。</p>
        </fieldset>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
        <p className="muted-note">
          记录不会自动派发子 Agent；技能库分发、工作单拆分和清理仍由主 Agent 在后续步骤完成。
        </p>
      </form>
    </Modal>
  )
}
