# Review: trailing Enter/Space re-reveals (or double-rates) the next card

Status: **diagnosed, not fixed** (2026-08-02, v0.0.7 code). Filed for reference —
revisit if it starts biting more often.

## Symptom

Rating a card with **Again** made the same card reappear *already opened* —
back visible, rating row showing — instead of front-only. Observed on a
temporary card (`2×/day`), where Again-retry legitimately keeps the card at the
front of the queue. The review **was** recorded correctly (reviewed-today count
advanced, `0/2 today` unchanged, as Again should behave).

## What it is not

- Not the reveal-reset: the effect at `ReviewView.tsx` (`useEffect` on
  `[current?.id, session]`) fires on every rating and does reset `revealed`.
  Confirmed by mouse-only testing: click Show answer → click Again → card
  returns front-only, every time.
- Not the scheduler: `applyReview` (`src/lib/srs.ts`) intentionally leaves
  `daySlotsDone` untouched on Again, so `dueAt` returns start-of-today and the
  temp card stays immediately due. The "same card comes back" part is the
  designed retry.

## The actual mechanism

Two inputs collide in `ReviewView`'s window keydown handler
(`src/components/ReviewView.tsx`, the `onKey` effect):

```ts
if (!revealed && (e.key === ' ' || e.key === 'Enter')) setRevealed(true)
```

Rating buttons are plain `<button>`s, so a keyboard user (Tab / macOS Full
Keyboard Access — the `:focus-visible` ring on a rating button in the bug
screenshot proves keyboard focus was in the row) activates **Again with
Enter**. The gesture doesn't end cleanly at one keydown:

1. Enter №1 activates the focused Again button → `rate(1)` → card retries,
   reset flips to front-only, the button unmounts, focus falls to `body`.
2. Enter №2 (double-tap, or key auto-repeat at 30–90 ms) lands on `body`,
   falls through to the window handler, matches `!revealed && Enter` →
   **instantly reveals the same card**. Looks like "it came back open".

A faster sibling, also reproduced: if Enter №2 arrives before React's passive
effect flush (auto-repeat can), the rating row is *still mounted* and the still
focused button fires again → **the card is rated twice in one gesture** (two
`rating: 1` log entries with the same timestamp).

Space is the same family with a twist: while revealed, Space is intercepted as
`rate(3)` (Good), so a held Space machine-guns reveal→Good→reveal→Good.

## Reproduction (dev, Chrome against `npm run dev`)

1. Seed a temp card (`perDay: 2`, future `until`) into `localStorage`
   `arete-srs`, reload, open Review.
2. Reveal, focus the Again button (`document.querySelector('.rate-again').focus()`
   or Tab), press Enter twice ~0.5 s apart → card returns **already revealed**.
3. Same but two Enters back-to-back (auto-repeat speed) → **two review logs**,
   card ends front-only.

Mouse-only clicking never reproduces either.

## Sketched fix (when it matters)

All in the `onKey` handler in `ReviewView.tsx`:

- Ignore Space/Enter when `e.target` is (inside) a `<button>` — buttons own
  their activation; the handler should only serve bare-focus keyboard flow.
- Ignore `e.repeat` events outright.
- Add a short post-rating cool-down (~300 ms, timestamp ref set in `rate()`)
  before Space/Enter may reveal again — the Anki approach, and the only part
  that also catches a genuine fast double-tap.
