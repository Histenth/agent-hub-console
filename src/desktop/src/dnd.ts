export const WINDOW_DRAG_MIME = 'application/x-agenthub-window'

/** True while a window card from the dock is being dragged. */
export function hasWindowDragPayload(transfer: DataTransfer | null): boolean {
  if (!transfer) return false
  return Array.from(transfer.types ?? []).includes(WINDOW_DRAG_MIME)
}

/** Reads the dragged window id. Only usable in the drop phase. */
export function readWindowDragId(transfer: DataTransfer | null): string | null {
  if (!transfer) return null
  try {
    const value = transfer.getData(WINDOW_DRAG_MIME) || transfer.getData('text/plain')
    return value.trim() || null
  } catch {
    return null
  }
}
