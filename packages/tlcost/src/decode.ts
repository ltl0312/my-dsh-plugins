// packages/tlcost/src/decode.ts
//
// session.v4.jsonl.zstd 不是一个 zstd 流，而是**很多帧首尾相接**（每写完一段追加
// 一帧）。node:zlib 的 zstdDecompressSync(buffer) 只解第一帧，且不报错——一个
// 121 MB、324 行的会话会被静默读成 1 行。所以这里自己按帧头算长度切帧，逐帧解压。
//
// 帧格式（RFC 8878）：
//   magic 0xFD2FB528（skippable 帧 0x184D2A5? 按 0xFFFFFFF0 掩码比较）
//   FHD：bit7-6 帧内容大小标志、bit5 单段标志、bit3 保留、bit2 校验和、bit1-0 字典 ID 标志
//   可选 4 字节字典 ID / 1·2·4·8 字节内容大小
//   若干块：3 字节块头（bit0 last、bit2-1 类型、bit3-23 大小），结束后可选 4 字节校验

import { readFileSync } from 'node:fs'
import * as zlib from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MASK = 0xfffffff0
const SKIPPABLE_MAGIC = 0x184d2a50
/** 解压后字符数上限，防止撞 V8 的字符串上限（0x1fffffe8）而整份会话报废。 */
export const MAX_TEXT_CHARS = 400_000_000
const MAX_FRAMES = 200_000

const zstdDecompressSync = (zlib as unknown as { zstdDecompressSync?: (buffer: Buffer) => Buffer })
  .zstdDecompressSync

function decompressFrame(frame: Buffer): Buffer {
  if (typeof zstdDecompressSync !== 'function') {
    throw new Error('当前 Node 运行时没有 zlib.zstdDecompressSync（需要 Node ≥ 23.8 或 24.x）')
  }
  return zstdDecompressSync(frame)
}

/** 返回 offset 处一帧的总字节数；不是合法帧头时返回 null。 */
export function frameLength(buffer: Buffer, offset: number): number | null {
  if (offset + 5 > buffer.length) return null
  const magic = buffer.readUInt32LE(offset)
  const isSkippable = (magic & SKIPPABLE_MASK) === SKIPPABLE_MAGIC
  if (magic !== ZSTD_MAGIC && !isSkippable) return null

  if (isSkippable) {
    const size = buffer.readUInt32LE(offset + 4)
    const total = 8 + size
    return offset + total <= buffer.length ? total : null
  }

  let cursor = offset + 4
  if (cursor >= buffer.length) return null
  const descriptor = buffer[cursor]
  cursor += 1

  const singleSegment = (descriptor & 0x20) !== 0
  if ((descriptor & 0x08) !== 0) return null // 保留位必须为 0
  const dictionaryFlag = descriptor & 0x03
  const dictionarySize = [0, 1, 2, 4][dictionaryFlag] ?? 0
  const contentSizeFlag = descriptor >> 6
  const contentSizeBytes = singleSegment
    ? [1, 2, 4, 8][contentSizeFlag]
    : [0, 2, 4, 8][contentSizeFlag]
  const hasChecksum = (descriptor & 0x04) !== 0

  cursor += dictionarySize + (contentSizeBytes ?? 0)
  if (cursor > buffer.length) return null

  for (let block = 0; block < MAX_FRAMES; block += 1) {
    if (cursor + 3 > buffer.length) return null
    const header = buffer.readUIntLE(cursor, 3)
    cursor += 3
    const last = (header & 0x1) !== 0
    const type = (header >> 1) & 0x3
    const size = header >> 3
    if (type === 3) return null // 保留类型
    cursor += type === 1 ? 1 : size // RLE 块只存 1 字节
    if (cursor > buffer.length) return null
    if (last) break
  }

  if (hasChecksum) cursor += 4
  return cursor <= buffer.length ? cursor - offset : null
}

/** 切帧；尾部半帧不算帧，置 truncated。 */
export function splitFrames(buffer: Buffer): { frames: Buffer[]; truncated: boolean } {
  const frames: Buffer[] = []
  let cursor = 0
  while (cursor < buffer.length) {
    const length = frameLength(buffer, cursor)
    if (length === null) {
      return { frames, truncated: cursor < buffer.length }
    }
    frames.push(buffer.subarray(cursor, cursor + length))
    cursor += length
  }
  return { frames, truncated: false }
}

export interface DecodedSession {
  text: string
  /** 实际参与解码的帧数。 */
  frames: number
  /** 尾部不完整，或被 MAX_TEXT_CHARS 截断。 */
  truncated: boolean
  /** 解压后超过字符上限，只分析了前面若干帧。 */
  capped: boolean
}

export function decodeZstd(buffer: Buffer, options: { maxChars?: number } = {}): DecodedSession {
  const maxChars = options.maxChars ?? MAX_TEXT_CHARS
  const split = splitFrames(buffer)
  const parts: string[] = []
  let chars = 0
  let used = 0
  let capped = false
  for (const frame of split.frames) {
    const chunk = decompressFrame(frame)
    const text = chunk.toString('utf8')
    parts.push(text)
    chars += text.length
    used += 1
    if (chars > maxChars) {
      capped = true
      break
    }
  }
  return {
    text: parts.join(''),
    frames: used,
    truncated: split.truncated || capped,
    capped,
  }
}

export function decodeSessionFile(
  file: string,
  readFile: (file: string) => Buffer = (path) => readFileSync(path),
): DecodedSession {
  return decodeZstd(readFile(file))
}

/** 解码结果的自检：行数不足说明切帧或解压出了问题，必须报错而不是出空报告。 */
export function assertDecoded(text: string, minLines: number, file: string): void {
  const lines = text.split('\n').filter((line) => line.trim().length > 0).length
  if (lines < minLines) {
    throw new Error(`${file} 只解出 ${lines} 行（期望 ≥ ${minLines}）：多帧解码可能失败`)
  }
}
