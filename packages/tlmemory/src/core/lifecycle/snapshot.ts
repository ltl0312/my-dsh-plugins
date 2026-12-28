// packages/tlmemory/src/core/lifecycle/snapshot.ts
// SHA-256 verified SQLite snapshot creation, traversal-safe restoration, and retired-row purge.
// Hard constraint: zero cordis / dsh-* / schemastery imports.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { MemoryDB } from '../db.js'

export interface SnapshotFileEntry {
  name: string
  role: 'db' | 'wal' | 'shm'
  size: number
  sha256: string
}

export interface SnapshotManifest {
  version: 1
  createdAt: number
  dirName: string
  aggregateSha256: string
  files: SnapshotFileEntry[]
}

export interface SnapshotResult {
  dirName: string
  sha256: string
  files: string[]
}

export interface CleanupRetiredOptions {
  dryRun: boolean
  backupRoot: string
  dbPath?: string
}

export interface CleanupRetiredResult {
  candidates: number
  deleted: number
  snapshotDir?: string
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SIDE_SUFFIXES: ReadonlyArray<{ role: 'wal' | 'shm'; suffix: string }> = [
  { role: 'wal', suffix: '-wal' },
  { role: 'shm', suffix: '-shm' },
]

function sha256File(filePath: string): { sha256: string; size: number } {
  const buf = fs.readFileSync(filePath)
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    size: buf.length,
  }
}

function computeAggregateSha256(entries: ReadonlyArray<Pick<SnapshotFileEntry, 'name' | 'sha256'>>): string {
  const payload = [...entries]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => `${entry.name}:${entry.sha256}\n`)
    .join('')
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex')
}

function assertSafeSingleSegment(segment: string, label: string): string {
  if (typeof segment !== 'string') {
    throw new Error(`Invalid ${label}: expected string`)
  }
  if (!segment || segment !== segment.trim()) {
    throw new Error(`Invalid ${label}: must be a non-empty trimmed name`)
  }
  if (segment === '.' || segment === '..' || segment.includes('..')) {
    throw new Error(`Invalid ${label}: path traversal rejected`)
  }
  if (segment.includes('/') || segment.includes('\\') || segment.includes(':') || segment.includes('\0')) {
    throw new Error(`Invalid ${label}: path separators and drive letters rejected`)
  }
  if (path.isAbsolute(segment) || path.basename(segment) !== segment || !SAFE_SEGMENT_RE.test(segment)) {
    throw new Error(`Invalid ${label}: must be a single safe directory/file name`)
  }
  return segment
}

function assertContainedChild(realParent: string, candidate: string, label: string): void {
  const rel = path.relative(realParent, candidate)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new Error(`Invalid ${label}: resolved path escapes parent directory`)
  }
}

function atomicWriteBuffer(filePath: string, data: Buffer | string): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  try {
    if (typeof data === 'string') {
      fs.writeFileSync(tmpPath, data, 'utf8')
    } else {
      fs.writeFileSync(tmpPath, data)
    }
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

function resolveDbConnection(db: MemoryDB): { pragma: (source: string) => unknown } | null {
  const candidate = (db as unknown as { db?: { pragma?: (source: string) => unknown } }).db
  return candidate && typeof candidate.pragma === 'function' ? (candidate as { pragma: (source: string) => unknown }) : null
}

function resolveDbPath(db: MemoryDB, explicit?: string): string {
  const trimmedExplicit = String(explicit ?? '').trim()
  if (trimmedExplicit) return trimmedExplicit

  const propPath = (db as unknown as { dbPath?: unknown }).dbPath
  if (typeof propPath === 'string' && propPath.trim()) return propPath.trim()

  const conn = resolveDbConnection(db)
  if (conn) {
    const rows = conn.pragma('database_list')
    if (Array.isArray(rows)) {
      const mainRow = rows.find(
        (row): row is { name?: unknown; file?: unknown } =>
          row !== null && typeof row === 'object' && (row as { name?: unknown }).name === 'main',
      )
      if (typeof mainRow?.file === 'string' && mainRow.file.trim()) {
        return mainRow.file.trim()
      }
    }
  }
  return ''
}

function makeSnapshotDirName(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const rand = crypto.randomBytes(4).toString('hex')
  return `snapshot-${stamp}-${rand}`
}

/**
 * Copies the SQLite database (and sibling `-wal`/`-shm` when present) into a new directory
 * under `backupRoot`, verifies every copied file by SHA-256, and writes `manifest.json` atomically.
 */
export function createVerifiedSnapshot(dbPath: string, backupRoot: string): SnapshotResult {
  const cleanDbPath = String(dbPath ?? '').trim()
  if (!cleanDbPath || cleanDbPath === ':memory:') {
    throw new Error('Cannot create a verified snapshot for an empty or in-memory database')
  }
  const absDbPath = path.resolve(cleanDbPath)
  if (!fs.existsSync(absDbPath) || !fs.statSync(absDbPath).isFile()) {
    throw new Error(`Snapshot source database does not exist: ${absDbPath}`)
  }

  const absBackupRoot = path.resolve(backupRoot)
  fs.mkdirSync(absBackupRoot, { recursive: true })
  const dirName = makeSnapshotDirName()
  const snapshotDir = path.join(absBackupRoot, dirName)
  fs.mkdirSync(snapshotDir, { recursive: false })

  try {
    const sources: Array<{ src: string; name: string; role: 'db' | 'wal' | 'shm' }> = [
      { src: absDbPath, name: path.basename(absDbPath), role: 'db' },
    ]
    for (const side of SIDE_SUFFIXES) {
      const sidePath = `${absDbPath}${side.suffix}`
      if (fs.existsSync(sidePath) && fs.statSync(sidePath).isFile()) {
        sources.push({ src: sidePath, name: path.basename(sidePath), role: side.role })
      }
    }

    const entries: SnapshotFileEntry[] = []
    for (const item of sources) {
      const sourceDigest = sha256File(item.src)
      const destPath = path.join(snapshotDir, item.name)
      fs.copyFileSync(item.src, destPath)
      const destDigest = sha256File(destPath)
      if (destDigest.sha256 !== sourceDigest.sha256 || destDigest.size !== sourceDigest.size) {
        throw new Error(`Snapshot SHA-256 verification failed for ${item.name}`)
      }
      entries.push({
        name: item.name,
        role: item.role,
        size: destDigest.size,
        sha256: destDigest.sha256,
      })
    }

    const aggregateSha256 = computeAggregateSha256(entries)
    const manifest: SnapshotManifest = {
      version: 1,
      createdAt: Date.now(),
      dirName,
      aggregateSha256,
      files: entries,
    }
    atomicWriteBuffer(path.join(snapshotDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    return {
      dirName,
      sha256: aggregateSha256,
      files: entries.map((e) => e.name),
    }
  } catch (err) {
    fs.rmSync(snapshotDir, { recursive: true, force: true })
    throw err
  }
}

/**
 * Restores a verified snapshot referenced strictly by single-segment `dirName` inside `backupRoot`.
 * Rejects path traversal, separators, drive letters, symlink escapes, and checksum mismatches.
 */
export function restoreSnapshot(backupRoot: string, dirName: string, targetDbPath: string): void {
  const safeDirName = assertSafeSingleSegment(dirName, 'snapshot dirName')
  const cleanTarget = String(targetDbPath ?? '').trim()
  if (!cleanTarget || cleanTarget === ':memory:') {
    throw new Error('Cannot restore snapshot to an empty or in-memory target path')
  }

  const realBackupRoot = fs.realpathSync(path.resolve(backupRoot))
  const candidateDir = path.resolve(realBackupRoot, safeDirName)
  assertContainedChild(realBackupRoot, candidateDir, 'snapshot dirName')

  const dirLstat = fs.lstatSync(candidateDir)
  if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
    throw new Error('Snapshot path must be a real directory inside backupRoot')
  }
  const realSnapshotDir = fs.realpathSync(candidateDir)
  assertContainedChild(realBackupRoot, realSnapshotDir, 'snapshot dirName')

  const manifestPath = path.join(realSnapshotDir, 'manifest.json')
  const manifestLstat = fs.lstatSync(manifestPath)
  if (manifestLstat.isSymbolicLink() || !manifestLstat.isFile()) {
    throw new Error('Snapshot manifest.json is missing or invalid')
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as SnapshotManifest
  if (
    manifest === null ||
    typeof manifest !== 'object' ||
    !Array.isArray(manifest.files) ||
    manifest.files.length === 0 ||
    typeof manifest.aggregateSha256 !== 'string'
  ) {
    throw new Error('Snapshot manifest is malformed')
  }

  const verifiedFiles: Array<{ role: 'db' | 'wal' | 'shm'; data: Buffer }> = []
  for (const entry of manifest.files) {
    const safeFileName = assertSafeSingleSegment(entry.name, 'snapshot file')
    const filePath = path.resolve(realSnapshotDir, safeFileName)
    assertContainedChild(realSnapshotDir, filePath, 'snapshot file')
    const fileLstat = fs.lstatSync(filePath)
    if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) {
      throw new Error(`Snapshot file is missing or is a symlink: ${safeFileName}`)
    }
    const data = fs.readFileSync(filePath)
    const digest = crypto.createHash('sha256').update(data).digest('hex')
    if (digest !== entry.sha256 || data.length !== entry.size) {
      throw new Error(`Snapshot checksum mismatch for ${safeFileName}`)
    }
    const role = entry.role === 'wal' || entry.role === 'shm' ? entry.role : 'db'
    verifiedFiles.push({ role, data })
  }

  const recomputedAggregate = computeAggregateSha256(manifest.files)
  if (recomputedAggregate !== manifest.aggregateSha256) {
    throw new Error('Snapshot aggregate SHA-256 mismatch')
  }

  const dbEntry = verifiedFiles.find((f) => f.role === 'db')
  if (!dbEntry) {
    throw new Error('Snapshot manifest does not include a primary database file')
  }

  const absTarget = path.resolve(cleanTarget)
  atomicWriteBuffer(absTarget, dbEntry.data)

  for (const side of SIDE_SUFFIXES) {
    const sideTarget = `${absTarget}${side.suffix}`
    const sideEntry = verifiedFiles.find((f) => f.role === side.role)
    if (sideEntry) {
      atomicWriteBuffer(sideTarget, sideEntry.data)
    } else if (fs.existsSync(sideTarget)) {
      fs.unlinkSync(sideTarget)
    }
  }
}

/**
 * Purges retired leaf nodes from `db`. When `dryRun` is true, reports candidates without deleting
 * or creating a backup. Otherwise creates a verified SHA-256 snapshot before deleting rows.
 */
export function cleanupRetired(db: MemoryDB, opts: CleanupRetiredOptions): CleanupRetiredResult {
  const candidates = db.listNodesFiltered({ status: 'retired', leavesOnly: true })
  if (opts.dryRun) {
    return { candidates: candidates.length, deleted: 0 }
  }
  if (candidates.length === 0) {
    return { candidates: 0, deleted: 0 }
  }

  const dbPath = resolveDbPath(db, opts.dbPath)
  if (!dbPath || dbPath === ':memory:') {
    throw new Error('Cannot purge retired nodes without a file-backed dbPath for verified snapshot')
  }

  const conn = resolveDbConnection(db)
  if (conn) {
    try {
      conn.pragma('wal_checkpoint(TRUNCATE)')
    } catch {
      /* best-effort checkpoint before snapshotting */
    }
  }

  const snapshot = createVerifiedSnapshot(dbPath, opts.backupRoot)
  let deleted = 0
  for (const node of candidates) {
    if (db.deleteNode(node.id)) {
      deleted += 1
    }
  }

  return {
    candidates: candidates.length,
    deleted,
    snapshotDir: snapshot.dirName,
  }
}
