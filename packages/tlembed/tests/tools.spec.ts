// packages/tlembed/tests/tools.spec.ts
//
// tlembed_status 的注册与返回信封契约。
// 事故背景（tlmemory/src/tools.ts:5-14）：宿主把 render 的第一个形参当 exec.arguments，
// 返回裸字符串会让整条工具链崩掉（content.some is not a function）。这里把两种调用形态都钉住。
import { describe, expect, it, vi } from 'vitest'
import { CONFIG_DEFAULTS } from '../src/config.js'
import type { SidecarProvider } from '../src/provider.js'
import type { SidecarStatus } from '../src/sidecar.js'
import { registerTlembedTools } from '../src/tools.js'

interface CapturedDef {
  name: string
  description?: string
  parameters?: { properties?: Record<string, unknown> }
  output?: { schema?: unknown; render?: (...params: unknown[]) => Array<{ type: string; text: string }> }
  execute?: (args: { restart?: boolean; probe?: boolean }) => Promise<unknown>
}

function fakeProvider(overrides: Partial<{ status: Partial<SidecarStatus>; dim: number }> = {}): SidecarProvider {
  const sidecarStatus: SidecarStatus = {
    state: 'ready',
    pid: 4242,
    port: 51000,
    model: 'fake-model',
    dim: 8,
    restarts: 0,
    lastEmbedMs: 3,
    lastEmbedAt: Date.now(),
    ...overrides.status,
  }
  const provider = {
    id: 'tlembed-sidecar',
    modelId: 'fake-model',
    dim: overrides.dim ?? 8,
    sidecarStatus: () => sidecarStatus,
    status: () => ({ state: 'ready', modelId: 'fake-model', dim: overrides.dim ?? 8 }),
    embed: vi.fn(async (texts: string[]) =>
      texts.map(() => {
        const vec = new Float32Array(8)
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

function capture(provider: SidecarProvider | undefined): CapturedDef[] {
  const captured: CapturedDef[] = []
  const ctx = {
    tools: {
      register: (definition: unknown) => {
        captured.push(definition as CapturedDef)
        return () => {}
      },
    },
  }
  registerTlembedTools(ctx as never, { provider: () => provider, config: () => ({ ...CONFIG_DEFAULTS }) })
  return captured
}

function textsOf(value: unknown): string {
  const envelope = value as { content?: Array<{ type?: string; text?: string }> }
  expect(Array.isArray(envelope.content)).toBe(true)
  return (envelope.content ?? []).map((block) => String(block.text ?? '')).join('\n')
}

describe('tlembed_status', () => {
  it('注册单个工具，参数暴露 restart / probe', () => {
    const defs = capture(undefined)
    expect(defs).toHaveLength(1)
    const def = defs[0]
    expect(def.name).toBe('tlembed_status')
    expect(Object.keys(def.parameters?.properties ?? {})).toEqual(['restart', 'probe'])
  })

  it('未启用时给出「未启用 + FTS 不受影响」的结论', async () => {
    const [def] = capture(undefined)
    const text = textsOf(await def.execute?.({}))
    expect(text).toContain('未启用')
    expect(text).toContain('FTS')
  })

  it('ready 时报出进程、模型与混合结论', async () => {
    const [def] = capture(fakeProvider())
    const text = textsOf(await def.execute?.({}))
    expect(text).toContain('ready')
    expect(text).toContain('pid 4242')
    expect(text).toContain('fake-model')
    expect(text).toContain('混合')
  })

  it('missing-model 明确说明降级且给出下一步', async () => {
    const [def] = capture(fakeProvider({ status: { state: 'missing-model', detail: '模型目录不存在', pid: undefined } }))
    const text = textsOf(await def.execute?.({}))
    expect(text).toContain('模型缺失')
    expect(text).toContain('FTS 仍在正常工作')
    expect(text).toContain('restart=true')
  })

  it('degraded 明确说明已降级并提示查 python 依赖', async () => {
    const [def] = capture(fakeProvider({ status: { state: 'degraded', detail: '第 1/2 次自动重启', pid: undefined } }))
    const text = textsOf(await def.execute?.({}))
    expect(text).toContain('已降级')
    expect(text).toContain('onnxruntime')
  })

  it('restart=true 走 provider.restart 并把结果写进文本', async () => {
    const provider = fakeProvider({ status: { state: 'degraded', pid: undefined } })
    const [def] = capture(provider)
    const text = textsOf(await def.execute?.({ restart: true }))
    expect((provider.restart as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(1)
    expect(text).toContain('已重启侧车：成功')
  })

  it('probe=true 真跑一次嵌入并报维度/范数', async () => {
    const provider = fakeProvider()
    const [def] = capture(provider)
    const text = textsOf(await def.execute?.({ probe: true }))
    expect((provider.embed as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(1)
    expect(text).toContain('嵌入自检通过')
    expect(text).toContain('8 维')
  })

  it('probe 失败时返回错误文本而不是抛异常', async () => {
    const provider = fakeProvider()
    ;(provider.embed as unknown as { mockImplementation: (fn: () => Promise<never>) => void }).mockImplementation(async () => {
      throw new Error('侧车没有响应')
    })
    const [def] = capture(provider)
    const text = textsOf(await def.execute?.({ probe: true }))
    expect(text).toContain('嵌入自检失败')
    expect(text).toContain('侧车没有响应')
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
    expect(() => registerTlembedTools({} as never, { provider: () => undefined, config: () => ({}), log })).not.toThrow()
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('tlembed_status 未注册'))
  })
})
