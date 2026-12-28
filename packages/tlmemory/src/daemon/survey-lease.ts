// packages/tlmemory/src/daemon/survey-lease.ts
// Cross-process single-flight mkdir lease with heartbeat mtime owner file and stale reclamation.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const OWNER_FILE = 'owner.json'
const MAX_ACQUIRE_ATTEMPTS = 4

export interface LeaseHandle {
  release(): void
  renew(): void
}

interface OwnerRecord {
  pid: number
  token: string
  acquiredAt: number
  heartbeatAt: number
}

function readOwnerRecord(ownerPath: string): OwnerRecord | null {
  try {
    const raw = fs.readFileSync(ownerPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<OwnerRecord>
    if (typeof parsed.token !== 'string' || !parsed.token) return null
    return {
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      token: parsed.token,
      acquiredAt: typeof parsed.acquiredAt === 'number' ? parsed.acquiredAt : 0,
      heartbeatAt: typeof parsed.heartbeatAt === 'number' ? parsed.heartbeatAt : 0,
    }
  } catch {
    return null
  }
}

function writeOwnerRecord(ownerPath: string, record: OwnerRecord): void {
  const dir = path.dirname(ownerPath)
  const tmpPath = path.join(dir, `.owner.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`)
  const fd = fs.openSync(tmpPath, 'w', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(record), 'utf8')
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmpPath, ownerPath)
}

function readLockMtimeMs(lockDir: string, ownerPath: string): number | null {
  try {
    return fs.statSync(ownerPath).mtimeMs
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return null
  }
  try {
    return fs.statSync(lockDir).mtimeMs
  } catch {
    return null
  }
}

function tryReclaimStaleLock(lockDir: string): boolean {
  const stalePath = `${lockDir}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  try {
    fs.renameSync(lockDir, stalePath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    // Another contender already reclaimed or removed it.
    return code === 'ENOENT'
  }
  try {
    fs.rmSync(stalePath, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup of renamed stale directory.
  }
  return true
}

/**
 * Attempts to acquire a directory-based lease lock (`mkdir` + `owner.json` heartbeat).
 * Reclaims locks whose heartbeat mtime is strictly older than `ttlMs`.
 * Returns `null` when a fresh lease is already held by another caller.
 */
export function acquireLease(lockDir: string, ttlMs = 10_000): LeaseHandle | null {
  const resolvedLockDir = path.resolve(lockDir)
  const ownerPath = path.join(resolvedLockDir, OWNER_FILE)
  const safeTtlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 10_000

  try {
    fs.mkdirSync(path.dirname(resolvedLockDir), { recursive: true })
  } catch {
    return null
  }

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
    try {
      fs.mkdirSync(resolvedLockDir, { mode: 0o700 })
      const now = Date.now()
      const token = crypto.randomBytes(12).toString('hex')
      const record: OwnerRecord = {
        pid: process.pid,
        token,
        acquiredAt: now,
        heartbeatAt: now,
      }
      try {
        writeOwnerRecord(ownerPath, record)
      } catch {
        try {
          fs.rmSync(resolvedLockDir, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
        return null
      }

      let released = false
      const ownsLock = (): boolean => readOwnerRecord(ownerPath)?.token === token

      return {
        renew(): void {
          if (released) return
          if (!ownsLock()) {
            released = true
            return
          }
          const updatedAt = Date.now()
          try {
            writeOwnerRecord(ownerPath, { ...record, heartbeatAt: updatedAt })
            const nowDate = new Date(updatedAt)
            fs.utimesSync(ownerPath, nowDate, nowDate)
          } catch {
            /* ignore transient renew failures */
          }
        },
        release(): void {
          if (released) return
          released = true
          if (!ownsLock()) return
          try {
            fs.rmSync(resolvedLockDir, { recursive: true, force: true })
          } catch {
            /* ignore */
          }
        },
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') {
        return null
      }
      const mtimeMs = readLockMtimeMs(resolvedLockDir, ownerPath)
      if (mtimeMs === null) {
        // Disappeared concurrently; retry immediately.
        continue
      }
      if (Date.now() - mtimeMs > safeTtlMs) {
        if (tryReclaimStaleLock(resolvedLockDir)) {
          continue
        }
      }
      return null
    }
  }

  return null
}
