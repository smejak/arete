import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CalendarClock,
  ExternalLink,
  Flag,
  Focus,
  GraduationCap,
  Quote,
  Repeat,
  Timer,
} from 'lucide-react'
import { useStore } from '../store/store'
import { useSrsStore } from '../store/srs-store'
import { useClock } from '../store/clock'
import { dueAt, isDue, previewIntervals, reviewOrder, scheduleLabel, localDay } from '../lib/srs'
import { refText } from '../lib/refs'
import { cx } from '../lib/util'
import { PageIcon, iconText } from '../lib/icon'
import type { SrsCard } from '../store/types'
import { CardSide } from './CardTextEditor'
import { Select } from './Select'

const TYPE_ICON = { standard: Repeat, routine: CalendarClock, temp: Timer } as const
const TYPE_LABEL = { standard: 'Spaced', routine: 'Routine', temp: 'Temporary' } as const

const RATINGS: { r: 1 | 2 | 3 | 4; label: string; key: string; kind: 'again' | 'ok' }[] = [
  { r: 1, label: 'Again', key: '1', kind: 'again' },
  { r: 2, label: 'Hard', key: '2', kind: 'ok' },
  { r: 3, label: 'Good', key: '3', kind: 'ok' },
  { r: 4, label: 'Easy', key: '4', kind: 'ok' },
]

function fmtNextDue(ts: number): string {
  const d = new Date(ts)
  if (localDay(ts) === localDay(Date.now())) {
    return 'today at ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  }
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
}

export function ReviewView() {
  const cards = useSrsStore(s => s.cards)
  const logs = useSrsStore(s => s.logs)
  const mutedDecks = useSrsStore(s => s.mutedDecks)
  const newestRoutineFirst = useSrsStore(s => s.newestRoutineFirst)
  const reviewCard = useSrsStore(s => s.reviewCard)
  const setDifficult = useSrsStore(s => s.setDifficult)
  const sweep = useSrsStore(s => s.sweep)
  const pages = useStore(s => s.pages)
  const nowTick = useClock(s => s.nowTick)
  const openPage = useStore(s => s.openPage)
  const flashRefs = useStore(s => s.flashRefs)
  const setView = useStore(s => s.setView)

  const [session, setSession] = useState(0)
  const [revealed, setRevealed] = useState(false)
  const [showRefs, setShowRefs] = useState(false)
  /** Review scope: everything, unfiled cards, or one page's deck. */
  const [deckFilter, setDeckFilter] = useState<'all' | 'unfiled' | string>('all')
  /** Focus mode: hide the daily (routine + temporary) cards for this visit,
   *  leaving only spaced repetition. Deliberately not persisted. */
  const [focus, setFocus] = useState(false)
  /** Set difficult-flagged cards aside for this visit. Also not persisted. */
  const [skipDifficult, setSkipDifficult] = useState(false)
  const inFocus = (c: SrsCard) => (!focus || c.type === 'standard') && (!skipDifficult || !c.difficult)
  const shownAt = useRef(Date.now())

  useEffect(() => {
    sweep()
  }, [sweep])

  // Due counts per deck over the deck-unfiltered due set — feeds the dropdown.
  // Also counts due daily and difficult cards anywhere, which decides whether
  // each filter is offered, and how many the active filters are holding back.
  const { dueByDeck, dailyDue, difficultDue, hiddenDue } = useMemo(() => {
    const now = new Date()
    const counts = new Map<string, number>()
    let daily = 0
    let difficult = 0
    let hidden = 0
    for (const c of Object.values(cards)) {
      if (!isDue(c, now)) continue
      if (c.pageId && mutedDecks[c.pageId]) continue
      if (c.type !== 'standard') daily++
      if (c.difficult) difficult++
      if (!inFocus(c)) {
        hidden++
        continue
      }
      const key = c.pageId ?? 'unfiled'
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return { dueByDeck: counts, dailyDue: daily, difficultDue: difficult, hiddenDue: hidden }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards, mutedDecks, nowTick, session, focus, skipDifficult])

  // A filtered deck whose page disappears falls back to all cards.
  useEffect(() => {
    if (deckFilter !== 'all' && deckFilter !== 'unfiled' && !pages[deckFilter]) setDeckFilter('all')
  }, [deckFilter, pages])

  const inDeck = (c: SrsCard) =>
    deckFilter === 'all' || (deckFilter === 'unfiled' ? c.pageId == null : c.pageId === deckFilter)

  const queue = useMemo(() => {
    const now = new Date()
    return Object.values(cards)
      .filter(c => isDue(c, now))
      .filter(c => !(c.pageId && mutedDecks[c.pageId]))
      .filter(inDeck)
      .filter(inFocus)
      .sort(reviewOrder(now, newestRoutineFirst))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards, mutedDecks, newestRoutineFirst, nowTick, session, deckFilter, focus, skipDifficult])

  const deckOptions = useMemo(() => {
    const total = [...dueByDeck.values()].reduce((a, b) => a + b, 0)
    const opts: { id: string; label: string }[] = [{ id: 'all', label: `All decks · ${total}` }]
    const unfiled = dueByDeck.get('unfiled') ?? 0
    if (unfiled > 0 || deckFilter === 'unfiled') opts.push({ id: 'unfiled', label: `Unfiled · ${unfiled}` })
    const ids = [...dueByDeck.keys()].filter(k => k !== 'unfiled' && pages[k])
    // Keep the active deck listed even once it hits 0 due, so the select
    // doesn't jump out from under the finished session.
    if (deckFilter !== 'all' && deckFilter !== 'unfiled' && pages[deckFilter] && !ids.includes(deckFilter)) {
      ids.push(deckFilter)
    }
    ids
      .map(id => ({ id, title: pages[id].title || 'Untitled', n: dueByDeck.get(id) ?? 0 }))
      .sort((a, b) => b.n - a.n || a.title.localeCompare(b.title))
      .forEach(p => opts.push({ id: p.id, label: `${p.title} · ${p.n}` }))
    return opts
  }, [dueByDeck, pages, deckFilter])

  const deckSelect = deckOptions.length > 1 && (
    <Select
      className="review-deck-filter"
      title="Review one deck"
      value={deckFilter}
      onChange={setDeckFilter}
      options={deckOptions.map(o => ({ value: o.id, label: o.label }))}
    />
  )

  // Offered while there are daily cards to hide; kept while on so it can be undone.
  const focusToggle = (focus || dailyDue > 0) && (
    <button
      type="button"
      className={cx('review-focus', focus && 'is-on')}
      aria-pressed={focus}
      title={focus ? `Show daily cards again (${dailyDue} due)` : 'Hide daily cards — spaced repetition only'}
      onClick={() => setFocus(f => !f)}
    >
      <Focus size={13} strokeWidth={1.9} />
      Focus
    </button>
  )

  // Same rule: offered while a difficult card is due, kept while on.
  const difficultToggle = (skipDifficult || difficultDue > 0) && (
    <button
      type="button"
      className={cx('review-focus', 'is-icon', skipDifficult && 'is-on')}
      aria-pressed={skipDifficult}
      aria-label="Skip difficult cards"
      title={
        skipDifficult
          ? `Show difficult cards again (${difficultDue} due)`
          : 'Set cards flagged difficult aside'
      }
      onClick={() => setSkipDifficult(on => !on)}
    >
      <Flag size={13} strokeWidth={1.9} />
    </button>
  )
  const filters = (focusToggle || difficultToggle) && (
    <>
      {focusToggle}
      {difficultToggle}
    </>
  )

  const current: SrsCard | undefined = queue[0]

  useEffect(() => {
    setRevealed(false)
    setShowRefs(false)
    shownAt.current = Date.now()
  }, [current?.id, session])

  const toggleDifficult = () => {
    if (current) setDifficult([current.id], !current.difficult)
  }

  const rate = (r: 1 | 2 | 3 | 4) => {
    if (!current) return
    reviewCard(current.id, r, Date.now() - shownAt.current)
    setSession(s => s + 1)
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      if (!current) return
      if (e.key === 'd' || e.key === 'D') {
        e.preventDefault()
        toggleDifficult()
      } else if (!revealed && (e.key === ' ' || e.key === 'Enter')) {
        e.preventDefault()
        setRevealed(true)
      } else if (revealed) {
        if (e.key === ' ') {
          e.preventDefault()
          rate(3)
        } else {
          const hit = RATINGS.find(x => x.key === e.key)
          if (hit) {
            e.preventDefault()
            rate(hit.r)
          }
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, current?.difficult, revealed, session])

  const reviewedToday = useMemo(() => {
    const today = localDay(Date.now())
    return logs.filter(l => localDay(l.ts) === today).length
  }, [logs])

  const intervals = useMemo(
    () => (current && current.type === 'standard' ? previewIntervals(current, new Date()) : null),
    [current],
  )

  const nextDue = useMemo(() => {
    const now = Date.now()
    let min: number | null = null
    for (const c of Object.values(cards)) {
      if (!inDeck(c) || !inFocus(c)) continue
      if (c.pageId && mutedDecks[c.pageId]) continue
      const d = dueAt(c, new Date(now))
      if (d !== null && d > now && (min === null || d < min)) min = d
    }
    return min
  }, [cards, mutedDecks, nowTick, session, deckFilter, focus, skipDifficult]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!current) {
    return (
      <div className="view-scroll">
        <div className="review-wrap">
          {(deckSelect || filters) && (
            <div className="review-meta">
              {deckSelect}
              {filters}
            </div>
          )}
          <div className="review-empty">
            <GraduationCap size={28} strokeWidth={1.4} />
            <div className="review-empty-title">
              {session > 0 ? 'Session complete' : 'All clear'}
            </div>
            <div className="review-empty-sub">
              {session > 0 && <>You reviewed {session} card{session === 1 ? '' : 's'}. </>}
              {hiddenDue > 0 && (
                <>
                  {hiddenDue}{' '}
                  {focus && !skipDifficult ? 'daily ' : skipDifficult && !focus ? 'difficult ' : ''}
                  card{hiddenDue === 1 ? '' : 's'} still due, set aside for now.{' '}
                </>
              )}
              {nextDue ? (
                <>Next card {fmtNextDue(nextDue)}.</>
              ) : (
                hiddenDue === 0 && 'Highlight text in any page to make your first card.'
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  const TypeIcon = TYPE_ICON[current.type]
  const deck = current.pageId ? pages[current.pageId] : null
  const progress =
    current.type === 'temp' && current.temp
      ? `${current.day === localDay(Date.now()) ? current.daySlotsDone ?? 0 : 0}/${current.temp.perDay} today`
      : null

  return (
    <div className="view-scroll">
      <div className="review-wrap">
        <div className="review-meta">
          <span className="review-count">
            {queue.length} due · {reviewedToday} reviewed today
          </span>
          {deckSelect}
          {filters}
        </div>

        <div className="review-card">
          <div className="review-card-top">
            <span className={cx('type-chip', 'type-' + current.type)}>
              <TypeIcon size={12} strokeWidth={1.9} />
              {TYPE_LABEL[current.type]}
            </span>
            <span className="review-schedule">{scheduleLabel(current)}</span>
            {progress && <span className="review-progress">{progress}</span>}
            <button
              type="button"
              className={cx('review-flag', current.difficult && 'is-on')}
              aria-pressed={!!current.difficult}
              title={current.difficult ? 'Unflag — no longer difficult (D)' : 'Flag as difficult (D)'}
              onClick={toggleDifficult}
            >
              <Flag size={12} strokeWidth={1.9} />
              {current.difficult ? 'Difficult' : 'Flag'}
            </button>
            {deck && (
              <button type="button" className="review-deck" onClick={() => openPage(deck.id)}>
                <PageIcon icon={deck.icon} size={12} strokeWidth={1.8} />
                <span>{deck.title || 'Untitled'}</span>
              </button>
            )}
          </div>

          <CardSide markdown={current.front} className="review-front" />

          {revealed ? (
            <>
              <div className="review-divider" />
              {current.back ? (
                <CardSide markdown={current.back} className="review-back" />
              ) : (
                <div className="review-back"><span className="review-noback">—</span></div>
              )}
            </>
          ) : (
            <button type="button" className="review-reveal" onClick={() => setRevealed(true)}>
              Show answer <kbd className="kbd">space</kbd>
            </button>
          )}

          {current.refs.length > 0 && (
            <div className="review-refs">
              <button type="button" className="refs-toggle" onClick={() => setShowRefs(o => !o)}>
                <Quote size={12} strokeWidth={2} />
                Refs · {current.refs.length}
              </button>
              {showRefs && (
                <div className="refs-list">
                  {current.refs.map((ref, i) => {
                    const { text, live } = refText(pages, current, ref)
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
                              onClick={() => flashRefs(current.id, ref.pageId)}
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
            </div>
          )}
        </div>

        {revealed && (
          <div className="review-ratings">
            {RATINGS.map(({ r, label, key, kind }) => (
              <button
                key={r}
                type="button"
                className={cx('rate-btn', kind === 'again' ? 'rate-again' : 'rate-ok')}
                onClick={() => rate(r)}
              >
                <span className="rate-label">{label}</span>
                <span className="rate-sub">
                  {intervals
                    ? intervals[r]
                    : r === 1
                      ? 'retry'
                      : current.type === 'temp'
                        ? 'counts'
                        : 'done'}
                </span>
                <kbd className="kbd">{key}</kbd>
              </button>
            ))}
          </div>
        )}

        <div className="review-hint">
          {current.type === 'routine' && 'Routine cards return on their schedule — only correct answers advance it.'}
          {current.type === 'temp' &&
            current.temp &&
            `Cramming until ${new Date(current.temp.until).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, then this card archives itself.`}
          {current.type === 'standard' && 'Intervals grow with every correct answer.'}
        </div>

        <button type="button" className="review-browse" onClick={() => setView('cards')}>
          Browse all cards →
        </button>
      </div>
    </div>
  )
}
