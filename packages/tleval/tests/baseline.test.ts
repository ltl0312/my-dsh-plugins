import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attribute, baselinePath, loadBaseline, saveBaseline, type Baseline } from '../src/baseline.js'
import type { ToolInfo } from '../src/types.js'

const BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless']

function tool(name: string, tokens = 100): ToolInfo {
  return { name, descriptionChars: 10, schemaChars: 10, tokens }
}

const baseline: Baseline = {
  bundles: [...BUNDLES],
  tools: ['pwsh', 'edit', 'read'],
  promptTokens: 5404,
  createdAt: '2026-11-05T00:00:00.000Z',
}

describe('基线缓存', () => {
  it('路径按 bundle 组合区分，可重复定位', () => {
    const home = mkdtempSync(join(tmpdir(), 'tleval-bl-'))
    try {
      expect(baselinePath(home, BUNDLES)).toBe(baselinePath(home, BUNDLES))
      expect(baselinePath(home, BUNDLES)).not.toBe(baselinePath(home, ['@deepseek-ai/dsh-base']))
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('存了能读回来', () => {
    const home = mkdtempSync(join(tmpdir(), 'tleval-bl-'))
    try {
      saveBaseline(home, baseline)
      const loaded = loadBaseline(home, BUNDLES)
      expect(loaded?.promptTokens).toBe(5404)
      expect(loaded?.tools).toEqual(['pwsh', 'edit', 'read'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('bundle 组合变了就不认旧基线（否则净增会算歪）', () => {
    const home = mkdtempSync(join(tmpdir(), 'tleval-bl-'))
    try {
      saveBaseline(home, baseline)
      expect(loadBaseline(home, ['@deepseek-ai/dsh-base'])).toBeNull()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('坏 JSON 不炸，当没有基线', () => {
    const home = mkdtempSync(join(tmpdir(), 'tleval-bl-'))
    try {
      const path = baselinePath(home, BUNDLES)
      mkdirSync(join(home, 'tleval', 'baseline'), { recursive: true })
      writeFileSync(path, '{ not json', 'utf8')
      expect(loadBaseline(home, BUNDLES)).toBeNull()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('attribute', () => {
  it('扣掉基线里的工具与 token，只留插件自己的', () => {
    const result = attribute(baseline, [tool('pwsh', 849), tool('tlsearch', 146), tool('tlsearch_usage', 55)], 5605)
    expect(result?.tools.map((entry) => entry.name)).toEqual(['tlsearch', 'tlsearch_usage'])
    expect(result?.promptTokens).toBe(201)
    expect(result?.baselinePromptTokens).toBe(5404)
    expect(result?.totalPromptTokens).toBe(5605)
  })

  it('没有基线时返回 null（绝不猜）', () => {
    expect(attribute(null, [tool('x')], 100)).toBeNull()
  })

  it('没观测到 token 时也返回 null', () => {
    expect(attribute(baseline, [tool('x')], null)).toBeNull()
  })

  it('总量比基线还小时按 0 算，不出负数', () => {
    const result = attribute(baseline, [], 5000)
    expect(result?.promptTokens).toBe(0)
    expect(result?.tools).toEqual([])
  })
})
