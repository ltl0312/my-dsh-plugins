import { describe, expect, it } from 'vitest'

import {
  API_SIZE_TABLE,
  MAX_API_EDGE,
  QUALITY_LONG_EDGE,
  parseModels,
  sizeForRatio,
} from '../src/api-engine.js'

describe('sizeForRatio（画质档 × 画幅 → 请求尺寸）', () => {
  it('按长边取档：1K=1024 / 2K=2048 / 4K=3840 / 8K=7680', () => {
    expect(QUALITY_LONG_EDGE).toEqual({ '1k': 1024, '2k': 2048, '4k': 3840, '8k': 7680 })
    expect(sizeForRatio('1:1', '1k').size).toBe('1024x1024')
    expect(sizeForRatio('1:1', '2k').size).toBe('2048x2048')
    expect(sizeForRatio('1:1', '4k').size).toBe('3840x3840')
    expect(sizeForRatio('1:1', '8k').size).toBe('7680x7680')
  })

  it('4K 16:9 是实测能原样返回的 3840×2160', () => {
    expect(sizeForRatio('16:9', '4k').size).toBe('3840x2160')
    expect(sizeForRatio('16:9', '4k').note).toBeUndefined()
  })

  it('8K 16:9 是实测能原样返回的 7680×4320（68s / 24.8MB）', () => {
    expect(sizeForRatio('16:9', '8k').size).toBe('7680x4320')
  })

  it('竖向与超宽画幅保持比例（不夹面积，只对齐 16）', () => {
    expect(sizeForRatio('9:16', '4k').size).toBe('2160x3840')
    expect(sizeForRatio('21:9', '4k').size).toBe('3840x1648')
    expect(sizeForRatio('3:2', '2k').size).toBe('2048x1360')
    expect(sizeForRatio('1:2.5', '4k').size).toBe('1536x3840')
  })

  it('任何画幅 × 任何档位：比例不失真、边长不超 8192', () => {
    for (const ratio of ['5:4', '4:3', '2.35:1', '7:3', '1:2.5', '16:9', '9:16', '3:2']) {
      const [rw, rh] = ratio.split(':').map(Number)
      for (const quality of Object.keys(QUALITY_LONG_EDGE)) {
        const out = sizeForRatio(ratio, quality)
        const want = rw / rh
        const got = out.width / out.height
        expect(Math.abs(got - want) / want).toBeLessThan(0.02)
        expect(Math.max(out.width, out.height)).toBeLessThanOrEqual(MAX_API_EDGE)
        expect(Math.min(out.width, out.height)).toBeGreaterThanOrEqual(256)
      }
    }
  })

  it('未知画质档回落到 2K，未知画幅回落到 1:1', () => {
    expect(sizeForRatio('', '4k').size).toBe('3840x3840')
    expect(sizeForRatio('nonsense', '2k').size).toBe('2048x2048')
    expect(sizeForRatio('1:1').size).toBe('2048x2048')
  })
})

describe('API_SIZE_TABLE / parseModels', () => {
  it('尺寸表保留三档旧档位（面板提示用）', () => {
    expect(API_SIZE_TABLE).toHaveLength(8)
    expect(API_SIZE_TABLE[0]).toEqual({ key: '1:1', size: '3840x3840', width: 3840, height: 3840 })
  })

  it('模型串按逗号/空白切分并去重去空', () => {
    expect(parseModels('a, b ,, c')).toEqual(['a', 'b', 'c'])
    expect(parseModels('')).toEqual([])
  })
})
