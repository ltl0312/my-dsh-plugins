// packages/tlmemory/src/core/pipeline/consolidator.ts
// Decoupled v3 cluster consolidation engine (zero cordis / extractor imports).
// Reuses conservative union-find clustering and strict member-ID validation from v2 consolidator.

import type { MergeCandidate, MergeRecord, MemoryDB } from '../db.js'
import { extractJsonPayload, sanitizeErrorMessage, type LlmClient, type PipelineLogger } from './llm-client.js'

export const PATH_SEGMENT_FLOOR = 0.55
export const NAME_FLOOR = 0.35
export const KEYWORD_OVERLAP_MIN = 2
export const MAX_CLUSTER_SIZE = 8
export const MAX_CLUSTERS_PER_ROUND = 8
export const MAX_SUMMARY_CHARS = 300

export interface MergeCluster {
  treeType: string
  path: string
  sources: Array<{ id: string; name: string; content: string }>
  name: string
  summary: string
  keywords: string
}

export interface ConsolidateReport {
  dryRun: boolean
  clusters: MergeCluster[]
  applied: MergeRecord[]
  skipped: Array<{ path: string; reason: string }>
  summarized: boolean
}

const CONSOLIDATE_SYSTEM_PROMPT = `You are a long-term memory consolidation editor. Summarize each cluster of same-topic memories into one concise structured summary.

Rules:
1. Use only facts present in the input entries. Do not invent or speculate; preserve conflicting facts explicitly.
2. Summary length: 40 to 300 characters (one overall conclusion followed by 2-4 key points).
3. Name: concise title (4 to 24 chars) summarizing the shared topic.
4. Output strictly a single JSON object with no markdown fences or explanation:
{"summaries":[{"cluster_id":"<input cluster_id>","name":"<title>","summary":"<summary>"}]}
5. Never merge across different cluster_id values.`

/** Character bigram Dice coefficient without substring short-circuiting. */
export function diceCoefficient(a: string, b: string): number {
  const left = String(a ?? '')
  const right = String(b ?? '')
  if (!left || !right) return 0
  if (left === right) return 1
  const grams = (value: string): string[] => {
    const out: string[] = []
    for (let i = 0; i < value.length - 1; i++) out.push(value.slice(i, i + 2))
    return out
  }
  const ga = grams(left)
  const gb = grams(right)
  if (ga.length === 0 || gb.length === 0) return 0
  const counts = new Map<string, number>()
  for (const gram of ga) counts.set(gram, (counts.get(gram) ?? 0) + 1)
  let hit = 0
  for (const gram of gb) {
    const remaining = counts.get(gram) ?? 0
    if (remaining > 0) {
      hit += 1
      counts.set(gram, remaining - 1)
    }
  }
  return (2 * hit) / (ga.length + gb.length)
}

function segmentsOf(dirPath: string): string[] {
  return String(dirPath ?? '')
    .split('/')
    .filter(Boolean)
}

/** True when two materialized paths share identical segment count and each segment Dice >= PATH_SEGMENT_FLOOR. */
export function pathsAreSimilar(a: string, b: string): boolean {
  if (a === b) return true
  const left = segmentsOf(a)
  const right = segmentsOf(b)
  if (left.length !== right.length || left.length === 0) return false
  return left.every((segment, index) => diceCoefficient(segment, right[index]!) >= PATH_SEGMENT_FLOOR)
}

function keywordSet(keywords: string): Set<string> {
  return new Set(
    String(keywords ?? '')
      .split(/\s+/)
      .map((word) => word.trim().toLowerCase())
      .filter(Boolean),
  )
}

/** Shared path prefix across a cluster's paths; falls back to the first path when disjoint. */
export function commonPathPrefix(paths: readonly string[]): string {
  if (paths.length === 0) return '/unclassified/'
  const split = paths.map(segmentsOf)
  const first = split[0]!
  const shared: string[] = []
  for (let index = 0; index < first.length; index++) {
    const segment = first[index]!
    if (split.every((segments) => segments[index] === segment)) shared.push(segment)
    else break
  }
  if (shared.length === 0) return paths[0]!.endsWith('/') ? paths[0]! : `${paths[0]!}/`
  return `/${shared.join('/')}/`
}

export interface ScopedMergeCandidate extends MergeCandidate {
  scope?: string
}

/** Conservative union-find clustering by segment-wise path similarity or (name similarity + >=2 shared keywords). */
export function clusterCandidates(
  candidates: readonly ScopedMergeCandidate[],
  limit = MAX_CLUSTERS_PER_ROUND,
): MergeCluster[] {
  const byBucket = new Map<string, { treeType: string; list: ScopedMergeCandidate[] }>()
  for (const candidate of candidates) {
    const scopeKey = String(candidate.scope ?? '').trim().toLowerCase()
    const bucketKey = `${candidate.tree_type}\u0000${scopeKey}`
    const bucket = byBucket.get(bucketKey)
    if (bucket === undefined) byBucket.set(bucketKey, { treeType: candidate.tree_type, list: [candidate] })
    else bucket.list.push(candidate)
  }

  const clusters: MergeCluster[] = []
  for (const { treeType, list } of byBucket.values()) {
    const parent = list.map((_, index) => index)
    const find = (index: number): number => {
      let cursor = index
      while (parent[cursor] !== cursor) {
        parent[cursor] = parent[parent[cursor]!]!
        cursor = parent[cursor]!
      }
      return cursor
    }
    const union = (left: number, right: number): void => {
      const a = find(left)
      const b = find(right)
      if (a !== b) parent[b] = a
    }

    for (let i = 0; i < list.length; i++) {
      const kwI = keywordSet(list[i]!.keywords)
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]!
        const b = list[j]!
        if (pathsAreSimilar(a.path, b.path)) {
          union(i, j)
          continue
        }
        const shared = [...keywordSet(b.keywords)].filter((word) => kwI.has(word)).length
        if (shared >= KEYWORD_OVERLAP_MIN && diceCoefficient(a.name, b.name) >= NAME_FLOOR) union(i, j)
      }
    }

    const groups = new Map<number, MergeCandidate[]>()
    for (let i = 0; i < list.length; i++) {
      const root = find(i)
      const group = groups.get(root)
      if (group === undefined) groups.set(root, [list[i]!])
      else group.push(list[i]!)
    }

    for (const members of groups.values()) {
      if (members.length < 2) continue
      const trimmed = members.slice(0, MAX_CLUSTER_SIZE)
      clusters.push({
        treeType,
        path: commonPathPrefix(trimmed.map((member) => member.path)),
        sources: trimmed.map((member) => ({ id: member.id, name: member.name, content: member.content })),
        name: '',
        summary: '',
        keywords: [...new Set(trimmed.flatMap((member) => [...keywordSet(member.keywords)]))].join(' '),
      })
    }
  }

  clusters.sort((a, b) => b.sources.length - a.sources.length || a.path.localeCompare(b.path))
  return clusters.slice(0, Math.max(1, Math.trunc(limit)))
}

/** Deterministic key matching dry-run and execution clusters identically. */
export function clusterKey(cluster: MergeCluster): string {
  const ids = cluster.sources.map((source) => source.id).sort((a, b) => Number(a) - Number(b))
  return `${cluster.treeType}|${cluster.path}|${ids.join(',')}`
}

/**
 * Parses LLM summary JSON, rejecting unknown cluster_ids or out-of-set source_ids.
 */
export function parseSummaryResponse(
  raw: string,
  clusters: readonly MergeCluster[],
): Map<string, { name: string; summary: string }> | null {
  const valid = new Map<string, Set<string>>()
  for (const cluster of clusters) {
    valid.set(clusterKey(cluster), new Set(cluster.sources.map((source) => source.id)))
  }

  try {
    const parsed: unknown = JSON.parse(extractJsonPayload(raw))
    const summaries = (parsed as { summaries?: unknown })?.summaries
    if (!Array.isArray(summaries)) return null
    const out = new Map<string, { name: string; summary: string }>()
    for (const entry of summaries) {
      const item = entry as { cluster_id?: unknown; name?: unknown; summary?: unknown; source_ids?: unknown }
      const key = typeof item.cluster_id === 'string' ? item.cluster_id : ''
      const allowed = valid.get(key)
      if (allowed === undefined) continue
      if (Array.isArray(item.source_ids)) {
        const returned = item.source_ids.map((id) => String(id))
        if (returned.length !== allowed.size || returned.some((id) => !allowed.has(id))) continue
      }
      const summary = String(item.summary ?? '').trim().slice(0, MAX_SUMMARY_CHARS)
      if (summary.length < 12) continue
      const name = String(item.name ?? '').trim().slice(0, 40)
      out.set(key, { name, summary })
    }
    return out.size > 0 ? out : null
  } catch {
    return null
  }
}

export interface ConsolidatorV3Options {
  enabled?: () => boolean
  limit?: number
  logger?: PipelineLogger
}

export class MemoryConsolidatorV3 {
  constructor(
    private readonly llm: Pick<LlmClient, 'complete'> | null,
    private readonly db: MemoryDB,
    private readonly options: ConsolidatorV3Options = {},
  ) {}

  private enabledNow(): boolean {
    return this.options.enabled === undefined ? true : this.options.enabled() !== false
  }

  public async consolidate(
    options: { dryRun?: boolean; limit?: number; bankId?: string; excludeRpLore?: boolean } = {},
  ): Promise<ConsolidateReport> {
    const dryRun = options.dryRun === true
    const limit = Math.max(1, Math.trunc(options.limit ?? this.options.limit ?? MAX_CLUSTERS_PER_ROUND))
    const excludeRpLore = options.excludeRpLore !== false

    const rawCandidates = this.db.listMergeCandidates()
    const candidates: ScopedMergeCandidate[] = []
    for (const c of rawCandidates) {
      if (options.bankId && c.tree_type !== options.bankId) continue
      const node = this.db.getNode(c.id)
      if (!node) continue
      const scope = String(node.scope ?? '').trim().toLowerCase()
      if (excludeRpLore) {
        const seg = segmentsOf(c.path)[0]?.toLowerCase()
        if (scope === 'rp' || scope === 'lore' || seg === 'rp' || seg === 'lore') continue
      }
      candidates.push({ ...c, scope })
    }

    const clusters = clusterCandidates(candidates, limit)
    const report: ConsolidateReport = { dryRun, clusters, applied: [], skipped: [], summarized: false }
    if (clusters.length === 0) return report
    if (!dryRun && !this.enabledNow()) {
      report.skipped.push({ path: '*', reason: 'auto-merge disabled' })
      return report
    }

    const summaries = await this.summarize(clusters, options.bankId)
    report.summarized = summaries !== null
    if (summaries === null) {
      report.skipped.push({ path: '*', reason: 'LLM unavailable or returned invalid summary JSON' })
      return report
    }

    for (const cluster of clusters) {
      const picked = summaries.get(clusterKey(cluster))
      if (picked === undefined) {
        report.skipped.push({ path: cluster.path, reason: 'missing summary for cluster' })
        continue
      }
      cluster.name = picked.name
      cluster.summary = picked.summary
    }
    if (dryRun) return report

    for (const cluster of clusters) {
      if (!cluster.summary) continue
      const record = this.db.applyMerge({
        treeType: cluster.treeType,
        path: cluster.path,
        name: cluster.name || 'Merged Summary',
        summary: cluster.summary,
        keywords: cluster.keywords,
        sourceIds: cluster.sources.map((source) => source.id),
        reinforceCount: cluster.sources.length,
      })
      if (record === null) {
        report.skipped.push({ path: cluster.path, reason: 'merge validation failed (node state changed)' })
        continue
      }
      report.applied.push(record)
      this.options.logger?.info?.(
        `[tlmemory] consolidated [${cluster.treeType}] ${cluster.path}${cluster.name} <- ${record.sourceIds.length} nodes`,
      )
    }
    return report
  }

  public revert(mergeId: number): { restored: number; removedSummary: boolean } | null {
    return this.db.revertMerge(mergeId)
  }

  private async summarize(
    clusters: readonly MergeCluster[],
    bankId?: string,
  ): Promise<Map<string, { name: string; summary: string }> | null> {
    if (!this.llm) return null
    const payload = clusters.map((cluster) => ({
      cluster_id: clusterKey(cluster),
      path: cluster.path,
      items: cluster.sources.map((source) => ({ id: source.id, name: source.name, content: source.content })),
    }))
    try {
      const res = await this.llm.complete({
        layer: 'consolidate',
        system: CONSOLIDATE_SYSTEM_PROMPT,
        prompt: JSON.stringify({ clusters: payload }),
        temperature: 0.1,
        bankId,
      })
      return parseSummaryResponse(res.text, clusters)
    } catch (err) {
      this.options.logger?.warn?.(`[tlmemory] consolidation LLM failed: ${sanitizeErrorMessage(err)}`)
      return null
    }
  }
}
