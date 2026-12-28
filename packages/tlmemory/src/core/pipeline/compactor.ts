// packages/tlmemory/src/core/pipeline/compactor.ts
// Decoupled v3 compaction runner: 30d stale reinforce decay, reversible conflict soft-supersede,
// zero-LLM mergeSimilarDirectories(0.55), and shared-scope cluster consolidation.
// Hard constraint: zero cordis / dsh-* / schemastery / extractor imports.

import type { SqlDatabase } from '../../sqlite.js'
import type { MemoryDB, StoredMemoryNode } from '../db.js'
import { extractJsonPayload, sanitizeErrorMessage, type LlmClient, type PipelineLogger } from './llm-client.js'
import type { ConsolidateReport } from './consolidator.js'

export const REINFORCE_DECAY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
export const MAX_CONFLICT_BATCH = 10
export const MAX_CONFLICT_PAIRS = 12
export const DEFAULT_DIR_MERGE_FLOOR = 0.55
const CANDIDATES_PER_NEW_LEAF = 2

const ISOLATED_SCOPES = new Set(['rp', 'lore'])

const CONFLICT_SYSTEM_PROMPT = `You are a long-term memory consistency reviewer. Decide whether each old/new memory pair is mutually contradictory (the new conclusion invalidates the old one so both cannot hold simultaneously).
Complementary details or distinct topics are NOT conflicts.
Output strictly a single JSON object with no markdown fences:
{"conflicts":[{"old_id":"<old id>","new_id":"<new id>","reason":"<short reason>"}]}
If there are no conflicts, output {"conflicts":[]}.`

interface ConflictPair {
  oldNode: StoredMemoryNode
  newNode: StoredMemoryNode
}

export interface CompactionDeps {
  db: MemoryDB
  llm?: Pick<LlmClient, 'complete'> | null
  consolidator?: {
    consolidate: (opts?: { dryRun?: boolean; bankId?: string; excludeRpLore?: boolean }) => Promise<ConsolidateReport>
  } | null
  logger?: PipelineLogger
}

export interface CompactionOptions {
  decayWindowMs?: number
  sinceTs?: number
  dirMergeFloor?: number
  enableAutoEvolve?: boolean
  enableAutoMerge?: boolean
  requireReview?: boolean
  excludeRpLore?: boolean
}

export interface CompactionReport {
  bankId: string
  decayed: number
  conflicts: number
  mergedDirs: number
  movedNodes: number
  consolidatedClusters: number
  foldedNodes: number
  errors: string[]
}

function parseConflictResponse(
  raw: string,
  pairs: readonly ConflictPair[],
): Array<{ old_id: string; new_id: string; reason?: string }> {
  const validOld = new Set(pairs.map((p) => p.oldNode.id))
  const validNew = new Set(pairs.map((p) => p.newNode.id))
  try {
    const parsed: unknown = JSON.parse(extractJsonPayload(raw))
    const conflicts = (parsed as { conflicts?: unknown })?.conflicts
    if (!Array.isArray(conflicts)) return []
    return conflicts
      .map((entry) => entry as { old_id?: unknown; new_id?: unknown; reason?: unknown })
      .filter(
        (entry) =>
          typeof entry.old_id === 'string' &&
          validOld.has(entry.old_id) &&
          typeof entry.new_id === 'string' &&
          validNew.has(entry.new_id),
      )
      .map((entry) => ({
        old_id: entry.old_id as string,
        new_id: entry.new_id as string,
        reason: typeof entry.reason === 'string' ? entry.reason.trim().slice(0, 160) : undefined,
      }))
  } catch {
    return []
  }
}

function listRecentConflictLeaves(
  db: MemoryDB,
  bankId: string,
  sinceTs: number,
  excludeRpLore: boolean,
  limit: number,
): StoredMemoryNode[] {
  const where: string[] = [
    'is_leaf = 1',
    "source = 'auto'",
    "status = 'confirmed'",
    'created_at >= ?',
  ]
  const params: unknown[] = [sinceTs]
  if (bankId) {
    where.push('tree_type = ?')
    params.push(bankId)
  }
  if (excludeRpLore) {
    where.push("scope NOT IN ('rp', 'lore')")
  }
  params.push(Math.max(1, Math.trunc(limit)))
  const raw = (db as unknown as { db: SqlDatabase }).db
  const rows = raw
    .prepare(`SELECT id FROM nodes WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
    .all(...params) as Array<{ id: number | string }>
  const out: StoredMemoryNode[] = []
  for (const row of rows) {
    const node = db.getNode(String(row.id))
    if (node) out.push(node)
  }
  return out
}

async function detectAndSupersedeConflicts(
  deps: CompactionDeps,
  bankId: string,
  sinceTs: number,
  requireReview: boolean,
  excludeRpLore: boolean,
): Promise<number> {
  if (!deps.llm) return 0

  const batch = listRecentConflictLeaves(deps.db, bankId, sinceTs, excludeRpLore, MAX_CONFLICT_BATCH)
  if (batch.length === 0) return 0

  const batchIds = new Set(batch.map((node) => node.id))
  const pairs: ConflictPair[] = []

  for (const newNode of batch) {
    const probes = [newNode.name.slice(0, 3), ...(newNode.keywords ?? '').split(/\s+/)].filter(Boolean)
    for (const probe of probes) {
      for (const hit of deps.db.search(probe, { treeType: newNode.tree_type, limit: CANDIDATES_PER_NEW_LEAF })) {
        if (pairs.length >= MAX_CONFLICT_PAIRS) break
        if (hit.id === newNode.id || batchIds.has(hit.id)) continue
        if (excludeRpLore && ISOLATED_SCOPES.has(String(hit.scope).toLowerCase())) continue
        if (String(hit.scope) !== String(newNode.scope)) continue
        if (pairs.some((p) => p.oldNode.id === hit.id && p.newNode.id === newNode.id)) continue
        pairs.push({ oldNode: hit, newNode })
      }
      if (pairs.length >= MAX_CONFLICT_PAIRS) break
    }
  }
  if (pairs.length === 0) return 0

  const res = await deps.llm.complete({
    layer: 'compact',
    system: CONFLICT_SYSTEM_PROMPT,
    prompt: JSON.stringify({
      pairs: pairs.map((p) => ({
        old_id: p.oldNode.id,
        old_name: p.oldNode.name,
        old_content: p.oldNode.content ?? '',
        new_id: p.newNode.id,
        new_name: p.newNode.name,
        new_content: p.newNode.content ?? '',
      })),
    }),
    temperature: 0.1,
    bankId,
  })

  const conflicts = parseConflictResponse(res.text, pairs)
  let changed = 0
  for (const conflict of conflicts) {
    const pair = pairs.find(
      (candidate) => candidate.oldNode.id === conflict.old_id && candidate.newNode.id === conflict.new_id,
    )
    if (!pair) continue
    const applied = requireReview
      ? deps.db.setStatus(pair.oldNode.id, 'pending')
      : deps.db.softRetireNode(pair.oldNode.id, conflict.reason ?? 'superseded by newer memory', pair.newNode.id, 'superseded')
    if (applied) {
      changed += 1
      deps.logger?.info?.(
        `[tlmemory] compaction ${requireReview ? 'pending' : 'soft-supersede'}: ${pair.oldNode.id} -> ${pair.newNode.id}`,
      )
    }
  }
  return changed
}

/**
 * Executes a full resilient compaction round for `bankId`.
 * Each stage degrades independently on error and never throws to callers.
 */
export async function runCompaction(
  deps: CompactionDeps,
  bankId: string,
  opts: CompactionOptions = {},
): Promise<CompactionReport> {
  const report: CompactionReport = {
    bankId,
    decayed: 0,
    conflicts: 0,
    mergedDirs: 0,
    movedNodes: 0,
    consolidatedClusters: 0,
    foldedNodes: 0,
    errors: [],
  }

  const decayWindowMs = opts.decayWindowMs ?? REINFORCE_DECAY_WINDOW_MS
  const sinceTs = opts.sinceTs ?? Date.now() - 24 * 60 * 60 * 1000
  const dirMergeFloor = opts.dirMergeFloor ?? DEFAULT_DIR_MERGE_FLOOR
  const excludeRpLore = opts.excludeRpLore !== false

  try {
    report.decayed = deps.db.decayStaleReinforce(decayWindowMs)
  } catch (err) {
    const msg = `decay: ${sanitizeErrorMessage(err)}`
    report.errors.push(msg)
    deps.logger?.warn?.(`[tlmemory] compaction ${msg}`)
  }

  try {
    report.conflicts = await detectAndSupersedeConflicts(
      deps,
      bankId,
      sinceTs,
      opts.requireReview === true,
      excludeRpLore,
    )
  } catch (err) {
    const msg = `conflict: ${sanitizeErrorMessage(err)}`
    report.errors.push(msg)
    deps.logger?.warn?.(`[tlmemory] compaction ${msg}`)
  }

  if (opts.enableAutoEvolve !== false) {
    try {
      const evolved = deps.db.mergeSimilarDirectories(dirMergeFloor)
      report.mergedDirs = evolved.mergedDirs
      report.movedNodes = evolved.movedNodes
    } catch (err) {
      const msg = `dir-merge: ${sanitizeErrorMessage(err)}`
      report.errors.push(msg)
      deps.logger?.warn?.(`[tlmemory] compaction ${msg}`)
    }
  }

  if (opts.enableAutoMerge !== false && deps.consolidator) {
    try {
      const cons = await deps.consolidator.consolidate({ bankId, excludeRpLore })
      report.consolidatedClusters = cons.applied.length
      report.foldedNodes = cons.applied.reduce((sum, rec) => sum + rec.sourceIds.length, 0)
    } catch (err) {
      const msg = `consolidate: ${sanitizeErrorMessage(err)}`
      report.errors.push(msg)
      deps.logger?.warn?.(`[tlmemory] compaction ${msg}`)
    }
  }

  return report
}
