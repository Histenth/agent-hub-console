import type { ReactNode } from "react"
import { CircleAlert } from "lucide-react"
import type { DesktopConversationModel, DesktopConversationModelOptionsResult } from "../../../shared/desktop"
import { AgentSelect, type AgentSelectOption } from "./AgentSelect"

interface Props {
  ariaPrefix: string
  catalog?: DesktopConversationModelOptionsResult | null
  draft: DesktopConversationModel
  loading?: boolean
  error?: string | null
  disabled?: boolean
  onChangeModel: (value: string) => void
  onChangeEffort: (value: string) => void
  onRetry?: () => void
  extra?: ReactNode
}

/** Model/effort controls shared by the project role card and the conversation team dialog. */
export function AgentModelFields({ ariaPrefix, catalog, draft, loading, error, disabled, onChangeModel, onChangeEffort, onRetry, extra }: Props) {
  const draftModelMissing = Boolean(draft.model && catalog && !(catalog.models || []).some(option => option.value === draft.model))
  const draftEffortMissing = Boolean(draft.effort && catalog && !(catalog.efforts || []).some(option => option.value === draft.effort))
  const modelOptions: AgentSelectOption[] = [
    { value: "", label: "沿用平台" },
    ...(draftModelMissing ? [{ value: draft.model || "", label: "已失效：" + (draft.modelLabel || draft.model), disabled: true }] : []),
    ...(catalog?.models || []).map(option => ({ value: option.value, label: option.label, disabled: option.disabled })),
  ]
  const effortOptions: AgentSelectOption[] = [
    { value: "", label: "沿用模型" },
    ...(draftEffortMissing ? [{ value: draft.effort || "", label: "已失效：" + (draft.effortLabel || draft.effort), disabled: true }] : []),
    ...(catalog?.efforts || []).map(option => ({ value: option.value, label: option.label })),
  ]
  return <div className="agent-model-fields">
    {error ? <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>{error}</span></div> : null}
    {loading && !catalog ? <span className="mvp-muted">读取模型目录…</span> : catalog ? (
      <>
        <div className="agent-model-selects">
          {draftModelMissing ? <div className="mvp-notice mvp-notice--warn" role="status">已保存的模型“{draft.modelLabel || draft.model}”不在当前平台目录中；请选择新模型，或选择“沿用平台”后应用以清除失效保存。</div> : null}
          <div className="agent-model-field">
            <span className="agent-model-label">模型</span>
            <AgentSelect value={draft.model || ""} options={modelOptions} onChange={onChangeModel} ariaLabel={ariaPrefix + " 模型"} disabled={disabled} />
          </div>
          {draftEffortMissing ? <div className="mvp-notice mvp-notice--warn" role="status">已保存的推理强度“{draft.effortLabel || draft.effort}”不在当前模型选项中。{((catalog.efforts || []).length) ? "请重新选择，或选择“沿用模型”。" : "请清除该强度后再应用。"}</div> : null}
          {draftEffortMissing && !(catalog.efforts || []).length ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => onChangeEffort("")}>清除失效推理强度</button> : null}
          {(catalog.efforts || []).length ? (
            <div className="agent-model-field">
              <span className="agent-model-label">推理强度</span>
              <AgentSelect value={draft.effort || ""} options={effortOptions} onChange={onChangeEffort} ariaLabel={ariaPrefix + " 推理强度"} disabled={disabled} />
            </div>
          ) : (
            <div className="agent-model-field">
              <span className="agent-model-label">推理强度</span>
              <span className="agent-select">
                <button type="button" className="agent-select-trigger" disabled>平台不提供</button>
              </span>
            </div>
          )}
        </div>
        {extra}
      </>
    ) : (
      <div className="agent-model-empty">
        <span className="mvp-muted">尚未读取模型目录</span>
        {onRetry ? <button type="button" className="btn btn-ghost btn-sm" onClick={onRetry} disabled={disabled || loading}>读取模型目录</button> : null}
      </div>
    )}
  </div>
}
