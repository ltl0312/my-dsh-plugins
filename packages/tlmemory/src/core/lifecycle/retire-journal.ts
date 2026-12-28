// packages/tlmemory/src/core/lifecycle/retire-journal.ts
// Persistent tombstone journal blocking resurrection of manually or conflict-retired content hashes.
// Hard constraint: atomic temp-file writes, read-only degradation on corrupt JSON, zero cordis imports.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export type RetireReason = 'manual' | 'conflict'

export interface RetireJournalEntry {
  contentHash: string
  reason: RetireReason
  nodeId?: string
  extKey?: string
  at: number
}

interface RetireJournalFile {
  version: 1
  entries: RetireJournalEntry[]
}

const ALLOWED_REASONS = new Set<string>(['manual', 'conflict'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function atomicWriteJson(filePath: string, data: RetireJournalFile): void {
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

export class RetireJournal {
  private readonly filePath: string
  private readonly items: RetireJournalEntry[] = []
  private readonly hashSet = new Set<string>()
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

    if (!isPlainObject(parsed) || !Array.isArray(parsed.entries)) {
      this.readOnly = true
      return
    }

    for (const item of parsed.entries) {
      if (!isPlainObject(item)) {
        this.readOnly = true
        return
      }
      const contentHash = typeof item.contentHash === 'string' ? item.contentHash.trim().toLowerCase() : ''
      const reason = typeof item.reason === 'string' ? item.reason : ''
      if (!contentHash || !ALLOWED_REASONS.has(reason)) continue
      const entry: RetireJournalEntry = {
        contentHash,
        reason: reason as RetireReason,
        ...(typeof item.nodeId === 'string' ? { nodeId: item.nodeId } : {}),
        ...(typeof item.extKey === 'string' ? { extKey: item.extKey } : {}),
        at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0,
      }
      this.items.push(entry)
      this.hashSet.add(contentHash)
    }
  }

  public isReadOnly(): boolean {
    return this.readOnly
  }

  /**
   * Appends a human-initiated retirement hash (`'manual'` or `'conflict'`).
   * Silently ignores non-human reasons or writes while degraded read-only.
   */
  public append(entry: {
    contentHash: string
    reason: RetireReason
    nodeId?: string
    extKey?: string
    at?: number
  }): boolean {
    if (this.readOnly) return false
    if (!entry || !ALLOWED_REASONS.has(String(entry.reason))) return false
    const contentHash = String(entry.contentHash ?? '').trim().toLowerCase()
    if (!contentHash) return false

    const record: RetireJournalEntry = {
      contentHash,
      reason: entry.reason,
      ...(entry.nodeId !== undefined ? { nodeId: String(entry.nodeId) } : {}),
      ...(entry.extKey !== undefined ? { extKey: String(entry.extKey) } : {}),
      at: typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : Date.now(),
    }

    const nextItems = [...this.items, record]
    atomicWriteJson(this.filePath, { version: 1, entries: nextItems })
    this.items.push(record)
    this.hashSet.add(contentHash)
    return true
  }

  public has(contentHash: string): boolean {
    const key = String(contentHash ?? '').trim().toLowerCase()
    if (!key) return false
    return this.hashSet.has(key)
  }

  public all(): Set<string> {
    return new Set(this.hashSet)
  }

  public entries(): RetireJournalEntry[] {
    return this.items.map((item) => ({ ...item }))
  }
}
