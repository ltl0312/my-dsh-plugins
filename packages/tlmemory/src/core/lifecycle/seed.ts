// packages/tlmemory/src/core/lifecycle/seed.ts
// Background idempotent git log seeder into `ingest_docs` as `gitlog:<bankId>`.
// Hard constraint: zero cordis / dsh-* / schemastery imports; all git calls set windowsHide: true.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { promisify } from 'node:util'
import { normalizedContentHash, type MemoryDB } from '../db.js'
import { redactSecrets } from './redact.js'

const execFileAsync = promisify(execFile)
const MAX_LOG_METADATA_CHARS = 64_000
const GIT_TIMEOUT_MS = 10_000

export interface SeedGitLogResult {
  seeded: boolean
  skipped: boolean
  reason?: 'invalid_repo' | 'not_git_or_no_head' | 'already_seeded_at_head'
  docId: string
  head: string | null
  commitCount: number
}

async function runGit(repoRoot: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  })
  return String(stdout ?? '')
}

/**
 * Seeds recent git commit history into `ingest_docs` under doc_id `gitlog:<bankId>`.
 * Skips cleanly when `repoRoot` is not a git repo or already seeded at the current HEAD.
 */
export async function seedGitLog(
  db: MemoryDB,
  repoRoot: string,
  bankId: string,
  limit = 300,
): Promise<SeedGitLogResult> {
  const cleanBank = String(bankId ?? '').trim() || 'global'
  const docId = `gitlog:${cleanBank}`
  const safeLimit = Math.max(1, Math.min(2000, Math.trunc(Number.isFinite(limit) ? limit : 300)))

  try {
    if (!repoRoot || !fs.statSync(repoRoot).isDirectory()) {
      return { seeded: false, skipped: true, reason: 'invalid_repo', docId, head: null, commitCount: 0 }
    }
  } catch {
    return { seeded: false, skipped: true, reason: 'invalid_repo', docId, head: null, commitCount: 0 }
  }

  let head: string
  try {
    head = (await runGit(repoRoot, ['rev-parse', 'HEAD'])).trim()
    if (!head) {
      return { seeded: false, skipped: true, reason: 'not_git_or_no_head', docId, head: null, commitCount: 0 }
    }
  } catch {
    return { seeded: false, skipped: true, reason: 'not_git_or_no_head', docId, head: null, commitCount: 0 }
  }

  const existing = db.getIngestDoc(docId)
  if (existing && existing.status === 'ingested' && existing.metadata?.head === head) {
    return {
      seeded: false,
      skipped: true,
      reason: 'already_seeded_at_head',
      docId,
      head,
      commitCount: existing.chunk_count,
    }
  }

  let rawLog = ''
  try {
    rawLog = await runGit(repoRoot, [
      'log',
      `-n`,
      String(safeLimit),
      '--date=short',
      '--pretty=format:%h %ad %s',
    ])
  } catch {
    return { seeded: false, skipped: true, reason: 'not_git_or_no_head', docId, head: null, commitCount: 0 }
  }

  const redactedLog = redactSecrets(rawLog).text.trim()
  const commitCount = redactedLog ? redactedLog.split(/\r?\n/).filter(Boolean).length : 0
  const contentHash = normalizedContentHash(redactedLog || head)

  db.upsertIngestDoc({
    doc_id: docId,
    bank_id: cleanBank,
    source: 'gitlog',
    title: `Git Log (${cleanBank})`,
    path: repoRoot,
    content_hash: contentHash,
    status: 'ingested',
    chunk_count: commitCount,
    metadata: {
      head,
      limit: safeLimit,
      commitCount,
      log: redactedLog.slice(0, MAX_LOG_METADATA_CHARS),
    },
  })

  return {
    seeded: true,
    skipped: false,
    docId,
    head,
    commitCount,
  }
}
