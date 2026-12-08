import { Extension, type JSONContent } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { DOMSerializer, Slice, type Fragment, type Schema } from '@tiptap/pm/model'
import { stripVaultPlumbing } from '../lib/copy'
import { docToMarkdown, markdownToDoc } from '../lib/markdown'
import { nodesToPlainText, nodesToRawText } from '../lib/plain-text'
import { useStore } from '../store/store'

/**
 * What a copy out of the editor puts on the clipboard.
 *
 * A clipboard holds two flavors, and the paste target picks one: rich apps
 * (mail, docs) read the HTML, plain fields read the text.
 *
 * - The TEXT flavor is plain text by default — only the words (see
 *   plain-text.ts). With "Copy as markdown" on it is the app's own markdown
 *   instead: math as `$…$`, footnotes as `^[…]`, mentions as wikilinks.
 * - The HTML flavor stays ProseMirror's, so pasting back into Arete keeps full
 *   fidelity. Footnotes render as empty `<sup>`s there (their numbers are a
 *   screen-only decoration), so the copy writes the numbers in and lists the
 *   notes after the text; a paste back into Arete drops that list again.
 *
 * A selection inside ONE block copies as that block's text alone. The slice
 * would otherwise carry its wrappers: a few words of a list item arrived as a
 * one-item list (`- …`), part of a code block as a fenced block.
 */

/** Drop footnote nodes from a JSON fragment (the copy toggle, off). */
export function stripFootnotes(nodes: JSONContent[]): JSONContent[] {
  return nodes
    .filter(n => n.type !== 'footnote')
    .map(n => (n.content ? { ...n, content: stripFootnotes(n.content) } : n))
}

const INLINE_TYPES = new Set(['text', 'hardBreak', 'mathInline', 'footnote', 'pageMention', 'priority'])
const isInline = (n: JSONContent) => INLINE_TYPES.has(n.type ?? '')

/** Markdown for a run of block/inline JSON nodes, honoring the footnote
 * setting. Inline-only fragments (a mid-paragraph selection) get wrapped. */
export function nodesToClipboardMarkdown(nodes: JSONContent[]): string {
  const store = useStore.getState()
  const content = stripVaultPlumbing(store.copyFootnotes ? nodes : stripFootnotes(nodes))
  const blocks = content.every(isInline) ? [{ type: 'paragraph', content }] : content
  const titleOf = (id: string) => store.pages[id]?.title ?? null
  return docToMarkdown({ type: 'doc', content: blocks }, titleOf)
}

/** The text flavor for these nodes, per the copy settings. `code` marks a
 * selection taken from inside a code block: its characters, verbatim. */
export function nodesToClipboardText(nodes: JSONContent[], opts: { code?: boolean } = {}): string {
  if (opts.code) return nodesToRawText(nodes)
  const store = useStore.getState()
  if (store.copyAsMarkdown) return nodesToClipboardMarkdown(nodes)
  return nodesToPlainText(nodes, id => store.pages[id]?.title ?? null, store.copyFootnotes)
}

/** Slices unwrapped from inside a code block — read by the text serializer,
 * which receives the very slice transformCopied returned. */
const codeSlices = new WeakSet<Slice>()

/** A selection that stays inside one textblock, as that block's inline
 * content alone; anything else unchanged. */
export function unwrapSingleBlock(slice: Slice): Slice {
  let frag = slice.content
  const open = Math.min(slice.openStart, slice.openEnd)
  for (let depth = 0; depth < open && frag.childCount === 1; depth++) {
    const only = frag.firstChild!
    if (only.isTextblock) {
      const out = new Slice(only.content, 0, 0)
      if (only.type.spec.code) codeSlices.add(out)
      return out
    }
    frag = only.content
  }
  return slice
}

const NOTES_ATTR = 'data-arete-clip-notes'

/** The HTML flavor, with footnote numbers written in and the notes after. */
class ClipboardSerializer extends DOMSerializer {
  constructor(private schema: Schema) {
    const base = DOMSerializer.fromSchema(schema)
    super(base.nodes, base.marks)
  }

  serializeFragment(
    fragment: Fragment,
    options: { document?: Document } = {},
    target?: HTMLElement | DocumentFragment,
  ): HTMLElement | DocumentFragment {
    // Nested calls (a node's children) pass their target; only the top-level
    // call is the whole copy.
    if (target) return super.serializeFragment(fragment, options, target)
    const dom = super.serializeFragment(fragment, options)
    if (!useStore.getState().copyFootnotes) return dom
    const refs = [...dom.querySelectorAll('sup[data-footnote]')]
    if (!refs.length) return dom
    const doc = options.document ?? document
    const notes = doc.createElement('div')
    notes.setAttribute(NOTES_ATTR, '')
    notes.appendChild(doc.createElement('p')).appendChild(doc.createElement('br'))
    refs.forEach((ref, i) => {
      const n = `[${i + 1}]`
      ref.textContent = n
      notes.appendChild(this.noteDom(ref.getAttribute('data-md') ?? '', n, options, doc))
    })
    dom.appendChild(notes)
    return dom
  }

  /** One note, rendered from its markdown so lists and links stay rich. */
  private noteDom(md: string, n: string, options: { document?: Document }, doc: Document): Node {
    const wrap = doc.createElement('div')
    try {
      const node = this.schema.nodeFromJSON(markdownToDoc(md, () => null).content)
      wrap.appendChild(super.serializeFragment(node.content, options))
    } catch {
      wrap.appendChild(doc.createElement('p')).textContent = md
    }
    const first = wrap.firstElementChild
    const lead = doc.createTextNode(n + ' ')
    if (first?.tagName === 'P') first.insertBefore(lead, first.firstChild)
    else wrap.insertBefore(doc.createElement('p'), first).appendChild(lead)
    return wrap
  }
}

/** Arete reading its own copy back: the notes list is for other apps, and
 * the footnote nodes it belongs to come back on their own. */
function dropClipboardNotes(html: string): string {
  if (!html.includes(NOTES_ATTR)) return html
  const tpl = document.createElement('template')
  tpl.innerHTML = html
  tpl.content.querySelectorAll(`[${NOTES_ATTR}]`).forEach(el => el.remove())
  return tpl.innerHTML
}

export const ClipboardMarkdown = Extension.create({
  name: 'clipboardMarkdown',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('clipboardMarkdown'),
        props: {
          transformCopied: unwrapSingleBlock,
          clipboardSerializer: new ClipboardSerializer(this.editor.schema),
          transformPastedHTML: dropClipboardNotes,
          clipboardTextSerializer: (slice: Slice) => {
            const json = (slice.content.toJSON() ?? []) as JSONContent[] | JSONContent
            const nodes = Array.isArray(json) ? json : [json]
            return nodesToClipboardText(nodes, { code: codeSlices.has(slice) })
          },
        },
      }),
    ]
  },
})
