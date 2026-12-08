import { useRef, useState } from 'react'
import { ChevronsUpDown } from 'lucide-react'
import { Menu, Popover } from './Popover'
import { cx } from '../lib/util'

/**
 * A select that stays in Arete's world: the native popup is the one piece of
 * OS chrome that cannot be styled, so filters use the app's own menu instead —
 * the same panel every other menu in the app opens, with the current choice
 * checked. The trigger keeps the quiet pill look of the old control.
 */

export interface SelectOption {
  value: string
  label: string
}

export function Select({
  value,
  options,
  onChange,
  title,
  className,
}: {
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  title?: string
  className?: string
}) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const current = options.find(o => o.value === value)

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={cx('select-btn', anchor && 'is-open', className)}
        title={title}
        onClick={() => setAnchor(btnRef.current!.getBoundingClientRect())}
      >
        <span className="select-label">{current?.label ?? value}</span>
        <ChevronsUpDown size={12} strokeWidth={2} />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)}>
          <div className="select-menu">
            <Menu
              entries={options.map(o => ({
                label: o.label,
                active: o.value === value,
                onSelect: () => {
                  onChange(o.value)
                  setAnchor(null)
                },
              }))}
            />
          </div>
        </Popover>
      )}
    </>
  )
}
