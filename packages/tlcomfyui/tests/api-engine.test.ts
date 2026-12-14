import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { describe, expect, it } from 'vitest'

import {
  API_SIZE_TABLE,
  MAX_API_EDGE,
  QUALITY_LONG_EDGE,
  generateViaApi,
  parseModels,
  legalSizeFor,
  parseRatio,
  sizeFidelity,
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

describe('generateViaApi 的错误归类', () => {
  it('响应体下到一半被 abort，要报 timeout 而不是裸 AbortError', async () => {
    // 8K 一张 51 MB，b64 后 68 MB，回传经常超过超时时间。
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"created":1,"data":[')
      // 故意不 end()：模拟大图回传中途卡住被 abort
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port
    try {
      await expect(
        generateViaApi({
          baseUrl: `http://127.0.0.1:${port}`,
          apiKey: 'k',
          model: 'gpt-image-2.5-sunburst',
          prompt: 'p',
          size: '7680x7680',
          timeoutMs: 200,
        }),
      ).rejects.toMatchObject({ code: 'timeout' })
    } finally {
      server.closeAllConnections?.()
      server.close()
    }
  })
})

describe('legalSizeFor（trio 型模型的三档合法尺寸）', () => {
  it('9:16 退到 1024x1536，16:9 退到 1536x1024，1:1 走 1024', () => {
    expect(legalSizeFor('9:16')).toMatchObject({ size: '1024x1536', orientation: 'portrait' })
    expect(legalSizeFor('3:4')).toMatchObject({ size: '1024x1536', orientation: 'portrait' })
    expect(legalSizeFor('16:9')).toMatchObject({ size: '1536x1024', orientation: 'landscape' })
    expect(legalSizeFor('21:9')).toMatchObject({ size: '1536x1024', orientation: 'landscape' })
    expect(legalSizeFor('1:1')).toMatchObject({ size: '1024x1024', orientation: 'square' })
  })

  it('解析不出来的画幅按 1:1', () => {
    expect(parseRatio('随便写')).toBe(1)
    expect(parseRatio('9x16')).toBeCloseTo(9 / 16, 5)
    expect(parseRatio('16/9')).toBeCloseTo(16 / 9, 5)
  })
})

describe('sizeFidelity（请求尺寸 vs 实际出图尺寸）', () => {
  it('2160x3840 请求、2160x3840 实得 → matched', () => {
    expect(sizeFidelity('2160x3840', { width: 2160, height: 3840 })).toMatchObject({ status: 'matched', deviationPct: 0 })
  })

  it('2160x3840 请求、1254x1254 实得 → aspect-lost（网关换了张图）', () => {
    const fid = sizeFidelity('2160x3840', { width: 1254, height: 1254 })
    expect(fid.status).toBe('aspect-lost')
    expect(fid.deviationPct).toBeGreaterThan(50)
  })

  it('2160x3840 请求、1080x1920 实得 → ratio-kept（画幅对，像素少）', () => {
    const fid = sizeFidelity('2160x3840', { width: 1080, height: 1920 })
    expect(fid.status).toBe('ratio-kept')
    expect(fid.areaRatio).toBeCloseTo(0.25, 2)
  })
})
