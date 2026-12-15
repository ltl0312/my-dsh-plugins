// packages/tlmemory/src/reindex.ts
// 向量索引的构建/增量重建。
//
// 唯一入口 `rebuildVectorIndex`，被两处调用：
//   1. `tlmemory_reindex` 工具（模型显式触发，返回人可读报表）；
//   2. tlmemory 在首次发现「提供方就绪但 node_vec 为空」时的后台补建。
//
// 增量口径：`content_hash` 变了才重算。hash 里掺了 modelId —— 换模型（bge-small
// → 别的维度/别的训练数据）必须整体失效，否则会拿新旧模型的向量混算余弦。
import { contentHashOf, embeddingText, type VectorRowInput } from './vector.js'
import type { MemoryDB } from './db.js'

export interface ReindexOptions {
  modelId: string
  dim: number
  /** 批量大小：64 是侧车单次请求的甜点（再大就顶到 4MB body 上限附近了） */
  batchSize?: number
  /** 不做 hash 比对，全部重算 */
  force?: boolean
  /** 把一段文本变成向量；由向量提供方注入（tlmemory 不 import 任何具体实现） */
  embed: (texts: string[]) => Promise<Float32Array[]>
  onProgress?: (progress: { done: number; total: number }) => void
}

export interface ReindexReport {
  /** 参与索引的叶子总数 */
  total: number
  /** 本次新算/重算的行数 */
  embedded: number
  /** hash 未变而跳过的行数 */
  skipped: number
  /** 清理掉的孤儿行（节点已删除/已折叠/不再是叶子） */
  pruned: number
  /** 清理掉的其它模型残留行 */
  droppedModels: number
  /** 失败批次数（>0 时其余批次仍然写入了） */
  failedBatches: number
  elapsedMs: number
}

const DEFAULT_BATCH_SIZE = 64

/**
 * 全量/增量重建。
 * 任何一批抛错都会被记进 `failedBatches` 并继续 —— 侧车偶发 500 不该让
 * 已经算好的 1,300 行白干；调用方根据 failedBatches 判断是否需要再跑一次。
 */
export async function rebuildVectorIndex(db: MemoryDB, options: ReindexOptions): Promise<ReindexReport> {
  const startedAt = Date.now()
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE)

  const sources = db.listLeafEmbeddingSources()
  const existing = options.force ? new Map<number, string>() : db.vectors.hashes(options.modelId)

  const pending: Array<{ source: (typeof sources)[number]; text: string; hash: string }> = []
  let skipped = 0
  for (const source of sources) {
    const text = embeddingText(source)
    if (!text) {
      skipped += 1
      continue
    }
    const hash = contentHashOf(text, options.modelId)
    if (existing.get(source.id) === hash) {
      skipped += 1
      continue
    }
    pending.push({ source, text, hash })
  }

  // 先清残留再写入：对「模型换代」和「节点被折叠」这两种最常见的脏数据，
  // 清理和重建一起做才不至于留一堆永远查不到的向量。
  const pruned = db.vectors.prune()
  const droppedModels = db.vectors.dropOtherModels(options.modelId)

  let embedded = 0
  let failedBatches = 0

  for (let start = 0; start < pending.length; start += batchSize) {
    const slice = pending.slice(start, start + batchSize)
    let vectors: Float32Array[] | null = null
    try {
      vectors = await options.embed(slice.map((item) => item.text))
    } catch {
      failedBatches += 1
      continue
    }
    if (!vectors || vectors.length !== slice.length) {
      failedBatches += 1
      continue
    }
    const badDim = vectors.find((vec) => !vec || vec.length !== options.dim)
    if (badDim) {
      // 维度不符不是「这批算坏了」，而是提供方与索引口径不一致：直接失败，
      // 让上面的工具把原因原样报给用户，而不是写进去一批永远算不对的向量。
      throw new Error(
        `vector dim mismatch: provider returned ${badDim.length}, index expects ${options.dim}`,
      )
    }

    const rows: VectorRowInput[] = slice.map((item, index) => ({
      nodeId: item.source.id,
      treeType: item.source.tree_type,
      vec: quantize(vectors![index]),
      contentHash: item.hash,
    }))
    embedded += db.vectors.write(options.modelId, options.dim, rows)
    options.onProgress?.({ done: Math.min(start + slice.length, pending.length), total: pending.length })
  }

  return {
    total: sources.length,
    embedded,
    skipped,
    pruned,
    droppedModels,
    failedBatches,
    elapsedMs: Date.now() - startedAt,
  }
}

/** 索引健康度（供 tlembed_status / tlmemory_reindex 的报表行使用） */
export interface VectorIndexStats {
  rows: number
  expected: number
  /** 覆盖率 0–1；分母是「可召回叶子数」 */
  coverage: number
  updatedAt: number
  byModel: Array<{ modelId: string; dim: number; rows: number }>
}

export function vectorIndexStats(db: MemoryDB, modelId: string): VectorIndexStats {
  const expected = db.listLeafEmbeddingSources().length
  const stats = db.vectors.stats()
  const mine = stats.byModel.find((entry) => entry.modelId === modelId)
  const rows = mine?.rows ?? 0
  return {
    rows,
    expected,
    coverage: expected === 0 ? 1 : Math.min(1, rows / expected),
    updatedAt: stats.updatedAt,
    byModel: stats.byModel,
  }
}

/** float32 → int8（延迟 import 会破坏 tree-shaking 的价值，这里直接静态引用） */
function quantize(vector: Float32Array): Int8Array {
  const out = new Int8Array(vector.length)
  for (let i = 0; i < vector.length; i += 1) {
    const scaled = Math.round(vector[i] * 127)
    out[i] = scaled > 127 ? 127 : scaled < -127 ? -127 : scaled
  }
  return out
}
