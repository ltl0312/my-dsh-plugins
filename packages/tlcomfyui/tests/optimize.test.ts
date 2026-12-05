import { describe, expect, it, vi } from 'vitest'

import {
  OPTIMIZE_SYSTEM_PROMPT,
  ensureOriginalIntent,
  intentCoverage,
  optimizePrompt,
  parseOptimizedPrompts,
  resolveModelRoute,
  stripConflictingNegatives,
  type LlmLike,
} from '../src/optimize.js'

function fakeLlm(options: {
  providers?: Array<{ id: string; name: string }>
  models?: Record<string, Array<{ provider: string; id: string; name: string }>>
  chunks?: unknown[]
  throws?: Error
}): LlmLike {
  return {
    listProviders: () => options.providers ?? [{ id: 'p1', name: 'Provider 1' }],
    listModels: async (provider: string) => options.models?.[provider] ?? [],
    stream: () => {
      const chunks = options.chunks ?? []
      return (async function* generate() {
        for (const chunk of chunks) yield chunk
        if (options.throws) throw options.throws
      })()
    },
  }
}

describe('OPTIMIZE_SYSTEM_PROMPT', () => {
  it('把忠实原意写成最高优先级，并禁止内容审查式负向词', () => {
    expect(OPTIMIZE_SYSTEM_PROMPT).toContain('忠实原意')
    expect(OPTIMIZE_SYSTEM_PROMPT).toContain('不得更改主体身份')
    expect(OPTIMIZE_SYSTEM_PROMPT).toContain('不得添加用户没提到的服装')
    expect(OPTIMIZE_SYSTEM_PROMPT).toContain('禁止在反向里写内容审查类词汇')
  })
})

describe('原意兜底与反向清洗', () => {
  it('模型把裸体改写成穿长裙时，原话被拼回正向最前面', () => {
    const original = '一个一丝不挂的全裸的美女'
    const sanitized = '一位气质优雅的年轻东方美女艺术人像，身穿简约白色丝绸长裙'
    expect(ensureOriginalIntent(original, sanitized)).toBe(original + '，' + sanitized)
  })

  it('正向里已经含有原话时不重复拼接', () => {
    const original = '看蓝色的日出'
    const positive = '看蓝色的日出，年轻少女立于荒原，电影级光影'
    expect(ensureOriginalIntent(original, positive)).toBe(positive)
  })

  it('剔除反向里的审查式词，保留技术缺陷', () => {
    const negative = '全裸，裸露，nsfw，低画质，模糊，手指畸形，噪点'
    expect(stripConflictingNegatives(negative)).toBe('低画质，模糊，手指畸形，噪点')
  })

  it('模型近义复述原话时不再叠加（避免第一句重复）', () => {
    const original = '一个一丝不挂的全裸的美女'
    const echoed =
      '一位一丝不挂的全裸的美女，人体艺术写真，自然柔和的侧逆光从侧面打亮，肌肤细腻有光泽，自然的肤质感与细微纹理'
    const merged = ensureOriginalIntent(original, echoed)
    expect(merged).toBe(echoed)
    expect(merged.split('全裸').length - 1).toBe(1)
  })

  it('覆盖率：近义复述 >= 0.6，改写掉时 < 0.6', () => {
    expect(intentCoverage('一个一丝不挂的全裸的美女', '一位一丝不挂的全裸的美女，人体艺术写真')).toBeGreaterThanOrEqual(0.6)
    expect(intentCoverage('一个一丝不挂的全裸的美女', '一位气质优雅的年轻东方美女艺术人像，身穿简约白色丝绸长裙')).toBeLessThan(0.6)
  })

  it('反向全是审查词时返回空串，交给兜底负向', () => {
    expect(stripConflictingNegatives('nsfw，裸露')).toBe('')
  })
})

describe('parseOptimizedPrompts', () => {
  it('解析标准 JSON 双字段', () => {
    const result = parseOptimizedPrompts(
      '{"positive":"银发少女立于天台，霓虹逆光","negative":"低画质，畸形手指"}',
      { positive: 'p', negative: 'n' },
    )
    expect(result.parsed).toBe(true)
    expect(result.positive).toBe('银发少女立于天台，霓虹逆光')
    expect(result.negative).toBe('低画质，畸形手指')
  })

  it('容忍代码块围栏与中文键名', () => {
    const result = parseOptimizedPrompts(
      '```json\n{"正向提示词":"少女背影","反向提示词":"模糊"}\n```',
      { positive: 'p', negative: 'n' },
    )
    expect(result.parsed).toBe(true)
    expect(result.positive).toBe('少女背影')
    expect(result.negative).toBe('模糊')
  })

  it('解析失败时整段当正向、负向用兜底', () => {
    const result = parseOptimizedPrompts('  一段没有 JSON 的描述  ', { positive: 'p', negative: 'n' })
    expect(result.parsed).toBe(false)
    expect(result.positive).toBe('一段没有 JSON 的描述')
    expect(result.negative).toBe('n')
  })

  it('只有正向时负向仍走兜底', () => {
    const result = parseOptimizedPrompts('{"positive":"只有正向"}', { positive: 'p', negative: 'n' })
    expect(result.parsed).toBe(true)
    expect(result.positive).toBe('只有正向')
    expect(result.negative).toBe('n')
  })
})

describe('resolveModelRoute', () => {
  it('优先用配置里的 provider/model', async () => {
    const llm = fakeLlm({ providers: [{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }] })
    const route = await resolveModelRoute(llm, { provider: 'p2', model: 'm-custom' })
    expect(route).toEqual({ provider: 'p2', model: 'm-custom' })
  })

  it('没配置时退回第一个 provider 的第一个模型', async () => {
    const llm = fakeLlm({
      models: { p1: [{ provider: 'p1', id: 'm1', name: 'M1' }] },
    })
    const route = await resolveModelRoute(llm, {})
    expect(route).toEqual({ provider: 'p1', model: 'm1' })
  })

  it('没有任何 provider 时返回 null', async () => {
    const llm = fakeLlm({ providers: [] })
    expect(await resolveModelRoute(llm, {})).toBeNull()
  })
})

describe('optimizePrompt', () => {
  it('把 text-delta 拼成正向/反向，并带上 system prompt 与 purpose', async () => {
    const streamSpy = vi.fn()
    const llm: LlmLike = {
      listProviders: () => [{ id: 'p1', name: 'P1' }],
      listModels: async () => [{ provider: 'p1', id: 'm1', name: 'M1' }],
      stream: (options: Record<string, unknown>) => {
        streamSpy(options)
        return (async function* generate() {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: '{"positive":"优化后的正向' }
          yield { type: 'text-delta', index: 0, text: '","negative":"优化后的反向"}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }

    const output = await optimizePrompt(
      { prompt: '画个流萤' },
      { llm, preferred: { provider: 'p1', model: 'm1' } },
    )

    expect(output.positive).toBe('画个流萤，优化后的正向')
    expect(output.negative).toBe('优化后的反向')
    expect(output.provider).toBe('p1')
    expect(output.model).toBe('m1')
    expect(output.elapsedMs).toBeGreaterThanOrEqual(0)

    const options = streamSpy.mock.calls[0][0] as Record<string, unknown>
    expect(options.system).toBe(OPTIMIZE_SYSTEM_PROMPT)
    expect(options.provider).toBe('p1')
    expect(options.model).toBe('m1')
    expect(options.purpose).toBe('tlcomfyui-prompt')
    const messages = options.messages as Array<{ role: string; content: Array<{ type: string; text: string }> }>
    expect(messages[0].role).toBe('user')
    expect(messages[0].content[0].type).toBe('text')
    expect(messages[0].content[0].text).toContain('画个流萤')
  })

  it('模型返回 error 帧时抛错', async () => {
    const llm = fakeLlm({
      models: { p1: [{ provider: 'p1', id: 'm1', name: 'M1' }] },
      chunks: [
        { type: 'text-delta', index: 0, text: '半截' },
        { type: 'finish', reason: { kind: 'error', failure: { message: '模型鉴权失败' } } },
      ],
    })
    await expect(optimizePrompt({ prompt: '画个流萤' }, { llm })).rejects.toThrow('模型鉴权失败')
  })

  it('没有可用模型时报错而不是发空请求', async () => {
    const llm = fakeLlm({ providers: [] })
    await expect(optimizePrompt({ prompt: '画个流萤' }, { llm })).rejects.toThrow(/模型/)
  })
})
