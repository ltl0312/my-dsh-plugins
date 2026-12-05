// packages/tlcomfyui/tests/comfy.test.ts
//
// 产物解析与配置解析的回归。不发任何网络请求。

import { describe, expect, it } from 'vitest'

import { readPngSize } from '../src/comfy.js'
import { resolveConfig } from '../src/index.js'
import { DEFAULT_NEGATIVE } from '../src/graph.js'

/** 造一个最小可解析的 PNG 头：8 字节签名 + IHDR */
function pngHeader(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(33)
  Buffer.from('89504e470d0a1a0a', 'hex').copy(buffer, 0)
  buffer.writeUInt32BE(13, 8) // IHDR 长度
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  buffer.writeUInt8(8, 24) // bit depth
  buffer.writeUInt8(6, 25) // color type RGBA
  return buffer
}

describe('readPngSize', () => {
  it('从 IHDR 读出真实像素尺寸', () => {
    expect(readPngSize(pngHeader(2112, 3776))).toEqual({ width: 2112, height: 3776 })
  })

  it('非 PNG 返回 null 而不是抛错', () => {
    expect(readPngSize(Buffer.from('not a png at all, really not'))).toBeNull()
    expect(readPngSize(Buffer.alloc(4))).toBeNull()
  })

  it('签名对但宽高为 0 时视为无效', () => {
    expect(readPngSize(pngHeader(0, 0))).toBeNull()
  })
})

describe('resolveConfig', () => {
  it('空配置给出可用默认值', () => {
    const config = resolveConfig({})
    expect(config.baseUrl).toBe('http://127.0.0.1:8188')
    expect(config.defaultAspectRatio).toBe('9:16')
    expect(config.megapixels).toBe(0.5)
    expect(config.steps).toBe(25)
    // 模板来自用户导出的那份（cfg=2.5），默认值跟模板对齐
    expect(config.cfg).toBe(2.5)
    expect(config.upscale).toBe(true)
    expect(config.defaultNegative).toBe(DEFAULT_NEGATIVE)
    expect(config.outputDir).toContain('.dsh')
  })

  it('baseUrl 末尾斜杠被去掉（避免拼出 //prompt）', () => {
    expect(resolveConfig({ baseUrl: 'http://127.0.0.1:8188/' }).baseUrl).toBe('http://127.0.0.1:8188')
  })

  it('非法画幅回退 9:16', () => {
    expect(resolveConfig({ defaultAspectRatio: '99:1' as never }).defaultAspectRatio).toBe('9:16')
  })

  it('数值越界被钳制，NaN 回退默认值', () => {
    expect(resolveConfig({ steps: 999 }).steps).toBe(60)
    expect(resolveConfig({ steps: Number.NaN }).steps).toBe(25)
    expect(resolveConfig({ megapixels: -1 }).megapixels).toBe(0.1)
    expect(resolveConfig({ timeoutMs: 1 }).timeoutMs).toBe(30_000)
  })

  it('outputDir 为空白时回落到用户目录', () => {
    expect(resolveConfig({ outputDir: '   ' }).outputDir).toContain('tlcomfyui')
    expect(resolveConfig({ outputDir: 'D:/imgs' }).outputDir).toBe('D:/imgs')
  })

  it('upscale 只在显式 false 时关闭（缺省不误关）', () => {
    expect(resolveConfig({ upscale: undefined }).upscale).toBe(true)
    expect(resolveConfig({ upscale: false }).upscale).toBe(false)
  })
})
