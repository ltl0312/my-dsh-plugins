import { describe, expect, it } from 'vitest'

import {
  API_MAX_AREA,
  API_MAX_AREA_GROK,
  API_SIZE_TABLE,
  QUALITY_SHORT_EDGE,
  maxAreaForModel,
  parseModels,
  sizeForRatio,
} from '../src/api-engine.js'

describe('sizeForRatio（画质档 × 画幅 → 网关尺寸）', () => {
  it('1K 档短边 1024，但纵向画幅同样受面积上限约束', () => {
    expect(sizeForRatio('1:1', '1k').size).toBe('1024x1024')
    const tall = sizeForRatio('9:16', '1k')
    expect(tall.width * tall.height).toBeLessThanOrEqual(API_MAX_AREA)
    expect(tall.note).toContain('1.57MP')
  })

  it('2K 档短边 1440，超面积时收敛（默认档也不传质量）', () => {
    expect(sizeForRatio('3:2', '2k').width * sizeForRatio('3:2', '2k').height).toBeLessThanOrEqual(API_MAX_AREA)
    const square = sizeForRatio('1:1', '2k')
    expect(square.size).toBe('1254x1254')
    expect(sizeForRatio('1:1').size).toBe('1254x1254')
  })

  it('4K 档撞上网关面积上限：1:1 收敛到 1254²，16:9 收敛到 1672×941', () => {
    const square = sizeForRatio('1:1', '4k')
    expect(square.size).toBe('1254x1254')
    expect(square.note).toContain('1.57MP')
    const wide = sizeForRatio('16:9', '4k')
    expect(wide.size).toBe('1671x941')
    expect(wide.note).toContain('本地引擎')
    const tall = sizeForRatio('9:16', '4k')
    expect(tall.size).toBe('941x1671')
  })

  it('超宽画幅同时吃 4096 长边上限与面积上限，两条说明都在', () => {
    const wide = sizeForRatio('21:9', '4k')
    expect(wide.width * wide.height).toBeLessThanOrEqual(API_MAX_AREA)
    expect(wide.note).toContain('4096')
    expect(wide.note).toContain('1.57MP')
  })

  it('模型级上限：grok-imagine-image 能要到 2816×1584，gpt-image 系仍是 1254²', () => {
    // grok 系列实测 4.46MP（3840×2160 → 2816×1584），远超 gpt-image 的 1.57MP
    const grokWide = sizeForRatio('16:9', '4k', 'grok-imagine-image')
    expect(grokWide.size).toBe('2816x1584')
    expect(grokWide.width * grokWide.height).toBeLessThanOrEqual(API_MAX_AREA_GROK)
    const grokSquare = sizeForRatio('1:1', '4k', 'grok-imagine-image')
    expect(grokSquare.width * grokSquare.height).toBeLessThanOrEqual(API_MAX_AREA_GROK)
    expect(grokSquare.width).toBeGreaterThan(1254)
    // 同一个画幅换回 gpt-image 就被压回 1.57MP
    const gptWide = sizeForRatio('16:9', '4k', 'gpt-image-2.6-sunburst')
    expect(gptWide.size).toBe('1671x941')
    expect(maxAreaForModel('grok-imagine-image')).toBe(API_MAX_AREA_GROK)
    expect(maxAreaForModel('gpt-image-2')).toBe(API_MAX_AREA)
    expect(maxAreaForModel()).toBe(API_MAX_AREA)
  })

  it('未知画质档回落到 2K，未知画幅回落到 1:1', () => {
    expect(sizeForRatio('1:1', '8k').size).toBe('1254x1254')
    expect(sizeForRatio('', '4k').size).toBe('1254x1254')
    expect(sizeForRatio('nonsense', '2k').size).toBe('1254x1254')
  })

  it('任何画幅 × 任何档位：面积不超网关上限，比例不失真', () => {
    for (const ratio of ['5:4', '4:3', '2.35:1', '7:3', '1:2.5', '16:9', '9:16', '3:2']) {
      const [rw, rh] = ratio.split(':').map(Number)
      for (const quality of Object.keys(QUALITY_SHORT_EDGE)) {
        const out = sizeForRatio(ratio, quality)
        expect(out.width * out.height).toBeLessThanOrEqual(API_MAX_AREA)
        expect(Math.min(out.width, out.height)).toBeGreaterThanOrEqual(256)
        // 长边撞 4096 上限时比例会被压缩（21:9、7:3 这类超宽），此时只校验面积与说明
        if (!(out.note || '').includes('4096')) {
          const want = rw / rh
          const got = out.width / out.height
          expect(Math.abs(got - want) / want).toBeLessThan(0.02)
        }
      }
    }
  })
})

describe('API_SIZE_TABLE / parseModels', () => {
  it('尺寸表保留三档旧档位（面板提示用）', () => {
    expect(API_SIZE_TABLE).toHaveLength(8)
    expect(API_SIZE_TABLE[0]).toEqual({ key: '1:1', size: '1024x1024', width: 1024, height: 1024 })
  })

  it('模型串按逗号/空白切分并去重去空', () => {
    expect(parseModels('a, b ,, c')).toEqual(['a', 'b', 'c'])
    expect(parseModels('')).toEqual([])
  })
})
