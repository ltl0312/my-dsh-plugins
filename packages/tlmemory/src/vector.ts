// packages/tlmemory/src/vector.ts
// 向量通道的持久层：`node_vec` 表 + int8 向量的读写与统计。
//
// 契约（计划书 §数据契约，硬约束）：
//   * **只增不改** —— 新表独立存在，`nodes` 表一个字段都不动；
//   * 删掉这张表 + 停掉侧车就回到引入向量之前的 FTS 行为，无残留、无迁移；
//   * `content_hash` 是增量重建的唯一依据：hash 不变就不重算 embedding。
import { createHash } from 'node:crypto'
import type { SqlDatabase } from './sqlite.js'

/** 建表语句：node_id 与 nodes.id（INTEGER AUTOINCREMENT）同型，便于 JOIN */
export const NODE_VEC_SCHEMA = `
  CREATE TABLE IF NOT EXISTS node_vec (
    node_id INTEGER PRIMARY KEY,
    tree_type TEXT NOT NULL,
    model_id TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vec BLOB NOT NULL,
    content_hash TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_node_vec_model ON node_vec(model_id, tree_type);
`

export interface VectorRow {
  nodeId: number
  treeType: string
  modelId: string
  dim: number
  vec: Int8Array
  contentHash: string
}

export interface VectorRowInput {
  nodeId: number
  treeType: string
  vec: Int8Array
  contentHash: string
}

export interface VectorStats {
  rows: number
  /** 每个模型各有多少行（正常情况下只有一个） */
  byModel: Array<{ modelId: string; dim: number; rows: number }>
  /** 上次写入时间（0 = 表里没有数据） */
  updatedAt: number
}

/** 建表（幂等）。调用点就在 MemoryDB 构造之后，失败不阻断 FTS 主链路 */
export function ensureVectorSchema(db: SqlDatabase): void {
  db.exec(NODE_VEC_SCHEMA)
}

/**
 * 参与 embedding 的文本口径：`path + name + content + keywords + tags`。
 * 只喂 content 会丢掉「标题即摘要」的树形语义（`/工程约定/pnpm依赖构建放行`
 * 的 path 本身就是最干净的检索意图），实测只喂 content 时召回明显更差。
 */
export function embeddingText(node: {
  path?: string | null
  name?: string | null
  content?: string | null
  keywords?: string | null
  tags?: string | null
}): string {
  // 只拼 name + content。这个取舍是量出来的，不是拍脑袋（scripts/goldset_probe.py，
  // 30 条 gold set × 1451 条叶子，纯向量通道 recall@5）：
  //   path+name+content+keywords+tags → 同义 6/12、字面 10/12、短词 3/6   ← 旧拼法
  //   name+content                    → 同义 7/12、字面  9/12、短词 3/6   ← 现拼法
  //   path+name（只有标题）            → 同义 2/12、字面  8/12、短词 2/6
  //   标题×3 + 正文 / 正文截断 120 字   → 同义 4/12
  // path 是父目录串（/部署运维/DNS服务/…），它把「这条记忆在哪个目录」的语义压过了
  // 「这条记忆在讲什么」；查询问的是后者。正文是真正的事实来源，必须留着。
  const parts = [node.name, node.content]
    .map((p) => String(p ?? '').trim())
    .filter(Boolean)
  return parts.join('\n')
}

/** 内容指纹：参与 embedding 的文本变了才重算，与 updated_at 无关 */
export function contentHashOf(text: string, modelId: string): string {
  return createHash('sha256').update(`${modelId}\u0000${text}`).digest('hex')
}

/** 批量 upsert（单事务）。返回写入行数 */
export function upsertVectors(
  db: SqlDatabase,
  modelId: string,
  dim: number,
  rows: ReadonlyArray<VectorRowInput>,
  now: number = Date.now(),
): number {
  if (rows.length === 0) return 0
  const stmt = db.prepare(`
    INSERT INTO node_vec (node_id, tree_type, model_id, dim, vec, content_hash, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(node_id) DO UPDATE SET
      tree_type = excluded.tree_type,
      model_id = excluded.model_id,
      dim = excluded.dim,
      vec = excluded.vec,
      content_hash = excluded.content_hash,
      updated_at = excluded.updated_at
  `)
  const write = db.transaction(() => {
    for (const row of rows) {
      stmt.run(
        row.nodeId,
        row.treeType,
        modelId,
        dim,
        new Uint8Array(row.vec.buffer, row.vec.byteOffset, row.vec.byteLength),
        row.contentHash,
        now,
      )
    }
    return rows.length
  })
  return write()
}

/** 读取某个模型的全部向量（1.4k 行的全表扫描就是本通道的「索引」） */
export function loadVectors(db: SqlDatabase, modelId: string): VectorRow[] {
  const rows = db
    .prepare('SELECT node_id, tree_type, model_id, dim, vec, content_hash FROM node_vec WHERE model_id = ?')
    .all(modelId)
  return rows.map((row) => {
    const blob = row.vec as Uint8Array
    return {
      nodeId: Number(row.node_id),
      treeType: String(row.tree_type),
      modelId: String(row.model_id),
      dim: Number(row.dim),
      vec: new Int8Array(blob.buffer, blob.byteOffset, blob.byteLength),
      contentHash: String(row.content_hash),
    }
  })
}

/** 现有 hash 索引：nodeId → contentHash，用于增量比对 */
export function loadContentHashes(db: SqlDatabase, modelId: string): Map<number, string> {
  const rows = db
    .prepare('SELECT node_id, content_hash FROM node_vec WHERE model_id = ?')
    .all(modelId)
  const map = new Map<number, string>()
  for (const row of rows) map.set(Number(row.node_id), String(row.content_hash))
  return map
}

/** 跨模型残留清理：模型换代后旧行没有任何用途，只会拖慢 top-k */
export function deleteVectorsNotInModel(db: SqlDatabase, modelId: string): number {
  return db.prepare('DELETE FROM node_vec WHERE model_id <> ?').run(modelId).changes
}

/** 清理已不存在 / 不再是叶子的节点向量（删除、合并、提升为父节点都会留下孤儿行） */
export function pruneOrphanVectors(db: SqlDatabase): number {
  return db
    .prepare(
      `DELETE FROM node_vec WHERE node_id NOT IN (SELECT id FROM nodes WHERE is_leaf = 1)`,
    )
    .run().changes
}

/**
 * 向量表的门面：把上面那些自由函数收成对象，交给 MemoryDB 持有。
 * 这样调用方只需要 `db.vectors.load(modelId)`，不必再碰 SqlDatabase ——
 * `sqlite.ts` 是唯一驱动边界，业务代码不出现裸 SQL 连接。
 */
export class VectorStore {
  constructor(private readonly db: SqlDatabase) {}

  /** 建表（幂等），MemoryDB 构造尾部调用一次即可 */
  public ensure(): void {
    ensureVectorSchema(this.db)
  }

  public stats(): VectorStats {
    return vectorStats(this.db)
  }

  public hashes(modelId: string): Map<number, string> {
    return loadContentHashes(this.db, modelId)
  }

  public load(modelId: string): VectorRow[] {
    return loadVectors(this.db, modelId)
  }

  public write(modelId: string, dim: number, rows: ReadonlyArray<VectorRowInput>): number {
    return upsertVectors(this.db, modelId, dim, rows)
  }

  public prune(): number {
    return pruneOrphanVectors(this.db)
  }

  public dropOtherModels(modelId: string): number {
    return deleteVectorsNotInModel(this.db, modelId)
  }
}

export function vectorStats(db: SqlDatabase): VectorStats {
  const total = db.prepare('SELECT COUNT(*) AS c FROM node_vec').get()
  const grouped = db
    .prepare('SELECT model_id, dim, COUNT(*) AS c FROM node_vec GROUP BY model_id, dim')
    .all()
  const latest = db.prepare('SELECT MAX(updated_at) AS t FROM node_vec').get()
  return {
    rows: Number(total?.c ?? 0),
    byModel: grouped.map((row) => ({
      modelId: String(row.model_id),
      dim: Number(row.dim),
      rows: Number(row.c),
    })),
    updatedAt: Number(latest?.t ?? 0),
  }
}
