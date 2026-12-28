// packages/tlmemory/src/core/pipeline/route-health.ts
// Persistent monotonic shrink-only chunk budget store per provider/model (7-day TTL).
// Hard constraint: atomic temp-file writes, zero cordis / dsh-* / schemastery imports.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const ROUTE_HEALTH_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_CHUNK_CHARS = 12_000
export const MIN_CHUNK_CHARS = 500

export interface RouteHealthRecord {
  lastGoodChunkChars: number
  updatedAt: number
  lastFailureAt?: number
  lastError?: string
}

interface RouteHealthFile {
  version: 1
  routes: Record<string, RouteHealthRecord>
}

export interface RouteHealthStoreOptions {
  ttlMs?: number
  minChunkChars?: number
  now?: () => number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function atomicWriteJson(filePath: string, data: RouteHealthFile): void {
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

/** Normalizes a route health lookup key as `<provider>/<model>`. */
export function routeHealthKey(provider?: string, model?: string): string {
  const p = String(provider ?? 'default').trim().toLowerCase() || 'default'
  const m = String(model ?? 'default').trim().toLowerCase() || 'default'
  return `${p}/${m}`
}

export class RouteHealthStore {
  private readonly filePath: string
  private readonly ttlMs: number
  private readonly minChunkChars: number
  private readonly now: () => number
  private routes: Record<string, RouteHealthRecord> = {}
  private readOnly = false

  constructor(filePath: string, opts: RouteHealthStoreOptions = {}) {
    this.filePath = path.resolve(filePath)
    this.ttlMs =
      opts.ttlMs !== undefined && Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
        ? Math.trunc(opts.ttlMs)
        : ROUTE_HEALTH_TTL_MS
    this.minChunkChars =
      opts.minChunkChars !== undefined && Number.isFinite(opts.minChunkChars) && opts.minChunkChars > 0
        ? Math.trunc(opts.minChunkChars)
        : MIN_CHUNK_CHARS
    this.now = opts.now ?? (() => Date.now())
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

    if (!isPlainObject(parsed) || !isPlainObject(parsed.routes)) {
      this.readOnly = true
      return
    }

    const loaded: Record<string, RouteHealthRecord> = {}
    for (const [key, value] of Object.entries(parsed.routes)) {
      if (!key || !isPlainObject(value)) continue
      const chars = Number(value.lastGoodChunkChars)
      const updatedAt = Number(value.updatedAt)
      if (!Number.isFinite(chars) || chars <= 0 || !Number.isFinite(updatedAt)) continue
      loaded[key.toLowerCase()] = {
        lastGoodChunkChars: Math.max(this.minChunkChars, Math.trunc(chars)),
        updatedAt: Math.trunc(updatedAt),
        ...(typeof value.lastFailureAt === 'number' && Number.isFinite(value.lastFailureAt)
          ? { lastFailureAt: Math.trunc(value.lastFailureAt) }
          : {}),
        ...(typeof value.lastError === 'string' && value.lastError
          ? { lastError: value.lastError.slice(0, 240) }
          : {}),
      }
    }
    this.routes = loaded
  }

  private persist(): void {
    if (this.readOnly) return
    atomicWriteJson(this.filePath, { version: 1, routes: this.routes })
  }

  private isFresh(record: RouteHealthRecord, nowMs: number): boolean {
    return nowMs - record.updatedAt <= this.ttlMs
  }

  public isReadOnly(): boolean {
    return this.readOnly
  }

  /** Returns the stored route health record if present and within the 7-day TTL, else `null`. */
  public get(key: string): RouteHealthRecord | null {
    const norm = String(key ?? '').trim().toLowerCase()
    if (!norm) return null
    const record = this.routes[norm]
    if (!record) return null
    if (!this.isFresh(record, this.now())) return null
    return { ...record }
  }

  /** Returns the fresh monotonic chunk budget for `key`, or `fallbackChars` when absent/expired. */
  public getLastGoodChunkChars(key: string, fallbackChars = DEFAULT_CHUNK_CHARS): number {
    const rec = this.get(key)
    const fallback = Math.max(this.minChunkChars, Math.trunc(fallbackChars))
    return rec ? rec.lastGoodChunkChars : fallback
  }

  /**
   * Records a successful chunk completion. Monotonic shrink-only while unexpired:
   * a larger or equal chunk never raises `lastGoodChunkChars` and does NOT refresh
   * `updatedAt`, preserving the 7-day expiry window cleanly.
   */
  public recordSuccess(key: string, chunkChars: number): number {
    const norm = String(key ?? '').trim().toLowerCase()
    if (!norm) return Math.max(this.minChunkChars, Math.trunc(Number.isFinite(chunkChars) ? chunkChars : DEFAULT_CHUNK_CHARS))
    const nowMs = this.now()
    const clamped = Math.max(this.minChunkChars, Math.trunc(Number.isFinite(chunkChars) ? chunkChars : DEFAULT_CHUNK_CHARS))
    const existing = this.routes[norm]
    if (existing && this.isFresh(existing, nowMs) && clamped >= existing.lastGoodChunkChars) {
      return existing.lastGoodChunkChars
    }

    this.routes[norm] = {
      ...(existing && this.isFresh(existing, nowMs) ? existing : {}),
      lastGoodChunkChars: clamped,
      updatedAt: nowMs,
    }
    this.persist()
    return clamped
  }

  /** Records a chunk failure and shrinks `lastGoodChunkChars` monotonically. */
  public recordFailure(key: string, attemptedChunkChars: number, shrinkFactor = 0.5, reason?: string): number {
    const norm = String(key ?? '').trim().toLowerCase()
    if (!norm) {
      const attempted = Math.max(
        this.minChunkChars,
        Math.trunc(Number.isFinite(attemptedChunkChars) ? attemptedChunkChars : DEFAULT_CHUNK_CHARS),
      )
      return Math.max(this.minChunkChars, Math.floor(attempted * (shrinkFactor > 0 && shrinkFactor < 1 ? shrinkFactor : 0.5)))
    }
    const nowMs = this.now()
    const attempted = Math.max(
      this.minChunkChars,
      Math.trunc(Number.isFinite(attemptedChunkChars) ? attemptedChunkChars : DEFAULT_CHUNK_CHARS),
    )
    const factor = Number.isFinite(shrinkFactor) && shrinkFactor > 0 && shrinkFactor < 1 ? shrinkFactor : 0.5
    const shrunk = Math.max(this.minChunkChars, Math.floor(attempted * factor))
    const existing = this.routes[norm]
    const nextChars =
      existing && this.isFresh(existing, nowMs)
        ? Math.min(existing.lastGoodChunkChars, shrunk)
        : shrunk

    this.routes[norm] = {
      lastGoodChunkChars: nextChars,
      updatedAt: nowMs,
      lastFailureAt: nowMs,
      ...(reason ? { lastError: String(reason).slice(0, 240) } : {}),
    }
    this.persist()
    return nextChars
  }

  /** Deletes records older than the 7-day TTL and returns how many were pruned. */
  public pruneExpired(): number {
    const nowMs = this.now()
    let removed = 0
    for (const [key, record] of Object.entries(this.routes)) {
      if (!this.isFresh(record, nowMs)) {
        delete this.routes[key]
        removed += 1
      }
    }
    if (removed > 0) this.persist()
    return removed
  }

  public all(): Record<string, RouteHealthRecord> {
    const nowMs = this.now()
    const out: Record<string, RouteHealthRecord> = {}
    for (const [key, record] of Object.entries(this.routes)) {
      if (this.isFresh(record, nowMs)) out[key] = { ...record }
    }
    return out
  }
}
