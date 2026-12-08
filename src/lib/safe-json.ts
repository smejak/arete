/**
 * JSON from a vault folder is untrusted — a folder can arrive from a zip, a
 * Notion export or a stranger. JSON.parse creates `__proto__` as an ordinary
 * own key, and that key turns dangerous later, when the value is copied or
 * merged: TipTap's mergeAttributes (GHSA-cp6q-959q-f8rh, unfixed on v2) will
 * lift such a key off a doc's attrs into live DOM attributes.
 *
 * The reviver costs several times a plain parse and history.json can be many
 * megabytes, so it only runs when the text could hold the key at all: spelled
 * out, or hidden behind a \u escape, which JSON.stringify itself never emits
 * for these characters.
 */
export function parseUntrustedJson<T = unknown>(text: string): T {
  if (!text.includes('__proto__') && !text.includes('\\u')) return JSON.parse(text) as T
  return JSON.parse(text, (key, value) => (key === '__proto__' ? undefined : value)) as T
}

/** A key that would resolve through Object.prototype instead of to data —
 * `obj[key] = x` with `__proto__` swaps the object's prototype outright. */
export const isUnsafeKey = (key: string): boolean => key in Object.prototype

/** Own-property lookup for maps keyed by file content: a page whose frontmatter
 * says `cover: constructor` must find nothing, not Object.prototype.constructor. */
export const ownValue = <T>(map: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(map, key) ? map[key] : undefined
