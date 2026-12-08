import { Extension, Node, mergeAttributes } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import type { Node as PMNode } from '@tiptap/pm/model'
import {
  NodeSelection,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type EditorState,
} from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView, type NodeView } from '@tiptap/pm/view'
import {
  DAY_MIN,
  PLANNER_PAD,
  PX_PER_MIN,
  SLOT_MIN,
  SNAP_MIN,
  hourLabel,
  layoutColumns,
  sanitizeSpan,
  snapDown,
  snapNearest,
  spanLabel,
  type Span,
} from '../../lib/planner'

/**
 * Daily planner: one day, midnight to midnight, in half-hour rows.
 *
 * Time blocks are real nodes (`plannerEvent`, content `block+`) laid over the
 * grid, so their text is ordinary editor content — marks, lists, slash menu,
 * footnotes, card highlights all work inside one. What the grid adds is the
 * pointer model of a calendar:
 *
 * - drag on empty grid → a block grows with the pointer, then opens for typing
 * - drag a block → move it; drag its top/bottom edge → resize it
 * - click a block → select it (Backspace deletes, Enter or typing edits)
 * - double-click a block → caret at that spot; Escape → back to selected
 * - double-click empty grid → a half-hour block
 *
 * A block is only typed into after a double-click (or Enter), so dragging one
 * never drops a caret into it by accident. Overlapping blocks share the width
 * (layoutColumns); the geometry rides on node decorations as CSS variables, so
 * a change to one block reflows its neighbours in the same transaction.
 *
 * A drag updates the document live without touching undo history, and on
 * release swaps the original back and applies the result as one undoable step.
 */

const EVENT = 'plannerEvent'
const PLANNER = 'planner'

/** Event node views by their DOM, for the planner's pointer handling. */
const eventViews = new WeakMap<HTMLElement, EventView>()

const spanOf = (n: PMNode): Span => ({ start: n.attrs.start as number, end: n.attrs.end as number })

/** Park the caret after the planner and let go of focus, so no block stays in
 * editing and nothing typed lands off-screen below a tall planner. */
function leavePlanner(view: EditorView, plannerPos: number) {
  const { state } = view
  const planner = state.doc.nodeAt(plannerPos)
  if (!planner) return
  const after = plannerPos + planner.nodeSize
  view.dispatch(state.tr.setSelection(Selection.near(state.doc.resolve(after), 1)))
  ;(view.dom as HTMLElement).blur()
}

/** Caret into a block — at `at` when that lies inside it, else at its end. */
function editEvent(view: EditorView, pos: number, at?: number) {
  const { state } = view
  const node = state.doc.nodeAt(pos)
  if (!node || node.type.name !== EVENT) return
  const inside = (p: number) => p > pos && p < pos + node.nodeSize - 1
  let sel: Selection | null = null
  if (at != null && inside(at)) {
    const near = TextSelection.near(state.doc.resolve(at))
    if (inside(near.from)) sel = near
  }
  sel ??= TextSelection.near(state.doc.resolve(pos + node.nodeSize - 1), -1)
  view.dispatch(state.tr.setSelection(sel))
  view.focus()
}

function deleteEvent(view: EditorView, pos: number) {
  const { state } = view
  const node = state.doc.nodeAt(pos)
  if (!node || node.type.name !== EVENT) return
  const plannerPos = state.doc.resolve(pos).before()
  const tr = closeHistory(state.tr.delete(pos, pos + node.nodeSize))
  const planner = tr.doc.nodeAt(plannerPos)
  if (planner) tr.setSelection(Selection.near(tr.doc.resolve(plannerPos + planner.nodeSize), 1))
  view.dispatch(tr)
  ;(view.dom as HTMLElement).blur()
}

/** The block the selection is on: selected as a whole, or being typed in. */
function currentEvent(state: EditorState): { pos: number; node: PMNode; selected: boolean } | null {
  const sel = state.selection
  if (sel instanceof NodeSelection && sel.node.type.name === EVENT) {
    return { pos: sel.from, node: sel.node, selected: true }
  }
  const { $from } = sel
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type.name === EVENT) return { pos: $from.before(d), node: $from.node(d), selected: false }
  }
  return null
}

// -- time block --------------------------------------------------------------

class EventView implements NodeView {
  dom: HTMLElement
  contentDOM: HTMLElement
  private time: HTMLElement

  constructor(
    public node: PMNode,
    public getPos: () => number | undefined,
  ) {
    const el = (cls: string, tag = 'div') => {
      const e = document.createElement(tag)
      e.className = cls
      return e
    }
    this.dom = el('planner-event')
    this.dom.dataset.type = 'planner-event'
    const top = el('pe-handle pe-top')
    const bottom = el('pe-handle pe-bottom')
    this.time = el('pe-time')
    const del = el('pe-del', 'button') as HTMLButtonElement
    del.type = 'button'
    del.tabIndex = -1
    del.title = 'Delete block'
    del.setAttribute('aria-label', 'Delete block')
    del.innerHTML =
      '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>'
    for (const chrome of [top, bottom, this.time, del]) chrome.contentEditable = 'false'
    this.contentDOM = el('pe-body')
    this.dom.append(top, this.contentDOM, this.time, del, bottom)
    eventViews.set(this.dom, this)
    this.render()
  }

  private render() {
    this.time.textContent = spanLabel(spanOf(this.node))
  }

  update(node: PMNode) {
    if (node.type !== this.node.type) return false
    this.node = node
    this.render()
    return true
  }

  ignoreMutation(m: MutationRecord | { type: 'selection'; target: globalThis.Node }) {
    if (m.type === 'selection') return false
    return !this.contentDOM.contains(m.target)
  }

  destroy() {
    eventViews.delete(this.dom)
  }
}

// -- the day -------------------------------------------------------------------

type DragKind = 'create' | 'move' | 'top' | 'bottom'

interface Drag {
  kind: DragKind
  x0: number
  y0: number
  y: number
  moved: boolean
  /** The block being shaped; null until a create drag has produced one. */
  pos: number | null
  orig: Span | null
  cur: Span | null
  /** Minutes between the pointer and a moved block's start. */
  grab: number
  /** The slot a create drag started in. */
  anchor: number
  /** Whether the block was being typed in when the drag began. */
  wasEditing: boolean
}

/** Pointer events the planner answers itself; keys, input and clipboard
 * always go through ProseMirror. */
const POINTER = new Set(['mousedown', 'mouseup', 'click', 'dblclick', 'touchstart'])

class PlannerView implements NodeView {
  dom: HTMLElement
  contentDOM: HTMLElement
  private drag: Drag | null = null
  private raf = 0

  constructor(
    public node: PMNode,
    private view: EditorView,
    private getPos: () => number | undefined,
  ) {
    this.dom = document.createElement('div')
    this.dom.className = 'planner'
    this.dom.dataset.type = 'planner'
    const hours = document.createElement('div')
    hours.className = 'planner-hours'
    hours.contentEditable = 'false'
    for (let h = 0; h < 24; h++) {
      const label = document.createElement('span')
      label.textContent = hourLabel(h)
      label.style.top = `${PLANNER_PAD + h * 60 * PX_PER_MIN}px`
      hours.appendChild(label)
    }
    this.contentDOM = document.createElement('div')
    this.contentDOM.className = 'planner-events'
    this.dom.append(hours, this.contentDOM)
    this.dom.addEventListener('mousedown', this.onDown)
    this.dom.addEventListener('dblclick', this.onDouble)
    this.dom.addEventListener('click', this.onClick)
  }

  update(node: PMNode) {
    if (node.type !== this.node.type) return false
    this.node = node
    return true
  }

  stopEvent(e: Event) {
    if (!POINTER.has(e.type)) return false
    const target = e.target as globalThis.Node | null
    const el = target?.nodeType === 1 ? (target as Element) : target?.parentElement
    if (!el) return true
    // Typing in a block: the text behaves like any other text.
    const ev = el.closest('.planner-event')
    return !(ev?.classList.contains('is-editing') && el.closest('.pe-body'))
  }

  ignoreMutation(m: MutationRecord | { type: 'selection'; target: globalThis.Node }) {
    if (m.type === 'selection') return false
    return !this.contentDOM.contains(m.target)
  }

  destroy() {
    this.dom.removeEventListener('mousedown', this.onDown)
    this.dom.removeEventListener('dblclick', this.onDouble)
    this.dom.removeEventListener('click', this.onClick)
    this.finish(false)
  }

  // -- geometry ----------------------------------------------------------------

  private minuteAt(clientY: number) {
    const top = this.contentDOM.getBoundingClientRect().top
    return Math.min(DAY_MIN, Math.max(0, (clientY - top) / PX_PER_MIN))
  }

  private scroller(): HTMLElement | null {
    return (this.dom.closest('.page-scroll') as HTMLElement | null) ?? (document.scrollingElement as HTMLElement | null)
  }

  // -- pointer -----------------------------------------------------------------

  private onDown = (e: MouseEvent) => {
    if (e.button !== 0 || !this.view.editable || this.drag) return
    const t = e.target as HTMLElement
    if (t.closest('.pe-del')) {
      e.preventDefault()
      return
    }
    const evEl = t.closest<HTMLElement>('.planner-event')
    const base = { x0: e.clientX, y0: e.clientY, y: e.clientY, moved: false, cur: null, grab: 0, anchor: 0 }
    if (evEl) {
      const handle = t.closest('.pe-handle')
      const editing = evEl.classList.contains('is-editing')
      if (editing && !handle && t.closest('.pe-body')) return // native caret & selection
      const pos = eventViews.get(evEl)?.getPos()
      const node = pos == null ? null : this.view.state.doc.nodeAt(pos)
      if (pos == null || !node) return
      e.preventDefault()
      const orig = spanOf(node)
      this.begin({
        ...base,
        kind: handle ? (handle.classList.contains('pe-top') ? 'top' : 'bottom') : 'move',
        pos,
        orig,
        grab: this.minuteAt(e.clientY) - orig.start,
        wasEditing: editing,
      })
      return
    }
    if (t !== this.contentDOM) return
    e.preventDefault()
    this.begin({
      ...base,
      kind: 'create',
      pos: null,
      orig: null,
      anchor: snapDown(this.minuteAt(e.clientY)),
      wasEditing: false,
    })
  }

  private begin(drag: Drag) {
    this.drag = drag
    window.addEventListener('mousemove', this.onMove)
    window.addEventListener('mouseup', this.onUp)
    window.addEventListener('keydown', this.onKey, true)
  }

  private onMove = (e: MouseEvent) => {
    const d = this.drag
    if (!d) return
    d.y = e.clientY
    if (!d.moved) {
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 3) return
      d.moved = true
      this.dom.classList.add('is-dragging')
      this.raf = requestAnimationFrame(this.autoScroll)
    }
    this.apply()
  }

  private onUp = () => this.finish(true)

  private onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !this.drag) return
    e.preventDefault()
    e.stopPropagation()
    this.finish(false)
  }

  /** Near the scroller's edges, scroll the page under a drag so a block can
   * travel the whole day. */
  private autoScroll = () => {
    const d = this.drag
    if (!d) return
    const sc = this.scroller()
    if (sc) {
      const r = sc === document.scrollingElement ? { top: 0, bottom: window.innerHeight } : sc.getBoundingClientRect()
      const edge = 56
      const over = d.y < r.top + edge ? d.y - (r.top + edge) : d.y > r.bottom - edge ? d.y - (r.bottom - edge) : 0
      if (over) {
        const before = sc.scrollTop
        sc.scrollTop += Math.max(-18, Math.min(18, over / 3))
        if (sc.scrollTop !== before) this.apply()
      }
    }
    this.raf = requestAnimationFrame(this.autoScroll)
  }

  /** The span the pointer currently describes. */
  private target(d: Drag): Span {
    const m = this.minuteAt(d.y)
    switch (d.kind) {
      case 'create':
        return m >= d.anchor
          ? { start: d.anchor, end: Math.min(DAY_MIN, Math.max(d.anchor + SNAP_MIN, Math.ceil(m / SNAP_MIN) * SNAP_MIN)) }
          : { start: snapDown(m), end: d.anchor + SNAP_MIN }
      case 'move': {
        const len = d.orig!.end - d.orig!.start
        const start = Math.min(DAY_MIN - len, Math.max(0, snapNearest(m - d.grab)))
        return { start, end: start + len }
      }
      case 'top':
        return { start: Math.min(d.orig!.end - SNAP_MIN, Math.max(0, snapNearest(m))), end: d.orig!.end }
      case 'bottom':
        return { start: d.orig!.start, end: Math.max(d.orig!.start + SNAP_MIN, Math.min(DAY_MIN, snapNearest(m))) }
    }
  }

  private apply() {
    const d = this.drag
    if (!d) return
    const span = this.target(d)
    if (d.cur && d.cur.start === span.start && d.cur.end === span.end) return
    d.cur = span
    const { state } = this.view
    if (d.pos == null) {
      d.pos = this.insertionPos(span.start)
      if (d.pos == null) return
      const block = state.schema.nodes[EVENT].create(span, state.schema.nodes.paragraph.create())
      this.view.dispatch(state.tr.insert(d.pos, block).setMeta('addToHistory', false))
    } else {
      const node = state.doc.nodeAt(d.pos)
      if (!node) return
      this.view.dispatch(state.tr.setNodeMarkup(d.pos, undefined, { ...node.attrs, ...span }).setMeta('addToHistory', false))
    }
    ;(this.view.nodeDOM(d.pos) as HTMLElement | null)?.classList.add('is-active')
  }

  /** Where a block starting at `start` goes, keeping the document in time
   * order — so reading it, copying it, or arrowing through it follows the day. */
  private insertionPos(start: number): number | null {
    const base = this.getPos()
    const planner = base == null ? null : this.view.state.doc.nodeAt(base)
    if (base == null || !planner) return null
    let pos = base + planner.nodeSize - 1
    planner.forEach((child, offset) => {
      if (pos === base + planner.nodeSize - 1 && (child.attrs.start as number) > start) pos = base + 1 + offset
    })
    return pos
  }

  private finish(commit: boolean) {
    const d = this.drag
    if (!d) return
    this.drag = null
    cancelAnimationFrame(this.raf)
    window.removeEventListener('mousemove', this.onMove)
    window.removeEventListener('mouseup', this.onUp)
    window.removeEventListener('keydown', this.onKey, true)
    this.dom.classList.remove('is-dragging')
    if (d.pos != null) (this.view.nodeDOM(d.pos) as HTMLElement | null)?.classList.remove('is-active')
    if (!this.view.dom.isConnected) return
    const { view } = this

    if (!d.moved) {
      if (d.kind === 'create') {
        // A click on the empty grid: put down whatever was being edited.
        const base = this.getPos()
        const cur = currentEvent(view.state)
        if (base != null && cur && cur.pos > base && cur.pos < base + this.node.nodeSize) leavePlanner(view, base)
      } else if (d.pos != null && !d.wasEditing) {
        view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, d.pos)))
        view.focus()
      }
      return
    }
    if (d.pos == null || !d.cur) return
    const node = view.state.doc.nodeAt(d.pos)
    if (!node) return

    // Undo the live preview off the record, then redo it as one step.
    if (d.kind === 'create') {
      view.dispatch(view.state.tr.delete(d.pos, d.pos + node.nodeSize).setMeta('addToHistory', false))
      if (!commit) return
      const tr = closeHistory(view.state.tr.insert(d.pos, node))
      tr.setSelection(TextSelection.create(tr.doc, d.pos + 2))
      view.dispatch(tr)
      view.focus()
      return
    }
    view.dispatch(view.state.tr.setNodeMarkup(d.pos, undefined, { ...node.attrs, ...d.orig }).setMeta('addToHistory', false))
    if (!commit) return
    // Its own undo step, however quickly the next gesture follows.
    const tr = closeHistory(view.state.tr.setNodeMarkup(d.pos, undefined, { ...node.attrs, ...d.cur }))
    if (!d.wasEditing) tr.setSelection(NodeSelection.create(tr.doc, d.pos))
    view.dispatch(tr)
    view.focus()
  }

  private onDouble = (e: MouseEvent) => {
    if (!this.view.editable) return
    const t = e.target as HTMLElement
    if (t.closest('.pe-del, .pe-handle')) return
    const evEl = t.closest<HTMLElement>('.planner-event')
    if (evEl) {
      if (evEl.classList.contains('is-editing')) return // native word selection
      const pos = eventViews.get(evEl)?.getPos()
      if (pos == null) return
      e.preventDefault()
      editEvent(this.view, pos, this.view.posAtCoords({ left: e.clientX, top: e.clientY })?.pos)
      return
    }
    if (t !== this.contentDOM) return
    e.preventDefault()
    // A half-hour block in the row that was double-clicked.
    const start = Math.min(DAY_MIN - SLOT_MIN, Math.floor(this.minuteAt(e.clientY) / SLOT_MIN) * SLOT_MIN)
    const pos = this.insertionPos(start)
    if (pos == null) return
    const { state } = this.view
    const block = state.schema.nodes[EVENT].create({ start, end: start + SLOT_MIN }, state.schema.nodes.paragraph.create())
    const tr = closeHistory(state.tr.insert(pos, block))
    tr.setSelection(TextSelection.create(tr.doc, pos + 2))
    this.view.dispatch(tr)
    this.view.focus()
  }

  private onClick = (e: MouseEvent) => {
    const del = (e.target as HTMLElement).closest('.pe-del')
    if (!del || !this.view.editable) return
    e.preventDefault()
    const evEl = del.closest<HTMLElement>('.planner-event')
    const pos = evEl ? eventViews.get(evEl)?.getPos() : undefined
    if (pos != null) deleteEvent(this.view, pos)
  }
}

// -- layout --------------------------------------------------------------------

/** Each block's place on the grid, as CSS variables on its node: its minutes
 * and its column among the blocks it overlaps. */
function buildLayout(doc: PMNode): DecorationSet {
  const decos: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name === PLANNER) {
      const spans: Span[] = []
      const at: number[] = []
      node.forEach((child, offset) => {
        spans.push(spanOf(child))
        at.push(pos + 1 + offset)
      })
      const cols = layoutColumns(spans)
      spans.forEach((s, i) => {
        const len = s.end - s.start
        const size = len <= SNAP_MIN ? ' is-tiny' : len <= SLOT_MIN ? ' is-short' : ''
        decos.push(
          Decoration.node(at[i], at[i] + node.child(i).nodeSize, {
            class: `pe-laid${size}`,
            style: `--s:${s.start};--e:${s.end};--col:${cols[i].col};--cols:${cols[i].cols}`,
          }),
        )
      })
      return false
    }
    // Planners can sit inside containers (callouts, toggles); never in text.
    return !node.isTextblock
  })
  return DecorationSet.create(doc, decos)
}

const plannerKey = new PluginKey<DecorationSet>('planner')

const plannerPlugin = () =>
  new Plugin<DecorationSet>({
    key: plannerKey,
    state: {
      init: (_, state) => buildLayout(state.doc),
      apply: (tr, old) => (tr.docChanged ? buildLayout(tr.doc) : old),
    },
    props: {
      decorations(state) {
        const base = plannerKey.getState(state)
        const cur = currentEvent(state)
        if (!base || !cur || cur.selected) return base
        return base.add(state.doc, [
          Decoration.node(cur.pos, cur.pos + cur.node.nodeSize, { class: 'is-editing' }),
        ])
      },
      handleKeyDown(view, e) {
        const cur = currentEvent(view.state)
        if (!cur || e.isComposing) return false
        if (cur.selected) {
          if (e.key === 'Enter') {
            editEvent(view, cur.pos)
            return true
          }
          if (e.key === 'Escape') {
            leavePlanner(view, view.state.doc.resolve(cur.pos).before())
            return true
          }
          if (e.key === 'Backspace' || e.key === 'Delete') {
            deleteEvent(view, cur.pos)
            return true
          }
          // Typing on a selected block types into it.
          if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
            editEvent(view, cur.pos)
            view.dispatch(view.state.tr.insertText(e.key))
            return true
          }
          return false
        }
        if (e.key === 'Escape') {
          view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, cur.pos)))
          return true
        }
        // Backspace in an empty block removes the block.
        if (e.key === 'Backspace' && view.state.selection.empty) {
          const only = cur.node.childCount === 1 ? cur.node.firstChild : null
          if (only?.isTextblock && only.content.size === 0) {
            deleteEvent(view, cur.pos)
            return true
          }
        }
        return false
      },
    },
  })

// -- nodes -----------------------------------------------------------------------

const minuteAttr = (name: 'start' | 'end', fallback: number) => ({
  default: fallback,
  parseHTML: (el: HTMLElement) => Number(el.getAttribute(`data-${name}`)) || fallback,
  renderHTML: (attrs: Record<string, unknown>) => ({ [`data-${name}`]: attrs[name] }),
})

export const PlannerEvent = Node.create({
  name: EVENT,
  content: 'block+',
  isolating: true,
  defining: true,
  selectable: true,
  draggable: false,

  addAttributes() {
    return { start: minuteAttr('start', 9 * 60), end: minuteAttr('end', 10 * 60) }
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-type="planner-event"]',
        getAttrs: el => sanitizeSpan(Number((el as HTMLElement).dataset.start), Number((el as HTMLElement).dataset.end)),
      },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'planner-event' }), 0]
  },

  addNodeView() {
    return ({ node, getPos }) => new EventView(node, getPos as () => number | undefined)
  },
})

export const Planner = Node.create({
  name: PLANNER,
  group: 'block',
  content: `${EVENT}*`,
  isolating: true,
  selectable: true,
  draggable: false,
  // No raised priority here: node order in the schema follows extension
  // priority, and a planner ahead of the paragraph becomes the default block
  // — every `block+` that ProseMirror fills (a new table cell) got a planner.
  // The keymap that must run early lives in PlannerKeys instead.

  parseHTML() {
    return [{ tag: 'div[data-type="planner"]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'planner' }), 0]
  },

  addNodeView() {
    return ({ node, editor, getPos }) => new PlannerView(node, editor.view, getPos as () => number | undefined)
  },

})

/** The planner's keys, ahead of the editor's own keymaps: a selected block
 * owns Backspace, Enter and Escape. */
export const PlannerKeys = Extension.create({
  name: 'plannerKeys',
  priority: 1100,
  addProseMirrorPlugins() {
    return [plannerPlugin()]
  },
})
