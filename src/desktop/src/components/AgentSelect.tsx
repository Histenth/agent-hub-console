import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { createPortal } from "react-dom"
import { Check, ChevronDown } from "lucide-react"

export interface AgentSelectOption {
  value: string
  label: string
  disabled?: boolean
}

interface Props {
  value: string
  options: AgentSelectOption[]
  onChange: (value: string) => void
  ariaLabel: string
  disabled?: boolean
}

interface Placement { left: number; top: number; width: number; maxHeight: number }

/** A fixed-width, design-system select with a portal-rendered option list. */
export function AgentSelect({ value, options, onChange, ariaLabel, disabled }: Props) {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [placement, setPlacement] = useState<Placement | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const selectedIndex = options.findIndex(option => option.value === value)
  const selected = selectedIndex >= 0 ? options[selectedIndex] : null
  const label = selected ? selected.label : (value || "未选择")

  useEffect(() => {
    if (!open) { setPlacement(null); return }
    const trigger = triggerRef.current
    if (!trigger) return
    const preferred = options.findIndex(option => option.value === value && !option.disabled)
    const fallback = options.findIndex(option => !option.disabled)
    setActiveIndex(preferred >= 0 ? preferred : Math.max(0, fallback))
    const update = () => {
      const rect = trigger.getBoundingClientRect()
      const width = Math.min(rect.width, Math.max(120, window.innerWidth - 16))
      const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8))
      const below = window.innerHeight - rect.bottom - 12
      const above = rect.top - 12
      const openAbove = below < 180 && above > below
      const space = openAbove ? above : below
      const maxHeight = Math.max(96, Math.min(270, space))
      const top = openAbove ? Math.max(8, rect.top - 4 - maxHeight) : rect.bottom + 4
      setPlacement({ left, top, width, maxHeight })
    }
    update()
    const closeOnPointer = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (triggerRef.current?.contains(target) || listRef.current?.contains(target)) return
      setOpen(false)
    }
    const closeOnScroll = (event: Event) => {
      const target = event.target
      if (target instanceof Node && listRef.current?.contains(target)) return
      setOpen(false)
    }
    const close = () => setOpen(false)
    document.addEventListener('pointerdown', closeOnPointer, true)
    window.addEventListener('scroll', closeOnScroll, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', closeOnPointer, true)
      window.removeEventListener('scroll', closeOnScroll, true)
      window.removeEventListener('resize', close)
    }
  }, [open, options, value])

  function choose(index: number) {
    const option = options[index]
    if (!option || option.disabled) return
    onChange(option.value)
    setOpen(false)
    triggerRef.current?.focus()
  }

  function move(direction: 1 | -1) {
    if (!options.length) return
    let next = activeIndex
    for (let step = 0; step < options.length; step += 1) {
      next = (next + direction + options.length) % options.length
      if (!options[next].disabled) { setActiveIndex(next); return }
    }
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (disabled) return
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        setOpen(true)
      }
      return
    }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); return }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); move(event.key === 'ArrowDown' ? 1 : -1); return }
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(activeIndex); return }
    if (event.key === 'Tab') setOpen(false)
  }

  const portalTarget = typeof document !== 'undefined' ? (triggerRef.current?.closest('dialog') || document.body) : null

  return (
    <span className="agent-select">
      <button
        ref={triggerRef}
        type="button"
        className="agent-select-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && placement ? listId + '-option-' + activeIndex : undefined}
        disabled={disabled}
        onClick={() => { if (!disabled) setOpen(previous => !previous) }}
        onKeyDown={onKeyDown}
      >
        <span className="agent-select-value">{label}</span>
        <ChevronDown size={13} className="agent-select-chevron" aria-hidden="true" />
      </button>
      {open && placement && portalTarget ? createPortal(
        <div
          ref={listRef}
          id={listId}
          className="agent-select-popover"
          role="listbox"
          aria-label={ariaLabel}
          style={{ left: placement.left, top: placement.top, width: placement.width, maxHeight: placement.maxHeight }}
        >
          {options.map((option, index) => (
            <div
              key={option.value || '__empty__'}
              id={listId + '-option-' + index}
              role="option"
              aria-selected={index === selectedIndex}
              aria-disabled={option.disabled || undefined}
              title={option.label}
              className={'agent-select-option' + (index === activeIndex ? ' is-active' : '') + (option.disabled ? ' is-disabled' : '')}
              onMouseEnter={() => { if (!option.disabled) setActiveIndex(index) }}
              onMouseDown={event => event.preventDefault()}
              onClick={() => choose(index)}
            >
              <span className="agent-select-option-label">{option.label}</span>
              {index === selectedIndex ? <Check size={13} className="agent-select-check" aria-hidden="true" /> : null}
            </div>
          ))}
        </div>,
        portalTarget
      ) : null}
    </span>
  )
}
