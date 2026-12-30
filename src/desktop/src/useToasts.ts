import { useCallback, useEffect, useRef, useState } from 'react'

export type ToastTone = 'error' | 'info' | 'success'

export interface DesktopToast {
  id: number
  tone: ToastTone
  message: string
}

const MAX_TOASTS = 3

export function useToasts() {
  const [toasts, setToasts] = useState<DesktopToast[]>([])
  const nextIdRef = useRef(0)
  const timersRef = useRef(new Map<number, number>())

  const dismiss = useCallback((id: number) => {
    const timer = timersRef.current.get(id)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      timersRef.current.delete(id)
    }
    setToasts(current => current.filter(toast => toast.id !== id))
  }, [])

  const push = useCallback((message: string, tone: ToastTone = 'error') => {
    const text = message.trim()
    if (!text) return
    const id = ++nextIdRef.current
    setToasts(current => [...current.slice(-(MAX_TOASTS - 1)), { id, tone, message: text }])
    const timer = window.setTimeout(() => {
      timersRef.current.delete(id)
      setToasts(current => current.filter(toast => toast.id !== id))
    }, tone === 'error' ? 9000 : 5000)
    timersRef.current.set(id, timer)
  }, [])

  useEffect(() => {
    const timers = timersRef.current
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [])

  return { toasts, push, dismiss }
}
