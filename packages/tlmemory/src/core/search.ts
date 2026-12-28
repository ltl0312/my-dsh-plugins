// packages/tlmemory/src/core/search.ts
// 5-lane fixed-denominator RRF hybrid search (fts, vec, graph, recency*, importance*)
// where recency & importance are rerank-only over (fts ∪ vec ∪ graph).
// Hard constraint: zero cordis / dsh-* / schemastery imports; node:sqlite via MemoryDB only.

import { expandQueryCandidates } from '../query-expand.js'
import type { SqlDatabase } from '../sqlite.js'
import { RRF_K, rrfContribution } from '../vector-score.js'
import type { MemoryDB, StoredMemoryNode } from './db.js'
import { searchGraph } from './graph.js'
import { getTokenizer, isUnicode61Fts, tokenizeToArray } from './tokenizer.js'
import type { MemoryFamily, MemoryNodeV3, MemoryVisibility, ValidityAxis } from './types.js'
import type { VectorChannel } from './vector-channel.js'

const DAY_MS = 86_400_000
const DEFAULT_HALF_LIFE_DAYS = 30
const DECAY_FLOOR = 0.5
const EXCLUDED_SCOPES = new Set(['rp', 'lore'])
const HISTORICAL_STATUSES = new Set(['merged', 'superseded', 'retired'])

export type LaneNameV3 = 'fts' | 'vec' | 'graph' | 'recency' | 'importance'

export interface LaneScoresV3 {
  fts?: number
  vec?: number
  graph?: number
  recency?: number
  importance?: number
  ftsRank?: number
  vecRank?: number
  graphRank?: number
  recencyRank?: number
  importanceRank?: number
}

export interface SearchOptionsV3 {
  bankId?: string
  treeType?: string
  visibility?: MemoryVisibility
  family?: MemoryFamily
  partitions?: string[]
  charId?: string
  harness?: string
  limit?: number
  perLaneLimit?: number
  capPerSource?: number
  halfLifeDays?: number
  nowMs?: number
  forDedup?: boolean
  includeHistorical?: boolean
  includeRpLore?: boolean
  lanes?: Partial<Record<LaneNameV3, boolean>>
  vectorTopK?: number
  vectorMinScore?: number
}

export interface SearchResultV3 extends StoredMemoryNode {
  score: number
  raw_rrf: number
  decay: number
  bm25_rank: number
  validity: ValidityAxis
  channel: 'fts' | 'vec' | 'graph' | 'hybrid'
  lanes: LaneScoresV3
  matchedLanes: LaneNameV3[]
}

function resolveRawDb(db: MemoryDB): SqlDatabase {
  return (db as unknown as { db: SqlDatabase }).db
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (m) => `\\${m}`)
}

/**
 * Classifies temporal validity independently of review status.
 * Precedence: retired > superseded > expired > expired_suspect > historical > current.
 */
export function classifyValidity(node: MemoryNodeV3, nowMs: number = Date.now()): ValidityAxis {
  const status = String(node.status ?? 'confirmed')
  if (status === 'retired' || node.validity === 'retired') return 'retired'
  if (
    status === 'superseded' ||
    status === 'merged' ||
    Boolean(node.superseded_by) ||
    node.validity === 'superseded'
  ) {
    return 'superseded'
  }

  const validUntil = node.valid_until ?? (node as { valid_to?: number | null }).valid_to ?? null
  if (
    (typeof validUntil === 'number' && Number.isFinite(validUntil) && validUntil > 0 && validUntil <= nowMs) ||
    node.validity === 'expired'
  ) {
    return 'expired'
  }

  if (node.validity === 'expired_suspect' || node.metadata?.expired_suspect === true) {
    return 'expired_suspect'
  }

  if (
    node.validity === 'historical' ||
    node.metadata?.historical === true ||
    node.metadata?.archived === true
  ) {
    return 'historical'
  }

  return 'current'
}

/** Merges missing per-lane score/rank fields from `source` into a copy of `target`. */
export function mergeLaneScores(target: LaneScoresV3, source: LaneScoresV3): LaneScoresV3 {
  const out: LaneScoresV3 = { ...target }
  const keys: Array<keyof LaneScoresV3> = [
    'fts',
    'vec',
    'graph',
    'recency',
    'importance',
    'ftsRank',
    'vecRank',
    'graphRank',
    'recencyRank',
    'importanceRank',
  ]
  for (const key of keys) {
    if (out[key] === undefined && source[key] !== undefined) {
      out[key] = source[key]
    }
  }
  return out
}

function resolveEffectivePartitions(opts: SearchOptionsV3): string[] | null {
  if (!opts.partitions || opts.partitions.length === 0) return null
  if (opts.includeRpLore === true) return opts.partitions
  return opts.partitions.filter((p) => !EXCLUDED_SCOPES.has(String(p).trim().toLowerCase()))
}

function nodePassesScope(
  node: StoredMemoryNode,
  opts: SearchOptionsV3,
  effectivePartitions: string[] | null,
  bankFilter?: string,
): boolean {
  const status = String(node.status ?? 'confirmed')
  if (status === 'pending') return false
  if (!opts.includeHistorical && HISTORICAL_STATUSES.has(status)) return false
  if (opts.includeRpLore !== true && EXCLUDED_SCOPES.has(String(node.scope ?? '').toLowerCase())) {
    return false
  }
  if (effectivePartitions && !effectivePartitions.includes(node.scope)) return false
  if (bankFilter && node.tree_type !== bankFilter) return false
  if (opts.visibility && node.visibility !== opts.visibility) return false
  if (opts.family && node.family !== opts.family) return false
  if (opts.harness && node.origin_harness !== opts.harness) return false
  if (opts.charId && node.char_id !== '' && node.char_id !== opts.charId) return false
  return true
}

function runFtsLane(
  db: MemoryDB,
  query: string,
  opts: SearchOptionsV3,
  effectivePartitions: string[] | null,
  bankFilter: string | undefined,
  perLaneLimit: number,
): Array<{ nodeId: string; score: number }> {
  const raw = resolveRawDb(db)
  const unicodeMode = isUnicode61Fts(db)
  const queryTokens = unicodeMode ? tokenizeToArray(query, getTokenizer()) : []
  const rawBm25 = new Map<string, { score: number; updatedAt: number }>()
  const likeMatches = new Map<string, { hits: number; updatedAt: number }>()
  const oversampleLimit = Math.max(perLaneLimit * 4, 50)

  const whereScope: string[] = []
  const scopeParams: unknown[] = []
  if (opts.includeRpLore !== true) whereScope.push("n.scope NOT IN ('rp', 'lore')")
  if (!opts.includeHistorical) {
    whereScope.push("n.status NOT IN ('pending', 'merged', 'superseded', 'retired')")
  } else {
    whereScope.push("n.status <> 'pending'")
  }
  if (effectivePartitions) {
    whereScope.push(`n.scope IN (${effectivePartitions.map(() => '?').join(', ')})`)
    scopeParams.push(...effectivePartitions)
  }
  if (bankFilter) {
    whereScope.push('n.tree_type = ?')
    scopeParams.push(bankFilter)
  }
  if (opts.visibility) {
    whereScope.push('n.visibility = ?')
    scopeParams.push(opts.visibility)
  }
  if (opts.family) {
    whereScope.push('n.family = ?')
    scopeParams.push(opts.family)
  }
  if (opts.harness) {
    whereScope.push('n.harness = ?')
    scopeParams.push(opts.harness)
  }
  if (opts.charId) {
    whereScope.push("(n.char_id = ? OR n.char_id = '')")
    scopeParams.push(opts.charId)
  }

  // 1. Primary FTS5 MATCH query
  const matchTerms = unicodeMode
    ? queryTokens.slice(0, 24)
    : expandQueryCandidates(query, 16).filter((t) => [...t].length >= 3)

  if (matchTerms.length > 0) {
    const matchExpr = matchTerms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
    const where = ['memory_fts MATCH ?', ...whereScope]
    try {
      const rows = raw
        .prepare(
          `SELECT n.id, n.updated_at, bm25(memory_fts, 0.2, 2.0, 1.5, 1.0, 1.5, 3.0) AS bm25_score
           FROM memory_fts
           JOIN nodes n ON n.id = memory_fts.rowid
           WHERE ${where.join(' AND ')}
           ORDER BY bm25_score ASC, n.updated_at DESC, n.id ASC
           LIMIT ?`,
        )
        .all(matchExpr, ...scopeParams, oversampleLimit)
      for (const row of rows) {
        const id = String(row.id)
        const bm25 = Math.max(0.0001, -Number(row.bm25_score ?? 0))
        rawBm25.set(id, { score: bm25 / (bm25 + 1), updatedAt: Number(row.updated_at ?? 0) })
      }
    } catch {
      /* malformed FTS query falls through to LIKE supplement */
    }
  }

  // 2. Always merge LIKE supplement so freshly triggered raw-CJK rows surface even when pre-tokenized rows fill perLaneLimit
  const likeTerms = [
    ...new Set(
      (unicodeMode ? [...queryTokens, ...expandQueryCandidates(query, 8)] : expandQueryCandidates(query, 12))
        .map((t) => t.trim())
        .filter((t) => t.length >= 2),
    ),
  ].slice(0, 12)

  if (likeTerms.length > 0) {
    const groups: string[] = []
    const likeParams: unknown[] = []
    for (const term of likeTerms) {
      const pat = `%${escapeLike(term)}%`
      groups.push("(n.name LIKE ? ESCAPE '\\' OR n.content LIKE ? ESCAPE '\\' OR n.keywords LIKE ? ESCAPE '\\' OR n.tags LIKE ? ESCAPE '\\')")
      likeParams.push(pat, pat, pat, pat)
    }
    const where = [`(${groups.join(' OR ')})`, ...whereScope]
    const rows = raw
      .prepare(
        `SELECT n.id, n.name, n.content, n.keywords, n.tags, n.updated_at
         FROM nodes n
         WHERE ${where.join(' AND ')}
         ORDER BY n.updated_at DESC, n.id ASC
         LIMIT ?`,
      )
      .all(...likeParams, ...scopeParams, oversampleLimit)
    for (const row of rows) {
      const id = String(row.id)
      if (rawBm25.has(id)) continue
      const haystack = `${String(row.name ?? '')}\n${String(row.content ?? '')}\n${String(row.keywords ?? '')}\n${String(row.tags ?? '')}`.toLowerCase()
      let hits = 0
      for (const term of likeTerms) {
        if (haystack.includes(term.toLowerCase())) hits += 1
      }
      if (hits > 0) {
        likeMatches.set(id, { hits, updatedAt: Number(row.updated_at ?? 0) })
      }
    }
  }

  // Normalize LIKE supplement onto the exact same (0, 1] scale as normalized BM25 hits
  let maxBm25Norm = 0
  for (const entry of rawBm25.values()) {
    if (entry.score > maxBm25Norm) maxBm25Norm = entry.score
  }
  const likeScale = maxBm25Norm > 0 ? maxBm25Norm : 1
  const merged: Array<{ nodeId: string; score: number; updatedAt: number }> = []
  for (const [nodeId, entry] of rawBm25) {
    merged.push({ nodeId, score: entry.score, updatedAt: entry.updatedAt })
  }
  for (const [nodeId, entry] of likeMatches) {
    merged.push({
      nodeId,
      score: (entry.hits / likeTerms.length) * likeScale,
      updatedAt: entry.updatedAt,
    })
  }

  return merged
    .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt || Number(a.nodeId) - Number(b.nodeId))
    .slice(0, perLaneLimit)
    .map(({ nodeId, score }) => ({ nodeId, score }))
}

function importanceScore(node: StoredMemoryNode): number {
  const pinned = node.is_pinned ? 10 : 0
  const priority = Number(node.priority ?? 0)
  const reinforce = Math.min(Math.max(0, Number(node.reinforce_count ?? 0)), 10) * 0.5
  const confidence = Number(node.confidence ?? 0.5) * 2
  return pinned + priority + reinforce + confidence
}

function nodeTimestamp(node: StoredMemoryNode, fallbackMs: number): number {
  const candidate = node.occurred_at ?? node.updated_at ?? node.created_at
  return typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 ? candidate : fallbackMs
}

function computeDecay(node: StoredMemoryNode, nowMs: number, halfLifeDays: number, forDedup: boolean): number {
  if (forDedup) return 1
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0) return 1
  const ts = nodeTimestamp(node, nowMs)
  const ageDays = Math.max(0, (nowMs - ts) / DAY_MS)
  return Math.max(DECAY_FLOOR, Math.pow(0.5, ageDays / halfLifeDays))
}

function resolveChannel(matched: LaneNameV3[]): 'fts' | 'vec' | 'graph' | 'hybrid' {
  const primary = matched.filter(
    (l): l is 'fts' | 'vec' | 'graph' => l === 'fts' || l === 'vec' || l === 'graph',
  )
  if (primary.length === 1) return primary[0]
  return 'hybrid'
}

/**
 * Runs 5-lane fixed-denominator RRF hybrid search:
 * - Primary retrieval lanes: `fts`, `vec`, `graph`
 * - Rerank-only lanes (restricted to `fts ∪ vec ∪ graph`): `recency`, `importance`
 * - Fixed denominator `totalLanes` across all enabled lanes regardless of offline optional lanes
 * - `forDedup: true` disables decay completely (`decay = 1`)
 */
export async function hybridSearch(
  db: MemoryDB,
  vector: VectorChannel | null,
  query: string,
  opts: SearchOptionsV3 = {},
): Promise<SearchResultV3[]> {
  const cleanQuery = String(query ?? '').trim()
  if (!cleanQuery) return []

  const effectivePartitions = resolveEffectivePartitions(opts)
  if (effectivePartitions !== null && effectivePartitions.length === 0) return []

  const limit = opts.limit && opts.limit > 0 ? Math.trunc(opts.limit) : 10
  const perLaneLimit = opts.perLaneLimit && opts.perLaneLimit > 0 ? Math.trunc(opts.perLaneLimit) : Math.max(30, limit * 3)
  const nowMs = opts.nowMs ?? Date.now()
  const halfLifeDays = opts.halfLifeDays ?? DEFAULT_HALF_LIFE_DAYS
  const forDedup = opts.forDedup === true
  const bankFilter = opts.bankId ?? opts.treeType

  const enabledLanes: Record<LaneNameV3, boolean> = {
    fts: opts.lanes?.fts ?? true,
    vec: opts.lanes?.vec ?? true,
    graph: opts.lanes?.graph ?? true,
    recency: opts.lanes?.recency ?? true,
    importance: opts.lanes?.importance ?? true,
  }
  const totalLanes = Math.max(
    1,
    Object.values(enabledLanes).reduce((acc, on) => acc + (on ? 1 : 0), 0),
  )

  const queryTokens = tokenizeToArray(cleanQuery, getTokenizer())
  const laneScoresMap = new Map<string, LaneScoresV3>()
  const rrfSumMap = new Map<string, number>()

  const recordLaneHit = (nodeId: string, lane: LaneNameV3, rank: number, rawScore: number): void => {
    const scorePatch: LaneScoresV3 = {
      [lane]: rawScore,
      [`${lane}Rank`]: rank,
    } as LaneScoresV3
    const existing = laneScoresMap.get(nodeId) ?? {}
    laneScoresMap.set(nodeId, mergeLaneScores(existing, scorePatch))
    rrfSumMap.set(nodeId, (rrfSumMap.get(nodeId) ?? 0) + rrfContribution(rank, RRF_K))
  }

  const nodeCache = new Map<string, StoredMemoryNode | null>()
  const getCachedNode = (id: string): StoredMemoryNode | null => {
    if (nodeCache.has(id)) return nodeCache.get(id) ?? null
    const node = db.getNode(id)
    nodeCache.set(id, node)
    return node
  }
  const isNodeEligible = (id: string): boolean => {
    const node = getCachedNode(id)
    return Boolean(node && nodePassesScope(node, opts, effectivePartitions, bankFilter))
  }

  // Primary lane 1: FTS
  if (enabledLanes.fts) {
    const ftsHits = runFtsLane(db, cleanQuery, opts, effectivePartitions, bankFilter, perLaneLimit)
    ftsHits.forEach((hit, idx) => recordLaneHit(hit.nodeId, 'fts', idx + 1, hit.score))
  }

  // Primary lane 2: Vector (optional; filter before topK truncation so out-of-scope vectors never starve valid rows!)
  if (enabledLanes.vec && vector !== null) {
    const vecHits = await vector.rank(cleanQuery, {
      treeTypes: bankFilter ? [bankFilter] : undefined,
      topK: opts.vectorTopK ?? perLaneLimit,
      minScore: opts.vectorMinScore ?? -1,
      filter: (nodeId) => isNodeEligible(String(nodeId)),
    })
    if (vecHits !== null) {
      for (const hit of vecHits) {
        recordLaneHit(String(hit.nodeId), 'vec', hit.rank, hit.score)
      }
    }
  }

  // Primary lane 3: Derived Graph (node-level scope/visibility/harness/charId enforced before limit truncation)
  if (enabledLanes.graph && queryTokens.length > 0) {
    const graphHits = searchGraph(db, queryTokens, {
      bankId: bankFilter,
      partitions: effectivePartitions ?? undefined,
      includeRpLore: opts.includeRpLore,
      includeHistorical: opts.includeHistorical,
      family: opts.family,
      visibility: opts.visibility,
      harness: opts.harness,
      charId: opts.charId,
      limit: perLaneLimit,
    })
    graphHits.forEach((hit, idx) => recordLaneHit(hit.nodeId, 'graph', idx + 1, hit.score))
  }

  // Hydrate primary union (fts ∪ vec ∪ graph) and enforce uniform scope filters
  const nodeMap = new Map<string, StoredMemoryNode>()
  for (const id of [...laneScoresMap.keys()]) {
    const node = getCachedNode(id)
    if (!node || !nodePassesScope(node, opts, effectivePartitions, bankFilter)) {
      laneScoresMap.delete(id)
      rrfSumMap.delete(id)
      continue
    }
    nodeMap.set(id, node)
  }

  const unionNodes = [...nodeMap.values()]
  if (unionNodes.length === 0) return []

  // Rerank-only lane 4: Recency (strictly over fts ∪ vec ∪ graph)
  if (enabledLanes.recency) {
    const byRecency = [...unionNodes].sort(
      (a, b) => nodeTimestamp(b, nowMs) - nodeTimestamp(a, nowMs) || Number(a.id) - Number(b.id),
    )
    byRecency.forEach((node, idx) => {
      recordLaneHit(node.id, 'recency', idx + 1, nodeTimestamp(node, nowMs))
    })
  }

  // Rerank-only lane 5: Importance (strictly over fts ∪ vec ∪ graph)
  if (enabledLanes.importance) {
    const byImportance = [...unionNodes].sort(
      (a, b) => importanceScore(b) - importanceScore(a) || Number(a.id) - Number(b.id),
    )
    byImportance.forEach((node, idx) => {
      recordLaneHit(node.id, 'importance', idx + 1, importanceScore(node))
    })
  }

  // Merge missing per-lane fields if duplicate ext_key copies ever appear in candidate union
  const byExtKey = new Map<string, string>()
  for (const node of unionNodes) {
    const ext = node.ext_key?.trim()
    if (!ext) continue
    const prevId = byExtKey.get(ext)
    if (!prevId) {
      byExtKey.set(ext, node.id)
    } else {
      const a = laneScoresMap.get(prevId) ?? {}
      const b = laneScoresMap.get(node.id) ?? {}
      const merged = mergeLaneScores(a, b)
      laneScoresMap.set(prevId, merged)
      laneScoresMap.set(node.id, mergeLaneScores(b, a))
    }
  }

  const ranked: SearchResultV3[] = unionNodes.map((node) => {
    const lanes = laneScoresMap.get(node.id) ?? {}
    const matchedLanes: LaneNameV3[] = []
    if (lanes.ftsRank !== undefined) matchedLanes.push('fts')
    if (lanes.vecRank !== undefined) matchedLanes.push('vec')
    if (lanes.graphRank !== undefined) matchedLanes.push('graph')
    if (lanes.recencyRank !== undefined) matchedLanes.push('recency')
    if (lanes.importanceRank !== undefined) matchedLanes.push('importance')

    const rawRrf = (rrfSumMap.get(node.id) ?? 0) / totalLanes
    const decay = computeDecay(node, nowMs, halfLifeDays, forDedup)
    const score = rawRrf * decay

    return {
      ...node,
      score,
      raw_rrf: rawRrf,
      decay,
      bm25_rank: lanes.ftsRank ?? 0,
      validity: classifyValidity(node, nowMs),
      channel: resolveChannel(matchedLanes),
      lanes,
      matchedLanes,
    }
  })

  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      b.is_pinned - a.is_pinned ||
      nodeTimestamp(b, nowMs) - nodeTimestamp(a, nowMs) ||
      Number(a.id) - Number(b.id),
  )

  const capPerSource = opts.capPerSource && opts.capPerSource > 0 ? Math.trunc(opts.capPerSource) : 0
  if (capPerSource === 0) return ranked.slice(0, limit)

  const sourceCounts = new Map<string, number>()
  const capped: SearchResultV3[] = []
  for (const item of ranked) {
    const src = item.source || 'unknown'
    const count = sourceCounts.get(src) ?? 0
    if (count >= capPerSource) continue
    sourceCounts.set(src, count + 1)
    capped.push(item)
    if (capped.length >= limit) break
  }
  return capped
}
