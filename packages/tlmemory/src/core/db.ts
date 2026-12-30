// packages/tlmemory/src/core/db.ts
// Schema v3 SQLite storage engine (Materialized Path + FTS5 Trigram + pages/graph/ingest/cost tables).
// Hard constraint: zero cordis / dsh-* / schemastery imports; sole SQLite driver boundary is ../sqlite.js.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { derivePartition, isPartition, normalizeCharId, type MemoryPartition } from '../partition.js'
import { openDatabase, type SqlDatabase } from '../sqlite.js'
import type { ProjectSummary, SearchOptions } from '../types.js'
import { VectorStore } from '../vector.js'
import { buildSyntheticPath, disambiguateName, SEGMENT_WHITELIST } from './scope.js'
import {
  familyOfType,
  type FactKind,
  type MemoryFamily,
  type MemoryNodeV3,
  type MemoryStatusV3,
  type MemoryVisibility,
  type PageRecord,
  type ValidityAxis,
} from './types.js'

const ACTIVE_SEARCH_SQL = "n.status NOT IN ('pending', 'merged', 'superseded', 'retired')"
const HISTORICAL_STATUSES = new Set<string>(['retired', 'superseded', 'merged'])
const REINFORCE_WEIGHT = 0.1
const REINFORCE_SCORE_CAP = 10
const LIKE_FALLBACK_SCORE = 1

export interface StoredMemoryNode extends MemoryNodeV3 {
  scene_name?: string | null
  applicability?: string | null
  branch?: string | null
  persistence?: string | null
  valid_to?: number | null
}

export interface SearchResultV3 extends StoredMemoryNode {
  score: number
  bm25_rank: number
}

export interface MergeCandidate {
  id: string
  tree_type: string
  path: string
  name: string
  content: string
  keywords: string
}

export interface MergeRecord {
  mergeId: number
  summaryNodeId: string
  sourceIds: string[]
  summary: string
}

export interface ProjectMaintenance {
  purgedScopes: string[]
  renamed: Array<{ scope: string; from: string; to: string }>
}

export interface OrphanMergeOptions {
  keepScope?: string | null
  fallbackScope?: string | null
  isScopeAllowed?: ((scope: string) => boolean) | null
  titleToScope?: ReadonlyMap<string, string> | null
}

export interface OrphanMergeResult {
  from: string
  to: string
  movedNodes: number
  mergedLeaves: number
}

export interface ProjectPruneOptions {
  keepScope?: string | null
  isScopeAllowed?: ((scope: string) => boolean) | null
  workspaceTitles?: Iterable<string> | null
}

export interface UpsertByExtKeyInput {
  extKey: string
  treeType?: string
  bankId?: string
  visibility?: MemoryVisibility
  family?: MemoryFamily
  scope?: MemoryPartition
  charId?: string
  memType?: string
  factKind?: FactKind
  priority?: number
  sceneName?: string
  path?: string | string[]
  name: string
  content: string
  keywords?: string[] | string
  tags?: string[] | string
  pinned?: boolean
  source?: string
  status?: MemoryStatusV3
  workspaceId?: string | null
  repoKey?: string | null
  applicability?: string | null
  harness?: string | null
  branch?: string | null
  sessionId?: string | null
  contentHash?: string | null
  validFrom?: number | null
  validTo?: number | null
  persistence?: string | null
  metadata?: Record<string, unknown> | null
}

export interface ListNodesFilter {
  visibility?: MemoryVisibility
  family?: MemoryFamily
  partitions?: string[]
  charId?: string
  harness?: string
  status?: MemoryStatusV3 | MemoryStatusV3[]
  bankId?: string
  includeHistorical?: boolean
  leavesOnly?: boolean
  limit?: number
  offset?: number
}

export interface UpsertPageInput {
  id?: string
  bank_id: string
  scope: MemoryPartition
  family: MemoryFamily
  char_id?: string
  slug: string
  title: string
  kind?: PageRecord['kind']
  body?: string
  source_node_ids?: string[]
  tags?: string[]
  version?: number
  stale?: boolean
}

export interface ListPagesFilter {
  bankId?: string
  visibility?: MemoryVisibility
  scope?: MemoryPartition
  partitions?: MemoryPartition[]
  family?: MemoryFamily
  charId?: string
  kind?: string
  stale?: boolean
  limit?: number
}

export interface TokenCostEntry {
  ts?: number
  kind: string
  model?: string | null
  provider?: string | null
  harness?: string | null
  bankId?: string | null
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  costUsd?: number
}

export interface CostBucket {
  calls: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd: number
}

export interface CostSummary {
  totalCalls: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd: number
  byKind: Record<string, CostBucket>
  byModel: Record<string, CostBucket>
}

export interface IngestDocRecord {
  doc_id: string
  bank_id: string
  source: string | null
  title: string | null
  path: string | null
  content_hash: string | null
  status: string
  chunk_count: number
  metadata: Record<string, unknown>
  ingested_at: number
  updated_at: number
}

export interface UpsertIngestDocInput {
  doc_id: string
  bank_id?: string
  source?: string | null
  title?: string | null
  path?: string | null
  content_hash?: string | null
  status?: string
  chunk_count?: number
  metadata?: Record<string, unknown> | null
  ingested_at?: number
}

const V3_NODE_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['ext_key', 'TEXT'],
  ['visibility', "TEXT NOT NULL DEFAULT 'workspace'"],
  ['family', "TEXT NOT NULL DEFAULT 'work'"],
  ['mem_type', 'TEXT'],
  ['fact_kind', 'TEXT'],
  ['priority', 'INTEGER NOT NULL DEFAULT 0'],
  ['scene_name', 'TEXT'],
  ['workspace_id', 'TEXT'],
  ['repo_key', 'TEXT'],
  ['applicability', 'TEXT'],
  ['harness', 'TEXT'],
  ['branch', 'TEXT'],
  ['session_id', 'TEXT'],
  ['content_hash', 'TEXT'],
  ['valid_from', 'INTEGER'],
  ['valid_to', 'INTEGER'],
  ['persistence', 'TEXT'],
  ['metadata_json', 'TEXT'],
] as const

const V3_AUX_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS embedding_meta (
    key TEXT PRIMARY KEY,
    model_id TEXT,
    dim INTEGER,
    provider TEXT,
    meta_json TEXT,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pages (
    id TEXT PRIMARY KEY,
    bank_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    family TEXT NOT NULL,
    char_id TEXT NOT NULL DEFAULT '',
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'topic',
    body TEXT NOT NULL DEFAULT '',
    source_node_ids TEXT NOT NULL DEFAULT '[]',
    tags TEXT NOT NULL DEFAULT '[]',
    version INTEGER NOT NULL DEFAULT 1,
    stale INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (bank_id, slug)
  );
  CREATE INDEX IF NOT EXISTS idx_pages_lookup ON pages(bank_id, scope, family, char_id);
  CREATE INDEX IF NOT EXISTS idx_pages_slug ON pages(slug);

  CREATE TABLE IF NOT EXISTS graph_nodes (
    id TEXT PRIMARY KEY,
    bank_id TEXT NOT NULL DEFAULT 'global',
    scope TEXT NOT NULL DEFAULT 'work',
    family TEXT NOT NULL DEFAULT 'work',
    char_id TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'entity',
    name TEXT NOT NULL,
    norm_name TEXT NOT NULL,
    summary TEXT,
    props_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (bank_id, kind, norm_name)
  );
  CREATE INDEX IF NOT EXISTS idx_graph_nodes_bank ON graph_nodes(bank_id, scope, family);

  CREATE TABLE IF NOT EXISTS graph_edges (
    id TEXT PRIMARY KEY,
    bank_id TEXT NOT NULL DEFAULT 'global',
    src_id TEXT NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
    dst_id TEXT NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
    relation TEXT NOT NULL,
    weight REAL NOT NULL DEFAULT 1.0,
    source_node_id INTEGER REFERENCES nodes(id) ON DELETE SET NULL,
    props_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (bank_id, src_id, dst_id, relation)
  );
  CREATE INDEX IF NOT EXISTS idx_graph_edges_src ON graph_edges(src_id);
  CREATE INDEX IF NOT EXISTS idx_graph_edges_dst ON graph_edges(dst_id);

  CREATE TABLE IF NOT EXISTS graph_concepts (
    id TEXT PRIMARY KEY,
    bank_id TEXT NOT NULL DEFAULT 'global',
    name TEXT NOT NULL,
    norm_name TEXT NOT NULL,
    description TEXT,
    node_ids_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    UNIQUE (bank_id, norm_name)
  );

  CREATE TABLE IF NOT EXISTS graph_projected_records (
    node_id INTEGER PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
    bank_id TEXT NOT NULL DEFAULT 'global',
    content_hash TEXT,
    projected_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS graph_projection_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bank_id TEXT NOT NULL DEFAULT 'global',
    node_id INTEGER,
    kind TEXT NOT NULL DEFAULT 'project',
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_graph_jobs_status ON graph_projection_jobs(status, created_at);

  CREATE TABLE IF NOT EXISTS ingest_docs (
    doc_id TEXT PRIMARY KEY,
    bank_id TEXT NOT NULL DEFAULT 'global',
    source TEXT,
    title TEXT,
    path TEXT,
    content_hash TEXT,
    status TEXT NOT NULL DEFAULT 'ingested',
    chunk_count INTEGER NOT NULL DEFAULT 0,
    metadata_json TEXT,
    ingested_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ingest_docs_hash ON ingest_docs(content_hash);

  CREATE TABLE IF NOT EXISTS l1_receipts (
    receipt_id TEXT PRIMARY KEY,
    harness TEXT,
    session_id TEXT,
    bank_id TEXT,
    turn_key TEXT,
    payload_hash TEXT,
    status TEXT NOT NULL DEFAULT 'accepted',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_l1_receipts_session ON l1_receipts(harness, session_id);

  CREATE TABLE IF NOT EXISTS conflict_pending (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bank_id TEXT NOT NULL DEFAULT 'global',
    existing_node_id INTEGER REFERENCES nodes(id) ON DELETE SET NULL,
    candidate_ext_key TEXT,
    candidate_json TEXT NOT NULL,
    reason TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_conflict_pending_status ON conflict_pending(status, created_at);

  CREATE TABLE IF NOT EXISTS conflict_rejected (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bank_id TEXT NOT NULL DEFAULT 'global',
    existing_node_id INTEGER REFERENCES nodes(id) ON DELETE SET NULL,
    candidate_hash TEXT,
    candidate_json TEXT NOT NULL,
    reason TEXT,
    rejected_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_conflict_rejected_hash ON conflict_rejected(candidate_hash);

  CREATE TABLE IF NOT EXISTS token_cost (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    model TEXT,
    provider TEXT,
    harness TEXT,
    bank_id TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_token_cost_ts ON token_cost(ts);
  CREATE INDEX IF NOT EXISTS idx_token_cost_kind ON token_cost(kind, ts);
`

const V3_FTS_TRIGGERS_SQL = `
  DROP TRIGGER IF EXISTS trg_nodes_ai;
  DROP TRIGGER IF EXISTS trg_nodes_ad;
  DROP TRIGGER IF EXISTS trg_nodes_au;

  CREATE TRIGGER trg_nodes_ai AFTER INSERT ON nodes
  WHEN new.status NOT IN ('retired', 'superseded', 'merged')
  BEGIN
    INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords, tags)
    VALUES (new.id, new.tree_type, new.path, new.name, new.content, new.keywords, COALESCE(new.tags, ''));
  END;

  CREATE TRIGGER trg_nodes_ad AFTER DELETE ON nodes BEGIN
    DELETE FROM memory_fts WHERE rowid = old.id;
  END;

  CREATE TRIGGER trg_nodes_au AFTER UPDATE ON nodes BEGIN
    DELETE FROM memory_fts WHERE rowid = old.id;
    INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords, tags)
    SELECT new.id, new.tree_type, new.path, new.name, new.content, new.keywords, COALESCE(new.tags, '')
    WHERE new.status NOT IN ('retired', 'superseded', 'merged');
  END;
`

export function normalizedContentHash(text: string): string {
  const normalized = String(text ?? '')
    .normalize('NFKC')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
  return crypto.createHash('sha256').update(normalized).digest('hex')
}

export function sanitizeSegment(seg: unknown): string {
  return String(seg ?? '').replace(SEGMENT_WHITELIST, '').trim()
}

function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, (m) => `\\${m}`)
}

function sanitizeManualName(input: unknown): string {
  return String(input ?? '')
    .replace(/[\u0000-\u001f\u007f/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
}

function parsePathSegments(input: unknown): string[] {
  const raw = Array.isArray(input) ? input.map(String).join('/') : String(input ?? '')
  return raw
    .split('/')
    .map((seg) => sanitizeManualName(seg))
    .filter(Boolean)
}

function normalizeTreePath(input: unknown): string {
  const segments = parsePathSegments(input)
  return segments.length > 0 ? `/${segments.join('/')}/` : '/未分类/'
}

function scopeTag(scope: string): string {
  const hashStyle = /^repo:([0-9a-fA-F]{6,})$/.exec(scope)
  if (hashStyle) return hashStyle[1].slice(0, 6).toLowerCase()
  return crypto.createHash('sha256').update(scope).digest('hex').slice(0, 6)
}

function segmentDice(left: string, right: string): number {
  const a = left.trim().toLowerCase()
  const b = right.trim().toLowerCase()
  if (!a || !b) return 0
  if (a === b) return 1
  const grams = (text: string): Map<string, number> => {
    const out = new Map<string, number>()
    for (let i = 0; i < text.length - 1; i++) {
      const gram = text.slice(i, i + 2)
      out.set(gram, (out.get(gram) ?? 0) + 1)
    }
    return out
  }
  const ga = grams(a)
  const gb = grams(b)
  let overlap = 0
  for (const [gram, count] of ga) overlap += Math.min(count, gb.get(gram) ?? 0)
  const total = Math.max(1, a.length - 1) + Math.max(1, b.length - 1)
  return (2 * overlap) / total
}

function splitQueryTerms(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (term: string): void => {
    const clean = term.trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  for (const seg of text.split(/[^\p{L}\p{N}_]+/u)) {
    if (!seg) continue
    const chars = [...seg]
    if (chars.length <= 6) {
      push(seg)
      continue
    }
    for (let i = 0; i + 4 <= chars.length && out.length < 8; i += 3) {
      push(chars.slice(i, i + 4).join(''))
    }
  }
  return out.slice(0, 8)
}

function appendPartitionFilter(
  where: string[],
  params: unknown[],
  partitions?: string[],
  charId?: string,
): void {
  if (Array.isArray(partitions) && partitions.length > 0) {
    where.push(`n.scope IN (${partitions.map(() => '?').join(', ')})`)
    params.push(...partitions)
  }
  if (charId) {
    where.push("(n.char_id = ? OR n.char_id = '')")
    params.push(charId)
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    /* ignore malformed json */
  }
  return {}
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed.map((v) => String(v))
  } catch {
    /* ignore malformed json */
  }
  return []
}

function validityOfStatus(status: string): ValidityAxis {
  if (status === 'retired') return 'retired'
  if (status === 'superseded') return 'superseded'
  return 'current'
}

export class MemoryDB {
  private db: SqlDatabase
  public readonly vectors: VectorStore

  constructor(dbPath?: string) {
    const resolvedPath = dbPath === ':memory:' ? ':memory:' : dbPath ?? path.join(os.homedir(), '.dsh', 'tlmemory.db')
    if (resolvedPath !== ':memory:') {
      fs.mkdirSync(path.dirname(resolvedPath), { recursive: true })
    }
    this.db = openDatabase(resolvedPath)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('wal_autocheckpoint = 256')
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('busy_timeout = 5000')
    this.db.pragma('synchronous = NORMAL')
    this.migrate()
    this.vectors = new VectorStore(this.db)
    try {
      this.vectors.ensure()
    } catch {
      /* vector store stays optional */
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS nodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tree_type TEXT NOT NULL,
        parent_id INTEGER REFERENCES nodes(id),
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        is_leaf INTEGER NOT NULL DEFAULT 0,
        content TEXT,
        keywords TEXT,
        reinforce_count INTEGER NOT NULL DEFAULT 1,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'manual',
        status TEXT NOT NULL DEFAULT 'confirmed',
        last_injected_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (tree_type, path, name)
      );
      CREATE INDEX IF NOT EXISTS idx_nodes_tree_path ON nodes(tree_type, path);

      CREATE TABLE IF NOT EXISTS projects (
        scope TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root TEXT,
        is_manual INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS merges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tree_type TEXT NOT NULL,
        summary_node_id INTEGER NOT NULL,
        source_ids TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        reverted_at INTEGER
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        tree_type, path, name, content, keywords, tags,
        tokenize = 'trigram'
      );
    `)

    const columns = new Set(
      (this.db.pragma('table_info(nodes)') as Array<{ name: string }>).map((c) => c.name),
    )

    // v1 -> v2 additive guards
    if (!columns.has('source')) this.db.exec("ALTER TABLE nodes ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'")
    if (!columns.has('status')) this.db.exec("ALTER TABLE nodes ADD COLUMN status TEXT NOT NULL DEFAULT 'confirmed'")
    if (!columns.has('last_injected_at')) {
      this.db.exec('ALTER TABLE nodes ADD COLUMN last_injected_at INTEGER NOT NULL DEFAULT 0')
    }
    if (!columns.has('merged_into')) this.db.exec('ALTER TABLE nodes ADD COLUMN merged_into INTEGER')
    if (!columns.has('scope')) this.db.exec("ALTER TABLE nodes ADD COLUMN scope TEXT NOT NULL DEFAULT ''")
    if (!columns.has('char_id')) this.db.exec("ALTER TABLE nodes ADD COLUMN char_id TEXT NOT NULL DEFAULT ''")
    if (!columns.has('tags')) this.db.exec('ALTER TABLE nodes ADD COLUMN tags TEXT')

    // v2 -> v3 additive guards (partial upgrades self-heal column by column)
    const addedVisibility = !columns.has('visibility')
    const addedFamily = !columns.has('family')
    for (const [col, def] of V3_NODE_COLUMNS) {
      if (!columns.has(col)) {
        this.db.exec(`ALTER TABLE nodes ADD COLUMN ${col} ${def}`)
      }
    }

    // Backfill v2 partition columns where empty (idempotent)
    const pendingScope = this.db.prepare("SELECT COUNT(*) AS n FROM nodes WHERE scope = ''").get() as
      | { n: number }
      | undefined
    if (Number(pendingScope?.n ?? 0) > 0) {
      this.withTransaction(() => {
        const rows = this.db
          .prepare("SELECT id, tree_type, path, name, keywords, tags FROM nodes WHERE scope = ''")
          .all()
        const update = this.db.prepare(
          "UPDATE nodes SET scope = ?, char_id = ?, tags = COALESCE(NULLIF(tags, ''), keywords, '') WHERE id = ?",
        )
        for (const row of rows) {
          const identity = derivePartition({
            treeType: String(row.tree_type ?? ''),
            dirPath: String(row.path ?? ''),
            name: String(row.name ?? ''),
          })
          update.run(identity.scope, identity.charId, Number(row.id))
        }
      })
    }

    // Backfill v3 visibility and family without clobbering explicit overrides on subsequent opens
    if (addedVisibility) {
      this.db.exec(
        "UPDATE nodes SET visibility = CASE WHEN tree_type = 'global' THEN 'global' ELSE 'workspace' END",
      )
    } else {
      this.db.exec(
        "UPDATE nodes SET visibility = CASE WHEN tree_type = 'global' THEN 'global' ELSE 'workspace' END WHERE visibility IS NULL OR visibility = ''",
      )
    }
    if (addedFamily) {
      this.db.exec("UPDATE nodes SET family = CASE WHEN scope = 'work' THEN 'work' ELSE 'chat' END")
    } else {
      this.db.exec(
        "UPDATE nodes SET family = CASE WHEN scope = 'work' THEN 'work' ELSE 'chat' END WHERE family IS NULL OR family = ''",
      )
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_nodes_merged_into ON nodes(merged_into);
      CREATE INDEX IF NOT EXISTS idx_nodes_partition ON nodes(scope, char_id);
      CREATE INDEX IF NOT EXISTS idx_nodes_pinned ON nodes(scope, char_id, is_pinned);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_ext_key ON nodes(ext_key) WHERE ext_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_nodes_content_hash ON nodes(content_hash) WHERE content_hash IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_nodes_visibility_family ON nodes(visibility, family, status);
    `)

    // Ensure v3 auxiliary tables
    this.db.exec(V3_AUX_TABLES_SQL)

    // Upgrade FTS table (after backfills so old triggers never break) and v3 status-aware triggers
    const ftsColumns = (this.db.pragma('table_info(memory_fts)') as Array<{ name: string }>).map((c) => c.name)
    if (!ftsColumns.includes('tags')) {
      this.db.exec(`
        DROP TRIGGER IF EXISTS trg_nodes_ai;
        DROP TRIGGER IF EXISTS trg_nodes_ad;
        DROP TRIGGER IF EXISTS trg_nodes_au;
        DROP TABLE IF EXISTS memory_fts;

        CREATE VIRTUAL TABLE memory_fts USING fts5(
          tree_type, path, name, content, keywords, tags,
          tokenize = 'trigram'
        );

        INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords, tags)
        SELECT id, tree_type, path, name, content, keywords, COALESCE(tags, '')
        FROM nodes
        WHERE status NOT IN ('retired', 'superseded', 'merged');
      `)
      this.db.exec(V3_FTS_TRIGGERS_SQL)
    } else {
      const triggers = this.db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('trg_nodes_ai', 'trg_nodes_au')")
        .all() as Array<{ name: string; sql: string | null }>
      const aiSql = triggers.find((t) => t.name === 'trg_nodes_ai')?.sql ?? ''
      const auSql = triggers.find((t) => t.name === 'trg_nodes_au')?.sql ?? ''
      if (!aiSql.includes("'retired'") || !auSql.includes("'retired'")) {
        this.db.exec(V3_FTS_TRIGGERS_SQL)
        this.db.exec(
          "DELETE FROM memory_fts WHERE rowid IN (SELECT id FROM nodes WHERE status IN ('retired', 'superseded', 'merged'))",
        )
      }
    }

    this.setMeta('schema_version', '3')
  }

  private withTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)()
  }

  public transaction<T>(fn: () => T): T {
    return this.withTransaction(fn)
  }

  /**
   * Updates optional v3 metadata columns on an existing node without altering its manual name/path.
   * Returns the updated node, or `null` when `id` does not exist.
   */
  public applyNodeV3Fields(
    id: string | number,
    patch: {
      visibility?: MemoryVisibility
      family?: MemoryFamily
      scope?: MemoryPartition
      charId?: string
      memType?: string
      factKind?: FactKind
      tags?: string[] | string
      pinned?: boolean
      source?: string
      status?: MemoryStatusV3
      harness?: string
      sessionId?: string
      metadata?: Record<string, unknown> | null
    },
  ): StoredMemoryNode | null {
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return null
    return this.withTransaction(() => {
      const sets: string[] = []
      const params: unknown[] = []
      if (patch.visibility !== undefined) {
        sets.push('visibility = ?')
        params.push(patch.visibility)
      }
      if (patch.family !== undefined) {
        sets.push('family = ?')
        params.push(patch.family)
      }
      if (patch.scope !== undefined && isPartition(patch.scope)) {
        sets.push('scope = ?')
        params.push(patch.scope)
      }
      if (patch.charId !== undefined) {
        sets.push('char_id = ?')
        params.push(normalizeCharId(patch.charId))
      }
      if (patch.memType !== undefined) {
        sets.push('mem_type = ?')
        params.push(String(patch.memType).trim() || null)
      }
      if (patch.factKind !== undefined) {
        sets.push('fact_kind = ?')
        params.push(patch.factKind)
      }
      if (patch.tags !== undefined) {
        sets.push('tags = ?')
        params.push(this.normalizeTags(patch.tags, ''))
      }
      if (patch.pinned !== undefined) {
        sets.push('is_pinned = ?')
        params.push(patch.pinned ? 1 : 0)
      }
      if (patch.source !== undefined) {
        const src = String(patch.source).trim()
        if (src) {
          sets.push('source = ?')
          params.push(src)
        }
      }
      if (patch.status !== undefined) {
        sets.push('status = ?')
        params.push(patch.status)
      }
      if (patch.harness !== undefined) {
        sets.push('harness = ?')
        params.push(String(patch.harness).trim() || null)
      }
      if (patch.sessionId !== undefined) {
        sets.push('session_id = ?')
        params.push(String(patch.sessionId).trim() || null)
      }
      if (patch.metadata !== undefined) {
        sets.push('metadata_json = ?')
        params.push(patch.metadata === null ? null : JSON.stringify(patch.metadata))
      }
      if (sets.length > 0) {
        sets.push('updated_at = ?')
        params.push(Date.now())
        params.push(numericId)
        this.db.prepare(`UPDATE nodes SET ${sets.join(', ')} WHERE id = ?`).run(...params)
      }
      const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(numericId)
      return row ? this.rowToNode(row) : null
    })
  }

  public contentHashOf(text: string): string {
    return normalizedContentHash(text)
  }

  public getMeta(key: string): string | null {
    const cleanKey = String(key ?? '').trim()
    if (!cleanKey) return null
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(cleanKey) as
      | { value: string }
      | undefined
    return row ? String(row.value) : null
  }

  public setMeta(key: string, value: string): void {
    const cleanKey = String(key ?? '').trim()
    if (!cleanKey) throw new Error('meta key must not be empty')
    const now = Date.now()
    this.db
      .prepare(`
        INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `)
      .run(cleanKey, String(value ?? ''), now)
  }

  public upsertByExtKey(input: UpsertByExtKeyInput): StoredMemoryNode {
    const extKey = String(input.extKey ?? '').trim()
    if (!extKey) throw new Error('extKey must not be empty')

    const memType = input.memType?.trim() || undefined
    const explicitScope = input.scope && isPartition(input.scope) ? input.scope : undefined
    const family: MemoryFamily =
      input.family ??
      (memType ? familyOfType(memType) : explicitScope === 'work' ? 'work' : explicitScope ? 'chat' : 'work')

    const treeType =
      String(input.treeType ?? input.bankId ?? '').trim() ||
      (input.visibility === 'global' ? 'global' : String(input.repoKey ?? '').trim() || 'global')
    const visibility: MemoryVisibility = input.visibility ?? (treeType === 'global' ? 'global' : 'workspace')
    const sceneName = input.sceneName?.trim() || 'general'
    const cleanCharId = normalizeCharId(input.charId)

    let dirPath: string
    if (input.path !== undefined) {
      const rawSegs = Array.isArray(input.path) ? input.path : String(input.path).split('/')
      const segs = rawSegs.map(sanitizeSegment).filter(Boolean)
      dirPath = segs.length > 0 ? `/${segs.join('/')}/` : '/unclassified/'
    } else if (explicitScope === 'rp' || explicitScope === 'lore') {
      const seg2 = sanitizeSegment(cleanCharId || sceneName) || 'general'
      const seg3 = sanitizeSegment(memType ?? 'unclassified') || 'unclassified'
      dirPath = `/${explicitScope}/${seg2}/${seg3}/`
    } else {
      dirPath = buildSyntheticPath(family, sceneName, memType ?? 'unclassified')
    }

    const baseName = sanitizeSegment(input.name) || 'memory'
    const content = String(input.content ?? '').trim()
    const keywords = Array.isArray(input.keywords)
      ? input.keywords.map(sanitizeSegment).filter(Boolean).join(' ')
      : String(input.keywords ?? '')
          .split(/\s+/)
          .map(sanitizeSegment)
          .filter(Boolean)
          .join(' ')
    const tags = this.normalizeTags(input.tags, keywords)
    const derived = derivePartition({ treeType, dirPath, name: baseName })
    const scope: MemoryPartition = explicitScope ?? derived.scope
    const charId = cleanCharId || derived.charId
    const contentHash = input.contentHash?.trim() || normalizedContentHash(content)
    const source = input.source?.trim() || 'manual'
    const status: MemoryStatusV3 = input.status ?? 'confirmed'
    const priority = Number.isFinite(input.priority) ? Math.trunc(input.priority!) : 0
    const metadataJson =
      input.metadata === undefined || input.metadata === null ? null : JSON.stringify(input.metadata)

    return this.withTransaction(() => {
      const segments = dirPath.split('/').filter(Boolean)
      let parentId: number | null = null
      let walked = ''
      for (const seg of segments) {
        walked += `/${seg}`
        parentId = this.ensureDirectory(treeType, parentId, `${walked}/`, seg, source, visibility, family)
      }

      const now = Date.now()
      const existing = this.db.prepare('SELECT id, is_pinned, status, source, tags, metadata_json FROM nodes WHERE ext_key = ?').get(extKey) as
        | {
            id: number
            is_pinned: number
            status: string
            source: string
            tags: string | null
            metadata_json: string | null
          }
        | undefined

      const excludeId = existing ? Number(existing.id) : -1
      const finalName = this.resolveNonCollidingName(treeType, dirPath, baseName, extKey, excludeId)

      if (existing) {
        const nextTags = tags || existing.tags || ''
        const nextStatus = input.status ?? existing.status
        const nextSource = input.source ?? existing.source
        const nextPinned = input.pinned === undefined ? Number(existing.is_pinned ?? 0) : input.pinned ? 1 : 0
        const nextMeta = input.metadata === undefined ? existing.metadata_json : metadataJson

        const updated = this.db
          .prepare(`
            UPDATE nodes SET
              tree_type = ?, parent_id = ?, path = ?, name = ?, is_leaf = 1,
              content = ?, keywords = ?, tags = ?, scope = ?, char_id = ?,
              is_pinned = ?, source = ?, status = ?,
              visibility = ?, family = ?, mem_type = ?, fact_kind = ?, priority = ?,
              scene_name = ?, workspace_id = ?, repo_key = ?, applicability = ?,
              harness = ?, branch = ?, session_id = ?, content_hash = ?,
              valid_from = ?, valid_to = ?, persistence = ?, metadata_json = ?,
              updated_at = ?
            WHERE id = ?
            RETURNING *
          `)
          .get(
            treeType,
            parentId,
            dirPath,
            finalName,
            content,
            keywords,
            nextTags,
            scope,
            charId,
            nextPinned,
            nextSource,
            nextStatus,
            visibility,
            family,
            memType ?? null,
            input.factKind ?? null,
            priority,
            input.sceneName ?? null,
            input.workspaceId ?? null,
            input.repoKey ?? null,
            input.applicability ?? null,
            input.harness ?? null,
            input.branch ?? null,
            input.sessionId ?? null,
            contentHash,
            input.validFrom ?? null,
            input.validTo ?? null,
            input.persistence ?? null,
            nextMeta,
            now,
            Number(existing.id),
          ) as Record<string, unknown>
        return this.rowToNode(updated)
      }

      const inserted = this.db
        .prepare(`
          INSERT INTO nodes (
            tree_type, parent_id, path, name, is_leaf, content, keywords, tags, scope, char_id,
            reinforce_count, is_pinned, source, status, ext_key,
            visibility, family, mem_type, fact_kind, priority, scene_name,
            workspace_id, repo_key, applicability, harness, branch, session_id,
            content_hash, valid_from, valid_to, persistence, metadata_json,
            created_at, updated_at
          )
          VALUES (
            ?, ?, ?, ?, 1, ?, ?, ?, ?, ?,
            1, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?
          )
          RETURNING *
        `)
        .get(
          treeType,
          parentId,
          dirPath,
          finalName,
          content,
          keywords,
          tags,
          scope,
          charId,
          input.pinned ? 1 : 0,
          source,
          status,
          extKey,
          visibility,
          family,
          memType ?? null,
          input.factKind ?? null,
          priority,
          input.sceneName ?? null,
          input.workspaceId ?? null,
          input.repoKey ?? null,
          input.applicability ?? null,
          input.harness ?? null,
          input.branch ?? null,
          input.sessionId ?? null,
          contentHash,
          input.validFrom ?? null,
          input.validTo ?? null,
          input.persistence ?? null,
          metadataJson,
          now,
          now,
        ) as Record<string, unknown>
      return this.rowToNode(inserted)
    })
  }

  private resolveNonCollidingName(
    treeType: string,
    dirPath: string,
    baseName: string,
    extKey: string,
    excludeId: number,
  ): string {
    const taken = this.db.prepare(
      'SELECT 1 FROM nodes WHERE tree_type = ? AND path = ? AND name = ? AND id <> ? LIMIT 1',
    )
    if (taken.get(treeType, dirPath, baseName, excludeId) === undefined) return baseName
    const shortId = crypto.createHash('sha256').update(extKey).digest('hex').slice(0, 8)
    const candidate = disambiguateName(baseName, shortId)
    if (taken.get(treeType, dirPath, candidate, excludeId) === undefined) return candidate
    for (let i = 2; i < 100; i++) {
      const next = disambiguateName(baseName, `${shortId.slice(0, 6)}${i}`)
      if (taken.get(treeType, dirPath, next, excludeId) === undefined) return next
    }
    return `${sanitizeSegment(baseName) || 'memory'}-${Date.now().toString(36)}`
  }

  public softRetireNode(
    id: string | number,
    reason: string,
    replacedById?: string | number | null,
    mode?: 'retired' | 'superseded',
  ): boolean {
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return false

    const hasReplacement = replacedById !== undefined && replacedById !== null && String(replacedById).trim() !== ''
    let replacementNumeric: number | null = null
    if (hasReplacement) {
      replacementNumeric = Number(replacedById)
      if (!Number.isInteger(replacementNumeric) || replacementNumeric <= 0 || replacementNumeric === numericId) {
        return false
      }
    }

    const nextStatus: 'retired' | 'superseded' = mode ?? (replacementNumeric !== null ? 'superseded' : 'retired')
    const cleanReason = String(reason ?? '').trim()

    return this.withTransaction(() => {
      const row = this.db
        .prepare('SELECT id, tree_type, status, is_leaf, metadata_json FROM nodes WHERE id = ?')
        .get(numericId) as
        | { id: number; tree_type: string; status: string; is_leaf: number; metadata_json: string | null }
        | undefined
      if (!row) return false
      if (Number(row.is_leaf ?? 0) !== 1) {
        throw new Error(`Cannot soft-retire directory node ${numericId}`)
      }
      if (HISTORICAL_STATUSES.has(row.status)) return false

      if (replacementNumeric !== null) {
        const target = this.db
          .prepare('SELECT id, tree_type FROM nodes WHERE id = ?')
          .get(replacementNumeric) as { id: number; tree_type: string } | undefined
        if (!target) return false
        if (target.tree_type !== row.tree_type) {
          throw new Error(
            `Cannot replace node ${numericId} in bank '${row.tree_type}' with node ${replacementNumeric} in bank '${target.tree_type}'`,
          )
        }
      }

      const now = Date.now()
      const meta = parseJsonObject(row.metadata_json)
      if (cleanReason) meta.tl_retire_reason = cleanReason
      meta.tl_retired_at = now

      this.db
        .prepare('UPDATE nodes SET status = ?, merged_into = ?, metadata_json = ?, updated_at = ? WHERE id = ?')
        .run(nextStatus, replacementNumeric, JSON.stringify(meta), now, numericId)

      if (replacementNumeric !== null) {
        this.db
          .prepare(
            'INSERT INTO merges (tree_type, summary_node_id, source_ids, summary, created_at, reverted_at) VALUES (?, ?, ?, ?, ?, NULL)',
          )
          .run(row.tree_type, replacementNumeric, JSON.stringify([numericId]), cleanReason || nextStatus, now)
      }
      return true
    })
  }

  public restoreNode(id: string | number): boolean {
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return false
    return this.withTransaction(() => {
      const row = this.db
        .prepare('SELECT status, metadata_json FROM nodes WHERE id = ?')
        .get(numericId) as { status: string; metadata_json: string | null } | undefined
      if (!row || !HISTORICAL_STATUSES.has(row.status)) return false

      const meta = parseJsonObject(row.metadata_json)
      delete meta.tl_retire_reason
      delete meta.tl_retired_at
      const nextMeta = Object.keys(meta).length > 0 ? JSON.stringify(meta) : null
      const now = Date.now()

      this.db
        .prepare(
          "UPDATE nodes SET status = 'confirmed', merged_into = NULL, metadata_json = ?, updated_at = ? WHERE id = ?",
        )
        .run(nextMeta, now, numericId)
      this.db
        .prepare('UPDATE merges SET reverted_at = ? WHERE reverted_at IS NULL AND source_ids = ?')
        .run(now, JSON.stringify([numericId]))
      return true
    })
  }

  public findByContentHash(
    hash: string,
    options: { bankId?: string; includeHistorical?: boolean } = {},
  ): StoredMemoryNode[] {
    const cleanHash = String(hash ?? '').trim()
    if (!cleanHash) return []
    const where: string[] = ['n.content_hash = ?']
    const params: unknown[] = [cleanHash]
    if (options.bankId) {
      where.push('n.tree_type = ?')
      params.push(options.bankId)
    }
    if (!options.includeHistorical) {
      where.push("n.status NOT IN ('retired', 'superseded', 'merged')")
    }
    const rows = this.db
      .prepare(`SELECT * FROM nodes n WHERE ${where.join(' AND ')} ORDER BY n.updated_at DESC, n.id DESC`)
      .all(...params)
    return rows.map((r) => this.rowToNode(r))
  }

  public listNodesFiltered(filter: ListNodesFilter = {}): StoredMemoryNode[] {
    const where: string[] = []
    const params: unknown[] = []

    if (filter.visibility) {
      where.push('n.visibility = ?')
      params.push(filter.visibility)
    }
    if (filter.family) {
      where.push('n.family = ?')
      params.push(filter.family)
    }
    if (filter.bankId) {
      where.push('n.tree_type = ?')
      params.push(filter.bankId)
    }
    if (filter.harness) {
      where.push('n.harness = ?')
      params.push(filter.harness)
    }
    if (filter.leavesOnly) {
      where.push('n.is_leaf = 1')
    }
    appendPartitionFilter(where, params, filter.partitions, filter.charId)

    if (filter.status !== undefined) {
      if (Array.isArray(filter.status)) {
        if (filter.status.length === 0) return []
        where.push(`n.status IN (${filter.status.map(() => '?').join(', ')})`)
        params.push(...filter.status)
      } else {
        where.push('n.status = ?')
        params.push(filter.status)
      }
    } else if (!filter.includeHistorical) {
      where.push("n.status NOT IN ('retired', 'superseded', 'merged')")
    }

    let sql = 'SELECT n.* FROM nodes n'
    if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`
    sql += ' ORDER BY n.priority DESC, n.is_pinned DESC, n.updated_at DESC, n.id DESC'
    if (filter.limit !== undefined && Number.isFinite(filter.limit) && filter.limit > 0) {
      sql += ' LIMIT ?'
      params.push(Math.trunc(filter.limit))
      if (filter.offset !== undefined && Number.isFinite(filter.offset) && filter.offset > 0) {
        sql += ' OFFSET ?'
        params.push(Math.trunc(filter.offset))
      }
    }
    return this.db.prepare(sql).all(...params).map((r) => this.rowToNode(r))
  }

  public upsertPage(page: UpsertPageInput): PageRecord {
    const bankId = String(page.bank_id ?? '').trim()
    const slug = String(page.slug ?? '').trim()
    const title = String(page.title ?? '').trim()
    if (!bankId || !slug || !title) throw new Error('page bank_id, slug, and title are required')

    const now = Date.now()
    const charId = normalizeCharId(page.char_id)
    const kind = String(page.kind ?? 'topic').trim() || 'topic'
    const body = String(page.body ?? '')
    const sourceNodeIds = JSON.stringify(Array.isArray(page.source_node_ids) ? page.source_node_ids.map(String) : [])
    const tags = JSON.stringify(Array.isArray(page.tags) ? page.tags.map(String) : [])
    const stale = page.stale ? 1 : 0

    return this.withTransaction(() => {
      const existing = page.id?.trim()
        ? (this.db
            .prepare('SELECT id, version, created_at FROM pages WHERE id = ? OR (bank_id = ? AND slug = ?) LIMIT 1')
            .get(page.id.trim(), bankId, slug) as { id: string; version: number; created_at: number } | undefined)
        : (this.db
            .prepare('SELECT id, version, created_at FROM pages WHERE bank_id = ? AND slug = ? LIMIT 1')
            .get(bankId, slug) as { id: string; version: number; created_at: number } | undefined)

      if (existing) {
        const version =
          page.version !== undefined && Number.isFinite(page.version)
            ? Math.max(1, Math.trunc(page.version))
            : Number(existing.version ?? 1) + 1
        const row = this.db
          .prepare(`
            UPDATE pages SET
              bank_id = ?, scope = ?, family = ?, char_id = ?, slug = ?, title = ?,
              kind = ?, body = ?, source_node_ids = ?, tags = ?, version = ?, stale = ?, updated_at = ?
            WHERE id = ?
            RETURNING *
          `)
          .get(bankId, page.scope, page.family, charId, slug, title, kind, body, sourceNodeIds, tags, version, stale, now, existing.id) as Record<string, unknown>
        return this.rowToPage(row)
      }

      const id = page.id?.trim() || crypto.randomUUID()
      const version =
        page.version !== undefined && Number.isFinite(page.version) ? Math.max(1, Math.trunc(page.version)) : 1
      const row = this.db
        .prepare(`
          INSERT INTO pages (id, bank_id, scope, family, char_id, slug, title, kind, body, source_node_ids, tags, version, stale, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          RETURNING *
        `)
        .get(id, bankId, page.scope, page.family, charId, slug, title, kind, body, sourceNodeIds, tags, version, stale, now, now) as Record<string, unknown>
      return this.rowToPage(row)
    })
  }

  public listPages(filter: ListPagesFilter = {}): PageRecord[] {
    const where: string[] = []
    const params: unknown[] = []
    if (filter.bankId) {
      where.push('bank_id = ?')
      params.push(filter.bankId)
    }
    if (filter.visibility === 'global') {
      where.push("bank_id = 'global'")
    } else if (filter.visibility === 'workspace') {
      where.push("bank_id != 'global'")
    }
    if (filter.scope) {
      where.push('scope = ?')
      params.push(filter.scope)
    }
    if (Array.isArray(filter.partitions) && filter.partitions.length > 0) {
      where.push(`scope IN (${filter.partitions.map(() => '?').join(', ')})`)
      params.push(...filter.partitions)
    }
    if (filter.family) {
      where.push('family = ?')
      params.push(filter.family)
    }
    if (filter.charId) {
      where.push("(char_id = ? OR char_id = '')")
      params.push(normalizeCharId(filter.charId))
    }
    if (filter.kind) {
      where.push('kind = ?')
      params.push(filter.kind)
    }
    if (filter.stale !== undefined) {
      where.push('stale = ?')
      params.push(filter.stale ? 1 : 0)
    }
    let sql = 'SELECT * FROM pages'
    if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`
    sql += ' ORDER BY updated_at DESC, slug ASC'
    if (filter.limit !== undefined && Number.isFinite(filter.limit) && filter.limit > 0) {
      sql += ' LIMIT ?'
      params.push(Math.trunc(filter.limit))
    }
    return this.db.prepare(sql).all(...params).map((r) => this.rowToPage(r))
  }

  public getPage(idOrSlug: string, bankId?: string): PageRecord | null {
    const key = String(idOrSlug ?? '').trim()
    if (!key) return null
    const byId = this.db.prepare('SELECT * FROM pages WHERE id = ? LIMIT 1').get(key)
    if (byId) return this.rowToPage(byId)
    const bySlug = bankId
      ? this.db.prepare('SELECT * FROM pages WHERE bank_id = ? AND slug = ? LIMIT 1').get(bankId, key)
      : this.db.prepare('SELECT * FROM pages WHERE slug = ? ORDER BY updated_at DESC LIMIT 1').get(key)
    return bySlug ? this.rowToPage(bySlug) : null
  }

  public recordTokenCost(entry: TokenCostEntry): number {
    const kind = String(entry.kind ?? '').trim()
    if (!kind) throw new Error('token_cost kind is required')
    const ts = Number.isFinite(entry.ts) ? Math.trunc(entry.ts!) : Date.now()
    const inputTokens = Math.max(0, Math.trunc(Number(entry.inputTokens ?? 0) || 0))
    const outputTokens = Math.max(0, Math.trunc(Number(entry.outputTokens ?? 0) || 0))
    const totalTokens =
      entry.totalTokens !== undefined && Number.isFinite(entry.totalTokens)
        ? Math.max(0, Math.trunc(entry.totalTokens))
        : inputTokens + outputTokens
    const costUsd = Math.max(0, Number(entry.costUsd ?? 0) || 0)
    const result = this.db
      .prepare(`
        INSERT INTO token_cost (ts, kind, model, provider, harness, bank_id, input_tokens, output_tokens, total_tokens, cost_usd)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        ts,
        kind,
        entry.model ?? null,
        entry.provider ?? null,
        entry.harness ?? null,
        entry.bankId ?? null,
        inputTokens,
        outputTokens,
        totalTokens,
        costUsd,
      )
    return result.lastInsertRowid
  }

  public getCostSummary(sinceMs?: number): CostSummary {
    const hasSince = sinceMs !== undefined && Number.isFinite(sinceMs)
    const whereSql = hasSince ? ' WHERE ts >= ?' : ''
    const params = hasSince ? [Math.trunc(sinceMs!)] : []

    const rows = this.db
      .prepare(
        `SELECT kind, COALESCE(model, 'unknown') AS model, input_tokens, output_tokens, total_tokens, cost_usd
         FROM token_cost${whereSql}`,
      )
      .all(...params)

    const summary: CostSummary = {
      totalCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      byKind: {},
      byModel: {},
    }

    const addBucket = (map: Record<string, CostBucket>, key: string, inp: number, out: number, tot: number, usd: number): void => {
      const bucket = map[key] ?? (map[key] = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 })
      bucket.calls += 1
      bucket.inputTokens += inp
      bucket.outputTokens += out
      bucket.totalTokens += tot
      bucket.costUsd += usd
    }

    for (const row of rows) {
      const inp = Number(row.input_tokens ?? 0)
      const out = Number(row.output_tokens ?? 0)
      const tot = Number(row.total_tokens ?? 0)
      const usd = Number(row.cost_usd ?? 0)
      summary.totalCalls += 1
      summary.inputTokens += inp
      summary.outputTokens += out
      summary.totalTokens += tot
      summary.costUsd += usd
      addBucket(summary.byKind, String(row.kind ?? 'unknown'), inp, out, tot, usd)
      addBucket(summary.byModel, String(row.model ?? 'unknown'), inp, out, tot, usd)
    }
    return summary
  }

  public upsertIngestDoc(doc: UpsertIngestDocInput): IngestDocRecord {
    const docId = String(doc.doc_id ?? '').trim()
    if (!docId) throw new Error('ingest doc_id is required')
    const now = Date.now()
    const ingestedAt = Number.isFinite(doc.ingested_at) ? Math.trunc(doc.ingested_at!) : now
    const metadataJson =
      doc.metadata === undefined || doc.metadata === null ? null : JSON.stringify(doc.metadata)
    const row = this.db
      .prepare(`
        INSERT INTO ingest_docs (doc_id, bank_id, source, title, path, content_hash, status, chunk_count, metadata_json, ingested_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET
          bank_id = excluded.bank_id,
          source = COALESCE(excluded.source, ingest_docs.source),
          title = COALESCE(excluded.title, ingest_docs.title),
          path = COALESCE(excluded.path, ingest_docs.path),
          content_hash = COALESCE(excluded.content_hash, ingest_docs.content_hash),
          status = excluded.status,
          chunk_count = excluded.chunk_count,
          metadata_json = COALESCE(excluded.metadata_json, ingest_docs.metadata_json),
          updated_at = excluded.updated_at
        RETURNING *
      `)
      .get(
        docId,
        doc.bank_id?.trim() || 'global',
        doc.source ?? null,
        doc.title ?? null,
        doc.path ?? null,
        doc.content_hash ?? null,
        doc.status?.trim() || 'ingested',
        Math.max(0, Math.trunc(Number(doc.chunk_count ?? 0) || 0)),
        metadataJson,
        ingestedAt,
        now,
      ) as Record<string, unknown>
    return this.rowToIngestDoc(row)
  }

  public getIngestDoc(docId: string): IngestDocRecord | null {
    const clean = String(docId ?? '').trim()
    if (!clean) return null
    const row = this.db.prepare('SELECT * FROM ingest_docs WHERE doc_id = ?').get(clean)
    return row ? this.rowToIngestDoc(row) : null
  }

  private normalizeTags(tags: string[] | string | undefined, fallbackKeywords: string): string {
    const raw = Array.isArray(tags)
      ? tags
      : String(tags ?? '')
          .split(/[\s,，、;；]+/)
          .filter(Boolean)
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of [raw, fallbackKeywords.split(' ')].flat()) {
      const clean = String(item ?? '')
        .replace(/[\s,，、;；"'\\/]+/g, '')
        .trim()
      if (!clean || [...clean].length < 3 || seen.has(clean)) continue
      seen.add(clean)
      out.push(clean)
      if (out.length >= 12) break
    }
    return out.join(' ')
  }

  public upsertLeaf(
    treeType: string,
    pathSegments: string[],
    name: string,
    content: string,
    keywords: string[],
    options: {
      source?: string
      status?: string
      tags?: string[] | string
      scope?: string
      charId?: string
      pinned?: boolean
    } = {},
  ): StoredMemoryNode {
    return this.withTransaction(() => {
      const cleanSegments = (Array.isArray(pathSegments) ? pathSegments : []).map(sanitizeSegment).filter(Boolean)
      const fallbackSegments = cleanSegments.length > 0 ? cleanSegments : ['未分类']
      const cleanName = sanitizeSegment(name) || '未命名规则'
      const cleanContent = String(content ?? '').trim().slice(0, 80)
      const cleanKeywords = (Array.isArray(keywords) ? keywords : []).map(sanitizeSegment).filter(Boolean).join(' ')
      const cleanTags = this.normalizeTags(options.tags, cleanKeywords)
      const derived = derivePartition({ treeType, dirPath: `/${fallbackSegments.join('/')}/`, name: cleanName })
      const scope = String(options.scope ?? '').trim() || derived.scope
      const visibility: MemoryVisibility = treeType === 'global' ? 'global' : 'workspace'
      const family: MemoryFamily = scope === 'work' ? 'work' : 'chat'

      let parentId: number | null = null
      let fullPath = ''
      for (const seg of fallbackSegments) {
        fullPath += `/${seg}`
        parentId = this.ensureDirectory(treeType, parentId, `${fullPath}/`, seg, options.source ?? 'manual', visibility, family)
      }

      const node = this.upsertNode(
        treeType,
        parentId,
        `${fullPath}/`,
        cleanName,
        1,
        cleanContent,
        cleanKeywords,
        options.source ?? 'manual',
        options.status ?? 'confirmed',
        { tags: cleanTags, scope: options.scope, charId: options.charId, visibility, family },
      )
      if (options.pinned) {
        this.db.prepare('UPDATE nodes SET is_pinned = 1 WHERE id = ?').run(Number(node.id))
        return { ...node, is_pinned: 1 }
      }
      return node
    })
  }

  public createLeaf(
    treeType: string,
    pathSegments: string[] | string,
    name: string,
    content: string,
    keywords: string[] = [],
  ): StoredMemoryNode {
    const cleanType = String(treeType ?? '').trim()
    if (!cleanType) throw new Error('记忆作用域（scope/project）不能为空')
    const cleanName = sanitizeManualName(name)
    if (!cleanName) throw new Error('记忆标题不能为空')
    const cleanContent = String(content ?? '').trim()
    if (!cleanContent) throw new Error('记忆正文不能为空')
    const cleanKeywords = (Array.isArray(keywords) ? keywords : []).map(sanitizeManualName).filter(Boolean).join(' ')
    const segments = parsePathSegments(pathSegments)
    const fallbackSegments = segments.length > 0 ? segments : ['未分类']

    return this.withTransaction(() => {
      const derived = derivePartition({ treeType: cleanType, dirPath: `/${fallbackSegments.join('/')}/`, name: cleanName })
      const visibility: MemoryVisibility = cleanType === 'global' ? 'global' : 'workspace'
      const family: MemoryFamily = derived.scope === 'work' ? 'work' : 'chat'
      let parentId: number | null = null
      let fullPath = ''
      for (const seg of fallbackSegments) {
        fullPath += `/${seg}`
        parentId = this.ensureDirectory(cleanType, parentId, `${fullPath}/`, seg, 'manual', visibility, family)
      }
      const now = Date.now()
      const tags = this.normalizeTags(undefined, cleanKeywords)
      const row = this.db
        .prepare(`
          INSERT INTO nodes (
            tree_type, parent_id, path, name, is_leaf, content, keywords, tags, scope, char_id,
            visibility, family, content_hash, reinforce_count, is_pinned, source, status, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'manual', 'confirmed', ?, ?)
          ON CONFLICT(tree_type, path, name) DO UPDATE SET
            content = excluded.content,
            keywords = excluded.keywords,
            tags = COALESCE(NULLIF(excluded.tags, ''), tags),
            scope = excluded.scope,
            char_id = CASE WHEN excluded.char_id = '' THEN char_id ELSE excluded.char_id END,
            visibility = excluded.visibility,
            family = excluded.family,
            content_hash = excluded.content_hash,
            updated_at = excluded.updated_at
          RETURNING *
        `)
        .get(
          cleanType,
          parentId,
          `${fullPath}/`,
          cleanName,
          cleanContent,
          cleanKeywords,
          tags,
          derived.scope,
          derived.charId,
          visibility,
          family,
          normalizedContentHash(cleanContent),
          now,
          now,
        ) as Record<string, unknown>
      return this.rowToNode(row)
    })
  }

  private ensureDirectory(
    treeType: string,
    parentId: number | null,
    dirPath: string,
    name: string,
    source = 'manual',
    visibilityOverride?: MemoryVisibility,
    familyOverride?: MemoryFamily,
  ): number {
    const existing = this.db
      .prepare('SELECT id FROM nodes WHERE tree_type = ? AND path = ? AND name = ?')
      .get(treeType, dirPath, name) as { id: number } | undefined
    if (existing) return Number(existing.id)

    const now = Date.now()
    const identity = derivePartition({ treeType, dirPath, name })
    const visibility: MemoryVisibility = visibilityOverride ?? (treeType === 'global' ? 'global' : 'workspace')
    const family: MemoryFamily = familyOverride ?? (identity.scope === 'work' ? 'work' : 'chat')
    const result = this.db
      .prepare(`
        INSERT INTO nodes (
          tree_type, parent_id, path, name, is_leaf, content, keywords, tags, scope, char_id,
          visibility, family, reinforce_count, is_pinned, source, status, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, 0, NULL, NULL, NULL, ?, ?, ?, ?, 1, 0, ?, 'confirmed', ?, ?)
      `)
      .run(treeType, parentId, dirPath, name, identity.scope, identity.charId, visibility, family, source, now, now)
    return Number(result.lastInsertRowid)
  }

  private upsertNode(
    treeType: string,
    parentId: number | null,
    nodePath: string,
    name: string,
    isLeaf: number,
    content: string | null,
    keywords: string | null,
    source: string,
    status = 'confirmed',
    extras: {
      tags?: string | null
      scope?: string
      charId?: string
      visibility?: MemoryVisibility
      family?: MemoryFamily
    } = {},
  ): StoredMemoryNode {
    const now = Date.now()
    const derived = derivePartition({ treeType, dirPath: nodePath, name })
    const scope = String(extras.scope ?? '').trim() || derived.scope
    const charId = normalizeCharId(extras.charId) || derived.charId
    const tags = String(extras.tags ?? '').trim()
    const visibility: MemoryVisibility = extras.visibility ?? (treeType === 'global' ? 'global' : 'workspace')
    const family: MemoryFamily = extras.family ?? (scope === 'work' ? 'work' : 'chat')
    const contentHash = content ? normalizedContentHash(content) : null
    const result = this.db
      .prepare(`
        INSERT INTO nodes (
          tree_type, parent_id, path, name, is_leaf, content, keywords, tags, scope, char_id,
          visibility, family, content_hash, reinforce_count, is_pinned, source, status, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)
        ON CONFLICT(tree_type, path, name) DO UPDATE SET
          is_leaf = excluded.is_leaf,
          content = excluded.content,
          keywords = excluded.keywords,
          tags = COALESCE(NULLIF(excluded.tags, ''), tags),
          scope = excluded.scope,
          char_id = CASE WHEN excluded.char_id = '' THEN char_id ELSE excluded.char_id END,
          visibility = excluded.visibility,
          family = excluded.family,
          content_hash = excluded.content_hash,
          reinforce_count = reinforce_count + 1,
          updated_at = excluded.updated_at
        RETURNING *
      `)
      .get(
        treeType,
        parentId,
        nodePath,
        name,
        isLeaf,
        content,
        keywords,
        tags,
        scope,
        charId,
        visibility,
        family,
        contentHash,
        source,
        status,
        now,
        now,
      ) as Record<string, unknown>
    return this.rowToNode(result)
  }

  public search(query: string, options: SearchOptions = {}): SearchResultV3[] {
    const cleanQuery = String(query ?? '').trim()
    if (!cleanQuery) return []
    const { treeType, pathPrefix, limit = 5, partitions, charId } = options
    const terms = splitQueryTerms(cleanQuery)
    const longTerms = terms.filter((t) => [...t].length >= 3)
    const shortTerms = terms.filter((t) => [...t].length < 3)
    if (longTerms.length === 0) {
      return this.searchByLike(terms.length > 0 ? terms : [cleanQuery], options)
    }

    const matchQuery = longTerms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
    const where: string[] = ['memory_fts MATCH ?', ACTIVE_SEARCH_SQL]
    const params: unknown[] = [matchQuery]
    if (treeType) {
      where.push('n.tree_type = ?')
      params.push(treeType)
    }
    if (pathPrefix) {
      where.push(`n.path LIKE ? ESCAPE '\\'`)
      params.push(`${escapeLikePattern(pathPrefix)}%`)
    }
    appendPartitionFilter(where, params, partitions, charId)
    params.push(limit)

    const rows = this.db
      .prepare(`
        SELECT n.*, bm25(memory_fts, 0.2, 2.0, 1.5, 1.0, 1.5, 3.0) AS bm25_score
        FROM memory_fts
        JOIN nodes n ON n.id = memory_fts.rowid
        WHERE ${where.join(' AND ')}
        ORDER BY n.is_pinned DESC, bm25_score
        LIMIT ?
      `)
      .all(...params)

    const scored: SearchResultV3[] = rows.map((row) => {
      const node = this.rowToNode(row)
      const bm25 = Number(row.bm25_score ?? 0)
      const reinforceBonus = Math.min(node.reinforce_count, REINFORCE_SCORE_CAP) * REINFORCE_WEIGHT
      return { ...node, score: Math.round((-bm25 + reinforceBonus) * 100) / 100, bm25_rank: 0 }
    })

    if (shortTerms.length > 0) {
      const seen = new Set(scored.map((r) => r.id))
      for (const hit of this.searchByLike(shortTerms, { ...options, limit })) {
        if (!seen.has(hit.id)) {
          seen.add(hit.id)
          scored.push(hit)
        }
      }
    }

    return scored
      .sort((a, b) => (a.is_pinned !== b.is_pinned ? b.is_pinned - a.is_pinned : b.score - a.score))
      .slice(0, limit)
      .map((row, index) => ({ ...row, bm25_rank: index + 1 }))
  }

  private searchByLike(terms: string | string[], options: SearchOptions): SearchResultV3[] {
    const { treeType, pathPrefix, limit = 5, partitions, charId } = options
    const list = (Array.isArray(terms) ? terms : [terms]).map((t) => String(t ?? '').trim()).filter(Boolean)
    if (list.length === 0) return []

    const termGroups: string[] = []
    const params: unknown[] = []
    for (const term of list) {
      const like = `%${escapeLikePattern(term)}%`
      termGroups.push('(n.name LIKE ? OR n.content LIKE ? OR n.keywords LIKE ? OR n.tags LIKE ?)')
      params.push(like, like, like, like)
    }

    const where: string[] = [`(${termGroups.join(' OR ')})`, ACTIVE_SEARCH_SQL]
    if (treeType) {
      where.push('n.tree_type = ?')
      params.push(treeType)
    }
    if (pathPrefix) {
      where.push(`n.path LIKE ? ESCAPE '\\'`)
      params.push(`${escapeLikePattern(pathPrefix)}%`)
    }
    appendPartitionFilter(where, params, partitions, charId)
    params.push(limit)

    const rows = this.db
      .prepare(`
        SELECT n.* FROM nodes n
        WHERE ${where.join(' AND ')}
        ORDER BY n.is_pinned DESC, n.reinforce_count DESC, n.updated_at DESC
        LIMIT ?
      `)
      .all(...params)

    return rows.map((row, index) => {
      const node = this.rowToNode(row)
      const reinforceBonus = Math.min(node.reinforce_count, REINFORCE_SCORE_CAP) * REINFORCE_WEIGHT
      return { ...node, score: Math.round((LIKE_FALLBACK_SCORE + reinforceBonus) * 100) / 100, bm25_rank: index + 1 }
    })
  }

  public listPinned(partitions: string[] = [], charId = '', limit = 6): StoredMemoryNode[] {
    const where: string[] = ['n.is_pinned = 1', 'n.is_leaf = 1', ACTIVE_SEARCH_SQL]
    const params: unknown[] = []
    appendPartitionFilter(where, params, partitions, charId)
    params.push(limit)
    return this.db
      .prepare(`SELECT n.* FROM nodes n WHERE ${where.join(' AND ')} ORDER BY n.updated_at DESC LIMIT ?`)
      .all(...params)
      .map((row) => this.rowToNode(row))
  }

  public partitionStats(): Array<{ scope: string; char_id: string; total: number; leaves: number; pinned: number }> {
    return this.db
      .prepare(`
        SELECT scope, char_id, COUNT(*) AS total,
               SUM(CASE WHEN is_leaf = 1 THEN 1 ELSE 0 END) AS leaves,
               SUM(CASE WHEN is_pinned = 1 THEN 1 ELSE 0 END) AS pinned
        FROM nodes GROUP BY scope, char_id ORDER BY scope, char_id
      `)
      .all()
      .map((row) => ({
        scope: String(row.scope ?? ''),
        char_id: String(row.char_id ?? ''),
        total: Number(row.total ?? 0),
        leaves: Number(row.leaves ?? 0),
        pinned: Number(row.pinned ?? 0),
      }))
  }

  public getAllNodes(treeType?: string): StoredMemoryNode[] {
    const rows = treeType
      ? this.db.prepare('SELECT * FROM nodes WHERE tree_type = ? ORDER BY tree_type, path, name').all(treeType)
      : this.db.prepare('SELECT * FROM nodes ORDER BY tree_type, path, name').all()
    return rows.map((row) => this.rowToNode(row))
  }

  public getNodesByScope(scope: string): StoredMemoryNode[] {
    return this.getAllNodes(scope)
  }

  public getProjectNodes(scope?: string): StoredMemoryNode[] {
    if (scope) return this.getAllNodes(scope)
    return this.db
      .prepare("SELECT * FROM nodes WHERE tree_type <> 'global' ORDER BY tree_type, path, name")
      .all()
      .map((row) => this.rowToNode(row))
  }

  public getNodesByPartition(scope: string, charId = '', limit = 0): StoredMemoryNode[] {
    const cleanScope = String(scope ?? '').trim()
    if (!cleanScope) return []
    const params: unknown[] = [cleanScope]
    let where = 'scope = ?'
    const cleanChar = normalizeCharId(charId)
    if (cleanChar) {
      where += " AND (char_id = ? OR char_id = '')"
      params.push(cleanChar)
    }
    const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0
    const sql = `SELECT * FROM nodes WHERE ${where} ORDER BY path, name` + (cap > 0 ? ' LIMIT ?' : '')
    if (cap > 0) params.push(cap)
    return this.db.prepare(sql).all(...params).map((row) => this.rowToNode(row))
  }

  public findProjectNameOwner(name: string, excludeScope?: string): { scope: string; name: string } | null {
    const key = String(name ?? '').trim()
    if (!key) return null
    const row = this.db
      .prepare('SELECT scope, name FROM projects WHERE lower(name) = lower(?) AND scope <> ? LIMIT 1')
      .get(key, excludeScope ?? '') as { scope: string; name: string } | undefined
    return row ?? null
  }

  public hasProject(scope: string): boolean {
    const key = String(scope ?? '').trim()
    if (!key) return false
    return this.db.prepare('SELECT 1 AS ok FROM projects WHERE scope = ?').get(key) !== undefined
  }

  private resolveUniqueProjectName(base: string, scope: string): string {
    const cleanBase = String(base ?? '').trim() || scope
    if (this.findProjectNameOwner(cleanBase, scope) === null) return cleanBase
    const tag = scopeTag(scope)
    const tagged = `${cleanBase} (${tag})`
    if (this.findProjectNameOwner(tagged, scope) === null) return tagged
    for (let i = 2; i < 100; i++) {
      const candidate = `${cleanBase} (${tag}-${i})`
      if (this.findProjectNameOwner(candidate, scope) === null) return candidate
    }
    return scope
  }

  public registerProject(scope: string, name: string, root?: string | null): void {
    const cleanScope = String(scope ?? '').trim()
    if (!cleanScope) return
    const cleanName = String(name ?? '').trim() || cleanScope
    const now = Date.now()
    const existing = this.db.prepare('SELECT is_manual FROM projects WHERE scope = ?').get(cleanScope) as
      | { is_manual: number }
      | undefined
    const autoName = existing?.is_manual === 1 ? cleanName : this.resolveUniqueProjectName(cleanName, cleanScope)
    this.db
      .prepare(`
        INSERT INTO projects (scope, name, root, is_manual, created_at, updated_at)
        VALUES (?, ?, ?, 0, ?, ?)
        ON CONFLICT(scope) DO UPDATE SET
          name = CASE WHEN projects.is_manual = 1 THEN projects.name ELSE excluded.name END,
          root = COALESCE(excluded.root, projects.root),
          updated_at = excluded.updated_at
      `)
      .run(cleanScope, autoName, root ?? null, now, now)
  }

  public renameProject(scope: string, name: string): boolean {
    const cleanScope = String(scope ?? '').trim()
    const cleanName = String(name ?? '').trim()
    if (!cleanScope || !cleanName || this.findProjectNameOwner(cleanName, cleanScope) !== null) return false
    const now = Date.now()
    return (
      this.db
        .prepare(`
          INSERT INTO projects (scope, name, root, is_manual, created_at, updated_at)
          VALUES (?, ?, NULL, 1, ?, ?)
          ON CONFLICT(scope) DO UPDATE SET name = excluded.name, is_manual = 1, updated_at = excluded.updated_at
        `)
        .run(cleanScope, cleanName, now, now).changes > 0
    )
  }

  public pruneEmptyProjects(options: ProjectPruneOptions = {}): string[] {
    const keep = String(options.keepScope ?? '').trim()
    const isScopeAllowed = options.isScopeAllowed ?? null
    const workspaceTitles = new Set(
      Array.from(options.workspaceTitles ?? [])
        .map((t) => String(t ?? '').trim().toLowerCase())
        .filter(Boolean),
    )
    const candidates = this.db
      .prepare(`
        SELECT s.scope AS scope,
               (SELECT COUNT(*) FROM nodes n WHERE n.tree_type = s.scope) AS node_count,
               (SELECT COUNT(*) FROM nodes n WHERE n.tree_type = s.scope AND n.is_leaf = 1) AS leaf_count
        FROM (
          SELECT scope FROM projects WHERE scope <> 'global'
          UNION
          SELECT DISTINCT tree_type AS scope FROM nodes WHERE tree_type <> 'global'
        ) s
      `)
      .all() as Array<{ scope: string; node_count: number; leaf_count: number }>
    if (candidates.length === 0) return []

    const alignedScopes = new Set<string>()
    if (workspaceTitles.size > 0) {
      const rows = this.db.prepare('SELECT scope, name FROM projects').all() as Array<{ scope: string; name: string }>
      for (const row of rows) {
        if (workspaceTitles.has(String(row.name ?? '').trim().toLowerCase())) alignedScopes.add(row.scope)
      }
    }

    const doomed: string[] = []
    for (const row of candidates) {
      const scope = String(row.scope ?? '').trim()
      if (!scope || scope === 'global') continue
      const nodeCount = Number(row.node_count ?? 0)
      const leafCount = Number(row.leaf_count ?? 0)
      if (isScopeAllowed !== null && !isScopeAllowed(scope) && !alignedScopes.has(scope)) {
        if (nodeCount > 0) continue
        doomed.push(scope)
        continue
      }
      if ((keep && scope === keep) || leafCount > 0) continue
      doomed.push(scope)
    }
    if (doomed.length === 0) return []
    const removeNodes = this.db.prepare('DELETE FROM nodes WHERE tree_type = ?')
    const removeRegistry = this.db.prepare('DELETE FROM projects WHERE scope = ?')
    this.withTransaction(() => {
      for (const scope of doomed) {
        removeNodes.run(scope)
        removeRegistry.run(scope)
      }
    })
    return doomed
  }

  public mergeOrphanScopes(options: OrphanMergeOptions = {}): OrphanMergeResult[] {
    const keep = String(options.keepScope ?? '').trim()
    const isScopeAllowed = options.isScopeAllowed ?? null
    const titleToScope = options.titleToScope ?? null
    const fallback = String(options.fallbackScope ?? '').trim() || null
    if (isScopeAllowed === null && (titleToScope === null || titleToScope.size === 0) && fallback === null) return []

    const candidates = this.db
      .prepare(
        `SELECT scope FROM (
           SELECT scope FROM projects WHERE scope <> 'global'
           UNION
           SELECT DISTINCT tree_type AS scope FROM nodes WHERE tree_type <> 'global'
         ) WHERE TRIM(scope) <> ''`,
      )
      .all() as Array<{ scope: string }>
    if (candidates.length === 0) return []

    const projectNames = new Map(
      (this.db.prepare('SELECT scope, name FROM projects').all() as Array<{ scope: string; name: string }>).map(
        (r) => [r.scope, r.name],
      ),
    )

    const plan: Array<{ from: string; to: string }> = []
    for (const { scope } of candidates) {
      const clean = String(scope ?? '').trim()
      if (!clean || clean === 'global' || clean === keep) continue
      if (isScopeAllowed !== null && isScopeAllowed(clean)) continue
      let target: string | null = null
      const projectName = projectNames.get(clean)
      if (projectName && titleToScope !== null) {
        const aligned = titleToScope.get(String(projectName).trim().toLowerCase())
        if (aligned && aligned !== clean) target = aligned
      }
      if (!target) target = fallback
      if (!target || target === clean) continue
      plan.push({ from: clean, to: target })
    }
    if (plan.length === 0) return []

    const results: OrphanMergeResult[] = []
    this.withTransaction(() => {
      for (const { from, to } of plan) {
        const merged = this.mergeSingleScope(from, to)
        if (merged !== null) results.push(merged)
      }
    })
    return results
  }

  private mergeSingleScope(from: string, to: string): OrphanMergeResult | null {
    if (from === to) return null
    const now = Date.now()
    const rows = this.db
      .prepare(
        `SELECT * FROM nodes WHERE tree_type = ?
         ORDER BY (LENGTH(path) - LENGTH(REPLACE(path, '/', ''))) ASC, path ASC, name ASC`,
      )
      .all(from)
    // Clear source ext_key values before inserting into `to` so partial unique idx_nodes_ext_key never collides.
    this.db.prepare('UPDATE nodes SET ext_key = NULL WHERE tree_type = ? AND ext_key IS NOT NULL').run(from)
    const idMap = new Map<number, number>()
    const pendingMergedInto: Array<{ newId: number; oldMergedInto: number }> = []
    let movedNodes = 0
    let mergedLeaves = 0

    const findExisting = this.db.prepare('SELECT id FROM nodes WHERE tree_type = ? AND path = ? AND name = ?')
    const insertDir = this.db.prepare(`
      INSERT INTO nodes (tree_type, parent_id, path, name, is_leaf, content, keywords, scope, char_id, visibility, family, reinforce_count, is_pinned, source, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 0, NULL, NULL, ?, ?, ?, ?, 1, 0, ?, 'confirmed', ?, ?)
    `)
    const mergeLeaf = this.db.prepare(`
      UPDATE nodes SET
        is_leaf = 1,
        reinforce_count = MAX(reinforce_count, @reinforce_count),
        is_pinned = MAX(is_pinned, @is_pinned),
        content = CASE WHEN @updated_at >= updated_at THEN @content ELSE content END,
        keywords = CASE WHEN @updated_at >= updated_at THEN @keywords ELSE keywords END,
        tags = CASE
          WHEN @updated_at >= updated_at THEN COALESCE(NULLIF(@tags, ''), tags)
          ELSE COALESCE(NULLIF(tags, ''), @tags)
        END,
        content_hash = CASE WHEN @updated_at >= updated_at THEN @content_hash ELSE content_hash END,
        status = CASE WHEN status = 'pending' AND @status = 'confirmed' THEN 'confirmed' ELSE status END,
        last_injected_at = MAX(last_injected_at, @last_injected_at),
        created_at = MIN(created_at, @created_at),
        updated_at = MAX(updated_at, @updated_at)
      WHERE id = @id
    `)
    const insertLeaf = this.db.prepare(`
      INSERT INTO nodes (
        tree_type, parent_id, path, name, is_leaf, content, keywords, tags, scope, char_id,
        ext_key, visibility, family, mem_type, fact_kind, priority, scene_name,
        workspace_id, repo_key, applicability, harness, branch, session_id,
        content_hash, valid_from, valid_to, persistence, metadata_json, merged_into,
        reinforce_count, is_pinned, source, status, last_injected_at, created_at, updated_at
      )
      VALUES (
        ?, ?, ?, ?, 1, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?
      )
    `)

    for (const row of rows) {
      const sourceId = Number(row.id)
      const targetParentId = row.parent_id == null ? null : (idMap.get(Number(row.parent_id)) ?? null)
      const nodePath = String(row.path)
      const nodeName = String(row.name)
      const existing = findExisting.get(to, nodePath, nodeName) as { id: number } | undefined
      const derived = derivePartition({ treeType: to, dirPath: nodePath, name: nodeName })
      const scope = String(row.scope ?? '').trim() || derived.scope
      const charId = normalizeCharId(row.char_id) || derived.charId
      const visibility = String(row.visibility ?? '').trim() || (to === 'global' ? 'global' : 'workspace')
      const family = String(row.family ?? '').trim() || (scope === 'work' ? 'work' : 'chat')

      if (Number(row.is_leaf ?? 0) === 1) {
        if (existing) {
          const freshHash = row.content == null ? null : this.contentHashOf(String(row.content))
          mergeLeaf.run({
            reinforce_count: Number(row.reinforce_count ?? 1),
            is_pinned: Number(row.is_pinned ?? 0),
            content: row.content ?? null,
            keywords: row.keywords ?? null,
            tags: row.tags == null ? '' : String(row.tags),
            content_hash: freshHash,
            status: String(row.status ?? 'confirmed'),
            last_injected_at: Number(row.last_injected_at ?? 0),
            created_at: Number(row.created_at ?? now),
            updated_at: Number(row.updated_at ?? now),
            id: Number(existing.id),
          })
          idMap.set(sourceId, Number(existing.id))
          mergedLeaves += 1
        } else {
          const oldMergedInto = row.merged_into == null ? null : Number(row.merged_into)
          const inserted = insertLeaf.run(
            to,
            targetParentId,
            nodePath,
            nodeName,
            row.content ?? null,
            row.keywords ?? null,
            row.tags ?? null,
            scope,
            charId,
            row.ext_key ?? null,
            visibility,
            family,
            row.mem_type ?? null,
            row.fact_kind ?? null,
            Number(row.priority ?? 0),
            row.scene_name ?? null,
            row.workspace_id ?? null,
            row.repo_key ?? null,
            row.applicability ?? null,
            row.harness ?? null,
            row.branch ?? null,
            row.session_id ?? null,
            row.content_hash ?? (row.content ? this.contentHashOf(String(row.content)) : null),
            row.valid_from ?? null,
            row.valid_to ?? null,
            row.persistence ?? null,
            row.metadata_json ?? null,
            oldMergedInto,
            Number(row.reinforce_count ?? 1),
            Number(row.is_pinned ?? 0),
            String(row.source ?? 'manual'),
            String(row.status ?? 'confirmed'),
            Number(row.last_injected_at ?? 0),
            Number(row.created_at ?? now),
            Number(row.updated_at ?? now),
          )
          const newId = inserted.lastInsertRowid
          idMap.set(sourceId, newId)
          if (oldMergedInto !== null) {
            pendingMergedInto.push({ newId, oldMergedInto })
          }
        }
      } else if (existing) {
        idMap.set(sourceId, Number(existing.id))
      } else {
        const inserted = insertDir.run(
          to,
          targetParentId,
          nodePath,
          nodeName,
          scope,
          charId,
          visibility,
          family,
          String(row.source ?? 'manual'),
          Number(row.created_at ?? now),
          now,
        )
        idMap.set(sourceId, inserted.lastInsertRowid)
      }
      movedNodes += 1
    }

    const remapMergedInto = this.db.prepare('UPDATE nodes SET merged_into = ? WHERE id = ?')
    for (const item of pendingMergedInto) {
      const remapped = idMap.get(item.oldMergedInto)
      if (remapped !== undefined) remapMergedInto.run(remapped, item.newId)
    }

    this.db.prepare('DELETE FROM nodes WHERE tree_type = ?').run(from)
    this.db.prepare('DELETE FROM projects WHERE scope = ?').run(from)
    return { from, to, movedNodes, mergedLeaves }
  }

  public countNodes(scope: string): number {
    const key = String(scope ?? '').trim()
    if (!key) return 0
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM nodes WHERE tree_type = ?').get(key) as
      | { n: number }
      | undefined
    return Number(row?.n ?? 0)
  }

  public normalizeDuplicateNames(): Array<{ scope: string; from: string; to: string }> {
    const rows = this.db
      .prepare(`
        SELECT p.scope, p.name, p.is_manual, p.updated_at,
               (SELECT COUNT(*) FROM nodes n WHERE n.tree_type = p.scope AND n.is_leaf = 1) AS leaf_count
        FROM projects p
      `)
      .all() as Array<{ scope: string; name: string; is_manual: number; updated_at: number; leaf_count: number }>

    const groups = new Map<string, typeof rows>()
    const held = new Map<string, number>()
    const bump = (name: string, delta: number): void => {
      const k = name.trim().toLowerCase()
      const next = (held.get(k) ?? 0) + delta
      if (next <= 0) held.delete(k)
      else held.set(k, next)
    }
    for (const row of rows) {
      const k = row.name.trim().toLowerCase()
      const bucket = groups.get(k)
      if (bucket) bucket.push(row)
      else groups.set(k, [row])
      bump(row.name, 1)
    }

    const changes: Array<{ scope: string; from: string; to: string }> = []
    const update = this.db.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE scope = ?')
    this.withTransaction(() => {
      for (const bucket of groups.values()) {
        if (bucket.length < 2) continue
        const ranked = [...bucket].sort(
          (a, b) =>
            b.is_manual - a.is_manual ||
            Number(b.leaf_count ?? 0) - Number(a.leaf_count ?? 0) ||
            b.updated_at - a.updated_at ||
            a.scope.localeCompare(b.scope),
        )
        const winner = ranked[0]
        for (const loser of ranked.slice(1)) {
          const baseName = winner.name.trim() || winner.scope
          const tag = scopeTag(loser.scope)
          bump(loser.name, -1)
          let candidate = `${baseName} (${tag})`
          let i = 2
          while (held.has(candidate.trim().toLowerCase())) {
            candidate = `${baseName} (${tag}-${i})`
            i += 1
          }
          bump(candidate, 1)
          update.run(candidate, Date.now(), loser.scope)
          changes.push({ scope: loser.scope, from: loser.name, to: candidate })
        }
      }
    })
    return changes
  }

  public maintainProjects(options: ProjectPruneOptions = {}): ProjectMaintenance {
    return {
      purgedScopes: this.pruneEmptyProjects(options),
      renamed: this.normalizeDuplicateNames(),
    }
  }

  public listProjects(workspaceNames: ReadonlyMap<string, string> | null = null): ProjectSummary[] {
    const rows = this.db
      .prepare(`
        SELECT tree_type AS scope, COUNT(*) AS node_count,
               SUM(CASE WHEN is_leaf = 1 THEN 1 ELSE 0 END) AS leaf_count,
               MAX(updated_at) AS updated_at
        FROM nodes WHERE tree_type <> 'global' GROUP BY tree_type
      `)
      .all() as Array<{ scope: string; node_count: number; leaf_count: number; updated_at: number }>
    const registry = this.db.prepare('SELECT scope, name, root FROM projects').all() as Array<{
      scope: string
      name: string
      root: string | null
    }>
    const registryMap = new Map(registry.map((r) => [r.scope, r]))
    const merged = new Map<string, ProjectSummary>()
    for (const row of rows) {
      const meta = registryMap.get(row.scope)
      merged.set(row.scope, {
        scope: row.scope,
        name: meta?.name || row.scope,
        root: meta?.root ?? null,
        workspaceName: workspaceNames?.get(row.scope) ?? null,
        nodeCount: Number(row.node_count ?? 0),
        leafCount: Number(row.leaf_count ?? 0),
        updatedAt: Number(row.updated_at ?? 0),
      })
    }
    for (const meta of registry) {
      if (merged.has(meta.scope)) continue
      merged.set(meta.scope, {
        scope: meta.scope,
        name: meta.name || meta.scope,
        root: meta.root ?? null,
        workspaceName: workspaceNames?.get(meta.scope) ?? null,
        nodeCount: 0,
        leafCount: 0,
        updatedAt: 0,
      })
    }
    return Array.from(merged.values()).sort((a, b) => b.leafCount - a.leafCount || a.name.localeCompare(b.name))
  }

  /** Returns distinct non-empty origin harness labels per project `tree_type` (leaf nodes only). */
  public listProjectHarnesses(): Map<string, string[]> {
    const rows = this.db
      .prepare(`
        SELECT tree_type, harness
        FROM nodes
        WHERE is_leaf = 1 AND tree_type <> 'global' AND harness IS NOT NULL AND trim(harness) <> ''
        GROUP BY tree_type, harness
        ORDER BY tree_type ASC, harness ASC
      `)
      .all() as Array<{ tree_type: string; harness: string }>
    const map = new Map<string, string[]>()
    for (const row of rows) {
      const list = map.get(row.tree_type) ?? []
      list.push(row.harness)
      map.set(row.tree_type, list)
    }
    return map
  }

  /** Returns the total number of leaf memories stored in the `global` bank. */
  public countGlobalLeaves(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM nodes WHERE tree_type = 'global' AND is_leaf = 1`)
      .get() as { c?: number } | undefined
    return Number(row?.c ?? 0)
  }

  public findProjectScope(nameOrScope: string): string | null {
    const key = String(nameOrScope ?? '').trim()
    if (!key) return null
    const byScope = this.db.prepare('SELECT scope FROM projects WHERE scope = ?').get(key) as
      | { scope: string }
      | undefined
    if (byScope) return byScope.scope
    if (this.db.prepare('SELECT 1 AS ok FROM nodes WHERE tree_type = ? LIMIT 1').get(key)) return key
    const byName = this.db
      .prepare('SELECT scope FROM projects WHERE lower(name) = lower(?) ORDER BY updated_at DESC LIMIT 1')
      .get(key) as { scope: string } | undefined
    return byName ? byName.scope : null
  }

  public deleteNode(id: string): boolean {
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return false
    const result = this.db
      .prepare(`
        WITH RECURSIVE subtree(id) AS (
          SELECT id FROM nodes WHERE id = ?
          UNION ALL
          SELECT n.id FROM nodes n JOIN subtree s ON n.parent_id = s.id
        )
        DELETE FROM nodes WHERE id IN (SELECT id FROM subtree)
      `)
      .run(numericId)
    return result.changes > 0
  }

  public getNode(id: string): StoredMemoryNode | null {
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return null
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(numericId)
    return row ? this.rowToNode(row) : null
  }

  public listLeafEmbeddingSources(): Array<{
    id: number
    tree_type: string
    path: string
    name: string
    content: string
    keywords: string
    tags: string
    scope: string
    char_id: string
  }> {
    return this.db
      .prepare(
        `SELECT id, tree_type, path, name, COALESCE(content, '') AS content,
                COALESCE(keywords, '') AS keywords, COALESCE(tags, '') AS tags,
                scope, char_id
         FROM nodes n
         WHERE n.is_leaf = 1 AND ${ACTIVE_SEARCH_SQL}`,
      )
      .all()
      .map((row) => ({
        id: Number(row.id),
        tree_type: String(row.tree_type),
        path: String(row.path),
        name: String(row.name),
        content: String(row.content),
        keywords: String(row.keywords),
        tags: String(row.tags),
        scope: String(row.scope ?? ''),
        char_id: String(row.char_id ?? ''),
      }))
  }

  public getNodesByIds(ids: number[], options: { partitions?: string[]; charId?: string } = {}): StoredMemoryNode[] {
    const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))]
    if (unique.length === 0) return []
    const partitions = options.partitions && options.partitions.length > 0 ? new Set(options.partitions) : null
    const charId = String(options.charId ?? '')
    const stmt = this.db.prepare(`SELECT * FROM nodes n WHERE n.id = ? AND ${ACTIVE_SEARCH_SQL}`)
    const out: StoredMemoryNode[] = []
    for (const id of unique) {
      const row = stmt.get(id)
      if (!row) continue
      const node = this.rowToNode(row)
      if (partitions && !partitions.has(node.scope)) continue
      if (charId && node.char_id !== '' && node.char_id !== charId) continue
      out.push(node)
    }
    return out
  }

  public updateNode(id: string, patch: { title?: string; content?: string; path?: string }): StoredMemoryNode | null {
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return null
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(numericId)
    if (!row) return null
    const current = this.rowToNode(row)

    const newName = patch.title !== undefined ? sanitizeManualName(patch.title) : current.name
    if (!newName) throw new Error('记忆标题不能为空')
    const newContent = patch.content !== undefined ? String(patch.content ?? '').trim() : current.content
    if (current.is_leaf === 1 && String(newContent ?? '').trim() === '') throw new Error('记忆正文不能为空')

    let targetPath = current.path
    let targetParentId: string | null = current.parent_id
    const originalPath = current.path
    const originalParentId = current.parent_id

    return this.withTransaction(() => {
      if (patch.path !== undefined) {
        const segments = parsePathSegments(patch.path)
        const fallbackSegments = segments.length > 0 ? segments : ['未分类']
        let parentId: number | null = null
        let fullPath = ''
        for (const seg of fallbackSegments) {
          fullPath += `/${seg}`
          parentId = this.ensureDirectory(current.tree_type, parentId, `${fullPath}/`, seg)
        }
        targetPath = `${fullPath}/`
        targetParentId = parentId == null ? null : String(parentId)
      }

      const conflict = this.db
        .prepare('SELECT id FROM nodes WHERE tree_type = ? AND path = ? AND name = ? AND id <> ?')
        .get(current.tree_type, targetPath, newName, numericId)
      if (conflict) throw new Error('同目录下已存在同名记忆，请换一个标题')

      const nextHash = newContent ? normalizedContentHash(newContent) : null
      this.db
        .prepare(
          'UPDATE nodes SET parent_id = ?, path = ?, name = ?, content = ?, content_hash = ?, updated_at = ? WHERE id = ?',
        )
        .run(
          targetParentId == null ? null : Number(targetParentId),
          targetPath,
          newName,
          newContent,
          nextHash,
          Date.now(),
          numericId,
        )

      if (targetPath !== originalPath) {
        this.db
          .prepare(
            `UPDATE nodes SET path = ? || substr(path, ?)
             WHERE tree_type = ? AND path LIKE ? ESCAPE '\\' AND id <> ?`,
          )
          .run(targetPath, originalPath.length + 1, current.tree_type, `${escapeLikePattern(originalPath)}%`, numericId)
        this.pruneEmptyDirectoryChain(originalParentId)
      }

      const updated = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(numericId) as Record<string, unknown>
      return this.rowToNode(updated)
    })
  }

  private pruneEmptyDirectoryChain(parentId: string | null): void {
    let cursor: string | null = parentId
    while (cursor !== null) {
      const row = this.db.prepare('SELECT id, parent_id, is_leaf FROM nodes WHERE id = ?').get(Number(cursor)) as
        | { id: number; parent_id: number | null; is_leaf: number }
        | undefined
      if (!row || Number(row.is_leaf) === 1) break
      const hasChild = this.db.prepare('SELECT 1 AS ok FROM nodes WHERE parent_id = ? LIMIT 1').get(row.id)
      if (hasChild) break
      this.db.prepare('DELETE FROM nodes WHERE id = ?').run(row.id)
      cursor = row.parent_id == null ? null : String(row.parent_id)
    }
  }

  public setStatus(id: string, status: string): boolean {
    if (status !== 'confirmed' && status !== 'pending') return false
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return false
    return this.db.prepare('UPDATE nodes SET status = ? WHERE id = ?').run(status, numericId).changes > 0
  }

  public supersede(oldId: string, newId: string, reason?: string): boolean {
    const oldNumeric = Number(oldId)
    const newNumeric = Number(newId)
    if (!Number.isInteger(oldNumeric) || oldNumeric <= 0) return false
    if (!Number.isInteger(newNumeric) || newNumeric <= 0 || oldNumeric === newNumeric) return false
    const oldNode = this.db.prepare('SELECT tree_type, status FROM nodes WHERE id = ?').get(oldNumeric) as
      | { tree_type: string; status: string }
      | undefined
    const newNode = this.db.prepare('SELECT tree_type FROM nodes WHERE id = ?').get(newNumeric) as
      | { tree_type: string }
      | undefined
    if (!oldNode || !newNode || oldNode.tree_type !== newNode.tree_type) return false
    if (HISTORICAL_STATUSES.has(oldNode.status)) return false
    return this.withTransaction(() => {
      const now = Date.now()
      this.db
        .prepare("UPDATE nodes SET status = 'superseded', merged_into = ?, updated_at = ? WHERE id = ?")
        .run(newNumeric, now, oldNumeric)
      if (reason !== undefined && reason.trim()) {
        this.db
          .prepare(
            'INSERT INTO merges (tree_type, summary_node_id, source_ids, summary, created_at, reverted_at) VALUES (?, ?, ?, ?, ?, NULL)',
          )
          .run(oldNode.tree_type, newNumeric, JSON.stringify([oldNumeric]), reason.trim(), now)
      }
      return true
    })
  }

  public restoreSuperseded(id: string): boolean {
    const numericId = Number(id)
    if (!Number.isInteger(numericId) || numericId <= 0) return false
    const row = this.db.prepare('SELECT status FROM nodes WHERE id = ?').get(numericId) as { status: string } | undefined
    if (!row || row.status !== 'superseded') return false
    return this.restoreNode(numericId)
  }

  public reinforceByIds(ids: Array<string | number>): void {
    const numericIds = [...new Set(ids.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0))]
    if (numericIds.length === 0) return
    const placeholders = numericIds.map(() => '?').join(', ')
    this.db
      .prepare(`UPDATE nodes SET reinforce_count = reinforce_count + 1, updated_at = ? WHERE id IN (${placeholders})`)
      .run(Date.now(), ...numericIds)
  }

  public markInjected(ids: Array<string | number>): number {
    const numericIds = [...new Set(ids.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0))]
    if (numericIds.length === 0) return 0
    const placeholders = numericIds.map(() => '?').join(', ')
    return this.db
      .prepare(
        `UPDATE nodes SET last_injected_at = MAX(last_injected_at, ?)
         WHERE is_leaf = 1 AND id IN (${placeholders})`,
      )
      .run(Date.now(), ...numericIds).changes
  }

  public decayStaleReinforce(olderThanMs: number): number {
    return this.db
      .prepare(`
        UPDATE nodes
        SET reinforce_count = MAX(1, CAST(reinforce_count / 2 AS INTEGER))
        WHERE is_leaf = 1 AND reinforce_count > 1 AND updated_at < ?
      `)
      .run(Date.now() - olderThanMs).changes
  }

  public listLeavesCreatedSince(sinceTs: number, limit = 10): StoredMemoryNode[] {
    return this.db
      .prepare(`
        SELECT * FROM nodes
        WHERE is_leaf = 1 AND source = 'auto' AND status = 'confirmed' AND created_at >= ?
        ORDER BY created_at DESC LIMIT ?
      `)
      .all(sinceTs, limit)
      .map((row) => this.rowToNode(row))
  }

  public listMergeCandidates(): MergeCandidate[] {
    return this.db
      .prepare(`
        SELECT id, tree_type, path, name, content, keywords FROM nodes
        WHERE is_leaf = 1 AND status = 'confirmed' AND merged_into IS NULL
          AND is_pinned = 0 AND content IS NOT NULL AND content <> ''
        ORDER BY tree_type ASC, path ASC, name ASC
      `)
      .all()
      .map((row) => ({
        id: String(row.id),
        tree_type: String(row.tree_type),
        path: String(row.path),
        name: String(row.name),
        content: String(row.content),
        keywords: row.keywords == null ? '' : String(row.keywords),
      }))
  }

  public listDistinctPaths(treeType: string): string[] {
    return (
      this.db
        .prepare('SELECT DISTINCT path FROM nodes WHERE tree_type = ? ORDER BY path ASC')
        .all(treeType) as Array<{ path: string }>
    ).map((row) => String(row.path))
  }

  public listMergeRecords(limit = 20): Array<{
    id: number
    tree_type: string
    summary_node_id: number
    source_ids: string[]
    summary: string
    created_at: number
    reverted_at: number | null
  }> {
    return this.db
      .prepare('SELECT * FROM merges ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.trunc(limit)))
      .map((row) => ({
        id: Number(row.id),
        tree_type: String(row.tree_type),
        summary_node_id: Number(row.summary_node_id),
        source_ids: parseStringArray(row.source_ids),
        summary: String(row.summary ?? ''),
        created_at: Number(row.created_at ?? 0),
        reverted_at: row.reverted_at == null ? null : Number(row.reverted_at),
      }))
  }

  public applyMerge(input: {
    treeType: string
    path: string
    name: string
    summary: string
    keywords: string
    sourceIds: string[]
    reinforceCount?: number
  }): MergeRecord | null {
    const ids = [...new Set(input.sourceIds.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0))]
    if (ids.length < 2) return null
    const summary = String(input.summary ?? '').trim()
    if (summary.length < 4) return null

    const placeholders = ids.map(() => '?').join(', ')
    const rows = this.db
      .prepare(
        `SELECT id, tree_type, status, merged_into, is_pinned, is_leaf, scope, char_id FROM nodes WHERE id IN (${placeholders})`,
      )
      .all(...ids)
    if (rows.length !== ids.length) return null
    for (const row of rows) {
      if (String(row.tree_type) !== input.treeType) return null
      if (String(row.status) !== 'confirmed') return null
      if (Number(row.is_leaf) !== 1 || Number(row.is_pinned) !== 0 || row.merged_into != null) return null
    }

    const now = Date.now()
    const parentPath = normalizeTreePath(input.path)
    const reinforce = Math.max(1, Math.trunc(input.reinforceCount ?? ids.length))
    const derived = derivePartition({ treeType: input.treeType, dirPath: parentPath, name: input.name })
    const visibility: MemoryVisibility = input.treeType === 'global' ? 'global' : 'workspace'
    const family: MemoryFamily = derived.scope === 'work' ? 'work' : 'chat'

    return this.withTransaction(() => {
      let parentId: number | null = null
      let walked = ''
      for (const seg of parsePathSegments(parentPath)) {
        walked += `/${seg}`
        parentId = this.ensureDirectory(input.treeType, parentId, `${walked}/`, seg, 'auto', visibility, family)
      }

      let name = String(input.name ?? '').trim() || '归并摘要'
      const exists = this.db.prepare('SELECT 1 FROM nodes WHERE tree_type = ? AND path = ? AND name = ?')
      let suffix = 1
      while (exists.get(input.treeType, parentPath, name) !== undefined) {
        suffix += 1
        name = `${String(input.name ?? '归并摘要').trim() || '归并摘要'}（归并${suffix}）`
        if (suffix > 50) return null
      }

      const inserted = this.db
        .prepare(`
          INSERT INTO nodes (
            tree_type, parent_id, path, name, is_leaf, content, keywords, scope, char_id,
            visibility, family, content_hash, reinforce_count, is_pinned, source, status, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'auto', 'confirmed', ?, ?)
        `)
        .run(
          input.treeType,
          parentId,
          parentPath,
          name,
          summary,
          input.keywords ?? '',
          derived.scope,
          derived.charId,
          visibility,
          family,
          normalizedContentHash(summary),
          reinforce,
          now,
          now,
        )
      const summaryNodeId = inserted.lastInsertRowid

      const fold = this.db.prepare("UPDATE nodes SET status = 'merged', merged_into = ?, updated_at = ? WHERE id = ?")
      for (const id of ids) fold.run(summaryNodeId, now, id)

      const mergeInsert = this.db
        .prepare(
          'INSERT INTO merges (tree_type, summary_node_id, source_ids, summary, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(input.treeType, summaryNodeId, JSON.stringify(ids), summary, now)

      return {
        mergeId: mergeInsert.lastInsertRowid,
        summaryNodeId: String(summaryNodeId),
        sourceIds: ids.map(String),
        summary,
      }
    })
  }

  public revertMerge(mergeId: number): { restored: number; removedSummary: boolean } | null {
    const id = Number(mergeId)
    if (!Number.isInteger(id) || id <= 0) return null
    const record = this.db.prepare('SELECT * FROM merges WHERE id = ?').get(id)
    if (!record || record.reverted_at != null) return null

    const sourceIds = parseStringArray(record.source_ids)
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n > 0)
    const summaryNodeId = Number(record.summary_node_id)
    const now = Date.now()

    return this.withTransaction(() => {
      const restore = this.db.prepare(
        "UPDATE nodes SET status = 'confirmed', merged_into = NULL, updated_at = ? WHERE id = ? AND status = 'merged'",
      )
      let restored = 0
      for (const sid of sourceIds) restored += restore.run(now, sid).changes
      const removed = this.db.prepare('DELETE FROM nodes WHERE id = ?').run(summaryNodeId)
      this.db.prepare('UPDATE merges SET reverted_at = ? WHERE id = ?').run(now, id)
      return { restored, removedSummary: removed.changes > 0 }
    })
  }

  public mergeSimilarDirectories(floor = 0.55): { mergedDirs: number; movedNodes: number } {
    interface DirRow {
      id: number
      tree_type: string
      parent_id: number | null
      path: string
      name: string
    }
    const dirs = this.db
      .prepare('SELECT id, tree_type, parent_id, path, name FROM nodes WHERE is_leaf = 0')
      .all() as unknown as DirRow[]
    if (dirs.length === 0) return { mergedDirs: 0, movedNodes: 0 }

    const groups = new Map<string, DirRow[]>()
    for (const dir of dirs) {
      const key = `${dir.tree_type}\u0000${dir.parent_id ?? 'root'}`
      const list = groups.get(key)
      if (list) list.push(dir)
      else groups.set(key, [dir])
    }

    const countUnder = this.db.prepare("SELECT COUNT(*) AS n FROM nodes WHERE tree_type = ? AND path LIKE ? || '%'")
    const sizeOf = (dir: DirRow): number =>
      Number((countUnder.get(dir.tree_type, dir.path) as { n: number } | undefined)?.n ?? 0)

    let mergedDirs = 0
    let movedNodes = 0
    for (const list of groups.values()) {
      if (list.length < 2) continue
      const ordered = [...list].sort((a, b) => sizeOf(b) - sizeOf(a) || a.id - b.id)
      const consumed = new Set<number>()
      for (let i = 0; i < ordered.length; i++) {
        const target = ordered[i]
        if (consumed.has(target.id)) continue
        for (let j = i + 1; j < ordered.length; j++) {
          const source = ordered[j]
          if (consumed.has(source.id) || segmentDice(target.name, source.name) < floor) continue
          const clash = this.db
            .prepare('SELECT 1 AS ok FROM nodes WHERE tree_type = ? AND path = ? AND name = ? AND is_leaf = 0')
            .get(target.tree_type, target.path, source.name)
          if (clash !== undefined) continue

          const moved = this.db
            .prepare("UPDATE nodes SET path = ? || substr(path, ?) WHERE tree_type = ? AND path LIKE ? || '%'")
            .run(target.path, source.path.length + 1, source.tree_type, source.path)
          this.db
            .prepare('UPDATE nodes SET parent_id = ? WHERE tree_type = ? AND parent_id = ?')
            .run(target.id, source.tree_type, source.id)
          this.db.prepare('DELETE FROM nodes WHERE id = ?').run(source.id)
          consumed.add(source.id)
          mergedDirs += 1
          movedNodes += moved.changes
        }
      }
    }
    return { mergedDirs, movedNodes }
  }

  public close(): void {
    if (this.db.open) this.db.close()
  }

  private rowToNode(row: Record<string, unknown>): StoredMemoryNode {
    const treeType = String(row.tree_type)
    const dirPath = String(row.path)
    const name = String(row.name)
    const explicitScope = String(row.scope ?? '').trim()
    const derived = explicitScope ? null : derivePartition({ treeType, dirPath, name })
    const scope = (isPartition(explicitScope) ? explicitScope : (derived?.scope ?? 'work')) as MemoryPartition
    const explicitChar = normalizeCharId(row.char_id)
    const charId = explicitChar || (derived ?? derivePartition({ treeType, dirPath, name })).charId
    const status = String(row.status ?? 'confirmed') as MemoryStatusV3
    const visibilityRaw = String(row.visibility ?? '').trim()
    const visibility: MemoryVisibility =
      visibilityRaw === 'global' || visibilityRaw === 'workspace'
        ? visibilityRaw
        : treeType === 'global'
          ? 'global'
          : 'workspace'
    const familyRaw = String(row.family ?? '').trim()
    const family: MemoryFamily =
      familyRaw === 'chat' || familyRaw === 'work' ? familyRaw : scope === 'work' ? 'work' : 'chat'
    const mergedInto = row.merged_into == null ? null : String(row.merged_into)
    const validTo = row.valid_to == null ? null : Number(row.valid_to)

    return {
      id: String(row.id),
      tree_type: treeType,
      bank_id: treeType,
      parent_id: row.parent_id == null ? null : String(row.parent_id),
      path: dirPath,
      name,
      is_leaf: Number(row.is_leaf ?? 0),
      content: row.content == null ? null : String(row.content),
      keywords: row.keywords == null ? null : String(row.keywords),
      scope,
      char_id: charId,
      tags: row.tags == null ? null : String(row.tags),
      reinforce_count: Number(row.reinforce_count ?? 0),
      is_pinned: Number(row.is_pinned ?? 0),
      source: String(row.source ?? 'manual'),
      status,
      last_injected_at: Number(row.last_injected_at ?? 0),
      merged_into: mergedInto,
      superseded_by: status === 'superseded' ? mergedInto : null,
      created_at: Number(row.created_at ?? 0),
      updated_at: Number(row.updated_at ?? 0),
      ext_key: row.ext_key == null ? null : String(row.ext_key),
      visibility,
      family,
      mem_type: row.mem_type == null ? undefined : String(row.mem_type),
      fact_kind: row.fact_kind == null ? undefined : (String(row.fact_kind) as FactKind),
      priority: Number(row.priority ?? 0),
      scene_name: row.scene_name == null ? null : String(row.scene_name),
      workspace_id: row.workspace_id == null ? null : String(row.workspace_id),
      repo_key: row.repo_key == null ? null : String(row.repo_key),
      applicability: row.applicability == null ? null : String(row.applicability),
      origin_harness: row.harness == null ? null : String(row.harness),
      branch: row.branch == null ? null : String(row.branch),
      origin_session: row.session_id == null ? null : String(row.session_id),
      content_hash: row.content_hash == null ? null : String(row.content_hash),
      validity: validityOfStatus(status),
      valid_from: row.valid_from == null ? null : Number(row.valid_from),
      valid_until: validTo,
      valid_to: validTo,
      persistence: row.persistence == null ? null : String(row.persistence),
      metadata: parseJsonObject(row.metadata_json),
    }
  }

  private rowToPage(row: Record<string, unknown>): PageRecord {
    return {
      id: String(row.id),
      bank_id: String(row.bank_id),
      scope: String(row.scope) as MemoryPartition,
      family: String(row.family) as MemoryFamily,
      char_id: normalizeCharId(row.char_id),
      slug: String(row.slug),
      title: String(row.title),
      kind: String(row.kind ?? 'topic'),
      body: String(row.body ?? ''),
      source_node_ids: parseStringArray(row.source_node_ids),
      tags: parseStringArray(row.tags),
      version: Number(row.version ?? 1),
      stale: Number(row.stale ?? 0) !== 0,
      created_at: Number(row.created_at ?? 0),
      updated_at: Number(row.updated_at ?? 0),
    }
  }

  private rowToIngestDoc(row: Record<string, unknown>): IngestDocRecord {
    return {
      doc_id: String(row.doc_id),
      bank_id: String(row.bank_id),
      source: row.source == null ? null : String(row.source),
      title: row.title == null ? null : String(row.title),
      path: row.path == null ? null : String(row.path),
      content_hash: row.content_hash == null ? null : String(row.content_hash),
      status: String(row.status ?? 'ingested'),
      chunk_count: Number(row.chunk_count ?? 0),
      metadata: parseJsonObject(row.metadata_json),
      ingested_at: Number(row.ingested_at ?? 0),
      updated_at: Number(row.updated_at ?? 0),
    }
  }
}
