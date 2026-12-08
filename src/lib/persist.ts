import type { PersistStorage, StateStorage, StorageValue } from 'zustand/middleware'

/**
 * IndexedDB-backed persistence for the zustand stores.
 *
 * localStorage was the original home, and it died of success: a real vault's
 * page cache plus the card store packed the origin's ~5 MiB quota to the
 * byte, at which point every further write threw QuotaExceededError — which
 * the safe wrapper (rightly) swallowed rather than blanking the app. The
 * visible symptom was maddening: state changed in memory, survived nothing.
 * IndexedDB has no quota worth speaking of here, and the app already keeps
 * media blobs in it.
 *
 * Reads fall back to localStorage so an existing install migrates on first
 * load; the first successful IndexedDB write then deletes the localStorage
 * copy, freeing the starved quota for good.
 *
 * Async storage means async HYDRATION: anything that replaces store state
 * from another source at boot (the vault load) must wait for hydration to
 * finish, or the late-arriving cache would overwrite fresher state. See
 * whenHydrated() and its use in App.
 */

const DB_NAME = 'arete-persist'
const STORE = 'kv'

let dbPromise: Promise<IDBDatabase> | null = null

function db(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => req.result.createObjectStore(STORE)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  }
  return dbPromise
}

function idbGet(key: string): Promise<string | null> {
  return db().then(
    d =>
      new Promise((resolve, reject) => {
        const req = d.transaction(STORE, 'readonly').objectStore(STORE).get(key)
        req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null)
        req.onerror = () => reject(req.error)
      }),
  )
}

function idbSet(key: string, value: string): Promise<void> {
  return db().then(
    d =>
      new Promise((resolve, reject) => {
        const tx = d.transaction(STORE, 'readwrite')
        tx.objectStore(STORE).put(value, key)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      }),
  )
}

function idbDel(key: string): Promise<void> {
  return db().then(
    d =>
      new Promise((resolve, reject) => {
        const tx = d.transaction(STORE, 'readwrite')
        tx.objectStore(STORE).delete(key)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      }),
  )
}

export const bigStorage: StateStorage = {
  getItem: async name => {
    try {
      const v = await idbGet(name)
      if (v !== null) return v
    } catch {
      /* fall through to the legacy copy */
    }
    try {
      return localStorage.getItem(name)
    } catch {
      return null
    }
  },
  setItem: async (name, value) => {
    try {
      await idbSet(name, value)
      // IndexedDB owns the data now — free the quota-starved legacy copy.
      try {
        localStorage.removeItem(name)
      } catch {
        /* ignore */
      }
    } catch (err) {
      console.warn('arete: could not persist to IndexedDB', err)
    }
  },
  removeItem: async name => {
    try {
      await idbDel(name)
    } catch {
      /* ignore */
    }
    try {
      localStorage.removeItem(name)
    } catch {
      /* ignore */
    }
  },
}

/**
 * Debounced flavour of createJSONStorage(() => bigStorage). zustand's persist
 * middleware calls setItem on EVERY store set, and the JSON storage wrapper
 * stringifies the whole partialized state synchronously right there — for the
 * page store that is every page's TipTap doc, on every 400ms autosave tick.
 * Here setItem only parks the (cheap) state reference; the stringify and the
 * IndexedDB put happen once the writes go quiet. A max-wait keeps a long
 * typing burst from deferring persistence forever, and the window hiding
 * flushes NOW — quitting must not eat the last edit. The vault folder is the
 * durable copy anyway; this cache only needs to be fresh at next boot.
 */
export function debouncedJSONStorage<S>(delayMs: number, maxWaitMs = 10_000): PersistStorage<S> {
  let timer: number | null = null
  let firstQueuedAt = 0
  const pending = new Map<string, StorageValue<S>>()

  const flush = () => {
    if (timer !== null) {
      window.clearTimeout(timer)
      timer = null
    }
    for (const [name, value] of pending) {
      pending.delete(name)
      void bigStorage.setItem(name, JSON.stringify(value))
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush()
    })
    window.addEventListener('pagehide', flush)
  }

  return {
    getItem: async name => {
      const raw = await bigStorage.getItem(name)
      if (raw === null) return null
      try {
        return JSON.parse(raw) as StorageValue<S>
      } catch {
        return null
      }
    },
    setItem: (name, value) => {
      if (pending.size === 0) firstQueuedAt = Date.now()
      pending.set(name, value)
      // A write landing while the window is hidden is the quit path — the
      // editor's own hide-flush pushes its last edit into the store AFTER our
      // visibilitychange flush already ran. Persist it now; a timer may not
      // survive the process.
      if (
        (typeof document !== 'undefined' && document.visibilityState === 'hidden') ||
        Date.now() - firstQueuedAt >= maxWaitMs
      ) {
        flush()
        return
      }
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(flush, delayMs)
    },
    removeItem: name => {
      // A parked setItem must not outlive the removal and resurrect the store.
      pending.delete(name)
      void bigStorage.removeItem(name)
    },
  }
}

interface HydratableStore {
  persist: {
    hasHydrated: () => boolean
    onFinishHydration: (cb: () => void) => void
  }
}

/** Resolves once a persisted store has finished (async) hydration. */
export function whenHydrated(store: HydratableStore): Promise<void> {
  return new Promise(resolve => {
    if (store.persist.hasHydrated()) resolve()
    else store.persist.onFinishHydration(() => resolve())
  })
}
