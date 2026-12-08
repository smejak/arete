import type { FsrsState, RetiredRecord, ReviewLogEntry, SrsCard } from '../store/types'
import { parseUntrustedJson } from './safe-json'

/**
 * Cross-device merge for the flashcard state that lives in the vault.
 *
 * Since v3 every device owns its own file — `.arete/srs/<deviceId>.json`,
 * holding that device's full view (cards + graveyard + logs) — and each sync
 * reads EVERYONE's files, merges in memory, and rewrites only its own. No two
 * writers ever touch the same file, so an eventually-consistent transport
 * (iCloud) can delay convergence but can never fork or lose a write the way
 * two devices overwriting one shared cards.json could. The legacy files
 * (`.arete/cards.json` + `logs.json`) remain as a desktop-written mirror so
 * older builds and external tools keep working.
 *
 * Merge rules:
 * - logs are append-only → union by log id (reviews on both devices sum)
 * - cards merge PER FIELD-GROUP when the same id diverged:
 *   · content (front/back/type/pageId/…) follows the latest `updatedAt`
 *   · scheduling (fsrs, day counters) follows the latest `fsrs.last_review`
 *   so an edit on one device and a review on the other both survive.
 * - deletions are tombstones in a graveyard so they replicate instead of
 *   resurrecting; tombstones expire after 90 days. A tombstone is only
 *   overturned by a genuine EDIT after the deletion (compared via `updatedAt`),
 *   never by a review — otherwise a stale review could un-delete a card.
 */

export interface CardSet {
  cards: Record<string, SrsCard>
  /** Threads and snippets from the retired Snippets feature. Nothing edits
   * them any more; they are merged and written back as-is so vaults that used
   * the feature keep what they wrote. Absent in older files — decoded as {}. */
  threads: Record<string, RetiredRecord>
  snippets: Record<string, RetiredRecord>
  /** Shared by all three: a tombstone is a tombstone whatever it buried. */
  graveyard: Record<string, number>
}

/** A deck-mute TOGGLE, stamped: on and off both travel, so the freshest
 * intent wins everywhere and an unmute can't be resurrected by an old mute
 * still sitting in another device's file. */
export interface DeckMuteEntry {
  on: boolean
  at: number
}
export type DeckMutes = Record<string, DeckMuteEntry>

/** One device's full view, as stored in `.arete/srs/<device>.json`. */
export interface DeviceState extends CardSet {
  logs: ReviewLogEntry[]
  /** Absent in files written by older builds — decoded as {}. */
  deckMutes: DeckMutes
  device: string
  /** Human label for diagnostics — 'Mac', 'iPhone'. */
  kind: string
  /** When this device last CHANGED its file (not merely synced). */
  writtenAt: number
}

/** Muted-only view of the log — what the UI filters on (id → mutedAt). */
export function mutedFromLog(log: DeckMutes): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [id, e] of Object.entries(log)) if (e?.on) out[id] = e.at
  return out
}

const MUTE_OFF_TTL = 90 * 24 * 3600 * 1000

/** Per-deck last-writer-wins across every device's log. Stale OFF records
 * eventually compact away — they only exist to outvote older ON records. */
export function mergeDeckMutes(
  local: DeckMutes,
  remotes: (DeckMutes | undefined)[],
  now = Date.now(),
): { deckMutes: DeckMutes; changedVsLocal: boolean } {
  const merged: DeckMutes = {}
  const fold = (log: DeckMutes | undefined) => {
    for (const [id, e] of Object.entries(log ?? {})) {
      if (!e || typeof e.at !== 'number') continue
      if (!e.on && now - e.at > MUTE_OFF_TTL) continue
      const cur = merged[id]
      if (!cur || e.at > cur.at) merged[id] = { on: !!e.on, at: e.at }
    }
  }
  fold(local)
  remotes.forEach(fold)
  const localKeys = Object.keys(local)
  const mergedKeys = Object.keys(merged)
  const changedVsLocal =
    localKeys.length !== mergedKeys.length ||
    mergedKeys.some(id => merged[id].on !== local[id]?.on || merged[id].at !== local[id]?.at)
  return { deckMutes: merged, changedVsLocal }
}

export const EMPTY_CARD_SET: CardSet = { cards: {}, threads: {}, snippets: {}, graveyard: {} }
export const LOG_CAP = 20_000
const GRAVE_TTL = 90 * 24 * 3600 * 1000

export function cardFreshness(c: { updatedAt?: number; fsrs?: FsrsState }): number {
  return Math.max(c.updatedAt ?? 0, scheduleFreshness(c))
}

/** Review recency: applyReview refreshes fsrs.last_review for every card
 * type, so this is the authoritative "when did a review last touch it". */
export function scheduleFreshness(c: { fsrs?: FsrsState }): number {
  const reviewed = c.fsrs?.last_review ? new Date(c.fsrs.last_review).getTime() : 0
  return Number.isFinite(reviewed) ? reviewed : 0
}

/** The shape the merge needs: a content clock and a schedule. Cards, threads
 * and snippets all satisfy it, and all three want the same rule. */
interface Mergeable {
  id: string
  updatedAt?: number
  fsrs?: FsrsState
  day?: string
  daySlotsDone?: number
  lastCorrectAt?: number
  suspendedUntil?: number
  skipStreak?: number
}

/** Combine two copies of the same record: newest content, newest schedule —
 * independently, so edit-here + review-there keeps both. */
function mergeRecord<T extends Mergeable>(a: T, b: T): T {
  const content = (b.updatedAt ?? 0) > (a.updatedAt ?? 0) ? b : a
  const schedule = scheduleFreshness(b) > scheduleFreshness(a) ? b : a
  if (content === schedule) return content
  return {
    ...content,
    fsrs: schedule.fsrs,
    day: schedule.day,
    daySlotsDone: schedule.daySlotsDone,
    lastCorrectAt: schedule.lastCorrectAt,
    // Both belong to the schedule side: a skip is a scheduling act, and the
    // suspension it sets would otherwise be dropped by a content-only edit.
    suspendedUntil: schedule.suspendedUntil,
    skipStreak: schedule.skipStreak,
  }
}

/** cards.json is `{version: 2, cards, graveyard}`; v1 files were a bare map. */
export function decodeCardsFile(text: string | null): CardSet | null {
  if (!text) return null
  try {
    const parsed = parseUntrustedJson<Record<string, unknown> | null>(text)
    if (!parsed || typeof parsed !== 'object') return null
    if ('cards' in parsed) {
      return {
        cards: (parsed.cards as Record<string, SrsCard>) ?? {},
        threads: (parsed.threads as Record<string, RetiredRecord>) ?? {},
        snippets: (parsed.snippets as Record<string, RetiredRecord>) ?? {},
        graveyard: (parsed.graveyard as Record<string, number>) ?? {},
      }
    }
    return { cards: parsed as Record<string, SrsCard>, threads: {}, snippets: {}, graveyard: {} }
  } catch {
    return null
  }
}

export function encodeCardsFile(set: CardSet): string {
  // Version 2; `threads`/`snippets` are retired-feature data, kept as-is.
  return JSON.stringify(
    {
      version: 2,
      cards: set.cards,
      threads: set.threads,
      snippets: set.snippets,
      graveyard: set.graveyard,
    },
    null,
    2,
  )
}

export function decodeLogsFile(text: string | null): ReviewLogEntry[] {
  if (!text) return []
  try {
    const parsed = parseUntrustedJson(text)
    return Array.isArray(parsed) ? (parsed as ReviewLogEntry[]) : []
  } catch {
    return []
  }
}

export function encodeDeviceFile(state: DeviceState): string {
  return JSON.stringify(
    {
      version: 3,
      device: state.device,
      kind: state.kind,
      writtenAt: state.writtenAt,
      cards: state.cards,
      threads: state.threads,
      snippets: state.snippets,
      graveyard: state.graveyard,
      logs: state.logs,
      deckMutes: state.deckMutes,
    },
    null,
    2,
  )
}

export function decodeDeviceFile(text: string | null): DeviceState | null {
  if (!text) return null
  try {
    const parsed = parseUntrustedJson<Record<string, unknown> | null>(text)
    if (!parsed || typeof parsed !== 'object' || !('cards' in parsed)) return null
    return {
      cards: (parsed.cards as Record<string, SrsCard>) ?? {},
      threads: (parsed.threads as Record<string, RetiredRecord>) ?? {},
      snippets: (parsed.snippets as Record<string, RetiredRecord>) ?? {},
      graveyard: (parsed.graveyard as Record<string, number>) ?? {},
      logs: Array.isArray(parsed.logs) ? (parsed.logs as ReviewLogEntry[]) : [],
      deckMutes:
        parsed.deckMutes && typeof parsed.deckMutes === 'object'
          ? (parsed.deckMutes as DeckMutes)
          : {},
      device: typeof parsed.device === 'string' ? parsed.device : 'unknown',
      kind: typeof parsed.kind === 'string' ? parsed.kind : 'Device',
      writtenAt: typeof parsed.writtenAt === 'number' ? parsed.writtenAt : 0,
    }
  } catch {
    return null
  }
}

export function mergeCardSets(
  local: CardSet,
  remote: CardSet,
  now = Date.now(),
): CardSet & { changedVsLocal: boolean } {
  return mergeManyCardSets(local, [remote], now)
}

/** Fold any number of remote sets (legacy file + every device file) into the
 * local view. Object identity is preserved for untouched local cards, so the
 * changedVsLocal flag stays a cheap reference check. */
export function mergeManyCardSets(
  local: CardSet,
  remotes: CardSet[],
  now = Date.now(),
): CardSet & { changedVsLocal: boolean } {
  const graveyard: Record<string, number> = {}
  const buryAll = (g: Record<string, number>) => {
    for (const [id, ts] of Object.entries(g)) {
      if (typeof ts === 'number' && now - ts < GRAVE_TTL) {
        graveyard[id] = Math.max(graveyard[id] ?? 0, ts)
      }
    }
  }
  buryAll(local.graveyard)
  remotes.forEach(r => buryAll(r.graveyard))

  /** Fold one collection: freshest copy per id, then apply the tombstones. */
  const foldOne = <T extends Mergeable>(
    localMap: Record<string, T>,
    remoteMaps: Record<string, T>[],
  ): { merged: Record<string, T>; changed: boolean } => {
    const merged: Record<string, T> = {}
    const consider = (c: T) => {
      if (!c?.id) return
      const cur = merged[c.id]
      merged[c.id] = cur ? mergeRecord(cur, c) : c
    }
    Object.values(localMap).forEach(consider)
    remoteMaps.forEach(r => Object.values(r).forEach(consider))

    for (const id of Object.keys(merged)) {
      const buried = graveyard[id]
      if (!buried) continue
      // Compare against the content-edit time (`updatedAt`), NOT review
      // recency: a review must not un-bury something deleted elsewhere.
      // Only a genuine edit after the deletion counts as a recreate.
      const editedAt = merged[id].updatedAt ?? 0
      if (editedAt <= buried) delete merged[id]
      else delete graveyard[id] // edited after deletion → genuinely recreated
    }

    const localIds = Object.keys(localMap)
    const changed =
      localIds.length !== Object.keys(merged).length ||
      localIds.some(id => merged[id] !== localMap[id])
    return { merged, changed }
  }

  const c = foldOne(local.cards, remotes.map(r => r.cards ?? {}))
  const t = foldOne(local.threads ?? {}, remotes.map(r => r.threads ?? {}))
  const n = foldOne(local.snippets ?? {}, remotes.map(r => r.snippets ?? {}))

  const graveIds = Object.keys(graveyard)
  const graveChanged =
    graveIds.length !== Object.keys(local.graveyard).length ||
    graveIds.some(id => graveyard[id] !== local.graveyard[id])
  return {
    cards: c.merged,
    threads: t.merged,
    snippets: n.merged,
    graveyard,
    changedVsLocal: c.changed || t.changed || n.changed || graveChanged,
  }
}

export function mergeLogs(
  local: ReviewLogEntry[],
  remote: ReviewLogEntry[],
): { logs: ReviewLogEntry[]; changedVsLocal: boolean } {
  return mergeManyLogs(local, [remote])
}

export function mergeManyLogs(
  local: ReviewLogEntry[],
  remotes: ReviewLogEntry[][],
): { logs: ReviewLogEntry[]; changedVsLocal: boolean } {
  const seen = new Set(local.map(l => l.id))
  const fresh: ReviewLogEntry[] = []
  for (const remote of remotes) {
    for (const l of remote) {
      if (l?.id && !seen.has(l.id)) {
        seen.add(l.id)
        fresh.push(l)
      }
    }
  }
  if (!fresh.length) return { logs: local, changedVsLocal: false }
  const logs = [...local, ...fresh].sort((a, b) => a.ts - b.ts).slice(-LOG_CAP)
  return { logs, changedVsLocal: true }
}
