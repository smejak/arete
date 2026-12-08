import { Suspense, lazy, useEffect } from 'react'
import { useStore } from './store/store'
import { useSrsStore } from './store/srs-store'
import { useClock } from './store/clock'
import { childrenOf } from './lib/tree'
import { cx } from './lib/util'
import { isTauriEnv } from './lib/fs-adapter'
import { recordPageVersion } from './lib/history'
import { Sidebar } from './components/Sidebar'
import { TabBar } from './components/TabBar'
import { Topbar } from './components/Topbar'
import { PageView } from './components/PageView'
import { PagePeek } from './components/PagePeek'
import { DatabasePage } from './components/db/DatabasePage'
import { SearchModal } from './components/SearchModal'
import { BlockSearchModal } from './components/BlockSearchModal'
import { GroupWindow } from './components/GroupWindow'
import { TagManager } from './components/TagManager'
import { HistoryStepper } from './components/HistoryStepper'

// Rarely-open surfaces load on first use, so startup parses the editor and
// not the review stack, the charts and the settings.
const ReviewView = lazy(() => import('./components/ReviewView').then(m => ({ default: m.ReviewView })))
const CardsView = lazy(() => import('./components/CardsView').then(m => ({ default: m.CardsView })))
const InsightsView = lazy(() =>
  import('./components/InsightsView').then(m => ({ default: m.InsightsView })),
)
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then(m => ({ default: m.SettingsModal })),
)

export default function App() {
  const theme = useStore(s => s.theme)
  const sidebarOpen = useStore(s => s.sidebarOpen)
  const searchOpen = useStore(s => s.searchOpen)
  const blockSearchOpen = useStore(s => s.blockSearchOpen)
  const openGroup = useStore(s => s.openGroup)
  const tagManagerOpen = useStore(s => s.tagManagerOpen)
  const settingsOpen = useStore(s => s.settingsOpen)
  const setSettingsOpen = useStore(s => s.setSettingsOpen)
  const stepper = useStore(s => s.stepper)
  const setTagManagerOpen = useStore(s => s.setTagManagerOpen)
  const setOpenGroup = useStore(s => s.setOpenGroup)
  const activePageId = useStore(s => s.activePageId)
  // Narrow facts, not the pages map: subscribing to `pages` re-rendered the
  // entire app shell (tabs, sidebar, topbar, editor mount) on every autosave.
  const activeMissing = useStore(s => !s.activePageId || !s.pages[s.activePageId])
  const activeIsDb = useStore(s => !!(s.activePageId && s.pages[s.activePageId]?.db))
  const toggleSidebar = useStore(s => s.toggleSidebar)
  const setSearchOpen = useStore(s => s.setSearchOpen)
  const view = useStore(s => s.view)
  const restoreNonce = useStore(s => s.restoreNonce)

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  const fontScale = useStore(s => s.fontScale)
  useEffect(() => {
    document.documentElement.style.setProperty('--text-scale', String(fontScale || 1))
  }, [fontScale])

  // Self-heal: always have a page to show, and at least one tab.
  useEffect(() => {
    if (!activeMissing) return
    const s = useStore.getState()
    const first = childrenOf(s.pages, null)[0]
    if (first) s.openPage(first.id)
    else s.createPage({})
  }, [activeMissing])

  useEffect(() => {
    // IndexedDB hydration is async — the vault load replaces store state, so
    // it must wait for the cache to land first or the late-arriving cache
    // would overwrite the fresher vault copy. ensureTabs waits too: it WRITES,
    // and a write before hydration resolves persists the fresh seed over the
    // real state — worse, the persist deletes the localStorage fallback copy
    // mid-hydration. Reproduced downstream in arete-code on first IDB boot:
    // pages re-seeded while cards survived.
    void Promise.all([
      import('./lib/persist').then(p => Promise.all([p.whenHydrated(useStore), p.whenHydrated(useSrsStore)])),
    ]).then(() => {
      useStore.getState().ensureTabs()
      return import('./lib/vault').then(v => v.initVault())
    })
    void import('./lib/menu').then(m => m.installAppMenu())
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return
      if (e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen(!useStore.getState().searchOpen)
      } else if (e.key.toLowerCase() === 'r' && !e.shiftKey && !e.altKey) {
        // ⌘R — pull the folder back into the app. The watcher catches most
        // outside edits on its own, but an assistant writing files behind the
        // app's back is exactly the case where you want to ask rather than
        // wonder. ⇧⌘R is deliberately left alone: it stays a real browser
        // reload in the web build.
        e.preventDefault()
        void import('./lib/vault').then(v => v.syncVaultNow())
      } else if (e.key === '\\') {
        e.preventDefault()
        toggleSidebar()
      } else if (e.key === ',') {
        // Mirrors the native Settings… menu item, and is the only route in
        // the browser build (which has no app menu).
        e.preventDefault()
        setSettingsOpen(true)
      } else if (e.key === 'ArrowLeft' && e.altKey) {
        // ⌥⌘← — ⌘[ belongs to the browser's own Back and can't be claimed
        e.preventDefault()
        useStore.getState().goBack()
      } else if (e.key === 'ArrowRight' && e.altKey) {
        e.preventDefault()
        useStore.getState().goForward()
      } else if (e.key.toLowerCase() === 't' && e.altKey) {
        e.preventDefault()
        useStore.getState().newTab()
      } else if (e.shiftKey && e.key.toLowerCase() === 'h') {
        e.preventDefault()
        const s = useStore.getState()
        if (s.view !== 'page' || !s.activePageId) return
        const page = s.pages[s.activePageId]
        if (!page) return
        // Capture what is on screen before stepping away from it. The no-op
        // guard means this costs nothing when the page already has a version
        // matching it, and when it doesn't, that state is exactly the one the
        // reader will expect to come back to.
        recordPageVersion(page, 'idle')
        s.openStepper(s.activePageId)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setSearchOpen, toggleSidebar])

  // Minute clock: refreshes due counts and auto-archives expired temp cards.
  useEffect(() => {
    const t = window.setInterval(() => {
      useClock.getState().tick()
      useSrsStore.getState().sweep()
    }, 60_000)
    return () => window.clearInterval(t)
  }, [])

  // Fixed-interval history saves (no-op guard keeps unchanged pages free).
  useEffect(() => {
    const t = window.setInterval(() => {
      const s = useStore.getState()
      if (s.view === 'page' && s.activePageId) {
        const p = s.pages[s.activePageId]
        if (p) recordPageVersion(p, 'interval')
      }
    }, 300_000)
    return () => window.clearInterval(t)
  }, [])

  // Pull the vault on window focus and on a slow poll, so activity another
  // device wrote to it (the optional iPhone app is one such writer, but this
  // covers any external change) surfaces here without a local edit. Both funnel
  // through the same guarded, debounced sync: it no-ops when no vault folder is
  // open and writes nothing when nothing changed — so a desktop-only setup is
  // completely unaffected.
  useEffect(() => {
    const pull = () => void import('./lib/vault').then(v => v.scheduleVaultSync())
    const onVisible = () => {
      if (document.visibilityState === 'visible') pull()
    }
    window.addEventListener('focus', pull)
    document.addEventListener('visibilitychange', onVisible)
    const t = window.setInterval(pull, 60_000)
    return () => {
      window.removeEventListener('focus', pull)
      document.removeEventListener('visibilitychange', onVisible)
      window.clearInterval(t)
    }
  }, [])

  return (
    <div
      className={cx('app', isTauriEnv() && 'is-tauri')}
      data-sidebar={sidebarOpen ? 'open' : 'closed'}
    >
      <TabBar />
      <div className="app-body">
        <div className="sidebar-wrap">
          <Sidebar />
        </div>
        <main className="main">
          <Topbar />
          {view === 'page' && activePageId && !activeMissing && activeIsDb && (
            <DatabasePage key={activePageId} pageId={activePageId} />
          )}
          {view === 'page' && activePageId && !activeMissing && !activeIsDb && (
            <PageView key={activePageId + ':' + restoreNonce} pageId={activePageId} />
          )}
          {stepper && <HistoryStepper />}
          <Suspense fallback={null}>
            {view === 'review' && <ReviewView />}
            {view === 'cards' && <CardsView />}
            {view === 'insights' && <InsightsView />}
          </Suspense>
        </main>
      </div>
      {searchOpen && <SearchModal />}
      {blockSearchOpen && <BlockSearchModal />}
      {openGroup && <GroupWindow tag={openGroup} onClose={() => setOpenGroup(null)} />}
      {tagManagerOpen && <TagManager onClose={() => setTagManagerOpen(false)} />}
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsModal onClose={() => setSettingsOpen(false)} />
        </Suspense>
      )}
      <PagePeek />
    </div>
  )
}
