import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  CalendarClock,
  ChevronDown,
  Flag,
  Highlighter,
  Inbox,
  Maximize2,
  Minimize2,
  Plus,
  Repeat,
  Timer,
  X,
} from 'lucide-react'
import type { CardType, Page, RoutineConfig, SrsCard, TempConfig } from '../store/types'
import { useStore } from '../store/store'
import { localDay } from '../lib/srs'
import { childrenOf } from '../lib/tree'
import { cx } from '../lib/util'
import { Select } from './Select'
import { PageIcon } from '../lib/icon'
import { CardTextEditor } from './CardTextEditor'
import { Popover } from './Popover'

// ---------------------------------------------------------------------------
// Draft model shared by the composer and the card editor
// ---------------------------------------------------------------------------

export interface CardDraft {
  front: string
  back: string
  /** The page acting as this card's deck; null = unfiled. */
  pageId: string | null
  type: CardType
  routine: RoutineConfig
  temp: TempConfig
  /** Flagged difficult — Review can set these aside. */
  difficult: boolean
}

export const defaultRoutine = (): RoutineConfig => ({
  every: 1,
  unit: 'day',
  mode: 'anytime',
  times: ['09:00'],
  count: 3,
  gapHours: 2,
})

export const defaultTemp = (): TempConfig => ({
  perDay: 5,
  gapMinutes: 30,
  until: Date.now() + 7 * 86_400_000,
})

export const emptyDraft = (): CardDraft => ({
  front: '',
  back: '',
  pageId: null,
  type: 'standard',
  routine: defaultRoutine(),
  temp: defaultTemp(),
  difficult: false,
})

export const draftFromCard = (card: SrsCard): CardDraft => ({
  front: card.front,
  back: card.back,
  pageId: card.pageId ?? null,
  type: card.type,
  routine: card.routine ?? defaultRoutine(),
  temp: card.temp ?? defaultTemp(),
  difficult: !!card.difficult,
})

const TYPES: { key: CardType; label: string; icon: typeof Repeat; blurb: string }[] = [
  { key: 'standard', label: 'Spaced', icon: Repeat, blurb: 'Classic spaced repetition — intervals grow as you remember.' },
  { key: 'routine', label: 'Routine', icon: CalendarClock, blurb: 'Returns on a fixed rhythm, no matter how well you know it.' },
  { key: 'temp', label: 'Temporary', icon: Timer, blurb: 'Crams hard until a date, then archives itself.' },
]

// ---------------------------------------------------------------------------
// Deck picker — pages act as decks, mirroring the iPhone composer
// ---------------------------------------------------------------------------

function flattenPages(pages: Record<string, Page>): { page: Page; depth: number }[] {
  const out: { page: Page; depth: number }[] = []
  const walk = (parentId: string | null, depth: number) => {
    for (const p of childrenOf(pages, parentId)) {
      out.push({ page: p, depth })
      walk(p.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
}

function DeckRow({ pageId, onPick }: { pageId: string | null; onPick: (id: string | null) => void }) {
  const pages = useStore(s => s.pages)
  const [at, setAt] = useState<DOMRect | null>(null)
  const flat = useMemo(() => flattenPages(pages), [pages])
  const deck = pageId ? pages[pageId] : null
  const pick = (id: string | null) => {
    onPick(id)
    setAt(null)
  }
  return (
    <>
      <div className="cf-label">Deck</div>
      <button
        type="button"
        className="cf-deck"
        onClick={e => setAt(e.currentTarget.getBoundingClientRect())}
      >
        <span className="cf-deck-cur">
          {deck ? (
            <>
              <span className="cf-deck-icon">
                <PageIcon icon={deck.icon} size={13} strokeWidth={1.8} />
              </span>
              {deck.title || 'Untitled'}
            </>
          ) : (
            <>
              <Inbox size={13} strokeWidth={1.8} /> Unfiled
            </>
          )}
        </span>
        <ChevronDown size={13} strokeWidth={2} />
      </button>
      {at && (
        <Popover anchor={at} onClose={() => setAt(null)} className="deck-pop">
          <button
            type="button"
            className={cx('deck-row', pageId === null && 'is-active')}
            onClick={() => pick(null)}
          >
            <Inbox size={13} strokeWidth={1.8} />
            <span className="deck-row-title">Unfiled — standalone card</span>
          </button>
          {flat.map(({ page, depth }) => (
            <button
              key={page.id}
              type="button"
              className={cx('deck-row', pageId === page.id && 'is-active')}
              style={{ paddingLeft: 10 + depth * 14 }}
              onClick={() => pick(page.id)}
            >
              <span className="cf-deck-icon">
                <PageIcon icon={page.icon} size={13} strokeWidth={1.8} />
              </span>
              <span className="deck-row-title">{page.title || 'Untitled'}</span>
            </button>
          ))}
        </Popover>
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// Form
// ---------------------------------------------------------------------------

export function CardForm({
  draft,
  onChange,
  autoFocus = false,
  withDeck = false,
}: {
  draft: CardDraft
  onChange: (next: CardDraft) => void
  autoFocus?: boolean
  /** Show the deck (page) picker — used where a card isn't already bound
   * to a page by its highlights. */
  withDeck?: boolean
}) {
  const patch = (p: Partial<CardDraft>) => onChange({ ...draft, ...p })

  return (
    <div className="card-form">
      <div className="cf-label">Front</div>
      <CardTextEditor
        value={draft.front}
        autoFocus={autoFocus}
        placeholder='Write the question, or press "/" for blocks…'
        onChange={front => patch({ front })}
      />
      <div className="cf-label">Back</div>
      <CardTextEditor
        value={draft.back}
        placeholder='Write the answer, or press "/" for blocks…'
        onChange={back => patch({ back })}
      />
      <ScheduleFields draft={draft} onChange={patch} withDeck={withDeck} />
      <button
        type="button"
        className={cx('cf-difficult', draft.difficult && 'is-on')}
        aria-pressed={draft.difficult}
        onClick={() => patch({ difficult: !draft.difficult })}
      >
        <Flag size={13} strokeWidth={1.9} />
        <span>{draft.difficult ? 'Flagged difficult' : 'Flag as difficult'}</span>
        <span className="cf-difficult-sub">Review can set difficult cards aside</span>
      </button>
    </div>
  )
}

/** Deck + schedule controls for a card. */
export interface ScheduleDraft {
  pageId: string | null
  type: CardType
  routine: RoutineConfig
  temp: TempConfig
}

export function ScheduleFields({
  draft,
  onChange,
  withDeck = false,
  label = 'Schedule',
}: {
  draft: ScheduleDraft
  onChange: (patch: Partial<ScheduleDraft>) => void
  withDeck?: boolean
  label?: string
}) {
  const patch = onChange
  const patchRoutine = (p: Partial<RoutineConfig>) => patch({ routine: { ...draft.routine, ...p } })
  const patchTemp = (p: Partial<TempConfig>) => patch({ temp: { ...draft.temp, ...p } })
  const [newTime, setNewTime] = useState('12:00')
  const untilDay = localDay(draft.temp.until)

  return (
    <>
      {withDeck && <DeckRow pageId={draft.pageId} onPick={pageId => patch({ pageId })} />}

      <div className="cf-label">{label}</div>
      <div className="cf-types">
        {TYPES.map(t => (
          <button
            key={t.key}
            type="button"
            className={cx('cf-type', draft.type === t.key && 'is-active')}
            onClick={() => patch({ type: t.key })}
          >
            <t.icon size={14} strokeWidth={1.8} />
            <span>{t.label}</span>
          </button>
        ))}
      </div>
      <div className="cf-blurb">{TYPES.find(t => t.key === draft.type)?.blurb}</div>

      {draft.type === 'routine' && (
        <div className="cf-config">
          <div className="cf-row">
            <span>Every</span>
            <input
              type="number"
              min={1}
              max={30}
              className="cf-mini"
              value={draft.routine.every}
              onChange={e => patchRoutine({ every: Math.max(1, Number(e.target.value) || 1) })}
            />
            <Select
              value={draft.routine.unit}
              onChange={v => patchRoutine({ unit: v as RoutineConfig['unit'] })}
              options={(['day', 'week', 'month'] as const).map(unit => ({
                value: unit,
                label: draft.routine.every === 1 ? unit : unit + 's',
              }))}
            />
          </div>
          <div className="cf-seg">
            {(
              [
                ['anytime', 'Anytime'],
                ['times', 'At times'],
                ['gaps', 'Spaced out'],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={cx('cf-seg-btn', draft.routine.mode === mode && 'is-active')}
                onClick={() => patchRoutine({ mode })}
              >
                {label}
              </button>
            ))}
          </div>
          {draft.routine.mode === 'times' && (
            <div className="cf-row cf-wrap">
              {draft.routine.times.map(t => (
                <span key={t} className="cf-chip">
                  {t}
                  <button
                    type="button"
                    className="cf-chip-x"
                    aria-label={`Remove ${t}`}
                    onClick={() => patchRoutine({ times: draft.routine.times.filter(x => x !== t) })}
                  >
                    <X size={11} strokeWidth={2.2} />
                  </button>
                </span>
              ))}
              <input
                type="time"
                className="cf-mini cf-time"
                value={newTime}
                onChange={e => setNewTime(e.target.value)}
              />
              <button
                type="button"
                className="cf-add"
                onClick={() => {
                  if (newTime && !draft.routine.times.includes(newTime)) {
                    patchRoutine({ times: [...draft.routine.times, newTime].sort() })
                  }
                }}
              >
                <Plus size={13} strokeWidth={2} /> Add time
              </button>
            </div>
          )}
          {draft.routine.mode === 'gaps' && (
            <div className="cf-row">
              <input
                type="number"
                min={1}
                max={12}
                className="cf-mini"
                value={draft.routine.count}
                onChange={e => patchRoutine({ count: Math.max(1, Number(e.target.value) || 1) })}
              />
              <span>sessions,</span>
              <input
                type="number"
                min={1}
                max={12}
                className="cf-mini"
                value={draft.routine.gapHours}
                onChange={e => patchRoutine({ gapHours: Math.max(1, Number(e.target.value) || 1) })}
              />
              <span>h apart — first on open</span>
            </div>
          )}
        </div>
      )}

      {draft.type === 'temp' && (
        <div className="cf-config">
          <div className="cf-row">
            <input
              type="number"
              min={1}
              max={20}
              className="cf-mini"
              value={draft.temp.perDay}
              onChange={e => patchTemp({ perDay: Math.max(1, Number(e.target.value) || 1) })}
            />
            <span>correct / day until</span>
            <input
              type="date"
              className="cf-mini cf-date"
              value={untilDay}
              onChange={e => {
                const [y, m, d] = e.target.value.split('-').map(Number)
                if (y && m && d) patchTemp({ until: new Date(y, m - 1, d, 23, 59, 59).getTime() })
              }}
            />
          </div>
          <div className="cf-row">
            <input
              type="number"
              min={0}
              max={480}
              className="cf-mini"
              value={draft.temp.gapMinutes}
              onChange={e => patchTemp({ gapMinutes: Math.max(0, Number(e.target.value) || 0) })}
            />
            <span>min between reviews · archives itself after the date</span>
          </div>
        </div>
      )}    </>
  )
}

// ---------------------------------------------------------------------------
// Anchored composer — sits to the right of the text block
// ---------------------------------------------------------------------------

type Pos = { top: number; left: number }

/** Keep a w×h panel at `p` fully on screen, with a small margin. */
function clampToViewport(p: Pos, w: number, h: number): Pos {
  const m = 8
  return {
    top: Math.round(Math.max(m, Math.min(p.top, window.innerHeight - h - m))),
    left: Math.round(Math.max(m, Math.min(p.left, window.innerWidth - w - m))),
  }
}

export function CardComposer({
  refs,
  anchorTop,
  pageRight,
  capturing,
  onAddHighlight,
  onCancel,
  onCreate,
}: {
  refs: { refId: string; snapshot: string }[]
  anchorTop: number
  pageRight: number
  capturing: boolean
  onAddHighlight: () => void
  onCancel: () => void
  onCreate: (draft: CardDraft) => void
}) {
  const [draft, setDraft] = useState<CardDraft>(emptyDraft)
  const [expanded, setExpanded] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<Pos | null>(null)
  const [dragging, setDragging] = useState(false)
  // Once the panel has been dragged it stays where it was put (kept inside the
  // viewport) instead of snapping back beside its highlight.
  const draggedRef = useRef(false)

  // Mid-capture the pop-up steps aside: the page is fully interactive and the
  // dot cursor shows; finishing (or cancelling) the highlight brings it back.
  const ghost = expanded && capturing

  // Place the panel beside its highlight, or keep a dragged panel in view.
  // (The modal variant is centered by CSS instead.)
  const place = useCallback(() => {
    const el = panelRef.current
    if (!el || expanded) return
    const w = el.offsetWidth
    const h = el.offsetHeight
    setPos(prev => {
      let next: Pos
      if (draggedRef.current && prev) {
        next = clampToViewport(prev, w, h)
      } else {
        const vw = window.innerWidth
        const vh = window.innerHeight
        const left = Math.min(pageRight + 24, vw - w - 16)
        const top = Math.max(58, Math.min(anchorTop - 20, vh - Math.min(h, vh - 96) - 20))
        next = { top, left: Math.max(16, left) }
      }
      return prev && prev.top === next.top && prev.left === next.left ? prev : next
    })
  }, [anchorTop, pageRight, expanded])

  useLayoutEffect(place, [place, refs.length])

  // Re-place whenever the panel changes size, not just when the draft does:
  // an image in the card loads (and grows the panel) well after the edit that
  // inserted it, and a panel placed while short would push its footer below
  // the viewport with nothing to scroll.
  useLayoutEffect(() => {
    const el = panelRef.current
    if (!el || expanded) return
    const ro = new ResizeObserver(place)
    ro.observe(el)
    window.addEventListener('resize', place)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [place, expanded])

  // Drag by the header, so the panel can be moved off text it covers.
  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (expanded || e.button !== 0 || !pos) return
    if ((e.target as HTMLElement).closest('button')) return
    const el = panelRef.current
    if (!el) return
    e.preventDefault()
    const head = e.currentTarget
    const dx = e.clientX - pos.left
    const dy = e.clientY - pos.top
    head.setPointerCapture(e.pointerId)
    setDragging(true)
    const move = (ev: PointerEvent) => {
      draggedRef.current = true
      setPos(
        clampToViewport({ top: ev.clientY - dy, left: ev.clientX - dx }, el.offsetWidth, el.offsetHeight),
      )
    }
    const end = () => {
      head.removeEventListener('pointermove', move)
      head.removeEventListener('pointerup', end)
      head.removeEventListener('pointercancel', end)
      setDragging(false)
    }
    head.addEventListener('pointermove', move)
    head.addEventListener('pointerup', end)
    head.addEventListener('pointercancel', end)
  }

  return createPortal(
    <>
      {expanded && (
        <div
          className={cx('composer-backdrop', ghost && 'is-ghost')}
          onClick={() => setExpanded(false)}
        />
      )}
      <div
        ref={panelRef}
        className={cx(
          'composer',
          expanded && 'is-modal',
          ghost && 'is-ghost',
          dragging && 'is-dragging',
        )}
        style={
          expanded
            ? undefined
            : pos
              ? { top: pos.top, left: pos.left }
              : { top: 0, left: 0, visibility: 'hidden' }
        }
      >
      <div
        className="composer-head"
        onPointerDown={startDrag}
        title={expanded ? undefined : 'Drag to move'}
      >
        <span className="composer-title">New card</span>
        <span className="composer-head-btns">
          <button
            type="button"
            className="icon-btn sm"
            onClick={() => setExpanded(o => !o)}
            title={expanded ? 'Back to the side panel' : 'Expand'}
          >
            {expanded ? (
              <Minimize2 size={13} strokeWidth={1.8} />
            ) : (
              <Maximize2 size={13} strokeWidth={1.8} />
            )}
          </button>
          <button type="button" className="icon-btn sm" onClick={onCancel} title="Discard (removes highlights)">
            <X size={14} strokeWidth={1.8} />
          </button>
        </span>
      </div>

      <div className="composer-scroll">
        <button
          type="button"
          className={cx('composer-highlight', capturing && 'is-capturing')}
          onClick={onAddHighlight}
          disabled={capturing}
        >
          <Highlighter size={14} strokeWidth={1.8} />
          {capturing ? 'Select text in the page… (esc to stop)' : 'Add another highlight'}
        </button>

        <div className="composer-refs">
          {refs.map((r, i) => (
            <div key={r.refId} className="composer-ref">
              <span className="composer-ref-n">{i + 1}</span>
              <span className="composer-ref-text">{r.snapshot}</span>
            </div>
          ))}
        </div>

        <CardForm draft={draft} onChange={setDraft} autoFocus />
      </div>

      <div className="composer-foot">
        <span className="composer-hint">Highlight copied — ⌘V pastes it</span>
        <div className="composer-actions">
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!draft.front.trim()}
            onClick={() => onCreate(draft)}
          >
            Create card
          </button>
        </div>
      </div>
      </div>
    </>,
    document.body,
  )
}
