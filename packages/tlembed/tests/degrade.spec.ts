// packages/tlembed/tests/degrade.spec.ts
//
// T2 验收的「降级路径」：侧车不可用时，召回必须**逐字节等于纯 FTS**，
// 而且必须诚实上报 channel='fts' / degraded=true。
//
// 这里不需要真的起 python：向量通道只在 provider.status().state === 'ready'
// 时才参与，所以「一个 state 是 degraded 的 provider」就是侧车挂掉后的等价物。
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { MemoryDB } from '../../tlmemory/src/db.js'
import { MemoryRecallEngine } from '../../tlmemory/src/recall.js'
import { VectorChannel } from '../../tlmemory/src/vector-channel.js'
import type { EmbeddingProvider } from '../../tlmemory/src/vector-provider.js'

const LIVE_DB = process.env.TLMEMORY_DB ?? path.join(os.homedir(), '.dsh', 'tlmemory.db')
const usable = existsSync(LIVE_DB)
const cleanups: Array<() => void> = []

afterAll(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.()
    } catch {
      /* 清理失败不影响结论 */
    }
  }
})

function copyDatabase(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tlembed-degrade-'))
  const target = path.join(dir, 'tlmemory.db')
  copyFileSync(LIVE_DB, target)
  for (const suffix of ['-wal', '-shm']) {
    const extra = `${LIVE_DB}${suffix}`
    if (existsSync(extra)) copyFileSync(extra, `${target}${suffix}`)
  }
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return target
}

function degradedProvider(): EmbeddingProvider {
  return {
    id: 'tlembed-sidecar',
    modelId: 'bge-small-zh-v1.5',
    dim: 512,
    status: () => ({ state: 'degraded', detail: '侧车已连续失败 3 次，停止自动重启（code=1）' }),
    // 真被调用就是 bug：降级时绝不该再去碰侧车
    embed: () => Promise.reject(new Error('降级状态下不应调用 embed')),
  }
}

describe.skipIf(!usable)('降级：侧车不可用时召回退化为纯 FTS', () => {
  it('channel=fts、degraded=true，结果与 rankFts 完全一致', async () => {
    const db = new MemoryDB(copyDatabase())
    const engine = new MemoryRecallEngine(db)
    const channel = new VectorChannel(db.vectors, degradedProvider())
    const query = '失熵症与身体的感觉'

    const ftsOnly = engine.rankFts(query, '', 5)
    const outcome = await engine.recallHybrid(query, '', 5, { channel, feedback: false })

    expect(outcome.channel).toBe('fts')
    expect(outcome.degraded).toBe(true)
    expect(outcome.vectorHits).toBe(0)
    expect(outcome.results.map((hit) => hit.id)).toEqual(ftsOnly.map((hit) => hit.id))
    expect(outcome.results.every((hit) => hit.channel === 'fts')).toBe(true)

    db.close()
  })

  it('通道为 null 时同样退化，且不报 degraded（本来就没接向量）', async () => {
    const db = new MemoryDB(copyDatabase())
    const engine = new MemoryRecallEngine(db)
    const outcome = await engine.recallHybrid('失熵症', '', 5, { channel: null, feedback: false })

    expect(outcome.channel).toBe('fts')
    expect(outcome.degraded).toBe(false)
    expect(outcome.results.length).toBeGreaterThan(0)

    db.close()
  })
})
