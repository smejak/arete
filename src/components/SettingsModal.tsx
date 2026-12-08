import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { GraduationCap, Link2, Save, X } from 'lucide-react'
import { useStore } from '../store/store'
import { useSrsStore } from '../store/srs-store'
import type { ExpandScope } from '../store/types'

/**
 * Arete Settings — opened from the macOS app menu (Settings…, ⌘,). One home
 * for the knobs that deserve more room than a menu toggle: today that is the
 * scope of "Expand references"; sections grow here as they earn a place.
 */

const SCOPE_ROWS: { key: keyof ExpandScope; label: string; sub: string }[] = [
  {
    key: 'blockRefs',
    label: 'Text block references',
    sub: 'A referenced paragraph (or tag group) pastes as its text.',
  },
  {
    key: 'mentions',
    label: 'Page mentions & links',
    sub: 'An @-mention or linked page pastes as the whole page, inlined under its title.',
  },
  {
    key: 'subpages',
    label: 'Nested subpages',
    sub: 'Pages created inside this one inline too — and so on, all the way down.',
  },
]

/** Seconds field that tolerates being mid-edit; commits on blur or Enter. */
function SecondsField({
  ms,
  min,
  max,
  onCommit,
}: {
  ms: number
  min: number
  max: number
  onCommit: (ms: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const commit = () => {
    if (draft !== null) {
      const n = Number(draft)
      if (Number.isFinite(n)) onCommit(Math.round(n * 1000))
      setDraft(null)
    }
  }
  return (
    <span className="set-seconds">
      <input
        type="number"
        min={min / 1000}
        max={max / 1000}
        step={0.1}
        value={draft ?? String(ms / 1000)}
        onChange={e => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            e.preventDefault()
            e.currentTarget.blur()
          }
        }}
      />
      s
    </span>
  )
}

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const copyAsMarkdown = useStore(s => s.copyAsMarkdown)
  const setCopyAsMarkdown = useStore(s => s.setCopyAsMarkdown)
  const copyRefsAsText = useStore(s => s.copyRefsAsText)
  const setCopyRefsAsText = useStore(s => s.setCopyRefsAsText)
  const scope = useStore(s => s.expandScope)
  const setExpandScope = useStore(s => s.setExpandScope)
  const autosaveEnabled = useStore(s => s.autosaveEnabled)
  const setAutosaveEnabled = useStore(s => s.setAutosaveEnabled)
  const autosaveDelayMs = useStore(s => s.autosaveDelayMs)
  const setAutosaveDelayMs = useStore(s => s.setAutosaveDelayMs)
  const historyIdleMs = useStore(s => s.historyIdleMs)
  const setHistoryIdleMs = useStore(s => s.setHistoryIdleMs)
  const newestRoutineFirst = useSrsStore(s => s.newestRoutineFirst)
  const setNewestRoutineFirst = useSrsStore(s => s.setNewestRoutineFirst)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return createPortal(
    <div className="modal-overlay" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="modal-panel modal-narrow">
        <div className="modal-head">
          <span className="modal-title">Arete Settings</span>
          <button type="button" className="icon-btn sm" onClick={onClose}>
            <X size={14} strokeWidth={1.8} />
          </button>
        </div>
        <div className="modal-body">
          <div className="set-section">
            <div className="set-section-head">
              <Link2 size={13} strokeWidth={1.9} />
              Copying
            </div>
            <label className="set-row">
              <input
                type="checkbox"
                checked={copyAsMarkdown}
                onChange={e => setCopyAsMarkdown(e.target.checked)}
              />
              <span className="set-row-text">
                <span className="set-row-label">Copy as markdown</span>
                <span className="set-row-sub">
                  Off, copied text is just the text: no list markers, code fences or HTML, and
                  footnotes come along as [1] with their notes after it. Also in the page’s ⋯
                  menu.
                </span>
              </span>
            </label>
            <label className="set-row">
              <input
                type="checkbox"
                checked={copyRefsAsText}
                onChange={e => setCopyRefsAsText(e.target.checked)}
              />
              <span className="set-row-text">
                <span className="set-row-label">Expand references on copy</span>
                <span className="set-row-sub">
                  The master switch — also in the page’s ⋯ menu. Off, every pointer copies as a
                  pointer.
                </span>
              </span>
            </label>
            <div className={`set-group${copyRefsAsText ? '' : ' is-dim'}`}>
              {SCOPE_ROWS.map(row => (
                <label key={row.key} className="set-row">
                  <input
                    type="checkbox"
                    checked={scope[row.key]}
                    onChange={e => setExpandScope({ [row.key]: e.target.checked })}
                  />
                  <span className="set-row-text">
                    <span className="set-row-label">{row.label}</span>
                    <span className="set-row-sub">{row.sub}</span>
                  </span>
                </label>
              ))}
            </div>
            <div className="set-note">
              A page mid-expansion never expands again inside itself, so mention loops stay
              pointers instead of recursing forever.
            </div>
          </div>

          <div className="set-section">
            <div className="set-section-head">
              <Save size={13} strokeWidth={1.9} />
              Saving &amp; history
            </div>
            <label className="set-row">
              <input
                type="checkbox"
                checked={autosaveEnabled}
                onChange={e => setAutosaveEnabled(e.target.checked)}
              />
              <span className="set-row-text">
                <span className="set-row-label">Autosave</span>
                <span className="set-row-sub">
                  Save edits automatically as you type. Off, only ⌘S saves — each press records a
                  history version, so the step-through holds exactly the states you chose.
                  Navigating away still saves as a safety net.
                </span>
              </span>
            </label>
            <div className={`set-group${autosaveEnabled ? '' : ' is-dim'}`}>
              <div className="set-row set-row-static">
                <span className="set-row-text">
                  <span className="set-row-label">Autosave delay</span>
                  <span className="set-row-sub">How long after a keystroke the save runs.</span>
                </span>
                <SecondsField ms={autosaveDelayMs} min={100} max={10_000} onCommit={setAutosaveDelayMs} />
              </div>
              <div className="set-row set-row-static">
                <span className="set-row-text">
                  <span className="set-row-label">History version after idle</span>
                  <span className="set-row-sub">
                    A pause this long after typing records a version.
                  </span>
                </span>
                <SecondsField ms={historyIdleMs} min={1000} max={120_000} onCommit={setHistoryIdleMs} />
              </div>
            </div>
            <div className="set-note">⌘S always saves and records a version, autosave or not.</div>
          </div>

          <div className="set-section">
            <div className="set-section-head">
              <GraduationCap size={13} strokeWidth={1.9} />
              Cards
            </div>
            <label className="set-row">
              <input
                type="checkbox"
                checked={newestRoutineFirst}
                onChange={e => setNewestRoutineFirst(e.target.checked)}
              />
              <span className="set-row-text">
                <span className="set-row-label">Newest routine cards first</span>
                <span className="set-row-sub">
                  Routine cards due at the same time appear most recently added first. Off, the
                  oldest come first. Cards with a set time still follow it.
                </span>
              </span>
            </label>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
