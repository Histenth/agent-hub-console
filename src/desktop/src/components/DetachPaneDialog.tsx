import type { DesktopTask, DesktopTaskPane } from '../../../shared/desktop'
import { Modal } from './Modal'

interface DetachPaneDialogProps {
  task: DesktopTask
  pane: DesktopTaskPane
  busy?: boolean
  onCancel: () => void
  onConfirm: () => void
}

export function DetachPaneDialog({ task, pane, busy, onCancel, onConfirm }: DetachPaneDialogProps) {
  const remaining = task.workOrders.filter(order => order.paneId === pane.id && order.status !== 'done' && order.status !== 'superseded')
  return (
    <Modal
      title="移出到桌面？"
      eyebrow="释放窗口"
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>取消</button>
          <button type="button" className="btn btn-primary" onClick={onConfirm} disabled={busy}>
            {busy ? '移出中…' : '移出到桌面'}
          </button>
        </>
      }
    >
      <div className="form-stack">
        <p className="form-hint">
          「{pane.platformName || pane.title || '平台窗口'}」会回到桌面，原进程不会被关闭。
          此窗格的尺寸、平台、断点和历史都会保留，之后可以重新接入。
        </p>
        {pane.role === 'main' && remaining.length ? (
          <p className="form-hint">仍有 {remaining.length} 张工作单关联主 Agent 窗格；移出期间不会向它派发新指令。</p>
        ) : null}
        {pane.role === 'worker' && remaining.length ? (
          <p className="form-hint">仍有 {remaining.length} 张工作单关联此执行者；工作单会保留，但需要重新接入后才能继续。</p>
        ) : null}
        <p className="form-hint">移出后右键或任务栏仍可直接使用原应用；回到这里可点击窗格重新接入。</p>
      </div>
    </Modal>
  )
}
