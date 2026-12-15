import { describe, expect, it } from 'vitest'
import { estimateJsonTokens, estimateTokens, formatNumber } from '../src/tokens.js'

describe('estimateTokens', () => {
  it('空串是 0', () => {
    expect(estimateTokens('')).toBe(0)
  })

  it('CJK 按 1 字符 ≈ 1 token', () => {
    expect(estimateTokens('体检')).toBe(2)
    expect(estimateTokens('每轮系统提示')).toBe(6)
  })

  it('ASCII 按 4 字符 ≈ 1 token（向上取整）', () => {
    expect(estimateTokens('abcd')).toBe(1)
    expect(estimateTokens('abcde')).toBe(2)
  })

  it('混合文本分别计数', () => {
    // 7 个汉字 + 5 个 ASCII（token）= 7 + ceil(5/4) = 9
    expect(estimateTokens('每轮系统两个token值')).toBe(9)
  })

  it('全角标点算 CJK（否则中文句子会被系统性低估）', () => {
    expect(estimateTokens('，。！？')).toBe(4)
  })

  it('JSON 与直接估算一致（同一口径）', () => {
    const value = { name: 'tleval', ok: true }
    expect(estimateJsonTokens(value)).toBe(estimateTokens(JSON.stringify(value)))
  })

  it('undefined 是 0', () => {
    expect(estimateJsonTokens(undefined)).toBe(0)
  })
})

describe('formatNumber', () => {
  it('千分位', () => {
    expect(formatNumber(1842)).toBe('1,842')
  })
})
