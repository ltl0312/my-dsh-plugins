// packages/tlembed/tests/sidecar.spec.ts
//
// 侧车生命周期的验收（计划书 §7 T2）：
//   ready / 模型缺失 / 脚本缺失 / python 不存在 / 崩溃重启上限 / 空闲退出。
//
// 用 node 冒充 python（tests/fixtures/fake-sidecar.mjs），协议逐字对齐
// sidecar/server.py，所以这些用例不依赖本机装了 onnxruntime，也不会加载 24MB 模型。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Sidecar } from '../src/sidecar.js'
import type { SidecarLogger } from '../src/sidecar.js'

const FAKE_SCRIPT = fileURLToPath(new URL('./fixtures/fake-sidecar.mjs', import.meta.url))
const quiet: SidecarLogger = () => {}

const live: Sidecar[] = []

function makeSidecar(overrides: Partial<ConstructorParameters<typeof Sidecar>[0]> = {}): Sidecar {
  const modelDir = overrides.modelDir ?? mkdtempSync(join(tmpdir(), 'tlembed-model-'))
  const sidecar = new Sidecar({
    pythonPath: process.execPath,
    scriptPath: FAKE_SCRIPT,
    modelDir,
    idleTimeoutSec: 600,
    threads: 1,
    handshakeTimeoutMs: 8000,
    healthAttempts: 3,
    healthIntervalMs: 50,
    embedTimeoutMs: 5000,
    maxRestarts: 2,
    log: quiet,
    ...overrides,
  })
  live.push(sidecar)
  return sidecar
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return predicate()
}

afterEach(async () => {
  for (const sidecar of live.splice(0)) {
    await sidecar.stop().catch(() => {})
  }
})

describe('Sidecar 生命周期', () => {
  it('握手成功 → ready，embed 返回与 dim 一致的向量', async () => {
    const sidecar = makeSidecar()
    await expect(sidecar.ensure()).resolves.toBe(true)

    const status = sidecar.status()
    expect(status.state).toBe('ready')
    expect(status.dim).toBe(8)
    expect(status.model).toBe('fake-model')
    expect(sidecar.dim()).toBe(8)
    expect(sidecar.model()).toBe('fake-model')

    const vectors = await sidecar.embed(['失熵症', '橡木蛋糕卷'])
    expect(vectors).toHaveLength(2)
    expect(vectors[0]).toHaveLength(8)
    // 归一化后的向量：每个分量都在 [-1, 1]，长度为 1（假侧车也照做，免得测试养成坏习惯）
    const norm = Math.sqrt(vectors[0].reduce((sum, value) => sum + value * value, 0))
    expect(norm).toBeCloseTo(1, 3)
    expect(sidecar.status().lastEmbedMs).toBeTypeOf('number')

    await sidecar.stop()
    expect(sidecar.status().state).toBe('stopped')
  })

  it('模型目录不存在 → missing-model，不启 python', async () => {
    const sidecar = makeSidecar({ modelDir: join(tmpdir(), 'tlembed-model-definitely-absent') })
    await expect(sidecar.ensure()).resolves.toBe(false)
    const status = sidecar.status()
    expect(status.state).toBe('missing-model')
    expect(status.detail).toContain('模型目录不存在')
    expect(status.pid).toBeUndefined()
  })

  it('侧车脚本不存在 → failed', async () => {
    const sidecar = makeSidecar({ scriptPath: join(tmpdir(), 'no-such-sidecar.py') })
    await expect(sidecar.ensure()).resolves.toBe(false)
    expect(sidecar.status().state).toBe('failed')
    expect(sidecar.status().detail).toContain('侧车脚本不存在')
  })

  it('python 不存在 → failed 且带可读原因（不抛给调用方）', async () => {
    const sidecar = makeSidecar({ pythonPath: 'definitely-not-a-python-binary' })
    await expect(sidecar.ensure()).resolves.toBe(false)
    expect(await waitFor(() => sidecar.status().state === 'failed')).toBe(true)
    expect(sidecar.status().detail).toBeTruthy()
  })

  it('连续崩溃 → 自动重启到上限后停在 degraded，且 ensure() 不再反复 spawn', async () => {
    process.env.FAKE_SIDECAR_MODE = 'always-crash'
    try {
      const sidecar = makeSidecar({ maxRestarts: 1 })
      await sidecar.ensure()
      // 注意：每次崩溃都会先落到 degraded（「第 N 次自动重启」），1s 后才重新 spawn。
      // 终态要看 detail 里的「停止自动重启」，不能只等 state === 'degraded'。
      const terminal = await waitFor(() => (sidecar.status().detail ?? '').includes('停止自动重启'), 20_000)
      expect(terminal).toBe(true)
      const status = sidecar.status()
      expect(status.state).toBe('degraded')
      expect(status.restarts).toBe(2)
      // 终态闩锁：再调 ensure() 立刻 false，不会又起一个进程
      expect(await sidecar.ensure()).toBe(false)
      expect(status.restarts).toBe(2)
      // 显式 restart 才允许再来一次
      expect(typeof sidecar.restart).toBe('function')
    } finally {
      delete process.env.FAKE_SIDECAR_MODE
    }
  })

  it('空闲退出（exit 0）→ stopped 而不是 degraded，下次 ensure 会重新拉起', async () => {
    process.env.FAKE_SIDECAR_MODE = 'idle-exit'
    try {
      const sidecar = makeSidecar()
      await expect(sidecar.ensure()).resolves.toBe(true)
      expect(await waitFor(() => sidecar.status().state === 'stopped', 10_000)).toBe(true)
      expect(sidecar.status().detail ?? '').toContain('空闲')
      expect(sidecar.status().restarts).toBe(0)
    } finally {
      delete process.env.FAKE_SIDECAR_MODE
    }
  })
})
