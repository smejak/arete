import { useEffect, useState } from 'react'
import type { JSONContent } from '@tiptap/core'
import { sanitizeFilename } from './markdown'

/**
 * Media files (images, embedded HTML) live as blobs in IndexedDB so they
 * work with or without a vault; when a vault is connected they mirror to a
 * `media/` folder as `<id>__<name>` files (the id prefix keys the round
 * trip). Blobs are immutable once saved — an id never changes content.
 */

export interface MediaRecord {
  id: string
  name: string
  type: string
  blob: Blob
}

const DB_NAME = 'arete-media'
const STORE = 'files'

// One connection for the process — every call used to run indexedDB.open()
// from scratch, which serialized a fresh open/close cycle per image render
// and per file on the launch import.
let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' })
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => {
        dbPromise = null // let a later call retry
        reject(req.error)
      }
    })
  }
  return dbPromise
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    db =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode)
        const req = run(t.objectStore(STORE))
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      }),
  )
}

export const newMediaId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 8)

export function mediaFilename(rec: Pick<MediaRecord, 'id' | 'name'>): string {
  return `${rec.id}__${sanitizeFilename(rec.name) || 'file'}`
}

/** `<id8>__<name>` → parts, or null for foreign files. */
export function parseMediaFilename(filename: string): { id: string; name: string } | null {
  const m = /^([0-9a-f]{8})__(.+)$/.exec(filename)
  return m ? { id: m[1], name: m[2] } : null
}

export function mimeFromName(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp',
    ico: 'image/x-icon', tiff: 'image/tiff', tif: 'image/tiff',
    html: 'text/html;charset=utf-8', htm: 'text/html;charset=utf-8',
    // Audio. A blob handed to <audio> with the wrong type simply refuses to
    // play, so every extension we accept has to resolve to something real.
    mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4a: 'audio/mp4', aac: 'audio/aac',
    wav: 'audio/wav', wave: 'audio/wav', aiff: 'audio/aiff', aif: 'audio/aiff',
    caf: 'audio/x-caf', flac: 'audio/flac', oga: 'audio/ogg', ogg: 'audio/ogg',
    opus: 'audio/ogg', weba: 'audio/webm', webm: 'audio/webm',
  }
  return map[ext] ?? 'application/octet-stream'
}

export const isHtmlName = (name: string) => /\.html?$/i.test(name)

/** Every block type that carries a mediaId. The single source of truth — the
 * vault mirror and the HTML export both walk with this; a new media block
 * added here reaches both, instead of leaking blobs in one and dropping them
 * from the other. */
export const MEDIA_BLOCK_NODES = new Set(['imageBlock', 'htmlBlock', 'audioBlock'])

/** [mediaId, display name] for every media block in a doc, in order. */
export function collectMediaRefs(doc: JSONContent | null | undefined): [string, string][] {
  const refs: [string, string][] = []
  const walk = (n: JSONContent | undefined) => {
    if (!n) return
    if (n.type && MEDIA_BLOCK_NODES.has(n.type) && typeof n.attrs?.mediaId === 'string') {
      refs.push([n.attrs.mediaId, (n.attrs.name as string) || 'file'])
    }
    n.content?.forEach(walk)
  }
  walk(doc ?? undefined)
  return refs
}

export async function saveMedia(blob: Blob, name: string): Promise<MediaRecord> {
  // Blob URLs default to latin-1 without an explicit charset — HTML files
  // must carry utf-8 or their em-dashes turn to mojibake in the iframe.
  const type = isHtmlName(name) ? mimeFromName(name) : blob.type || mimeFromName(name)
  const rec: MediaRecord = {
    id: newMediaId(),
    name: name || 'file',
    type,
    blob: blob.type === type ? blob : new Blob([blob], { type }),
  }
  await tx('readwrite', s => s.put(rec))
  return rec
}

/** Import with a KNOWN id (vault load). No-op if already present. */
export async function importMedia(id: string, name: string, bytes: Uint8Array): Promise<void> {
  if (await hasMedia(id)) return
  const type = mimeFromName(name)
  await tx('readwrite', s =>
    s.put({ id, name, type, blob: new Blob([bytes as BlobPart], { type }) }),
  )
}

/** Existence check without deserializing the blob (getKey, not get). */
export async function hasMedia(id: string): Promise<boolean> {
  const key = await tx<IDBValidKey | undefined>(
    'readonly',
    s => s.getKey(id) as IDBRequest<IDBValidKey | undefined>,
  )
  return key !== undefined
}

/** Every stored media id in one transaction — for bulk existence checks
 * (launch import), where a per-file hasMedia round-trip adds up. */
export async function listMediaIds(): Promise<Set<string>> {
  const keys = await tx<IDBValidKey[]>('readonly', s => s.getAllKeys() as IDBRequest<IDBValidKey[]>)
  return new Set(keys.filter((k): k is string => typeof k === 'string'))
}

export async function getMedia(id: string): Promise<MediaRecord | undefined> {
  return tx<MediaRecord | undefined>('readonly', s => s.get(id) as IDBRequest<MediaRecord | undefined>)
}

export async function listMedia(): Promise<MediaRecord[]> {
  return tx<MediaRecord[]>('readonly', s => s.getAll() as IDBRequest<MediaRecord[]>)
}

export async function deleteMedia(id: string): Promise<void> {
  await tx('readwrite', s => s.delete(id))
  const url = urlCache.get(id)
  if (url) {
    URL.revokeObjectURL(url)
    urlCache.delete(id)
  }
}

// ----- object-URL cache ------------------------------------------------------

const urlCache = new Map<string, string>()

export async function getMediaURL(id: string): Promise<string | null> {
  const hit = urlCache.get(id)
  if (hit) return hit
  const rec = await getMedia(id)
  if (!rec) return null
  const url = URL.createObjectURL(rec.blob)
  urlCache.set(id, url)
  return url
}

/** HTML embeds render via srcdoc with a base target so links leave the app
 * instead of navigating (and killing) the sandboxed frame. */
export function withBaseTarget(html: string): string {
  if (/<base\s/i.test(html)) return html
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, '<head$1><base target="_blank">')
  }
  return '<base target="_blank">' + html
}

const textCache = new Map<string, string>()

/** React hook: decoded text of an HTML media file (null while loading). */
export function useMediaText(id: string | null | undefined): string | null {
  const [text, setText] = useState<string | null>(id ? textCache.get(id) ?? null : null)
  useEffect(() => {
    let alive = true
    if (!id) {
      setText(null)
      return
    }
    const hit = textCache.get(id)
    if (hit !== undefined) {
      setText(hit)
      return
    }
    void getMedia(id).then(async rec => {
      if (!rec) return
      const t = await rec.blob.text()
      textCache.set(id, t)
      if (alive) setText(t)
    })
    return () => {
      alive = false
    }
  }, [id])
  return text
}

/** React hook: object URL for a media id (null while loading / missing). */
export function useMediaURL(id: string | null | undefined): string | null {
  const [url, setUrl] = useState<string | null>(id ? urlCache.get(id) ?? null : null)
  useEffect(() => {
    let alive = true
    if (!id) {
      setUrl(null)
      return
    }
    void getMediaURL(id).then(u => {
      if (alive) setUrl(u)
    })
    return () => {
      alive = false
    }
  }, [id])
  return url
}
