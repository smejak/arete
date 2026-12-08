import type { JSONContent } from '@tiptap/core'
import { markdownToDoc } from './markdown'
import { spanLabel } from './planner'

/**
 * Text for pasting somewhere that is not Arete: the words, and nothing that
 * only a markdown reader understands. No list markers, heading hashes, code
 * fences, emphasis stars or inline HTML — those are what the "Copy as
 * markdown" setting is for.
 *
 * Footnotes are the exception that earns syntax: a citation is part of what
 * the text says. Each becomes `[n]` where it sits, numbered from 1 in the
 * copied text (the page's own numbers mean nothing to whoever receives it),
 * and the notes follow the text in the same order.
 */

type TitleResolver = (pageId: string) => string | null

const INLINE = new Set(['text', 'hardBreak', 'mathInline', 'footnote', 'pageMention', 'priority'])
const isInline = (n: JSONContent) => INLINE.has(n.type ?? '')

interface Ctx {
  titleOf: TitleResolver
  /** Called per footnote in reading order; returns the marker to write. Null
   * drops footnotes entirely (the "Copy includes footnotes" toggle, off). */
  footnote: ((md: string) => string) | null
}

function inlineText(n: JSONContent, ctx: Ctx): string {
  switch (n.type) {
    case 'text':
      return n.text ?? ''
    case 'hardBreak':
      return '\n'
    case 'mathInline':
      return ((n.attrs?.latex as string) ?? '').trim()
    case 'pageMention': {
      const id = n.attrs?.pageId as string | undefined
      return (id && ctx.titleOf(id)) || ''
    }
    case 'footnote':
      return ctx.footnote ? ctx.footnote((n.attrs?.md as string) ?? '') : ''
    default:
      return ''
  }
}

/** A run of inline nodes as text. A break at the very end of a block ends
 * nothing — the block's own line ends there — so it writes no blank line. */
function inlines(nodes: JSONContent[] | undefined, ctx: Ctx): string {
  const list = nodes ?? []
  let end = list.length
  while (end > 0 && list[end - 1].type === 'hardBreak') end--
  return list.slice(0, end).map(n => inlineText(n, ctx)).join('')
}

/** One block as lines of text, or null when it has no text to give. */
function blockText(n: JSONContent, ctx: Ctx): string | null {
  switch (n.type) {
    case 'paragraph':
    case 'heading':
    case 'codeBlock':
      return inlines(n.content, ctx)
    case 'mathBlock':
      return String(n.attrs?.latex ?? '')
    case 'blockRef':
      return String(n.attrs?.text ?? '')
    case 'pageLink':
    case 'databaseBlock': {
      const id = n.attrs?.pageId as string | undefined
      return (id && ctx.titleOf(id)) || null
    }
    case 'table':
      return (n.content ?? [])
        .map(row =>
          (row.content ?? [])
            .map(cell => blocksText(cell.content ?? [], ctx).replace(/\n+/g, ' '))
            .join('\t'),
        )
        .join('\n')
    case 'planner':
      // A day reads as its schedule: one line per block, time first.
      return (
        [...(n.content ?? [])]
          .sort((a, b) => Number(a.attrs?.start) - Number(b.attrs?.start))
          .map(ev => {
            const text = blocksText(ev.content ?? [], ctx).replace(/\n+/g, ' ')
            return `${spanLabel({ start: Number(ev.attrs?.start), end: Number(ev.attrs?.end) })}  ${text}`.trimEnd()
          })
          .join('\n') || null
      )
    case 'horizontalRule':
    case 'imageBlock':
    case 'htmlBlock':
    case 'audioBlock':
    case 'progressBlock':
    case 'groupRef':
      return null
    default:
      // Containers — lists, items, quotes, callouts, toggles: their children,
      // a line each.
      return n.content ? blocksText(n.content, ctx) : null
  }
}

function blocksText(nodes: JSONContent[], ctx: Ctx): string {
  if (nodes.every(isInline)) return inlines(nodes, ctx)
  return nodes
    .map(n => (isInline(n) ? inlineText(n, ctx) : blockText(n, ctx)))
    .filter((t): t is string => t !== null)
    .join('\n')
}

/** A footnote's markdown body, as plain text (it can hold lists, math…). */
function noteText(md: string, titleOf: TitleResolver): string {
  const doc = markdownToDoc(md, () => null).content
  // Markdown hard breaks are two trailing spaces, and the parser leaves them
  // on the text; they mean nothing once the line has ended.
  return blocksText(doc.content ?? [], { titleOf, footnote: null })
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .replace(/\n+$/, '')
}

export function nodesToPlainText(
  nodes: JSONContent[],
  titleOf: TitleResolver,
  withFootnotes: boolean,
): string {
  const notes: string[] = []
  const ctx: Ctx = {
    titleOf,
    footnote: withFootnotes
      ? md => {
          notes.push(md)
          return `[${notes.length}]`
        }
      : null,
  }
  const body = blocksText(nodes, ctx).replace(/\n+$/, '')
  if (!notes.length) return body
  return body + '\n\n' + notes.map((md, i) => `[${i + 1}] ${noteText(md, titleOf)}`).join('\n')
}

/** The literal characters of a code selection — no escaping, no fences. */
export function nodesToRawText(nodes: JSONContent[]): string {
  return nodes.map(n => (n.type === 'hardBreak' ? '\n' : n.text ?? '')).join('')
}
