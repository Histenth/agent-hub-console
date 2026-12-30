import type { ReactNode } from "react"
import { Bot, Boxes, CodeXml, MessagesSquare, Waves } from "lucide-react"
import type { DesktopPlatformId, DesktopPlatformQuota } from "../../../shared/desktop"
import type { DesktopPlatformInfo } from "../../../shared/platforms"
import { resolvePlatform } from "../platform"
import { effectiveWorkers, quotaMeters, quotaStatusText, type RoleDraft } from "../mvp-helpers"

const icons = { dsh: Waves, codex: CodeXml, workbuddy: Boxes, doubao: MessagesSquare, other: Bot, unknown: Bot }
export const DSH_WORKER_NOTE = "子任务使用独立会话，不继承上下文。可读写工作区，需临时授权的操作会被拒绝。"

export function AgentIdentity({ id, iconDataUrl }: { id: DesktopPlatformId; iconDataUrl?: string | null }) {
  const { label, tone } = resolvePlatform(id)
  const Icon = icons[tone]
  return <span className={"agent-identity agent-identity--" + tone}>
    <span className={"agent-icon" + (iconDataUrl ? " has-image" : "")}>
      {iconDataUrl ? <img src={iconDataUrl} alt="" draggable={false} /> : <Icon size={20} strokeWidth={1.9} aria-hidden="true" />}
    </span>
    {label}
  </span>
}

function balanceTone(label: string, visualStatus: string) {
  if (label === "低" || label === "耗尽" || label === "读取失败") return "critical"
  if (label === "偏低") return "low"
  if (label === "较充足") return "moderate"
  if (label === "充足") return "ok"
  if (label === "待核实") return "stale"
  if (label === "未配置" || label === "尚未读取" || label === "未知" || label === "未填写" || label === "读取中") return "unknown"
  return visualStatus === "error" ? "critical" : visualStatus
}

function inlineQuota(quota: DesktopPlatformQuota | null | undefined, loading: boolean) {
  const visualStatus = quota?.stale && quota.status !== "error" && quota.mode !== "unknown" ? "stale" : (quota?.status || "unknown")
  if (!quota) {
    const status = loading ? "读取中" : "未知"
    return { tone: balanceTone(status, "unknown"), value: "", status }
  }
  if (quota.mode === "unknown") {
    const status = "未配置"
    return { tone: balanceTone(status, visualStatus), value: "", status }
  }
  if (quota.status === "error") {
    const status = "读取失败"
    return { tone: balanceTone(status, "error"), value: "", status }
  }
  const meters = quotaMeters(quota, true)
  const value = meters.length ? meters.map(meter => meter.valueLabel.replace(/^剩余\s*/, "")).join(" / ") : ""
  const status = quotaStatusText(quota, loading)
  return { tone: balanceTone(status, visualStatus), value, status }
}

interface Props {
  platforms: DesktopPlatformInfo[]
  draft: RoleDraft
  disabled: boolean
  /** Keep the main agent fixed (e.g. inside an existing conversation). */
  mainLocked?: boolean
  onChange: (next: RoleDraft, message: string) => void
  /** Inline balance display in the platform cell; omitted for callers that only need roles. */
  quotas?: DesktopPlatformQuota[]
  quotaLoading?: boolean
  showBalance?: boolean
  onOpenQuota?: (platformId: DesktopPlatformId) => void
  /** Adds a shared model-parameter column rendered by the caller for each platform. */
  modelColumn?: boolean
  renderModel?: (platform: DesktopPlatformInfo, role: "main" | "worker" | "none") => ReactNode
  /** Adds a dedicated native-session column for the conversation team dialog. */
  sessionColumn?: boolean
  renderSession?: (platform: DesktopPlatformInfo, role: "main" | "worker" | "none") => ReactNode
}

export function AgentRoles({ platforms, draft, disabled, mainLocked, onChange, quotas, quotaLoading, showBalance, onOpenQuota, modelColumn, renderModel, sessionColumn, renderSession }: Props) {
  const mainInfo = platforms.find(platform => platform.platformId === draft.main)
  const canDispatch = !mainInfo || mainInfo.roleCapabilities?.dispatch !== false
  const workers = canDispatch ? effectiveWorkers(draft) : []
  function changeMain(id: DesktopPlatformId) {
    const previous = draft.main
    const target = platforms.find(platform => platform.platformId === id)
    const nextCanDispatch = !target || target.roleCapabilities?.dispatch !== false
    const changes = [resolvePlatform(id).label + " 已设为主 Agent"]
    if (workers.includes(id)) changes.push("它的子角色暂时停用")
    if (previous && draft.workers.includes(previous)) changes.push(resolvePlatform(previous).label + " 已恢复为子 Agent")
    if (!nextCanDispatch) changes.push("它不通过 AgentHub 自动派发子 Agent")
    onChange({ ...draft, main: id, workers: nextCanDispatch ? draft.workers : [] }, changes.join("，") + "。")
  }

  function toggleWorker(id: DesktopPlatformId) {
    if (!canDispatch) return
    const next = workers.includes(id) ? draft.workers.filter(worker => worker !== id) : [...draft.workers, id]
    onChange({ ...draft, workers: next }, "")
  }

  return (
    <div className="agent-role-scroll">
      <table className={"agent-roles" + (modelColumn ? " agent-roles--models" : "") + (sessionColumn ? " agent-roles--sessions" : "")} aria-label="分配主 Agent 和子 Agent">
        <thead><tr>
          <th scope="col">平台</th>
          <th scope="col">主 Agent</th>
          <th scope="col">子 Agent</th>
          {modelColumn ? <th scope="col">模型参数</th> : null}
          {sessionColumn ? <th scope="col">原生会话</th> : null}
        </tr></thead>
        <tbody>
          {platforms.map(platform => {
            const { platformId: id, roleCapabilities: roles, installed } = platform
            const main = draft.main === id
            const worker = workers.includes(id)
            const name = resolvePlatform(id).label
            const mainReason = !installed ? "未安装" : !roles?.main ? "仅可作子 Agent" : ""
            const mainLockedReason = mainLocked ? (main ? "主 Agent 在创建对话后固定" : "主 Agent 不能在当前对话中更换") : mainReason
            const workerReason = !installed ? "未安装" : !roles?.worker ? "仅可作主 Agent" : main ? "主 Agent 不能同时作为子 Agent" : !canDispatch ? "当前主 Agent 不通过 AgentHub 自动派发子 Agent" : ""
            const workerNote = id === "dsh" && installed && canDispatch ? DSH_WORKER_NOTE : ""
            const quota = quotas?.find(item => item.platformId === id) || null
            const balance = showBalance && installed ? inlineQuota(quota, Boolean(quotaLoading)) : null
            const quotaTitle = quota ? [quota.summary, quota.plan ? "套餐：" + quota.plan : "", quota.stale ? "数据待核实" : "", quota.error ? "错误：" + quota.error : ""].filter(Boolean).join(" · ") : "尚未读取余额"
            const balanceContent = balance ? <>
              <span className="agent-balance-value">{balance.value || balance.status}</span>
              {balance.value ? <span className="agent-balance-status">{balance.status}</span> : null}
            </> : null
            return <tr key={id} className={(main ? "is-main" : worker ? "is-worker" : "") + (main || worker ? " has-role" : "")}>
              <th scope="row">
                <div className="agent-role-platform">
                  <AgentIdentity id={id} iconDataUrl={platform.iconDataUrl} />
                  {balance ? (
                    onOpenQuota ? <button type="button" className={"agent-balance agent-balance--" + balance.tone} title={quotaTitle} aria-label={name + " 余额：" + (balance.value || balance.status) + "，打开余额详情和设置"} onClick={() => onOpenQuota(id)}>{balanceContent}</button>
                      : <span className={"agent-balance agent-balance--" + balance.tone} title={quotaTitle}>{balanceContent}</span>
                  ) : null}
                </div>
              </th>
              <td>
                <label className={"role-choice" + (main ? " is-selected" : "")} title={mainLockedReason || undefined}>
                  <input type="radio" name="mainAgent" checked={main} disabled={disabled || mainLocked || Boolean(mainReason)}
                    aria-label={name + " 主 Agent"} onChange={() => changeMain(id)} />
                </label>
              </td>
              <td>
                <label className={"role-choice" + (worker ? " is-selected" : "")} title={[workerReason, workerNote].filter(Boolean).join("。") || undefined}>
                  <input type="checkbox" checked={worker} disabled={disabled || !canDispatch || Boolean(workerReason && !worker)}
                    aria-label={name + " 子 Agent"} aria-description={workerNote || undefined} onChange={() => toggleWorker(id)} />
                </label>
              </td>
              {modelColumn ? <td className="agent-role-model">{renderModel ? renderModel(platform, main ? "main" : worker ? "worker" : "none") : null}</td> : null}
              {sessionColumn ? <td className="agent-role-session">{renderSession ? renderSession(platform, main ? "main" : worker ? "worker" : "none") : null}</td> : null}
            </tr>
          })}
        </tbody>
      </table>
    </div>
  )
}
