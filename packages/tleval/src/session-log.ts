// packages/tleval/src/session-log.ts
//
// L2 会话观测：从 `$DSH_HOME/sessions/**/session.v4.jsonl.zstd` 里读出**真实发生了什么**。
//
// 为什么不能靠 L1 的 stdout：`headless` 只回一句模型文本，工具清单、系统提示、
// 上下文窗口这些全在会话日志里。L2 是唯一能回答「装完吃多少」的证据源。
//
// 这里有两个坑，都会被「看起来能跑」的实现踩过去：
//
//   1. **文件是多帧 zstd 拼接的**。一个 2.7MB 的会话实测有 953 帧；
//      `zstdDecompressSync(整个 buffer)` 只解出第一帧，之后就静默停下——
//      拿到的"日志"只有开头几行，工具清单永远是空的。所以必须先按 magic
//      `28 B5 2F FD` 扫出帧边界，逐帧解。
//   2. **扫出的边界可能是压缩数据里的假 magic**。解法不是放弃这一帧，而是
//      把下一个边界往后推，直到某个切片能解开为止。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { estimateTokens } from './tokens.js'
import type { ToolInfo } from './types.js'

/** zstd 帧起始 magic（小端 0xFD2FB528） */
export const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

type FrameDecompress = (chunk: Buffer) => string

let cachedDecompress: FrameDecompress | null | undefined

/** 取单帧解压函数；当前 Node 不支持 zstd 时返回 null（调用方必须显式报缺口） */
export function resolveFrameDecompress(): FrameDecompress | null {
  if (cachedDecompress !== undefined) return cachedDecompress
  try {
    const zlib = createRequire(import.meta.url)('node:zlib') as {
      zstdDecompressSync?: (buf: Buffer) => Buffer
    }
    const fn = zlib.zstdDecompressSync
    cachedDecompress = typeof fn === 'function' ? (chunk: Buffer) => fn.call(zlib, chunk).toString('utf8') : null
  } catch {
    cachedDecompress = null
  }
  return cachedDecompress
}

/** 测试用：注入/禁用解压实现；传 undefined 恢复自动探测 */
export function setFrameDecompress(fn: FrameDecompress | null | undefined): void {
  cachedDecompress = fn
}

/** 扫出所有 zstd 帧的起始偏移（含 0 号位，若文件确实以 magic 开头） */
export function findFrameOffsets(buf: Buffer): number[] {
  const offsets: number[] = []
  let cursor = 0
  for (;;) {
    const at = buf.indexOf(ZSTD_MAGIC, cursor)
    if (at < 0) break
    offsets.push(at)
    cursor = at + ZSTD_MAGIC.length
  }
  return offsets
}

export interface DecompressResult {
  text: string
  frames: number
  failedFrames: number
}

/**
 * 把多帧 zstd 解成一段文本。
 *
 * `decompress` 可注入（测试里用 `zlib.zstdCompressSync` 造多帧样本）。
 * 遇到假 magic 时向后延展切片；始终解不开就记一次 failedFrames 并跳过。
 */
export function decompressFrames(
  buf: Buffer,
  decompress: FrameDecompress | null = resolveFrameDecompress(),
): DecompressResult {
  if (decompress === null) return { text: '', frames: 0, failedFrames: 0 }

  const offsets = findFrameOffsets(buf)
  if (offsets.length === 0) {
    // 不是 zstd（或压根没压缩）：按纯文本读，交给上层判断
    return { text: buf.toString('utf8'), frames: 0, failedFrames: 0 }
  }

  const parts: string[] = []
  let frames = 0
  let failed = 0
  let index = 0

  while (index < offsets.length) {
    let next = index + 1
    let decoded: string | null = null

    while (next <= offsets.length) {
      const start = offsets[index]!
      const end = next < offsets.length ? offsets[next]! : buf.length
      try {
        decoded = decompress(buf.subarray(start, end))
        break
      } catch {
        next += 1
      }
    }

    if (decoded === null) {
      // 这一帧彻底解不开：跳过它，别让整个日志作废
      failed += 1
      index += 1
      continue
    }

    frames += 1
    parts.push(decoded)
    index = next
  }

  return { text: parts.join(''), frames, failedFrames: failed }
}

export interface SessionRecord {
  type?: string
  [key: string]: unknown
}

export interface ParsedLog {
  records: SessionRecord[]
  badLines: number
}

/** 逐行 JSON 解析；坏行计数而不是抛异常（日志被截断是常态） */
export function parseRecords(text: string): ParsedLog {
  const records: SessionRecord[] = []
  let badLines = 0
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const value = JSON.parse(trimmed) as unknown
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        records.push(value as SessionRecord)
      } else {
        badLines += 1
      }
    } catch {
      badLines += 1
    }
  }
  return { records, badLines }
}

/** 从会话日志里读出来的一切 */
export interface Observation {
  sessionId: string | null
  model: string | null
  contextWindow: number | null
  tools: ToolInfo[]
  /** 第一条 system/message 的字符数 */
  systemChars: number
  /** 每轮固定成本估算：系统提示 + 工具清单（含 schema） */
  promptTokens: number
  /** 本次会话真实发生的工具调用名（重复计次） */
  toolCalls: string[]
  records: number
  badLines: number
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block && typeof block === 'object') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string') out += text
    }
  }
  return out
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function toToolInfo(raw: unknown): ToolInfo | null {
  const entry = asRecord(raw)
  if (!entry) return null
  const name = typeof entry.name === 'string' ? entry.name : ''
  if (name.length === 0) return null
  const description = typeof entry.description === 'string' ? entry.description : ''
  let schemaText = ''
  if (entry.parameters !== undefined) {
    try {
      schemaText = JSON.stringify(entry.parameters) ?? ''
    } catch {
      schemaText = ''
    }
  }
  return {
    name,
    descriptionChars: description.length,
    schemaChars: schemaText.length,
    tokens: estimateTokens(name) + estimateTokens(description) + estimateTokens(schemaText),
  }
}

/**
 * 从记录流里聚合出观测结果。
 *
 * 工具清单取**第一条** `request/header`：它是最原始的那份，后续请求可能因为
 * 上下文裁剪而变化，取第一条更接近「装完就吃这么多」的静态成本。
 */
export function observeSession(parsed: ParsedLog): Observation {
  const observation: Observation = {
    sessionId: null,
    model: null,
    contextWindow: null,
    tools: [],
    systemChars: 0,
    promptTokens: 0,
    toolCalls: [],
    records: parsed.records.length,
    badLines: parsed.badLines,
  }

  let sawHeader = false
  let sawSystem = false

  for (const record of parsed.records) {
    const type = typeof record.type === 'string' ? record.type : ''

    if (type === 'session') {
      const id = record.id ?? (asRecord(record.data)?.id ?? null)
      if (typeof id === 'string' && observation.sessionId === null) observation.sessionId = id
      continue
    }

    if (type === 'system/message' && !sawSystem) {
      const message = asRecord(asRecord(record.data)?.message)
      const content = message?.content
      const text = textOfContent(content)
      observation.systemChars = text.length
      observation.promptTokens += estimateTokens(text)
      sawSystem = true
      continue
    }

    if (type === 'request/header' && !sawHeader) {
      const header = asRecord(asRecord(record.data)?.header)
      const rawTools = header?.tools
      if (Array.isArray(rawTools)) {
        observation.tools = rawTools.map(toToolInfo).filter((tool): tool is ToolInfo => tool !== null)
      }
      sawHeader = true
      continue
    }

    if (type === 'request/context') {
      const context = asRecord(record.data)
      if (context) {
        if (typeof context.contextWindow === 'number') observation.contextWindow = context.contextWindow
        if (typeof context.model === 'string') observation.model = context.model
      }
      continue
    }

    if (type === 'tool/call') {
      const data = asRecord(record.data)
      const name = typeof data?.name === 'string' ? data.name : null
      if (name) observation.toolCalls.push(name)
    }
  }

  for (const tool of observation.tools) observation.promptTokens += tool.tokens
  return observation
}

/** 递归找会话日志文件（新的在前） */
export function findSessionLogs(home: string): string[] {
  const root = join(home, 'sessions')
  if (!existsSync(root)) return []
  const found: Array<{ path: string; mtime: number }> = []

  const walk = (dir: string, depth: number): void => {
    if (depth > 5) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry)
      let stat
      try {
        stat = statSync(full)
      } catch {
        continue
      }
      if (stat.isDirectory()) walk(full, depth + 1)
      else if (/^session\.v\d+\.jsonl(\.zstd)?$/.test(entry)) found.push({ path: full, mtime: stat.mtimeMs })
    }
  }

  walk(root, 0)
  found.sort((a, b) => b.mtime - a.mtime)
  return found.map((item) => item.path)
}

export interface ReadLogResult {
  path: string
  bytes: number
  frames: number
  failedFrames: number
  observation: Observation | null
  /** 读不出来时的原因（文件被占用 / Node 无 zstd 支持） */
  error: string | null
}

/** 读一个会话日志文件并聚合 */
export function readSessionLog(path: string): ReadLogResult {
  const empty: ReadLogResult = {
    path,
    bytes: 0,
    frames: 0,
    failedFrames: 0,
    observation: null,
    error: null,
  }

  let buf: Buffer
  try {
    buf = readFileSync(path)
  } catch (error) {
    return { ...empty, error: `读不到会话日志：${error instanceof Error ? error.message : String(error)}` }
  }

  if (buf.length === 0) return { ...empty, error: '会话日志是空的（会话可能在写第一条记录前就崩了）' }

  const isZstd = buf.subarray(0, 4).equals(ZSTD_MAGIC)
  const decompress = isZstd ? resolveFrameDecompress() : null
  if (isZstd && decompress === null) {
    return {
      ...empty,
      bytes: buf.length,
      error: `当前 Node 不支持 zstd（需要 ≥22.15 的 node:zlib.zstdDecompressSync）；日志无法解压`,
    }
  }

  const result = isZstd
    ? decompressFrames(buf, decompress)
    : { text: buf.toString('utf8'), frames: 0, failedFrames: 0 }
  const parsed = parseRecords(result.text)
  const observation = observeSession(parsed)

  return {
    path,
    bytes: buf.length,
    frames: result.frames,
    failedFrames: result.failedFrames,
    observation,
    error: observation.records === 0 ? '日志解开了但没有任何可解析记录' : null,
  }
}
