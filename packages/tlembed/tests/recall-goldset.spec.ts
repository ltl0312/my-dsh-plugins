// packages/tlembed/tests/recall-goldset.spec.ts
//
// T5 验收：30 条中文 gold set，比较「纯 FTS」与「FTS + 向量 RRF 融合」的 recall@5。
//
// 为什么是 vitest spec 而不是独立的 .mjs：
//   评测必须直接调用 tlmemory 的 MemoryRecallEngine / VectorChannel，那是 TS 源码；
//   .mjs 无法 import .ts，复制一份 JS 实现又会让「测的不是线上那条路径」。所以用 spec，
//   并用 describe.skipIf 在缺模型 / 缺库时整体跳过（CI 机器上没有本地记忆库也不会红）。
//
// 运行：cd packages/tlembed && node_modules/.bin/vitest run tests/recall-goldset.spec.ts
// 真实库会被复制到临时目录再评测 —— 绝不写用户自己的 tlmemory.db。
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { MemoryDB } from '../../tlmemory/src/db.js'
import { MemoryRecallEngine } from '../../tlmemory/src/recall.js'
import { rebuildVectorIndex } from '../../tlmemory/src/reindex.js'
import { VectorChannel } from '../../tlmemory/src/vector-channel.js'
import { DEFAULT_MODEL_DIR } from '../src/config.js'
import { resolveModelIdentity } from '../src/provider.js'
import { Sidecar } from '../src/sidecar.js'

interface GoldQuery {
  id: string
  group: 'synonym' | 'literal' | 'short'
  query: string
  expect: string
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.dirname(HERE)
const GOLD_FILE = path.resolve(HERE, '../../../doc/plans/tlembed-goldset.json')
const LIVE_DB = process.env.TLMEMORY_DB ?? path.join(os.homedir(), '.dsh', 'tlmemory.db')
const MODEL_FILE = path.join(DEFAULT_MODEL_DIR, 'model.onnx')

const gold: { queries: GoldQuery[] } = JSON.parse(readFileSync(GOLD_FILE, 'utf8'))
const usable = existsSync(LIVE_DB) && existsSync(MODEL_FILE)

const cleanups: Array<() => void> = []
afterAll(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    try {
      fn?.()
    } catch {
      /* 清理失败不影响结论 */
    }
  }
})

function copyDatabase(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tlembed-gold-'))
  const target = path.join(dir, 'tlmemory.db')
  copyFileSync(LIVE_DB, target)
  for (const suffix of ['-wal', '-shm']) {
    const extra = `${LIVE_DB}${suffix}`
    if (existsSync(extra)) copyFileSync(extra, `${target}${suffix}`)
  }
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return target
}

function recall(texts: Array<{ content?: string; name?: string }>, needle: string): boolean {
  return texts.some((node) => `${node.content ?? ''}`.includes(needle) || `${node.name ?? ''}`.includes(needle))
}

describe.skipIf(!usable)('gold set：hybrid vs FTS（recall@5）', () => {
  it('同义组提升 ≥30%，字面组下降 ≤5 个百分点，短词组不许退化', async () => {
    const dbPath = copyDatabase()
    const db = new MemoryDB(dbPath)
    const engine = new MemoryRecallEngine(db)
    const identity = resolveModelIdentity(DEFAULT_MODEL_DIR)
    const sidecar = new Sidecar({
      pythonPath: process.env.TLEMBED_PYTHON ?? 'python',
      scriptPath: path.join(PACKAGE_ROOT, 'sidecar', 'server.py'),
      modelDir: DEFAULT_MODEL_DIR,
      idleTimeoutSec: 600,
      threads: 2,
      maxRestarts: 1,
    })
    cleanups.push(() => void sidecar.stop())
    expect(await sidecar.ensure()).toBe(true)

    const provider = {
      id: 'tlembed-sidecar',
      modelId: identity.modelId,
      dim: identity.dim,
      status: () => ({ state: 'ready' as const, modelId: identity.modelId, dim: identity.dim }),
      embed: (texts: string[]) => sidecar.embed(texts),
    }
    const before = Date.now()
    const built = await rebuildVectorIndex(db, {
      modelId: identity.modelId,
      dim: identity.dim,
      embed: (texts) => provider.embed(texts),
      batchSize: 64,
    })
    const buildMs = Date.now() - before
    expect(built.embedded + built.skipped).toBe(built.total)
    expect(built.failedBatches).toBe(0)

    // gold set 自检：每条 expect 必须真的存在于库里，否则「0 命中」是题目坏了而不是召回坏了
    const leaves = db.listLeafEmbeddingSources()
    const missing = gold.queries.filter((entry) => !leaves.some((leaf) => `${leaf.content ?? ''}`.includes(entry.expect)))
    expect(missing.map((entry) => `${entry.id}:${entry.expect}`)).toEqual([])

    const channel = new VectorChannel(db.vectors, provider)
    const totals: Record<string, { n: number; fts: number; hybrid: number }> = {
      synonym: { n: 0, fts: 0, hybrid: 0 },
      literal: { n: 0, fts: 0, hybrid: 0 },
      short: { n: 0, fts: 0, hybrid: 0 },
    }
    const detail: string[] = []

    for (const entry of gold.queries) {
      const ftsHits = engine.rankFts(entry.query, '', 5)
      const hybridHits = (
        await engine.recallHybrid(entry.query, '', 5, { channel, feedback: false })
      ).results
      const ftsOk = recall(ftsHits, entry.expect)
      const hybridOk = recall(hybridHits, entry.expect)
      const bucket = totals[entry.group]
      bucket.n += 1
      if (ftsOk) bucket.fts += 1
      if (hybridOk) bucket.hybrid += 1
      detail.push(
        `${entry.id} ${ftsOk ? 'FTS✓' : 'FTS✗'} ${hybridOk ? 'HYB✓' : 'HYB✗'} ${entry.query}`,
      )
    }

    const rate = (bucket: { n: number; fts: number; hybrid: number }, key: 'fts' | 'hybrid'): number =>
      bucket.n === 0 ? 0 : bucket[key] / bucket.n
    const synFts = rate(totals.synonym, 'fts')
    const synHybrid = rate(totals.synonym, 'hybrid')
    const litFts = rate(totals.literal, 'fts')
    const litHybrid = rate(totals.literal, 'hybrid')
    const shortFts = rate(totals.short, 'fts')
    const shortHybrid = rate(totals.short, 'hybrid')
    const pct = (value: number): string => `${(value * 100).toFixed(0)}%`
    const rel = (from: number, to: number): string => {
      if (from === 0) return to === 0 ? '±0%' : `+∞（基线 0）`
      const delta = (to - from) / from
      return `${delta >= 0 ? '+' : ''}${(delta * 100).toFixed(1)}%`
    }

    // eslint-disable-next-line no-console
    console.log(
      [
        '',
        `[goldset] 索引：${built.total} 条叶子 / 新算 ${built.embedded} / 跳过 ${built.skipped} / 耗时 ${buildMs} ms`,
        `[goldset] 同义 ${pct(synFts)}→${pct(synHybrid)} (${rel(synFts, synHybrid)}) | 字面 ${pct(litFts)}→${pct(litHybrid)} (${rel(litFts, litHybrid)}) | 短词 ${pct(shortFts)}→${pct(shortHybrid)} (${rel(shortFts, shortHybrid)})`,
        ...detail,
        '',
      ].join('\n'),
    )

    // 字面组下降按「百分点」计：0.80 → 0.78 是 -2 个百分点，不是 -2.5%
    expect(litHybrid).toBeGreaterThanOrEqual(litFts - 0.05)
    expect(shortHybrid).toBeGreaterThanOrEqual(shortFts)
    if (synFts > 0) {
      expect((synHybrid - synFts) / synFts).toBeGreaterThanOrEqual(0.3)
    } else {
      expect(synHybrid).toBeGreaterThanOrEqual(0.6)
    }

    db.close()
  }, 600_000)
})
