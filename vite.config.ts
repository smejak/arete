import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * The production CSP. It is a <meta> tag, not `app.security.csp`, because Tauri
 * sends that policy on every asset, and the embed host (public/embed.html) has
 * to go without one: its whole job is running an embed's inline scripts inside
 * the sandbox. Dev goes without, since Vite's HMR needs inline scripts and a
 * websocket. `unsafe-inline` for styles is for React style attributes and the
 * flash rules lib/refs.ts injects; scripts get no such allowance, so markup that
 * slips into the webview cannot run, and with it cannot reach the fs IPC.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ipc: http://ipc.localhost",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

const contentSecurityPolicy = (): Plugin => ({
  name: 'arete-csp',
  apply: 'build',
  transformIndexHtml: () => [
    {
      tag: 'meta',
      attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP },
      injectTo: 'head-prepend',
    },
  ],
})

/** Every webview we run in takes woff2, its first choice, so the woff and ttf
 * fallbacks in the font packages would only ever be dead weight in the bundle. */
const woff2Only = (): Plugin => ({
  name: 'arete-woff2-only',
  apply: 'build',
  enforce: 'pre',
  transform(code, id) {
    if (!/\/(@fontsource|katex)\/.*\.css$/.test(id)) return
    return code.replace(/,\s*url\([^)]+\)\s*format\(['"](?:woff|truetype)['"]\)/g, '')
  },
})

export default defineConfig({
  plugins: [react(), contentSecurityPolicy(), woff2Only()],
  // Opt-in for the code shared with arete-ios — see EmbedFrame in Media.tsx.
  define: { 'import.meta.env.VITE_EMBED_HOST': JSON.stringify('/embed.html') },
})
