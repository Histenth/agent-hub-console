import type { ComponentProps } from 'react'
import { MvpDialog } from './MvpDialog'
import { MvpTaskPanel } from './MvpTaskPanel'

type TaskPanelProps = ComponentProps<typeof MvpTaskPanel>

interface MvpTaskDetailsDialogProps extends TaskPanelProps {
  onClose: () => void
}

export function MvpTaskDetailsDialog({ onClose, ...props }: MvpTaskDetailsDialogProps) {
  return (
    <MvpDialog title="任务详情" workspace onClose={onClose}>
      <MvpTaskPanel {...props} />
    </MvpDialog>
  )
}
