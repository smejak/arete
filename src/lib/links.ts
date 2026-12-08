import { isTauriEnv } from './fs-adapter'

/** The only schemes a link in a document may leave the app through — the same
 * set the desktop opener permits (capabilities/default.json). Vault files are
 * untrusted input: `javascript:`, `file:` and app-specific schemes must not be
 * one click away inside a note someone sent you. */
const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:'])

/** A link target made safe to follow: bare hosts gain https, and anything
 * outside the allowlist (or unparsable) comes back null. */
export function safeHref(url: string): string | null {
  const raw = url.trim()
  const href = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : 'https://' + raw
  try {
    // The parser, not a regex: it is what decides the scheme of `java\tscript:`.
    return SAFE_SCHEMES.has(new URL(href).protocol) ? href : null
  } catch {
    return null
  }
}

/** Open a URL outside the app: system browser on desktop, new tab on web. */
export function openExternal(url: string): void {
  const href = safeHref(url)
  if (!href) return
  if (isTauriEnv()) {
    void import('@tauri-apps/plugin-opener')
      .then(m => m.openUrl(href))
      .catch(() => window.open(href, '_blank', 'noopener'))
    return
  }
  window.open(href, '_blank', 'noopener')
}
