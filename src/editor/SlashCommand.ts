import { Extension, type Editor, type Range } from '@tiptap/core'
import type { JSONContent } from '@tiptap/core'
import { PluginKey, TextSelection } from '@tiptap/pm/state'
import Suggestion, { type SuggestionOptions } from '@tiptap/suggestion'
import {
  Type,
  Heading1,
  Heading2,
  Heading3,
  ListTodo,
  List,
  ListCollapse,
  ListOrdered,
  TextQuote,
  Minus,
  Lightbulb,
  Sigma,
  Radical,
  SignalHigh,
  SquareCode,
  Superscript,
  Table,
  Grid2x2,
  CircleDashed,
  CalendarClock,
  Mic,
  AudioLines,
  FileCode2,
  FilePlus2,
  Image as ImageIcon,
  Link as LinkIcon,
  CornerDownRight,
  ClipboardPaste,
  type LucideIcon,
} from 'lucide-react'
import { blockPick, pagePick, useStore } from '../store/store'
import { groupBlocks } from '../lib/tags'

const groupOrder = (tag: string) =>
  useStore.getState().tagRegistry.find(t => t.name === tag)?.order
import { saveMedia } from '../lib/media'
import { probeDuration } from '../lib/audio'
import { emptyBar, PROGRESS_DEFAULT_SIZE } from '../lib/progress'
import { pickFile } from './nodes/Media'

export interface SlashItem {
  id: string
  title: string
  description: string
  icon: LucideIcon
  keywords: string[]
  section: 'Blocks' | 'Pages'
  run: (editor: Editor, range: Range) => void
}

/**
 * Delete the trigger text, then insert a block node. If the caret sits in an
 * empty top-level paragraph, the paragraph itself is replaced (no stray empty
 * line above the inserted block). Optionally place the caret `selectOffset`
 * positions into the inserted content.
 */
export function insertBlock(
  editor: Editor,
  range: Range,
  content: JSONContent,
  selectOffset?: number,
  /** Blocks whose node view claims focus itself pass `false` — TipTap's
   * `focus()` defers to rAF and would swallow the first keystrokes. */
  focus = true,
) {
  const opening = editor.chain()
  if (focus) opening.focus()
  opening.deleteRange(range).run()
  const sel = editor.state.selection
  const { $from } = sel
  const replaceParagraph =
    $from.depth === 1 && $from.parent.type.name === 'paragraph' && $from.parent.content.size === 0
  const from = replaceParagraph ? $from.before() : sel.from
  const to = replaceParagraph ? $from.after() : sel.from
  editor.chain().insertContentAt({ from, to }, content).run()
  if (selectOffset != null) {
    editor.chain().setTextSelection(from + selectOffset).focus().run()
  }
}

const ALL_ITEMS: SlashItem[] = [
  {
    id: 'text',
    title: 'Text',
    description: 'Plain paragraph',
    icon: Type,
    keywords: ['paragraph', 'plain', 'p'],
    section: 'Blocks',
    run: (editor, range) => editor.chain().focus().deleteRange(range).setParagraph().run(),
  },
  {
    id: 'h1',
    title: 'Heading 1',
    description: 'Large section heading',
    icon: Heading1,
    keywords: ['h1', 'title', '#'],
    section: 'Blocks',
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setNode('heading', { level: 1 }).run(),
  },
  {
    id: 'h2',
    title: 'Heading 2',
    description: 'Medium section heading',
    icon: Heading2,
    keywords: ['h2', 'subtitle', '##'],
    section: 'Blocks',
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setNode('heading', { level: 2 }).run(),
  },
  {
    id: 'h3',
    title: 'Heading 3',
    description: 'Small section heading',
    icon: Heading3,
    keywords: ['h3', '###'],
    section: 'Blocks',
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setNode('heading', { level: 3 }).run(),
  },
  {
    id: 'todo',
    title: 'To-do list',
    description: 'Track tasks with checkboxes',
    icon: ListTodo,
    keywords: ['task', 'checkbox', 'check', 'todo'],
    section: 'Blocks',
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleTaskList().run(),
  },
  {
    id: 'bullet',
    title: 'Bulleted list',
    description: 'Simple list with bullets',
    icon: List,
    keywords: ['unordered', 'ul', 'bullet', '-'],
    section: 'Blocks',
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleBulletList().run(),
  },
  {
    id: 'numbered',
    title: 'Numbered list',
    description: 'List with numbering',
    icon: ListOrdered,
    keywords: ['ordered', 'ol', 'numbers', '1.'],
    section: 'Blocks',
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleOrderedList().run(),
  },
  {
    id: 'toggle',
    title: 'Toggle list',
    description: 'Click to expand and collapse',
    icon: ListCollapse,
    keywords: ['collapse', 'expand', 'details', 'dropdown', '>'],
    section: 'Blocks',
    run: (editor, range) =>
      insertBlock(
        editor,
        range,
        { type: 'toggle', attrs: { open: true }, content: [{ type: 'paragraph' }] },
        2,
      ),
  },
  {
    id: 'quote',
    title: 'Quote',
    description: 'Set a line apart',
    icon: TextQuote,
    keywords: ['blockquote', 'citation', '"'],
    section: 'Blocks',
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleBlockquote().run(),
  },
  {
    id: 'callout',
    title: 'Callout',
    description: 'Emphasized block with an emoji',
    icon: Lightbulb,
    keywords: ['hint', 'aside', 'note', 'info'],
    section: 'Blocks',
    run: (editor, range) =>
      insertBlock(
        editor,
        range,
        { type: 'callout', attrs: { emoji: '💡' }, content: [{ type: 'paragraph' }] },
        2,
      ),
  },
  {
    id: 'divider',
    title: 'Divider',
    description: 'A quiet ridgeline between sections',
    icon: Minus,
    keywords: ['hr', 'rule', 'separator', 'line', '---'],
    section: 'Blocks',
    run: (editor, range) => editor.chain().focus().deleteRange(range).setHorizontalRule().run(),
  },
  {
    id: 'code',
    title: 'Code block',
    description: 'Monospaced, verbatim',
    icon: SquareCode,
    keywords: ['snippet', 'pre', '```'],
    section: 'Blocks',
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleCodeBlock().run(),
  },
  {
    id: 'table',
    title: 'Table',
    description: 'A database in table view',
    icon: Table,
    keywords: ['database', 'db', 'grid', 'rows', 'spreadsheet'],
    section: 'Blocks',
    run: (editor, range) => {
      const store = useStore.getState()
      const dbId = store.createDatabase({ parentId: store.activePageId })
      insertBlock(editor, range, { type: 'databaseBlock', attrs: { pageId: dbId, owner: true } })
      // Drop the atom's NodeSelection (the table is its own interactive
      // island) — park the caret in the paragraph after it instead.
      editor.commands.setTextSelection(Math.min(editor.state.selection.to + 1, editor.state.doc.content.size))
    },
  },
  {
    id: 'simple-table',
    title: 'Simple table',
    description: 'Plain rows and columns of text',
    icon: Grid2x2,
    keywords: ['markdown', 'grid', 'cells', 'columns', 'rows'],
    section: 'Blocks',
    run: (editor, range) =>
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertTable({ rows: 3, cols: 2, withHeaderRow: true })
        .run(),
  },
  {
    id: 'image',
    title: 'Image',
    description: 'Upload from your computer',
    icon: ImageIcon,
    keywords: ['picture', 'photo', 'png', 'jpg', 'media', 'upload'],
    section: 'Blocks',
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run()
      void pickFile('image/*').then(file => {
        if (!file) return
        void saveMedia(file, file.name).then(rec => {
          const sel = editor.state.selection
          insertBlock(editor, { from: sel.from, to: sel.to }, {
            type: 'imageBlock',
            attrs: { mediaId: rec.id, name: rec.name },
          })
        })
      })
    },
  },
  {
    id: 'html',
    title: 'HTML',
    description: 'Embed an interactive HTML file',
    icon: FileCode2,
    keywords: ['embed', 'iframe', 'web', 'media', 'file'],
    section: 'Blocks',
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run()
      void pickFile('.html,.htm').then(file => {
        if (!file) return
        void saveMedia(file, file.name).then(rec => {
          const sel = editor.state.selection
          insertBlock(editor, { from: sel.from, to: sel.to }, {
            type: 'htmlBlock',
            attrs: { mediaId: rec.id, name: rec.name },
          })
        })
      })
    },
  },
  {
    id: 'record',
    title: 'Voice recording',
    description: 'Record straight into the page',
    icon: Mic,
    keywords: ['audio', 'voice', 'record', 'mic', 'memo', 'dictate', 'sound'],
    section: 'Blocks',
    // No focus: the block's own controls take over, and refocusing the page
    // here would fight them.
    run: (editor, range) => {
      insertBlock(editor, range, { type: 'audioBlock', attrs: {} }, undefined, false)
      // Park the caret after the atom: left node-selected, the next keystroke
      // would replace the recorder instead of typing below it.
      editor.commands.setTextSelection(
        Math.min(editor.state.selection.to + 1, editor.state.doc.content.size),
      )
    },
  },
  {
    id: 'audio',
    title: 'Audio file',
    description: 'Add a clip from your computer',
    icon: AudioLines,
    keywords: ['sound', 'music', 'mp3', 'm4a', 'wav', 'media', 'upload', 'voice'],
    section: 'Blocks',
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run()
      void pickFile('audio/*').then(file => {
        if (!file) return
        void saveMedia(file, file.name).then(async rec => {
          const duration = await probeDuration(rec.blob)
          const sel = editor.state.selection
          insertBlock(editor, { from: sel.from, to: sel.to }, {
            type: 'audioBlock',
            attrs: { mediaId: rec.id, name: rec.name, duration },
          })
        })
      })
    },
  },
  {
    id: 'progress',
    title: 'Progress',
    description: 'Rings you click to move along',
    icon: CircleDashed,
    keywords: ['bar', 'ring', 'percent', 'goal', 'tracker', 'meter', 'dial', 'completion'],
    section: 'Blocks',
    run: (editor, range) => {
      // No focus: the first ring's title input claims it as the node view
      // mounts, and refocusing the page here would race that.
      insertBlock(
        editor,
        range,
        { type: 'progressBlock', attrs: { size: PROGRESS_DEFAULT_SIZE, bars: [emptyBar()] } },
        undefined,
        false,
      )
      // Park the caret after the atom: its NodeSelection would otherwise stick
      // (stopEvent swallows the click that would clear it), and a keystroke
      // landing before the title input is focused would replace the block.
      editor.commands.setTextSelection(
        Math.min(editor.state.selection.to + 1, editor.state.doc.content.size),
      )
    },
  },
  {
    id: 'planner',
    title: 'Daily planner',
    description: 'Plan the day in half-hour blocks',
    icon: CalendarClock,
    keywords: ['day', 'calendar', 'schedule', 'timeline', 'agenda', 'time', 'blocking', 'plan'],
    section: 'Blocks',
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run()
      const { $from } = editor.state.selection
      // A day can't sit inside one of its own blocks: from inside a time
      // block, the new planner goes after the one holding it.
      let host = -1
      for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.name === 'planner') host = d
      const replace =
        host === -1 && $from.depth === 1 && $from.parent.type.name === 'paragraph' && $from.parent.content.size === 0
      const from = host !== -1 ? $from.after(host) : replace ? $from.before() : $from.after()
      const to = replace ? $from.after() : from
      editor
        .chain()
        .insertContentAt({ from, to }, { type: 'planner' })
        .command(({ tr }) => {
          // Caret below the day, not inside it: blocks are drawn, not typed.
          tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(from + 2, tr.doc.content.size)), 1))
          return true
        })
        .run()
    },
  },
  {
    id: 'footnote',
    title: 'Footnote',
    description: 'A small note in the margin',
    icon: Superscript,
    keywords: ['^', 'sidenote', 'margin', 'note', 'annotation'],
    section: 'Blocks',
    run: (editor, range) => {
      const id = crypto.randomUUID()
      // No .focus(): the margin editor takes focus the moment it opens, and
      // refocusing the page here would race it and swallow the first keys.
      editor
        .chain()
        .deleteRange(range)
        .insertContent({ type: 'footnote', attrs: { id, md: '' } })
        .command(({ tr }) => {
          tr.setMeta('footnoteCreated', id)
          return true
        })
        .run()
    },
  },
  {
    id: 'math-block',
    title: 'Equation',
    description: 'Display LaTeX, KaTeX-rendered',
    icon: Sigma,
    keywords: ['latex', 'math', 'katex', '$$', 'formula'],
    section: 'Blocks',
    run: (editor, range) => insertBlock(editor, range, { type: 'mathBlock', attrs: { latex: '' } }),
  },
  {
    id: 'math-inline',
    title: 'Inline equation',
    description: 'Math that flows with text',
    icon: Radical,
    keywords: ['latex', 'math', '$', 'inline'],
    section: 'Blocks',
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).insertContent({ type: 'mathInline', attrs: { latex: '' } }).run(),
  },
  {
    id: 'priority',
    title: 'Priority',
    description: 'Five bars in the line, set by a click',
    icon: SignalHigh,
    keywords: ['bars', 'level', 'importance', 'urgency', 'rank', 'rating', 'signal'],
    section: 'Blocks',
    run: (editor, range) =>
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertContent({ type: 'priority', attrs: { value: 0 } })
        .run(),
  },
  {
    id: 'page',
    title: 'New subpage',
    description: 'Create a page inside this one',
    icon: FilePlus2,
    keywords: ['subpage', 'child', 'nest', 'new'],
    section: 'Pages',
    run: (editor, range) => {
      const store = useStore.getState()
      const id = store.createPage({ parentId: store.activePageId, navigate: false })
      insertBlock(editor, range, { type: 'pageLink', attrs: { pageId: id, owner: true } })
      // Navigate after the transaction settles so the editor unmounts cleanly.
      requestAnimationFrame(() => useStore.getState().openPage(id, { focusTitle: true }))
    },
  },
  {
    id: 'ref-block',
    title: 'Reference a block',
    description: 'Point at a paragraph anywhere in the vault',
    icon: CornerDownRight,
    keywords: ['block', 'quote', 'link', 'transclude', 'cite', 'find'],
    section: 'Pages',
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run()
      blockPick.current = pick => {
        const sel = editor.state.selection
        const range = { from: sel.from, to: sel.to }
        // A group's blocks span pages, so a reference to one points at the
        // group rather than at any single place a reader could be sent.
        insertBlock(
          editor,
          range,
          pick.kind === 'group'
            ? { type: 'groupRef', attrs: { tag: pick.tag } }
            : { type: 'blockRef', attrs: { pageId: pick.hit.pageId, text: pick.hit.text } },
        )
      }
      useStore.getState().setBlockSearchOpen(true)
    },
  },
  {
    id: 'copy-block',
    title: 'Copy a block here',
    description: 'Paste a copy of a block from anywhere in the vault',
    icon: ClipboardPaste,
    keywords: ['block', 'duplicate', 'paste', 'insert', 'find'],
    section: 'Pages',
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run()
      blockPick.current = pick => {
        const sel = editor.state.selection
        // The node's own JSON is the storage format — a copy is the copy. A
        // group pastes every member, in the order the group is read in, and
        // without the tags: these are copies living here now, not a second
        // claim on the group.
        const content =
          pick.kind === 'group'
            ? groupBlocks(useStore.getState().pages, pick.tag, groupOrder(pick.tag)).map(m => ({
                ...m.node,
                attrs: { ...(m.node.attrs ?? {}), tags: null, blockId: null },
              }))
            : pick.hit.node
        if (Array.isArray(content) && !content.length) return
        insertBlock(editor, { from: sel.from, to: sel.to }, content as JSONContent)
      }
      useStore.getState().setBlockSearchOpen(true)
    },
  },
  {
    id: 'link-page',
    title: 'Link to page',
    description: 'Point at an existing page',
    icon: LinkIcon,
    keywords: ['mention', 'reference', 'existing'],
    section: 'Pages',
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run()
      pagePick.current = pageId => {
        const sel = editor.state.selection
        insertBlock(editor, { from: sel.from, to: sel.to }, { type: 'pageLink', attrs: { pageId } })
      }
      useStore.getState().setSearchOpen(true)
    },
  },
]

/** Blocks that only make sense inside a page — hidden in card editors. */
export const CARD_SLASH_EXCLUDE: ReadonlySet<string> = new Set([
  'table',
  'page',
  'link-page',
  'ref-block',
  'copy-block',
  'planner',
])

export function filterSlashItems(query: string, exclude?: ReadonlySet<string>): SlashItem[] {
  // Spaces are allowed ("/code block"), so hide once the query stops looking
  // like a block name and starts looking like a sentence.
  if (query.length > 24 || query.trim().split(/\s+/).length > 3) return []

  const ITEMS = exclude ? ALL_ITEMS.filter(i => !exclude.has(i.id)) : ALL_ITEMS
  const q = query.toLowerCase().trim()
  if (!q) return ITEMS
  const score = (item: SlashItem): number => {
    const title = item.title.toLowerCase()
    if (title.startsWith(q)) return 4
    if (item.keywords.some(k => k.startsWith(q))) return 3
    if (title.includes(q)) return 2
    if (item.keywords.some(k => k.includes(q)) || item.description.toLowerCase().includes(q)) return 1
    return 0
  }
  const matched = ITEMS.map(item => ({ item, s: score(item) }))
    .filter(m => m.s > 0)
    .sort((a, b) => b.s - a.s)
    .map(m => m.item)
  // Keep sections contiguous so the menu labels stay clean.
  return [...matched.filter(i => i.section === 'Blocks'), ...matched.filter(i => i.section === 'Pages')]
}

export const SlashCommand = Extension.create<{
  suggestion: Partial<SuggestionOptions<SlashItem>>
}>({
  name: 'slashCommand',

  addOptions() {
    return { suggestion: {} }
  },

  addProseMirrorPlugins() {
    return [
      Suggestion<SlashItem>({
        editor: this.editor,
        char: '/',
        allowSpaces: true,
        startOfLine: false,
        // Each suggestion plugin needs its own key — the mention plugin
        // would otherwise collide with this one.
        pluginKey: new PluginKey('slashSuggestion'),
        command: ({ editor, range, props }) => props.run(editor, range),
        items: ({ query }) => filterSlashItems(query),
        allow: ({ state, range }) => {
          const $from = state.doc.resolve(range.from)
          return !$from.parent.type.spec.code
        },
        ...this.options.suggestion,
      }),
    ]
  },
})
