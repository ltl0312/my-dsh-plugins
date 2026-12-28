// packages/tlmemory/src/core/tokenizer.ts
// Versioned tokenizer with lazy optional @node-rs/jieba loading and pure CJK bigram fallback.
// Hard constraint: zero cordis / dsh-* / schemastery imports; node:sqlite via MemoryDB only.

import type { SqlDatabase } from '../sqlite.js'
import type { MemoryDB } from './db.js'

export type TokenizerId = 'jieba-v1' | 'bigram-v1'

export interface Tokenizer {
  readonly id: TokenizerId
  tokenize(text: string): string
}

export interface InitTokenizerOptions {
  disableJieba?: boolean
  loader?: () => Promise<unknown>
}

export interface EnsureFtsResult {
  rebuilt: boolean
  tokenizerId: string
}

const FTS_TOKENIZER_META_KEY = 'fts_tokenizer'
const OPTIONAL_JIEBA_SPECIFIER = '@node-rs/jieba'
const CJK_RE = /^[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]+$/
const TOKEN_RUN_RE = /[a-z0-9_]+|[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]+/g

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

function tokenizeBigram(text: string): string {
  const normalized = String(text ?? '').normalize('NFKC').toLowerCase()
  if (!normalized.trim()) return ''

  const tokens: string[] = []
  TOKEN_RUN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TOKEN_RUN_RE.exec(normalized)) !== null) {
    const run = match[0]
    if (!run) continue
    if (CJK_RE.test(run)) {
      if (run.length === 1) {
        tokens.push(run)
      } else {
        for (let i = 0; i <= run.length - 2; i += 1) {
          tokens.push(run.slice(i, i + 2))
        }
      }
    } else {
      tokens.push(run)
    }
  }
  return tokens.join(' ')
}

export const BIGRAM_TOKENIZER: Tokenizer = Object.freeze({
  id: 'bigram-v1',
  tokenize: tokenizeBigram,
})

let activeTokenizer: Tokenizer = BIGRAM_TOKENIZER

function resolveRawDb(db: MemoryDB): SqlDatabase {
  return (db as unknown as { db: SqlDatabase }).db
}

function extractJiebaCut(mod: unknown): ((text: string, hmm?: boolean) => string[]) | null {
  if (!mod || typeof mod !== 'object') return null
  const rec = mod as Record<string, unknown>
  if (typeof rec.cut === 'function') {
    return (text: string, hmm?: boolean) => (rec.cut as (t: string, h?: boolean) => string[])(text, hmm)
  }
  const def = rec.default
  if (def && typeof def === 'object') {
    const defRec = def as Record<string, unknown>
    if (typeof defRec.cut === 'function') {
      return (text: string, hmm?: boolean) => (defRec.cut as (t: string, h?: boolean) => string[])(text, hmm)
    }
  }
  return null
}

/**
 * Lazily attempts to load `@node-rs/jieba`.
 * Always falls back cleanly to pure CJK `bigram-v1` when absent or unusable.
 */
export async function initTokenizer(options: InitTokenizerOptions = {}): Promise<Tokenizer> {
  if (options.disableJieba) {
    activeTokenizer = BIGRAM_TOKENIZER
    return activeTokenizer
  }
  const loader =
    options.loader ??
    (async (): Promise<unknown> => {
      // Dynamic specifier avoids static bundler/TS resolution errors when optional binary is absent.
      return import(/* @vite-ignore */ OPTIONAL_JIEBA_SPECIFIER)
    })

  try {
    const mod = await loader()
    const cut = extractJiebaCut(mod)
    if (!cut) {
      activeTokenizer = BIGRAM_TOKENIZER
      return activeTokenizer
    }
    const jiebaTokenizer: Tokenizer = {
      id: 'jieba-v1',
      tokenize(text: string): string {
        const normalized = String(text ?? '').normalize('NFKC').toLowerCase()
        if (!normalized.trim()) return ''
        const parts = cut(normalized, true)
          .map((p) => String(p ?? '').trim())
          .filter((p) => p.length > 0 && /[\p{L}\p{N}_]/u.test(p))
        return parts.join(' ')
      },
    }
    // Smoke check to ensure native binding actually executes without crashing.
    jiebaTokenizer.tokenize('测试')
    activeTokenizer = jiebaTokenizer
    return activeTokenizer
  } catch {
    activeTokenizer = BIGRAM_TOKENIZER
    return activeTokenizer
  }
}

/** Returns the active versioned tokenizer (`jieba-v1` if initialized, else `bigram-v1`). */
export function getTokenizer(): Tokenizer {
  return activeTokenizer
}

/** Tokenizes text into unique normalized tokens for graph/query matching. */
export function tokenizeToArray(text: string, tokenizer: Tokenizer = getTokenizer()): string[] {
  const raw = tokenizer.tokenize(text)
  if (!raw) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/\s+/)) {
    const clean = part.trim().toLowerCase()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

/** Reads the currently recorded tokenizer ID from `embedding_meta` (`key = 'fts_tokenizer'`). */
export function getStoredFtsTokenizerId(db: MemoryDB): string | null {
  const raw = resolveRawDb(db)
  const row = raw
    .prepare('SELECT model_id, provider, meta_json FROM embedding_meta WHERE key = ?')
    .get(FTS_TOKENIZER_META_KEY)
  if (!row) return null
  const modelId = typeof row.model_id === 'string' ? row.model_id.trim() : ''
  if (modelId) return modelId
  if (typeof row.meta_json === 'string' && row.meta_json.trim()) {
    try {
      const parsed = JSON.parse(row.meta_json) as { tokenizerId?: unknown }
      if (typeof parsed.tokenizerId === 'string' && parsed.tokenizerId.trim()) {
        return parsed.tokenizerId.trim()
      }
    } catch {
      /* ignore malformed metadata */
    }
  }
  const provider = typeof row.provider === 'string' ? row.provider.trim() : ''
  return provider || null
}

function hasMemoryFtsTable(raw: SqlDatabase): boolean {
  const row = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_fts'")
    .get()
  return Boolean(row)
}

/** Returns true if `memory_fts` uses `unicode61` tokenization (post-v3 tokenizer rebuild). */
export function isUnicode61Fts(db: MemoryDB): boolean {
  const raw = resolveRawDb(db)
  const row = raw
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_fts'")
    .get()
  const sql = typeof row?.sql === 'string' ? row.sql.toLowerCase() : ''
  return sql.includes('unicode61')
}

/** Rebuilds `memory_fts` with `unicode61` over pre-tokenized active nodes and updates `embedding_meta`. */
export function rebuildFtsIndex(db: MemoryDB, tokenizer: Tokenizer = getTokenizer()): number {
  const raw = resolveRawDb(db)
  const now = Date.now()
  let indexed = 0

  raw.transaction(() => {
    raw.exec(`
      DROP TRIGGER IF EXISTS trg_nodes_ai;
      DROP TRIGGER IF EXISTS trg_nodes_ad;
      DROP TRIGGER IF EXISTS trg_nodes_au;
      DROP TABLE IF EXISTS memory_fts;

      CREATE VIRTUAL TABLE memory_fts USING fts5(
        tree_type, path, name, content, keywords, tags,
        tokenize = 'unicode61'
      );
    `)

    const rows = raw
      .prepare(
        `SELECT id, tree_type, path, name, content, keywords, COALESCE(tags, '') AS tags
         FROM nodes
         WHERE status NOT IN ('retired', 'superseded', 'merged')`,
      )
      .all()

    const insert = raw.prepare(
      'INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords, tags) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    for (const row of rows) {
      insert.run(
        Number(row.id),
        String(row.tree_type ?? ''),
        tokenizer.tokenize(String(row.path ?? '')),
        tokenizer.tokenize(String(row.name ?? '')),
        tokenizer.tokenize(String(row.content ?? '')),
        tokenizer.tokenize(String(row.keywords ?? '')),
        tokenizer.tokenize(String(row.tags ?? '')),
      )
      indexed += 1
    }

    raw.exec(V3_FTS_TRIGGERS_SQL)

    raw
      .prepare(
        `INSERT INTO embedding_meta (key, model_id, dim, provider, meta_json, updated_at)
         VALUES (?, ?, NULL, 'tokenizer', ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           model_id = excluded.model_id,
           dim = NULL,
           provider = excluded.provider,
           meta_json = excluded.meta_json,
           updated_at = excluded.updated_at`,
      )
      .run(FTS_TOKENIZER_META_KEY, tokenizer.id, JSON.stringify({ tokenizerId: tokenizer.id }), now)
  })()

  return indexed
}

/** Updates a single node's pre-tokenized row in `memory_fts` (or deletes it if inactive). */
export function syncNodeFts(db: MemoryDB, nodeId: string | number, tokenizer: Tokenizer = getTokenizer()): void {
  const numericId = Number(nodeId)
  if (!Number.isInteger(numericId) || numericId <= 0) return
  const raw = resolveRawDb(db)
  if (!hasMemoryFtsTable(raw)) return
  raw.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(numericId)
  const row = raw
    .prepare(
      `SELECT id, tree_type, path, name, content, keywords, COALESCE(tags, '') AS tags, status
       FROM nodes
       WHERE id = ?`,
    )
    .get(numericId)
  if (!row) return
  const status = String(row.status ?? 'confirmed')
  if (status === 'retired' || status === 'superseded' || status === 'merged') return
  raw
    .prepare(
      'INSERT INTO memory_fts(rowid, tree_type, path, name, content, keywords, tags) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      numericId,
      String(row.tree_type ?? ''),
      tokenizer.tokenize(String(row.path ?? '')),
      tokenizer.tokenize(String(row.name ?? '')),
      tokenizer.tokenize(String(row.content ?? '')),
      tokenizer.tokenize(String(row.keywords ?? '')),
      tokenizer.tokenize(String(row.tags ?? '')),
    )
}

/**
 * Ensures `memory_fts` matches the active tokenizer recorded in `embedding_meta.fts_tokenizer`.
 * Rebuilds automatically when missing or mismatched.
 */
export function ensureFtsTokenizerCurrent(
  db: MemoryDB,
  options: { tokenizer?: Tokenizer } = {},
): EnsureFtsResult {
  const tokenizer = options.tokenizer ?? getTokenizer()
  const raw = resolveRawDb(db)
  const storedId = getStoredFtsTokenizerId(db)

  if (storedId === tokenizer.id && hasMemoryFtsTable(raw) && isUnicode61Fts(db)) {
    return { rebuilt: false, tokenizerId: tokenizer.id }
  }

  rebuildFtsIndex(db, tokenizer)
  return { rebuilt: true, tokenizerId: tokenizer.id }
}
