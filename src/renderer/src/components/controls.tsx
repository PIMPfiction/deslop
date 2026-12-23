import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Icon } from './Icon'

export function Segmented<T extends string>(props: {
  value: T
  options: readonly { value: T; label: string }[]
  onChange: (v: T) => void
  label: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const move = (dir: number) => {
    const i = props.options.findIndex((o) => o.value === props.value)
    const next = props.options[(i + dir + props.options.length) % props.options.length]
    props.onChange(next.value)
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus())
  }
  return (
    <div
      ref={ref}
      className="segmented"
      role="radiogroup"
      aria-label={props.label}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault()
          move(e.key === 'ArrowRight' ? 1 : -1)
        }
      }}
    >
      {props.options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === props.value}
          tabIndex={o.value === props.value ? 0 : -1}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Switch(props: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
    />
  )
}

export function Stepper(props: { value: number; min: number; max: number; onChange: (v: number) => void; label: string }) {
  return (
    <div className="stepper" role="group" aria-label={props.label}>
      <button type="button" aria-label="Decrease" disabled={props.value <= props.min} onClick={() => props.onChange(props.value - 1)}>
        <Icon name="minus" size="sm" />
      </button>
      <output aria-live="polite">{props.value}</output>
      <button type="button" aria-label="Increase" disabled={props.value >= props.max} onClick={() => props.onChange(props.value + 1)}>
        <Icon name="plus" size="sm" />
      </button>
    </div>
  )
}

/** A trigger plus a glass popover above it; closes on outside pointer-down and Escape. `children` receives a close callback. */
export function Popover(props: {
  trigger: (p: { open: boolean; toggle: () => void }) => ReactNode
  children: (close: () => void) => ReactNode
  className: string
  label: string
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setOpen(false)
    }
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', down, true)
      document.removeEventListener('keydown', key, true)
    }
  }, [open])
  return (
    <div className="anchor" ref={ref}>
      {props.trigger({ open, toggle: () => setOpen((o) => !o) })}
      {open && (
        <div className={`popover glass glass-strong ${props.className}`} role="dialog" aria-label={props.label}>
          {props.children(() => setOpen(false))}
        </div>
      )}
    </div>
  )
}

/** Copies text; `copied` turns true only when the clipboard write succeeded. */
export function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  return [
    copied,
    (text) => {
      navigator.clipboard.writeText(text).then(
        () => {
          setCopied(true)
          clearTimeout(timer.current)
          timer.current = setTimeout(() => setCopied(false), 1400)
        },
        () => setCopied(false)
      )
    }
  ]
}
