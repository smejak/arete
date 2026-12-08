/**
 * Daily planner — the model behind the `planner` / `plannerEvent` nodes.
 *
 * A planner is one day, midnight to midnight. Each event is a span of minutes
 * from midnight plus ordinary block content, so everything a page can hold
 * (marks, lists, footnotes, card highlights) works inside a time block.
 *
 * On disk it is a ```arete-planner fence holding one line of JSON; each event
 * carries its content as markdown, so the payload can grow fields without new
 * syntax and a hand-edit that breaks the JSON stays visible as a code block.
 */

export const DAY_MIN = 24 * 60
/** Drags snap to this many minutes; it is also the shortest event. */
export const SNAP_MIN = 15
/** The grid's row: one line every half hour, a label every hour. */
export const SLOT_MIN = 30
/** Height of one row on screen. */
export const SLOT_PX = 24
export const PX_PER_MIN = SLOT_PX / SLOT_MIN
/** Room above midnight and below the last line so the edge labels fit. */
export const PLANNER_PAD = 10

export interface Span {
  start: number
  end: number
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

export const snapDown = (min: number) => Math.floor(min / SNAP_MIN) * SNAP_MIN
export const snapNearest = (min: number) => Math.round(min / SNAP_MIN) * SNAP_MIN

/** A span on the grid: whole snap steps, inside the day, never empty. */
export function sanitizeSpan(start: unknown, end: unknown): Span {
  let s = snapNearest(clamp(toMinutes(start) ?? 9 * 60, 0, DAY_MIN - SNAP_MIN))
  let e = snapNearest(clamp(toMinutes(end) ?? s + 60, 0, DAY_MIN))
  if (e - s < SNAP_MIN) {
    e = Math.min(DAY_MIN, s + SNAP_MIN)
    s = e - SNAP_MIN
  }
  return { start: s, end: e }
}

/** "HH:MM" for the file — readable when someone opens the markdown. */
export const toClock = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`

function toMinutes(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw)
  if (typeof raw !== 'string') return null
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(raw)
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}

/**
 * Side-by-side columns for overlapping events, the way calendar apps do it:
 * events that overlap (directly or through a chain) form a cluster, each one
 * takes the leftmost column free at its start, and every member of a cluster
 * shares its width equally — two overlapping events get half each.
 */
export function layoutColumns(spans: Span[]): { col: number; cols: number }[] {
  const out = spans.map(() => ({ col: 0, cols: 1 }))
  const order = spans
    .map((s, i) => i)
    .sort((a, b) => spans[a].start - spans[b].start || spans[b].end - spans[a].end)
  let cluster: number[] = []
  let columnEnds: number[] = []
  let clusterEnd = -1
  const close = () => {
    for (const i of cluster) out[i].cols = columnEnds.length
    cluster = []
    columnEnds = []
  }
  for (const i of order) {
    const { start, end } = spans[i]
    if (start >= clusterEnd) close()
    let col = columnEnds.findIndex(e => e <= start)
    if (col === -1) {
      col = columnEnds.length
      columnEnds.push(end)
    } else columnEnds[col] = end
    out[i].col = col
    cluster.push(i)
    clusterEnd = Math.max(clusterEnd, end)
  }
  close()
  return out
}

// -- display ---------------------------------------------------------------

let hourFmt: Intl.DateTimeFormat | null = null
let timeFmt: Intl.DateTimeFormat | null = null
const at = (min: number) => new Date(2000, 0, 1, Math.floor(min / 60), min % 60)

/** The hour labels down the side, in the system's 12/24-hour style. */
export function hourLabel(hour: number): string {
  hourFmt ??= new Intl.DateTimeFormat(undefined, { hour: 'numeric' })
  return hourFmt.format(at(hour * 60))
}

export function timeLabel(min: number): string {
  timeFmt ??= new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
  // Midnight at the END of the day reads as midnight, not as the day's start.
  return timeFmt.format(at(min % DAY_MIN))
}

export const spanLabel = (s: Span) => `${timeLabel(s.start)} – ${timeLabel(s.end)}`

// -- file format -------------------------------------------------------------

export const PLANNER_FENCE = 'arete-planner'

export interface PlannerEventData extends Span {
  md: string
}

export function plannerToJSON(events: PlannerEventData[]): string {
  return JSON.stringify({
    events: events.map(e => ({ start: toClock(e.start), end: toClock(e.end), md: e.md })),
  })
}

/** Null when the payload is not a planner — the caller then keeps the fence as
 * a code block, so a broken hand-edit never silently deletes the day. */
export function parsePlannerJSON(text: string): PlannerEventData[] | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const list = (raw as { events?: unknown }).events
  if (list !== undefined && !Array.isArray(list)) return null
  return (list ?? [])
    .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object' && !Array.isArray(e))
    .slice(0, 500)
    .map(e => ({ ...sanitizeSpan(e.start, e.end), md: typeof e.md === 'string' ? e.md : '' }))
}
