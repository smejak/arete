import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import type { Editor, JSONContent } from '@tiptap/core'
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state'
import type { Node as PMNode } from '@tiptap/pm/model'
import {
  Bold,
  Code,
  Copy,
  CopyPlus,
  Heading1,
  Heading2,
  Heading3,
  Highlighter,
  Image as ImageIcon,
  Italic,
  Lightbulb,
  List,
  ListCollapse,
  ListOrdered,
  ListTodo,
  Plus,
  Smile,
  Sparkles,
  SquareCode,
  Strikethrough,
  Tag as TagIcon,
  TextQuote,
  Trash2,
  Type,
  Underline,
} from 'lucide-react'
import { useStore } from '../store/store'
import { useSrsStore } from '../store/srs-store'
import { buildExtensions } from '../editor/extensions'
import { BlockHandle } from '../editor/BlockHandle'
import { blockSelectKey } from '../editor/BlockSelect'
import { COVERS, randomCover } from '../lib/covers'
import { randomEmoji } from '../lib/emoji'
import { cx } from '../lib/util'
import { PageIcon } from '../lib/icon'
import { recordPageVersion } from '../lib/history'
import { hasCrashed } from './ErrorBoundary'
import { applyCardRefMark, flashBlockText, flashCardRefs, removeCardRefMarks } from '../lib/refs'
import { copyText } from '../lib/copy'
import { ownValue } from '../lib/safe-json'
import { nodesToClipboardText } from '../editor/ClipboardMarkdown'
import { EmojiPicker } from './EmojiPicker'
import { CoverPicker } from './CoverPicker'
import { FindBar } from './FindBar'
import { SlashMenu, useSuggestionMenu } from './SlashMenu'
import { MentionMenu } from './MentionMenu'
import { Menu, Popover } from './Popover'
import { CardComposer, type CardDraft } from './CardComposer'
import { LinkMenu } from './LinkMenu'
import { FootnoteMargin } from './FootnoteMargin'
import { RowPageProps } from './db/RowPageProps'
import { BlockTagRow } from './BlockTagRow'
import type { SlashItem } from '../editor/SlashCommand'
import type { MentionEntry } from '../editor/MentionCommand'

const EMPTY_DOC: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] }

/** Scroll offset per page, kept at module scope so it outlives PageView's
 * unmount — switching tabs remounts PageView (App keys it by page id), which
 * would otherwise drop the reader back to the top on return. */
const scrollMemory = new Map<string, number>()

/** Subpage ids whose owner block was CUT (not deleted): the grace deletion
 * spares them for as long as the clipboard might still hold them, so cut →
 * think → paste works at human speed. Module scope: the paste often lands in
 * a DIFFERENT PageView (another page), which is where the entry is cleared. */
export const cutOwnedPages = new Map<string, number>()
const CUT_TTL_MS = 30 * 60_000

/** Scroll the container when a drag or band-select approaches its edges. */
const EDGE_ZONE = 64
function edgeAutoScroll(el: HTMLElement, clientY: number) {
  const r = el.getBoundingClientRect()
  const topGap = clientY - r.top
  const bottomGap = r.bottom - clientY
  if (topGap < EDGE_ZONE) el.scrollTop -= Math.ceil((EDGE_ZONE - Math.max(0, topGap)) / 4)
  else if (bottomGap < EDGE_ZONE) el.scrollTop += Math.ceil((EDGE_ZONE - Math.max(0, bottomGap)) / 4)
}

/** Subpage/database blocks owned by this doc (created via /page, /table). */
function scanOwnedPages(doc: PMNode): Set<string> {
  const owned = new Set<string>()
  doc.descendants(node => {
    if (
      (node.type.name === 'pageLink' || node.type.name === 'databaseBlock') &&
      node.attrs.owner &&
      node.attrs.pageId
    ) {
      owned.add(node.attrs.pageId as string)
    }
  })
  return owned
}

const TURN_INTO: { title: string; icon: typeof Bold; run: (e: Editor) => void }[] = [
  { title: 'Text', icon: Type, run: e => e.chain().focus().clearNodes().run() },
  { title: 'Heading 1', icon: Heading1, run: e => e.chain().focus().clearNodes().setNode('heading', { level: 1 }).run() },
  { title: 'Heading 2', icon: Heading2, run: e => e.chain().focus().clearNodes().setNode('heading', { level: 2 }).run() },
  { title: 'Heading 3', icon: Heading3, run: e => e.chain().focus().clearNodes().setNode('heading', { level: 3 }).run() },
  { title: 'Bulleted list', icon: List, run: e => e.chain().focus().clearNodes().toggleBulletList().run() },
  { title: 'Numbered list', icon: ListOrdered, run: e => e.chain().focus().clearNodes().toggleOrderedList().run() },
  { title: 'To-do list', icon: ListTodo, run: e => e.chain().focus().clearNodes().toggleTaskList().run() },
  { title: 'Toggle list', icon: ListCollapse, run: e => e.chain().focus().clearNodes().wrapIn('toggle').run() },
  { title: 'Quote', icon: TextQuote, run: e => e.chain().focus().clearNodes().toggleBlockquote().run() },
  { title: 'Callout', icon: Lightbulb, run: e => e.chain().focus().clearNodes().wrapIn('callout').run() },
  { title: 'Code block', icon: SquareCode, run: e => e.chain().focus().clearNodes().toggleCodeBlock().run() },
]

const FORMATS: {
  name: string
  title: string
  icon: typeof Bold
  run: (editor: Editor) => void
}[] = [
  { name: 'bold', title: 'Bold (⌘B)', icon: Bold, run: e => e.chain().focus().toggleBold().run() },
  { name: 'italic', title: 'Italic (⌘I)', icon: Italic, run: e => e.chain().focus().toggleItalic().run() },
  { name: 'underline', title: 'Underline (⌘U)', icon: Underline, run: e => e.chain().focus().toggleUnderline().run() },
  { name: 'strike', title: 'Strikethrough (⌘⇧S)', icon: Strikethrough, run: e => e.chain().focus().toggleStrike().run() },
  { name: 'code', title: 'Code (⌘E)', icon: Code, run: e => e.chain().focus().toggleCode().run() },
  { name: 'highlight', title: 'Alpenglow highlight', icon: Highlighter, run: e => e.chain().focus().toggleHighlight().run() },
]

/**
 * Focus the editor body synchronously. TipTap's own focus() defers the DOM
 * focus to requestAnimationFrame, which loses keystrokes that arrive in the
 * same frame (e.g. pressing Enter in the title and typing straight on).
 */
function focusEditorAt(editor: Editor, where: 'start' | 'end') {
  const { state, view } = editor
  const selection = where === 'start' ? Selection.atStart(state.doc) : Selection.atEnd(state.doc)
  view.dispatch(state.tr.setSelection(selection).scrollIntoView())
  view.focus()
}

interface SelMenuState {
  at: { x: number; y: number }
  from: number
  to: number
  text: string
}

interface ComposerState {
  cardId: string
  refs: { refId: string; snapshot: string }[]
  top: number
  pageRight: number
}

export function PageView({ pageId, peek = false }: { pageId: string; peek?: boolean }) {
  const page = useStore(s => s.pages[pageId])
  const setIcon = useStore(s => s.setIcon)
  const setCover = useStore(s => s.setCover)
  const pendingFocusId = useStore(s => s.pendingFocusId)
  const clearPendingFocus = useStore(s => s.clearPendingFocus)
  const flash = useStore(s => s.flash)
  const flashRef = useRef(flash)
  flashRef.current = flash
  const clearFlash = useStore(s => s.clearFlash)
  const setOpenGroup = useStore(s => s.setOpenGroup)
  const setTagManagerOpen = useStore(s => s.setTagManagerOpen)
  const copyFootnotes = useStore(s => s.copyFootnotes)
  const setCopyFootnotes = useStore(s => s.setCopyFootnotes)

  const [title, setTitle] = useState(page?.title ?? '')
  const titleRef = useRef<HTMLTextAreaElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const pageElRef = useRef<HTMLDivElement>(null)
  const [iconPicker, setIconPicker] = useState<DOMRect | null>(null)
  const [coverPicker, setCoverPicker] = useState<DOMRect | null>(null)

  const [findOpen, setFindOpen] = useState(false)
  const [findSeed, setFindSeed] = useState('')
  const [findNonce, setFindNonce] = useState(0)

  const autosaveEnabled = useStore(s => s.autosaveEnabled)
  const [unsaved, setUnsaved] = useState(false)
  /** 0 = quiet; a timestamp = the "Saved" flash after ⌘S. */
  const [savedAt, setSavedAt] = useState(0)

  const [selMenu, setSelMenu] = useState<SelMenuState | null>(null)
  const [blockMenu, setBlockMenu] = useState<{ pos: number; at: DOMRect } | null>(null)
  const [emojiFor, setEmojiFor] = useState<{ pos: number; at: DOMRect } | null>(null)
  const [composer, setComposer] = useState<ComposerState | null>(null)
  const [capturing, setCapturing] = useState(false)
  const composerRef = useRef<ComposerState | null>(null)
  composerRef.current = composer
  const createdRef = useRef(false)

  const [slashView, slashSuggestion] = useSuggestionMenu<SlashItem>()
  const [mentionView, mentionSuggestion] = useSuggestionMenu<MentionEntry>()
  const extensions = useMemo(
    () => [
      ...buildExtensions({ slash: slashSuggestion, mention: mentionSuggestion }),
      BlockHandle.configure({ onMenu: (pos, rect) => setBlockMenu({ pos, at: rect }) }),
    ],
    [slashSuggestion, mentionSuggestion],
  )

  const jsonRef = useRef<JSONContent | null>(null)
  /** Latest ProseMirror doc — a reference is free to take per keystroke, and
   * the immutable doc stays valid even after the editor is destroyed, so
   * serialization can wait until a save actually happens. */
  const docRef = useRef<PMNode | null>(null)
  const dirtyRef = useRef(false)
  const timerRef = useRef<number | undefined>(undefined)
  const histTimerRef = useRef<number | undefined>(undefined)
  const scanTimerRef = useRef<number | undefined>(undefined)
  const titleTimerRef = useRef<number | undefined>(undefined)
  const titlePendingRef = useRef<string | null>(null)
  const ownedRef = useRef<Set<string>>(new Set())
  const pendingOwnedDeleteRef = useRef<Map<string, number>>(new Map())

  /** Serialize the latest doc into jsonRef — deferred, save-time-only work. */
  const snapshotJson = () => {
    if (docRef.current) jsonRef.current = docRef.current.toJSON() as JSONContent
    return jsonRef.current
  }

  /** Push a debounced title edit into the store NOW. Defined up here so the
   * editor's own timer callbacks (idle history mint) can flush it too. */
  const flushTitle = () => {
    window.clearTimeout(titleTimerRef.current)
    if (titlePendingRef.current !== null) {
      const t = titlePendingRef.current
      titlePendingRef.current = null
      useStore.getState().updateTitle(pageId, t)
    }
  }

  /** Owned-subpage bookkeeping: deletion grace timers for blocks that left the
   * doc, adoption for owned blocks that arrived. Extracted so it can run on a
   * short debounce instead of per keystroke (it walks the whole doc). */
  const syncOwnedPages = (doc: PMNode) => {
    // A crash is not an edit: the doc may be whatever the failure left of it.
    if (hasCrashed()) return
    const owned = scanOwnedPages(doc)
    ownedRef.current.forEach(id => {
      if (!owned.has(id) && !pendingOwnedDeleteRef.current.has(id)) {
        const cutAt = cutOwnedPages.get(id)
        if (cutAt !== undefined && Date.now() - cutAt < CUT_TTL_MS) return
        const timer = window.setTimeout(() => {
          pendingOwnedDeleteRef.current.delete(id)
          const st = useStore.getState()
          if (st.pages[id] && st.pages[id].parentId === pageId) st.deletePage(id)
        }, 2500)
        pendingOwnedDeleteRef.current.set(id, timer)
      }
    })
    owned.forEach(id => {
      const timer = pendingOwnedDeleteRef.current.get(id)
      if (timer !== undefined) {
        window.clearTimeout(timer)
        pendingOwnedDeleteRef.current.delete(id)
      }
      // An owned block that ARRIVED here (paste, cross-page drag) adopts
      // its page into this one — the nested structure follows the block.
      if (!ownedRef.current.has(id)) {
        cutOwnedPages.delete(id)
        const st = useStore.getState()
        if (st.pages[id] && st.pages[id].parentId !== pageId) st.adoptPage(id, pageId)
      }
    })
    ownedRef.current = owned
  }

  /** A debounced scan must not die with the timer — unmount and window-hide
   * flush it, or a subpage deletion/adoption inside the last 250ms is lost. */
  const flushOwnedScan = () => {
    window.clearTimeout(scanTimerRef.current)
    if (docRef.current) syncOwnedPages(docRef.current)
  }

  const editor = useEditor({
    extensions,
    // Freshest content available: if the editor is ever rebuilt mid-session
    // (extension hot-reload in dev), resuming from the mount-time snapshot
    // would silently roll the doc back — and the next autosave would persist
    // the rollback.
    content: jsonRef.current ?? page?.content ?? EMPTY_DOC,
    autofocus: false,
    onCreate: ({ editor }) => {
      // Dev handle for driving the live editor from the console/tests.
      if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).areteEditor = editor
      // When the doc STARTS with an atom block (subpage link, image, table…),
      // ProseMirror's default start-of-doc selection is a NodeSelection on it
      // — which paints the block selected before any interaction. Park the
      // caret in the first text block instead (the trailing-paragraph
      // extension guarantees one exists). The editor stays unfocused.
      const { state, view } = editor
      if (!(state.selection instanceof NodeSelection)) return
      let pos: number | null = null
      state.doc.descendants((node, p) => {
        if (pos !== null) return false
        if (node.isTextblock) {
          pos = p + 1
          return false
        }
        return true
      })
      if (pos !== null) {
        view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, pos)))
      }
    },
    onUpdate: ({ editor }) => {
      // Keystroke path: take references only. Serializing the doc (getJSON)
      // and walking it for owned blocks are both O(doc length) and used to
      // run here, synchronously, before ProseMirror painted the character.
      docRef.current = editor.state.doc
      dirtyRef.current = true
      const settings = useStore.getState()
      if (settings.autosaveEnabled) {
        window.clearTimeout(timerRef.current)
        timerRef.current = window.setTimeout(() => {
          if (dirtyRef.current) {
            dirtyRef.current = false
            const json = snapshotJson()
            if (json) useStore.getState().updateContent(pageId, json)
          }
        }, settings.autosaveDelayMs)
        // History versions mint on idle — a burst of typing coalesces into one.
        window.clearTimeout(histTimerRef.current)
        histTimerRef.current = window.setTimeout(() => {
          // A rename may still sit in the title debounce — mint with it, not
          // the pre-rename store title.
          flushTitle()
          const p = useStore.getState().pages[pageId]
          if (p) recordPageVersion(p, 'idle')
        }, settings.historyIdleMs)
      } else {
        // Manual mode: the edit stays in the editor until ⌘S (or the safety
        // flush on navigate/hide). No timers — and no idle history versions,
        // so the step-through holds only deliberately saved states.
        setUnsaved(true)
      }
      // Deleting an owning subpage block deletes the subpage itself, after a
      // short grace period so cut→paste and undo survive. A block that was
      // CUT gets no timer at all — the clipboard holds it, and pasting it
      // (here or in another page) is what decides its fate. Debounced: the
      // 2500ms grace makes 250ms of scan slack invisible to every decision.
      window.clearTimeout(scanTimerRef.current)
      scanTimerRef.current = window.setTimeout(() => {
        if (docRef.current) syncOwnedPages(docRef.current)
      }, 250)
    },
  })

  // Baseline set of owned subpage blocks, once the editor exists.
  useEffect(() => {
    if (editor) ownedRef.current = scanOwnedPages(editor.state.doc)
  }, [editor])

  // ⌘X on a selection marks any owned subpage blocks in it as CUT — their
  // pages then wait on the clipboard instead of dying with the grace timer.
  // Document CAPTURE, not a listener on the editor: ProseMirror's own cut
  // handler registered there first and deletes the selection before a later
  // listener sees it — capture on the document is guaranteed to run before
  // anything on the editor element.
  useEffect(() => {
    if (!editor) return
    const onCut = (e: ClipboardEvent) => {
      if (editor.isDestroyed || !editor.view.dom.contains(e.target as globalThis.Node)) return
      const { from, to } = editor.state.selection
      editor.state.doc.nodesBetween(from, to, n => {
        if (n.type.name === 'pageLink' && n.attrs.owner && n.attrs.pageId) {
          cutOwnedPages.set(n.attrs.pageId as string, Date.now())
        }
      })
    }
    document.addEventListener('cut', onCut, true)
    return () => document.removeEventListener('cut', onCut, true)
  }, [editor])

  // The block menu is open and the user hits ⌘X / ⌘C: they mean the block
  // the menu is about. Close the menu (keeping the selection it set) and
  // run the native cut/copy against the refocused editor.
  useEffect(() => {
    if (!blockMenu || !editor) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
      const k = e.key.toLowerCase()
      if (k !== 'x' && k !== 'c') return
      e.preventDefault()
      setBlockMenu(null)
      editor.view.focus()
      requestAnimationFrame(() => document.execCommand(k === 'x' ? 'cut' : 'copy'))
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [blockMenu, editor])

  // Dragging a block toward the viewport's edge scrolls the page under it —
  // without this, a long page could only receive drops within one screen.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onDragOver = (e: DragEvent) => edgeAutoScroll(el, e.clientY)
    el.addEventListener('dragover', onDragOver)
    return () => el.removeEventListener('dragover', onDragOver)
  }, [])

  // Restore the scroll offset this page was left at (see scrollMemory). Runs
  // once the editor's content is in the DOM; re-applied next frame because
  // async-height content (images, KaTeX, cover) can grow layout after the
  // first paint and clamp an early scrollTop.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!editor || !el) return
    // Arriving at a block reference beats coming back to where you were: the
    // flash owns the scroll, and re-applying the remembered offset would drag
    // the reader off the paragraph they asked for. Read through a ref — as a
    // dependency it would re-run the moment the flash cleared, which is
    // exactly when the restore must not fire.
    const pending = flashRef.current
    if (pending?.pageId === pageId && pending.text) return
    const saved = scrollMemory.get(pageId) ?? 0
    el.scrollTop = saved
    const raf = requestAnimationFrame(() => {
      el.scrollTop = saved
    })
    return () => cancelAnimationFrame(raf)
  }, [editor, pageId])

  // Clicking the six-dot handle highlights its block while the menu is open
  // (atoms use their own node-selection wash instead of the tint).
  useEffect(() => {
    if (!blockMenu || !editor) return
    const { doc } = editor.state
    const node = doc.nodeAt(blockMenu.pos)
    if (!node) return
    const view = editor.view
    if (node.isAtom) {
      view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, blockMenu.pos)))
    } else {
      const to = blockMenu.pos + node.nodeSize
      const sel = TextSelection.between(doc.resolve(blockMenu.pos), doc.resolve(to))
      view.dispatch(
        view.state.tr.setMeta(blockSelectKey, { from: blockMenu.pos, to }).setSelection(sel),
      )
    }
  }, [blockMenu, editor])

  const closeBlockMenu = () => {
    setBlockMenu(null)
    if (!editor) return
    // Menu dismissed without an action: dissolve the highlight quietly.
    if (blockSelectKey.getState(editor.state)) {
      const sel = TextSelection.near(editor.state.doc.resolve(editor.state.selection.from))
      editor.view.dispatch(editor.state.tr.setMeta(blockSelectKey, null).setSelection(sel))
    }
  }

  // Navigating away with deletions still pending: apply them now.
  useEffect(
    () => () => {
      const crashed = hasCrashed()
      pendingOwnedDeleteRef.current.forEach((timer, id) => {
        window.clearTimeout(timer)
        if (crashed) return
        const st = useStore.getState()
        if (st.pages[id] && st.pages[id].parentId === pageId) st.deletePage(id)
      })
      pendingOwnedDeleteRef.current.clear()
    },
    [pageId],
  )

  const flushContent = () => {
    flushTitle()
    window.clearTimeout(timerRef.current)
    if (dirtyRef.current) {
      dirtyRef.current = false
      const json = snapshotJson()
      if (json) useStore.getState().updateContent(pageId, json)
    }
  }

  // Flush unsaved edits + mint a history version when navigating away.
  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current)
      window.clearTimeout(histTimerRef.current)
      // Unmounting because the app crashed, not because the reader left:
      // keep the last autosave rather than whatever the failure left in the
      // editor, and sweep no subpages (see hasCrashed).
      if (hasCrashed()) return
      flushOwnedScan()
      flushTitle()
      if (dirtyRef.current) {
        dirtyRef.current = false
        const json = snapshotJson()
        if (json) useStore.getState().updateContent(pageId, json)
      }
      const p = useStore.getState().pages[pageId]
      if (p) recordPageVersion(p, 'switch')
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pageId],
  )

  // Auto-grow the title as it wraps.
  useLayoutEffect(() => {
    const el = titleRef.current
    if (el) {
      el.style.height = '0px'
      el.style.height = el.scrollHeight + 'px'
    }
  }, [title])

  // Newly created (or renamed) pages drop the caret straight into the title.
  useEffect(() => {
    if (pendingFocusId === pageId && titleRef.current) {
      const el = titleRef.current
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
      clearPendingFocus()
    }
  }, [pendingFocusId, pageId, clearPendingFocus])

  // Arriving from a card's "Refs" link: flash every highlight for 5s. The
  // editor paints asynchronously after mount, so poll briefly until the
  // marked spans exist.
  useEffect(() => {
    if (!flash || flash.pageId !== pageId || !editor) return
    let tries = 0
    let timer: number
    const attempt = () => {
      const container = scrollRef.current
      const found = !container
        ? false
        : flash.cardId
          ? flashCardRefs(container, flash.cardId)
          : flash.text
            ? flashBlockText(editor, flash.text)
            : true
      if (!found && tries++ < 25) {
        timer = window.setTimeout(attempt, 120)
      } else {
        clearFlash()
      }
    }
    timer = window.setTimeout(attempt, 60)
    return () => window.clearTimeout(timer)
  }, [flash, pageId, editor, clearFlash])

  // ⌘S — save now, and record a 'manual' history version. With autosave on
  // it is a way to pin a state; with autosave off it is THE save. The
  // no-op guard in recordPageVersion keeps repeated presses to one version.
  useEffect(() => {
    if (!editor) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
      if (e.key.toLowerCase() !== 's') return
      const s = useStore.getState()
      if (!!s.peekPageId !== peek || s.stepper) return
      e.preventDefault()
      flushContent()
      const p = useStore.getState().pages[pageId]
      if (p) recordPageVersion(p, 'manual')
      setUnsaved(false)
      setSavedAt(Date.now())
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, peek, pageId])

  // The "Saved" flash retires itself.
  useEffect(() => {
    if (!savedAt) return
    const t = window.setTimeout(() => setSavedAt(0), 1400)
    return () => window.clearTimeout(t)
  }, [savedAt])

  // Re-enabling autosave adopts whatever is pending right away.
  useEffect(() => {
    if (autosaveEnabled) {
      flushContent()
      setUnsaved(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autosaveEnabled])

  // Safety net for both modes: the window hiding (quit does this) pushes any
  // unsaved editor content into the store, then runs the vault's pending
  // sync immediately — the debounce must not outlive the process.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState !== 'hidden') return
      if (!dirtyRef.current && titlePendingRef.current === null) return
      flushOwnedScan()
      flushContent()
      setUnsaved(false)
      void import('../lib/vault').then(v => v.flushVaultSync())
    }
    document.addEventListener('visibilitychange', onHide)
    return () => document.removeEventListener('visibilitychange', onHide)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId])

  // ⌘F — find within this page. Two PageViews can be mounted at once (the
  // main page and the side peek host one each); only the topmost surface
  // claims the shortcut, and overlays that take typing keep it entirely.
  useEffect(() => {
    if (!editor) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
      if (e.key.toLowerCase() !== 'f') return
      const s = useStore.getState()
      if (s.searchOpen || s.blockSearchOpen || s.tagManagerOpen || s.openGroup || s.stepper) return
      if (!!s.peekPageId !== peek) return
      e.preventDefault()
      // A live selection becomes the query; empty keeps the previous one.
      const { from, to } = editor.state.selection
      const sel = from === to ? '' : editor.state.doc.textBetween(from, to, '\n').split('\n')[0]
      setFindSeed(sel.trim().slice(0, 200))
      setFindOpen(true)
      setFindNonce(n => n + 1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editor, peek])

  // "Add another highlight": capture the next selection in the page.
  useEffect(() => {
    if (!capturing || !editor) return
    const dom = editor.view.dom
    let done = false // one capture per arming — double-click fires two mouseups
    const onUp = () => {
      window.setTimeout(() => {
        if (done) return
        const c = composerRef.current
        if (!c) return
        const { from, to } = editor.state.selection
        if (from === to) return
        const text = editor.state.doc.textBetween(from, to, '\n').trim()
        if (!text) return
        done = true
        const refId = crypto.randomUUID()
        applyCardRefMark(editor, from, to, c.cardId, refId)
        navigator.clipboard?.writeText(text).catch(() => {})
        setComposer(prev => prev && { ...prev, refs: [...prev.refs, { refId, snapshot: text }] })
        setCapturing(false)
      }, 0)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCapturing(false)
    }
    dom.addEventListener('mouseup', onUp)
    window.addEventListener('keydown', onKey)
    return () => {
      dom.removeEventListener('mouseup', onUp)
      window.removeEventListener('keydown', onKey)
    }
  }, [capturing, editor])

  // Abandoned composer (navigated away mid-compose): strip its orphan marks.
  useEffect(
    () => () => {
      const c = composerRef.current
      if (c && !createdRef.current && editor && !editor.isDestroyed) {
        removeCardRefMarks(editor, c.cardId)
      }
    },
    [editor],
  )

  // ----- Notion-style rubber-band block selection -----

  const [band, setBand] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null)

  const applyBand = (y1: number, y2: number) => {
    if (!editor) return
    const { doc } = editor.state
    let first: number | null = null
    let end = 0
    doc.forEach((node, offset) => {
      const dom = editor.view.nodeDOM(offset)
      if (!(dom instanceof HTMLElement)) return
      const r = dom.getBoundingClientRect()
      // Touching a block's row is enough — vertical overlap decides.
      if (r.bottom > y1 && r.top < y2) {
        if (first === null) first = offset
        end = offset + node.nodeSize
      }
    })
    const view = editor.view
    if (first === null) {
      if (blockSelectKey.getState(view.state)) {
        view.dispatch(view.state.tr.setMeta(blockSelectKey, null))
      }
      return
    }
    const sel = TextSelection.between(doc.resolve(first), doc.resolve(end))
    view.dispatch(view.state.tr.setMeta(blockSelectKey, { from: first, to: end }).setSelection(sel))
  }

  const runBand = (startX: number, startY: number, ev0: PointerEvent) => {
    document.body.classList.add('is-banding')
    window.getSelection()?.removeAllRanges()
    let lastRect = { x1: startX, y1: startY, x2: startX, y2: startY }
    const move = (ev: PointerEvent) => {
      lastRect = {
        x1: Math.min(startX, ev.clientX),
        y1: Math.min(startY, ev.clientY),
        x2: Math.max(startX, ev.clientX),
        y2: Math.max(startY, ev.clientY),
      }
      setBand(lastRect)
      applyBand(lastRect.y1, lastRect.y2)
    }
    // Holding the band at the viewport's edge scrolls the page beneath it —
    // the pointer stands still there, so this cannot ride on pointermove.
    let raf = 0
    const tick = () => {
      const el = scrollRef.current
      if (el) {
        const before = el.scrollTop
        const edgeY = lastRect.y1 < startY ? lastRect.y1 : lastRect.y2
        edgeAutoScroll(el, edgeY)
        if (el.scrollTop !== before) applyBand(lastRect.y1, lastRect.y2)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    const up = () => {
      window.removeEventListener('pointermove', move)
      cancelAnimationFrame(raf)
      document.body.classList.remove('is-banding')
      setBand(null)
      editor?.view.focus()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up, { once: true })
    move(ev0)
  }

  const onBandMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || !editor) return
    const t = e.target as HTMLElement
    if (
      t.closest(
        'textarea, input, button, a, .dbt, .db-inline, .db-rowprops, .page-icon, .page-cover, .block-handle, .toggle-arrow, .html-block, .image-handle, .planner',
      )
    ) {
      return
    }
    const inText = !!t.closest('.tiptap')
    const startX = e.clientX
    const startY = e.clientY
    // Band from the margins on any drag; from inside text only when the drag
    // heads upward (sideways drags stay native text selection).
    const arm = (requireUpward: boolean) => {
      const probe = (ev: PointerEvent) => {
        const dx = ev.clientX - startX
        const dy = ev.clientY - startY
        if (Math.hypot(dx, dy) < 6) return
        window.removeEventListener('pointermove', probe)
        window.removeEventListener('pointerup', disarm)
        if (requireUpward && !(dy < 0 && Math.abs(dy) > Math.abs(dx))) return
        runBand(startX, startY, ev)
      }
      const disarm = () => window.removeEventListener('pointermove', probe)
      window.addEventListener('pointermove', probe)
      window.addEventListener('pointerup', disarm, { once: true })
    }
    if (inText) {
      arm(true)
    } else {
      e.preventDefault()
      arm(false)
    }
  }

  if (!page) return null
  const cover = page.cover ? ownValue(COVERS, page.cover) : null

  const onTitleKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      if (editor) focusEditorAt(editor, 'start')
    } else if (e.key === 'ArrowDown') {
      const el = e.currentTarget
      if (el.selectionStart === el.value.length) {
        e.preventDefault()
        if (editor) focusEditorAt(editor, 'start')
      }
    }
  }

  // Clicking the space under the last block keeps writing, like Notion.
  const onTailDown = (e: React.MouseEvent) => {
    e.preventDefault()
    if (!editor) return
    const last = editor.state.doc.lastChild
    const lastIsEmptyParagraph = last?.type.name === 'paragraph' && last.content.size === 0
    if (!lastIsEmptyParagraph) {
      editor.commands.insertContentAt(editor.state.doc.content.size, { type: 'paragraph' })
    }
    focusEditorAt(editor, 'end')
  }

  // Right-click on selected text → card actions.
  const onEditorContextMenu = (e: React.MouseEvent) => {
    if (!editor) return
    const { from, to } = editor.state.selection
    if (from === to) return
    const text = editor.state.doc.textBetween(from, to, '\n').trim()
    if (!text) return
    e.preventDefault()
    setSelMenu({ at: { x: e.clientX, y: e.clientY }, from, to, text })
  }

  const startCard = () => {
    if (!editor || !selMenu) return
    const cardId = crypto.randomUUID()
    const refId = crypto.randomUUID()
    applyCardRefMark(editor, selMenu.from, selMenu.to, cardId, refId)
    navigator.clipboard?.writeText(selMenu.text).catch(() => {})
    const coords = editor.view.coordsAtPos(Math.min(selMenu.to, editor.state.doc.content.size))
    const rect = pageElRef.current?.getBoundingClientRect()
    createdRef.current = false
    setComposer({
      cardId,
      refs: [{ refId, snapshot: selMenu.text }],
      top: coords.top,
      pageRight: rect?.right ?? window.innerWidth - 400,
    })
    setSelMenu(null)
  }

  const addSelectionToCard = () => {
    if (!editor || !selMenu || !composer) return
    const refId = crypto.randomUUID()
    applyCardRefMark(editor, selMenu.from, selMenu.to, composer.cardId, refId)
    navigator.clipboard?.writeText(selMenu.text).catch(() => {})
    setComposer(c => c && { ...c, refs: [...c.refs, { refId, snapshot: selMenu.text }] })
    setSelMenu(null)
    setCapturing(false)
  }

  // ----- block handle menu ops -----

  const blockMenuNode = blockMenu && editor ? editor.state.doc.nodeAt(blockMenu.pos) : null

  const turnBlockInto = (run: (e: Editor) => void) => {
    if (!editor || !blockMenu) return
    editor
      .chain()
      .focus()
      .setTextSelection(Math.min(blockMenu.pos + 1, editor.state.doc.content.size))
      .run()
    run(editor)
    setBlockMenu(null)
  }

  const copyBlock = () => {
    if (!editor || !blockMenu) return
    const node = editor.state.doc.nodeAt(blockMenu.pos)
    if (node) void copyText(nodesToClipboardText([node.toJSON() as JSONContent]))
    closeBlockMenu()
  }

  const duplicateBlock = () => {
    if (!editor || !blockMenu) return
    const node = editor.state.doc.nodeAt(blockMenu.pos)
    if (node) {
      editor.view.dispatch(editor.state.tr.insert(blockMenu.pos + node.nodeSize, node))
    }
    setBlockMenu(null)
  }

  const addBlockBelow = () => {
    if (!editor || !blockMenu) return
    const { state } = editor
    const node = state.doc.nodeAt(blockMenu.pos)
    if (!node) return
    const at = blockMenu.pos + node.nodeSize
    const $at = state.doc.resolve(at)
    const paraType = state.schema.nodes.paragraph
    // Prefer an empty paragraph; where the parent can't hold one directly
    // (a list, whose children must be items) match the current block's type.
    const fits = $at.parent.canReplaceWith($at.index(), $at.index(), paraType)
    const block = (fits ? paraType.createAndFill() : node.type.createAndFill()) ?? paraType.create()
    const tr = state.tr.insert(at, block)
    tr.setSelection(Selection.near(tr.doc.resolve(at + 1))).scrollIntoView()
    editor.view.dispatch(tr)
    editor.view.focus()
    setBlockMenu(null)
  }

  const deleteBlock = () => {
    if (!editor || !blockMenu) return
    const node = editor.state.doc.nodeAt(blockMenu.pos)
    if (node) {
      editor.view.dispatch(editor.state.tr.delete(blockMenu.pos, blockMenu.pos + node.nodeSize))
      editor.view.focus()
    }
    setBlockMenu(null)
  }

  const cardFromBlock = () => {
    if (!editor || !blockMenu) return
    const node = editor.state.doc.nodeAt(blockMenu.pos)
    if (!node) return
    const text = node.isAtom
      ? node.type.name === 'mathBlock'
        ? `$$${node.attrs.latex}$$`
        : node.textContent
      : node.textBetween(0, node.content.size, '\n')
    const snapshot = (text || '').trim()
    if (!snapshot) {
      setBlockMenu(null)
      return
    }
    const cardId = crypto.randomUUID()
    const refId = crypto.randomUUID()
    if (!node.isAtom) {
      applyCardRefMark(editor, blockMenu.pos + 1, blockMenu.pos + node.nodeSize - 1, cardId, refId)
    }
    navigator.clipboard?.writeText(snapshot).catch(() => {})
    const dom = editor.view.nodeDOM(blockMenu.pos)
    const top = dom instanceof HTMLElement ? dom.getBoundingClientRect().top : blockMenu.at.top
    const rect = pageElRef.current?.getBoundingClientRect()
    createdRef.current = false
    setComposer({
      cardId,
      refs: [{ refId, snapshot }],
      top,
      pageRight: rect?.right ?? window.innerWidth - 400,
    })
    setBlockMenu(null)
  }

  const cancelComposer = () => {
    if (editor && composer) removeCardRefMarks(editor, composer.cardId)
    setComposer(null)
    setCapturing(false)
  }

  const createCard = (draft: CardDraft) => {
    if (!composer) return
    flushContent() // marks must be in the stored doc before refs resolve
    const now = Date.now()
    try {
      useSrsStore.getState().createCard({
        id: composer.cardId,
        front: draft.front.trim(),
        back: draft.back.trim(),
        pageId,
        refs: composer.refs.map(r => ({
          refId: r.refId,
          pageId,
          snapshot: r.snapshot,
          createdAt: now,
        })),
        type: draft.type,
        routine: draft.type === 'routine' ? draft.routine : undefined,
        temp: draft.type === 'temp' ? draft.temp : undefined,
        difficult: draft.difficult,
      })
    } catch (err) {
      // The card is written before anything that can throw, so it exists —
      // closing regardless is what keeps a successful create from looking
      // like a dead button.
      console.error('arete: creating a card threw after the card was saved', err)
    } finally {
      createdRef.current = true
      setComposer(null)
      setCapturing(false)
    }
  }

  return (
    <div
      className={cx('page-scroll', capturing && 'is-capturing')}
      ref={scrollRef}
      onMouseDown={onBandMouseDown}
      onScroll={e => scrollMemory.set(pageId, e.currentTarget.scrollTop)}
    >
      {band && (
        <div
          className="select-band"
          style={{
            left: band.x1,
            top: band.y1,
            width: band.x2 - band.x1,
            height: band.y2 - band.y1,
          }}
        />
      )}
      {cover && (
        <div className="page-cover" style={{ background: cover.css }}>
          <button
            type="button"
            className="cover-change"
            onClick={e => setCoverPicker(e.currentTarget.getBoundingClientRect())}
          >
            Change cover
          </button>
        </div>
      )}

      <div className={cx('page', 'font-' + page.font, cover && 'has-cover')} ref={pageElRef}>
        <div className="page-head">
          {page.icon && (
            <button
              type="button"
              className="page-icon"
              title="Change icon"
              onClick={e => setIconPicker(e.currentTarget.getBoundingClientRect())}
            >
              <PageIcon icon={page.icon} size={52} strokeWidth={1.5} />
            </button>
          )}
          <div className="page-controls">
            {!page.icon && (
              <button
                type="button"
                className="ghost-control"
                onClick={() => setIcon(page.id, randomEmoji())}
              >
                <Smile size={14} strokeWidth={1.8} />
                Add icon
              </button>
            )}
            {!page.cover && (
              <button
                type="button"
                className="ghost-control"
                onClick={() => setCover(page.id, randomCover())}
              >
                <ImageIcon size={14} strokeWidth={1.8} />
                Add cover
              </button>
            )}
          </div>
          <textarea
            ref={titleRef}
            className="page-title"
            rows={1}
            value={title}
            placeholder="Untitled"
            spellCheck={false}
            onChange={e => {
              const v = e.target.value
              setTitle(v)
              // The store write replaces the pages map — every subscriber
              // re-renders and a vault pass arms — so it lands debounced;
              // local state keeps the input itself live per keystroke.
              titlePendingRef.current = v
              window.clearTimeout(titleTimerRef.current)
              titleTimerRef.current = window.setTimeout(flushTitle, 300)
            }}
            onBlur={flushTitle}
            onKeyDown={onTitleKey}
          />
        </div>

        <RowPageProps page={page} />

        <div className="editor-shell" onContextMenu={onEditorContextMenu}>
          <EditorContent editor={editor} />
        </div>
        <div className="editor-tail" onMouseDown={onTailDown} />
        {editor && <FootnoteMargin editor={editor} />}
      </div>

      {slashView && <SlashMenu view={slashView} />}
      {mentionView && <MentionMenu view={mentionView} />}
      <LinkMenu editor={editor} />

      {editor && findOpen && (
        <FindBar
          editor={editor}
          seed={findSeed}
          nonce={findNonce}
          onClose={() => setFindOpen(false)}
        />
      )}

      {(!autosaveEnabled || savedAt > 0) && (
        <div
          className={cx(
            'save-pill',
            savedAt > 0 ? 'is-saved' : unsaved ? 'is-unsaved' : undefined,
          )}
        >
          {savedAt > 0 ? 'Saved' : unsaved ? 'Unsaved changes — ⌘S' : 'Autosave off'}
        </div>
      )}

      {blockMenu && (
        <Popover anchor={blockMenu.at} onClose={closeBlockMenu}>
          {editor && (
            <>
              <BlockTagRow
                editor={editor}
                pos={blockMenu.pos}
                onOpenGroup={tag => {
                  closeBlockMenu()
                  setOpenGroup(tag)
                }}
              />
              <div className="menu-sep" />
            </>
          )}
          {blockMenuNode && !blockMenuNode.isAtom && (
            <>
              <div className="menu-note">Turn into</div>
              <div className="turn-grid">
                {TURN_INTO.map(t => (
                  <button
                    key={t.title}
                    type="button"
                    className="turn-btn"
                    title={t.title}
                    onClick={() => turnBlockInto(t.run)}
                  >
                    <t.icon size={15} strokeWidth={1.8} />
                  </button>
                ))}
              </div>
              <div className="menu-sep" />
            </>
          )}
          <Menu
            entries={[
              {
                icon: TagIcon,
                label: 'Manage tags…',
                onSelect: () => {
                  closeBlockMenu()
                  setTagManagerOpen(true)
                },
              },
              ...(blockMenuNode?.type.name === 'callout' && !blockMenuNode.attrs.emoji
                ? [
                    {
                      icon: Smile,
                      label: 'Add emoji',
                      onSelect: () => {
                        if (blockMenu) setEmojiFor({ pos: blockMenu.pos, at: blockMenu.at })
                        closeBlockMenu()
                      },
                    },
                  ]
                : []),
              { icon: Plus, label: 'Add block below', onSelect: addBlockBelow },
              {
                icon: Sparkles,
                label: 'New card from block',
                onSelect: cardFromBlock,
              },
              { icon: Copy, label: 'Copy', hint: '⌘C', onSelect: copyBlock },
              { icon: CopyPlus, label: 'Duplicate', onSelect: duplicateBlock },
              {
                kind: 'toggle' as const,
                label: 'Copy includes footnotes',
                on: copyFootnotes,
                onSelect: () => setCopyFootnotes(!copyFootnotes),
              },
              { kind: 'sep' },
              { icon: Trash2, label: 'Delete', danger: true, onSelect: deleteBlock },
            ]}
          />
        </Popover>
      )}

      {selMenu && (
        <Popover anchor={selMenu.at} onClose={() => setSelMenu(null)}>
          <div className="fmt-row">
            {FORMATS.map(f => (
              <button
                key={f.name}
                type="button"
                className={cx('fmt-btn', editor?.isActive(f.name) && 'is-active')}
                title={f.title}
                onMouseDown={e => e.preventDefault()}
                onClick={() => editor && f.run(editor)}
              >
                <f.icon size={15} strokeWidth={1.9} />
              </button>
            ))}
          </div>
          <div className="menu-sep" />
          <Menu
            entries={[
              composer
                ? {
                    icon: Highlighter,
                    label: 'Add highlight to card',
                    onSelect: addSelectionToCard,
                  }
                : { icon: Sparkles, label: 'New card', onSelect: startCard },
              {
                icon: Copy,
                label: 'Copy',
                onSelect: () => {
                  navigator.clipboard?.writeText(selMenu.text).catch(() => {})
                  setSelMenu(null)
                },
              },
            ]}
          />
        </Popover>
      )}

      {composer && (
        <CardComposer
          refs={composer.refs}
          anchorTop={composer.top}
          pageRight={composer.pageRight}
          capturing={capturing}
          onAddHighlight={() => setCapturing(true)}
          onCancel={cancelComposer}
          onCreate={createCard}
        />
      )}

      {iconPicker && (
        <EmojiPicker
          anchor={iconPicker}
          allowRemove
          allowIcons
          onClose={() => setIconPicker(null)}
          onPick={emoji => {
            setIcon(page.id, emoji)
            setIconPicker(null)
          }}
        />
      )}
      {emojiFor && (
        <EmojiPicker
          anchor={emojiFor.at}
          onClose={() => setEmojiFor(null)}
          onPick={emoji => {
            if (editor && emoji) {
              const { state, view } = editor
              const node = state.doc.nodeAt(emojiFor.pos)
              if (node?.type.name === 'callout') {
                view.dispatch(
                  state.tr.setNodeMarkup(emojiFor.pos, undefined, { ...node.attrs, emoji }),
                )
              }
            }
            setEmojiFor(null)
          }}
        />
      )}
      {coverPicker && (
        <CoverPicker
          anchor={coverPicker}
          align="end"
          onClose={() => setCoverPicker(null)}
          onPick={key => {
            setCover(page.id, key)
            setCoverPicker(null)
          }}
        />
      )}
    </div>
  )
}
