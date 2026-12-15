// packages/tlmemory/src/vector-score.ts
// 向量通道的**纯算术**层：量化 / 反量化 / int8 余弦 / top-k / RRF。
//
// 为什么不用 sqlite-vec：本机 D 盘只剩 19G、内存 3.3GiB，而且引扩展意味着
// 每个宿主平台都要有对应二进制（Windows x64 / macOS arm64 …），一旦缺载
// 就是「加载插件即崩」。用 int8 暴力余弦在 JS 里算 1,451 × 512 维实测 2ms，
// 这个数量级根本不值得为它引入任何原生依赖。
//
// 量化口径（关键，别改）：向量入库前已经 L2 归一化，逐分量落在 [-1, 1]，
// 因此用**固定尺度** 127 量化即可 —— 不需要每行存 scale，也不需要额外的
// 反量化列，误差上限 1/254 ≈ 0.004，对 512 维余弦排序的影响远小于模型本身噪声。

/** 固定量化尺度：int8 的正半轴满量程 */
export const QUANT_SCALE = 127

/** float32 归一化向量 → int8（四舍五入，越界截断） */
export function quantizeVector(input: ArrayLike<number>): Int8Array {
  const out = new Int8Array(input.length)
  for (let i = 0; i < input.length; i += 1) {
    const scaled = Math.round(Number(input[i] ?? 0) * QUANT_SCALE)
    out[i] = scaled > 127 ? 127 : scaled < -127 ? -127 : scaled
  }
  return out
}

/** int8 → float32（除以固定尺度，回到近似的单位球面） */
export function dequantizeVector(input: Int8Array): Float32Array {
  const out = new Float32Array(input.length)
  for (let i = 0; i < input.length; i += 1) out[i] = input[i] / QUANT_SCALE
  return out
}

/**
 * 两个 int8 向量的点积（未归一化）。
 * 用 Int32 累加：512 × 127² ≈ 8.3e6，远小于 2^31，不会溢出。
 */
export function dotInt8(a: Int8Array, b: Int8Array): number {
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i += 1) sum += a[i] * b[i]
  return sum
}

/**
 * 两个 int8 量化向量的余弦相似度。
 * 两侧都已 L2 归一化并同尺度量化，所以余弦 = 点积 / SCALE²；
 * 这里仍除以各自模长做一次校正，避免某侧被手工改过尺度时静默给出 >1 的分。
 */
export function cosineInt8(a: Int8Array, b: Int8Array): number {
  const dot = dotInt8(a, b)
  if (dot === 0) return 0
  const normA = Math.sqrt(dotInt8(a, a))
  const normB = Math.sqrt(dotInt8(b, b))
  if (normA === 0 || normB === 0) return 0
  return dot / (normA * normB)
}

export interface VectorCandidate<T> {
  item: T
  vec: Int8Array
}

export interface ScoredCandidate<T> {
  item: T
  score: number
}

/**
 * 暴力 top-k：样本是「叶子数」量级（1.4k），排序成本可以忽略，
 * 因此不做任何索引结构 —— 少一层缓存就少一处一致性 bug。
 */
export function topKByCosine<T>(
  query: Int8Array,
  rows: ReadonlyArray<VectorCandidate<T>>,
  k: number,
  minScore = -1,
): ScoredCandidate<T>[] {
  const scored: ScoredCandidate<T>[] = []
  for (const row of rows) {
    const score = cosineInt8(query, row.vec)
    if (score < minScore) continue
    scored.push({ item: row.item, score })
  }
  scored.sort((a, b) => b.score - a.score)
  return k > 0 ? scored.slice(0, k) : scored
}

/** RRF 常数：60 是原论文的口径，够大以致单通道第 1 名不会碾压另一通道的第 3 名 */
export const RRF_K = 60

/** 单个名次贡献：1 / (k + rank)，rank 从 1 开始 */
export function rrfContribution(rank: number, k: number = RRF_K): number {
  return 1 / (k + Math.max(1, rank))
}

/**
 * 多通道名次融合：每个通道传入「按相关性排序好的 id 列表」，
 * 返回 id → 融合分（各通道 1/(k+rank) 之和）。仅靠名次，不混用分数量纲。
 */
export function reciprocalRankFusion(
  channels: ReadonlyArray<ReadonlyArray<string>>,
  k: number = RRF_K,
): Map<string, number> {
  const fused = new Map<string, number>()
  for (const ranking of channels) {
    for (let i = 0; i < ranking.length; i += 1) {
      const id = ranking[i]
      fused.set(id, (fused.get(id) ?? 0) + rrfContribution(i + 1, k))
    }
  }
  return fused
}

/**
 * 融合分 → 对外展示分。
 * RRF 原始值在 0.016 量级（1/61），直接展示会让用户以为「相关性 2%」；
 * 乘 1000 后双通道第 1 名 ≈ 32.8，与 FTS 单通道 bm25 分的观感同量级。
 */
export const RRF_DISPLAY_SCALE = 1000
