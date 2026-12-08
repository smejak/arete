import type { JSONContent } from '@tiptap/core'
import type { ExpandScope, Page } from '../store/types'
import { docToMarkdown } from './markdown'
import { blockText, normText } from './blocks'
import { groupBlocks, type TagDef } from './tags'
import type { Pages } from './tree'

/**
 * A page as markdown, for the clipboard.
 *
 * The body only — frontmatter carries vault plumbing (ids, order, sync
 * bookkeeping) that means nothing outside the folder it came from, and so do
 * card highlights and block tags/ids, which go too. Everything else is
 * exactly what the file holds, pointers included: a wikilink stays a
 * wikilink, an embed stays its media line.
 *
 * References are the one thing worth a choice. On screen they should stay
 * pointers — that is what they are. But text pasted elsewhere has no vault to
 * resolve them against, so `expandRefs` swaps each one for the markdown of
 * what it points at, in place. How far that reaches is the scope (Arete
 * Settings): text block references; @-mentions and page links, whose whole
 * page inlines under a title heading; owned subpages, recursively. A page
 * mid-expansion never expands again inside itself — a mention cycle stays a
 * pointer at the point of re-entry.
 */

export const FULL_EXPAND: ExpandScope = { blockRefs: true, mentions: true, subpages: true }

/** Heading marking an inlined page: h2 at the top, h3 within an expansion
 * (the serializer caps markdown headings at three levels). */
const titleHeading = (title: string, depth: number): JSONContent => ({
  type: 'heading',
  attrs: { level: Math.min(2 + depth, 3) },
  content: [{ type: 'text', text: title || 'Untitled' }],
})

/** A page's blocks, expanded under its title heading — or null when the page
 * is missing or already open somewhere up this expansion (a cycle). */
function expandPage(
  pageId: string,
  pages: Pages,
  registry: TagDef[],
  scope: ExpandScope,
  path: ReadonlySet<string>,
  depth: number,
): JSONContent[] | null {
  const page = pages[pageId]
  if (!page || path.has(pageId)) return null
  const next = new Set(path)
  next.add(pageId)
  return [
    titleHeading(page.title, depth),
    ...expandRefs(page.content?.content ?? [], pages, registry, scope, next, depth + 1),
  ]
}

/** Swap inline @-mentions for their page titles, collecting the ids in
 * reading order so the caller can inline those pages after the block. A
 * mention that will NOT expand (missing page, or a cycle) keeps its node —
 * it serializes as a wikilink, honestly still a pointer. */
function replaceMentions(
  node: JSONContent,
  pages: Pages,
  path: ReadonlySet<string>,
  found: string[],
): JSONContent {
  if (node.type === 'pageMention') {
    const id = node.attrs?.pageId as string
    if (!pages[id] || path.has(id)) return node
    if (!found.includes(id)) found.push(id)
    return { type: 'text', text: pages[id].title || 'Untitled' }
  }
  if (!node.content) return node
  return { ...node, content: node.content.map(c => replaceMentions(c, pages, path, found)) }
}

/** Substitute reference nodes for the content they point at, per the scope. */
function expandRefs(
  blocks: JSONContent[],
  pages: Pages,
  registry: TagDef[],
  scope: ExpandScope,
  path: ReadonlySet<string>,
  depth: number,
): JSONContent[] {
  const out: JSONContent[] = []
  for (const node of blocks) {
    if (scope.blockRefs && node.type === 'blockRef') {
      const target = findBlock(pages, node.attrs?.pageId as string, node.attrs?.text as string)
      // A reference whose text has moved on stays a pointer rather than
      // silently pasting the wrong paragraph.
      out.push(target ?? node)
      continue
    }
    if (scope.blockRefs && node.type === 'groupRef') {
      const tag = (node.attrs?.tag as string) ?? ''
      const order = registry.find(t => t.name === tag)?.order
      const members = groupBlocks(pages, tag, order)
      if (!members.length) {
        out.push(node)
        continue
      }
      // Copies, so they arrive without the tags that made them a group.
      for (const m of members) {
        out.push({ ...m.node, attrs: { ...(m.node.attrs ?? {}), tags: null, blockId: null } })
      }
      continue
    }
    if (node.type === 'pageLink') {
      // An owned block is a nested subpage; an unowned one is a link to a
      // page living elsewhere — the scope treats them separately.
      const wanted = node.attrs?.owner ? scope.subpages : scope.mentions
      const grown = wanted
        ? expandPage(node.attrs?.pageId as string, pages, registry, scope, path, depth)
        : null
      if (grown) out.push(...grown)
      else out.push(node)
      continue
    }
    if (scope.mentions) {
      // A mention is inline — its page cannot be spliced mid-sentence. The
      // mention itself becomes its title text, and the page's content lands
      // right after the block that mentioned it, in mention order.
      const found: string[] = []
      out.push(replaceMentions(node, pages, path, found))
      for (const id of found) {
        const grown = expandPage(id, pages, registry, scope, path, depth)
        if (grown) out.push(...grown)
      }
      continue
    }
    out.push(node)
  }
  return out
}

/** Drop what only the vault can read: card highlights (which serialize as
 * `<span data-card…>`) and block tags/ids (an `<!--arete …-->` line). The
 * text they sit on stays; the anchors mean nothing outside the folder. */
export function stripVaultPlumbing(nodes: JSONContent[]): JSONContent[] {
  return nodes.map(n => {
    const out: JSONContent = { ...n }
    if (n.marks) out.marks = n.marks.filter(m => m.type !== 'cardref')
    if (n.attrs && ('tags' in n.attrs || 'blockId' in n.attrs)) {
      out.attrs = { ...n.attrs, tags: null, blockId: null }
    }
    if (n.content) out.content = stripVaultPlumbing(n.content)
    return out
  })
}

function findBlock(pages: Pages, pageId: string, text: string): JSONContent | null {
  const page = pages[pageId]
  const want = normText(text ?? '')
  if (!page?.content?.content || !want) return null
  return page.content.content.find(b => normText(blockText(b)).includes(want)) ?? null
}

export function pageMarkdown(
  page: Page,
  pages: Pages,
  registry: TagDef[],
  opts: { expandRefs?: boolean; scope?: ExpandScope } = {},
): string {
  const blocks = page.content?.content ?? []
  const content = opts.expandRefs
    ? expandRefs(blocks, pages, registry, opts.scope ?? FULL_EXPAND, new Set([page.id]), 0)
    : blocks
  const titleOf = (id: string) => pages[id]?.title ?? null
  return docToMarkdown({ type: 'doc', content: stripVaultPlumbing(content) }, titleOf)
}

/** Clipboard write that works in the app and in a plain browser tab. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Clipboard API needs a focused document and a secure context; the
    // textarea route needs neither.
    try {
      const el = document.createElement('textarea')
      el.value = text
      el.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
      document.body.appendChild(el)
      el.select()
      const ok = document.execCommand('copy')
      el.remove()
      return ok
    } catch {
      return false
    }
  }
}
