import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  Archive,
  ArchiveRestore,
  CalendarClock,
  CirclePause,
  CirclePlay,
  ExternalLink,
  FileText,
  Layers,
  Plus,
  Repeat,
  Search,
  Timer,
  Trash2,
  X,
} from 'lucide-react'
import { useStore } from '../store/store'
import { useSrsStore } from '../store/srs-store'
import { useClock } from '../store/clock'
import { dueAt, fmtInterval, retrievability, scheduleLabel } from '../lib/srs'
import { refText } from '../lib/refs'
import { iconText } from '../lib/icon'
import {
  historyVersion,
  readCardHistory,
  subscribeHistory,
} from '../lib/history'
import { cx, fmtRelative, stripMd } from '../lib/util'
import type { CardType, SrsCard } from '../store/types'
import { CardForm, draftFromCard, emptyDraft, type CardDraft } from './CardComposer'
import { Select } from './Select'

const TYPE_ICON = { standard: Repeat, routine: CalendarClock, temp: Timer } as const

function dueLabel(card: SrsCard, now: number): string {
  if (card.archived) return 'archived'
  const due = dueAt(card, new Date(now))
  if (due === null) return 'archived'
  if (due <= now) return 'due now'
  return 'in ' + fmtInterval(due - now)
}

export function CardsView() {
  const cards = useSrsStore(s => s.cards)
  const setArchived = useSrsStore(s => s.setArchived)
  const setDeactivated = useSrsStore(s => s.setDeactivated)
  const mutedDecks = useSrsStore(s => s.mutedDecks)
  const setDeckMuted = useSrsStore(s => s.setDeckMuted)
  const deleteCards = useSrsStore(s => s.deleteCards)
  const pages = useStore(s => s.pages)
  const nowTick = useClock(s => s.nowTick)

  const [q, setQ] = useState('')
  const [deck, setDeck] = useState<'all' | 'unfiled' | string>('all')
  const [type, setType] = useState<'all' | CardType>('all')
  const [status, setStatus] = useState<'active' | 'archived' | 'all'>('active')
  const [deact, setDeact] = useState<'all' | 'yes' | 'no'>('all')
  const [difficult, setDifficult] = useState<'all' | 'yes' | 'no'>('all')
  const [editing, setEditing] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [confirming, setConfirming] = useState(false)
  /** Anchor for shift-click ranges. */
  const anchor = useRef<string | null>(null)

  const all = useMemo(() => Object.values(cards), [cards])

  const decks = useMemo(() => {
    const ids = new Set(all.map(c => c.pageId).filter((x): x is string => !!x))
    return [...ids]
      .map(id => ({ id, title: pages[id]?.title || (pages[id] ? 'Untitled' : 'Deleted page') }))
      .sort((a, b) => a.title.localeCompare(b.title))
  }, [all, pages])

  const filtered = useMemo(() => {
    const query = q.trim().toLowerCase()
    return all
      .filter(c => {
        if (status !== 'all' && (status === 'archived') !== c.archived) return false
        if (type !== 'all' && c.type !== type) return false
        if (deck === 'unfiled' ? c.pageId !== null : deck !== 'all' && c.pageId !== deck) return false
        if (deact !== 'all') {
          // Same rule as the row's chip: a card in a deactivated deck sits out
          // of Review just as surely as one deactivated on its own.
          const out = !!c.deactivated || !!(c.pageId && mutedDecks[c.pageId])
          if (out !== (deact === 'yes')) return false
        }
        if (difficult !== 'all' && !!c.difficult !== (difficult === 'yes')) return false
        if (query) {
          const hay = (c.front + ' ' + c.back).toLowerCase()
          if (!hay.includes(query)) return false
        }
        return true
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }, [all, q, deck, type, status, deact, difficult, mutedDecks])

  // A selection only ever means the rows you can see: narrowing the filters,
  // or deleting cards, drops whatever left the list rather than keeping it
  // silently staged for the next bulk action.
  useEffect(() => {
    setSelected(prev => {
      if (!prev.size) return prev
      const visible = new Set(filtered.map(c => c.id))
      const next = new Set([...prev].filter(id => visible.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [filtered])

  useEffect(() => {
    if (!selected.size) setConfirming(false)
  }, [selected.size])

  const toggleSelect = (id: string, extend: boolean) => {
    setSelected(prev => {
      const next = new Set(prev)
      const ids = filtered.map(c => c.id)
      const from = anchor.current ? ids.indexOf(anchor.current) : -1
      const to = ids.indexOf(id)
      if (extend && from !== -1 && to !== -1) {
        // Shift-click extends rather than toggles — the whole run joining the
        // selection is the point of reaching for shift in a long list.
        for (let i = Math.min(from, to); i <= Math.max(from, to); i++) next.add(ids[i])
      } else if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      anchor.current = id
      return next
    })
  }

  const chosen = useMemo(() => filtered.filter(c => selected.has(c.id)), [filtered, selected])
  const activeChosen = chosen.filter(c => !c.archived).length
  const archivedChosen = chosen.length - activeChosen
  const deactivatedChosen = chosen.filter(c => c.deactivated).length
  const activatableChosen = chosen.length - deactivatedChosen
  const clearSelection = () => {
    anchor.current = null
    setSelected(new Set())
  }

  return (
    <div className="view-scroll">
      <div className="cards-wrap">
        <div className="view-head">
          <h1 className="view-title">Cards</h1>
          <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
            <Plus size={14} strokeWidth={2.2} /> New card
          </button>
        </div>

        <div className="cards-toolbar">
          <div className="cards-search">
            <Search size={14} strokeWidth={1.9} />
            <input
              value={q}
              placeholder="Search cards…"
              onChange={e => setQ(e.target.value)}
              spellCheck={false}
            />
          </div>
          <Select
            title="Filter by deck"
            value={deck}
            onChange={setDeck}
            options={[
              { value: 'all', label: 'All decks' },
              { value: 'unfiled', label: 'Unfiled' },
              ...decks.map(d => ({ value: d.id, label: d.title })),
            ]}
          />
          <Select
            title="Filter by type"
            value={type}
            onChange={v => setType(v as typeof type)}
            options={[
              { value: 'all', label: 'All types' },
              { value: 'standard', label: 'Spaced' },
              { value: 'routine', label: 'Routine' },
              { value: 'temp', label: 'Temporary' },
            ]}
          />
          <Select
            title="Filter by status"
            value={status}
            onChange={v => setStatus(v as typeof status)}
            options={[
              { value: 'active', label: 'Active' },
              { value: 'archived', label: 'Archived' },
              { value: 'all', label: 'All' },
            ]}
          />
          <Select
            title="Filter by whether the card is deactivated"
            value={deact}
            onChange={v => setDeact(v as typeof deact)}
            options={[
              { value: 'all', label: 'Deactivated: any' },
              { value: 'no', label: 'Not deactivated' },
              { value: 'yes', label: 'Deactivated' },
            ]}
          />
          <Select
            title="Filter by the difficult flag"
            value={difficult}
            onChange={v => setDifficult(v as typeof difficult)}
            options={[
              { value: 'all', label: 'Difficult: any' },
              { value: 'no', label: 'Not difficult' },
              { value: 'yes', label: 'Difficult' },
            ]}
          />
        </div>

        {deck !== 'all' && deck !== 'unfiled' && decks.some(d => d.id === deck) && (
          <div className="deck-banner">
            <span className="deck-banner-name">
              {pages[deck] && iconText(pages[deck].icon) + ' '}
              {decks.find(d => d.id === deck)!.title}
            </span>
            {mutedDecks[deck] ? (
              <>
                <span className="deact-chip">deactivated</span>
                <span className="deck-banner-note">
                  This deck sits out of Review until you reactivate it.
                </span>
              </>
            ) : (
              <span className="deck-banner-note">All of this deck’s cards review as usual.</span>
            )}
            <span className="cards-bulk-gap" />
            <button
              type="button"
              className="pop-action"
              title={
                mutedDecks[deck]
                  ? 'Bring the whole deck back into Review'
                  : 'Keep every card, but sit the whole deck out of Review'
              }
              onClick={() => setDeckMuted(deck, !mutedDecks[deck])}
            >
              {mutedDecks[deck] ? (
                <>
                  <CirclePlay size={12} strokeWidth={2} /> Reactivate deck
                </>
              ) : (
                <>
                  <CirclePause size={12} strokeWidth={2} /> Deactivate deck
                </>
              )}
            </button>
          </div>
        )}

        {selected.size > 0 && (
          <div className="cards-bulk">
            {confirming ? (
              <div className="confirm-inline">
                <span>
                  Delete {chosen.length} {chosen.length === 1 ? 'card' : 'cards'} forever? Their
                  history stays in the timeline.
                </span>
                <button type="button" className="btn" onClick={() => setConfirming(false)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => {
                    deleteCards(chosen.map(c => c.id))
                    clearSelection()
                  }}
                >
                  Delete {chosen.length}
                </button>
              </div>
            ) : (
              <>
                <span className="cards-bulk-n">{chosen.length} selected</span>
                {chosen.length < filtered.length && (
                  <button
                    type="button"
                    className="pop-action"
                    onClick={() => setSelected(new Set(filtered.map(c => c.id)))}
                  >
                    Select all {filtered.length}
                  </button>
                )}
                <button type="button" className="pop-action" onClick={clearSelection}>
                  Clear
                </button>
                <span className="cards-bulk-gap" />
                {activeChosen > 0 && (
                  <button
                    type="button"
                    className="pop-action"
                    title="Keep forever, stop scheduling"
                    onClick={() => {
                      setArchived(
                        chosen.map(c => c.id),
                        true,
                      )
                      clearSelection()
                    }}
                  >
                    <Archive size={12} strokeWidth={2} /> Archive {activeChosen}
                  </button>
                )}
                {archivedChosen > 0 && (
                  <button
                    type="button"
                    className="pop-action"
                    title="Bring back into rotation"
                    onClick={() => {
                      setArchived(
                        chosen.map(c => c.id),
                        false,
                      )
                      clearSelection()
                    }}
                  >
                    <ArchiveRestore size={12} strokeWidth={2} /> Unarchive {archivedChosen}
                  </button>
                )}
                {activatableChosen > 0 && (
                  <button
                    type="button"
                    className="pop-action"
                    title="Sit out of Review, stay visible here"
                    onClick={() => {
                      setDeactivated(
                        chosen.map(c => c.id),
                        true,
                      )
                      clearSelection()
                    }}
                  >
                    <CirclePause size={12} strokeWidth={2} /> Deactivate {activatableChosen}
                  </button>
                )}
                {deactivatedChosen > 0 && (
                  <button
                    type="button"
                    className="pop-action"
                    title="Bring back into Review"
                    onClick={() => {
                      setDeactivated(
                        chosen.map(c => c.id),
                        false,
                      )
                      clearSelection()
                    }}
                  >
                    <CirclePlay size={12} strokeWidth={2} /> Reactivate {deactivatedChosen}
                  </button>
                )}
                <button type="button" className="pop-action is-danger" onClick={() => setConfirming(true)}>
                  <Trash2 size={12} strokeWidth={2} /> Delete…
                </button>
              </>
            )}
          </div>
        )}

        {filtered.length === 0 ? (
          <div className="cards-empty">
            <Layers size={26} strokeWidth={1.4} />
            <div>No cards here yet.</div>
            <div className="cards-empty-sub">
              Select text in a page, right-click, and choose “New card” — or add one from scratch.
            </div>
          </div>
        ) : (
          <div className={cx('cards-list', selected.size > 0 && 'is-selecting')}>
            {filtered.map(card => {
              const TypeIcon = TYPE_ICON[card.type]
              const deckPage = card.pageId ? pages[card.pageId] : null
              const r = retrievability(card, new Date(nowTick))
              const isSelected = selected.has(card.id)
              const deckMuted = !!(card.pageId && mutedDecks[card.pageId])
              const suspended = !!card.deactivated || deckMuted
              return (
                <div
                  key={card.id}
                  className={cx(
                    'card-row',
                    card.archived && 'is-archived',
                    suspended && !card.archived && 'is-deactivated',
                    isSelected && 'is-selected',
                  )}
                >
                  <input
                    type="checkbox"
                    className="card-check"
                    checked={isSelected}
                    aria-label="Select card"
                    // onClick, not onChange: only the mouse event carries the
                    // shift key that extends a range.
                    onChange={() => {}}
                    onClick={e => toggleSelect(card.id, e.shiftKey)}
                  />
                  <button type="button" className="card-row-body" onClick={() => setEditing(card.id)}>
                    <span className={cx('type-chip', 'type-' + card.type)}>
                      <TypeIcon size={12} strokeWidth={1.9} />
                    </span>
                    <span className="card-row-main">
                      <span className="card-row-front">{stripMd(card.front) || 'Untitled card'}</span>
                      <span className="card-row-sub">
                        {card.difficult && <span className="difficult-chip">difficult</span>}
                        {card.deactivated && <span className="deact-chip">deactivated</span>}
                        {!card.deactivated && deckMuted && (
                          <span className="deact-chip">deck deactivated</span>
                        )}
                        {card.back && <span className="card-row-back">{stripMd(card.back)}</span>}
                      </span>
                    </span>
                    <span className="card-row-deck">
                      {card.pageId
                        ? deckPage
                          ? `${iconText(deckPage.icon)} ${deckPage.title || 'Untitled'}`
                          : 'Deleted page'
                        : 'Unfiled'}
                    </span>
                    <span className="card-row-r" title="Estimated recall right now">
                      {card.fsrs.reps > 0 ? Math.round(r * 100) + '%' : '—'}
                    </span>
                    <span className={cx('card-row-due', !card.archived && !suspended && dueLabel(card, nowTick) === 'due now' && 'is-due')}>
                      {suspended && !card.archived ? 'deactivated' : dueLabel(card, nowTick)}
                    </span>
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {editing && cards[editing] && (
        <CardEditModal id={editing} onClose={() => setEditing(null)} />
      )}
      {creating && <NewCardModal onClose={() => setCreating(false)} />}
    </div>
  )
}

// ---------------------------------------------------------------------------

function NewCardModal({ onClose }: { onClose: () => void }) {
  const createCard = useSrsStore(s => s.createCard)
  const [draft, setDraft] = useState<CardDraft>(emptyDraft)
  return (
    <div className="modal-overlay" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="modal-panel modal-narrow">
        <div className="modal-head">
          <span className="modal-title">New card</span>
          <button type="button" className="icon-btn sm" onClick={onClose}>
            <X size={14} strokeWidth={1.8} />
          </button>
        </div>
        <div className="modal-body">
          <CardForm draft={draft} onChange={setDraft} autoFocus withDeck />
        </div>
        <div className="modal-foot">
          <span className="composer-hint">
            {draft.pageId ? 'Filed under its page — shows in that deck' : 'Unfiled — not tied to any text'}
          </span>
          <div className="composer-actions">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!draft.front.trim()}
              onClick={() => {
                createCard({
                  front: draft.front.trim(),
                  back: draft.back.trim(),
                  pageId: draft.pageId,
                  refs: [],
                  type: draft.type,
                  routine: draft.type === 'routine' ? draft.routine : undefined,
                  temp: draft.type === 'temp' ? draft.temp : undefined,
                  difficult: draft.difficult,
                })
                onClose()
              }}
            >
              Create card
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------

function CardEditModal({ id, onClose }: { id: string; onClose: () => void }) {
  const card = useSrsStore(s => s.cards[id])
  const updateCard = useSrsStore(s => s.updateCard)
  const toggleArchive = useSrsStore(s => s.toggleArchive)
  const setDeactivated = useSrsStore(s => s.setDeactivated)
  const deleteCard = useSrsStore(s => s.deleteCard)
  const pages = useStore(s => s.pages)
  const flashRefs = useStore(s => s.flashRefs)
  const nowTick = useClock(s => s.nowTick)

  const [draft, setDraft] = useState<CardDraft>(() => draftFromCard(card))
  const [confirming, setConfirming] = useState(false)
  const [showHistory, setShowHistory] = useState(false)

  const histVersion = useSyncExternalStore(subscribeHistory, historyVersion)
  const history = useMemo(
    () => readCardHistory(id).slice().reverse(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id, histVersion],
  )

  if (!card) return null
  const r = retrievability(card, new Date(nowTick))

  const save = () => {
    updateCard(id, {
      front: draft.front.trim(),
      back: draft.back.trim(),
      // Re-filing is safe for highlight-born cards: their ref chips carry
      // their own page ids, so ref navigation survives a deck change.
      pageId: draft.pageId,
      type: draft.type,
      routine: draft.type === 'routine' ? draft.routine : undefined,
      temp: draft.type === 'temp' ? draft.temp : undefined,
      // undefined, not false, so an unflagged card carries no key on disk.
      difficult: draft.difficult || undefined,
    })
    onClose()
  }

  return (
    <div className="modal-overlay" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="modal-panel modal-narrow">
        <div className="modal-head">
          <span className="modal-title">Edit card</span>
          <div className="modal-head-actions">
            <button
              type="button"
              className="pop-action"
              onClick={() => setDeactivated([id], !card.deactivated)}
              title={
                card.deactivated
                  ? 'Bring back into Review'
                  : 'Sit out of Review, stay visible in Cards'
              }
            >
              {card.deactivated ? (
                <>
                  <CirclePlay size={12} strokeWidth={2} /> Reactivate
                </>
              ) : (
                <>
                  <CirclePause size={12} strokeWidth={2} /> Deactivate
                </>
              )}
            </button>
            <button
              type="button"
              className="pop-action"
              onClick={() => toggleArchive(id)}
              title={card.archived ? 'Bring back into rotation' : 'Keep forever, stop scheduling'}
            >
              {card.archived ? (
                <>
                  <ArchiveRestore size={12} strokeWidth={2} /> Unarchive
                </>
              ) : (
                <>
                  <Archive size={12} strokeWidth={2} /> Archive
                </>
              )}
            </button>
            <button type="button" className="icon-btn sm" onClick={onClose}>
              <X size={14} strokeWidth={1.8} />
            </button>
          </div>
        </div>

        <div className="modal-body">
          {card.archived && (
            <div className="card-archived-note">
              Archived {card.archivedAt ? fmtRelative(card.archivedAt) : ''} — kept forever, never
              scheduled. Its memory estimate keeps decaying below.
            </div>
          )}
          {card.deactivated && !card.archived && (
            <div className="card-archived-note">
              Deactivated {card.deactivatedAt ? fmtRelative(card.deactivatedAt) : ''} — sits out of
              Review until you reactivate it.
            </div>
          )}

          <CardForm draft={draft} onChange={setDraft} withDeck />

          <div className="card-stats">
            <span title="Estimated recall right now">
              knows&nbsp;<strong>{card.fsrs.reps > 0 ? Math.round(r * 100) + '%' : '—'}</strong>
            </span>
            <span>
              reps <strong>{card.fsrs.reps}</strong>
            </span>
            <span>
              lapses <strong>{card.fsrs.lapses}</strong>
            </span>
            <span title="FSRS memory stability, in days">
              stability <strong>{card.fsrs.stability.toFixed(1)}d</strong>
            </span>
            <span>
              created <strong>{fmtRelative(card.createdAt)}</strong>
            </span>
          </div>

          {card.refs.length > 0 && (
            <div className="edit-refs">
              <div className="cf-label">Highlights</div>
              {card.refs.map((ref, i) => {
                const { text, live } = refText(pages, card, ref)
                const refPage = pages[ref.pageId]
                return (
                  <div key={ref.refId} className="refs-item">
                    <div className="refs-quote">
                      <span className="refs-n">{i + 1}</span>
                      <span className="refs-text">{text}</span>
                    </div>
                    <div className="refs-src">
                      {!live && <span className="refs-stale">as highlighted — text has changed</span>}
                      <span className="refs-page">
                        {refPage ? `${iconText(refPage.icon)} ${refPage.title || 'Untitled'}` : 'Deleted page'}
                      </span>
                      {refPage && (
                        <button
                          type="button"
                          className="refs-open"
                          onClick={() => {
                            onClose()
                            flashRefs(card.id, ref.pageId)
                          }}
                        >
                          <ExternalLink size={11} strokeWidth={2} />
                          Open
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          <button type="button" className="refs-toggle" onClick={() => setShowHistory(o => !o)}>
            <FileText size={12} strokeWidth={2} />
            History · {history.length}
          </button>
          {showHistory && (
            <div className="card-history">
              {history.map(v => (
                <div key={v.id} className="card-hist-row">
                  <span className={cx('hist-cause', 'cause-' + v.cause)}>{v.cause}</span>
                  <span className="card-hist-text">
                    <span className="card-hist-front">{v.front || '—'}</span>
                    {v.back && <span className="card-hist-back">{v.back}</span>}
                    <span className="card-hist-meta">
                      {v.type} · {v.schedule}
                    </span>
                  </span>
                  <span className="card-hist-ts">
                    {new Date(v.ts).toLocaleString(undefined, {
                      month: 'short',
                      day: 'numeric',
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="modal-foot">
          {confirming ? (
            <div className="confirm-inline">
              <span>Delete forever? Its history stays in the timeline.</span>
              <button type="button" className="btn" onClick={() => setConfirming(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  deleteCard(id)
                  onClose()
                }}
              >
                Delete
              </button>
            </div>
          ) : (
            <>
              <button type="button" className="btn btn-ghost-danger" onClick={() => setConfirming(true)}>
                <Trash2 size={13} strokeWidth={1.9} /> Delete…
              </button>
              <div className="composer-actions">
                <button type="button" className="btn" onClick={onClose}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!draft.front.trim()}
                  onClick={save}
                >
                  Save
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
