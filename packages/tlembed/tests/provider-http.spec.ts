// packages/tlembed/tests/provider-http.spec.ts
//
// 端到端：OpenAI 兼容 HTTP 路由 → EmbeddingBackend.embed → SidecarProvider.embed
// → 真实 Sidecar 进程（这里用 node 冒充 python 的 fake-sidecar.mjs）→ JSON 响应。
// 验证 HTTP 层与 provider 层的契约在真正的推理进程上对齐，而不只是假后端。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { EmbeddingHttpServer } from '../src/http-server.js'
import { SidecarProvider } from '../src/provider.js'
import { Sidecar } from '../src/sidecar.js'

const FAKE_SCRIPT = fileURLToPath(new URL('./fixtures/fake-sidecar.mjs', import.meta.url))

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

async function setup(): Promise<{ baseUrl: string; healthUrl: string; provider: SidecarProvider }> {
  const modelDir = mkdtempSync(join(tmpdir(), 'tlembed-e2e-model-'))
  cleanups.push(() => rmSync(modelDir, { recursive: true, force: true }))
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
    maxRestarts: 1,
    log: () => {},
  })
  const provider = new SidecarProvider(sidecar, 'fake-model', 8)
  cleanups.push(async () => {
    await provider.stop().catch(() => {})
  })

  const server = new EmbeddingHttpServer({
    port: 0,
    modelId: provider.modelId,
    dim: provider.dim,
    backend: provider,
    log: () => {},
  })
  await expect(server.start()).resolves.toBe(true)
  cleanups.push(async () => {
    await server.stop()
  })
  const status = server.status()
  if (status.url === undefined || status.healthUrl === undefined) {
    throw new Error('HTTP server did not report listening URLs')
  }
  return { baseUrl: status.url, healthUrl: status.healthUrl, provider }
}

describe('HTTP → SidecarProvider 端到端', () => {
  it('批量输入返回同序、同条数、维度与推理进程一致的浮点数组', async () => {
    const { baseUrl, healthUrl, provider } = await setup()
    await expect(fetch(healthUrl).then((response) => response.json())).resolves.toMatchObject({
      status: 'ok',
      model: 'fake-model',
      dim: 8,
      embeddings: '/v1/embeddings',
    })

    const texts = ['alpha', 'beta', '橡木蛋糕卷']
    const response = await fetch(`${baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fake-model', input: texts }),
    })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as {
      object: string
      model: string
      data: Array<{ object: string; index: number; embedding: number[] }>
    }
    expect(payload.object).toBe('list')
    expect(payload.model).toBe('fake-model')
    expect(payload.data).toHaveLength(texts.length)
    expect(payload.data.map((item) => item.index)).toEqual([0, 1, 2])
    for (const item of payload.data) {
      expect(item.object).toBe('embedding')
      expect(item.embedding).toHaveLength(8)
      expect(item.embedding.every((value) => Number.isFinite(value))).toBe(true)
      const norm = Math.sqrt(item.embedding.reduce((sum, value) => sum + value * value, 0))
      expect(norm).toBeCloseTo(1, 4)
    }
    expect(payload.data[0].embedding).not.toEqual(payload.data[1].embedding)

    // 同一文本经 provider 直连得到的向量必须与 HTTP 返回一致（HTTP 层不改写数值）。
    const direct = await provider.embed(['alpha'])
    expect(payload.data[0].embedding).toEqual(Array.from(direct[0]))
  })

  it('未显式 warmup 时首个 HTTP 请求会由 provider 自动拉起推理进程并成功', async () => {
    const modelDir = mkdtempSync(join(tmpdir(), 'tlembed-e2e-cold-'))
    cleanups.push(() => rmSync(modelDir, { recursive: true, force: true }))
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
      maxRestarts: 0,
      log: () => {},
    })
    const provider = new SidecarProvider(sidecar, 'fake-model', 8)
    cleanups.push(async () => {
      await provider.stop().catch(() => {})
    })
    const server = new EmbeddingHttpServer({
      port: 0,
      modelId: provider.modelId,
      dim: provider.dim,
      backend: provider,
      log: () => {},
    })
    await expect(server.start()).resolves.toBe(true)
    cleanups.push(async () => {
      await server.stop()
    })
    const status = server.status()
    if (status.url === undefined) throw new Error('HTTP server did not report url')

    const request = (): Promise<Response> =>
      fetch(`${status.url}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fake-model', input: ['cold'] }),
      })

    // sidecar 此刻还没启动；provider.embed → sidecar.ensure() 懒启动。
    expect(sidecar.status().state).toBe('stopped')
    const cold = await request()
    expect(cold.status).toBe(200)
    const coldBody = (await cold.json()) as { data: Array<{ embedding: number[] }> }
    expect(coldBody.data).toHaveLength(1)
    expect(coldBody.data[0].embedding).toHaveLength(8)

    // 后续 warmup 幂等，不改变已就绪的进程。
    await expect(provider.warmup()).resolves.toBe(true)
    const warm = await request()
    expect(warm.status).toBe(200)
    const warmBody = (await warm.json()) as { data: Array<{ embedding: number[] }> }
    expect(warmBody.data).toHaveLength(1)
    expect(warmBody.data[0].embedding).toHaveLength(8)

    await server.stop()
    await provider.stop()
    expect(sidecar.status().state).toBe('stopped')
  })
})
