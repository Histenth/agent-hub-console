import { useCallback, useEffect, useMemo, useState } from 'react'
import { Activity, ArrowRight, CircleAlert, Clock, ListChecks, Loader2, PackageOpen, RefreshCw } from 'lucide-react'
import type {
  AgentHubDesktopApi,
  DesktopKnowledgeResult,
  DesktopProjectArtifact,
  DesktopProjectSessionSummary,
  DesktopProjectTask,
  DesktopDispatchRecord,
  DesktopDecisionGate,
  DesktopWorkOrderRecord,
  DesktopProjectSummary,
  DesktopResumeGrant,
} from '../../../shared/desktop'
import { AssistantMarkdown } from './AssistantMarkdown'
import { estimateTaskProgress, TASK_LABELS, TASK_WEIGHTS } from '../mvp-helpers'

interface MvpTaskPanelProps {
  bridge: AgentHubDesktopApi
  projectId: string
  projectTitle: string
  projectRoot: string
  /** Status of the active conversation when the dialog is opened from one. */
  conversationStatus?: string
}

interface ActivityItem { key: string; at: string; actor: string; target: string; summary: string; detail: string; status: string }

const PLATFORM_NAMES: Record<string, string> = { dsh: 'DeepSeek Harness', codex: 'Codex', workbuddy: 'WorkBuddy', doubao: '豆包' }
const DISPATCH_STATUS_LABELS: Record<string, string> = { pending: '发送结果待核实', sent: '平台已接受，等待结果', running: '正在执行', delivered: '已收到最终回复', failed: '失败', uncertain: '结果不明', timedOut: '超时', cancelled: '已取消' }
const ORDER_STATUS_LABELS: Record<string, string> = { open: '待执行', submitted: '待验收', accepted: '已通过', rejected: '已退回' }
const ORDER_STEP_STATUS_LABELS: Record<string, string> = { pending: '待执行', in_progress: '进行中', done: '已完成', blocked: '阻塞' }

function timeLabel(value: string | null | undefined): string {
  if (!value) return '时间未知'
  try { return new Date(value).toLocaleString('zh-CN', { hour12: false }) } catch { return value }
}

function bytesLabel(value: number): string {
  if (!Number.isFinite(value)) return ''
  if (value < 1024) return value + ' B'
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
  return (value / 1024 / 1024).toFixed(1) + ' MB'
}

function statusClass(status: string): string {
  if (status === 'done') return 'mvp-badge--ok'
  if (status === 'blocked' || status === 'paused') return 'mvp-badge--warn'
  return ''
}

export function MvpTaskPanel({ bridge, projectId, projectTitle, projectRoot, conversationStatus }: MvpTaskPanelProps) {
  const [tasks, setTasks] = useState<DesktopProjectTask[]>([])
  const [sessions, setSessions] = useState<DesktopProjectSessionSummary[]>([])
  const [artifacts, setArtifacts] = useState<DesktopProjectArtifact[]>([])
  const [dispatches, setDispatches] = useState<DesktopDispatchRecord[]>([])
  const [orders, setOrders] = useState<DesktopWorkOrderRecord[]>([])
  const [gates, setGates] = useState<DesktopDecisionGate[]>([])
  const [summary, setSummary] = useState<DesktopProjectSummary | null>(null)
  const [resumeGrants, setResumeGrants] = useState<DesktopResumeGrant[]>([])
  const [reviewDrafts, setReviewDrafts] = useState<Record<string, string>>({})
  const [manualDrafts, setManualDrafts] = useState<Record<string, { description: string; artifacts: string }>>({})
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [knowledge, setKnowledge] = useState<DesktopKnowledgeResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    const taskWork = bridge.getProjectTasks().then(result => setTasks(Array.isArray(result.tasks) ? result.tasks : []))
    const sessionWork = typeof bridge.listProjectSessions === 'function' ? bridge.listProjectSessions().then(result => setSessions(Array.isArray(result.sessions) ? result.sessions : [])) : Promise.resolve()
    const artifactWork = typeof bridge.listProjectArtifacts === 'function' ? bridge.listProjectArtifacts(30).then(result => setArtifacts(Array.isArray(result.artifacts) ? result.artifacts : [])) : Promise.resolve()
    const dispatchWork = typeof bridge.listDispatchLedger === 'function' ? bridge.listDispatchLedger(50).then(result => {
      setDispatches(Array.isArray(result.dispatches) ? result.dispatches : [])
      setOrders(Array.isArray(result.orders) ? result.orders : [])
      setGates(Array.isArray(result.gates) ? result.gates : [])
      setSummary(result.summary || null)
      setResumeGrants(Array.isArray(result.resumeGrants) ? result.resumeGrants : [])
    }) : Promise.resolve()
    const knowledgeWork = typeof bridge.getKnowledge === 'function' ? bridge.getKnowledge().then(result => { if (result && result.ok) setKnowledge(result) }) : Promise.resolve()
    const results = await Promise.allSettled([taskWork, sessionWork, artifactWork, knowledgeWork, dispatchWork])
    const failure = results.find(result => result.status === 'rejected')
    if (failure && failure.status === 'rejected') setError(failure.reason instanceof Error ? failure.reason.message : String(failure.reason))
    setLoading(false)
  }, [bridge])

  useEffect(() => { void load() }, [load, projectId])

  const reviewOrder = useCallback(async (orderId: string, decision: 'accept' | 'reject', version: number) => {
    const reason = (reviewDrafts[orderId] || '').trim()
    if (decision === 'reject' && !reason) { setError('退回工作单需要填写原因'); return }
    const prompt = decision === 'accept'
      ? '确认通过当前交付版本 v' + version + '？通过后该版本不可再修改，工作单将标记为已验收。'
      : '确认退回当前交付版本 v' + version + '并生成新版本？旧版本会变为只读，需要重新交付。'
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(prompt)) return
    setBusyKey('review-' + orderId)
    try {
      const result = await bridge.reviewOrchestrationOrder(orderId, decision, reason, version)
      if (!result.ok) throw new Error(result.error || '验收工作单失败')
      setReviewDrafts(previous => ({ ...previous, [orderId]: '' }))
      await load()
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)) }
    finally { setBusyKey(null) }
  }, [bridge, load, reviewDrafts])

  const manualDeliver = useCallback(async (orderId: string, version: number) => {
    const draft = manualDrafts[orderId]
    if (!draft) return
    const description = draft.description.trim()
    const artifacts = draft.artifacts.split(/\r?\n/).map(value => value.trim()).filter(Boolean)
    if (!description && !artifacts.length) { setError('人工投递需要填写说明或产物引用'); return }
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm('确认把这次人工投递登记到版本 v' + version + '？它不会调用任何平台，但会作为带人工凭据的交付记录，并可能让工作单进入待验收。')) return
    setBusyKey('manual-' + orderId)
    try {
      const result = await bridge.manualDeliverOrchestration(orderId, description, artifacts, version)
      if (!result.ok) throw new Error(result.error || '记录人工投递失败')
      setManualDrafts(previous => { const next = { ...previous }; delete next[orderId]; return next })
      await load()
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)) }
    finally { setBusyKey(null) }
  }, [bridge, load, manualDrafts])

  const freezeDispatch = useCallback(async () => {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm('确认人工接管并暂停新的派发与验收？在手动恢复前，工作单不会被验收或继续派发。')) return
    setBusyKey('freeze')
    try {
      const result = await bridge.freezeOrchestration('用户人工接管，暂停新派发与验收')
      if (!result.ok) throw new Error(result.error || '暂停派发失败')
      await load()
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)) }
    finally { setBusyKey(null) }
  }, [bridge, load])

  const grantResume = useCallback(async (orderId: string, version: number) => {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm('确认对版本 v' + version + ' 授权单次续跑？授权只能使用一次，且只会继续下一个未完成步骤；版本变化后授权自动失效。')) return
    setBusyKey('grant-' + orderId)
    try {
      const result = await bridge.grantSingleResume(orderId, '用户在任务详情明确授权单次续跑', version)
      if (!result.ok) throw new Error(result.error || '授权单次续跑失败')
      await load()
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)) }
    finally { setBusyKey(null) }
  }, [bridge, load])

  const resumeGate = useCallback(async (gateId: string) => {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm('确认解除这个决策门并恢复派发？主 Agent 可能继续处理被暂停的工作单。')) return
    setBusyKey('resume-' + gateId)
    try {
      const result = await bridge.resumeOrchestration(gateId, '用户确认人工接管结束，恢复派发')
      if (!result.ok) throw new Error(result.error || '恢复派发失败')
      await load()
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)) }
    finally { setBusyKey(null) }
  }, [bridge, load])

  const resolveDispatch = useCallback(async (dispatchId: string, resolution: 'delivered' | 'not-delivered') => {
    const label = resolution === 'delivered' ? '已收到最终回复' : '确认未送达 / 失败'
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm('确认把派发 ' + dispatchId + ' 标记为“' + label + '”？这会作为人工核实写入账本，并影响后续重试或转交。')) return
    setBusyKey('resolve-dispatch-' + dispatchId)
    try {
      const result = await bridge.resolveOrchestrationDispatch(dispatchId, resolution, '用户在任务详情人工核实派发结果')
      if (!result.ok) throw new Error(result.error || '核实派发失败')
      await load()
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)) }
    finally { setBusyKey(null) }
  }, [bridge, load])

  const { progress, counts } = useMemo(() => estimateTaskProgress(tasks), [tasks])
  const statusCounts = [...counts]
  const assignments = knowledge?.skillAssignments || []
  const activity = useMemo(() => {
    const items: ActivityItem[] = []
    for (const [index, item] of assignments.entries()) {
      items.push({
        key: 'dispatch-' + index + '-' + item.at,
        at: item.at,
        actor: '主 Agent',
        target: item.target || '子 Agent',
        summary: item.request || '派发任务',
        detail: item.response || item.error || ((item.skills && item.skills.length) ? '技能：' + item.skills.join('、') : ''),
        status: item.status || 'sent',
      })
    }
    for (const session of sessions) {
      items.push({
        key: 'session-' + session.platformId + '-' + session.id,
        at: session.updatedAt || session.createdAt || '',
        actor: PLATFORM_NAMES[session.platformId] || session.platformId,
        target: projectTitle,
        summary: session.title || '会话',
        detail: session.messageCount + ' 条消息 · ' + session.toolCount + ' 次工具调用',
        status: 'session',
      })
    }
    items.sort((a, b) => String(b.at).localeCompare(String(a.at)))
    return items.slice(0, 18)
  }, [assignments, projectTitle, sessions])

  return (
    <section className="mvp-view" aria-label="任务">
      <header className="mvp-view-head mvp-task-dialog-head">
        <div><p>{projectTitle}</p></div>
        <div className="mvp-head-actions">
          {conversationStatus ? <span className="mvp-task-conversation" role="status"><span className={"mvp-dot " + (conversationStatus === "进行中" ? "is-starting" : conversationStatus === "已结束" ? "is-on" : "is-off")} aria-hidden="true" />当前对话 · {conversationStatus}</span> : null}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void load() }} disabled={loading}>
            {loading ? <Loader2 size={14} className="mvp-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}刷新
          </button>
        </div>
      </header>
      <div className="mvp-view-scroll">
        {error ? <div className="mvp-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{error}</span></div> : null}
        <section className="mvp-card mvp-progress-card">
          <div className="mvp-progress-head">
            <div><span className="mvp-kicker">项目任务进度</span><h3>{progress}%</h3></div>
            <div className="mvp-progress-side"><ListChecks size={15} aria-hidden="true" /> {tasks.length} 张任务卡</div>
          </div>
          <div className="mvp-progress-bar" role="progressbar" aria-label="项目任务进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}><span style={{ width: progress + '%' }} /></div>
          <div className="mvp-stat-row mvp-project-stats">
            {statusCounts.map(([status, count]) => <span key={status}><strong>{count}</strong> {TASK_LABELS[status] || status}</span>)}
            <span title="已完成 100%，待验收 80%，进行中 50%，阻塞/暂停 25%；按任务卡平均">按状态加权（进行中按 50% 计）</span>
          </div>
          <div className="mvp-task-list" role="region" aria-label={"任务列表，共 " + tasks.length + " 张"} tabIndex={tasks.length ? 0 : undefined}>
            {tasks.length ? tasks.map(task => {
              const value = Math.round((TASK_WEIGHTS[task.status] ?? 0) * 100)
              return (
                <div key={task.id} className="mvp-task-row">
                  <div className="mvp-task-row-head"><strong>{task.title || task.id}</strong><span className={'mvp-badge ' + statusClass(task.status)}>{TASK_LABELS[task.status] || task.status || '未知'}</span></div>
                  <div className="mvp-task-row-meta">{task.id} · 负责人 {task.assignee || '未分配'} · {task.created || '时间未知'}{task.closure ? ' · 原状态保留，已由续作 ' + task.closure.resolvedBy + ' 完成' : ''}</div>
                  <div className="mvp-progress-bar mvp-progress-bar--small" aria-hidden="true"><span style={{ width: value + '%' }} /></div>
                </div>
              )
            }) : <div className="mvp-list-empty"><ListChecks size={20} aria-hidden="true" />项目里还没有任务卡</div>}
          </div>
        </section>

        <section className="mvp-card">
          <div className="mvp-card-head">
            <div><span className="mvp-kicker">工作单</span><h3>版本、交付与验收</h3></div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void freezeDispatch() }} disabled={busyKey === 'freeze'}>
              {busyKey === 'freeze' ? '暂停中…' : '人工接管 / 暂停新派发'}
            </button>
          </div>
          {summary ? (
            <div className={'mvp-notice' + (summary.ready ? '' : ' mvp-notice--warn')} style={{ marginBottom: 8 }}>
              {summary.ready
                ? '项目汇总已生成：全部 ' + summary.total + ' 张有效工作单已通过。'
                : (() => {
                  const parts = []
                  if (summary.pending.length) parts.push(summary.pending.length + ' 张工作单待验收')
                  if (summary.openGates.length) parts.push(summary.openGates.length + ' 个决策门待确认')
                  return parts.length ? '项目汇总暂缓：还有 ' + parts.join('、') + '。' : '还没有可汇总的工作单。'
                })()}
            </div>
          ) : null}
          {orders.length ? (
            <div className="mvp-artifact-list">
              {orders.map(order => {
                const current = order.versions.find(version => version.version === order.currentVersion) || order.versions[order.versions.length - 1]
                const canReview = Boolean(current && current.status === 'submitted')
                const stopHistory = (order.stopRequests || []).filter(item => item.platformId === order.assignee && Number(item.epoch == null ? 0 : item.epoch) === (order.transfers ? order.transfers.length : 0))
                const latestStop = stopHistory[stopHistory.length - 1] || null
                const latestTransfer = order.transfers && order.transfers.length ? order.transfers[order.transfers.length - 1] : null
                return (
                  <div key={order.id} className="mvp-activity-item">
                    <div className="mvp-activity-head">
                      <strong>{order.title}</strong>
                      <span className={'mvp-badge' + (order.status === 'accepted' ? ' mvp-badge--ok' : order.status === 'open' ? '' : ' mvp-badge--warn')}>{ORDER_STATUS_LABELS[order.status] || order.status}</span>
                      <span className="mvp-activity-time">v{order.currentVersion} · {order.taskId || '未绑定任务'} · {timeLabel(order.updatedAt)}</span>
                    </div>
                    {current ? (
                      <>
                        {current.acceptance ? <div className="mvp-activity-detail">验收标准：{current.acceptance}</div> : null}
                        {current.revisionReason ? <div className="mvp-activity-detail">退回原因：{current.revisionReason}</div> : null}
                        {current.review ? <div className="mvp-activity-detail">验收：{current.review.decision === 'accept' ? '通过' : '退回'}{current.review.actor ? ' · ' + current.review.actor : ''}{current.review.reason ? ' · ' + current.review.reason : ''}</div> : null}
                        {latestStop ? (
                          <div className="mvp-activity-detail">
                            本工作单停止状态（仅本工作单）：{latestStop.status === 'confirmed'
                              ? '用户已在 AgentHub 确认 ' + (PLATFORM_NAMES[latestStop.platformId] || latestStop.platformId) + ' 停止' + (latestStop.confirmedAt ? ' · ' + timeLabel(latestStop.confirmedAt) : '') + (latestStop.confirmationNote ? ' · ' + latestStop.confirmationNote : '') + '；转交前不再派发新任务'
                              : latestStop.status === 'requested'
                                ? '已请求停止 ' + (PLATFORM_NAMES[latestStop.platformId] || latestStop.platformId) + '，等待用户在 AgentHub 确认停止；确认前不派发新任务' + (latestStop.reason ? ' · ' + latestStop.reason : '')
                                : '停止请求已取消' + (latestStop.cancelReason ? ' · ' + latestStop.cancelReason : '')}
                          </div>
                        ) : null}
                        {latestTransfer ? (
                          <div className="mvp-activity-detail">
                            最近转交：{(latestTransfer.fromPlatform ? (PLATFORM_NAMES[latestTransfer.fromPlatform] || latestTransfer.fromPlatform) : '未分配') + ' → ' + (PLATFORM_NAMES[latestTransfer.toPlatform || ''] || latestTransfer.toPlatform || '未知平台')}
                            {latestTransfer.at ? ' · ' + timeLabel(latestTransfer.at) : ''}
                            {latestTransfer.currentVersion ? ' · v' + latestTransfer.currentVersion : ''}
                            {latestTransfer.stopConfirmedBy ? ' · 停止确认：' + latestTransfer.stopConfirmedBy : ''}
                            {latestTransfer.reason ? ' · ' + latestTransfer.reason : ''}
                          </div>
                        ) : null}
                        {current.steps.length ? <div className="mvp-activity-detail">步骤：{current.steps.map(step => step.title + '（' + (ORDER_STEP_STATUS_LABELS[step.status] || step.status) + '）').join(' → ')}</div> : null}
                        {current.deliveries.slice(-2).map(delivery => (
                          <div key={delivery.id} className="mvp-activity-detail">交付：{delivery.description || '无说明'}{delivery.dispatchId ? ' · ' + delivery.dispatchId : ''}{delivery.channel === 'manual' ? ' · 人工投递（人工凭据）' : ''}{delivery.artifacts.length ? ' · ' + delivery.artifacts.join('、') : ''}</div>
                        ))}
                        {order.status === 'open' && current.steps.some(step => step.status !== 'done') ? (
                          resumeGrants.some(grant => grant.orderId === order.id && grant.status === 'pending')
                            ? <div className="mvp-activity-detail">已授权单次续跑：等待暂停条件解除后，由主 Agent 重新核验并领取下一步。</div>
                            : <div><button type="button" className="btn btn-ghost btn-sm" onClick={() => { void grantResume(order.id, current.version) }} disabled={busyKey === 'grant-' + order.id}>{busyKey === 'grant-' + order.id ? '授权中…' : '授权单次续跑（仅下一步）'}</button></div>
                        ) : null}
                        {canReview ? (
                          <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
                            <textarea aria-label={'验收说明 ' + order.id} placeholder="退回需填原因；通过可选" style={{ width: '100%', minHeight: 52, resize: 'vertical', boxSizing: 'border-box' }} value={reviewDrafts[order.id] || ''} onChange={event => { const value = event.target.value; setReviewDrafts(previous => ({ ...previous, [order.id]: value })) }} />
                            <div className="mvp-head-actions">
                              <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void reviewOrder(order.id, 'reject', current.version) }} disabled={busyKey === 'review-' + order.id}>退回并生成新版</button>
                              <button type="button" className="btn btn-primary btn-sm" onClick={() => { void reviewOrder(order.id, 'accept', current.version) }} disabled={busyKey === 'review-' + order.id}>通过</button>
                            </div>
                          </div>
                        ) : null}
                        {current && current.status !== 'accepted' && current.status !== 'rejected' ? (
                          manualDrafts[order.id] ? (
                            <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
                              <div className="mvp-muted">人工投递不会调用任何平台；请只在外部已完成时登记。</div>
                              <textarea aria-label={'人工投递说明 ' + order.id} placeholder="交付说明（与产物引用至少填一项）" style={{ width: '100%', minHeight: 52, resize: 'vertical', boxSizing: 'border-box' }} value={manualDrafts[order.id].description} onChange={event => { const value = event.target.value; setManualDrafts(previous => ({ ...previous, [order.id]: { ...previous[order.id], description: value } })) }} />
                              <textarea aria-label={'人工投递产物引用 ' + order.id} placeholder="产物引用（可选，每行一个路径或标识）" style={{ width: '100%', minHeight: 42, resize: 'vertical', boxSizing: 'border-box' }} value={manualDrafts[order.id].artifacts} onChange={event => { const value = event.target.value; setManualDrafts(previous => ({ ...previous, [order.id]: { ...previous[order.id], artifacts: value } })) }} />
                              <div className="mvp-head-actions">
                                <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void manualDeliver(order.id, current.version) }} disabled={busyKey === 'manual-' + order.id}>{busyKey === 'manual-' + order.id ? '记录中…' : '登记人工投递'}</button>
                                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setManualDrafts(previous => { const next = { ...previous }; delete next[order.id]; return next })} disabled={busyKey === 'manual-' + order.id}>取消</button>
                              </div>
                            </div>
                          ) : (
                            <div style={{ marginTop: 8 }}>
                              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setManualDrafts(previous => ({ ...previous, [order.id]: { description: '', artifacts: '' } }))}>记录人工投递</button>
                            </div>
                          )
                        ) : null}
                      </>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ) : <div className="mvp-list-empty">还没有正式工作单；主 Agent 可通过编排工具创建。</div>}
        </section>

        {gates.filter(gate => gate.status === 'open').length ? (
          <section className="mvp-card">
            <div className="mvp-card-head"><div><span className="mvp-kicker">决策门</span><h3>阻塞中的派发与验收</h3></div></div>
            <div className="mvp-artifact-list">
              {gates.filter(gate => gate.status === 'open').map(gate => (
                <div key={gate.id} className="mvp-artifact-row">
                  <div className="mvp-artifact-main">
                    <strong>{gate.question}</strong>
                    <span>{gate.id} · {gate.reason || '无说明'}{gate.taskId ? ' · ' + gate.taskId : ''}{gate.workOrderId ? ' · ' + gate.workOrderId : ''}</span>
                  </div>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void resumeGate(gate.id) }} disabled={busyKey === 'resume-' + gate.id}>确认恢复</button>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        <div className="mvp-two-col">
          <section className="mvp-card">
            <div className="mvp-card-head"><div><span className="mvp-kicker">动态</span><h3>谁做了什么</h3></div></div>
            {activity.length ? (
              <div className="mvp-activity-list">
                {activity.map(item => (
                  <div key={item.key} className="mvp-activity-item">
                    <div className="mvp-activity-head"><strong>{item.actor}</strong><ArrowRight size={12} aria-hidden="true" /><span>{item.target}</span><span className="mvp-activity-time"><Clock size={11} aria-hidden="true" /> {timeLabel(item.at)}</span></div>
                    <div className="mvp-activity-summary">{item.summary}</div>
                    {item.detail ? <div className="mvp-activity-detail">{item.status === 'sent' ? <AssistantMarkdown text={item.detail} /> : item.detail}</div> : null}
                  </div>
                ))}
              </div>
            ) : <div className="mvp-list-empty"><Activity size={20} aria-hidden="true" />还没有派发或会话活动</div>}
          </section>

          <section className="mvp-card">
            <div className="mvp-card-head"><div><span className="mvp-kicker">交付物</span><h3>谁交付了什么</h3></div></div>
            {artifacts.length ? (
              <div className="mvp-artifact-list">
                {artifacts.slice(0, 15).map(item => (
                  <div key={item.relativePath} className="mvp-artifact-row">
                    <PackageOpen size={14} aria-hidden="true" />
                    <div className="mvp-artifact-main"><strong>{item.name}</strong><span>{item.taskId || '未绑定任务'} · {item.owner ? (PLATFORM_NAMES[item.owner] || item.owner) : '未知来源'} · {bytesLabel(item.size)}</span></div>
                    <span className="mvp-activity-time">{timeLabel(item.updatedAt)}</span>
                  </div>
                ))}
              </div>
            ) : <div className="mvp-list-empty"><PackageOpen size={20} aria-hidden="true" />还没有交付物文件</div>}
          </section>
        </div>

        <section className="mvp-card">
          <div className="mvp-card-head"><div><span className="mvp-kicker">派发回执</span><h3>每次投递都有编号和状态</h3></div></div>
          {dispatches.length ? (
            <div className="mvp-artifact-list">
              {dispatches.slice(0, 12).map(item => (
                <div key={item.id} className="mvp-artifact-row">
                  <div className="mvp-artifact-main">
                    <strong>{PLATFORM_NAMES[item.platformId] || item.platformId} · {DISPATCH_STATUS_LABELS[item.status] || item.status}</strong>
                    <span>{item.id}{item.taskId ? ' · ' + item.taskId : ''}{item.workOrderId ? ' · ' + item.workOrderId + (item.workOrderVersion !== null && item.workOrderVersion !== undefined ? ' v' + item.workOrderVersion : '') : ''}</span>
                    {item.requestExcerpt ? <span>请求：{item.requestExcerpt}</span> : null}
                    {item.responseExcerpt ? <span>回执：{item.responseExcerpt}</span> : null}
                    {item.error ? <span>错误：{item.error}</span> : null}
                  </div>
                  <span className="mvp-activity-time">{timeLabel(item.updatedAt)}</span>
                  {['pending', 'sent', 'running', 'uncertain', 'timedOut'].includes(item.status) ? (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginLeft: 8 }}>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void resolveDispatch(item.id, 'delivered') }} disabled={busyKey === 'resolve-dispatch-' + item.id}>核实为已送达</button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void resolveDispatch(item.id, 'not-delivered') }} disabled={busyKey === 'resolve-dispatch-' + item.id}>核实为未送达</button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : <div className="mvp-list-empty">还没有可恢复的派发记录</div>}
        </section>
      </div>
    </section>
  )
}
