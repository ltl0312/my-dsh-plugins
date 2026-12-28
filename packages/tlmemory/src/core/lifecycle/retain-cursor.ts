// packages/tlmemory/src/core/lifecycle/retain-cursor.ts
// Two-phase retain cursor sidecar with prefix-hash drift detection and multi-file orphan tracking.
// Hard constraint: atomic temp-file writes, read-only degradation on corrupt JSON, zero cordis imports.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export interface RetainCursorEntry {
  key: string
  prefixHash: string
  byteLength: number
  itemCount: number
  paths: string[]
  dirty: boolean
  claimedAt: number | null
  committedAt: number | null
  mode: 'append' | 'replace' | null
}

export interface RetainDiffResult {
  mode: 'append' | 'replace'
  previousPrefixHash: string | null
  newPrefixHash: string
  appendFromIndex: number
  appendFromByte: number
}

export type RetainCommitUpdate =
  | {
      content: string
      prefixHash?: undefined
      byteLength?: number
      itemCount?: number
      paths?: string[]
      mode?: 'append' | 'replace'
      now?: number
    }
  | {
      content?: undefined
      prefixHash: string
      byteLength?: number
      itemCount?: number
      paths?: string[]
      mode?: 'append' | 'replace'
      now?: number
    }

interface RetainCursorFile {
  version: 1
  cursors: Record<string, RetainCursorEntry>
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function uniquePaths(paths: ReadonlyArray<string>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of paths) {
    const cleaned = String(raw ?? '').trim()
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
  }
  return out
}

function atomicWriteJson(filePath: string, data: RetainCursorFile): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8')
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      /* ignore cleanup error */
    }
    throw err
  }
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

/** Computes the SHA-256 hex prefix hash of a UTF-8 transcript/content string. */
export function prefixHash(content: string): string {
  return sha256Buffer(Buffer.from(String(content ?? ''), 'utf8'))
}

export class RetainCursorStore {
  private readonly filePath: string
  private cursors = new Map<string, RetainCursorEntry>()
  private readOnly = false

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath)
    this.load()
  }

  private load(): void {
    let raw: string
    try {
      raw = fs.readFileSync(this.filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return
      this.readOnly = true
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.readOnly = true
      return
    }

    if (!isPlainObject(parsed) || !isPlainObject(parsed.cursors)) {
      this.readOnly = true
      return
    }

    for (const [key, value] of Object.entries(parsed.cursors)) {
      if (UNSAFE_KEYS.has(key) || !isPlainObject(value)) {
        this.readOnly = true
        return
      }
      const paths = Array.isArray(value.paths)
        ? uniquePaths(value.paths.filter((p): p is string => typeof p === 'string'))
        : []
      const mode = value.mode === 'append' || value.mode === 'replace' ? value.mode : null
      this.cursors.set(key, {
        key,
        prefixHash: typeof value.prefixHash === 'string' ? value.prefixHash : '',
        byteLength: typeof value.byteLength === 'number' && value.byteLength >= 0 ? value.byteLength : 0,
        itemCount: typeof value.itemCount === 'number' && value.itemCount >= 0 ? value.itemCount : 0,
        paths,
        dirty: value.dirty === true,
        claimedAt: typeof value.claimedAt === 'number' ? value.claimedAt : null,
        committedAt: typeof value.committedAt === 'number' ? value.committedAt : null,
        mode,
      })
    }
  }

  private cloneCursors(): Map<string, RetainCursorEntry> {
    const next = new Map<string, RetainCursorEntry>()
    for (const [key, entry] of this.cursors.entries()) {
      next.set(key, { ...entry, paths: entry.paths.slice() })
    }
    return next
  }

  private persistMap(nextCursors: Map<string, RetainCursorEntry>): void {
    const cursors: Record<string, RetainCursorEntry> = {}
    for (const [key, entry] of nextCursors.entries()) {
      cursors[key] = entry
    }
    atomicWriteJson(this.filePath, { version: 1, cursors })
  }

  public isReadOnly(): boolean {
    return this.readOnly
  }

  public prefixHash(content: string): string {
    return prefixHash(content)
  }

  public get(key: string): RetainCursorEntry | null {
    const entry = this.cursors.get(String(key ?? '').trim())
    return entry ? { ...entry, paths: entry.paths.slice() } : null
  }

  /**
   * Compares incoming `fullContent` against the committed prefix hash and byte length:
   * returns `'append'` when the committed prefix matches verbatim, else `'replace'`.
   */
  public inspect(key: string, fullContent: string): RetainDiffResult {
    const buf = Buffer.from(String(fullContent ?? ''), 'utf8')
    const newPrefixHash = sha256Buffer(buf)
    const prev = this.cursors.get(String(key ?? '').trim())

    if (
      prev &&
      prev.prefixHash &&
      prev.byteLength > 0 &&
      buf.length >= prev.byteLength &&
      sha256Buffer(buf.subarray(0, prev.byteLength)) === prev.prefixHash
    ) {
      return {
        mode: 'append',
        previousPrefixHash: prev.prefixHash,
        newPrefixHash,
        appendFromIndex: prev.itemCount,
        appendFromByte: prev.byteLength,
      }
    }

    return {
      mode: 'replace',
      previousPrefixHash: prev?.prefixHash || null,
      newPrefixHash,
      appendFromIndex: 0,
      appendFromByte: 0,
    }
  }

  /**
   * Marks a cursor `dirty = true` and records target multi-file `paths[]` before writing outputs.
   */
  public claimDirty(
    key: string,
    paths: ReadonlyArray<string>,
    opts: { mode?: 'append' | 'replace'; now?: number } = {},
  ): RetainCursorEntry | null {
    if (this.readOnly) return null
    const cleanKey = String(key ?? '').trim()
    if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) return null

    const prev = this.cursors.get(cleanKey)
    const mergedPaths = prev?.dirty ? uniquePaths([...prev.paths, ...paths]) : uniquePaths(paths)
    const entry: RetainCursorEntry = {
      key: cleanKey,
      prefixHash: prev?.prefixHash ?? '',
      byteLength: prev?.byteLength ?? 0,
      itemCount: prev?.itemCount ?? 0,
      paths: mergedPaths,
      dirty: true,
      claimedAt: opts.now ?? Date.now(),
      committedAt: prev?.committedAt ?? null,
      mode: opts.mode ?? prev?.mode ?? null,
    }
    const next = this.cloneCursors()
    next.set(cleanKey, entry)
    this.persistMap(next)
    this.cursors = next
    return { ...entry, paths: entry.paths.slice() }
  }

  /** Commits the cursor hash/byte offset and clears `dirty = false`. */
  public commit(key: string, update: RetainCommitUpdate): RetainCursorEntry | null {
    if (this.readOnly) return null
    const cleanKey = String(key ?? '').trim()
    if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) return null

    const prev = this.cursors.get(cleanKey)
    let nextHash: string
    let nextByteLength: number
    if (typeof update.content === 'string') {
      const buf = Buffer.from(update.content, 'utf8')
      nextHash = sha256Buffer(buf)
      nextByteLength = update.byteLength ?? buf.length
    } else {
      nextHash = String(update.prefixHash ?? '').trim().toLowerCase()
      nextByteLength = update.byteLength ?? prev?.byteLength ?? 0
    }

    const entry: RetainCursorEntry = {
      key: cleanKey,
      prefixHash: nextHash,
      byteLength: Math.max(0, nextByteLength),
      itemCount: Math.max(0, update.itemCount ?? prev?.itemCount ?? 0),
      paths: update.paths ? uniquePaths(update.paths) : (prev?.paths.slice() ?? []),
      dirty: false,
      claimedAt: prev?.claimedAt ?? null,
      committedAt: update.now ?? Date.now(),
      mode: update.mode ?? prev?.mode ?? null,
    }
    const next = this.cloneCursors()
    next.set(cleanKey, entry)
    this.persistMap(next)
    this.cursors = next
    return { ...entry, paths: entry.paths.slice() }
  }

  /** Returns all cursors marked dirty without a subsequent commit. */
  public findOrphans(): RetainCursorEntry[] {
    const out: RetainCursorEntry[] = []
    for (const entry of this.cursors.values()) {
      if (entry.dirty) {
        out.push({ ...entry, paths: entry.paths.slice() })
      }
    }
    return out
  }

  public delete(key: string): boolean {
    if (this.readOnly) return false
    const next = this.cloneCursors()
    const removed = next.delete(String(key ?? '').trim())
    if (!removed) return false
    this.persistMap(next)
    this.cursors = next
    return true
  }
}
