import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, type LucideIcon } from 'lucide-react'
import { placeFloating, type Anchor, type Placed } from '../lib/position'
import { cx } from '../lib/util'

/**
 * The button a popover was opened from. Every popover dismisses on a
 * pointerdown outside it, and its trigger is outside it, so pressing the
 * trigger again closed the menu and the click that followed opened it right
 * back up: menus could not be toggled shut. Popovers anchor to a rect, not an
 * element, so the trigger is recovered from the primary press that just
 * happened — then a press on it closes the popover and the click is swallowed.
 */
let lastPress: { el: Element; at: number } | null = null
if (typeof document !== 'undefined') {
  document.addEventListener(
    'pointerdown',
    e => {
      // Primary button only: a right-click opens context menus on rows, and a
      // later left-click on that row must still do its normal job.
      const el = e.button === 0 && e.target instanceof Element ? e.target.closest('button, [role="button"]') : null
      lastPress = el ? { el, at: Date.now() } : null
    },
    true,
  )
}

/** Swallow the click that completes a press on the trigger. One-shot: the
 * next press of any kind clears it, so a press dragged off the button cannot
 * leave a stale swallow behind. */
function swallowNextClick(trigger: Element) {
  const onClick = (e: MouseEvent) => {
    if (e.target instanceof Node && trigger.contains(e.target)) {
      e.stopPropagation()
      e.preventDefault()
    }
    done()
  }
  const done = () => {
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('pointerdown', onNextDown, true)
  }
  const onNextDown = () => done()
  document.addEventListener('click', onClick, true)
  // Registered after this press is already dispatching, so it fires from the next one.
  setTimeout(() => document.addEventListener('pointerdown', onNextDown, true))
}

export function Popover({
  anchor,
  onClose,
  children,
  className,
  align = 'start',
  gap = 6,
}: {
  anchor: Anchor
  onClose: () => void
  children: ReactNode
  className?: string
  align?: 'start' | 'end'
  gap?: number
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<Placed | null>(null)
  /** Captured once, at open: a press within a moment of opening is the one that opened it. */
  const trigger = useRef<Element | null>(null)
  useLayoutEffect(() => {
    trigger.current = lastPress && Date.now() - lastPress.at < 1000 ? lastPress.el : null
  }, [])

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const place = () =>
      setPos(placeFloating(anchor, { width: el.offsetWidth, height: el.offsetHeight }, { align, gap }))
    place()
    // Content can grow while open (status lines, messages) — keep it on screen.
    const ro = new ResizeObserver(place)
    ro.observe(el)
    return () => ro.disconnect()
  }, [anchor, align, gap])

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!ref.current || ref.current.contains(e.target as Node)) return
      const t = trigger.current
      if (t && t.isConnected && t.contains(e.target as Node)) {
        // Keep the trigger's own handlers out of it: this press only closes.
        e.stopPropagation()
        swallowNextClick(t)
      }
      onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    const onScroll = (e: Event) => {
      if (ref.current && e.target instanceof Node && !ref.current.contains(e.target)) onClose()
    }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])

  return createPortal(
    <div
      ref={ref}
      role="dialog"
      className={cx('popover', className)}
      style={
        pos
          ? { top: pos.top, left: pos.left, transformOrigin: pos.origin }
          : { top: 0, left: 0, visibility: 'hidden' }
      }
    >
      {children}
    </div>,
    document.body,
  )
}

export type MenuEntry =
  | {
      kind?: 'item'
      icon?: LucideIcon
      label: string
      hint?: string
      danger?: boolean
      active?: boolean
      onSelect: () => void
    }
  | { kind: 'sep' }
  | { kind: 'note'; label: string }
  /** A setting rather than an action: reads as one, and the switch is a fixed
   * width so turning it on cannot resize the menu. */
  | { kind: 'toggle'; icon?: LucideIcon; label: string; hint?: string; on: boolean; onSelect: () => void }

export function Menu({ entries }: { entries: MenuEntry[] }) {
  return (
    <div className="menu">
      {entries.map((entry, i) => {
        if (entry.kind === 'sep') return <div key={i} className="menu-sep" />
        if (entry.kind === 'note')
          return (
            <div key={i} className="menu-note">
              {entry.label}
            </div>
          )
        if (entry.kind === 'toggle') {
          const Icon = entry.icon
          return (
            <button
              key={i}
              type="button"
              className="menu-item menu-toggle"
              role="switch"
              aria-checked={entry.on}
              onClick={e => {
                e.stopPropagation()
                entry.onSelect()
              }}
            >
              {Icon && <Icon size={15} strokeWidth={1.7} />}
              <span className="menu-label">{entry.label}</span>
              {entry.hint && <span className="menu-hint">{entry.hint}</span>}
              <span className={cx('menu-switch', entry.on && 'is-on')} />
            </button>
          )
        }
        const Icon = entry.icon
        return (
          <button
            key={i}
            type="button"
            className={cx('menu-item', entry.danger && 'is-danger')}
            onClick={e => {
              e.stopPropagation()
              entry.onSelect()
            }}
          >
            {Icon && <Icon size={15} strokeWidth={1.7} />}
            <span className="menu-label">{entry.label}</span>
            {entry.hint && <span className="menu-hint">{entry.hint}</span>}
            {entry.active && <Check size={14} strokeWidth={2.2} className="menu-check" />}
          </button>
        )
      })}
    </div>
  )
}
