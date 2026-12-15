// packages/tleval/tests/tool-schema.test.ts
//
// 为什么有这个文件：工具返回值会在**宿主里**被 schema 校验，校验失败时模型
// 拿到的是 `tool "tleval_run" returned invalid output: "value.promptTokens"
// must be a number`——不是卡片，也不是错误信息。CLI 走的是自己打印的路径，
// 完全不经过这层校验，所以单测必须自己复刻宿主的规则。
//
// 宿主的规则（@deepseek-ai/dsh-tools 强制子集）：
//   · `type` 只能是**单个字符串**，类型数组直接判 unsupported
//   · 可空值必须写成 `oneOf: [{type:'number'},{type:'null'}]`
//   · `required` 的键必须在 `properties` 里
// 这里实现一个最小校验器，逐条照抄这些约束，再拿真实返回值去跑。

import { describe, expect, it } from 'vitest'
import { RESULT_SCHEMA, summarizeForModel } from '../src/index.js'
import { renderCard } from '../src/card.js'
import type { ScoreCard } from '../src/types.js'

const SCHEMA_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'] as const

function isScalar(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    default:
      return false
  }
}

/** 复刻宿主校验：返回违规描述数组，空数组即通过 */
function validate(schema: Record<string, unknown>, value: unknown, path = 'value'): string[] {
  const violations: string[] = []
  const oneOf = schema.oneOf
  if (Array.isArray(oneOf)) {
    const hits = oneOf.filter((branch) => validate(branch as Record<string, unknown>, value, path).length === 0)
    if (hits.length !== 1) violations.push(`${path} must match exactly one of oneOf (matched ${hits.length})`)
    return violations
  }
  const type = schema.type
  if (typeof type !== 'string') {
    violations.push(`${path}.type must be a single type string`)
    return violations
  }
  if (type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      violations.push(`${path} must be an object`)
      return violations
    }
    const record = value as Record<string, unknown>
    const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
    for (const key of (schema.required ?? []) as string[]) {
      if (!Object.hasOwn(record, key)) violations.push(`${path}.${key} is required`)
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (!Object.hasOwn(record, key)) continue
      violations.push(...validate(propertySchema, record[key], `${path}.${key}`))
    }
    return violations
  }
  if (type === 'array') {
    if (!Array.isArray(value)) {
      violations.push(`${path} must be an array`)
      return violations
    }
    const items = schema.items as Record<string, unknown> | undefined
    if (items) value.forEach((item, index) => violations.push(...validate(items, item, `${path}[${index}]`)))
    return violations
  }
  if (!isScalar(type, value)) violations.push(`${path} must be a ${type}`)
  return violations
}

/** 复刻宿主的**schema 本身**的合法性检查（不是值检查） */
function schemaSubsetViolations(schema: unknown, path = 'schema'): string[] {
  const violations: string[] = []
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    return [`${path} must be a schema object`]
  }
  const node = schema as Record<string, unknown>
  if (Array.isArray(node.type)) violations.push(`${path}.type must be a single type string (type arrays are not supported)`)
  if (typeof node.type === 'string' && !(SCHEMA_TYPES as readonly string[]).includes(node.type)) {
    violations.push(`${path}.type must be one of ${SCHEMA_TYPES.join('/')}`)
  }
  const properties = node.properties as Record<string, unknown> | undefined
  if (node.required !== undefined) {
    if (!Array.isArray(node.required)) violations.push(`${path}.required must be an array of strings`)
    else {
      for (const key of node.required as string[]) {
        if (!properties || !Object.hasOwn(properties, key)) {
          violations.push(`${path}.required names "${key}" which is not in properties`)
        }
      }
    }
  }
  if (properties) {
    for (const [key, child] of Object.entries(properties)) {
      violations.push(...schemaSubsetViolations(child, `${path}.properties.${key}`))
    }
  }
  if (Array.isArray(node.oneOf)) {
    node.oneOf.forEach((branch, index) => violations.push(...schemaSubsetViolations(branch, `${path}.oneOf[${index}]`)))
  }
  if (node.items !== undefined) violations.push(...schemaSubsetViolations(node.items, `${path}.items`))
  return violations
}

function card(overrides: Partial<ScoreCard> = {}): ScoreCard {
  const base: ScoreCard = {
    pkg: 'dsh-plugin-demo',
    version: '1.0.0',
    layers: { l0: 'ran', l1: 'ran', l2: 'ran' },
    boot: { ok: true, ms: 4200 },
    tools: [{ name: 'demo_tool', descriptionChars: 40, schemaChars: 120, tokens: 40 }],
    promptTokens: 120,
    writes: [],
    egress: [],
    violations: [],
    score: 100,
    checkedAt: '2026-11-06T00:00:00.000Z',
    notes: [],
  }
  return { ...base, ...overrides }
}

describe('工具返回值的 schema 必须能在宿主里通过校验', () => {
  it('RESULT_SCHEMA 本身落在宿主支持的子集内', () => {
    expect(schemaSubsetViolations(RESULT_SCHEMA)).toEqual([])
  })

  it('promptTokens 声明为可空（oneOf number|null），不是裸 number', () => {
    const promptTokens = RESULT_SCHEMA.properties.promptTokens as { oneOf?: { type: string }[]; type?: unknown }
    expect(promptTokens.type).toBeUndefined()
    expect(promptTokens.oneOf?.map((branch) => branch.type)).toEqual(['number', 'null'])
  })

  it('L0-only 的 promptTokens=null 能过校验（曾经在这里炸过）', () => {
    const l0Only = card({
      layers: { l0: 'ran', l1: 'skipped', l2: 'skipped' },
      boot: { ok: false, ms: null },
      tools: [],
      promptTokens: null,
      score: 60,
    })
    const value = summarizeForModel(l0Only)
    expect(value.promptTokens).toBeNull()
    expect(validate(RESULT_SCHEMA, value)).toEqual([])
  })

  it('跑过 L1 的 promptTokens 是数字，同样过校验', () => {
    expect(validate(RESULT_SCHEMA, summarizeForModel(card()))).toEqual([])
  })

  it('带违规的卡：violations 是字符串数组而不是对象数组', () => {
    const value = summarizeForModel(
      card({
        violations: [{ kind: 'no-tools', layer: 'l2', reason: '装载成功但没有工具', penalty: 20 }],
        score: 80,
      }),
    )
    expect(validate(RESULT_SCHEMA, value)).toEqual([])
    expect(Array.isArray(value.violations)).toBe(true)
    expect(typeof (value.violations as string[])[0]).toBe('string')
  })

  it('错误路径（找不到卡）也满足 schema', () => {
    const value = { pkg: 'nope', score: 0, error: 'no stored card for nope' }
    expect(validate(RESULT_SCHEMA, value)).toEqual([])
  })

  it('列表返回值（含额外字段）满足 schema', () => {
    const value = {
      pkg: '*',
      score: 0,
      count: 1,
      cards: [{ pkg: 'a', score: 100, layers: { l0: 'ran', l1: 'ran', l2: 'ran' }, checkedAt: 'now' }],
      card: 'a  100/100',
    }
    expect(validate(RESULT_SCHEMA, value)).toEqual([])
  })

  it('校验器本身要能抓出旧写法（type 数组 / 裸 number 装 null）', () => {
    const badSchema = { type: 'object', properties: { n: { type: ['number', 'null'] } }, required: ['n'] }
    expect(schemaSubsetViolations(badSchema).join()).toContain('type arrays are not supported')
    const strictNumber = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] }
    expect(validate(strictNumber, { n: null })).toEqual(['value.n must be a number'])
  })

  it('renderCard 对 null token 不编造 0', () => {
    const text = renderCard(card({ layers: { l0: 'ran', l1: 'skipped', l2: 'skipped' }, promptTokens: null, tools: [] }))
    expect(text).toContain('每轮固定成本')
    expect(text).not.toContain('每轮固定成本  0 token')
  })
})
