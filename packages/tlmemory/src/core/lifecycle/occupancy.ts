// packages/tlmemory/src/core/lifecycle/occupancy.ts
// Atomic JSON sidecar tracking active process/session occupancy leases with TTL expiry.
// Hard constraint: corrupt JSON degrades read-only without throwing; zero cordis imports.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export interface OccupancyEntry {
  id: string
  pid: number
  harness?: string
  bankId?: string
  acquiredAt: number
  updatedAt: number
  ttlMs: number
}

interface OccupancyFile {
  version: 1
  leases: Record<string, OccupancyEntry>
}

export interface OccupancyStoreOptions {
  defaultTtlMs?: number
  now?: () => number
}

const DEFAULT_TTL_MS = 5 * 60 * 1000
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function atomicWriteJson(filePath: string, data: OccupancyFile): void {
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

export class OccupancyStore {
  private readonly filePath: string
  private readonly defaultTtlMs: number
  private readonly now: () => number
  private leases = new Map<string, OccupancyEntry>()
  private readOnly = false

  constructor(filePath: string, opts: OccupancyStoreOptions = {}) {
    this.filePath = path.resolve(filePath)
    this.defaultTtlMs =
      typeof opts.defaultTtlMs === 'number' && opts.defaultTtlMs > 0 ? opts.defaultTtlMs : DEFAULT_TTL_MS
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

    if (!isPlainObject(parsed) || !isPlainObject(parsed.leases)) {
      this.readOnly = true
      return
    }

    for (const [key, value] of Object.entries(parsed.leases)) {
      if (UNSAFE_KEYS.has(key) || !isPlainObject(value)) {
        this.readOnly = true
        return
      }
      const updatedAt = typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : 0
      const acquiredAt =
        typeof value.acquiredAt === 'number' && Number.isFinite(value.acquiredAt) ? value.acquiredAt : updatedAt
      const ttlMs = typeof value.ttlMs === 'number' && value.ttlMs > 0 ? value.ttlMs : this.defaultTtlMs
      const pid = typeof value.pid === 'number' && Number.isInteger(value.pid) ? value.pid : 0
      this.leases.set(key, {
        id: key,
        pid,
        ...(typeof value.harness === 'string' ? { harness: value.harness } : {}),
        ...(typeof value.bankId === 'string' ? { bankId: value.bankId } : {}),
        acquiredAt,
        updatedAt,
        ttlMs,
      })
    }
  }

  private cloneLeases(): Map<string, OccupancyEntry> {
    const next = new Map<string, OccupancyEntry>()
    for (const [id, entry] of this.leases.entries()) {
      next.set(id, { ...entry })
    }
    return next
  }

  private persistMap(nextLeases: Map<string, OccupancyEntry>): void {
    const leases: Record<string, OccupancyEntry> = {}
    for (const [id, entry] of nextLeases.entries()) {
      leases[id] = entry
    }
    atomicWriteJson(this.filePath, { version: 1, leases })
  }

  private evictExpiredInMap(map: Map<string, OccupancyEntry>, nowMs: number): number {
    let removed = 0
    for (const [id, entry] of map.entries()) {
      if (nowMs - entry.updatedAt >= entry.ttlMs) {
        map.delete(id)
        removed += 1
      }
    }
    return removed
  }

  public isReadOnly(): boolean {
    return this.readOnly
  }

  public acquire(
    id: string,
    meta: { pid?: number; harness?: string; bankId?: string; ttlMs?: number } = {},
  ): boolean {
    if (this.readOnly) return false
    const key = String(id ?? '').trim()
    if (!key || UNSAFE_KEYS.has(key)) return false

    const nowMs = this.now()
    const next = this.cloneLeases()
    this.evictExpiredInMap(next, nowMs)
    const prev = next.get(key)
    const entry: OccupancyEntry = {
      id: key,
      pid: typeof meta.pid === 'number' && Number.isInteger(meta.pid) ? meta.pid : process.pid,
      ...(meta.harness !== undefined ? { harness: meta.harness } : {}),
      ...(meta.bankId !== undefined ? { bankId: meta.bankId } : {}),
      acquiredAt: prev?.acquiredAt ?? nowMs,
      updatedAt: nowMs,
      ttlMs: typeof meta.ttlMs === 'number' && meta.ttlMs > 0 ? meta.ttlMs : this.defaultTtlMs,
    }
    next.set(key, entry)
    this.persistMap(next)
    this.leases = next
    return true
  }

  public heartbeat(id: string): boolean {
    if (this.readOnly) return false
    const key = String(id ?? '').trim()
    const nowMs = this.now()
    const next = this.cloneLeases()
    this.evictExpiredInMap(next, nowMs)
    const existing = next.get(key)
    if (!existing) return false
    existing.updatedAt = nowMs
    this.persistMap(next)
    this.leases = next
    return true
  }

  public release(id: string): boolean {
    if (this.readOnly) return false
    const key = String(id ?? '').trim()
    const next = this.cloneLeases()
    const removed = next.delete(key)
    if (!removed) return false
    this.persistMap(next)
    this.leases = next
    return true
  }

  public pruneExpired(nowMs = this.now()): number {
    if (this.readOnly) return 0
    const next = this.cloneLeases()
    const removed = this.evictExpiredInMap(next, nowMs)
    if (removed === 0) return 0
    this.persistMap(next)
    this.leases = next
    return removed
  }

  public listActive(nowMs = this.now()): OccupancyEntry[] {
    const active: OccupancyEntry[] = []
    for (const entry of this.leases.values()) {
      if (nowMs - entry.updatedAt < entry.ttlMs) {
        active.push({ ...entry })
      }
    }
    return active
  }

  public isOccupied(nowMs = this.now()): boolean {
    return this.listActive(nowMs).length > 0
  }
}
