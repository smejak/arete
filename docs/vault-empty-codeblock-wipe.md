# Vault: an empty code block blanked its page on every launch

Status: **fixed** (2026-08-02) in `src/lib/markdown.ts` — parser guard,
serializer guard, and a `pruneEmptyText` sweep behind the whole parser.
Kept for reference: the failure mode is subtle, silent, and worth
recognizing instantly if anything like it recurs.

## Symptom

One page ("benchmarks") appeared completely wiped after every app restart —
title and breadcrumb intact, body empty. Restoring a version from history
brought it back; the next restart wiped it again. No errors surfaced anywhere
except a `[tiptap warn]` in the (invisible) console.

## Root cause — three small facts that compound

1. **Serializer**: an empty code block (a leftover ``` pair with nothing in
   it, sitting inside a collapsed toggle in this case) was written to markdown
   as fence / *blank line* / fence.
2. **Parser**: the fence loop collected that blank line as one empty string,
   passed its `code.length` guard, and emitted
   `{"type":"codeBlock","content":[{"type":"text","text":""}]}`.
   **ProseMirror forbids empty text nodes** — this JSON is invalid.
3. **Boot**: `loadVault` replaces the entire pages map with the disk parse
   (page content is never merged, disk always wins). PageView then mounts
   TipTap on the invalid doc; `nodeFromJSON` throws
   `RangeError: Empty text nodes are not allowed`, and TipTap v2 responds by
   logging a warning and **silently substituting an empty document**.

So the page renders blank while the store still holds ~54 KB of content —
verified in `.arete/history.json`, which minted a full-size `idle` version at
the exact minute a screenshot showed an empty page.

## Why it looked like permanent data loss

- Restore fixes the store, the next sync rewrites the same markdown (the
  empty code block is still on the page), and the next launch re-parses the
  same trap. The cycle is self-sustaining until the empty block is deleted.
- The truly destructive edge: **typing into the blank editor** autosaves the
  empty TipTap doc over the store, and the 1.5 s debounced sync then writes it
  over the vault file. After that, history is the only copy.

## The fix

All in `src/lib/markdown.ts`:

- Parser: guard the code-block text (`codeText ? [t(codeText)] : undefined`),
  not the line count — files already on disk in the old form parse safely.
- Serializer: an empty block writes as an adjacent fence pair, no blank line.
- `pruneEmptyText()` runs over every `markdownToDoc` result, so no present or
  future block handler can hand TipTap an empty text node.

Verified against the real vault: the live `benchmarks.md` (old form) parses
clean, and a serialize→parse→serialize pass over the restored 65 KB version
is byte-identical on the second leg.

## Leftover round-trip debts (known, minor, unfixed)

- `orderedList.start` is dropped — a numbered list not starting at 1 restarts
  at 1 after a vault round-trip (serializer ignores the attr; parser discards
  the leading number).
- Block attrs serialized as `tags: null / blockId: null` normalize away, and a
  trailing empty paragraph is not round-tripped — both cosmetic.

## The deeper lesson

TipTap v2's fallback for invalid content is an **empty document plus a console
warning** — in a local-first app whose boot path overwrites the store from
disk, that combination silently converts one malformed inline node into
apparent loss of an entire page. Any future parser change should keep
`pruneEmptyText` (or a stricter load-time validation) between disk and store.
