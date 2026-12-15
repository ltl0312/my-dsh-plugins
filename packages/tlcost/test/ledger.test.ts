import { describe, expect, it } from 'vitest'
import { readLedger, readPricingFingerprint, sumDay } from '../src/ledger.js'

const reader = (text: string | null) => () => {
  if (text === null) throw new Error('ENOENT')
  return text
}

describe('用量账本', () => {
  it('认 days.<date>.<provider>.<model> 形状', () => {
    const json = JSON.stringify({
      version: 1,
      days: {
        '2026-11-03': {
          deepseek: { 'deepseek-chat': { inputTokens: 1000, outputTokens: 20, calls: 4, cost: 0.5, cacheReadTokens: 1000 } },
        },
      },
    })
    const summary = readLedger('/x/ledger.json', undefined, reader(json))
    expect(summary.found).toBe(true)
    expect(summary.version).toBe(1)
    expect(summary.inputTokens).toBe(1000)
    expect(summary.calls).toBe(4)
    expect(summary.days).toHaveLength(1)
    expect(summary.days[0].date).toBe('2026-11-03')
    // 单价 = cost / inputTokens（宿主账本里的 inputTokens 已是非缓存部分）
    expect(summary.pricePerInputToken).toBeCloseTo(0.0005, 8)
  })

  it('也认少一层 model 的形状', () => {
    const json = JSON.stringify({
      version: 1,
      days: { '2026-11-03': { deepseek: { inputTokens: 500, calls: 2, cost: 0 } } },
    })
    const summary = readLedger('/x/ledger.json', undefined, reader(json))
    expect(summary.inputTokens).toBe(500)
    expect(summary.calls).toBe(2)
    expect(summary.pricePerInputToken).toBeUndefined()
  })

  it('文件缺失：found=false 且不抛', () => {
    const summary = readLedger('/x/missing.json', undefined, reader(null))
    expect(summary.found).toBe(false)
    expect(summary.inputTokens).toBe(0)
    expect(summary.days).toEqual([])
  })

  it('坏 JSON：found=true（存在但读不懂，与缺失区分）', () => {
    const summary = readLedger('/x/broken.json', undefined, reader('{not json'))
    expect(summary.found).toBe(true)
    expect(summary.inputTokens).toBe(0)
  })

  it('fromDate 过滤掉更早的日子', () => {
    const json = JSON.stringify({
      version: 1,
      days: {
        '2026-10-01': { p: { inputTokens: 111, calls: 1, cost: 0 } },
        '2026-11-02': { p: { inputTokens: 222, calls: 2, cost: 0 } },
      },
    })
    const summary = readLedger('/x/ledger.json', '2026-11-01', reader(json))
    expect(summary.inputTokens).toBe(222)
    expect(summary.days.map((day) => day.date)).toEqual(['2026-11-02'])
  })

  it('sumDay 把一天里多个 provider/model 加总', () => {
    const summed = sumDay({ a: { m1: { inputTokens: 10, calls: 1, cost: 1 } }, b: { m2: { inputTokens: 5, calls: 1, cost: 0 } } })
    expect(summed.inputTokens).toBe(15)
    expect(summed.calls).toBe(2)
    expect(summed.cost).toBe(1)
  })

  it('pricingFingerprint 支持嵌套查找，坏文件返回 undefined', () => {
    const nested = JSON.stringify({ version: 5, providers: { deepseek: { pricingFingerprint: 'fp-123' } } })
    expect(readPricingFingerprint('/x/cache.json', reader(nested))).toBe('fp-123')
    expect(readPricingFingerprint('/x/cache.json', reader('nope'))).toBeUndefined()
  })
})
