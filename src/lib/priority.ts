/** Inline priority bars: a five-level rating that flows with text. */

export const PRIORITY_MAX = 5

/** 0 = unset (freshly inserted, nothing chosen yet); 1–5 = the level. */
export function clampPriority(v: unknown): number {
  const n = Math.round(Number(v))
  return Number.isFinite(n) ? Math.min(PRIORITY_MAX, Math.max(0, n)) : 0
}
