import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryDB } from '../src/core/db.js'
import { openDatabase } from '../src/sqlite.js'
import { ensureVectorSchema, upsertVectors } from '../src/vector.js'

const tempDirs: string[] = []
const openDbs: MemoryDB[] = []

function makeDbPath(name = 'tlmemory.db'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlmem-v3-db-'))
  tempDirs.push(dir)
  return path.join(dir, name)
}

function track(db: MemoryDB): MemoryDB {
  openDbs.push(db)
  return db
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close()
    } catch {
      /* already closed */
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function seedV2Database(dbPath: string): {
  rpId: number
  coreId: number
  workId: number
  supersededId: number
  mergeId: number
} {
  const raw = openDatabase(dbPath)
  const now = 1_700_000_000_000
  raw.exec(`
    CREATE TABLE nodes (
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
      merged_into INTEGER,
      scope TEXT NOT NULL DEFAULT '',
      char_id TEXT NOT NULL DEFAULT '',
      tags TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (tree_type, path, name)
    );
    CREATE INDEX idx_nodes_tree_path ON nodes(tree_type, path);
    CREATE INDEX idx_nodes_merged_into ON nodes(merged_into);
    CREATE INDEX idx_nodes_partition ON nodes(scope, char_id);
    CREATE INDEX idx_nodes_pinned ON nodes(scope, char_id, is_pinned);

    CREATE TABLE projects (
      scope TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      root TEXT,
      is_manual INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE merges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tree_type TEXT NOT NULL,
      summary_node_id INTEGER NOT NULL,
      source_ids TEXT NOT NULL,
      summary TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      reverted_at INTEGER
    );

    CREATE VIRTUAL TABLE memory_fts USING fts5(
      tree_type, path, name, content, keywords, tags,
      tokenize = 'trigram'
    );

    CREATE TRIGGER trg_nodes_ai AFTER INSERT ON nodes BEGIN
      INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords, tags)
      VALUES (new.id, new.tree_type, new.path, new.name, new.content, new.keywords, COALESCE(new.tags, ''));
    END;
    CREATE TRIGGER trg_nodes_ad AFTER DELETE ON nodes BEGIN
      DELETE FROM memory_fts WHERE rowid = old.id;
    END;
    CREATE TRIGGER trg_nodes_au AFTER UPDATE ON nodes BEGIN
      DELETE FROM memory_fts WHERE rowid = old.id;
      INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords, tags)
      VALUES (new.id, new.tree_type, new.path, new.name, new.content, new.keywords, COALESCE(new.tags, ''));
    END;
  `)

  const insert = raw.prepare(`
    INSERT INTO nodes (tree_type, parent_id, path, name, is_leaf, content, keywords, scope, char_id, tags, status, merged_into, created_at, updated_at)
    VALUES (?, NULL, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const rpId = insert.run(
    'global',
    '/rp/firefly/bond/',
    '橡木蛋糕卷',
    '流萤最喜欢的甜点是橡木蛋糕卷',
    '流萤 甜点',
    'rp',
    'firefly',
    '橡木蛋糕卷',
    'confirmed',
    null,
    now,
    now,
  ).lastInsertRowid

  const coreId = insert.run(
    'global',
    '/core/persona/',
    '回复语言',
    '默认使用简洁中文回复用户',
    '语言 中文',
    'core',
    '',
    '回复语言',
    'confirmed',
    null,
    now,
    now,
  ).lastInsertRowid

  const workId = insert.run(
    'repo:abc123def456',
    '/work/architecture/',
    '存储引擎',
    'tlmemory 使用 node:sqlite 作为持久层驱动',
    'sqlite 驱动',
    'work',
    '',
    '存储引擎',
    'confirmed',
    null,
    now,
    now,
  ).lastInsertRowid

  const supersededId = insert.run(
    'repo:abc123def456',
    '/work/architecture/',
    '旧驱动方案',
    '曾经使用 better-sqlite3 原生模块',
    'better-sqlite3',
    'work',
    '',
    'better-sqlite3',
    'superseded',
    workId,
    now,
    now,
  ).lastInsertRowid

  raw.prepare('INSERT INTO projects (scope, name, root, is_manual, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)').run(
    'repo:abc123def456',
    'demo-repo',
    'D:/Code/demo-repo',
    now,
    now,
  )

  const mergeId = raw
    .prepare(
      'INSERT INTO merges (tree_type, summary_node_id, source_ids, summary, created_at, reverted_at) VALUES (?, ?, ?, ?, ?, NULL)',
    )
    .run('repo:abc123def456', workId, JSON.stringify([supersededId]), 'replaced by node:sqlite', now).lastInsertRowid

  ensureVectorSchema(raw)
  upsertVectors(raw, 'bge-m3', 4, [
    {
      nodeId: rpId,
      treeType: 'global',
      vec: new Int8Array([1, -2, 3, -4]),
      contentHash: 'vec-hash-rp',
    },
  ], now)

  raw.close()
  return { rpId, coreId, workId, supersededId, mergeId }
}

const EXPECTED_V3_COLUMNS = [
  'ext_key',
  'visibility',
  'family',
  'mem_type',
  'fact_kind',
  'priority',
  'scene_name',
  'workspace_id',
  'repo_key',
  'applicability',
  'harness',
  'branch',
  'session_id',
  'content_hash',
  'valid_from',
  'valid_to',
  'persistence',
  'metadata_json',
]

const EXPECTED_V3_TABLES = [
  'meta',
  'embedding_meta',
  'pages',
  'graph_nodes',
  'graph_edges',
  'graph_concepts',
  'graph_projected_records',
  'graph_projection_jobs',
  'ingest_docs',
  'l1_receipts',
  'conflict_pending',
  'conflict_rejected',
  'token_cost',
]

describe('v3 schema migration & MemoryDB core CRUD', () => {
  it('migrates a seeded v2 SQLite database in place without dropping ids, rp scope, char_id, merges, or node_vec', () => {
    const dbPath = makeDbPath('v2-seeded.db')
    const seeded = seedV2Database(dbPath)

    const db = track(new MemoryDB(dbPath))
    const rp = db.getNode(String(seeded.rpId))
    const core = db.getNode(String(seeded.coreId))
    const work = db.getNode(String(seeded.workId))

    expect(rp).not.toBeNull()
    expect(rp!.id).toBe(String(seeded.rpId))
    expect(rp!.scope).toBe('rp')
    expect(rp!.char_id).toBe('firefly')
    expect(rp!.visibility).toBe('global')
    expect(rp!.family).toBe('chat')

    expect(core!.visibility).toBe('global')
    expect(core!.family).toBe('chat')
    expect(work!.visibility).toBe('workspace')
    expect(work!.family).toBe('work')

    expect(db.getMeta('schema_version')).toBe('3')
    expect(db.listMergeRecords(10)).toHaveLength(1)
    expect(db.listMergeRecords(10)[0].id).toBe(seeded.mergeId)
    expect(db.vectors.load('bge-m3')).toHaveLength(1)
    expect(db.vectors.load('bge-m3')[0].nodeId).toBe(seeded.rpId)
    expect(Array.from(db.vectors.load('bge-m3')[0].vec)).toEqual([1, -2, 3, -4])

    db.close()

    const inspect = openDatabase(dbPath)
    const cols = (inspect.pragma('table_info(nodes)') as Array<{ name: string }>).map((c) => c.name)
    for (const col of EXPECTED_V3_COLUMNS) {
      expect(cols).toContain(col)
    }
    const tables = (
      inspect.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((r) => r.name)
    for (const table of EXPECTED_V3_TABLES) {
      expect(tables).toContain(table)
    }
    const extIdx = inspect
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_nodes_ext_key'")
      .get() as { sql: string } | undefined
    expect(extIdx?.sql).toMatch(/UNIQUE INDEX/i)
    expect(extIdx?.sql).toMatch(/WHERE\s+ext_key\s+IS\s+NOT\s+NULL/i)

    // Existing superseded row must have been purged from memory_fts on migration
    const staleFts = inspect.prepare('SELECT rowid FROM memory_fts WHERE rowid = ?').get(seeded.supersededId)
    expect(staleFts).toBeUndefined()
    const activeFts = inspect.prepare('SELECT rowid FROM memory_fts WHERE rowid = ?').get(seeded.workId)
    expect(activeFts).toEqual({ rowid: seeded.workId })
    inspect.close()
  })

  it('keeps re-running migration idempotent and self-heals partial v3 upgrades', () => {
    const dbPath = makeDbPath('idempotent.db')
    const seeded = seedV2Database(dbPath)

    // Simulate a partial upgrade where only ext_key and visibility were added
    const raw = openDatabase(dbPath)
    raw.exec('ALTER TABLE nodes ADD COLUMN ext_key TEXT')
    raw.exec("ALTER TABLE nodes ADD COLUMN visibility TEXT NOT NULL DEFAULT 'workspace'")
    raw.prepare("UPDATE nodes SET ext_key = 'legacy:rp', visibility = 'workspace' WHERE id = ?").run(seeded.rpId)
    raw.close()

    const first = track(new MemoryDB(dbPath))
    const afterFirst = first.getNode(String(seeded.rpId))!
    expect(afterFirst.ext_key).toBe('legacy:rp')
    expect(afterFirst.visibility).toBe('workspace')
    expect(afterFirst.family).toBe('chat')
    first.close()

    const second = track(new MemoryDB(dbPath))
    const afterSecond = second.getNode(String(seeded.rpId))!
    expect(afterSecond.id).toBe(String(seeded.rpId))
    expect(afterSecond.ext_key).toBe('legacy:rp')
    expect(afterSecond.visibility).toBe('workspace')
    expect(second.vectors.load('bge-m3')).toHaveLength(1)
  })

  it('sets WAL, busy_timeout=5000, foreign_keys=ON, and synchronous=NORMAL', () => {
    const dbPath = makeDbPath('pragmas.db')
    const db = track(new MemoryDB(dbPath))
    const raw = (db as unknown as { db: ReturnType<typeof openDatabase> }).db

    const journal = (raw.pragma('journal_mode') as Array<{ journal_mode: string }>)[0]?.journal_mode
    const busyTimeout = (raw.pragma('busy_timeout') as Array<{ timeout: number }>)[0]?.timeout
    const foreignKeys = (raw.pragma('foreign_keys') as Array<{ foreign_keys: number }>)[0]?.foreign_keys
    const synchronous = (raw.pragma('synchronous') as Array<{ synchronous: number }>)[0]?.synchronous

    expect(journal.toLowerCase()).toBe('wal')
    expect(busyTimeout).toBe(5000)
    expect(foreignKeys).toBe(1)
    expect(synchronous).toBe(1)
    expect(db.getMeta('schema_version')).toBe('3')
  })

  it('upsertByExtKey inserts once, updates in place preserving id, and auto-disambiguates name collisions', () => {
    const db = track(new MemoryDB(':memory:'))

    const inserted = db.upsertByExtKey({
      extKey: 'ext:rule-1',
      bankId: 'repo:111111111111',
      visibility: 'workspace',
      family: 'work',
      memType: 'project_rule',
      sceneName: 'build',
      factKind: 'world',
      priority: 10,
      name: '构建规则',
      content: '使用 pnpm build 执行打包',
      keywords: ['pnpm', 'build'],
      workspaceId: 'd:/code/demo',
      repoKey: 'repo:111111111111',
      harness: 'antigravity',
      branch: 'main',
      sessionId: 'sess-1',
      persistence: 'permanent',
      metadata: { origin: 'import', rank: 1 },
    })

    expect(inserted.id).toMatch(/^\d+$/)
    expect(inserted.ext_key).toBe('ext:rule-1')
    expect(inserted.path).toBe('/work/project_rule/build/')
    expect(inserted.scope).toBe('work')
    expect(inserted.visibility).toBe('workspace')
    expect(inserted.family).toBe('work')
    expect(inserted.mem_type).toBe('project_rule')
    expect(inserted.fact_kind).toBe('world')
    expect(inserted.priority).toBe(10)
    expect(inserted.content_hash).toBe(db.contentHashOf(inserted.content!))
    expect(inserted.origin_harness).toBe('antigravity')
    expect(inserted.origin_session).toBe('sess-1')
    expect(inserted.metadata).toEqual({ origin: 'import', rank: 1 })

    const updated = db.upsertByExtKey({
      extKey: 'ext:rule-1',
      bankId: 'repo:111111111111',
      visibility: 'workspace',
      family: 'work',
      memType: 'project_rule',
      sceneName: 'build',
      name: '构建规则',
      content: '使用 pnpm --filter dsh-plugin-tlmemory build 执行打包',
      priority: 20,
    })

    expect(updated.id).toBe(inserted.id)
    expect(updated.content).toBe('使用 pnpm --filter dsh-plugin-tlmemory build 执行打包')
    expect(updated.priority).toBe(20)
    expect(updated.name).toBe('构建规则')

    // Distinct ext_key colliding on (tree_type, path, name) auto-disambiguates with shortId instead of throwing
    const collided = db.upsertByExtKey({
      extKey: 'ext:rule-2',
      bankId: 'repo:111111111111',
      visibility: 'workspace',
      family: 'work',
      memType: 'project_rule',
      sceneName: 'build',
      name: '构建规则',
      content: 'CI 中禁止使用 npm install',
    })

    expect(collided.id).not.toBe(inserted.id)
    expect(collided.name).not.toBe('构建规则')
    expect(collided.name).toMatch(/^构建规则-[a-f0-9]{8}$/)

    // Re-upserting collided ext_key remains idempotent
    const collidedAgain = db.upsertByExtKey({
      extKey: 'ext:rule-2',
      bankId: 'repo:111111111111',
      visibility: 'workspace',
      family: 'work',
      memType: 'project_rule',
      sceneName: 'build',
      name: '构建规则',
      content: 'CI 中禁止使用 npm install 或 yarn',
    })
    expect(collidedAgain.id).toBe(collided.id)
    expect(collidedAgain.name).toBe(collided.name)
    expect(collidedAgain.content).toBe('CI 中禁止使用 npm install 或 yarn')

    const leaves = db.getAllNodes('repo:111111111111').filter((n) => n.is_leaf === 1)
    expect(leaves).toHaveLength(2)
  })

  it('softRetireNode removes rows from FTS, preserves text, records merges on replacement, and restoreNode brings them back', () => {
    const dbPath = makeDbPath('retire.db')
    const db = track(new MemoryDB(dbPath))

    const oldNode = db.upsertByExtKey({
      extKey: 'ext:old',
      bankId: 'repo:222222222222',
      visibility: 'workspace',
      family: 'work',
      memType: 'work_fact',
      sceneName: 'deploy',
      name: '旧部署脚本',
      content: '旧服务部署依赖 xq97mz 启动',
      metadata: { origin: 'manual' },
    })
    const newNode = db.upsertByExtKey({
      extKey: 'ext:new',
      bankId: 'repo:222222222222',
      visibility: 'workspace',
      family: 'work',
      memType: 'work_fact',
      sceneName: 'deploy',
      name: '新部署脚本',
      content: '新服务部署统一走 pnpm release',
    })
    const standalone = db.upsertByExtKey({
      extKey: 'ext:retire-only',
      bankId: 'repo:222222222222',
      visibility: 'workspace',
      family: 'work',
      memType: 'work_fact',
      sceneName: 'deploy',
      name: '已废弃端口',
      content: '废弃监听端口 zk82wr',
    })

    expect(db.search('xq97mz', { partitions: ['work', 'core'] })).toHaveLength(1)
    expect(db.search('zk82wr', { partitions: ['work', 'core'] })).toHaveLength(1)

    expect(db.softRetireNode(oldNode.id, 'replaced by pnpm release', newNode.id)).toBe(true)
    const afterSupersede = db.getNode(oldNode.id)!
    expect(afterSupersede.status).toBe('superseded')
    expect(afterSupersede.content).toBe('旧服务部署依赖 xq97mz 启动')
    expect(afterSupersede.merged_into).toBe(newNode.id)
    expect(afterSupersede.metadata?.origin).toBe('manual')
    expect(afterSupersede.metadata?.tl_retire_reason).toBe('replaced by pnpm release')
    expect(db.search('xq97mz', { partitions: ['work', 'core'] })).toHaveLength(0)

    const merges = db.listMergeRecords(10)
    expect(merges).toHaveLength(1)
    expect(merges[0].summary_node_id).toBe(Number(newNode.id))
    expect(merges[0].source_ids).toEqual([oldNode.id])
    expect(merges[0].summary).toBe('replaced by pnpm release')
    expect(merges[0].reverted_at).toBeNull()

    expect(db.softRetireNode(standalone.id, 'port removed')).toBe(true)
    const afterRetire = db.getNode(standalone.id)!
    expect(afterRetire.status).toBe('retired')
    expect(afterRetire.content).toBe('废弃监听端口 zk82wr')
    expect(db.search('zk82wr', { partitions: ['work', 'core'] })).toHaveLength(0)
    expect(db.listMergeRecords(10)).toHaveLength(1)

    // Verify FTS table itself no longer contains either retired/superseded rowid
    const inspect = openDatabase(dbPath)
    expect(inspect.prepare('SELECT rowid FROM memory_fts WHERE rowid = ?').get(Number(oldNode.id))).toBeUndefined()
    expect(inspect.prepare('SELECT rowid FROM memory_fts WHERE rowid = ?').get(Number(standalone.id))).toBeUndefined()
    inspect.close()

    // Restore both and verify FTS + merges rollback marker
    expect(db.restoreNode(oldNode.id)).toBe(true)
    expect(db.getNode(oldNode.id)!.status).toBe('confirmed')
    expect(db.getNode(oldNode.id)!.merged_into).toBeNull()
    expect(db.getNode(oldNode.id)!.metadata).toEqual({ origin: 'manual' })
    expect(db.search('xq97mz', { partitions: ['work', 'core'] })).toHaveLength(1)
    expect(db.listMergeRecords(10)[0].reverted_at).not.toBeNull()

    expect(db.restoreNode(standalone.id)).toBe(true)
    expect(db.getNode(standalone.id)!.status).toBe('confirmed')
    expect(db.search('zk82wr', { partitions: ['work', 'core'] })).toHaveLength(1)
  })

  it('softRetireNode rejects directories, already-historical rows, and cross-bank replacements', () => {
    const db = track(new MemoryDB(':memory:'))
    const leafA = db.upsertByExtKey({
      extKey: 'guard:a',
      bankId: 'repo:aaaa',
      visibility: 'workspace',
      family: 'work',
      memType: 'work_fact',
      sceneName: 'guards',
      name: '节点A',
      content: 'bank a content',
    })
    const leafB = db.upsertByExtKey({
      extKey: 'guard:b',
      bankId: 'repo:bbbb',
      visibility: 'workspace',
      family: 'work',
      memType: 'work_fact',
      sceneName: 'guards',
      name: '节点B',
      content: 'bank b content',
    })
    const dirNode = db.getAllNodes('repo:aaaa').find((n) => n.is_leaf === 0)!

    // Directory guard
    expect(() => db.softRetireNode(dirNode.id, 'cannot retire dir')).toThrow(/directory/i)

    // Cross-bank replacement guard
    expect(() => db.softRetireNode(leafA.id, 'cross bank', leafB.id)).toThrow(/bank/i)
    expect(db.getNode(leafA.id)!.status).toBe('confirmed')
    expect(db.listMergeRecords(10)).toHaveLength(0)

    // Already-historical guard (must not overwrite tl_retired_at or duplicate merges rows)
    const leafA2 = db.upsertByExtKey({
      extKey: 'guard:a2',
      bankId: 'repo:aaaa',
      visibility: 'workspace',
      family: 'work',
      memType: 'work_fact',
      sceneName: 'guards',
      name: '节点A2',
      content: 'bank a replacement',
    })
    expect(db.softRetireNode(leafA.id, 'first retire', leafA2.id)).toBe(true)
    const retiredAt = db.getNode(leafA.id)!.metadata?.tl_retired_at
    expect(db.softRetireNode(leafA.id, 'second retire', leafA2.id)).toBe(false)
    expect(db.getNode(leafA.id)!.metadata?.tl_retired_at).toBe(retiredAt)
    expect(db.getNode(leafA.id)!.metadata?.tl_retire_reason).toBe('first retire')
    expect(db.listMergeRecords(10)).toHaveLength(1)
  })

  it('mergeOrphanScopes preserves all v3 columns, remaps merged_into, and refreshes content_hash on overwrite', () => {
    const dbPath = makeDbPath('merge-orphan-v3.db')
    const db = track(new MemoryDB(dbPath))
    const raw = (db as unknown as { db: ReturnType<typeof openDatabase> }).db

    // Unique leaf moved from orphan -> target (tests ext_key uniqueness + all v3 columns + merged_into remap)
    const movedSummary = db.upsertByExtKey({
      extKey: 'orphan:summary',
      bankId: 'repo:orphan',
      visibility: 'workspace',
      family: 'work',
      memType: 'project_rule',
      factKind: 'world',
      priority: 42,
      sceneName: 'migration',
      workspaceId: 'd:/code/orphan',
      repoKey: 'repo:orphan',
      applicability: 'always',
      harness: 'codex',
      branch: 'feat/x',
      sessionId: 'sess-99',
      validFrom: 1000,
      validTo: 9000,
      persistence: 'permanent',
      metadata: { keep: 'yes', num: 7 },
      name: '迁移汇总规则',
      content: '孤儿作用域里的新规则',
      tags: ['迁移规则锚点'],
    })
    const movedRetired = db.upsertByExtKey({
      extKey: 'orphan:old',
      bankId: 'repo:orphan',
      visibility: 'workspace',
      family: 'work',
      memType: 'project_rule',
      sceneName: 'migration',
      name: '迁移旧规则',
      content: '已经被替代的旧规则',
    })
    expect(db.softRetireNode(movedRetired.id, 'replaced', movedSummary.id)).toBe(true)

    // Colliding leaf where orphan row is newer -> overwrites target content, tags, and content_hash
    const targetColliding = db.upsertByExtKey({
      extKey: 'target:collide',
      bankId: 'repo:target',
      visibility: 'workspace',
      family: 'work',
      memType: 'work_fact',
      sceneName: 'overlap',
      name: '冲突条目',
      content: '目标旧内容',
      tags: ['旧标签锚点'],
    })
    const orphanColliding = db.upsertByExtKey({
      extKey: 'orphan:collide',
      bankId: 'repo:orphan',
      visibility: 'workspace',
      family: 'work',
      memType: 'work_fact',
      sceneName: 'overlap',
      name: '冲突条目',
      content: '孤儿新内容',
      tags: ['新标签锚点'],
    })
    raw.prepare('UPDATE nodes SET updated_at = 1000 WHERE id = ?').run(Number(targetColliding.id))
    raw.prepare('UPDATE nodes SET updated_at = 5000, content_hash = ? WHERE id = ?').run(
      'stale-hash',
      Number(orphanColliding.id),
    )

    const results = db.mergeOrphanScopes({
      keepScope: 'repo:target',
      fallbackScope: 'repo:target',
      isScopeAllowed: (s) => s === 'repo:target',
    })
    expect(results).toHaveLength(1)
    expect(results[0].from).toBe('repo:orphan')
    expect(results[0].to).toBe('repo:target')
    expect(results[0].mergedLeaves).toBe(1)

    const targetLeaves = db.getAllNodes('repo:target').filter((n) => n.is_leaf === 1)
    const migratedSummary = targetLeaves.find((n) => n.ext_key === 'orphan:summary')!
    expect(migratedSummary).toBeDefined()
    expect(migratedSummary.visibility).toBe('workspace')
    expect(migratedSummary.family).toBe('work')
    expect(migratedSummary.mem_type).toBe('project_rule')
    expect(migratedSummary.fact_kind).toBe('world')
    expect(migratedSummary.priority).toBe(42)
    expect(migratedSummary.scene_name).toBe('migration')
    expect(migratedSummary.workspace_id).toBe('d:/code/orphan')
    expect(migratedSummary.repo_key).toBe('repo:orphan')
    expect(migratedSummary.applicability).toBe('always')
    expect(migratedSummary.origin_harness).toBe('codex')
    expect(migratedSummary.branch).toBe('feat/x')
    expect(migratedSummary.origin_session).toBe('sess-99')
    expect(migratedSummary.valid_from).toBe(1000)
    expect(migratedSummary.valid_to).toBe(9000)
    expect(migratedSummary.persistence).toBe('permanent')
    expect(migratedSummary.metadata).toEqual({ keep: 'yes', num: 7 })
    expect(migratedSummary.tags).toBe('迁移规则锚点')

    const migratedRetired = targetLeaves.find((n) => n.ext_key === 'orphan:old')!
    expect(migratedRetired.status).toBe('superseded')
    expect(migratedRetired.merged_into).toBe(migratedSummary.id)

    const overwritten = db.getNode(targetColliding.id)!
    expect(overwritten.content).toBe('孤儿新内容')
    expect(overwritten.content_hash).toBe(db.contentHashOf('孤儿新内容'))
    expect(overwritten.tags).toBe('新标签锚点')
    expect(db.getAllNodes('repo:orphan')).toHaveLength(0)
  })

  it('listNodesFiltered enforces visibility, family, partitions, charId, harness, bankId, status, and includeHistorical', () => {
    const db = track(new MemoryDB(':memory:'))

    const globalCore = db.upsertByExtKey({
      extKey: 'f:core',
      bankId: 'global',
      visibility: 'global',
      family: 'chat',
      scope: 'core',
      memType: 'user_info',
      harness: 'antigravity',
      name: '用户画像',
      content: '用户偏好 TypeScript 严格模式',
    })
    const globalRp = db.upsertByExtKey({
      extKey: 'f:rp',
      bankId: 'global',
      visibility: 'global',
      family: 'chat',
      scope: 'rp',
      charId: 'firefly',
      memType: 'episodic',
      harness: 'tlrp',
      name: '羁绊事件',
      content: '与流萤约定看流星雨',
    })
    const globalLore = db.upsertByExtKey({
      extKey: 'f:lore',
      bankId: 'global',
      visibility: 'global',
      family: 'chat',
      scope: 'lore',
      charId: 'kafka',
      memType: 'episodic',
      harness: 'tlrp',
      name: '卡芙卡设定',
      content: '星核猎手成员之一',
    })
    const wsWork = db.upsertByExtKey({
      extKey: 'f:work',
      bankId: 'repo:aaaa11112222',
      visibility: 'workspace',
      family: 'work',
      scope: 'work',
      memType: 'work_fact',
      harness: 'codex',
      name: '测试命令',
      content: '使用 pnpm test 运行单元测试',
    })
    const wsRetired = db.upsertByExtKey({
      extKey: 'f:work-old',
      bankId: 'repo:aaaa11112222',
      visibility: 'workspace',
      family: 'work',
      scope: 'work',
      memType: 'work_fact',
      harness: 'codex',
      name: '旧测试命令',
      content: '不再使用 jest 运行测试',
    })
    db.softRetireNode(wsRetired.id, 'migrated to vitest')

    expect(db.listNodesFiltered({ visibility: 'global', leavesOnly: true }).map((n) => n.id).sort()).toEqual(
      [globalCore.id, globalRp.id, globalLore.id].sort(),
    )
    expect(db.listNodesFiltered({ visibility: 'workspace', leavesOnly: true }).map((n) => n.id)).toEqual([wsWork.id])
    expect(
      db.listNodesFiltered({ partitions: ['work', 'core'], leavesOnly: true }).map((n) => n.id).sort(),
    ).toEqual([globalCore.id, wsWork.id].sort())
    expect(
      db.listNodesFiltered({ partitions: ['rp', 'lore', 'core'], charId: 'firefly', leavesOnly: true }).map((n) => n.id).sort(),
    ).toEqual([globalCore.id, globalRp.id].sort())
    expect(db.listNodesFiltered({ family: 'work', includeHistorical: true, leavesOnly: true }).map((n) => n.id).sort()).toEqual(
      [wsWork.id, wsRetired.id].sort(),
    )
    expect(db.listNodesFiltered({ harness: 'codex', leavesOnly: true }).map((n) => n.id)).toEqual([wsWork.id])
    expect(db.listNodesFiltered({ bankId: 'repo:aaaa11112222', status: 'retired', leavesOnly: true }).map((n) => n.id)).toEqual([
      wsRetired.id,
    ])
  })

  it('normalizes contentHashOf and locates matches via findByContentHash', () => {
    const db = track(new MemoryDB(':memory:'))
    const h1 = db.contentHashOf('  Hello   WORLD\r\n  Test  ')
    const h2 = db.contentHashOf('hello world test')
    expect(h1).toMatch(/^[a-f0-9]{64}$/)
    expect(h1).toBe(h2)

    const node = db.upsertByExtKey({
      extKey: 'h:1',
      bankId: 'global',
      visibility: 'global',
      family: 'work',
      memType: 'work_fact',
      name: '哈希测试',
      content: 'Hello   WORLD\r\nTest',
    })
    expect(db.findByContentHash(h2).map((n) => n.id)).toEqual([node.id])
    db.softRetireNode(node.id, 'retired')
    expect(db.findByContentHash(h2)).toEqual([])
    expect(db.findByContentHash(h2, { includeHistorical: true }).map((n) => n.id)).toEqual([node.id])
  })

  it('supports pages, token_cost aggregation, ingest_docs, and meta KV', () => {
    const db = track(new MemoryDB(':memory:'))

    const page1 = db.upsertPage({
      bank_id: 'repo:demo',
      scope: 'work',
      family: 'work',
      slug: 'architecture-overview',
      title: 'Architecture Overview',
      kind: 'overview',
      body: 'Initial summary',
      source_node_ids: ['1', '2'],
      tags: ['arch', 'sqlite'],
    })
    expect(page1.version).toBe(1)
    expect(page1.stale).toBe(false)
    expect(db.getPage(page1.id)?.slug).toBe('architecture-overview')
    expect(db.getPage('architecture-overview', 'repo:demo')?.title).toBe('Architecture Overview')

    const page2 = db.upsertPage({
      bank_id: 'repo:demo',
      scope: 'work',
      family: 'work',
      slug: 'architecture-overview',
      title: 'Architecture Overview v2',
      body: 'Updated summary',
      source_node_ids: ['1', '2', '3'],
      stale: true,
    })
    expect(page2.id).toBe(page1.id)
    expect(page2.version).toBe(2)
    expect(page2.stale).toBe(true)
    expect(page2.created_at).toBe(page1.created_at)
    expect(db.listPages({ bankId: 'repo:demo', stale: true })).toHaveLength(1)
    expect(db.listPages({ bankId: 'repo:demo', stale: false })).toHaveLength(0)

    // token_cost aggregation
    db.recordTokenCost({
      ts: 1000,
      kind: 'distill',
      model: 'gpt-4o-mini',
      provider: 'openai',
      harness: 'antigravity',
      bankId: 'repo:demo',
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.001,
    })
    db.recordTokenCost({
      ts: 2000,
      kind: 'distill',
      model: 'gpt-4o-mini',
      provider: 'openai',
      harness: 'codex',
      bankId: 'repo:demo',
      inputTokens: 200,
      outputTokens: 80,
      costUsd: 0.002,
    })
    db.recordTokenCost({
      ts: 3000,
      kind: 'embed',
      model: 'bge-m3',
      provider: 'local',
      inputTokens: 50,
      outputTokens: 0,
      costUsd: 0,
    })

    const allCost = db.getCostSummary()
    expect(allCost.totalCalls).toBe(3)
    expect(allCost.inputTokens).toBe(350)
    expect(allCost.outputTokens).toBe(130)
    expect(allCost.totalTokens).toBe(480)
    expect(allCost.costUsd).toBeCloseTo(0.003, 6)
    expect(allCost.byKind.distill.calls).toBe(2)
    expect(allCost.byModel['bge-m3'].totalTokens).toBe(50)

    const recentCost = db.getCostSummary(2000)
    expect(recentCost.totalCalls).toBe(2)
    expect(recentCost.inputTokens).toBe(250)
    expect(recentCost.totalTokens).toBe(330)
    expect(recentCost.costUsd).toBeCloseTo(0.002, 6)

    // ingest_docs
    const doc1 = db.upsertIngestDoc({
      doc_id: 'doc:readme',
      bank_id: 'repo:demo',
      source: 'file',
      title: 'README',
      path: 'README.md',
      content_hash: 'abc',
      chunk_count: 3,
      metadata: { lang: 'zh' },
      ingested_at: 5000,
    })
    const doc2 = db.upsertIngestDoc({
      doc_id: 'doc:readme',
      bank_id: 'repo:demo',
      source: 'file',
      title: 'README v2',
      content_hash: 'def',
      chunk_count: 5,
    })
    expect(doc2.ingested_at).toBe(doc1.ingested_at)
    expect(doc2.title).toBe('README v2')
    expect(doc2.chunk_count).toBe(5)
    expect(db.getIngestDoc('doc:readme')?.content_hash).toBe('def')

    // meta KV
    expect(db.getMeta('missing_key')).toBeNull()
    db.setMeta('last_compaction', '12345')
    expect(db.getMeta('last_compaction')).toBe('12345')
    db.setMeta('last_compaction', '67890')
    expect(db.getMeta('last_compaction')).toBe('67890')
  })

  it('preserves v2 CRUD, project registry, merge, and revert workflows', () => {
    const db = track(new MemoryDB(':memory:'))
    db.registerProject('repo:proj1', 'proj1', 'D:/Code/proj1')
    expect(db.hasProject('repo:proj1')).toBe(true)

    const a = db.upsertLeaf('repo:proj1', ['engineering', 'tests'], 'vitest', '单元测试统一使用 vitest', ['vitest'], {
      source: 'auto',
    })
    const b = db.upsertLeaf('repo:proj1', ['engineering', 'tests'], 'pnpm', '命令统一使用 pnpm test', ['pnpm'], {
      source: 'auto',
    })
    expect(db.search('vitest', { treeType: 'repo:proj1' })).toHaveLength(1)

    const merged = db.applyMerge({
      treeType: 'repo:proj1',
      path: '/engineering/tests/',
      name: '测试规范',
      summary: '统一使用 pnpm test 调用 vitest 单元测试',
      keywords: 'pnpm vitest',
      sourceIds: [a.id, b.id],
    })
    expect(merged).not.toBeNull()
    expect(db.getNode(a.id)!.status).toBe('merged')
    expect(db.revertMerge(merged!.mergeId)).toEqual({ restored: 2, removedSummary: true })
    expect(db.getNode(a.id)!.status).toBe('confirmed')
    expect(db.listProjects()[0].leafCount).toBe(2)
  })
})
