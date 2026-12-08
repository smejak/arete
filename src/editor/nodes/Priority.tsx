import { Node, mergeAttributes } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { useEffect, useRef, useState } from 'react'
import { clampPriority, PRIORITY_MAX } from '../../lib/priority'
import { cx } from '../../lib/util'

/**
 * Inline priority: five equal bars, text-height, living in the line like
 * inline math does. Born unset (from the / menu) it is ARMED — hovering a bar
 * previews the level as a translucent wash, clicking hardens it. Clicking a
 * set one arms it again; clicking anywhere else disarms and keeps the value.
 *
 * The value lives in the node's attribute, so every change is an ordinary
 * ProseMirror transaction — undo, history and the vault all see it for free.
 */

function PriorityView({ node, updateAttributes, editor, selected }: NodeViewProps) {
  const value = clampPriority(node.attrs.value)
  const [editing, setEditing] = useState(value === 0)
  const [preview, setPreview] = useState<number | null>(null)
  const barsRef = useRef<HTMLSpanElement>(null)

  // Armed but clicked elsewhere: disarm quietly, keeping the stored value.
  useEffect(() => {
    if (!editing) return
    const off = (e: MouseEvent) => {
      if (barsRef.current && !barsRef.current.contains(e.target as globalThis.Node)) {
        setEditing(false)
        setPreview(null)
      }
    }
    document.addEventListener('mousedown', off)
    return () => document.removeEventListener('mousedown', off)
  }, [editing])

  const shown = editing && preview !== null ? preview : value
  const ghost = editing && preview !== null && preview !== value

  const pick = (i: number) => {
    if (i !== value) updateAttributes({ value: i })
    setEditing(false)
    setPreview(null)
  }

  return (
    <NodeViewWrapper
      as="span"
      className={cx('priority-inline', editing && 'is-editing', selected && 'is-selected')}
      contentEditable={false}
    >
      <span
        ref={barsRef}
        className="priority-bars"
        title={
          editing
            ? undefined
            : value
              ? `Priority ${value}/${PRIORITY_MAX} — click to change`
              : 'Priority — click to set'
        }
        onMouseLeave={() => setPreview(null)}
        onClick={() => {
          if (editor.isEditable && !editing) setEditing(true)
        }}
      >
        {Array.from({ length: PRIORITY_MAX }, (_, idx) => {
          const i = idx + 1
          return (
            <span
              key={i}
              className={cx('priority-bar', i <= shown && (ghost ? 'is-ghost' : 'is-on'))}
              onMouseEnter={editing ? () => setPreview(i) : undefined}
              onClick={
                editing
                  ? e => {
                      e.stopPropagation()
                      if (editor.isEditable) pick(i)
                    }
                  : undefined
              }
            />
          )
        })}
      </span>
    </NodeViewWrapper>
  )
}

export const Priority = Node.create({
  name: 'priority',
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      value: {
        default: 0,
        parseHTML: el => clampPriority((el as HTMLElement).dataset.value),
        renderHTML: attrs => ({ 'data-value': String(clampPriority(attrs.value)) }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'span[data-type="priority"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-type': 'priority' })]
  },

  // Plain-text form matches the markdown serialization, so copying as text
  // round-trips back into a live node on paste-parse.
  renderText({ node }) {
    return `{{priority:${clampPriority(node.attrs.value)}}}`
  },

  addNodeView() {
    return ReactNodeViewRenderer(PriorityView)
  },
})
