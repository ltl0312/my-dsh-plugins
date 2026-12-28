import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryDB } from '../src/core/db.js'
import { projectRecordToGraph, searchGraph } from '../src/core/graph.js'
import { reindexAll } from '../src/core/reindex.js'
import { classifyValidity, hybridSearch, mergeLaneScores } from '../src/core/search.js'
import {
  ensureFtsTokenizerCurrent,
  getTokenizer,
  initTokenizer,
  type Tokenizer,
} from '../src/core/tokenizer.js'
import type { MemoryNodeV3 } from '../src/core/types.js'
import { VectorChannel } from '../src/core/vector-channel.js'
import { createHttpEmbeddingProvider } from '../src/core/vector-provider.js'
import type { SqlDatabase } from '../src/sqlite.js'
import { RRF_K, quantizeVector } from '../src/vector-score.js'
import type { EmbeddingProvider, ProviderStatus } from '../src/vector-provider.js'

const DAY_MS = 86_400_000
const openDbs: MemoryDB[] = []
const openServers: http.Server[] = []

function makeDb(): MemoryDB {
  const db = new MemoryDB(':memory:')
  openDbs.push(db)
  return db
}

function rawDb(db: MemoryDB): SqlDatabase {
  return (db as unknown as { db: SqlDatabase }).db
}

function unitVec(values: number[]): number[] {
  const norm = Math.sqrt(values.reduce((s, v) => s + v * v, 0))
  return norm === 0 ? values : values.map((v) => v / norm)
}

function setNodeTimestamp(db: MemoryDB, id: string, tsMs: number): void {
  rawDb(db)
    .prepare('UPDATE nodes SET created_at = ?, updated_at = ? WHERE id = ?')
    .run(tsMs, tsMs, Number(id))
}

async function startMockEmbedServer(
  handler: (body: Record<string, unknown>, req: http.IncomingMessage) => { status?: number; json: unknown },
): Promise<{ baseUrl: string; requests: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> }> {
  const requests: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      requests.push({ headers: req.headers, body })
      const out = handler(body, req)
      res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(out.json))
    })
  })
  openServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests }
}

async function getClosedPortUrl(): Promise<string> {
  const server = http.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return `http://127.0.0.1:${port}/v1`
}

function makeFakeProvider(
  modelId: string,
  dim: number,
  embedFn: (texts: string[]) => Promise<Float32Array[]>,
  state: ProviderStatus['state'] = 'ready',
): EmbeddingProvider {
  return {
    id: 'fake',
    modelId,
    dim,
    status: () => ({ state, modelId, dim }),
    embed: embedFn,
  }
}

afterEach(async () => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close()
  }
  while (openServers.length > 0) {
    const srv = openServers.pop()
    if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
})

describe('tokenizer', () => {
  it('falls back to bigram-v1 when @node-rs/jieba is absent', async () => {
    const loaded = await initTokenizer({
      loader: async () => {
        throw new Error('Cannot find module @node-rs/jieba')
      },
    })
    expect(loaded.id).toBe('bigram-v1')
    const tok = getTokenizer()
    expect(tok.id).toBe('bigram-v1')
    expect(tok.tokenize('记忆检索SQLite配置')).toBe('记忆 忆检 检索 sqlite 配置')
  })

  it('auto-rebuilds memory_fts when embedding_meta.fts_tokenizer changes', () => {
    const db = makeDb()
    db.upsertByExtKey({
      extKey: 'tok-1',
      name: '记忆检索配置',
      content: '使用 bigram 分词构建 FTS5 索引',
      scope: 'work',
      family: 'work',
    })

    const first = ensureFtsTokenizerCurrent(db)
    expect(first.rebuilt).toBe(true)
    expect(first.tokenizerId).toBe('bigram-v1')

    const metaRow = rawDb(db)
      .prepare("SELECT key, model_id FROM embedding_meta WHERE key = 'fts_tokenizer'")
      .get()
    expect(metaRow?.model_id).toBe('bigram-v1')

    const second = ensureFtsTokenizerCurrent(db)
    expect(second.rebuilt).toBe(false)
    expect(second.tokenizerId).toBe('bigram-v1')

    // Simulate tokenizer version change in embedding_meta
    rawDb(db)
      .prepare("UPDATE embedding_meta SET model_id = 'legacy-trigram' WHERE key = 'fts_tokenizer'")
      .run()

    const third = ensureFtsTokenizerCurrent(db)
    expect(third.rebuilt).toBe(true)
    expect(third.tokenizerId).toBe('bigram-v1')

    // Verify FTS row actually holds tokenized bigrams
    const ftsHit = rawDb(db)
      .prepare("SELECT rowid FROM memory_fts WHERE memory_fts MATCH '\"记忆\"'")
      .all()
    expect(ftsHit.length).toBe(1)

    // Verify switching tokenizer instance triggers rebuild too
    const jiebaStub: Tokenizer = {
      id: 'jieba-v1',
      tokenize: (text: string) => text.toLowerCase().trim(),
    }
    const fourth = ensureFtsTokenizerCurrent(db, { tokenizer: jiebaStub })
    expect(fourth.rebuilt).toBe(true)
    expect(fourth.tokenizerId).toBe('jieba-v1')
  })
})

describe('http embedding provider & vector channel', () => {
  it('calls POST /embeddings on loopback server and respects optional apiKey and index order', async () => {
    const mock = await startMockEmbedServer((body) => {
      const inputs = body.input as string[]
      return {
        json: {
          data: inputs
            .map((_, idx) => ({
              index: idx,
              embedding: unitVec([idx + 1, 0, 0, 0]),
            }))
            .reverse(),
        },
      }
    })

    const providerNoKey = createHttpEmbeddingProvider({
      baseUrl: mock.baseUrl,
      model: 'bge-small-zh-v1.5',
    })
    const vecs = await providerNoKey.embed(['alpha', 'beta'])
    expect(vecs).toHaveLength(2)
    expect(vecs[0].length).toBe(4)
    expect(mock.requests[0].headers.authorization).toBeUndefined()
    expect(mock.requests[0].body.model).toBe('bge-small-zh-v1.5')

    const providerWithKey = createHttpEmbeddingProvider({
      baseUrl: mock.baseUrl,
      model: 'bge-small-zh-v1.5',
      apiKey: 'secret-tok',
      dimensions: 4,
    })
    await providerWithKey.embed(['gamma'])
    expect(mock.requests[1].headers.authorization).toBe('Bearer secret-tok')
    expect(providerWithKey.status().state).toBe('ready')
  })

  it('degrades cleanly on closed port and respects 5s failure cooldown', async () => {
    const db = makeDb()
    const node = db.upsertByExtKey({
      extKey: 'vec-offline-1',
      name: '离线降级节点',
      content: '向量服务离线时应该返回 null',
      scope: 'work',
      family: 'work',
    })
    db.vectors.write('bge-small-zh-v1.5', 4, [
      {
        nodeId: Number(node.id),
        treeType: node.tree_type,
        vec: quantizeVector(unitVec([1, 0, 0, 0])),
        contentHash: 'h1',
      },
    ])

    const closedUrl = await getClosedPortUrl()
    const provider = createHttpEmbeddingProvider({
      baseUrl: closedUrl,
      model: 'bge-small-zh-v1.5',
      timeoutMs: 1000,
    })

    let now = 1_000_000
    const channel = new VectorChannel(db.vectors, provider, { now: () => now })
    const embedSpy = vi.spyOn(provider, 'embed')

    expect(await channel.rank('离线降级')).toBeNull()
    expect(provider.status().state).toBe('degraded')
    expect(embedSpy).toHaveBeenCalledTimes(1)

    // Within 5s cooldown -> must NOT re-call provider
    now += 3_000
    expect(await channel.rank('离线降级')).toBeNull()
    expect(embedSpy).toHaveBeenCalledTimes(1)
  })

  it('returns null and degrades on embedding dimension mismatch', async () => {
    const db = makeDb()
    const node = db.upsertByExtKey({
      extKey: 'vec-dim-1',
      name: '维度不匹配',
      content: '索引为4维但返回8维',
      scope: 'work',
      family: 'work',
    })
    db.vectors.write('bge-small-zh-v1.5', 4, [
      {
        nodeId: Number(node.id),
        treeType: node.tree_type,
        vec: quantizeVector(unitVec([1, 0, 0, 0])),
        contentHash: 'hd1',
      },
    ])

    const mock = await startMockEmbedServer(() => ({
      json: {
        data: [{ index: 0, embedding: unitVec([1, 0, 0, 0, 0, 0, 0, 0]) }],
      },
    }))

    // Provider-level expected dimension mismatch
    const strictProvider = createHttpEmbeddingProvider({
      baseUrl: mock.baseUrl,
      model: 'bge-small-zh-v1.5',
      dimensions: 4,
    })
    await expect(strictProvider.embed(['query'])).rejects.toThrow(/dim/i)
    expect(strictProvider.status().state).toBe('degraded')

    // Channel-level stored vs returned dimension mismatch
    const looseProvider = createHttpEmbeddingProvider({
      baseUrl: mock.baseUrl,
      model: 'bge-small-zh-v1.5',
    })
    const channel = new VectorChannel(db.vectors, looseProvider)
    expect(await channel.rank('query')).toBeNull()
  })

  it('caches node_vec rows for 60s and reloads on invalidate or expiry', async () => {
    const db = makeDb()
    const node = db.upsertByExtKey({
      extKey: 'vec-cache-1',
      name: '缓存测试',
      content: 'int8 缓存 60 秒',
      scope: 'work',
      family: 'work',
    })
    db.vectors.write('m1', 4, [
      {
        nodeId: Number(node.id),
        treeType: node.tree_type,
        vec: quantizeVector(unitVec([1, 0, 0, 0])),
        contentHash: 'hc1',
      },
    ])

    let now = 5_000_000
    const loadSpy = vi.spyOn(db.vectors, 'load')
    const provider = makeFakeProvider('m1', 4, async () => [new Float32Array(unitVec([1, 0, 0, 0]))])
    const channel = new VectorChannel(db.vectors, provider, { now: () => now })

    const r1 = await channel.rank('a')
    expect(r1).toHaveLength(1)
    expect(loadSpy).toHaveBeenCalledTimes(1)

    now += 30_000
    await channel.rank('b')
    expect(loadSpy).toHaveBeenCalledTimes(1)

    now += 35_000
    await channel.rank('c')
    expect(loadSpy).toHaveBeenCalledTimes(2)

    channel.invalidate()
    await channel.rank('d')
    expect(loadSpy).toHaveBeenCalledTimes(3)
  })
})

describe('5-lane fixed-denominator RRF search & decay', () => {
  it('keeps RRF scores bounded and non-inflated when vector lane returns null', async () => {
    const db = makeDb()
    const now = 1_700_000_000_000
    const n1 = db.upsertByExtKey({
      extKey: 'rrf-1',
      name: '数据库驱动选型',
      content: 'sqlite 使用内置 node:sqlite 避免 ABI 崩溃',
      keywords: ['sqlite', '驱动'],
      scope: 'work',
      family: 'work',
    })
    setNodeTimestamp(db, n1.id, now)
    ensureFtsTokenizerCurrent(db)
    projectRecordToGraph(db, db.getNode(n1.id)!)

    db.vectors.write('m1', 4, [
      {
        nodeId: Number(n1.id),
        treeType: n1.tree_type,
        vec: quantizeVector(unitVec([1, 0, 0, 0])),
        contentHash: 'hr1',
      },
    ])

    const onlineProvider = makeFakeProvider('m1', 4, async () => [new Float32Array(unitVec([1, 0, 0, 0]))])
    const offlineProvider = makeFakeProvider(
      'm1',
      4,
      async () => {
        throw new Error('offline')
      },
      'ready',
    )

    const onlineResults = await hybridSearch(db, new VectorChannel(db.vectors, onlineProvider), 'sqlite 驱动', {
      nowMs: now,
    })
    const offlineResults = await hybridSearch(db, new VectorChannel(db.vectors, offlineProvider), 'sqlite 驱动', {
      nowMs: now,
    })
    const nullVecResults = await hybridSearch(db, null, 'sqlite 驱动', { nowMs: now })

    expect(onlineResults).toHaveLength(1)
    expect(offlineResults).toHaveLength(1)
    expect(nullVecResults).toHaveLength(1)

    // Fixed denominator = 5: max score is 1/(60+1)
    expect(onlineResults[0].score).toBeCloseTo(1 / (RRF_K + 1), 8)
    // With vector offline, missing 1 lane reduces score to 4/5 of online score (never inflates!)
    expect(offlineResults[0].score).toBeCloseTo(onlineResults[0].score * (4 / 5), 8)
    expect(nullVecResults[0].score).toBeCloseTo(offlineResults[0].score, 8)
    expect(offlineResults[0].score).toBeLessThanOrEqual(onlineResults[0].score)
  })

  it('prevents recency and importance lanes from injecting unrelated fresh records', async () => {
    const db = makeDb()
    const now = 1_700_000_000_000
    const matching = db.upsertByExtKey({
      extKey: 'cand-match',
      name: '量子纠错编码',
      content: '表面码阈值约为百分之一',
      keywords: ['量子纠错', '表面码'],
      scope: 'work',
      family: 'work',
    })
    const unrelatedFresh = db.upsertByExtKey({
      extKey: 'cand-fresh',
      name: '今天中午吃什么',
      content: '番茄鸡蛋面或者黄焖鸡米饭',
      keywords: ['午餐', '食谱'],
      pinned: true,
      priority: 99,
      scope: 'work',
      family: 'work',
    })
    setNodeTimestamp(db, matching.id, now - 10 * DAY_MS)
    setNodeTimestamp(db, unrelatedFresh.id, now)

    ensureFtsTokenizerCurrent(db)
    projectRecordToGraph(db, db.getNode(matching.id)!)
    projectRecordToGraph(db, db.getNode(unrelatedFresh.id)!)

    const results = await hybridSearch(db, null, '量子纠错', { nowMs: now, limit: 10 })
    const ids = results.map((r) => r.id)
    expect(ids).toContain(matching.id)
    expect(ids).not.toContain(unrelatedFresh.id)
  })

  it('disables decay when forDedup=true and applies max(0.5, 0.5^(days/30)) otherwise', async () => {
    const db = makeDb()
    const now = 1_700_000_000_000
    const node = db.upsertByExtKey({
      extKey: 'decay-old',
      name: '构建产物校验',
      content: '发布前必须核对构建产物清单',
      keywords: ['构建产物', '校验'],
      scope: 'work',
      family: 'work',
    })
    setNodeTimestamp(db, node.id, now - 15 * DAY_MS)
    ensureFtsTokenizerCurrent(db)
    projectRecordToGraph(db, db.getNode(node.id)!)

    const dedup15 = await hybridSearch(db, null, '构建产物', { nowMs: now, forDedup: true })
    const norm15 = await hybridSearch(db, null, '构建产物', { nowMs: now, forDedup: false })
    expect(dedup15).toHaveLength(1)
    expect(norm15).toHaveLength(1)
    expect(dedup15[0].decay).toBe(1)
    expect(norm15[0].decay).toBeCloseTo(Math.max(0.5, Math.pow(0.5, 15 / 30)), 6)
    expect(norm15[0].score).toBeCloseTo(dedup15[0].score * norm15[0].decay, 8)

    // Very old record (365 days) -> floor at 0.5, while forDedup=true stays un-decayed and identical
    setNodeTimestamp(db, node.id, now - 365 * DAY_MS)
    const dedup365 = await hybridSearch(db, null, '构建产物', { nowMs: now, forDedup: true })
    const norm365 = await hybridSearch(db, null, '构建产物', { nowMs: now, forDedup: false })
    expect(dedup365[0].score).toBeCloseTo(dedup15[0].score, 8)
    expect(norm365[0].decay).toBe(0.5)
    expect(norm365[0].score).toBeCloseTo(dedup365[0].score * 0.5, 8)
  })

  it('caps results per source and merges missing per-lane score fields across copies', async () => {
    const db = makeDb()
    const now = 1_700_000_000_000
    for (let i = 0; i < 4; i += 1) {
      const n = db.upsertByExtKey({
        extKey: `src-${i}`,
        name: `缓存策略节点 ${i}`,
        content: '缓存策略配置说明',
        source: 'auto',
        scope: 'work',
        family: 'work',
      })
      setNodeTimestamp(db, n.id, now - i * 1000)
    }
    const manual = db.upsertByExtKey({
      extKey: 'src-manual',
      name: '缓存策略手册',
      content: '缓存策略手工补充说明',
      source: 'manual',
      scope: 'work',
      family: 'work',
    })
    setNodeTimestamp(db, manual.id, now - 5000)
    ensureFtsTokenizerCurrent(db)

    const capped = await hybridSearch(db, null, '缓存策略', {
      nowMs: now,
      capPerSource: 2,
      limit: 10,
    })
    const autoCount = capped.filter((r) => r.source === 'auto').length
    expect(autoCount).toBe(2)
    expect(capped.some((r) => r.id === manual.id)).toBe(true)

    const merged = mergeLaneScores({ fts: 1.5, ftsRank: 1 }, { fts: 0.2, vec: 0.88, vecRank: 2, graph: 1.0 })
    expect(merged).toEqual({ fts: 1.5, ftsRank: 1, vec: 0.88, vecRank: 2, graph: 1.0 })
  })
})

describe('graph projection & validity classification', () => {
  it('skips rp and lore records in projectRecordToGraph and searchGraph', () => {
    const db = makeDb()
    const rpNode = db.upsertByExtKey({
      extKey: 'rp-secret',
      name: '流萤约会记忆',
      content: '橡木蛋糕卷与秘密基地',
      keywords: ['流萤', '橡木蛋糕卷'],
      scope: 'rp',
      family: 'chat',
      charId: 'firefly',
      path: '/rp/firefly/约会/',
    })
    const loreNode = db.upsertByExtKey({
      extKey: 'lore-secret',
      name: '匹诺康尼设定',
      content: '梦境世界观静态切片',
      keywords: ['匹诺康尼', '梦境'],
      scope: 'lore',
      family: 'chat',
      charId: 'firefly',
      path: '/lore/firefly/设定/',
    })
    const workNode = db.upsertByExtKey({
      extKey: 'work-ok',
      name: 'pnpm 构建放行',
      content: 'pnpm-workspace 配置 ignoredBuiltDependencies',
      keywords: ['pnpm', '构建放行'],
      scope: 'work',
      family: 'work',
    })

    projectRecordToGraph(db, db.getNode(rpNode.id)!)
    projectRecordToGraph(db, db.getNode(loreNode.id)!)
    projectRecordToGraph(db, db.getNode(workNode.id)!)
    // Idempotent second call
    projectRecordToGraph(db, db.getNode(workNode.id)!)

    const projected = rawDb(db)
      .prepare('SELECT node_id FROM graph_projected_records')
      .all()
      .map((r) => String(r.node_id))
    expect(projected).not.toContain(rpNode.id)
    expect(projected).not.toContain(loreNode.id)
    expect(projected).toContain(workNode.id)

    const workHits = searchGraph(db, ['pnpm'], { limit: 10 })
    expect(workHits.some((h) => h.nodeId === workNode.id)).toBe(true)

    const rpAttempt = searchGraph(db, ['流萤', '匹诺康尼'], { partitions: ['rp', 'lore'], limit: 10 })
    expect(rpAttempt).toEqual([])
  })

  it('distinguishes all 6 ValidityAxis states', () => {
    const now = 1_700_000_000_000
    const base: MemoryNodeV3 = {
      id: '1',
      tree_type: 'global',
      parent_id: null,
      path: '/work/test/',
      name: 'n',
      is_leaf: 1,
      content: 'c',
      keywords: null,
      scope: 'work',
      char_id: '',
      tags: null,
      reinforce_count: 0,
      is_pinned: 0,
      source: 'manual',
      status: 'confirmed',
      last_injected_at: 0,
      created_at: now - 100 * DAY_MS,
      updated_at: now - 100 * DAY_MS,
    }

    expect(classifyValidity(base, now)).toBe('current')
    expect(classifyValidity({ ...base, validity: 'historical' }, now)).toBe('historical')
    expect(classifyValidity({ ...base, valid_until: now - 1000 }, now)).toBe('expired')
    expect(classifyValidity({ ...base, metadata: { expired_suspect: true } }, now)).toBe('expired_suspect')
    expect(classifyValidity({ ...base, status: 'superseded', superseded_by: '2' }, now)).toBe('superseded')
    expect(classifyValidity({ ...base, status: 'retired' }, now)).toBe('retired')
  })

  it('reindexes FTS, graph (excluding rp/lore), and vectors incrementally', async () => {
    const db = makeDb()
    const w = db.upsertByExtKey({
      extKey: 'idx-w',
      name: '索引重建工程记忆',
      content: '验证 reindexAll 增量哈希',
      keywords: ['reindex', '增量'],
      scope: 'work',
      family: 'work',
    })
    const rp = db.upsertByExtKey({
      extKey: 'idx-rp',
      name: '角色设定记忆',
      content: '不应进入知识图谱',
      scope: 'rp',
      family: 'chat',
      charId: 'firefly',
      path: '/rp/firefly/test/',
    })

    const mock = await startMockEmbedServer((body) => ({
      json: {
        data: (body.input as string[]).map((_, index) => ({
          index,
          embedding: unitVec([1, index, 0, 0]),
        })),
      },
    }))
    const provider = createHttpEmbeddingProvider({
      baseUrl: mock.baseUrl,
      model: 'bge-small-zh-v1.5',
    })

    const first = await reindexAll(db, { provider, dim: 4 })
    expect(first.fts.rebuilt).toBe(true)
    expect(first.graph.projected).toBe(1)
    expect(first.graph.skipped).toBe(1)
    expect(first.vector?.embedded).toBe(2)

    const projected = rawDb(db)
      .prepare('SELECT node_id FROM graph_projected_records')
      .all()
      .map((r) => String(r.node_id))
    expect(projected).toContain(w.id)
    expect(projected).not.toContain(rp.id)

    const second = await reindexAll(db, { provider, dim: 4 })
    expect(second.vector?.embedded).toBe(0)
    expect(second.vector?.skipped).toBe(2)

    // Offline provider must not fail FTS/graph reindex
    const offline = makeFakeProvider('bge-small-zh-v1.5', 4, async () => {
      throw new Error('ECONNREFUSED')
    })
    const third = await reindexAll(db, { provider: offline, dim: 4, forceVectors: true })
    expect(third.graph.projected).toBe(1)
    expect(third.vector?.failedBatches).toBeGreaterThan(0)
    expect(third.vector?.error).toMatch(/ECONNREFUSED/)
  })

  it('preserves previous model vectors when switching to an offline or dim-mismatched provider', async () => {
    const db = makeDb()
    const node = db.upsertByExtKey({
      extKey: 'model-keep-1',
      name: '模型切换回滚保护',
      content: '新模型失败时旧向量不可丢失',
      scope: 'work',
      family: 'work',
    })
    db.vectors.write('old-model', 4, [
      {
        nodeId: Number(node.id),
        treeType: node.tree_type,
        vec: quantizeVector(unitVec([1, 0, 0, 0])),
        contentHash: 'old-hash',
      },
    ])

    const offlineNew = makeFakeProvider('new-model-offline', 4, async () => {
      throw new Error('ECONNREFUSED')
    })
    const rOffline = await reindexAll(db, { provider: offlineNew, dim: 4 })
    expect(rOffline.vector?.droppedModels).toBe(0)
    expect(db.vectors.load('old-model')).toHaveLength(1)

    const mismatchNew = makeFakeProvider('new-model-bad-dim', 4, async () => [
      new Float32Array(unitVec([1, 0, 0, 0, 0, 0, 0, 0])),
    ])
    const rMismatch = await reindexAll(db, { provider: mismatchNew, dim: 4 })
    expect(rMismatch.vector?.droppedModels).toBe(0)
    expect(rMismatch.vector?.error).toMatch(/dim/i)
    expect(db.vectors.load('old-model')).toHaveLength(1)
  })

  it('does not shadow work nodes behind shared core/chat entity rows in searchGraph', () => {
    const db = makeDb()
    const coreNode = db.upsertByExtKey({
      extKey: 'shared-core',
      name: '个人偏好sqlite',
      content: '日常笔记喜欢用 sqlite',
      keywords: ['sqlite'],
      scope: 'core',
      family: 'chat',
    })
    const workNode = db.upsertByExtKey({
      extKey: 'shared-work',
      name: '工程存储sqlite',
      content: '生产插件使用 node:sqlite',
      keywords: ['sqlite'],
      scope: 'work',
      family: 'work',
    })

    // Core/chat node inserted first so graph_nodes.scope/family is 'core'/'chat'
    projectRecordToGraph(db, db.getNode(coreNode.id)!)
    projectRecordToGraph(db, db.getNode(workNode.id)!)

    const workHits = searchGraph(db, ['sqlite'], { family: 'work', partitions: ['work'], limit: 10 })
    expect(workHits.map((h) => h.nodeId)).toEqual([workNode.id])
  })

  it('finds freshly inserted raw CJK rows via LIKE supplement even when pre-tokenized rows fill perLaneLimit', async () => {
    const db = makeDb()
    const now = 1_700_000_000_000
    for (let i = 0; i < 4; i += 1) {
      const n = db.upsertByExtKey({
        extKey: `pre-cjk-${i}`,
        name: `缓存预热策略${i}`,
        content: '缓存预热基础配置说明',
        keywords: ['缓存预热'],
        scope: 'work',
        family: 'work',
      })
      setNodeTimestamp(db, n.id, now - (i + 1) * 60_000)
    }

    ensureFtsTokenizerCurrent(db)

    // Inserted AFTER ensureFtsTokenizerCurrent -> raw unsegmented CJK inside unicode61 memory_fts
    const fresh = db.upsertByExtKey({
      extKey: 'fresh-cjk',
      name: '缓存预热最新故障复盘',
      content: '缓存预热在重启后命中率提升',
      keywords: ['缓存预热'],
      scope: 'work',
      family: 'work',
    })
    setNodeTimestamp(db, fresh.id, now)

    const hits = await hybridSearch(db, null, '缓存预热', {
      nowMs: now,
      perLaneLimit: 2,
      limit: 5,
    })
    expect(hits.some((h) => h.id === fresh.id)).toBe(true)
    const freshHit = hits.find((h) => h.id === fresh.id)!
    expect(freshHit.lanes.fts).toBeGreaterThan(0)
    expect(freshHit.lanes.fts).toBeLessThanOrEqual(1)
  })

  it('normalizes over-unit embeddings consistently between reindexAll and VectorChannel.rank', async () => {
    const db = makeDb()
    const target = db.upsertByExtKey({
      extKey: 'unnorm-target',
      name: '向量归一化目标',
      content: '方向接近 [10, 1]',
      scope: 'work',
      family: 'work',
    })
    const distractor = db.upsertByExtKey({
      extKey: 'unnorm-distractor',
      name: '向量归一化干扰',
      content: '方向接近 [10, 10]',
      scope: 'work',
      family: 'work',
    })

    // Without normalization, [10, 1, 0, 0] and [10, 10, 0, 0] both saturate to [127, 127, 0, 0] / [127, 127]
    const overUnitProvider = makeFakeProvider('unnorm-m', 4, async (texts) =>
      texts.map((t) => {
        if (t.includes('向量归一化目标')) return new Float32Array([10, 1, 0, 0])
        if (t.includes('向量归一化干扰')) return new Float32Array([10, 10, 0, 0])
        return new Float32Array([10, 0, 0, 0])
      }),
    )
    await reindexAll(db, { provider: overUnitProvider, dim: 4 })

    const channel = new VectorChannel(db.vectors, overUnitProvider)
    const ranked = await channel.rank('查询', { topK: 2 })
    expect(ranked).not.toBeNull()
    expect(ranked![0].nodeId).toBe(Number(target.id))
    expect(ranked![1].nodeId).toBe(Number(distractor.id))
    expect(ranked![0].score).toBeGreaterThan(ranked![1].score)
  })

  it('does not let out-of-scope rp/lore or retired rows starve valid work rows in vec or graph lanes', async () => {
    const db = makeDb()
    const now = 1_700_000_000_000

    const validWork = db.upsertByExtKey({
      extKey: 'valid-work-starve',
      name: '关键部署结论',
      content: '网关端口监听说明',
      keywords: ['网关端口'],
      scope: 'work',
      family: 'work',
    })
    setNodeTimestamp(db, validWork.id, now)
    projectRecordToGraph(db, db.getNode(validWork.id)!)

    const vecRows = [
      {
        nodeId: Number(validWork.id),
        treeType: validWork.tree_type,
        vec: quantizeVector(unitVec([0.9, 0.43, 0, 0])),
        contentHash: 'vw',
      },
    ]

    for (let i = 0; i < 6; i += 1) {
      const rp = db.upsertByExtKey({
        extKey: `rp-starve-${i}`,
        name: `角色干扰${i}`,
        content: '网关端口 RP 干扰',
        keywords: ['网关端口'],
        scope: 'rp',
        family: 'chat',
        charId: 'firefly',
        path: `/rp/firefly/starve${i}/`,
      })
      vecRows.push({
        nodeId: Number(rp.id),
        treeType: rp.tree_type,
        vec: quantizeVector(unitVec([1, 0, 0, 0])),
        contentHash: `vrp-${i}`,
      })

      const retired = db.upsertByExtKey({
        extKey: `ret-starve-${i}`,
        name: `退役干扰${i}`,
        content: '网关端口 retired 干扰',
        keywords: ['网关端口'],
        scope: 'work',
        family: 'work',
      })
      rawDb(db).prepare("UPDATE nodes SET status = 'retired' WHERE id = ?").run(Number(retired.id))
      vecRows.push({
        nodeId: Number(retired.id),
        treeType: retired.tree_type,
        vec: quantizeVector(unitVec([1, 0, 0, 0])),
        contentHash: `vret-${i}`,
      })
    }
    db.vectors.write('starve-m', 4, vecRows)

    const provider = makeFakeProvider('starve-m', 4, async () => [new Float32Array(unitVec([1, 0, 0, 0]))])
    const channel = new VectorChannel(db.vectors, provider)

    const res = await hybridSearch(db, channel, '网关端口', {
      nowMs: now,
      family: 'work',
      partitions: ['work'],
      perLaneLimit: 2,
      vectorTopK: 2,
      limit: 5,
    })
    expect(res.map((r) => r.id)).toEqual([validWork.id])
    expect(res[0].lanes.vecRank).toBe(1)
    expect(res[0].lanes.graphRank).toBe(1)
  })

  it('tracks shared graph_edges owners without weight inflation and cleans up rp/lore transitions', () => {
    const db = makeDb()
    const n1 = db.upsertByExtKey({
      extKey: 'edge-owner-1',
      name: '节点一',
      content: 'alpha beta first',
      keywords: ['alpha', 'beta'],
      scope: 'work',
      family: 'work',
    })
    const n2 = db.upsertByExtKey({
      extKey: 'edge-owner-2',
      name: '节点二',
      content: 'alpha beta second',
      keywords: ['alpha', 'beta'],
      scope: 'work',
      family: 'work',
    })

    projectRecordToGraph(db, db.getNode(n1.id)!)
    projectRecordToGraph(db, db.getNode(n2.id)!)

    const readCoEdge = () =>
      rawDb(db)
        .prepare("SELECT id, weight, source_node_id, props_json FROM graph_edges WHERE relation = 'co_occurs'")
        .all()
        .find((row) => {
          const owners = JSON.parse(String(row.props_json ?? '{}')).sourceNodeIds as string[] | undefined
          return owners && owners.length > 0
        })

    // Query specifically the alpha-beta edge via graph_nodes norm_names
    const getAlphaBetaEdge = () =>
      rawDb(db)
        .prepare(
          `SELECT e.id, e.weight, e.source_node_id, e.props_json
           FROM graph_edges e
           JOIN graph_nodes s ON s.id = e.src_id
           JOIN graph_nodes d ON d.id = e.dst_id
           WHERE (s.norm_name = 'alpha' AND d.norm_name = 'beta')
              OR (s.norm_name = 'beta' AND d.norm_name = 'alpha')`,
        )
        .get()

    expect(readCoEdge()).toBeDefined()
    const edge1 = getAlphaBetaEdge()!
    expect(Number(edge1.weight)).toBeCloseTo(1.1, 6)
    expect(JSON.parse(String(edge1.props_json)).sourceNodeIds).toEqual([n1.id, n2.id].sort())

    // Modify n1 content (forces re-projection past hash guard) -> weight must NOT inflate!
    db.updateNode(n1.id, { content: 'alpha beta first revised' })
    projectRecordToGraph(db, db.getNode(n1.id)!)
    const edgeAfterReproj = getAlphaBetaEdge()!
    expect(Number(edgeAfterReproj.weight)).toBeCloseTo(1.1, 6)
    expect(JSON.parse(String(edgeAfterReproj.props_json)).sourceNodeIds).toEqual([n1.id, n2.id].sort())

    // Transition n1 from work -> rp -> n1 cleaned up, shared edge preserved under n2!
    rawDb(db).prepare("UPDATE nodes SET scope = 'rp', family = 'chat' WHERE id = ?").run(Number(n1.id))
    projectRecordToGraph(db, db.getNode(n1.id)!)

    const projectedAfterRp = rawDb(db)
      .prepare('SELECT node_id FROM graph_projected_records')
      .all()
      .map((r) => String(r.node_id))
    expect(projectedAfterRp).not.toContain(n1.id)
    expect(projectedAfterRp).toContain(n2.id)

    const edgeAfterRp = getAlphaBetaEdge()!
    expect(Number(edgeAfterRp.weight)).toBeCloseTo(1.0, 6)
    expect(String(edgeAfterRp.source_node_id)).toBe(n2.id)
    expect(JSON.parse(String(edgeAfterRp.props_json)).sourceNodeIds).toEqual([n2.id])

    // Retire n2 -> shared edge now has zero owners and is deleted!
    rawDb(db).prepare("UPDATE nodes SET status = 'retired' WHERE id = ?").run(Number(n2.id))
    projectRecordToGraph(db, db.getNode(n2.id)!)
    expect(getAlphaBetaEdge()).toBeUndefined()
  })
})
