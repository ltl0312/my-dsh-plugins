import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  capForModel,
  capTextFor,
  discoverProviders,
  looksLikeImageModel,
  parseProvidersYaml,
  pickImageModels,
  readCaps,
  recordCap,
} from '../src/providers.js'

const PROFILE = `llm:
  pi-ai:
    providers:
      gpt-image:
        apiKeyEnv: GPT_IMAGE_API_KEY
        api: openai-completions
        baseURL: https://media.example.net
        models:
          - id: gpt-image-2.5-sunburst
            name: gpt-image-2.5-sunburst
          - id: gpt-image-2.6-flare
            name: gpt-image-2.6-flare
      gpt:
        apiKeyEnv: GPT_API_KEY
        baseURL: https://api.example.vip/v1
        models:
          - id: gpt-6-astra
            name: gpt-6-astra
    other:
      deepseek:
        apiKeyEnv: DEEPSEEK_API_KEY
`

describe('parseProvidersYaml', () => {
  it('只认 providers 段里的 provider，抓住 baseURL 与 apiKeyEnv', () => {
    const list = parseProvidersYaml(PROFILE, 'fixture.yml')
    expect(list.map((entry) => entry.id)).toEqual(['gpt-image', 'gpt'])
    const image = list[0]
    expect(image.baseUrl).toBe('https://media.example.net')
    expect(image.keyEnv).toBe('GPT_IMAGE_API_KEY')
    expect(image.declaredModels).toEqual(['gpt-image-2.5-sunburst', 'gpt-image-2.6-flare'])
    expect(list[1].declaredModels).toEqual(['gpt-6-astra'])
  })

  it('providers 段之外的 provider 形状不会被误收', () => {
    const list = parseProvidersYaml(PROFILE, 'fixture.yml')
    expect(list.some((entry) => entry.id === 'deepseek')).toBe(false)
  })
})

describe('discoverProviders', () => {
  it('跨多个 profile 去重，缺 baseURL 的条目不进结果', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tlcomfyui-providers-'))
    const a = path.join(dir, 'a.yml')
    const b = path.join(dir, 'b.yml')
    writeFileSync(
      a,
      `providers:
  broken:
    apiKeyEnv: X
  shared:
    apiKeyEnv: SHARED_KEY
    baseURL: https://a.example/v1
`,
      'utf8',
    )
    writeFileSync(
      b,
      `providers:
  shared:
    apiKeyEnv: SHARED_KEY
    baseURL: https://b.example/v1
  extra:
    apiKeyEnv: EXTRA_KEY
    baseURL: https://extra.example/v1
`,
      'utf8',
    )
    const list = discoverProviders({ files: [a, b] })
    expect(list.map((entry) => entry.id)).toEqual(['extra', 'shared'])
    expect(list.find((entry) => entry.id === 'shared')?.baseUrl).toBe('https://a.example/v1')
  })
})

describe('pickImageModels', () => {
  it('优先看 supported_endpoint_types，缺字段时退回 id 正则', () => {
    const ids = pickImageModels({
      data: [
        { id: 'gpt-image-2.5-sunburst', supported_endpoint_types: ['image-generation'] },
        { id: 'gpt-6-astra', supported_endpoint_types: ['chat'] },
        { id: 'flux-3-image' },
        { id: 'text-embedding-3' },
      ],
    })
    expect(ids).toEqual(['gpt-image-2.5-sunburst', 'flux-3-image'])
  })

  it('坏响应返回空数组而不是抛错', () => {
    expect(pickImageModels(null)).toEqual([])
    expect(pickImageModels({ data: 'nope' })).toEqual([])
  })

  it('looksLikeImageModel 认得常见生图家族', () => {
    expect(looksLikeImageModel('grok-imagine-image')).toBe(true)
    expect(looksLikeImageModel('qwen-image-2')).toBe(true)
    expect(looksLikeImageModel('gpt-6-astra')).toBe(false)
  })
})

describe('尺寸能力表', () => {
  it('实测过的模型给出具体上限，未测的标未知', () => {
    const strong = capForModel('gpt-image-2.5-sunburst')
    expect(strong.maxEdge).toBe(7680)
    expect(strong.capText).toContain('7680')
    const grok = capForModel('grok-imagine-image')
    expect(grok.maxEdge).toBe(2816)
    const unknown = capForModel('seedream-x')
    expect(unknown.maxEdge).toBeUndefined()
    expect(unknown.capText).toContain('未知')
  })

  it('learned 缓存叠加后 supports8k 跟着变', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tlcomfyui-caps-'))
    const file = path.join(dir, '.model-caps.json')
    expect(readCaps(file).models).toEqual({})
    recordCap(file, 'seedream-x', 7680, 4320, (target, text) => writeFileSync(target, text, 'utf8'))
    const caps = readCaps(file)
    expect(caps.models['seedream-x'].maxWidth).toBe(7680)
    const merged = capTextFor('seedream-x', caps)
    expect(merged.maxEdge).toBe(7680)
    expect(merged.supports8k).toBe(true)
    expect(merged.capText).toContain('7680×4320')
    // 再跑一次更大的尺寸：记忆取历史最大值，seen 累积
    recordCap(file, 'seedream-x', 4096, 4096, (target, text) => writeFileSync(target, text, 'utf8'))
    expect(readCaps(file).models['seedream-x'].maxWidth).toBe(7680)
    expect(readCaps(file).models['seedream-x'].seen.length).toBe(2)
  })

  it('learned 不会把已知上限压小', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tlcomfyui-caps2-'))
    const file = path.join(dir, '.model-caps.json')
    recordCap(file, 'gpt-image-2.5-sunburst', 1024, 1024, (target, text) => writeFileSync(target, text, 'utf8'))
    const merged = capTextFor('gpt-image-2.5-sunburst', readCaps(file))
    expect(merged.maxEdge).toBe(7680)
    expect(merged.supports8k).toBe(true)
  })
})
