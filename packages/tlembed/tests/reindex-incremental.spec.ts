// packages/tlembed/tests/reindex-incremental.spec.ts
//
// T3 验收：首次全量建索引 <60s，**再跑一次增量必须是 0 条重算**。
// 这条最容易假成功：如果 content_hash 里混进了 updated_at 或时间戳，
// 第二次跑会把 1458 条全部重算一遍，看起来「成功」但每秒都在烧 CPU。
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { MemoryDB } from '../../tlmemory/src/db.js'
import { rebuildVectorIndex, vectorIndexStats } from '../../tlmemory/src/reindex.js'
import { DEFAULT_MODEL_DIR } from '../src/config.js'
import { resolveModelIdentity } from '../src/provider.js'
import { Sidecar } from '../src/sidecar.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.dirname(HERE)
const LIVE_DB = process.env.TLMEMORY_DB ?? path.join(os.homedir(), '.dsh', 'tlmemory.db')
const MODEL_FILE = path.join(DEFAULT_MODEL_DIR, 'model.onnx')
const usable = existsSync(LIVE_DB) && existsSync(MODEL_FILE)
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

describe.skipIf(!usable)('增量重建：第二次必须 0 条重算', () => {
  it('首次全量 <60s，二次 skipped===total && embedded===0，覆盖率 100%', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tlembed-reindex-'))
    const dbPath = path.join(dir, 'tlmemory.db')
    copyFileSync(LIVE_DB, dbPath)
    for (const suffix of ['-wal', '-shm']) {
      const extra = `${LIVE_DB}${suffix}`
      if (existsSync(extra)) copyFileSync(extra, `${dbPath}${suffix}`)
    }
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const db = new MemoryDB(dbPath)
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

    const startedAt = Date.now()
    const first = await rebuildVectorIndex(db, {
      modelId: identity.modelId,
      dim: identity.dim,
      embed: (texts) => sidecar.embed(texts),
      batchSize: 64,
    })
    const firstMs = Date.now() - startedAt
    expect(first.total).toBeGreaterThan(0)
    expect(first.embedded).toBe(first.total)
    expect(first.failedBatches).toBe(0)
    expect(firstMs).toBeLessThan(60_000)

    const second = await rebuildVectorIndex(db, {
      modelId: identity.modelId,
      dim: identity.dim,
      embed: () => Promise.reject(new Error('增量重建不该再调用 embed')),
      batchSize: 64,
    })
    expect(second.total).toBe(first.total)
    expect(second.embedded).toBe(0)
    expect(second.skipped).toBe(second.total)
    expect(second.failedBatches).toBe(0)

    const stats = vectorIndexStats(db, identity.modelId)
    expect(stats.coverage).toBe(1)
    expect(stats.rows).toBe(first.total)

    db.close()
  }, 300_000)
})
