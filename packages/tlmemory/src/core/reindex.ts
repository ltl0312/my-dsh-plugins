// packages/tlmemory/src/core/reindex.ts
// Coordinated v3 index maintenance: FTS tokenizer rebuild, L1 graph projection (excluding rp/lore),
// and incremental int8 vector embedding with `embedding_meta` tracking.
// Hard constraint: zero cordis / dsh-* / schemastery imports; node:sqlite via MemoryDB only.

import type { SqlDatabase } from '../sqlite.js'
import { contentHashOf, embeddingText, type VectorRowInput } from '../vector.js'
import { quantizeVector } from '../vector-score.js'
import type { MemoryDB } from './db.js'
import { isGraphEligibleNode, projectRecordToGraph } from './graph.js'
import { ensureFtsTokenizerCurrent, getTokenizer, rebuildFtsIndex, type Tokenizer } from './tokenizer.js'
import { normalizeIfOverUnit, type VectorChannel } from './vector-channel.js'
import { notifyVectorIndexRebuilt, type EmbeddingProvider } from './vector-provider.js'

const DEFAULT_BATCH_SIZE = 64
const VECTOR_INDEX_META_KEY = 'vector_index'

export interface ReindexV3Options {
  tokenizer?: Tokenizer
  forceFts?: boolean
  provider?: EmbeddingProvider | null
  dim?: number
  batchSize?: number
  forceVectors?: boolean
  vectorChannel?: VectorChannel | null
  onProgress?: (progress: { done: number; total: number }) => void
}

export interface VectorReindexReport {
  modelId: string
  dim: number
  total: number
  embedded: number
  skipped: number
  pruned: number
  droppedModels: number
  failedBatches: number
  error?: string
}

export interface ReindexV3Report {
  fts: { rebuilt: boolean; tokenizerId: string; indexed?: number }
  graph: { projected: number; skipped: number }
  vector: VectorReindexReport | null
  elapsedMs: number
}

function resolveRawDb(db: MemoryDB): SqlDatabase {
  return (db as unknown as { db: SqlDatabase }).db
}

function recordVectorMeta(
  db: MemoryDB,
  modelId: string,
  dim: number,
  providerId: string,
  meta: Record<string, unknown>,
): void {
  const raw = resolveRawDb(db)
  raw
    .prepare(
      `INSERT INTO embedding_meta (key, model_id, dim, provider, meta_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         model_id = excluded.model_id,
         dim = excluded.dim,
         provider = excluded.provider,
         meta_json = excluded.meta_json,
         updated_at = excluded.updated_at`,
    )
    .run(VECTOR_INDEX_META_KEY, modelId, dim, providerId, JSON.stringify(meta), Date.now())
}

/** Projects all eligible active leaf records into the derived graph (skipping `rp`/`lore`). */
export function rebuildGraphIndex(db: MemoryDB): { projected: number; skipped: number } {
  const leaves = db.listNodesFiltered({ leavesOnly: true, includeHistorical: false })
  let projected = 0
  let skipped = 0
  for (const node of leaves) {
    if (!isGraphEligibleNode(node)) {
      skipped += 1
      continue
    }
    projectRecordToGraph(db, node)
    projected += 1
  }
  return { projected, skipped }
}

/** Incrementally rebuilds `node_vec` against `provider`, degrading gracefully on errors. */
export async function rebuildVectorIndexV3(
  db: MemoryDB,
  provider: EmbeddingProvider,
  options: {
    dim?: number
    batchSize?: number
    force?: boolean
    vectorChannel?: VectorChannel | null
    onProgress?: (progress: { done: number; total: number }) => void
  } = {},
): Promise<VectorReindexReport> {
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE)
  const sources = db.listLeafEmbeddingSources()
  const modelId = provider.modelId
  const existing = options.force ? new Map<number, string>() : db.vectors.hashes(modelId)

  const pending: Array<{ source: (typeof sources)[number]; text: string; hash: string }> = []
  let skipped = 0
  for (const source of sources) {
    const text = embeddingText(source)
    if (!text) {
      skipped += 1
      continue
    }
    const hash = contentHashOf(text, modelId)
    if (existing.get(source.id) === hash) {
      skipped += 1
      continue
    }
    pending.push({ source, text, hash })
  }

  const pruned = db.vectors.prune()
  let droppedModels = 0

  let dim = options.dim ?? provider.dim
  let embedded = 0
  let failedBatches = 0
  let error: string | undefined

  for (let start = 0; start < pending.length; start += batchSize) {
    const slice = pending.slice(start, start + batchSize)
    let vectors: Float32Array[]
    try {
      vectors = await provider.embed(slice.map((item) => item.text))
    } catch (err) {
      failedBatches += 1
      error = err instanceof Error ? err.message : String(err)
      continue
    }
    if (!Array.isArray(vectors) || vectors.length !== slice.length) {
      failedBatches += 1
      error = `vector batch length mismatch: expected ${slice.length}`
      continue
    }

    const firstDim = vectors[0]?.length ?? 0
    if (firstDim === 0) {
      failedBatches += 1
      error = 'embedding provider returned empty vector'
      continue
    }
    if (dim > 0 && firstDim !== dim) {
      error = `vector dim mismatch: provider returned ${firstDim}, expected ${dim}`
      failedBatches += 1
      break
    }
    dim = firstDim

    const bad = vectors.find((vec) => !vec || vec.length !== dim)
    if (bad) {
      error = `vector dim mismatch within batch: expected ${dim}`
      failedBatches += 1
      break
    }

    const rows: VectorRowInput[] = slice.map((item, idx) => ({
      nodeId: item.source.id,
      treeType: item.source.tree_type,
      vec: quantizeVector(normalizeIfOverUnit(vectors[idx])),
      contentHash: item.hash,
    }))
    embedded += db.vectors.write(modelId, dim, rows)
    options.onProgress?.({ done: Math.min(start + slice.length, pending.length), total: pending.length })
  }

  // Defer dropping previous model vectors until the new index succeeds cleanly with verified dimensions.
  if (failedBatches === 0 && (embedded > 0 || existing.size > 0)) {
    droppedModels = db.vectors.dropOtherModels(modelId)
  }

  if (dim > 0 && failedBatches === 0) {
    recordVectorMeta(db, modelId, dim, provider.id, {
      total: sources.length,
      embedded,
      skipped,
    })
  }
  if (embedded > 0 || pruned > 0 || droppedModels > 0) {
    options.vectorChannel?.invalidate()
    notifyVectorIndexRebuilt()
  }

  return {
    modelId,
    dim,
    total: sources.length,
    embedded,
    skipped,
    pruned,
    droppedModels,
    failedBatches,
    ...(error ? { error } : {}),
  }
}

/**
 * Coordinates FTS, derived graph, and optional vector reindexing.
 * Offline or mismatched vector providers degrade gracefully without failing FTS or graph rebuilds.
 */
export async function reindexAll(db: MemoryDB, options: ReindexV3Options = {}): Promise<ReindexV3Report> {
  const startedAt = Date.now()
  const tokenizer = options.tokenizer ?? getTokenizer()

  const fts = options.forceFts
    ? { rebuilt: true, tokenizerId: tokenizer.id, indexed: rebuildFtsIndex(db, tokenizer) }
    : ensureFtsTokenizerCurrent(db, { tokenizer })

  const graph = rebuildGraphIndex(db)

  let vector: VectorReindexReport | null = null
  if (options.provider) {
    vector = await rebuildVectorIndexV3(db, options.provider, {
      dim: options.dim,
      batchSize: options.batchSize,
      force: options.forceVectors,
      vectorChannel: options.vectorChannel,
      onProgress: options.onProgress,
    })
  }

  return {
    fts,
    graph,
    vector,
    elapsedMs: Date.now() - startedAt,
  }
}
