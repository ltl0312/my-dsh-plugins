// packages/tlmemory/src/core/lifecycle/recall-state.ts
// Two-phase recall dedupe & usage tracker with compact reset, 200 sessions x 512 IDs cap, and 90d TTL.
// Hard constraint: atomic temp-file writes, read-only degradation on corrupt JSON, zero cordis imports.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const MAX_RECALL_SESSIONS = 200
export const MAX_RECALL_IDS_PER_SESSION = 512
export const RECALL_STATE_TTL_MS = 90 * 24 * 60 * 60 * 1000

export interface SessionRecallState {
  pending: Record<string, number>
  sent: Record<string, number>
  usage: Record<string, number>
  historyRecalledIds: string[]
  recalledCount: number
  lastRecalledAt: number | null
  lastCompactAt: number | null
  updatedAt: number
}

interface RecallStateFile {
  version: 1
  sessions: Record<string, SessionRecallState>
}

export interface RecallStateStoreOptions {
  maxSessions?: number
  maxIdsPerSession?: number
  ttlMs?: number
  now?: () => number
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeNumericMap(input: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!isPlainObject(input)) return out
  for (const [k, v] of Object.entries(input)) {
    if (UNSAFE_KEYS.has(k) || !k) continue
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
  }
  return out
}

function trimNumericMap(map: Record<string, number>, maxEntries: number): Record<string, number> {
  const entries = Object.entries(map)
  if (entries.length <= maxEntries) return map
  entries.sort((a, b) => a[1] - b[1])
  const keep = entries.slice(entries.length - maxEntries)
  const out: Record<string, number> = {}
  for (const [k, v] of keep) out[k] = v
  return out
}

function uniqueStringIds(ids: ReadonlyArray<string>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of ids) {
    const id = String(raw ?? '').trim()
    if (!id || UNSAFE_KEYS.has(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

function emptySession(nowMs: number): SessionRecallState {
  return {
    pending: {},
    sent: {},
    usage: {},
    historyRecalledIds: [],
    recalledCount: 0,
    lastRecalledAt: null,
    lastCompactAt: null,
    updatedAt: nowMs,
  }
}

function cloneSession(session: SessionRecallState): SessionRecallState {
  return {
    pending: { ...session.pending },
    sent: { ...session.sent },
    usage: { ...session.usage },
    historyRecalledIds: session.historyRecalledIds.slice(),
    recalledCount: session.recalledCount,
    lastRecalledAt: session.lastRecalledAt,
    lastCompactAt: session.lastCompactAt,
    updatedAt: session.updatedAt,
  }
}

function atomicWriteJson(filePath: string, data: RecallStateFile): void {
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

export class RecallStateStore {
  private readonly filePath: string
  private readonly maxSessions: number
  private readonly maxIdsPerSession: number
  private readonly ttlMs: number
  private readonly now: () => number
  private sessions = new Map<string, SessionRecallState>()
  private readOnly = false

  constructor(filePath: string, opts: RecallStateStoreOptions = {}) {
    this.filePath = path.resolve(filePath)
    this.maxSessions =
      typeof opts.maxSessions === 'number' && opts.maxSessions > 0 ? Math.trunc(opts.maxSessions) : MAX_RECALL_SESSIONS
    this.maxIdsPerSession =
      typeof opts.maxIdsPerSession === 'number' && opts.maxIdsPerSession > 0
        ? Math.trunc(opts.maxIdsPerSession)
        : MAX_RECALL_IDS_PER_SESSION
    this.ttlMs = typeof opts.ttlMs === 'number' && opts.ttlMs > 0 ? opts.ttlMs : RECALL_STATE_TTL_MS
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

    if (!isPlainObject(parsed) || !isPlainObject(parsed.sessions)) {
      this.readOnly = true
      return
    }

    for (const [sessionId, value] of Object.entries(parsed.sessions)) {
      if (UNSAFE_KEYS.has(sessionId) || !isPlainObject(value)) {
        this.readOnly = true
        return
      }
      const historyRaw = Array.isArray(value.historyRecalledIds)
        ? uniqueStringIds(value.historyRecalledIds.filter((x): x is string => typeof x === 'string'))
        : []
      this.sessions.set(sessionId, {
        pending: trimNumericMap(sanitizeNumericMap(value.pending), this.maxIdsPerSession),
        sent: trimNumericMap(sanitizeNumericMap(value.sent), this.maxIdsPerSession),
        usage: trimNumericMap(sanitizeNumericMap(value.usage), this.maxIdsPerSession),
        historyRecalledIds: historyRaw.slice(-this.maxIdsPerSession),
        recalledCount:
          typeof value.recalledCount === 'number' && Number.isFinite(value.recalledCount) && value.recalledCount >= 0
            ? value.recalledCount
            : 0,
        lastRecalledAt: typeof value.lastRecalledAt === 'number' ? value.lastRecalledAt : null,
        lastCompactAt: typeof value.lastCompactAt === 'number' ? value.lastCompactAt : null,
        updatedAt: typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
      })
    }
  }

  private cloneSessions(): Map<string, SessionRecallState> {
    const next = new Map<string, SessionRecallState>()
    for (const [id, state] of this.sessions.entries()) {
      next.set(id, cloneSession(state))
    }
    return next
  }

  private pruneSessionsInMap(sessions: Map<string, SessionRecallState>, nowMs: number): void {
    for (const [sessionId, state] of sessions.entries()) {
      if (nowMs - state.updatedAt > this.ttlMs) {
        sessions.delete(sessionId)
      }
    }
    if (sessions.size <= this.maxSessions) return
    const ordered = Array.from(sessions.entries()).sort((a, b) => a[1].updatedAt - b[1].updatedAt)
    const dropCount = ordered.length - this.maxSessions
    for (let i = 0; i < dropCount; i += 1) {
      sessions.delete(ordered[i]![0])
    }
  }

  private getOrCreateInMap(
    sessions: Map<string, SessionRecallState>,
    sessionId: string,
    nowMs: number,
  ): SessionRecallState {
    const existing = sessions.get(sessionId)
    if (existing) {
      existing.updatedAt = nowMs
      return existing
    }
    const created = emptySession(nowMs)
    sessions.set(sessionId, created)
    return created
  }

  private persistMap(nextSessions: Map<string, SessionRecallState>, nowMs: number): void {
    this.pruneSessionsInMap(nextSessions, nowMs)
    const sessions: Record<string, SessionRecallState> = {}
    for (const [id, state] of nextSessions.entries()) {
      sessions[id] = state
    }
    atomicWriteJson(this.filePath, { version: 1, sessions })
  }

  public isReadOnly(): boolean {
    return this.readOnly
  }

  /** Phase 1: marks IDs pending delivery without counting them as sent for dedupe. */
  public registerPending(sessionId: string, nodeIds: ReadonlyArray<string>, nowMs = this.now()): boolean {
    if (this.readOnly) return false
    const key = String(sessionId ?? '').trim()
    if (!key || UNSAFE_KEYS.has(key)) return false
    const ids = uniqueStringIds(nodeIds)
    if (ids.length === 0) return false

    const next = this.cloneSessions()
    const session = this.getOrCreateInMap(next, key, nowMs)
    for (const id of ids) {
      if (session.sent[id] === undefined) {
        session.pending[id] = nowMs
      }
    }
    session.pending = trimNumericMap(session.pending, this.maxIdsPerSession)
    this.persistMap(next, nowMs)
    this.sessions = next
    return true
  }

  /** Phase 2: confirms IDs were delivered; promotes pending IDs (or explicit `nodeIds`) to `sent`. */
  public ack(sessionId: string, nodeIds?: ReadonlyArray<string>, nowMs = this.now()): boolean {
    if (this.readOnly) return false
    const key = String(sessionId ?? '').trim()
    if (!key || UNSAFE_KEYS.has(key)) return false

    const existing = this.sessions.get(key)
    const liveExisting = existing && nowMs - existing.updatedAt <= this.ttlMs ? existing : undefined
    const targets = nodeIds ? uniqueStringIds(nodeIds) : Object.keys(liveExisting?.pending ?? {})
    if (targets.length === 0) return false

    const next = this.cloneSessions()
    const session = this.getOrCreateInMap(next, key, nowMs)
    for (const id of targets) {
      delete session.pending[id]
      session.sent[id] = nowMs
    }
    session.sent = trimNumericMap(session.sent, this.maxIdsPerSession)
    this.persistMap(next, nowMs)
    this.sessions = next
    return true
  }

  /** Returns true only for acked IDs within TTL; pending (unacked) IDs remain eligible. */
  public isSent(sessionId: string, nodeId: string, nowMs = this.now()): boolean {
    const key = String(sessionId ?? '').trim()
    const id = String(nodeId ?? '').trim()
    if (!key || !id) return false
    const session = this.sessions.get(key)
    if (!session || nowMs - session.updatedAt > this.ttlMs) return false
    return session.sent[id] !== undefined
  }

  /** Clears pending/sent dedupe state after compaction while preserving history and usage markers. */
  public resetForCompact(sessionId: string, nowMs = this.now()): boolean {
    if (this.readOnly) return false
    const key = String(sessionId ?? '').trim()
    if (!key || UNSAFE_KEYS.has(key)) return false
    if (!this.sessions.has(key)) return false

    const next = this.cloneSessions()
    const session = next.get(key)!
    session.pending = {}
    session.sent = {}
    session.lastCompactAt = nowMs
    session.updatedAt = nowMs
    this.persistMap(next, nowMs)
    this.sessions = next
    return true
  }

  public recordUsage(sessionId: string, nodeIds: ReadonlyArray<string>, nowMs = this.now()): boolean {
    if (this.readOnly) return false
    const key = String(sessionId ?? '').trim()
    if (!key || UNSAFE_KEYS.has(key)) return false
    const ids = uniqueStringIds(nodeIds)
    if (ids.length === 0) return false

    const next = this.cloneSessions()
    const session = this.getOrCreateInMap(next, key, nowMs)
    for (const id of ids) {
      session.usage[id] = (session.usage[id] ?? 0) + 1
    }
    session.usage = trimNumericMap(session.usage, this.maxIdsPerSession)
    this.persistMap(next, nowMs)
    this.sessions = next
    return true
  }

  public recordSessionRecalled(
    sessionId: string,
    nodeIds: ReadonlyArray<string> = [],
    nowMs = this.now(),
  ): boolean {
    if (this.readOnly) return false
    const key = String(sessionId ?? '').trim()
    if (!key || UNSAFE_KEYS.has(key)) return false

    const next = this.cloneSessions()
    const session = this.getOrCreateInMap(next, key, nowMs)
    session.recalledCount += 1
    session.lastRecalledAt = nowMs
    const incoming = uniqueStringIds(nodeIds)
    if (incoming.length > 0) {
      const merged = uniqueStringIds([...session.historyRecalledIds, ...incoming])
      session.historyRecalledIds = merged.slice(-this.maxIdsPerSession)
    }
    this.persistMap(next, nowMs)
    this.sessions = next
    return true
  }

  public hasHistoryRecall(sessionId: string, nodeId?: string, nowMs = this.now()): boolean {
    const session = this.sessions.get(String(sessionId ?? '').trim())
    if (!session || nowMs - session.updatedAt > this.ttlMs) return false
    if (nodeId === undefined) return session.recalledCount > 0 || session.historyRecalledIds.length > 0
    return session.historyRecalledIds.includes(String(nodeId).trim())
  }

  public getSession(sessionId: string, nowMs = this.now()): SessionRecallState | null {
    const session = this.sessions.get(String(sessionId ?? '').trim())
    if (!session || nowMs - session.updatedAt > this.ttlMs) return null
    return cloneSession(session)
  }
}
