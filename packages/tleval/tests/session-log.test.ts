import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  ZSTD_MAGIC,
  decompressFrames,
  findFrameOffsets,
  findSessionLogs,
  observeSession,
  parseRecords,
  readSessionLog,
  setFrameDecompress,
} from '../src/session-log.js'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hasZstd = typeof (zlib as { zstdCompressSync?: unknown }).zstdCompressSync === 'function'

function recordsText(): string {
  const lines = [
    { type: 'session', version: 4, id: 'sess-1', createdAt: '2026-01-01T00:00:00Z', cwd: '/tmp' },
    { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: '你是助手' }] } } },
    {
      type: 'request/header',
      data: {
        header: {
          tools: [
            { name: 'alpha', description: 'aaaa', parameters: { type: 'object', properties: {} } },
            { name: 'beta', description: 'bbbb', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
          ],
        },
      },
    },
    { type: 'request/context', data: { contextWindow: 200000, model: 'deepseek-flash', provider: 'tl' } },
    { type: 'tool/call', data: { name: 'alpha' } },
  ]
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`
}

describe('findFrameOffsets', () => {
  it('找出所有 magic 偏移', () => {
    const buf = Buffer.concat([Buffer.from('xx'), ZSTD_MAGIC, Buffer.from('a'), ZSTD_MAGIC])
    expect(findFrameOffsets(buf)).toEqual([2, 7])
  })

  it('没有 magic 时返回空', () => {
    expect(findFrameOffsets(Buffer.from('plain'))).toEqual([])
  })
})

describe('decompressFrames', () => {
  it.skipIf(!hasZstd)('多帧必须逐帧解——整块解只拿得到第一帧', () => {
    const compress = (zlib as unknown as { zstdCompressSync: (buf: Buffer) => Buffer }).zstdCompressSync
    const text = recordsText()
    const half = Math.floor(text.length / 2)
    const frames = Buffer.concat([
      compress(Buffer.from(text.slice(0, half), 'utf8')),
      compress(Buffer.from(text.slice(half), 'utf8')),
    ])

    const result = decompressFrames(frames)
    expect(result.frames).toBe(2)
    expect(result.failedFrames).toBe(0)
    expect(result.text).toBe(text)

    // 反证：整块解压只得到第一段，少了后半——这就是必须扫帧的理由
    // （@types/node 20 没有 zstdDecompressSync 的类型，运行时才有）
    const naiveZstd = (zlib as unknown as { zstdDecompressSync: (buffer: Buffer) => Buffer }).zstdDecompressSync
    const naive = naiveZstd(frames).toString('utf8')
    expect(naive.length).toBeLessThan(text.length)
  })

  it('伪造的解压器抛错时不整体崩溃，只记 failedFrames', () => {
    const buf = Buffer.concat([ZSTD_MAGIC, Buffer.from([1, 2, 3])])
    const result = decompressFrames(buf, () => {
      throw new Error('boom')
    })
    expect(result.frames).toBe(0)
    expect(result.failedFrames).toBe(1)
    expect(result.text).toBe('')
  })

  it('假 magic 不会让整份日志作废：切片延展后仍能解开', () => {
    // 帧 = [magic][payload]，payload 里再塞一个 magic 制造假边界
    const payload = Buffer.concat([Buffer.from([9, 9]), ZSTD_MAGIC, Buffer.from([9])])
    const buf = Buffer.concat([ZSTD_MAGIC, payload])
    const result = decompressFrames(buf, (chunk) => {
      // 只有覆盖整个帧的切片才解得开
      if (chunk.length !== buf.length) throw new Error('short slice')
      return 'ok'
    })
    expect(result.text).toBe('ok')
    expect(result.frames).toBe(1)
    expect(result.failedFrames).toBe(0)
  })

  it('不是 zstd 时按纯文本读', () => {
    const result = decompressFrames(Buffer.from('{"type":"session"}\n'))
    expect(result.text).toBe('{"type":"session"}\n')
    expect(result.frames).toBe(0)
  })
})

describe('parseRecords', () => {
  it('坏行计数而不抛', () => {
    const parsed = parseRecords('{"type":"a"}\nnot json\n[1,2]\n')
    expect(parsed.records).toHaveLength(1)
    expect(parsed.badLines).toBe(2)
  })
})

describe('observeSession', () => {
  it('读出工具清单、系统提示与上下文窗口', () => {
    const parsed = parseRecords(recordsText())
    const observation = observeSession(parsed)

    expect(observation.sessionId).toBe('sess-1')
    expect(observation.model).toBe('deepseek-flash')
    expect(observation.contextWindow).toBe(200000)
    expect(observation.tools.map((tool) => tool.name)).toEqual(['alpha', 'beta'])
    expect(observation.systemChars).toBe(4)
    expect(observation.toolCalls).toEqual(['alpha'])
    // 系统提示 4 字 + 两个工具的名字/描述/schema
    expect(observation.promptTokens).toBeGreaterThan(4)
    expect(observation.promptTokens).toBeLessThan(200)
  })

  it('没有 header 时工具为空但系统提示仍算出来', () => {
    const parsed = parseRecords(
      '{"type":"system/message","data":{"message":{"content":[{"type":"text","text":"ab"}]}}}\n',
    )
    const observation = observeSession(parsed)
    expect(observation.tools).toEqual([])
    expect(observation.promptTokens).toBe(1)
  })
})

describe('readSessionLog', () => {
  it('读出真实文件并聚合', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tleval-log-'))
    try {
      const nested = join(dir, 'sessions', 'slug', 'session-1')
      mkdirSync(nested, { recursive: true })
      const path = join(nested, 'session.v4.jsonl.zstd')
      writeFileSync(path, Buffer.from(recordsText(), 'utf8'))

      const result = readSessionLog(path)
      expect(result.error).toBeNull()
      expect(result.observation?.tools).toHaveLength(2)
      expect(findSessionLogs(dir)).toEqual([path])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('空文件给出可读原因', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tleval-log-'))
    try {
      const path = join(dir, 'session.v4.jsonl')
      writeFileSync(path, '')
      const result = readSessionLog(path)
      expect(result.observation).toBeNull()
      expect(result.error).toContain('空')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Node 没有 zstd 时明确报缺口，而不是静默返回空', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tleval-log-'))
    try {
      const path = join(dir, 'session.v4.jsonl.zstd')
      writeFileSync(path, Buffer.concat([ZSTD_MAGIC, Buffer.from([1, 2, 3])]))
      setFrameDecompress(null)
      const result = readSessionLog(path)
      expect(result.error).toContain('zstd')
    } finally {
      // 恢复自动探测，否则后面的用例会看到「没有 zstd」
      setFrameDecompress(undefined)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
