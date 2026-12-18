// packages/tlembed/tests/tools.spec.ts
//
// tlembed_status 的注册与返回信封契约。
// 宿主把 render 的第一个形参当 exec.arguments，返回裸字符串会让整条工具链崩掉
// （content.some is not a function）。这里把两种调用形态都钉住，并验证状态文本
// 真的反映了 HTTP 监听、模型/维度、侧车状态与 prime-memory 接入参数。
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { CONFIG_DEFAULTS } from '../src/config.js'
import type { EmbeddingHttpServer, HttpServerStatus } from '../src/http-server.js'
import type { SidecarProvider } from '../src/provider.js'
import type { SidecarStatus } from '../src/sidecar.js'
import { registerTlembedTools } from '../src/tools.js'
import type { TlembedService } from '../src/tools.js'

interface CapturedDef {
  name: string
  description?: string
  parameters?: { properties?: Record<string, unknown> }
  output?: { schema?: unknown; render?: (...params: unknown[]) => Array<{ type: string; text: string }> }
  execute?: (args: { restart?: boolean; probe?: boolean }) => Promise<unknown>
}

function fakeProvider(overrides: Partial<{ status: Partial<SidecarStatus>; dim: number; modelId: string }> = {}): SidecarProvider {
  const sidecarStatus: SidecarStatus = {
    state: 'ready',
    pid: 4242,
    port: 51000,
    model: 'fake-model',
    dim: overrides.dim ?? 8,
    restarts: 0,
    lastEmbedMs: 3,
    lastEmbedAt: Date.now(),
    ...overrides.status,
  }
  const provider = {
    id: 'tlembed-sidecar',
    modelId: overrides.modelId ?? 'fake-model',
    dim: overrides.dim ?? 8,
    sidecarStatus: () => sidecarStatus,
    status: () => ({ state: 'ready', modelId: overrides.modelId ?? 'fake-model', dim: overrides.dim ?? 8 }),
    embed: vi.fn(async (texts: string[]) =>
      texts.map(() => {
        const vec = new Float32Array(overrides.dim ?? 8)
        vec[0] = 1
        return vec
      }),
    ),
    restart: vi.fn(async () => true),
    warmup: vi.fn(async () => true),
    stop: vi.fn(async () => undefined),
  }
  return provider as unknown as SidecarProvider
}

function fakeHttpStatus(overrides: Partial<HttpServerStatus> = {}): HttpServerStatus {
  const dim = overrides.dim ?? 8
  const model = overrides.model ?? 'fake-model'
  return {
    state: 'listening',
    host: '127.0.0.1',
    port: 17890,
    url: 'http://127.0.0.1:17890/v1',
    healthUrl: 'http://127.0.0.1:17890/health',
    model,
    dim,
    embedRequests: 3,
    embedFailures: 0,
    ...overrides,
  }
}

function fakeService(
  provider: SidecarProvider = fakeProvider(),
  httpOverrides: Partial<HttpServerStatus> = {},
  restartResult: { sidecar: boolean; http: boolean } = { sidecar: true, http: true },
): TlembedService & { restart: ReturnType<typeof vi.fn>; http: { status: () => HttpServerStatus } } {
  const httpStatus = fakeHttpStatus({ model: provider.modelId, dim: provider.dim, ...httpOverrides })
  return {
    provider,
    http: { status: () => httpStatus } as unknown as EmbeddingHttpServer,
    restart: vi.fn(async () => restartResult),
  } as unknown as TlembedService & { restart: ReturnType<typeof vi.fn>; http: { status: () => HttpServerStatus } }
}

function capture(service: TlembedService | undefined): CapturedDef[] {
  const captured: CapturedDef[] = []
  const ctx = {
    tools: {
      register: (definition: unknown) => {
        captured.push(definition as CapturedDef)
        return () => {}
      },
    },
  }
  registerTlembedTools(ctx as never, { service: () => service, config: () => ({ ...CONFIG_DEFAULTS }) })
  return captured
}

function textsOf(value: unknown): string {
  const envelope = value as { content?: Array<{ type?: string; text?: string }> }
  expect(Array.isArray(envelope.content)).toBe(true)
  return (envelope.content ?? []).map((block) => String(block.text ?? '')).join('\n')
}

describe('tlembed_status', () => {
  it('注册单个工具，参数暴露 restart / probe，描述指向本地 OpenAI 兼容服务', () => {
    const defs = capture(undefined)
    expect(defs).toHaveLength(1)
    const def = defs[0]
    expect(def.name).toBe('tlembed_status')
    expect(Object.keys(def.parameters?.properties ?? {})).toEqual(['restart', 'probe'])
    expect(def.description).toContain('OpenAI')
    expect(def.description).toContain('dsh-prime-memory')
  })

  it('未启用时明确说未启用并提示调用方去向', async () => {
    const [def] = capture(undefined)
    const text = textsOf(await def.execute?.({}))
    expect(text).toContain('未启用')
    expect(text).toContain('dsh-prime-memory')
    expect(text).toContain('embedding.baseUrl')
  })

  it('ready 时报出 HTTP URL、模型/维度、进程、计数与调用方配置键', async () => {
    const [def] = capture(fakeService())
    const text = textsOf(await def.execute?.({}))
    expect(text).toContain('HTTP 服务：listening')
    expect(text).toContain('baseUrl=http://127.0.0.1:17890/v1')
    expect(text).toContain('POST http://127.0.0.1:17890/v1/embeddings')
    expect(text).toContain('健康检查 http://127.0.0.1:17890/health')
    expect(text).toContain('累计 3 次，失败 0 次')
    expect(text).toContain('模型：fake-model（dimensions=8）')
    expect(text).toContain('侧车状态：ready')
    expect(text).toContain('pid 4242')
    expect(text).toContain('自动重启次数：0')
    expect(text).toContain('embedding.baseUrl')
    expect(text).toContain('embedding.model')
    expect(text).toContain('embedding.dimensions')
    expect(text).toContain('embedRemoteBaseURL')
    expect(text).not.toContain('FTS')
    expect(text).not.toContain('混合')
  })

  it('端口冲突：HTTP failed 显式报出原因与下一步，仍给出调用方应配的 baseUrl', async () => {
    const service = fakeService(fakeProvider(), {
      state: 'failed',
      url: undefined,
      healthUrl: undefined,
      lastError: '端口 17890 已被占用（127.0.0.1:17890，EADDRINUSE）',
    })
    const [def] = capture(service)
    const text = textsOf(await def.execute?.({}))
    expect(text).toContain('HTTP 服务：failed')
    expect(text).toContain('EADDRINUSE')
    expect(text).toContain('17890')
    expect(text).toContain('没有在监听')
    expect(text).toContain('tlembed_status restart=true')
    expect(text).toContain('baseUrl=http://127.0.0.1:17890/v1')
  })

  it('HTTP stopped / starting 也有明确状态文本', async () => {
    const stopped = textsOf(await capture(fakeService(fakeProvider(), { state: 'stopped', url: undefined, healthUrl: undefined }))[0].execute?.({}))
    expect(stopped).toContain('HTTP 服务：stopped')
    const starting = textsOf(await capture(fakeService(fakeProvider(), { state: 'starting', url: undefined, healthUrl: undefined }))[0].execute?.({}))
    expect(starting).toContain('HTTP 服务：starting')
  })

  it('missing-model 明确说明请求会 503 并给出下一步', async () => {
    const [def] = capture(fakeService(fakeProvider({ status: { state: 'missing-model', detail: '模型目录不存在', pid: undefined } })))
    const text = textsOf(await def.execute?.({}))
    expect(text).toContain('侧车状态：missing-model（模型目录不存在）')
    expect(text).toContain('模型缺失')
    expect(text).toContain('503')
    expect(text).toContain('restart=true')
  })

  it('degraded / failed 明确说明侧车不可用并提示查 python 依赖', async () => {
    for (const state of ['degraded', 'failed'] as const) {
      const [def] = capture(fakeService(fakeProvider({ status: { state, detail: '第 1/2 次自动重启', pid: undefined } })))
      const text = textsOf(await def.execute?.({}))
      expect(text).toContain(`侧车状态：${state}`)
      expect(text).toContain('侧车不可用')
      expect(text).toContain('onnxruntime')
      expect(text).toContain('restart=true')
    }
  })

  it('stopped 说明下一个请求会按需拉起', async () => {
    const [def] = capture(fakeService(fakeProvider({ status: { state: 'stopped', pid: undefined } })))
    const text = textsOf(await def.execute?.({}))
    expect(text).toContain('侧车当前未运行')
    expect(text).toContain('按需拉起')
  })

  it('restart=true 调 service.restart 一次并把 sidecar/http 两个结果都写进文本', async () => {
    const service = fakeService(fakeProvider({ status: { state: 'degraded', pid: undefined } }), {}, { sidecar: true, http: true })
    const [def] = capture(service)
    const text = textsOf(await def.execute?.({ restart: true }))
    expect(service.restart.mock.calls).toHaveLength(1)
    expect(text).toContain('已重启：侧车 成功；HTTP 服务 成功监听')
  })

  it('restart 部分失败也如实报告，不抛异常', async () => {
    const service = fakeService(
      fakeProvider({ status: { state: 'failed', pid: undefined } }),
      { state: 'failed', url: undefined, healthUrl: undefined, lastError: '端口被占用' },
      { sidecar: false, http: false },
    )
    const [def] = capture(service)
    const text = textsOf(await def.execute?.({ restart: true }))
    expect(text).toContain('已重启：侧车 失败；HTTP 服务 失败')
    expect(text).toContain('HTTP 服务：failed')
  })

  it('probe=true 经真实 HTTP 端点跑一次嵌入并报维度/范数', async () => {
    let seenBody: unknown
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        seenBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const vec = [0.5, 0.5, 0.5, 0.5, 0, 0, 0, 0]
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', model: 'fake-model', data: [{ object: 'embedding', index: 0, embedding: vec }] }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      const service = fakeService(fakeProvider(), {
        port,
        url: `http://127.0.0.1:${port}/v1`,
        healthUrl: `http://127.0.0.1:${port}/health`,
      })
      const [def] = capture(service)
      const text = textsOf(await def.execute?.({ probe: true }))
      expect(text).toContain('嵌入自检通过')
      expect(text).toContain('8 维')
      expect(text).toContain('L2 范数 1.0000')
      expect(seenBody).toMatchObject({ model: 'fake-model', input: ['tlembed 自检'], dimensions: 8 })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('probe 在 HTTP 未监听或后端报错时返回错误文本而不是抛异常', async () => {
    const notListening = fakeService(fakeProvider(), { state: 'failed', url: undefined, healthUrl: undefined, lastError: '端口被占用' })
    const [defA] = capture(notListening)
    expect(textsOf(await defA.execute?.({ probe: true }))).toContain('嵌入自检失败：HTTP 服务未监听')

    const server = createServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'backend_unavailable: model loading' } }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      const [defB] = capture(fakeService(fakeProvider(), { port, url: `http://127.0.0.1:${port}/v1` }))
      const text = textsOf(await defB.execute?.({ probe: true }))
      expect(text).toContain('嵌入自检失败')
      expect(text).toContain('HTTP 503')
      expect(text).toContain('backend_unavailable')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('output.render 兼容双参与单参调用（宿主两种形态都见过）', () => {
    const [def] = capture(undefined)
    const render = def.output?.render
    expect(typeof render).toBe('function')
    const double = render?.({}, '两个参数')
    const single = render?.('一个参数')
    expect(double?.[0]).toEqual({ type: 'text', text: '两个参数' })
    expect(single?.[0]).toEqual({ type: 'text', text: '一个参数' })
    expect(def.output?.schema).toMatchObject({ type: 'object' })
  })

  it('宿主没有 tools 服务时只 warn 不抛', () => {
    const log = vi.fn()
    expect(() => registerTlembedTools({} as never, { service: () => undefined, config: () => ({}), log })).not.toThrow()
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('tlembed_status 未注册'))
  })
})
