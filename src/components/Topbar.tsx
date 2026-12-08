import { Fragment, Suspense, lazy, useRef, useState } from 'react'
import {
  BarChart3,
  Check,
  Copy,
  GraduationCap,
  FileCode,
  Link2,
  History,
  Layers,
  Minus,
  Moon,
  MoreHorizontal,
  Plus,
  Rewind,
  Share,
  Star,
  StarOff,
  Sun,
  Trash2,
} from 'lucide-react'
import { useStore } from '../store/store'
import type { FontKey } from '../store/types'
import { ancestorsOf, descendantsOf, wordCount } from '../lib/tree'
import { cx, fmtRelative } from '../lib/util'
import { PageIcon, iconText } from '../lib/icon'
import { copyText, pageMarkdown } from '../lib/copy'
import { recordPageVersion } from '../lib/history'
import { Menu, Popover } from './Popover'
import { PageHistoryModal } from './PageHistoryModal'

// Carries the HTML exporter, which embeds every stylesheet as a string.
const ShareModal = lazy(() => import('./ShareModal').then(m => ({ default: m.ShareModal })))

const VIEW_META = {
  review: { icon: GraduationCap, label: 'Review' },
  cards: { icon: Layers, label: 'Cards' },
  insights: { icon: BarChart3, label: 'Insights' },
} as const

const FONTS: { key: FontKey; label: string }[] = [
  { key: 'sans', label: 'Default' },
  { key: 'serif', label: 'Serif' },
  { key: 'mono', label: 'Mono' },
]

export function Topbar() {
  const page = useStore(s => (s.activePageId ? s.pages[s.activePageId] ?? null : null))
  const pages = useStore(s => s.pages)
  const theme = useStore(s => s.theme)
  const toggleTheme = useStore(s => s.toggleTheme)
  const openPage = useStore(s => s.openPage)
  const favorites = useStore(s => s.favorites)
  const setFont = useStore(s => s.setFont)
  const fontScale = useStore(s => s.fontScale)
  const setFontScale = useStore(s => s.setFontScale)
  const toggleFavorite = useStore(s => s.toggleFavorite)
  const duplicatePage = useStore(s => s.duplicatePage)
  const deletePage = useStore(s => s.deletePage)
  const openStepper = useStore(s => s.openStepper)

  const view = useStore(s => s.view)
  const [menuAt, setMenuAt] = useState<DOMRect | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [overflowAt, setOverflowAt] = useState<DOMRect | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef(0)

  const copyRefsAsText = useStore(s => s.copyRefsAsText)
  const setCopyRefsAsText = useStore(s => s.setCopyRefsAsText)
  const copyAsMarkdown = useStore(s => s.copyAsMarkdown)
  const setCopyAsMarkdown = useStore(s => s.setCopyAsMarkdown)
  const expandScope = useStore(s => s.expandScope)
  const tagRegistry = useStore(s => s.tagRegistry)

  const copyPage = async () => {
    if (!page) return
    const ok = await copyText(
      pageMarkdown(page, pages, tagRegistry, { expandRefs: copyRefsAsText, scope: expandScope }),
    )
    if (!ok) return
    setCopied(true)
    window.clearTimeout(copiedTimer.current)
    copiedTimer.current = window.setTimeout(() => setCopied(false), 1400)
  }

  const inPageView = view === 'page'
  const viewMeta = !inPageView ? VIEW_META[view] : null

  const trail = page && inPageView ? [...ancestorsOf(pages, page.id), page] : []
  const compress = trail.length > 3
  const visible = compress ? [trail[0], ...trail.slice(-2)] : trail
  const hidden = compress ? trail.slice(1, -2) : []

  const fav = page ? favorites.includes(page.id) : false
  // Only the delete-confirm copy needs this, and descendantsOf re-sorts the
  // whole map per node — don't pay for it on every ordinary render.
  const subCount = confirming && page ? descendantsOf(pages, page.id).length : 0

  const closeMenu = () => {
    setMenuAt(null)
    setConfirming(false)
  }

  return (
    <header className="topbar">
      <div className="topbar-side">
        {viewMeta && (
          <span className="crumb is-current view-crumb">
            <viewMeta.icon size={14} strokeWidth={1.8} />
            <span className="crumb-title">{viewMeta.label}</span>
          </span>
        )}
        <nav className="crumbs" aria-label="Breadcrumb">
          {visible.map((p, i) => (
            <Fragment key={p.id}>
              {i > 0 && <span className="crumb-sep">/</span>}
              {compress && i === 1 && (
                <>
                  <button
                    type="button"
                    className="crumb crumb-more"
                    onClick={e => setOverflowAt(e.currentTarget.getBoundingClientRect())}
                  >
                    …
                  </button>
                  <span className="crumb-sep">/</span>
                </>
              )}
              <button
                type="button"
                className={cx('crumb', p.id === page?.id && 'is-current')}
                onClick={() => openPage(p.id)}
              >
                {p.icon && (
                  <span className="crumb-icon">
                    <PageIcon icon={p.icon} size={14} strokeWidth={1.8} />
                  </span>
                )}
                <span className="crumb-title">{p.title || 'Untitled'}</span>
              </button>
            </Fragment>
          ))}
        </nav>
      </div>

      <div className="topbar-side">
        {page && inPageView && (
          <button
            type="button"
            className="icon-btn"
            onClick={() => void copyPage()}
            title={copied ? 'Copied' : 'Copy page as markdown'}
          >
            {copied ? (
              <Check size={16} strokeWidth={2.1} />
            ) : (
              <Copy size={16} strokeWidth={1.7} />
            )}
          </button>
        )}
        <button
          type="button"
          className="icon-btn"
          onClick={toggleTheme}
          title={theme === 'dark' ? 'Switch to light' : 'Switch to dark'}
        >
          {theme === 'dark' ? (
            <Sun size={16} strokeWidth={1.7} />
          ) : (
            <Moon size={16} strokeWidth={1.7} />
          )}
        </button>
        {page && inPageView && (
          <button
            type="button"
            className="icon-btn"
            onClick={e => {
              setMenuAt(e.currentTarget.getBoundingClientRect())
            }}
            title="Page options"
          >
            <MoreHorizontal size={16} strokeWidth={1.7} />
          </button>
        )}
      </div>

      {historyOpen && page && (
        <PageHistoryModal pageId={page.id} onClose={() => setHistoryOpen(false)} />
      )}
      {shareOpen && page && (
        <Suspense fallback={null}>
          <ShareModal pageId={page.id} onClose={() => setShareOpen(false)} />
        </Suspense>
      )}

      {overflowAt && (
        <Popover anchor={overflowAt} onClose={() => setOverflowAt(null)}>
          <Menu
            entries={hidden.map(h => ({
              label: (h.icon ? iconText(h.icon) + '  ' : '') + (h.title || 'Untitled'),
              onSelect: () => {
                setOverflowAt(null)
                openPage(h.id)
              },
            }))}
          />
        </Popover>
      )}

      {menuAt && page && (
        <Popover anchor={menuAt} onClose={closeMenu} align="end" className="page-menu">
          {confirming ? (
            <div className="confirm">
              <div className="confirm-title">Delete “{page.title || 'Untitled'}”?</div>
              <div className="confirm-msg">
                {subCount > 0
                  ? `Its ${subCount} subpage${subCount === 1 ? '' : 's'} go with it. `
                  : ''}
                This can’t be undone.
              </div>
              <div className="confirm-actions">
                <button type="button" className="btn" onClick={closeMenu}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => {
                    closeMenu()
                    deletePage(page.id)
                  }}
                >
                  Delete
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="menu-note">Typeface</div>
              <div className="font-row">
                {FONTS.map(f => (
                  <button
                    key={f.key}
                    type="button"
                    className={cx('font-card', page.font === f.key && 'is-active')}
                    onClick={() => setFont(page.id, f.key)}
                  >
                    <span className={'font-sample sample-' + f.key}>Ag</span>
                    <span className="font-name">{f.label}</span>
                  </button>
                ))}
              </div>
              <div className="textsize-row">
                <span className="menu-note">Text size</span>
                <span className="textsize-ctl">
                  <button
                    type="button"
                    className="ts-btn"
                    aria-label="Smaller text"
                    disabled={fontScale <= 0.8}
                    onClick={() => setFontScale(fontScale - 0.05)}
                  >
                    <Minus size={13} strokeWidth={2.2} />
                  </button>
                  <button
                    type="button"
                    className="ts-val"
                    title="Reset to 100%"
                    onClick={() => setFontScale(1)}
                  >
                    {Math.round((fontScale || 1) * 100)}%
                  </button>
                  <button
                    type="button"
                    className="ts-btn"
                    aria-label="Larger text"
                    disabled={fontScale >= 1.4}
                    onClick={() => setFontScale(fontScale + 0.05)}
                  >
                    <Plus size={13} strokeWidth={2.2} />
                  </button>
                </span>
              </div>
              <div className="menu-sep" />
              <Menu
                entries={[
                  {
                    icon: fav ? StarOff : Star,
                    label: fav ? 'Remove from favorites' : 'Add to favorites',
                    onSelect: () => {
                      toggleFavorite(page.id)
                      closeMenu()
                    },
                  },
                  {
                    icon: Copy,
                    label: 'Duplicate',
                    onSelect: () => {
                      closeMenu()
                      duplicatePage(page.id)
                    },
                  },
                  {
                    kind: 'toggle' as const,
                    icon: Link2,
                    label: 'Expand references',
                    hint: 'scope in ⌘,',
                    on: copyRefsAsText,
                    onSelect: () => setCopyRefsAsText(!copyRefsAsText),
                  },
                  {
                    kind: 'toggle' as const,
                    icon: FileCode,
                    label: 'Copy as markdown',
                    on: copyAsMarkdown,
                    onSelect: () => setCopyAsMarkdown(!copyAsMarkdown),
                  },
                  { kind: 'sep' as const },
                  {
                    icon: Share,
                    label: 'Share & export…',
                    onSelect: () => {
                      closeMenu()
                      setShareOpen(true)
                    },
                  },
                  {
                    icon: History,
                    label: 'Page history',
                    onSelect: () => {
                      closeMenu()
                      setHistoryOpen(true)
                    },
                  },
                  {
                    icon: Rewind,
                    label: 'Step through history',
                    hint: '⌘⇧H',
                    onSelect: () => {
                      closeMenu()
                      if (!page) return
                      recordPageVersion(page, 'idle')
                      openStepper(page.id)
                    },
                  },
                  { kind: 'sep' },
                  {
                    icon: Trash2,
                    label: 'Delete page…',
                    danger: true,
                    onSelect: () => setConfirming(true),
                  },
                ]}
              />
              <div className="menu-sep" />
              <div className="menu-note">
                {wordCount(page.content)} words · edited {fmtRelative(page.updatedAt)}
              </div>
            </>
          )}
        </Popover>
      )}
    </header>
  )
}
