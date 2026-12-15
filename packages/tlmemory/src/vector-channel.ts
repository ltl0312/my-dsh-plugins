// packages/tlmemory/src/vector-channel.ts
// 向量通道的查询侧：查询文本 → 提供方 embedding → int8 暴力 top-k → 名次表。
//
// 全部可失败：提供方没注册、侧车降级、模型换代、表里没数据、维度不符 ——
// 任一情况都返回 `null`（= 本通道不可用），由 recall.ts 原样走 FTS。
// **禁止**把异常上抛到召回主链，也禁止返回空数组冒充「查过了但没有」。
import { RRF_K, cosineInt8, quantizeVector } from './vector-score.js'
import type { EmbeddingProvider } from './vector-provider.js'
import type { VectorRow, VectorStore } from './vector.js'

export interface VectorRankOptions {
  /** 只在这些树里取（本项目 / global） */
  treeTypes?: string[]
  /** 取前 N 名进融合 */
  topK?: number
  /** 余弦下限 */
  minScore?: number
}

export interface VectorHit {
  nodeId: number
  score: number
  rank: number
}

/** 行缓存的存活时间：1.4k 行 int8 ≈ 743KB，冷读一次 ~2ms，热缓存可以省掉 */
const ROW_CACHE_TTL_MS = 60_000

export class VectorChannel {
  private cache: { modelId: string; rows: VectorRow[]; loadedAt: number } | null = null
  /** 上次失败后的冷却截止时间：侧车崩了别每轮都去撞一次 */
  private cooldownUntil = 0

  constructor(
    private readonly store: VectorStore,
    private readonly provider: EmbeddingProvider,
  ) {}

  /** 重建索引后必须调用，否则召回还在用旧向量 */
  public invalidate(): void {
    this.cache = null
  }

  public get modelId(): string {
    return this.provider.modelId
  }

  private rows(): VectorRow[] {
    const now = Date.now()
    if (this.cache && this.cache.modelId === this.provider.modelId && now - this.cache.loadedAt < ROW_CACHE_TTL_MS) {
      return this.cache.rows
    }
    const rows = this.store.load(this.provider.modelId)
    this.cache = { modelId: this.provider.modelId, rows, loadedAt: now }
    return rows
  }

  /**
   * 查询向量化 + top-k。
   * @returns 命中列表（可能为空数组 = 确实没有语义近邻），
   *          或 `null`（= 通道不可用，调用方必须退回 FTS）。
   */
  public async rank(query: string, options: VectorRankOptions = {}): Promise<VectorHit[] | null> {
    const text = String(query ?? '').trim()
    if (!text) return []
    if (Date.now() < this.cooldownUntil) return null
    if (this.provider.status().state !== 'ready') return null

    let rows: VectorRow[]
    try {
      rows = this.rows()
    } catch {
      return null
    }
    // 表里一条都没有：不是「没命中」，是「还没建索引」—— 必须回退 FTS，
    // 否则 hybrid 模式在首次启动时会静默变成「零结果」。
    if (rows.length === 0) return null

    let vectors: Float32Array[]
    try {
      vectors = await this.provider.embed([text])
    } catch {
      // 侧车抖动/崩溃：冷却 5s，期间直接判不可用，避免每次召回都付一次超时
      this.cooldownUntil = Date.now() + 5_000
      return null
    }
    const first = vectors[0]
    if (!first || first.length === 0) return null
    // 维度不符 = 模型换了但索引没重建：宁可不用，也不能拿错维度的向量硬算
    if (first.length !== rows[0].dim) return null

    const queryVec = quantizeVector(first)
    const treeTypes = options.treeTypes && options.treeTypes.length > 0 ? new Set(options.treeTypes) : null
    const minScore = options.minScore ?? -1
    const topK = options.topK ?? 30

    const scored: Array<{ nodeId: number; score: number }> = []
    for (const row of rows) {
      if (treeTypes && !treeTypes.has(row.treeType)) continue
      const score = cosineInt8(queryVec, row.vec)
      if (score < minScore) continue
      scored.push({ nodeId: row.nodeId, score })
    }
    scored.sort((a, b) => b.score - a.score || a.nodeId - b.nodeId)
    return scored.slice(0, topK).map((hit, index) => ({ ...hit, rank: index + 1 }))
  }

  /** 查询文本的原始 RRF 贡献表（nodeId → 1/(k+rank)），供融合使用 */
  public async rankMap(query: string, options: VectorRankOptions = {}): Promise<Map<number, number> | null> {
    const hits = await this.rank(query, options)
    if (hits === null) return null
    const map = new Map<number, number>()
    for (const hit of hits) map.set(hit.nodeId, 1 / (RRF_K + hit.rank))
    return map
  }
}
