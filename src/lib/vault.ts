import { create } from 'zustand'
import type { JSONContent } from '@tiptap/core'
import type { CellValue, DatabaseDef, Page } from '../store/types'
import { useStore } from '../store/store'
import { useSrsStore } from '../store/srs-store'
import { dumpHistory, restoreHistory, subscribeHistory } from './history'
import {
  defaultVault,
  folderPickingSupported,
  pickFolderWithPath,
  requestVaultPermission,
  restoreVault,
  type FolderFS,
} from './fs-adapter'
import { markdownToDoc, pageToMarkdown, sanitizeFilename } from './markdown'
import {
  collectMediaRefs,
  getMedia,
  importMedia,
  listMediaIds,
  mediaFilename,
  parseMediaFilename,
} from './media'
import {
  decodeCardsFile,
  decodeDeviceFile,
  decodeLogsFile,
  EMPTY_CARD_SET,
  encodeCardsFile,
  encodeDeviceFile,
  mergeDeckMutes,
  mergeManyCardSets,
  mergeManyLogs,
  mutedFromLog,
  type CardSet,
  type DeviceState,
} from './srs-sync'
import { isUnsafeKey, parseUntrustedJson } from './safe-json'
import { childIdsOf, childrenOf, type Pages } from './tree'
import type { TagDef } from './tags'

/**
 * The workspace IS a folder, the Obsidian way: every page lives in it as a
 * plain markdown file (folders = hierarchy), and cards, review logs, and
 * history live in a hidden `.arete/` subfolder. Data never leaves the device.
 * On desktop the folder is always there — the remembered one, or
 * ~/Documents/Arete created on first launch. In the browser (File System
 * Access API) a folder must be picked by hand once; same code, two engines.
 * While connected the folder is the durable copy: every change mirrors to
 * disk, and disk changes flow back in — fully on launch, and live while
 * running (a native file watcher on desktop, window-focus scans on the web
 * engine), so edits made by external tools (LLMs, scripts, other editors)
 * appear without a restart.
 */

export interface VaultStatus {
  supported: boolean
  connected: boolean
  name: string | null
  /** Absolute folder path — desktop only, null on the web engine. */
  path: string | null
  /** 'permission' = a remembered vault exists but needs a click to re-grant. */
  state: 'idle' | 'syncing' | 'error' | 'permission'
  lastSync: number | null
  error: string | null
  /** Other devices seen in `.arete/srs/` — when each last CHANGED its data.
   * This is the honest sync signal: "synced just now" only means we merged
   * with whatever iCloud has delivered locally. */
  peers: { device: string; kind: string; writtenAt: number }[]
}

export const useVault = create<VaultStatus>(() => ({
  supported: folderPickingSupported(),
  connected: false,
  name: null,
  path: null,
  state: 'idle',
  lastSync: null,
  error: null,
  peers: [],
}))

/** Stable per-installation id — names this device's file in `.arete/srs/`. */
function deviceId(): string {
  try {
    let id = localStorage.getItem('arete-device-id')
    if (!id) {
      id = crypto.randomUUID().slice(0, 8)
      localStorage.setItem('arete-device-id', id)
    }
    return id
  } catch {
    return 'desktop'
  }
}

let vaultFS: FolderFS | null = null
/** Bumped on every folder swap. A scan or sync pass whose awaits straddle a
 * swap belongs to a vault we have left: folding its results into the store
 * would carry the old folder's pages into the new one on the next write. */
let vaultEpoch = 0
let fileCache = new Map<string, string>()
let syncTimer: number | null = null
let hydrating = false
let subscribed = false

/** Keys written by our own sync passes in the last few seconds — the watcher
 * uses this to drop pure echoes of Arete's writes without a disk scan. */
const recentWrites = new Map<string, number>()
const RECENT_WRITE_MS = 5000
function noteWrite(key: string) {
  const now = Date.now()
  recentWrites.set(key, now)
  if (recentWrites.size > 512) {
    for (const [k, at] of recentWrites) if (now - at > RECENT_WRITE_MS) recentWrites.delete(k)
  }
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/** File path (segments) for every page: roots at the top, children inside a
 * folder named like their parent's file. Duplicate titles get " 2", " 3"… */
function computePaths(pages: Pages): Map<string, string[]> {
  // The shared child index: one grouping pass per pages snapshot (cached),
  // where childrenOf() per node re-filtered and re-sorted the whole map —
  // O(n²·log n) on every sync pass. It also keeps sibling order defined in
  // exactly one place, so vault paths can't drift from the sidebar's order.
  const paths = new Map<string, string[]>()
  const walk = (parentId: string | null, prefix: string[]) => {
    const used = new Set<string>()
    // "media" is reserved at the root for the blob mirror — a page with
    // that title writes to "media 2" instead of colliding with it.
    if (parentId === null) used.add('media')
    for (const id of childIdsOf(pages, parentId)) {
      const page = pages[id]
      const base = sanitizeFilename(page.title || 'Untitled')
      let candidate = base
      let n = 2
      while (used.has(candidate.toLowerCase())) candidate = `${base} ${n++}`
      used.add(candidate.toLowerCase())
      paths.set(page.id, [...prefix, candidate])
      walk(page.id, [...prefix, candidate])
    }
  }
  walk(null, [])
  return paths
}

/** Sentinel "contents" marking a media entry in the sync cache — the actual
 * bytes come from IndexedDB and are immutable per id, so presence is enough. */
const MEDIA_SENTINEL = '\u0000media:'

/** Media refs depend only on a page's own doc, and page objects are replaced
 * immutably on edit — cache per page object so a sync pass only re-walks the
 * pages that actually changed since the last one. */
const mediaRefCache = new WeakMap<Page, [string, string][]>()

function pageMediaRefs(page: Page): [string, string][] {
  const hit = mediaRefCache.get(page)
  if (hit) return hit
  const refs = collectMediaRefs(page.content)
  mediaRefCache.set(page, refs)
  return refs
}

function referencedMedia(pages: Pages, cardMarkdown: string[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const p of Object.values(pages)) {
    for (const [id, name] of pageMediaRefs(p)) out.set(id, name)
  }
  const mdRef = /\]\(media\/([0-9a-f]{8})__([^)]+)\)/g
  for (const md of cardMarkdown) {
    for (const m of md.matchAll(mdRef)) out.set(m[1], m[2])
  }
  return out
}

/**
 * Per-page markdown cache. A sync pass used to re-serialize EVERY page's doc
 * to markdown even though at most a handful changed — O(vault) main-thread
 * work 1.5s after each edit and once a minute forever. Keyed by page object
 * identity (pages are replaced immutably on edit). The one cross-page input
 * is titles — wikilinks and block refs resolve them — so the cache drops
 * whole when any id or title changes; that is the rare rename case, and the
 * common content edit re-serializes exactly one page.
 */
let mdCacheFp = ''
let mdCache = new WeakMap<Page, string>()

function pageMarkdownCached(page: Page, titleOf: (id: string) => string | null): string {
  let md = mdCache.get(page)
  if (md === undefined) {
    md = pageToMarkdown(page, titleOf)
    mdCache.set(page, md)
  }
  return md
}

function refreshMdCacheEpoch(pages: Pages) {
  let fp = ''
  for (const p of Object.values(pages)) fp += p.id + ':' + p.title + '\n'
  if (fp !== mdCacheFp) {
    mdCacheFp = fp
    mdCache = new WeakMap()
  }
}

async function pruneEmptyDirs(fs: FolderFS, path: string[]): Promise<void> {
  const entries = await fs.list(path)
  for (const entry of entries) {
    if (entry.dir && entry.name !== '.arete' && !entry.name.startsWith('.')) {
      await pruneEmptyDirs(fs, [...path, entry.name])
    }
  }
  if (path.length) await fs.removeEmptyDir(path)
}

// ---------------------------------------------------------------------------
// Sync out (app → folder)
// ---------------------------------------------------------------------------

export function scheduleVaultSync() {
  if (!vaultFS || hydrating) return
  if (syncTimer) window.clearTimeout(syncTimer)
  syncTimer = window.setTimeout(() => {
    void runSync()
  }, 1500)
}

/** Sync passes run strictly one after another — a debounce firing while the
 * Sync button's pass is mid-write must not interleave disk reads and writes. */
let syncChain: Promise<void> = Promise.resolve()
function runSync(): Promise<void> {
  syncChain = syncChain.then(doRunSync)
  return syncChain
}

/**
 * Manual "Sync now" (the button in the vault popover). runSync already merges
 * the folder's card state in before writing, so the button is mostly a way to
 * make that happen NOW rather than after the next local edit — plus two things
 * the debounced pass never does: pulling media/ blobs another device pushed
 * since launch (media already mirrored this session is skipped via the cache),
 * and ingesting external page edits (the folder→app direction).
 */
export async function syncVaultNow(): Promise<boolean> {
  const fs = vaultFS
  const epoch = vaultEpoch
  const cache = fileCache
  if (!fs || hydrating) return false
  if (syncTimer) {
    window.clearTimeout(syncTimer)
    syncTimer = null
  }
  try {
    await importVaultMedia(
      fs,
      (filename, id) => cache.set('media/' + filename, MEDIA_SENTINEL + id),
      filename => cache.has('media/' + filename),
    )
  } catch {
    /* best-effort — the merge below is the important half */
  }
  if (vaultEpoch !== epoch) return false // switched folders mid-pull
  await refreshVaultFromDisk(true)
  return useVault.getState().state !== 'error'
}

async function doRunSync() {
  const fs = vaultFS
  const epoch = vaultEpoch
  // Hold the cache this pass belongs to: a swap mid-pass installs a fresh one
  // for the new folder, and seeding it with this vault's paths would make the
  // next pass's sweep delete files it never wrote.
  const cache = fileCache
  if (!fs || hydrating) return
  useVault.setState({ state: 'syncing' })
  try {
    const pagesState = useStore.getState()
    const srs = useSrsStore.getState()
    const pages = pagesState.pages
    const titleOf = (id: string) => (pages[id] ? pages[id].title || 'Untitled' : null)
    refreshMdCacheEpoch(pages)
    const paths = computePaths(pages)

    // Card state: every device owns `.arete/srs/<id>.json` and we read them
    // all (plus the legacy shared files, which older builds still write),
    // merge in memory, and rewrite ONLY our own file — two writers never
    // touch the same file, so iCloud can delay convergence but not lose it.
    const diskCardsText = await fs.read(['.arete', 'cards.json'])
    const diskLogsText = await fs.read(['.arete', 'logs.json'])
    const me = deviceId()
    const deviceFiles: DeviceState[] = []
    let ownDiskText: string | null = null
    for (const entry of await fs.list(['.arete', 'srs'])) {
      if (entry.dir || !entry.name.endsWith('.json')) continue
      const text = await fs.read(['.arete', 'srs', entry.name])
      const dec = decodeDeviceFile(text)
      if (dec) {
        deviceFiles.push(dec)
        if (entry.name === `${me}.json`) ownDiskText = text
      }
    }
    // The reads above straddled a folder swap: this pass describes a vault we
    // have left, so its card merge and its writes belong to no one. The switch
    // runs a pass of its own once it has loaded the new folder.
    if (vaultEpoch !== epoch) return
    const remoteSets: CardSet[] = [decodeCardsFile(diskCardsText) ?? EMPTY_CARD_SET, ...deviceFiles]
    const cardMerge = mergeManyCardSets(
      { cards: srs.cards, threads: srs.threads, snippets: srs.snippets, graveyard: srs.graveyard },
      remoteSets,
    )
    const logMerge = mergeManyLogs(srs.logs, [
      decodeLogsFile(diskLogsText),
      ...deviceFiles.map(d => d.logs),
    ])
    const muteMerge = mergeDeckMutes(srs.deckMuteLog, deviceFiles.map(d => d.deckMutes))
    if (cardMerge.changedVsLocal || logMerge.changedVsLocal || muteMerge.changedVsLocal) {
      useSrsStore.setState({
        cards: cardMerge.cards,
        threads: cardMerge.threads,
        snippets: cardMerge.snippets,
        graveyard: cardMerge.graveyard,
        logs: logMerge.logs,
        deckMuteLog: muteMerge.deckMutes,
        mutedDecks: mutedFromLog(muteMerge.deckMutes),
      })
    }
    useVault.setState({
      peers: deviceFiles
        .filter(d => d.device !== me)
        .map(d => ({ device: d.device, kind: d.kind, writtenAt: d.writtenAt }))
        .sort((a, b) => b.writtenAt - a.writtenAt),
    })
    // Diff the legacy files against the disk truth just read, not the write
    // cache — another (older-build) device may have replaced them since.
    cache.set('.arete/cards.json', diskCardsText ?? '')
    cache.set('.arete/logs.json', diskLogsText ?? '')
    // Our device file rewrites only when its DATA changed — writtenAt is a
    // change stamp, not a sync heartbeat, so idle syncs cost no iCloud churn.
    const coreOf = (s: { cards: unknown; graveyard: unknown; logs: unknown; deckMutes: unknown }) =>
      JSON.stringify([s.cards, s.graveyard, s.logs, s.deckMutes])
    const ownOnDisk = deviceFiles.find(d => d.device === me)
    const core = coreOf({
      cards: cardMerge.cards,
      graveyard: cardMerge.graveyard,
      logs: logMerge.logs,
      deckMutes: muteMerge.deckMutes,
    })
    const ownText =
      ownOnDisk && ownDiskText && coreOf(ownOnDisk) === core
        ? ownDiskText
        : encodeDeviceFile({
            device: me,
            kind: 'Mac',
            writtenAt: Date.now(),
            cards: cardMerge.cards,
            threads: cardMerge.threads,
            snippets: cardMerge.snippets,
            graveyard: cardMerge.graveyard,
            logs: logMerge.logs,
            deckMutes: muteMerge.deckMutes,
          })
    cache.set(`.arete/srs/${me}.json`, ownDiskText ?? '')

    const desired = new Map<string, { segs: string[]; contents: string }>()
    const put = (segs: string[], contents: string) => desired.set(segs.join('/'), { segs, contents })
    for (const [id, segments] of paths) {
      put(
        [...segments.slice(0, -1), segments[segments.length - 1] + '.md'],
        pageMarkdownCached(pages[id], titleOf),
      )
    }
    put(['.arete', 'srs', `${me}.json`], ownText)
    // Legacy mirror of the merged whole — keeps older builds and external
    // tooling working; the desktop is its only writer going forward.
    put(['.arete', 'cards.json'], encodeCardsFile(cardMerge))
    put(['.arete', 'logs.json'], JSON.stringify(logMerge.logs))
    put(['.arete', 'history.json'], dumpHistory())
    put(
      ['.arete', 'meta.json'],
      JSON.stringify(
        {
          version: 1,
          favorites: pagesState.favorites,
          theme: pagesState.theme,
          // Presentation only — colours and group orderings. The tags
          // themselves live on the blocks, so losing this file costs a vault
          // its palette and nothing else.
          tags: pagesState.tagRegistry,
        },
        null,
        2,
      ),
    )
    // Referenced media mirrors into media/; anything no longer referenced
    // falls out of `desired` and is garbage-collected below.
    const cardMd = Object.values(srs.cards).flatMap(c => [c.front, c.back])
    for (const [id, name] of referencedMedia(pages, cardMd)) {
      put(['media', mediaFilename({ id, name })], MEDIA_SENTINEL + id)
    }

    for (const [key, file] of desired) {
      if (cache.get(key) !== file.contents) {
        if (file.contents.startsWith(MEDIA_SENTINEL)) {
          const rec = await getMedia(file.contents.slice(MEDIA_SENTINEL.length))
          if (!rec) continue // blob not on this device; leave any existing file alone
          await fs.writeBinary(file.segs, new Uint8Array(await rec.blob.arrayBuffer()))
          cache.set(key, file.contents)
          noteWrite(key)
        } else {
          await fs.write(file.segs, file.contents)
          cache.set(key, file.contents)
          noteWrite(key)
        }
      }
    }
    let removedAny = false
    for (const key of [...cache.keys()]) {
      if (!desired.has(key)) {
        await fs.remove(key.split('/'))
        cache.delete(key)
        noteWrite(key)
        removedAny = true
      }
    }
    // Only a deletion can leave a directory empty — and the prune walks (and
    // double-lists) every folder in the vault, so idle passes skip it.
    if (removedAny) await pruneEmptyDirs(fs, [])
    // A long write pass can outlive the folder it was written for; the status
    // line belongs to whatever vault is open now.
    if (vaultEpoch === epoch) {
      useVault.setState({ state: 'idle', lastSync: Date.now(), error: null })
    }
  } catch (err) {
    if (vaultEpoch === epoch) {
      useVault.setState({ state: 'error', error: err instanceof Error ? err.message : String(err) })
    }
  }
}

function subscribeStores() {
  if (subscribed) return
  subscribed = true
  // Only state that actually reaches the folder arms a sync pass. zustand
  // fires subscribers on EVERY set — opening a modal, hovering a table row,
  // toggling the sidebar — and each pass serializes the whole vault; gating
  // on the content-bearing slices drops all of that on the floor.
  useStore.subscribe((s, prev) => {
    if (
      s.pages !== prev.pages ||
      s.favorites !== prev.favorites ||
      s.theme !== prev.theme ||
      s.tagRegistry !== prev.tagRegistry
    ) {
      scheduleVaultSync()
    }
  })
  useSrsStore.subscribe((s, prev) => {
    if (
      s.cards !== prev.cards ||
      s.threads !== prev.threads ||
      s.snippets !== prev.snippets ||
      s.graveyard !== prev.graveyard ||
      s.logs !== prev.logs ||
      s.deckMuteLog !== prev.deckMuteLog
    ) {
      scheduleVaultSync()
    }
  })
  subscribeHistory(scheduleVaultSync)
  // A change made seconds before quitting must not die with the debounce —
  // deactivate-a-card-then-⌘Q was exactly that. When the window hides (which
  // quitting does), a pending sync runs NOW instead of in 1.5s.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushVaultSync()
  })
}

/** Run any debounced sync NOW. The editor's own window-hide flush calls this
 * after pushing its content into the store, so a save landed a breath before
 * quitting still reaches the folder. */
export function flushVaultSync() {
  if (syncTimer) {
    window.clearTimeout(syncTimer)
    syncTimer = null
    void runSync()
  }
}

// ---------------------------------------------------------------------------
// Sync in (folder → app, live)
//
// The write mirror above makes the folder follow the app; this makes the app
// follow the folder, so edits by external tools (LLMs, scripts, Obsidian)
// appear while running instead of at the next launch. A page is ingested when
// its on-disk markdown no longer matches the sync cache — our own writes
// compare equal there and fold to nothing. Deletions are deliberately NOT
// ingested: a vanished file's page survives in the app (and is re-written on
// its next edit) rather than being torn out mid-session by a transient state.
// ---------------------------------------------------------------------------

/** Fold external page changes into the store. Returns how many pages changed. */
async function doRefresh(): Promise<number> {
  const fs = vaultFS
  const epoch = vaultEpoch
  const cache = fileCache
  if (!fs || hydrating) return 0
  // Blobs an external tool dropped into media/ have to be pulled in here too,
  // not just at launch. An assistant writing a figure usually writes the page
  // that references it in the same breath, so both land in one scan — and an
  // image node whose blob is missing renders as a broken placeholder that no
  // amount of editing clears. Cached paths are skipped, so the common no-op
  // pass costs one directory listing. Its own try: a media failure must not
  // cost us the page ingest below.
  let mediaAdded = 0
  try {
    await importVaultMedia(
      fs,
      (filename, id) => {
        cache.set('media/' + filename, MEDIA_SENTINEL + id)
        mediaAdded++
      },
      filename => cache.has('media/' + filename),
    )
  } catch {
    /* best-effort, exactly as the page scan below is */
  }
  try {
    const raw = await collectRawFiles(fs, f => cache.has(f.path.join('/')))
    // Scanning the tree straddled a folder swap. These are the previous vault's
    // pages, and the cache they would be diffed against belongs to the new
    // folder — merging them in would move that whole workspace across on the
    // next write. Drop the scan; the new folder gets its own.
    if (vaultEpoch !== epoch) return 0
    // This runs on every window focus and watcher event, and nearly always
    // finds nothing. Comparing bodies is cheap; parsing every page of the vault
    // to discover that is not.
    const differs = (f: RawFile) => !f.csv && f.path.length && cache.get(f.path.join('/')) !== f.body
    if (!mediaAdded && !raw.some(differs)) return 0
    const parsed = parseRawFiles(raw)
    const store = useStore.getState()
    const changed: Record<string, Page> = {}
    for (const file of raw) {
      if (file.csv || !file.path.length) continue
      const key = file.path.join('/')
      if (cache.get(key) === file.body) continue // ours, or unchanged
      const page = parsed[file.id]
      if (!page) continue
      const prev = store.pages[page.id]
      changed[page.id] = {
        ...page,
        createdAt: prev?.createdAt ?? page.createdAt,
        updatedAt: Date.now(),
      }
      cache.set(key, file.body)
    }
    // A new file can hang from a folder that has no page file of its own —
    // parseVaultTree synthesizes those parents; pull missing ancestors in too,
    // or the ingested page would dangle outside the tree.
    for (const page of Object.values(changed)) {
      let pid = page.parentId
      while (pid && !store.pages[pid] && !changed[pid] && parsed[pid]) {
        changed[pid] = parsed[pid]
        pid = parsed[pid].parentId
      }
    }
    const ids = Object.keys(changed)
    if (ids.length || mediaAdded) {
      useStore.setState(s => {
        const openId = s.peekPageId && changed[s.peekPageId] ? s.peekPageId : s.activePageId
        // New blobs remount too. useMediaURL resolves once per mount, so a
        // node that rendered before its file existed holds the broken
        // placeholder forever otherwise — the arriving bytes alone change
        // nothing the editor can see.
        const bump = mediaAdded > 0 || (openId ? Boolean(changed[openId]) : false)
        return {
          pages: { ...s.pages, ...changed },
          // Remount any open editor on the changed page — TipTap holds its own
          // doc and never re-reads store content without the key changing.
          restoreNonce: bump ? s.restoreNonce + 1 : s.restoreNonce,
        }
      })
    }
    return ids.length
  } catch {
    return 0 // scan is best-effort; the next event or focus tries again
  }
}

/** Queue a folder→app scan behind any in-flight sync pass. `withSrs` also
 * runs a full write pass afterwards (which merges `.arete/` card state) even
 * when no page changed — used when the watcher saw `.arete/` activity. */
export function refreshVaultFromDisk(withSrs = false): Promise<void> {
  const pass = async () => {
    const changed = await doRefresh()
    if (withSrs || changed > 0) await doRunSync()
  }
  syncChain = syncChain.then(pass)
  return syncChain
}

let stopWatcher: (() => void) | null = null
let watchTimer: number | null = null
let watchSrsDirty = false
let lastFocusScan = 0

function scheduleRefresh(withSrs: boolean) {
  watchSrsDirty = watchSrsDirty || withSrs
  if (watchTimer) window.clearTimeout(watchTimer)
  watchTimer = window.setTimeout(() => {
    watchTimer = null
    const srs = watchSrsDirty
    watchSrsDirty = false
    void refreshVaultFromDisk(srs)
  }, 400)
}

/** True when every event path is a file we ourselves wrote moments ago. */
function isOwnEcho(paths: string[], base: string): boolean {
  if (!paths.length) return false
  const now = Date.now()
  return paths.every(abs => {
    const norm = abs.replace(/\\/g, '/')
    if (!norm.startsWith(base + '/')) return false
    const at = recentWrites.get(norm.slice(base.length + 1))
    return at !== undefined && now - at <= RECENT_WRITE_MS
  })
}

/** Desktop: a native recursive watcher on the vault path. The web engine has
 * no watch API — it relies on the focus scans hooked in `attach`. */
async function startWatching(fs: FolderFS, tauriPath?: string) {
  stopWatcher?.()
  stopWatcher = null
  if (fs.kind !== 'tauri' || !tauriPath) return
  const base = tauriPath.replace(/\\/g, '/').replace(/\/+$/, '')
  try {
    const { watch } = await import('@tauri-apps/plugin-fs')
    const unwatch = await watch(
      tauriPath,
      event => {
        const paths: string[] = Array.isArray(event?.paths) ? event.paths : []
        if (isOwnEcho(paths, base)) return
        const srs = paths.some(p => p.replace(/\\/g, '/').includes('/.arete/'))
        scheduleRefresh(srs)
      },
      { recursive: true, delayMs: 600 },
    )
    stopWatcher = () => void unwatch()
  } catch {
    /* watching is best-effort — focus scans still pick changes up */
  }
}

let focusHooked = false
function hookFocusScans() {
  if (focusHooked) return
  focusHooked = true
  const scan = () => {
    if (Date.now() - lastFocusScan < 2000) return
    lastFocusScan = Date.now()
    void refreshVaultFromDisk()
  }
  window.addEventListener('focus', scan)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scan()
  })
}

// ---------------------------------------------------------------------------
// Load (folder → app)
//
// "Open existing vault" accepts more than our own output: any folder of
// markdown works, and unzipped Notion exports are recognized and normalized
// on the way in — 32-hex name hashes stripped, relative .md links rewritten
// to wikilinks, database CSVs turned into list pages. The first sync then
// writes everything back in clean Arete form.
// ---------------------------------------------------------------------------

const NOTION_HASH = /\s+[0-9a-f]{32}$/i

function stripNotionName(name: string): string {
  return name.replace(NOTION_HASH, '').trim()
}

/** Rewrite relative markdown-file links (Notion's link style) into wikilinks. */
function normalizeMd(md: string): string {
  return md
    .replace(/\[([^\]]+)\]\(([^)]+\.md)\)/g, (match, _text: string, target: string) => {
      // A real URL that happens to end in .md is a link, not a sibling file.
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return match
      const name = target.split('/').pop()!.replace(/\.md$/, '')
      return `[[${stripNotionName(decodeLoose(name))}]]`
    })
    .replace(/\[([^\]]+)\]\(([^)]+\.csv)\)/g, (_m, text: string) => `[[${stripNotionName(text)}]]`)
}

/** decodeURIComponent throws on a stray `%` — and `[x](100%.md)` in one file
 * must not abort loading the whole vault. */
function decodeLoose(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

function csvToDoc(csv: string): JSONContent {
  const rows = csv.split('\n').filter(r => r.trim()).slice(0, 101)
  const header = rows[0]?.split(',') ?? []
  const items = rows.slice(1).map(row => {
    const cells = row.split(',')
    return {
      type: 'listItem',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: cells[0] || '—', marks: [{ type: 'bold' }] },
            ...(cells.length > 1 ? [{ type: 'text', text: '  ·  ' + cells.slice(1).join(' · ') }] : []),
          ],
        },
      ],
    }
  })
  return {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: `Imported database (${header.join(', ')})` }],
      },
      ...(items.length ? [{ type: 'bulletList', content: items }] : []),
    ],
  }
}

interface RawFile {
  id: string
  title: string
  parentId: string | null
  meta: Record<string, string>
  body: string
  order: number
  csv: boolean
  /** Original on-disk path — becomes the sync cache seed so renames and
   * normalization replace files instead of duplicating them. */
  path: string[]
}

async function collectVaultFiles(
  fs: FolderFS,
  dir: string[],
  parentId: string | null,
  out: RawFile[],
): Promise<void> {
  const entries = await fs.list(dir)
  const mdFiles = entries.filter(e => !e.dir && e.name.endsWith('.md') && !e.name.startsWith('.'))
  const csvFiles = entries.filter(e => !e.dir && e.name.endsWith('.csv') && !e.name.startsWith('.'))
  const dirs = entries.filter(
    e =>
      e.dir &&
      !e.name.startsWith('.') &&
      // The root media/ folder is the blob mirror for images and HTML
      // embeds, not a page container — never walk it into the tree.
      !(dir.length === 0 && e.name === 'media'),
  )

  let idx = 0
  const idsByRawBase = new Map<string, string>()
  const titlesTaken = new Set<string>()
  const unreadable = new Set<string>()
  // One awaited IPC round-trip per file made big vaults load serially — read
  // the directory's files in parallel, then fold them in original order.
  const mdBodies = await Promise.all(mdFiles.map(f => fs.read([...dir, f.name])))
  for (let i = 0; i < mdFiles.length; i++) {
    const file = mdFiles[i]
    const base = file.name.slice(0, -3)
    const raw = mdBodies[i]
    // Unreadable is not empty: invalid UTF-8, an iCloud file still arriving, a
    // symlink out of scope. Parsed as a blank page it would be seeded into the
    // sync cache and the first pass would write that blank over the real file.
    // Skipped, it stays out of the store and out of the cache, so no pass ever
    // touches it, and the next scan picks it up once it reads.
    if (raw === null) {
      unreadable.add(base)
      continue
    }
    const meta: Record<string, string> = {}
    const lines = raw.split('\n')
    if (lines[0] === '---') {
      for (let i = 1; i < lines.length && lines[i] !== '---'; i++) {
        const m = /^([A-Za-z-]+):\s*(.*)$/.exec(lines[i])
        if (m) meta[m[1]] = m[2]
      }
    }
    // Ids become object keys and hand-editable frontmatter can say anything.
    const claimed = meta['arete-id']
    const id =
      claimed && claimed.length <= 512 && !isUnsafeKey(claimed) ? claimed : crypto.randomUUID()
    const title = stripNotionName(base)
    idsByRawBase.set(base, id)
    titlesTaken.add(title.toLowerCase())
    out.push({
      id,
      title,
      parentId,
      meta,
      body: raw,
      order: Number.isFinite(Number(meta.order)) ? Number(meta.order) : idx,
      csv: false,
      path: [...dir, file.name],
    })
    idx++
  }

  for (const file of csvFiles) {
    const base = stripNotionName(file.name.replace(/\.csv$/, '').replace(/_all$/, ''))
    // Skip when a page of the same name already exists here (e.g. our own
    // earlier conversion of this database).
    if (titlesTaken.has(base.toLowerCase())) continue
    const raw = (await fs.read([...dir, file.name])) ?? ''
    out.push({
      id: 'csv:' + [...dir, file.name].join('/'), // stable across launches
      title: base,
      parentId,
      meta: {},
      body: raw,
      order: idx++,
      csv: true,
      path: [...dir, file.name],
    })
  }

  for (const sub of dirs) {
    // Its page file is unreadable, so a page synthesized for this folder would
    // claim that very filename. Leave the subtree for a scan that can read it.
    if (unreadable.has(sub.name)) continue
    let owner = idsByRawBase.get(sub.name)
    if (!owner) {
      // Notion folders pair with a hashed page file of the same stripped name.
      const stripped = stripNotionName(sub.name)
      const match = out.find(f => f.parentId === parentId && f.title === stripped && !f.csv)
      owner = match?.id
    }
    if (!owner) {
      // Folder without a matching page file — represent it as a plain page.
      owner = crypto.randomUUID()
      out.push({
        id: owner,
        title: stripNotionName(sub.name),
        parentId,
        meta: {},
        body: '',
        order: idx++,
        csv: false,
        path: [],
      })
    }
    await collectVaultFiles(fs, [...dir, sub.name], owner, out)
  }
}

/**
 * Two files claiming one id (a note duplicated in Finder keeps the original's
 * frontmatter) would collapse into one page, and the sync pass would then
 * delete whichever file no longer has a page. Each gets its own identity
 * instead. `isKnown` picks the survivor: during a live scan the file we
 * already track keeps the id, or a fresh copy would replace its original.
 */
function uniquifyIds(raw: RawFile[], isKnown: (file: RawFile) => boolean) {
  const seen = new Set<string>()
  for (const file of [...raw.filter(isKnown), ...raw.filter(f => !isKnown(f))]) {
    if (!seen.has(file.id)) {
      seen.add(file.id)
      continue
    }
    const oldId = file.id
    file.id = crypto.randomUUID()
    seen.add(file.id)
    // Its folder of subpages follows it; the original's stay with the original.
    const dir = [...file.path.slice(0, -1), file.path[file.path.length - 1].replace(/\.md$/, '')]
    for (const kid of raw) {
      if (
        kid.parentId === oldId &&
        kid.path.length === dir.length + 1 &&
        dir.every((seg, i) => kid.path[i] === seg)
      ) {
        kid.parentId = file.id
      }
    }
  }
}

async function collectRawFiles(
  fs: FolderFS,
  isKnown: (file: RawFile) => boolean = () => false,
): Promise<RawFile[]> {
  const raw: RawFile[] = []
  await collectVaultFiles(fs, [], null, raw)
  uniquifyIds(raw, isKnown)
  return raw
}

/** The minimum a database needs for the views not to throw: the rest of the
 * shape is read defensively, but these two are indexed straight into. */
function isDatabaseDef(db: DatabaseDef | undefined): db is DatabaseDef {
  return (
    !!db &&
    Array.isArray(db.fields) &&
    Array.isArray(db.views) &&
    db.views.every(v => !!v && typeof v === 'object')
  )
}

/** Read and parse every page in a vault folder — shared by the desktop app
 * (full load) and the iPhone app (read-only pages for deck names and refs). */
export async function parseVaultTree(
  fs: FolderFS,
): Promise<{ pages: Record<string, Page>; raw: RawFile[] }> {
  const raw = await collectRawFiles(fs)
  return { pages: parseRawFiles(raw), raw }
}

function parseRawFiles(raw: RawFile[]): Record<string, Page> {
  const titleToId = new Map<string, string>()
  for (const file of raw) {
    const key = stripNotionName(file.title).toLowerCase()
    if (!titleToId.has(key)) titleToId.set(key, file.id)
  }
  const resolve = (title: string) => titleToId.get(stripNotionName(title).toLowerCase()) ?? null

  const parseJson = <T,>(text: string | undefined): T | undefined => {
    if (!text) return undefined
    try {
      return parseUntrustedJson<T>(text)
    } catch {
      return undefined
    }
  }

  const pages: Record<string, Page> = {}
  for (const file of raw) {
    const parsed = file.csv
      ? { meta: {} as Record<string, string>, content: csvToDoc(file.body) }
      : markdownToDoc(normalizeMd(file.body), resolve)
    const meta = { ...parsed.meta, ...file.meta }
    const parsedDb = parseJson<DatabaseDef>(meta['arete-db'])
    const db = isDatabaseDef(parsedDb) ? parsedDb : undefined
    const parsedProps = parseJson<Record<string, CellValue>>(meta['arete-props'])
    const props = parsedProps && typeof parsedProps === 'object' ? parsedProps : undefined
    pages[file.id] = {
      id: file.id,
      // "Untitled 2.md" etc. are dedup names for blank titles, not titles.
      title: /^Untitled( \d+)?$/.test(file.title) ? '' : file.title,
      icon: meta.icon || null,
      cover: meta.cover || null,
      parentId: file.parentId,
      order: file.order,
      font: meta.font === 'serif' || meta.font === 'mono' ? meta.font : 'sans',
      content: parsed.content,
      ...(db ? { db } : {}),
      ...(props ? { props } : {}),
      createdAt: meta.created ? Date.parse(meta.created) || Date.now() : Date.now(),
      updatedAt: meta.updated ? Date.parse(meta.updated) || Date.now() : Date.now(),
    }
  }
  // Which pages are databases is only known once every file is parsed, so
  // the link → databaseBlock retyping is a pass over the finished map.
  for (const page of Object.values(pages)) {
    if (page.content) page.content = retypeDatabaseLinks(page.content, pages)
  }
  return pages
}

/**
 * A wiki link whose target page is a database is an inline database, not a
 * subpage card: the markdown writes both the same way (`![[Title]]`), and
 * the parser cannot know which it has until the target's own frontmatter has
 * been read. Owner semantics carry over unchanged. Nodes that need no change
 * are returned as-is, so an untouched doc keeps its identity.
 */
function retypeDatabaseLinks(node: JSONContent, pages: Record<string, Page>): JSONContent {
  let out = node
  if (node.type === 'pageLink') {
    const target = typeof node.attrs?.pageId === 'string' ? pages[node.attrs.pageId] : undefined
    if (target?.db) out = { ...node, type: 'databaseBlock' }
  }
  if (node.content) {
    let changed = false
    const kids = node.content.map(c => {
      const next = retypeDatabaseLinks(c, pages)
      if (next !== c) changed = true
      return next
    })
    if (changed) out = { ...out, content: kids }
  }
  return out
}

/** Pull `media/` blobs into IndexedDB. Files without our id prefix are left
 * untouched on disk. `skip` lets callers pass over blobs they already hold. */
export async function importVaultMedia(
  fs: FolderFS,
  onImported?: (filename: string, id: string) => void,
  skip?: (filename: string, id: string) => boolean,
): Promise<void> {
  const entries = await fs.list(['media'])
  // Blobs are immutable per id: one already in IndexedDB never needs its file
  // read again. One bulk key listing beats a hasMedia round-trip per file —
  // without either, every launch read the whole media/ folder into memory
  // just for importMedia to discard the bytes.
  const known = entries.length ? await listMediaIds().catch(() => new Set<string>()) : new Set<string>()
  for (const entry of entries) {
    if (entry.dir) continue
    const parsed = parseMediaFilename(entry.name)
    if (!parsed) continue
    if (skip?.(entry.name, parsed.id)) continue
    if (known.has(parsed.id)) {
      onImported?.(entry.name, parsed.id)
      continue
    }
    const bytes = await fs.readBinary(['media', entry.name])
    if (bytes) {
      await importMedia(parsed.id, parsed.name, bytes)
      onImported?.(entry.name, parsed.id)
    }
  }
}

async function loadVault(fs: FolderFS, srsMode: 'merge' | 'replace' = 'replace'): Promise<boolean> {
  hydrating = true
  try {
    const { pages, raw } = await parseVaultTree(fs)

    // A folder with no markdown can still be a workspace: `.arete/` alone (one
    // seeded by the iPhone app, or one whose pages were deleted) carries the
    // cards, logs and history that define it. Only a folder with neither is
    // empty — the caller seeds a fresh workspace for those.
    if (raw.length === 0 && (await fs.list(['.arete'])).length === 0) return false

    // Seed the sync cache with the files as found on disk, so the first sync
    // renames and normalizes in place instead of leaving stale copies behind.
    // (CSV originals are deliberately not seeded: they stay untouched on disk
    // and their pages regenerate from them.)
    fileCache = new Map()
    for (const file of raw) {
      if (file.path.length && !file.csv) fileCache.set(file.path.join('/'), file.body)
    }

    await importVaultMedia(fs, (filename, id) => {
      fileCache.set('media/' + filename, MEDIA_SENTINEL + id)
    })

    const readJson = async <T>(name: string): Promise<T | null> => {
      const text = await fs.read(['.arete', name])
      if (!text) return null
      try {
        return parseUntrustedJson<T>(text)
      } catch {
        return null
      }
    }

    const diskSet = decodeCardsFile(await fs.read(['.arete', 'cards.json'])) ?? EMPTY_CARD_SET
    const diskLogs = decodeLogsFile(await fs.read(['.arete', 'logs.json']))
    const deviceSets: DeviceState[] = []
    for (const entry of await fs.list(['.arete', 'srs'])) {
      if (entry.dir || !entry.name.endsWith('.json')) continue
      const dec = decodeDeviceFile(await fs.read(['.arete', 'srs', entry.name]))
      if (dec) deviceSets.push(dec)
    }
    const meta = await readJson<{ favorites?: string[]; tags?: TagDef[] }>('meta.json')
    // Switching adopts this folder's history as well: a folder without one has
    // no history, rather than inheriting the folder we came from (plain
    // markdown and Notion exports never carry `.arete/history.json`). On boot
    // ('merge') a missing file means "keep what we have" — it may be the
    // one-time localStorage migration, not yet written anywhere.
    const historyJson = await fs.read(['.arete', 'history.json'])
    restoreHistory(srsMode === 'replace' ? (historyJson ?? '{}') : historyJson)

    const firstRoot = childrenOf(pages, null)[0]?.id ?? null
    useStore.setState({
      pages,
      favorites: Array.isArray(meta?.favorites) ? meta.favorites.filter(id => pages[id]) : [],
      tagRegistry: Array.isArray(meta?.tags) ? meta.tags : [],
      activePageId: firstRoot,
      expanded: {},
      tabs: [],
      activeTabId: null,
      view: 'page',
      flash: null,
    })
    useStore.getState().ensureTabs()
    const remoteLogSets = [diskLogs, ...deviceSets.map(d => d.logs)]
    const remoteMutes = deviceSets.map(d => d.deckMutes)
    if (srsMode === 'merge') {
      // Boot on the remembered vault: reviews done elsewhere (iPhone) live on
      // disk, edits from the final seconds of the last session live locally —
      // keep the freshest of each.
      const s = useSrsStore.getState()
      const cm = mergeManyCardSets(
        { cards: s.cards, threads: s.threads, snippets: s.snippets, graveyard: s.graveyard },
        [diskSet, ...deviceSets],
      )
      const lm = mergeManyLogs(s.logs, remoteLogSets)
      const mm = mergeDeckMutes(s.deckMuteLog, remoteMutes)
      useSrsStore.setState({
        cards: cm.cards,
        threads: cm.threads,
        snippets: cm.snippets,
        graveyard: cm.graveyard,
        logs: lm.logs,
        deckMuteLog: mm.deckMutes,
        mutedDecks: mutedFromLog(mm.deckMutes),
      })
    } else {
      // Switching vaults: adopt this folder's total state — legacy file plus
      // every device file, merged — with no carry-over from the previous one.
      const cm = mergeManyCardSets(EMPTY_CARD_SET, [diskSet, ...deviceSets])
      const lm = mergeManyLogs([], remoteLogSets)
      const mm = mergeDeckMutes({}, remoteMutes)
      useSrsStore.setState({
        cards: cm.cards,
        threads: cm.threads,
        snippets: cm.snippets,
        graveyard: cm.graveyard,
        logs: lm.logs,
        deckMuteLog: mm.deckMutes,
        mutedDecks: mutedFromLog(mm.deckMutes),
      })
    }
    return true
  } finally {
    hydrating = false
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

async function attach(fs: FolderFS, tauriPath?: string) {
  vaultFS = fs
  vaultEpoch++
  fileCache = new Map()
  const { persistVault } = await import('./fs-adapter')
  await persistVault(fs, tauriPath)
  useVault.setState({
    connected: true,
    name: fs.name,
    path: tauriPath ?? null,
    state: 'idle',
    error: null,
  })
  subscribeStores()
  hookFocusScans()
  await startWatching(fs, tauriPath)
}

/** Reset the app to a brand-new workspace: one empty page, no cards, no history. */
function seedFreshWorkspace() {
  restoreHistory('{}')
  useStore.setState({
    pages: {},
    favorites: [],
    activePageId: null,
    expanded: {},
    tabs: [],
    activeTabId: null,
    view: 'page',
    flash: null,
  })
  useSrsStore.setState({
    cards: {},
    threads: {},
    snippets: {},
    logs: [],
    graveyard: {},
    deckMuteLog: {},
    mutedDecks: {},
  })
  useStore.getState().ensureTabs()
  useStore.getState().createPage({})
}

/** Point Arete at a different folder: existing content (an Arete vault, plain
 * markdown, a Notion export) loads in as the workspace; an empty folder
 * starts a brand-new workspace. Resolves false when the picker is cancelled. */
export async function switchVault(): Promise<boolean> {
  const picked = await pickFolderWithPath()
  if (!picked) return false // cancelled
  // The swap runs ON the sync chain, not alongside it: a scan or write pass
  // already queued belongs to the folder we are leaving and must finish against
  // it first. (Closing the picker refocuses the window, which queues a scan of
  // the old folder every single time — this is not a rare interleaving.)
  const swap = syncChain.then(async () => {
    const hadVault = vaultFS !== null
    await attach(picked.fs, picked.tauriPath)
    // `loadVault` adopts whatever the folder carries — pages, or `.arete/`
    // state alone. A folderless (web) workspace moves into its first folder;
    // otherwise a folder with neither means "start fresh", and the folder we
    // came from keeps everything.
    try {
      const loaded = await loadVault(picked.fs)
      if (!loaded && hadVault) seedFreshWorkspace()
    } catch (err) {
      // Half-attached: we hold the new folder but never learned what it
      // carries. Staying attached would mirror the workspace we just left into
      // it on the next keystroke, so let go and let the user pick again.
      vaultFS = null
      vaultEpoch++
      stopWatcher?.()
      stopWatcher = null
      useVault.setState({ connected: false, name: null, path: null, peers: [] })
      throw err
    }
  })
  // A failed swap must not leave the chain rejected — every later pass hangs
  // off it — but the caller still hears about it (the popover shows the error).
  syncChain = swap.catch(() => {})
  await swap
  await runSync()
  return true
}

/** On boot: re-attach the remembered folder; on desktop, fall back to
 * ~/Documents/Arete so the workspace is always a folder on disk. */
export async function initVault() {
  if (!useVault.getState().supported) return
  const restored = await restoreVault().catch(() => null)
  if (restored && 'permission' in restored) {
    useVault.setState({ name: restored.permission, state: 'permission' })
    return
  }
  const target = restored ?? (await defaultVault())
  if (!target) return // web engine: a folder can only be picked by hand
  await attach(target.fs, target.tauriPath)
  await loadVault(target.fs, 'merge')
  await runSync()
}

/** Web only: permission re-grant needs a user gesture (Reconnect button). */
export async function reconnectVault(): Promise<boolean> {
  const granted = await requestVaultPermission()
  if (!granted) return false
  await attach(granted.fs, granted.tauriPath)
  await loadVault(granted.fs, 'merge')
  await runSync()
  return true
}
