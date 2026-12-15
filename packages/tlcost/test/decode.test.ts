import { describe, expect, it } from 'vitest'
import * as zlib from 'node:zlib'
import { MAX_TEXT_CHARS, assertDecoded, decodeZstd, frameLength, splitFrames } from '../src/decode.js'
import { frameLines } from './fixture.js'

const zstd = (zlib as unknown as { zstdCompressSync?: (buffer: Buffer) => Buffer }).zstdCompressSync

describe('多帧 zstd 解码', () => {
  const lines = ['{"type":"a"}', '{"type":"b"}', '{"type":"c"}', '{"type":"d"}', '{"type":"e"}', '{"type":"f"}']
  const buffer = frameLines(lines, 3)

  it('按帧头切成 3 帧', () => {
    const split = splitFrames(buffer)
    expect(split.frames).toHaveLength(3)
    expect(split.truncated).toBe(false)
    expect(split.frames.reduce((sum, frame) => sum + frame.length, 0)).toBe(buffer.length)
  })

  it('逐帧解压后拼出全部行', () => {
    const decoded = decodeZstd(buffer)
    expect(decoded.frames).toBe(3)
    expect(decoded.text.split('\n').filter((line) => line.length > 0)).toEqual(lines)
    expect(decoded.truncated).toBe(false)
    expect(decoded.capped).toBe(false)
  })

  it('整文件一次解压只会解出第一帧（这就是必须自己切帧的原因）', () => {
    const whole = zlib.zstdDecompressSync!(buffer).toString('utf8')
    // 静默截断：不报错，只把 6 行读成第一帧的 2 行 —— 这是本插件最大的一个坑
    expect(whole.split('\n').filter((line) => line.length > 0)).toEqual(lines.slice(0, 2))
    expect(decodeZstd(buffer).text.split('\n').filter((line) => line.length > 0)).toHaveLength(6)
  })

  it('尾部半帧标记 truncated，且不把半帧算进来', () => {
    const full = frameLines(lines, 3)
    const half = full.subarray(full.length - 8)
    const decoded = decodeZstd(Buffer.concat([buffer, half]))
    expect(decoded.truncated).toBe(true)
    expect(decoded.frames).toBe(3)
  })

  it('frameLength 遇到垃圾字节返回 null', () => {
    expect(frameLength(Buffer.from([1, 2, 3, 4]), 0)).toBeNull()
    expect(MAX_TEXT_CHARS).toBeGreaterThan(1_000_000)
  })

  it('assertDecoded 行数不足必须抛错（防静默截断）', () => {
    expect(() => assertDecoded('{"type":"a"}\n', 10, 'fixture.zstd')).toThrow(/只解出 1 行/)
    expect(() => assertDecoded(lines.join('\n'), 6, 'fixture.zstd')).not.toThrow()
  })
})
