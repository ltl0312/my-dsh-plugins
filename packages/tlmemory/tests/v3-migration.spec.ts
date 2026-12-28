// packages/tlmemory/tests/v3-migration.spec.ts
// End-to-end TDD tests for scripts/migrate-from-prime-memory.mjs against synthetic temp fixtures.
// Never touches real ~/.dsh or ~/.tlmemory.

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizedContentHash } from '../src/core/db.js'
import { decodeMarkdownDoc } from '../src/core/markdown-store.js'
import { projectScopeOf } from '../src/workspaces.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const PKG_ROOT = path.resolve(__dirname, '..')
const SCRIPT_PATH = path.join(PKG_ROOT, 'scripts', 'migrate-from-prime-memory.mjs')

const DUMMY_LLM_KEY = 'sk-dummy-migrate-secret-99999999'
const DUMMY_EMBED_KEY = 'dummy-embed-key-88888888'

const tempDirs: string[] = []

function makeTempDir(prefix = 'tlmem-mig-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function snapshotTreeHashes(rootDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const rel = path.relative(rootDir, full).replace(/\\/g, '/')
      if (entry.isDirectory()) walk(full)
      else out[rel] = sha256File(full)
    }
  }
  walk(rootDir)
  return out
}

function runMigration(args: string[]): { stdout: string; stderr: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
      cwd: PKG_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, TLMEMORY_HOME: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { stdout, stderr: '', status: 0 }
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string }
    return {
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
      status: typeof e.status === 'number' ? e.status : 1,
    }
  }
}

interface FixturePaths {
  root: string
  sourceMemoryDir: string
  targetDbPath: string
  homeDir: string
  cordisPatchPath: string
  missingRepoPath: string
  realRepoPath: string
  realWorktreePath: string
  repoBankId: string
  missingBankId: string
  tombstonedContent: string
  tombstonedHash: string
}

function createFixture(): FixturePaths {
  const root = makeTempDir()
  const sourceMemoryDir = path.join(root, 'source-memory')
  const targetDbPath = path.join(root, 'tlmemory.db')
  const homeDir = path.join(root, 'tlmemory-home')
  const cordisPatchPath = path.join(root, 'cordis.patch.yml')
  const missingRepoPath = path.join(root, 'deleted-repo-does-not-exist')
  const realRepoPath = path.join(root, 'real-repo')
  const realWorktreePath = path.join(root, 'real-repo-wt')

  fs.mkdirSync(path.join(sourceMemoryDir, 'scenes', 'work'), { recursive: true })
  fs.mkdirSync(path.join(sourceMemoryDir, 'scenes', 'chat'), { recursive: true })
  fs.mkdirSync(realRepoPath, { recursive: true })

  // Initialize a real git repo + linked worktree to verify git-common-dir bank collapsing.
  execFileSync('git', ['init', '-b', 'main'], { cwd: realRepoPath, windowsHide: true, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: realRepoPath, windowsHide: true, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: realRepoPath, windowsHide: true, stdio: 'ignore' })
  fs.writeFileSync(path.join(realRepoPath, 'README.md'), '# test repo\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: realRepoPath, windowsHide: true, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: realRepoPath, windowsHide: true, stdio: 'ignore' })
  execFileSync('git', ['worktree', 'add', '-b', 'wt', realWorktreePath], {
    cwd: realRepoPath,
    windowsHide: true,
    stdio: 'ignore',
  })

  const repoBankId = projectScopeOf(realRepoPath)
  const missingBankId = projectScopeOf(missingRepoPath)

  // 1. Legacy v2 tlmemory.db (3 overlapping + 1 legacy-only)
  const legacyDb = new DatabaseSync(targetDbPath)
  legacyDb.exec(`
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
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      scope TEXT NOT NULL DEFAULT 'work',
      char_id TEXT NOT NULL DEFAULT '',
      tags TEXT,
      merged_into INTEGER,
      UNIQUE (tree_type, path, name)
    );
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
    CREATE TABLE node_vec (
      node_id INTEGER PRIMARY KEY,
      tree_type TEXT NOT NULL,
      model_id TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vec BLOB NOT NULL,
      content_hash TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE memory_fts USING fts5(
      tree_type, path, name, content, keywords, tags,
      tokenize = 'trigram'
    );
    CREATE TRIGGER trg_nodes_ai AFTER INSERT ON nodes BEGIN
      INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords, tags)
      VALUES (new.id, new.tree_type, new.path, new.name, new.content, new.keywords, COALESCE(new.tags, ''));
    END;
  `)

  const t0 = 1700000000000
  legacyDb.prepare('INSERT INTO projects (scope, name, root, is_manual, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)').run(
    repoBankId,
    'real-repo',
    realRepoPath,
    t0,
    t0,
  )

  // Dir nodes (is_leaf = 0)
  legacyDb
    .prepare(
      `INSERT INTO nodes (id, tree_type, parent_id, path, name, is_leaf, content, keywords, reinforce_count, is_pinned, source, status, last_injected_at, created_at, updated_at, scope, char_id, tags)
       VALUES (10, ?, NULL, '/work/', 'work', 0, NULL, NULL, 1, 0, 'manual', 'confirmed', 0, ?, ?, 'work', '', '')`,
    )
    .run(repoBankId, t0, t0)
  legacyDb
    .prepare(
      `INSERT INTO nodes (id, tree_type, parent_id, path, name, is_leaf, content, keywords, reinforce_count, is_pinned, source, status, last_injected_at, created_at, updated_at, scope, char_id, tags)
       VALUES (11, 'global', NULL, '/rp/firefly/羁绊/', '羁绊', 0, NULL, NULL, 1, 0, 'manual', 'confirmed', 0, ?, ?, 'rp', 'firefly', '')`,
    )
    .run(t0, t0)

  // Leaf 1: overlapping work leaf (pinned, reinforced, last_injected_at, node_vec, merges)
  const leaf1Content = 'Always use pnpm instead of npm in this repo.'
  legacyDb
    .prepare(
      `INSERT INTO nodes (id, tree_type, parent_id, path, name, is_leaf, content, keywords, reinforce_count, is_pinned, source, status, last_injected_at, created_at, updated_at, scope, char_id, tags)
       VALUES (1, ?, 10, '/work/', 'pnpm-rule', 1, ?, 'pnpm package-manager', 5, 1, 'manual', 'confirmed', 1111, ?, ?, 'work', '', 'pnpm')`,
    )
    .run(repoBankId, leaf1Content, t0, t0 + 1000)

  // Leaf 2: overlapping RP leaf (char_id = 'firefly', scope = 'rp')
  legacyDb
    .prepare(
      `INSERT INTO nodes (id, tree_type, parent_id, path, name, is_leaf, content, keywords, reinforce_count, is_pinned, source, status, last_injected_at, created_at, updated_at, scope, char_id, tags)
       VALUES (2, 'global', 11, '/rp/firefly/羁绊/', '橡木蛋糕卷', 1, '流萤喜欢橡木蛋糕卷。', '流萤 橡木蛋糕卷', 3, 1, 'manual', 'confirmed', 2222, ?, ?, 'rp', 'firefly', 'firefly')`,
    )
    .run(t0, t0 + 2000)

  // Leaf 3: overlapping work leaf that prime-memory marks dsh_superseded
  legacyDb
    .prepare(
      `INSERT INTO nodes (id, tree_type, parent_id, path, name, is_leaf, content, keywords, reinforce_count, is_pinned, source, status, last_injected_at, created_at, updated_at, scope, char_id, tags)
       VALUES (3, ?, 10, '/work/', 'old-build-port', 1, 'Dev server listens on port 3000.', 'port 3000', 2, 0, 'reflect', 'confirmed', 3333, ?, ?, 'work', '', 'port')`,
    )
    .run(repoBankId, t0, t0 + 3000)

  // Leaf 4: legacy-only leaf (not in memory.db)
  legacyDb
    .prepare(
      `INSERT INTO nodes (id, tree_type, parent_id, path, name, is_leaf, content, keywords, reinforce_count, is_pinned, source, status, last_injected_at, created_at, updated_at, scope, char_id, tags)
       VALUES (4, ?, 10, '/work/', 'legacy-only-note', 1, 'Legacy note only present in tlmemory.db.', 'legacy note', 1, 0, 'manual', 'confirmed', 0, ?, ?, 'work', '', 'legacy')`,
    )
    .run(repoBankId, t0, t0 + 4000)

  legacyDb
    .prepare('INSERT INTO merges (tree_type, summary_node_id, source_ids, summary, created_at) VALUES (?, 1, ?, ?, ?)')
    .run(repoBankId, '[1]', 'Merged package manager note', t0 + 5000)

  legacyDb
    .prepare('INSERT INTO node_vec (node_id, tree_type, model_id, dim, vec, content_hash, updated_at) VALUES (1, ?, ?, 4, ?, ?, ?)')
    .run(repoBankId, 'test-embed', new Uint8Array([1, 2, 3, 4]), 'vec-hash-1', t0 + 5000)

  legacyDb.close()

  // 2. Source dsh-prime-memory memory.db with exact verified l1_records schema
  const memoryDbPath = path.join(sourceMemoryDir, 'memory.db')
  const memDb = new DatabaseSync(memoryDbPath)
  memDb.exec(`
    CREATE TABLE l1_records (
      record_id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      type TEXT,
      priority INTEGER,
      scene_name TEXT,
      session_id TEXT,
      version INTEGER,
      timestamp_str TEXT,
      timestamp_start INTEGER,
      timestamp_end INTEGER,
      created_time INTEGER,
      updated_time INTEGER,
      metadata_json TEXT,
      family TEXT,
      scope TEXT,
      workspace_id TEXT,
      repo_key_name TEXT,
      repo_key_owner TEXT,
      applicability TEXT,
      ext_key TEXT,
      name TEXT,
      valid_from TEXT,
      valid_to TEXT,
      persistence TEXT
    );
    CREATE TABLE graph_nodes (
      node_id TEXT PRIMARY KEY,
      name TEXT,
      type TEXT,
      aliases_json TEXT,
      tags_json TEXT,
      current_state TEXT,
      facts_json TEXT,
      status TEXT,
      confidence REAL,
      source_record_ids_json TEXT,
      families_json TEXT,
      created_time INTEGER,
      updated_time INTEGER
    );
    CREATE TABLE graph_edges (
      edge_id TEXT PRIMARY KEY,
      from_node_id TEXT,
      to_node_id TEXT,
      relation TEXT,
      status TEXT,
      valid_from TEXT,
      valid_to TEXT,
      confidence REAL,
      source_record_ids_json TEXT,
      created_time INTEGER,
      updated_time INTEGER
    );
    CREATE TABLE graph_concepts (
      concept_id TEXT PRIMARY KEY,
      name TEXT,
      category TEXT,
      aliases_json TEXT,
      definition TEXT,
      facts_json TEXT,
      status TEXT,
      confidence REAL,
      source_record_ids_json TEXT,
      families_json TEXT,
      created_time INTEGER,
      updated_time INTEGER
    );
    CREATE TABLE l1_receipts (
      receipt_id TEXT PRIMARY KEY,
      run_id TEXT,
      record_id TEXT,
      kind TEXT,
      input_digest TEXT,
      decided_at INTEGER
    );
    CREATE TABLE token_cost (
      ts INTEGER,
      provider TEXT,
      model TEXT,
      layer TEXT,
      input_chars INTEGER,
      output_tokens INTEGER,
      reasoning_tokens INTEGER
    );
  `)

  const insertRec = memDb.prepare(`
    INSERT INTO l1_records (
      record_id, content, type, priority, scene_name, session_id, version,
      timestamp_str, timestamp_start, timestamp_end, created_time, updated_time,
      metadata_json, family, scope, workspace_id, repo_key_name, repo_key_owner,
      applicability, ext_key, name, valid_from, valid_to, persistence
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  // 3 overlap rows mapping to tlmemory:1, tlmemory:2, tlmemory:3 (with #3 superseded)
  insertRec.run(
    'rec-ov-1',
    leaf1Content,
    'project_rule',
    9,
    'engineering',
    'sess-1',
    2,
    '2026-01-01T00:00:00Z',
    t0,
    t0 + 100,
    t0,
    t0 + 10000,
    JSON.stringify({ origin: 'prime', confidence: 0.95 }),
    'work',
    'workspace',
    realWorktreePath,
    'real-repo',
    'tester',
    'repo',
    'tlmemory:1',
    'pnpm-rule',
    '2026-01-01T00:00:00Z',
    null,
    'persistent',
  )
  insertRec.run(
    'rec-ov-2',
    '流萤喜欢橡木蛋糕卷。',
    'user_hobby',
    8,
    'firefly',
    'sess-2',
    1,
    '2026-01-02T00:00:00Z',
    t0,
    t0 + 100,
    t0,
    t0 + 11000,
    JSON.stringify({ origin: 'prime' }),
    'chat',
    'global',
    '',
    null,
    null,
    'global',
    'tlmemory:2',
    '橡木蛋糕卷',
    '2026-01-02',
    null,
    'persistent',
  )
  insertRec.run(
    'rec-ov-3',
    'Dev server listens on port 3000.',
    'project_build_configuration',
    5,
    'backend',
    'sess-3',
    3,
    '2026-01-03T00:00:00Z',
    t0,
    t0 + 100,
    t0,
    t0 + 12000,
    JSON.stringify({
      dsh_superseded: {
        at: '2026-12-16T00:09:43.865Z',
        reason: 'superseded',
        by: 'rec-new-wt',
      },
    }),
    'work',
    'workspace',
    realRepoPath,
    'real-repo',
    'tester',
    'repo',
    'tlmemory:3',
    'old-build-port',
    '2026-12-11T04:53:00.000Z',
    '2026-12-16T00:09:43.865Z',
    'ephemeral',
  )

  // 2 new prime:* rows (1 missing repo path, 1 in real git worktree collapsing to realRepoPath bank)
  insertRec.run(
    'rec-new-missing',
    'Deleted workspace used vitest singleFork mode.',
    'development_test_specification',
    7,
    'testing',
    'sess-4',
    1,
    '2026-02-01T00:00:00Z',
    t0,
    t0 + 50,
    t0 + 20000,
    t0 + 20000,
    JSON.stringify({ origin: 'prime' }),
    'work',
    'workspace',
    missingRepoPath,
    'deleted-repo',
    'tester',
    'repo',
    'prime:rec-new-missing',
    'vitest-config',
    '',
    '',
    'persistent',
  )
  insertRec.run(
    'rec-new-wt',
    'Always run daemon on loopback 127.0.0.1:4890.',
    'project_architecture',
    8,
    'backend',
    'sess-5',
    1,
    '2026-02-02T00:00:00Z',
    t0,
    t0 + 50,
    t0 + 21000,
    t0 + 21000,
    JSON.stringify({ origin: 'prime' }),
    'work',
    'workspace',
    realWorktreePath,
    'real-repo',
    'tester',
    'repo',
    'prime:rec-new-wt',
    'daemon-loopback',
    '2026-02-02',
    null,
    'persistent',
  )

  // 1 tombstoned row (must NEVER be resurrected)
  const tombstonedContent = 'Retired secret instruction that must stay dead.'
  const tombstonedHash = normalizedContentHash(tombstonedContent)
  insertRec.run(
    'rec-tombstoned',
    tombstonedContent,
    'project_rule',
    10,
    'security',
    'sess-6',
    1,
    '2026-02-03T00:00:00Z',
    t0,
    t0 + 50,
    t0 + 22000,
    t0 + 22000,
    JSON.stringify({ origin: 'prime' }),
    'work',
    'workspace',
    realRepoPath,
    'real-repo',
    'tester',
    'repo',
    'prime:rec-tombstoned',
    'dead-rule',
    null,
    null,
    'persistent',
  )

  // Live-schema graph records referencing source record_id
  memDb
    .prepare(
      `INSERT INTO graph_nodes (node_id, name, type, aliases_json, tags_json, current_state, facts_json, status, confidence, source_record_ids_json, families_json, created_time, updated_time)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'gn-1',
      'pnpm',
      'tool',
      JSON.stringify(['pnpm-cli']),
      JSON.stringify(['pkg']),
      'Package manager',
      JSON.stringify(['use pnpm only']),
      'active',
      0.95,
      JSON.stringify(['rec-ov-1']),
      JSON.stringify(['work']),
      t0,
      t0,
    )
  memDb
    .prepare(
      `INSERT INTO graph_nodes (node_id, name, type, aliases_json, tags_json, current_state, facts_json, status, confidence, source_record_ids_json, families_json, created_time, updated_time)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'gn-2',
      'port 4890',
      'service',
      JSON.stringify(['daemon-port']),
      JSON.stringify(['daemon']),
      'Daemon port',
      JSON.stringify(['loopback 4890']),
      'active',
      0.9,
      JSON.stringify(['rec-new-wt', 'rec-ov-3']),
      JSON.stringify(['work']),
      t0,
      t0,
    )
  memDb
    .prepare(
      `INSERT INTO graph_edges (edge_id, from_node_id, to_node_id, relation, status, valid_from, valid_to, confidence, source_record_ids_json, created_time, updated_time)
       VALUES (?, 'gn-1', 'gn-2', 'used_with', 'active', '2026-12-11T04:53:00.000Z', '', 0.85, ?, ?, ?)`,
    )
    .run('ge-1', JSON.stringify(['rec-ov-1']), t0, t0)
  memDb
    .prepare(
      `INSERT INTO graph_concepts (concept_id, name, category, aliases_json, definition, facts_json, status, confidence, source_record_ids_json, families_json, created_time, updated_time)
       VALUES (?, 'Tooling', 'engineering', ?, 'Dev tooling rules', ?, 'active', 0.88, ?, ?, ?, ?)`,
    )
    .run(
      'gc-1',
      JSON.stringify(['dev-tools']),
      JSON.stringify(['prefer pnpm']),
      JSON.stringify(['rec-ov-1', 'rec-ov-3']),
      JSON.stringify(['work']),
      t0,
      t0,
    )

  memDb
    .prepare(
      `INSERT INTO l1_receipts (receipt_id, run_id, record_id, kind, input_digest, decided_at)
       VALUES ('rcpt-1', 'run-1', 'rec-ov-1', 'accepted', 'abc123', ?)`,
    )
    .run(t0)

  memDb
    .prepare(
      `INSERT INTO token_cost (ts, provider, model, layer, input_chars, output_tokens, reasoning_tokens)
       VALUES (?, 'deepseek', 'deepseek-chat', 'l1', 4200, 150, 80)`,
    )
    .run(t0 + 1000)

  memDb.close()

  // 3. retire-journal.jsonl (JSONL format with tombstoned hash)
  fs.writeFileSync(
    path.join(sourceMemoryDir, 'retire-journal.jsonl'),
    `${JSON.stringify({ contentHash: tombstonedHash, reason: 'manual', nodeId: 'rec-tombstoned', at: t0 + 30000 })}\n`,
    'utf8',
  )

  // 4. Scenes, personas, sidecars
  fs.writeFileSync(
    path.join(sourceMemoryDir, 'scenes', 'work', 'backend.md'),
    '# Backend Scene\n\nLoopback daemon runs on 127.0.0.1:4890.\n',
    'utf8',
  )
  fs.writeFileSync(
    path.join(sourceMemoryDir, 'scenes', 'chat', 'daily.md'),
    '# Daily Scene\n\nConcise replies preferred.\n',
    'utf8',
  )
  fs.writeFileSync(
    path.join(sourceMemoryDir, 'persona-chat.md'),
    '# Chat Persona\n\nDirect and pragmatic user.\n',
    'utf8',
  )
  fs.writeFileSync(
    path.join(sourceMemoryDir, 'persona-work.md'),
    '# Work Persona\n\nPrefers pnpm and node:sqlite.\n',
    'utf8',
  )
  fs.writeFileSync(
    path.join(sourceMemoryDir, 'distill-route-health.json'),
    JSON.stringify({ 'deepseek/deepseek-chat': { lastGoodChunkChars: 8000, updatedAt: t0 } }, null, 2),
    'utf8',
  )
  fs.writeFileSync(
    path.join(sourceMemoryDir, 'occupancy.json'),
    JSON.stringify({ version: 1, leases: {} }, null, 2),
    'utf8',
  )
  fs.writeFileSync(
    path.join(sourceMemoryDir, 'recall-usage.json'),
    JSON.stringify({ 'sess-1': { hits: 2 } }, null, 2),
    'utf8',
  )

  // 5. cordis.patch.yml containing dsh-memory block with dummy secrets
  fs.writeFileSync(
    cordisPatchPath,
    [
      '- insert:',
      '    - id: dsh-memory',
      '      name: dsh-prime-memory',
      '      config:',
      `        directApiKey: "${DUMMY_LLM_KEY}"`,
      '        directBaseUrl: "https://api.example.invalid/v1"',
      '        directModel: "test-distill-model"',
      `        embedRemoteApiKey: '${DUMMY_EMBED_KEY}'`,
      '        embedRemoteBaseUrl: "https://embed.example.invalid/v1"',
      '        embedRemoteModel: "test-embed-model"',
      '        maxRecallCount: 7',
      '',
    ].join('\n'),
    'utf8',
  )

  return {
    root,
    sourceMemoryDir,
    targetDbPath,
    homeDir,
    cordisPatchPath,
    missingRepoPath,
    realRepoPath,
    realWorktreePath,
    repoBankId,
    missingBankId,
    tombstonedContent,
    tombstonedHash,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('migrate-from-prime-memory.mjs', () => {
  it('supports --dry-run with exact counts, zero writes, and masked secrets', () => {
    const fx = createFixture()
    const targetBefore = sha256File(fx.targetDbPath)
    const targetSizeBefore = fs.statSync(fx.targetDbPath).size
    const srcBefore = snapshotTreeHashes(fx.sourceMemoryDir)
    const patchBefore = sha256File(fx.cordisPatchPath)

    const res = runMigration([
      '--dry-run',
      '--source-memory',
      fx.sourceMemoryDir,
      '--target-db',
      fx.targetDbPath,
      '--home',
      fx.homeDir,
      '--cordis-patch',
      fx.cordisPatchPath,
    ])

    expect(res.status, res.stderr || res.stdout).toBe(0)
    expect(res.stdout).toContain('3 reconciled')
    expect(res.stdout).toContain('1 superseded')
    expect(res.stdout).toContain('2 inserted')
    expect(res.stdout).toContain('1 legacy-only')
    expect(res.stdout).toContain('6 total')
    expect(res.stdout).toContain('0 tombstones resurrected')
    expect(res.stdout).toContain('1 tombstones skipped')
    expect(res.stdout).not.toContain(DUMMY_LLM_KEY)
    expect(res.stdout).not.toContain(DUMMY_EMBED_KEY)
    expect(res.stderr).not.toContain(DUMMY_LLM_KEY)
    expect(res.stderr).not.toContain(DUMMY_EMBED_KEY)

    // Zero bytes written anywhere
    expect(sha256File(fx.targetDbPath)).toBe(targetBefore)
    expect(fs.statSync(fx.targetDbPath).size).toBe(targetSizeBefore)
    expect(fs.existsSync(`${fx.targetDbPath}-wal`)).toBe(false)
    expect(fs.existsSync(`${fx.targetDbPath}-shm`)).toBe(false)
    expect(fs.existsSync(fx.homeDir)).toBe(false)
    expect(snapshotTreeHashes(fx.sourceMemoryDir)).toEqual(srcBefore)
    expect(sha256File(fx.cordisPatchPath)).toBe(patchBefore)
  }, 30_000)

  it('migrates losslessly in place, protects sources/secrets, and is idempotent on rerun', () => {
    const fx = createFixture()
    const srcBefore = snapshotTreeHashes(fx.sourceMemoryDir)
    const patchBefore = sha256File(fx.cordisPatchPath)

    const run1 = runMigration([
      '--source-memory',
      fx.sourceMemoryDir,
      '--target-db',
      fx.targetDbPath,
      '--home',
      fx.homeDir,
      '--cordis-patch',
      fx.cordisPatchPath,
    ])

    expect(run1.status, run1.stderr || run1.stdout).toBe(0)
    expect(run1.stdout).toContain('3 reconciled')
    expect(run1.stdout).toContain('1 superseded')
    expect(run1.stdout).toContain('2 inserted')
    expect(run1.stdout).toContain('1 legacy-only')
    expect(run1.stdout).toContain('6 total')
    expect(run1.stdout).toContain('0 tombstones resurrected')
    expect(run1.stdout).not.toContain(DUMMY_LLM_KEY)
    expect(run1.stdout).not.toContain(DUMMY_EMBED_KEY)

    // Source files untouched byte-for-byte
    expect(snapshotTreeHashes(fx.sourceMemoryDir)).toEqual(srcBefore)
    expect(sha256File(fx.cordisPatchPath)).toBe(patchBefore)

    // Verified backup snapshot created
    const backupsRoot = path.join(fx.homeDir, 'backups')
    const backupDirs = fs.readdirSync(backupsRoot).filter((n) => n.startsWith('migration-'))
    expect(backupDirs.length).toBe(1)
    const manifest = JSON.parse(fs.readFileSync(path.join(backupsRoot, backupDirs[0], 'manifest.json'), 'utf8'))
    expect(manifest.quickCheck.memoryDb).toBe('ok')
    expect(manifest.quickCheck.tlmemoryDb).toBe('ok')
    expect(typeof manifest.aggregateSha256).toBe('string')
    expect(manifest.files.length).toBeGreaterThanOrEqual(2)

    // Private config + auth token written without echoing secrets
    const configPath = path.join(fx.homeDir, 'config.json')
    const tokenPath = path.join(fx.homeDir, 'auth.token')
    expect(fs.existsSync(configPath)).toBe(true)
    expect(fs.existsSync(tokenPath)).toBe(true)
    const authToken = fs.readFileSync(tokenPath, 'utf8').trim()
    expect(authToken).toMatch(/^[0-9a-f]{64}$/)
    expect(run1.stdout).not.toContain(authToken)
    if (process.platform !== 'win32') {
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600)
      expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600)
    }

    const savedCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    expect(savedCfg.maxRecallCount).toBe(7)
    expect(savedCfg.distill.apiKey).toBe(DUMMY_LLM_KEY)
    expect(savedCfg.distill.baseUrl).toBe('https://api.example.invalid/v1')
    expect(savedCfg.distill.model).toBe('test-distill-model')
    expect(savedCfg.embedding.apiKey).toBe(DUMMY_EMBED_KEY)
    expect(savedCfg.embedding.baseUrl).toBe('https://embed.example.invalid/v1')
    expect(savedCfg.embedding.model).toBe('test-embed-model')

    // Verify reconciled target DB
    const db = new DatabaseSync(fx.targetDbPath, { readOnly: true })
    const leaves = db.prepare('SELECT * FROM nodes WHERE is_leaf = 1 ORDER BY id ASC').all() as Array<Record<string, unknown>>
    expect(leaves.length).toBe(6)

    const byId = new Map(leaves.map((r) => [Number(r.id), r]))
    // Node 1 preserved in place
    const n1 = byId.get(1)!
    expect(n1.ext_key).toBe('prime:rec-ov-1')
    expect(n1.parent_id).toBe(10)
    expect(n1.path).toBe('/work/')
    expect(n1.is_pinned).toBe(1)
    expect(n1.reinforce_count).toBe(5)
    expect(n1.last_injected_at).toBe(1111)
    expect(n1.repo_key).toBe(fx.repoBankId)
    expect(n1.status).toBe('confirmed')
    expect(n1.mem_type).toBe('project_rule')

    // Node 2 RP leaf preserved verbatim
    const n2 = byId.get(2)!
    expect(n2.ext_key).toBe('prime:rec-ov-2')
    expect(n2.scope).toBe('rp')
    expect(n2.char_id).toBe('firefly')
    expect(n2.path).toBe('/rp/firefly/羁绊/')
    expect(n2.is_pinned).toBe(1)

    // Node 3 marked superseded via object-shaped dsh_superseded, excluded from memory_fts, and merged_into linked
    const wtRow = db.prepare("SELECT * FROM nodes WHERE ext_key = 'prime:rec-new-wt'").get() as Record<string, unknown>
    expect(wtRow).toBeTruthy()
    const n3 = byId.get(3)!
    expect(n3.ext_key).toBe('prime:rec-ov-3')
    expect(n3.status).toBe('superseded')
    expect(n3.merged_into).toBe(wtRow.id)
    expect(n3.valid_from).toBe(Date.parse('2026-12-11T04:53:00.000Z'))
    expect(n3.valid_to).toBe(Date.parse('2026-12-16T00:09:43.865Z'))
    const fts3 = db.prepare('SELECT rowid FROM memory_fts WHERE rowid = 3').get()
    expect(fts3).toBeUndefined()

    // Node 4 legacy-only untouched
    const n4 = byId.get(4)!
    expect(n4.ext_key).toBeNull()
    expect(n4.name).toBe('legacy-only-note')
    expect(n4.status).toBe('confirmed')

    // Preserved merges & node_vec
    expect((db.prepare('SELECT COUNT(*) AS c FROM merges').get() as { c: number }).c).toBe(1)
    expect((db.prepare('SELECT COUNT(*) AS c FROM node_vec').get() as { c: number }).c).toBe(1)

    // New prime:* rows
    const missingRow = db.prepare("SELECT * FROM nodes WHERE ext_key = 'prime:rec-new-missing'").get() as Record<string, unknown>
    expect(missingRow).toBeTruthy()
    expect(missingRow.tree_type).toBe(fx.missingBankId)
    expect(missingRow.repo_key).toBe(fx.missingBankId)
    expect(missingRow.valid_from).toBeNull()
    expect(String(missingRow.path)).toBe('/work/development_test_specification/testing/')

    // Worktree collapses to main repo bank id!
    expect(wtRow.tree_type).toBe(fx.repoBankId)
    expect(wtRow.repo_key).toBe(fx.repoBankId)
    expect(String(wtRow.path)).toBe('/work/project_architecture/backend/')

    // Tombstoned row NEVER resurrected
    const deadRow = db.prepare("SELECT * FROM nodes WHERE ext_key = 'prime:rec-tombstoned'").get()
    expect(deadRow).toBeUndefined()

    // Live-schema graph records remapped source_record_ids_json -> reconciled nodes.id and preserved metadata
    expect((db.prepare('SELECT COUNT(*) AS c FROM graph_nodes').get() as { c: number }).c).toBe(2)
    const gn1 = db.prepare("SELECT kind, summary, props_json FROM graph_nodes WHERE id = 'gn-1'").get() as {
      kind: string
      summary: string
      props_json: string
    }
    expect(gn1.kind).toBe('tool')
    expect(gn1.summary).toBe('Package manager')
    const gn1Props = JSON.parse(gn1.props_json)
    expect(gn1Props.sourceNodeIds).toEqual(['1'])
    expect(gn1Props.aliases).toEqual(['pnpm-cli'])
    expect(gn1Props.tags).toEqual(['pkg'])
    expect(gn1Props.facts).toEqual(['use pnpm only'])
    expect(gn1Props.status).toBe('active')
    expect(gn1Props.confidence).toBe(0.95)
    expect(gn1Props.families).toEqual(['work'])

    const gn2 = db.prepare("SELECT props_json FROM graph_nodes WHERE id = 'gn-2'").get() as { props_json: string }
    expect(JSON.parse(gn2.props_json).sourceNodeIds).toEqual([String(wtRow.id), '3'].sort())

    expect((db.prepare('SELECT COUNT(*) AS c FROM graph_edges').get() as { c: number }).c).toBe(1)
    const ge1 = db.prepare("SELECT src_id, dst_id, weight, source_node_id, props_json FROM graph_edges WHERE id = 'ge-1'").get() as {
      src_id: string
      dst_id: string
      weight: number
      source_node_id: number
      props_json: string
    }
    expect(ge1.src_id).toBe('gn-1')
    expect(ge1.dst_id).toBe('gn-2')
    expect(ge1.weight).toBe(0.85)
    expect(ge1.source_node_id).toBe(1)
    const ge1Props = JSON.parse(ge1.props_json)
    expect(ge1Props.sourceNodeIds).toEqual(['1'])
    expect(ge1Props.status).toBe('active')
    expect(ge1Props.valid_from).toBe('2026-12-11T04:53:00.000Z')

    expect((db.prepare('SELECT COUNT(*) AS c FROM graph_concepts').get() as { c: number }).c).toBe(1)
    const gc1 = db.prepare("SELECT description, node_ids_json FROM graph_concepts WHERE id = 'gc-1'").get() as {
      description: string
      node_ids_json: string
    }
    expect(gc1.description).toContain('Dev tooling rules')
    expect(gc1.description).toContain('"category":"engineering"')
    expect(gc1.description).toContain('"prefer pnpm"')
    expect(JSON.parse(gc1.node_ids_json)).toEqual(['1', '3'])

    // Live-schema receipts & token_cost migrated cleanly without fake zeros
    const rcpt = db.prepare("SELECT * FROM l1_receipts WHERE receipt_id = 'rcpt-1'").get() as Record<string, unknown>
    expect(rcpt.session_id).toBe('run-1')
    expect(rcpt.turn_key).toBe('rec-ov-1')
    expect(rcpt.payload_hash).toBe('abc123')
    expect(rcpt.status).toBe('accepted')
    expect(rcpt.bank_id).toBe(fx.repoBankId)

    const costs1 = db.prepare('SELECT * FROM token_cost').all() as Array<Record<string, unknown>>
    expect(costs1.length).toBe(1)
    expect(costs1[0].kind).toBe('l1')
    expect(costs1[0].provider).toBe('deepseek')
    expect(costs1[0].model).toBe('deepseek-chat')
    expect(costs1[0].input_tokens).toBe(4200)
    expect(costs1[0].output_tokens).toBe(150)
    expect(costs1[0].total_tokens).toBe(4430)
    const rawCostMeta = JSON.parse(
      (db.prepare("SELECT value FROM meta WHERE key = 'prime_token_cost_raw'").get() as { value: string }).value,
    )
    expect(rawCostMeta.length).toBe(1)
    expect(rawCostMeta[0].input_chars).toBe(4200)
    expect(rawCostMeta[0].reasoning_tokens).toBe(80)

    // Pages + markdown files migrated
    const pagesCount1 = (db.prepare('SELECT COUNT(*) AS c FROM pages').get() as { c: number }).c
    expect(pagesCount1).toBe(4) // 2 scenes + 2 personas
    const backendScene = decodeMarkdownDoc(
      fs.readFileSync(path.join(fx.homeDir, 'scenes', 'work', 'backend.md'), 'utf8'),
    )
    expect(backendScene.body).toContain('127.0.0.1:4890')
    expect(fs.existsSync(path.join(fx.homeDir, 'scenes', 'chat', 'daily.md'))).toBe(true)
    expect(fs.existsSync(path.join(fx.homeDir, 'persona-chat.md'))).toBe(true)
    expect(fs.existsSync(path.join(fx.homeDir, 'persona-work.md'))).toBe(true)
    expect(fs.existsSync(path.join(fx.homeDir, 'distill-route-health.json'))).toBe(true)
    expect(fs.existsSync(path.join(fx.homeDir, 'route-health.json'))).toBe(true)
    expect(fs.existsSync(path.join(fx.homeDir, 'occupancy.json'))).toBe(true)
    expect(fs.existsSync(path.join(fx.homeDir, 'recall-usage.json'))).toBe(true)
    const rj1 = JSON.parse(fs.readFileSync(path.join(fx.homeDir, 'retire-journal.jsonl'), 'utf8'))
    expect(rj1.entries.length).toBe(1)
    expect(rj1.entries[0].contentHash).toBe(fx.tombstonedHash)

    db.close()

    // Second run must be completely idempotent
    const run2 = runMigration([
      '--source-memory',
      fx.sourceMemoryDir,
      '--target-db',
      fx.targetDbPath,
      '--home',
      fx.homeDir,
      '--cordis-patch',
      fx.cordisPatchPath,
    ])
    expect(run2.status, run2.stderr || run2.stdout).toBe(0)
    expect(run2.stdout).not.toContain(DUMMY_LLM_KEY)
    expect(run2.stdout).not.toContain(DUMMY_EMBED_KEY)
    expect(run2.stdout).not.toContain(authToken)
    expect(fs.readFileSync(tokenPath, 'utf8').trim()).toBe(authToken)

    const db2 = new DatabaseSync(fx.targetDbPath, { readOnly: true })
    const leaves2 = db2.prepare('SELECT id, ext_key FROM nodes WHERE is_leaf = 1 ORDER BY id ASC').all()
    expect(leaves2.map((r) => [r.id, r.ext_key])).toEqual(leaves.map((r) => [r.id, r.ext_key]))
    expect((db2.prepare('SELECT COUNT(*) AS c FROM token_cost').get() as { c: number }).c).toBe(1)
    expect((db2.prepare('SELECT COUNT(*) AS c FROM l1_receipts').get() as { c: number }).c).toBe(1)
    expect((db2.prepare('SELECT COUNT(*) AS c FROM pages').get() as { c: number }).c).toBe(4)
    expect((db2.prepare('SELECT COUNT(*) AS c FROM graph_nodes').get() as { c: number }).c).toBe(2)
    expect((db2.prepare('SELECT COUNT(*) AS c FROM graph_edges').get() as { c: number }).c).toBe(1)
    expect((db2.prepare('SELECT COUNT(*) AS c FROM graph_concepts').get() as { c: number }).c).toBe(1)
    const rawCostMeta2 = JSON.parse(
      (db2.prepare("SELECT value FROM meta WHERE key = 'prime_token_cost_raw'").get() as { value: string }).value,
    )
    expect(rawCostMeta2.length).toBe(1)
    db2.close()

    const rj2 = JSON.parse(fs.readFileSync(path.join(fx.homeDir, 'retire-journal.jsonl'), 'utf8'))
    expect(rj2.entries.length).toBe(1)
  }, 30_000)

  it('guards duplicate tlmemory:<id> ext_key claims without skewing counts', () => {
    const root = makeTempDir()
    const sourceMemoryDir = path.join(root, 'source-memory')
    const targetDbPath = path.join(root, 'tlmemory.db')
    const homeDir = path.join(root, 'home')
    fs.mkdirSync(sourceMemoryDir, { recursive: true })

    const legacyDb = new DatabaseSync(targetDbPath)
    legacyDb.exec(`
      CREATE TABLE nodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, tree_type TEXT NOT NULL, parent_id INTEGER REFERENCES nodes(id),
        path TEXT NOT NULL, name TEXT NOT NULL, is_leaf INTEGER NOT NULL DEFAULT 0, content TEXT,
        keywords TEXT, reinforce_count INTEGER NOT NULL DEFAULT 1, is_pinned INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'manual', status TEXT NOT NULL DEFAULT 'confirmed',
        last_injected_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        scope TEXT NOT NULL DEFAULT 'work', char_id TEXT NOT NULL DEFAULT '', tags TEXT, merged_into INTEGER,
        UNIQUE (tree_type, path, name)
      );
      CREATE TABLE projects (scope TEXT PRIMARY KEY, name TEXT NOT NULL, root TEXT, is_manual INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE merges (id INTEGER PRIMARY KEY AUTOINCREMENT, tree_type TEXT NOT NULL, summary_node_id INTEGER NOT NULL, source_ids TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL, reverted_at INTEGER);
      CREATE VIRTUAL TABLE memory_fts USING fts5(tree_type, path, name, content, keywords, tags, tokenize = 'trigram');
    `)
    legacyDb
      .prepare(
        `INSERT INTO nodes (id, tree_type, parent_id, path, name, is_leaf, content, keywords, created_at, updated_at, scope, char_id)
         VALUES (1, 'global', NULL, '/work/', 'orig', 1, 'Original legacy content.', 'orig', 1000, 1000, 'work', '')`,
      )
      .run()
    legacyDb.close()

    const memDb = new DatabaseSync(path.join(sourceMemoryDir, 'memory.db'))
    memDb.exec(`
      CREATE TABLE l1_records (
        record_id TEXT PRIMARY KEY, content TEXT NOT NULL, type TEXT, priority INTEGER,
        scene_name TEXT, session_id TEXT, version INTEGER, timestamp_str TEXT,
        timestamp_start INTEGER, timestamp_end INTEGER, created_time INTEGER, updated_time INTEGER,
        metadata_json TEXT, family TEXT, scope TEXT, workspace_id TEXT, repo_key_name TEXT,
        repo_key_owner TEXT, applicability TEXT, ext_key TEXT, name TEXT, valid_from TEXT,
        valid_to TEXT, persistence TEXT
      );
    `)
    const ins = memDb.prepare(`
      INSERT INTO l1_records (record_id, content, type, priority, scene_name, created_time, updated_time, family, scope, workspace_id, ext_key, name)
      VALUES (?, ?, 'project_rule', 5, 'common', 1000, 1000, 'work', 'global', '', 'tlmemory:1', ?)
    `)
    ins.run('rec-dup-claim-1', 'Original legacy content.', 'orig')
    ins.run('rec-dup-claim-2', 'Second distinct record claiming tlmemory:1.', 'dup-second')
    memDb.close()

    const res1 = runMigration([
      '--source-memory',
      sourceMemoryDir,
      '--target-db',
      targetDbPath,
      '--home',
      homeDir,
      '--cordis-patch',
      path.join(root, 'absent.yml'),
    ])
    expect(res1.status, res1.stderr || res1.stdout).toBe(0)
    expect(res1.stdout).toContain('1 reconciled')
    expect(res1.stdout).toContain('1 inserted')
    expect(res1.stdout).toContain('0 legacy-only')
    expect(res1.stdout).toContain('2 total')
    expect(res1.stdout).toContain('1 duplicate tlmemory:<id>')

    const db = new DatabaseSync(targetDbPath, { readOnly: true })
    const rows = db.prepare('SELECT id, ext_key FROM nodes WHERE is_leaf = 1 ORDER BY id ASC').all() as Array<{
      id: number
      ext_key: string
    }>
    expect(rows.length).toBe(2)
    expect(rows[0]).toEqual({ id: 1, ext_key: 'prime:rec-dup-claim-1' })
    expect(rows[1].ext_key).toBe('prime:rec-dup-claim-2')
    db.close()

    const res2 = runMigration([
      '--source-memory',
      sourceMemoryDir,
      '--target-db',
      targetDbPath,
      '--home',
      homeDir,
      '--cordis-patch',
      path.join(root, 'absent.yml'),
    ])
    expect(res2.status, res2.stderr || res2.stdout).toBe(0)
    expect(res2.stdout).toContain('2 reconciled')
    expect(res2.stdout).toContain('0 inserted')
    expect(res2.stdout).toContain('2 total')
  })

  it('fails loudly when target retire-journal.jsonl is corrupt/read-only', () => {
    const root = makeTempDir()
    const sourceMemoryDir = path.join(root, 'source-memory')
    const targetDbPath = path.join(root, 'tlmemory.db')
    const homeDir = path.join(root, 'home')
    fs.mkdirSync(sourceMemoryDir, { recursive: true })
    fs.mkdirSync(homeDir, { recursive: true })
    fs.writeFileSync(path.join(homeDir, 'retire-journal.jsonl'), '{corrupt json', 'utf8')

    const res = runMigration([
      '--source-memory',
      sourceMemoryDir,
      '--target-db',
      targetDbPath,
      '--home',
      homeDir,
      '--cordis-patch',
      path.join(root, 'absent.yml'),
    ])
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('retire journal is read-only or corrupt')
  })

  it('disambiguates duplicate prime:* leaf names using -<shortId>', () => {
    const root = makeTempDir()
    const sourceMemoryDir = path.join(root, 'source-memory')
    const targetDbPath = path.join(root, 'tlmemory.db')
    const homeDir = path.join(root, 'home')
    fs.mkdirSync(sourceMemoryDir, { recursive: true })

    const memDb = new DatabaseSync(path.join(sourceMemoryDir, 'memory.db'))
    memDb.exec(`
      CREATE TABLE l1_records (
        record_id TEXT PRIMARY KEY, content TEXT NOT NULL, type TEXT, priority INTEGER,
        scene_name TEXT, session_id TEXT, version INTEGER, timestamp_str TEXT,
        timestamp_start INTEGER, timestamp_end INTEGER, created_time INTEGER, updated_time INTEGER,
        metadata_json TEXT, family TEXT, scope TEXT, workspace_id TEXT, repo_key_name TEXT,
        repo_key_owner TEXT, applicability TEXT, ext_key TEXT, name TEXT, valid_from TEXT,
        valid_to TEXT, persistence TEXT
      );
    `)
    const ins = memDb.prepare(`
      INSERT INTO l1_records (record_id, content, type, priority, scene_name, created_time, updated_time, family, scope, workspace_id, ext_key, name)
      VALUES (?, ?, 'project_rule', 5, 'common', 1000, 1000, 'work', 'global', '', ?, 'same-title')
    `)
    ins.run('rec-dup-aaa', 'First unique rule.', 'prime:rec-dup-aaa')
    ins.run('rec-dup-bbb', 'Second unique rule.', 'prime:rec-dup-bbb')
    memDb.close()

    const res = runMigration([
      '--source-memory',
      sourceMemoryDir,
      '--target-db',
      targetDbPath,
      '--home',
      homeDir,
      '--cordis-patch',
      path.join(root, 'absent.yml'),
    ])
    expect(res.status, res.stderr || res.stdout).toBe(0)

    const db = new DatabaseSync(targetDbPath, { readOnly: true })
    const rows = db.prepare('SELECT name, ext_key FROM nodes WHERE is_leaf = 1 ORDER BY ext_key ASC').all() as Array<{
      name: string
      ext_key: string
    }>
    expect(rows.length).toBe(2)
    expect(rows[0].name).toBe('same-title')
    expect(rows[1].name).toMatch(/^same-title-[a-zA-Z0-9_-]{1,8}$/)
    db.close()
  })

  it('does not let blank outer raw keys shadow raw.live secrets, prefers active graph_edges, and distinguishes skip reasons', () => {
    const root = makeTempDir()
    const sourceMemoryDir = path.join(root, 'source-memory')
    const targetDbPath = path.join(root, 'tlmemory.db')
    const homeDir = path.join(root, 'home')
    const cordisPatchPath = path.join(root, 'cordis.patch.yml')
    fs.mkdirSync(sourceMemoryDir, { recursive: true })

    const liveKey = 'sk-live-only-secret-value-999'
    fs.writeFileSync(
      cordisPatchPath,
      [
        '- insert:',
        '    - id: dsh-memory',
        '      name: dsh-prime-memory',
        '      config:',
        '        directApiKey: ""',
        '        live:',
        `          directApiKey: "${liveKey}"`,
        '          directBaseURL: "https://live.example.invalid/v1"',
        '          directModel: "live-model"',
        '',
      ].join('\n'),
      'utf8',
    )

    const memDb = new DatabaseSync(path.join(sourceMemoryDir, 'memory.db'))
    memDb.exec(`
      CREATE TABLE l1_records (
        record_id TEXT PRIMARY KEY, content TEXT NOT NULL, type TEXT, priority INTEGER,
        scene_name TEXT, session_id TEXT, version INTEGER, timestamp_str TEXT,
        timestamp_start INTEGER, timestamp_end INTEGER, created_time INTEGER, updated_time INTEGER,
        metadata_json TEXT, family TEXT, scope TEXT, workspace_id TEXT, repo_key_name TEXT,
        repo_key_owner TEXT, applicability TEXT, ext_key TEXT, name TEXT, valid_from TEXT,
        valid_to TEXT, persistence TEXT
      );
      CREATE TABLE graph_nodes (
        node_id TEXT PRIMARY KEY, name TEXT, type TEXT, aliases_json TEXT, tags_json TEXT,
        current_state TEXT, facts_json TEXT, status TEXT, confidence REAL,
        source_record_ids_json TEXT, families_json TEXT, created_time INTEGER, updated_time INTEGER
      );
      CREATE TABLE graph_edges (
        edge_id TEXT PRIMARY KEY, from_node_id TEXT, to_node_id TEXT, relation TEXT,
        status TEXT, valid_from TEXT, valid_to TEXT, confidence REAL,
        source_record_ids_json TEXT, created_time INTEGER, updated_time INTEGER
      );
      CREATE TABLE graph_concepts (
        concept_id TEXT PRIMARY KEY, name TEXT, category TEXT, aliases_json TEXT,
        definition TEXT, facts_json TEXT, status TEXT, confidence REAL,
        source_record_ids_json TEXT, families_json TEXT, created_time INTEGER, updated_time INTEGER
      );
    `)
    memDb.prepare("INSERT INTO graph_nodes (node_id, name, type, status, created_time, updated_time) VALUES ('n1', 'Node A', 'entity', 'active', 1000, 1000)").run()
    memDb.prepare("INSERT INTO graph_nodes (node_id, name, type, status, created_time, updated_time) VALUES ('n2', 'Node B', 'entity', 'active', 1000, 1000)").run()
    memDb.prepare("INSERT INTO graph_concepts (concept_id, name, category, definition, status, updated_time) VALUES ('c1', 'Concept X', 'cat', 'desc', 'active', 1000)").run()
    // Active edge has OLDER updated_time and appears FIRST; archived duplicate must NOT overwrite it.
    memDb.prepare("INSERT INTO graph_edges (edge_id, from_node_id, to_node_id, relation, status, confidence, updated_time) VALUES ('e-active', 'n1', 'n2', 'links', 'active', 0.9, 1000)").run()
    memDb.prepare("INSERT INTO graph_edges (edge_id, from_node_id, to_node_id, relation, status, confidence, updated_time) VALUES ('e-archived', 'n1', 'n2', 'links', 'archived', 0.2, 5000)").run()
    // 1 concept-endpoint skip + 1 truly missing node reference skip.
    memDb.prepare("INSERT INTO graph_edges (edge_id, from_node_id, to_node_id, relation, status, confidence, updated_time) VALUES ('e-concept', 'n1', 'c1', 'in_concept', 'active', 0.5, 1000)").run()
    memDb.prepare("INSERT INTO graph_edges (edge_id, from_node_id, to_node_id, relation, status, confidence, updated_time) VALUES ('e-missing', 'n1', 'no-such-node', 'broken', 'active', 0.5, 1000)").run()
    memDb.close()

    const res = runMigration([
      '--source-memory',
      sourceMemoryDir,
      '--target-db',
      targetDbPath,
      '--home',
      homeDir,
      '--cordis-patch',
      cordisPatchPath,
    ])
    expect(res.status, res.stderr || res.stdout).toBe(0)
    expect(res.stdout).not.toContain(liveKey)
    expect(res.stderr).not.toContain(liveKey)
    expect(res.stdout).toContain('skipped 2 graph_edges (1 concept-endpoint, 1 missing node references)')

    const cfg = JSON.parse(fs.readFileSync(path.join(homeDir, 'config.json'), 'utf8')) as {
      distill?: { apiKey?: string; baseUrl?: string; model?: string }
    }
    expect(cfg.distill?.apiKey).toBe(liveKey)
    expect(cfg.distill?.baseUrl).toBe('https://live.example.invalid/v1')
    expect(cfg.distill?.model).toBe('live-model')

    const db = new DatabaseSync(targetDbPath, { readOnly: true })
    const edges = db.prepare('SELECT weight, props_json FROM graph_edges').all() as Array<{
      weight: number
      props_json: string
    }>
    expect(edges).toHaveLength(1)
    expect(edges[0].weight).toBe(0.9)
    expect(JSON.parse(edges[0].props_json).status).toBe('active')
    db.close()
  })
})
