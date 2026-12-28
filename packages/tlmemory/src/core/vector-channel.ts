// packages/tlmemory/src/core/vector-channel.ts
// Int8-cached vector query channel with 60s cache TTL, 5s failure cooldown,
// and clean `null` degradation on offline provider or dimension mismatch.
// Hard constraint: zero cordis / dsh-* / schemastery imports.

import { RRF_K, cosineInt8, quantizeVector } from '../vector-score.js'
import type { EmbeddingProvider } from '../vector-provider.js'
import type { VectorRow, VectorStore } from '../vector.js'

export interface VectorRankOptions {
  treeTypes?: string[]
  topK?: number
  minScore?: number
  /** Optional pre-truncation filter so out-of-scope vectors never consume topK slots. */
  filter?: (nodeId: number, treeType: string) => boolean
}

export interface VectorHit {
  nodeId: number
  score: number
  rank: number
}

export interface VectorChannelOptions {
  cacheTtlMs?: number
  cooldownMs?: number
  expectedDim?: number
  now?: () => number
}

export const ROW_CACHE_TTL_MS = 60_000
export const FAILURE_COOLDOWN_MS = 5_000

export function normalizeIfOverUnit(vec: Float32Array): Float32Array {
  let sumSq = 0
  for (let i = 0; i < vec.length; i += 1) sumSq += vec[i] * vec[i]
  const norm = Math.sqrt(sumSq)
  if (!Number.isFinite(norm) || norm <= 1.0001) return vec
  const out = new Float32Array(vec.length)
  for (let i = 0; i < vec.length; i += 1) out[i] = vec[i] / norm
  return out
}

export class VectorChannel {
  private cache: { modelId: string; rows: VectorRow[]; loadedAt: number } | null = null
  private cooldownUntil = 0
  private readonly cacheTtlMs: number
  private readonly cooldownMs: number
  private readonly expectedDim?: number
  private readonly now: () => number

  constructor(
    private readonly store: VectorStore,
    private readonly provider: EmbeddingProvider,
    options: VectorChannelOptions = {},
  ) {
    this.cacheTtlMs = options.cacheTtlMs ?? ROW_CACHE_TTL_MS
    this.cooldownMs = options.cooldownMs ?? FAILURE_COOLDOWN_MS
    this.expectedDim = options.expectedDim
    this.now = options.now ?? (() => Date.now())
  }

  /** Invalidates the cached int8 vector rows (must be called after reindex). */
  public invalidate(): void {
    this.cache = null
  }

  /** Clears the failure cooldown immediately (e.g. after explicit user retry). */
  public resetCooldown(): void {
    this.cooldownUntil = 0
  }

  public get modelId(): string {
    return this.provider.modelId
  }

  private enterCooldown(): null {
    this.cooldownUntil = this.now() + this.cooldownMs
    return null
  }

  private rows(): VectorRow[] {
    const now = this.now()
    if (
      this.cache &&
      this.cache.modelId === this.provider.modelId &&
      now - this.cache.loadedAt < this.cacheTtlMs
    ) {
      return this.cache.rows
    }
    const loaded = this.store.load(this.provider.modelId)
    this.cache = { modelId: this.provider.modelId, rows: loaded, loadedAt: now }
    return loaded
  }

  /**
   * Embeds `query` and runs brute-force int8 cosine top-k.
   * Returns `null` (never throws) when channel is offline, cooling down, empty, or dimension-mismatched.
   */
  public async rank(query: string, options: VectorRankOptions = {}): Promise<VectorHit[] | null> {
    const text = String(query ?? '').trim()
    if (!text) return []
    if (this.now() < this.cooldownUntil) return null
    if (this.provider.status().state !== 'ready') return null

    let rows: VectorRow[]
    try {
      rows = this.rows()
    } catch {
      return this.enterCooldown()
    }
    if (rows.length === 0) return null

    let vectors: Float32Array[]
    try {
      vectors = await this.provider.embed([text])
    } catch {
      return this.enterCooldown()
    }
    const first = vectors[0]
    if (!first || first.length === 0) return this.enterCooldown()

    if (this.expectedDim !== undefined && this.expectedDim > 0 && first.length !== this.expectedDim) {
      return this.enterCooldown()
    }
    if (first.length !== rows[0].dim) {
      return this.enterCooldown()
    }

    const queryVec = quantizeVector(normalizeIfOverUnit(first))
    const treeTypes = options.treeTypes && options.treeTypes.length > 0 ? new Set(options.treeTypes) : null
    const minScore = options.minScore ?? -1
    const topK = options.topK ?? 30

    const scored: Array<{ nodeId: number; score: number }> = []
    let compatibleRows = 0
    for (const row of rows) {
      if (row.vec.length !== queryVec.length) continue
      compatibleRows += 1
      if (treeTypes && !treeTypes.has(row.treeType)) continue
      if (options.filter && !options.filter(row.nodeId, row.treeType)) continue
      const score = cosineInt8(queryVec, row.vec)
      if (score < minScore) continue
      scored.push({ nodeId: row.nodeId, score })
    }
    if (compatibleRows === 0) return this.enterCooldown()

    scored.sort((a, b) => b.score - a.score || a.nodeId - b.nodeId)
    return scored.slice(0, topK).map((hit, index) => ({ ...hit, rank: index + 1 }))
  }

  /** Returns raw RRF contribution map (`nodeId -> 1 / (RRF_K + rank)`) or `null` when unavailable. */
  public async rankMap(query: string, options: VectorRankOptions = {}): Promise<Map<number, number> | null> {
    const hits = await this.rank(query, options)
    if (hits === null) return null
    const map = new Map<number, number>()
    for (const hit of hits) map.set(hit.nodeId, 1 / (RRF_K + hit.rank))
    return map
  }
}
