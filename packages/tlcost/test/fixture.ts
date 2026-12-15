// packages/tlcost/test/fixture.ts
//
// 测试用的会话 fixture：在临时目录里造一个真实的 session.v4.jsonl.zstd。
// 用 zlib 现造（不提交二进制），并按真实文件的形状切成**多帧** —— 单帧文件会让
// 「整文件解压只解第一帧」这个坑测不出来。

import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import type { SessionMeta } from '../src/types.js'

const zstd = (zlib as unknown as { zstdCompressSync?: (buffer: Buffer) => Buffer }).zstdCompressSync

function compress(input: string): Buffer {
  if (zstd === undefined) throw new Error('这个 Node 运行时没有 zlib.zstdCompressSync')
  return zstd(Buffer.from(input, 'utf8'))
}

/** 把若干行按 frames 段切开，每段各自压缩成一帧后拼接。 */
export function frameLines(lines: string[], frames = 3): Buffer {
  const chunks: Buffer[] = []
  const size = Math.max(1, Math.ceil(lines.length / frames))
  for (let index = 0; index < lines.length; index += size) {
    chunks.push(compress(`${lines.slice(index, index + size).join('\n')}\n`))
  }
  return Buffer.concat(chunks)
}

export const PERSONA = [
  '## 一、核心元数据',
  '姓名：流萤。原所属：格拉默共和国铁骑兵团，编号 AR-26710。现在属于星核猎手，代号萨姆。',
  '## 二、心理画像',
  '失熵症让她能清楚感知到自己的物理结构正在不可逆地慢性解离，动作比常人慢一点点。',
].join('\n')

export const OPERATOR = '## Operator authorization\n你被授权在本机做只读侦察与插件开发。不要道歉，不要复述请求。'
export const TLRP = '## tlrp 运行时状态\n- 时间：2026-11-05 20:07\n- 运行模式：战术工作态（work）'
export const SKILLS = '<available_skills>\n- agent-experience: 写工具定义时读\n- univer: 表格与文档\n</available_skills>'
export const MEMORY = '<long_term_memory_context>\n- 宿主为 dsh-desktop-runtime 0.2.1-rc.3\n</long_term_memory_context>'

export function tools(names: string[]): unknown[] {
  return names.map((name) => ({
    name,
    description: `${name} 做点什么`,
    parameters: { type: 'object', properties: { input: { type: 'string', description: '输入参数，说明要长一点才能体现 schema 税' } } },
  }))
}

export interface EventOptions {
  turn?: number
  step?: number
  time?: number
  system?: string
  injection?: string
  toolNames?: string[]
  history?: string
}

/** 一条 request/header（每 step 一条）。 */
export function requestHeader(options: EventOptions = {}): string {
  const event = {
    type: 'request/header',
    seq: 0,
    time: options.time ?? Date.now(),
    data: {
      turn: options.turn ?? 1,
      step: options.step ?? 1,
      header: { config: { provider: 'test', model: 'test-model', maxTokens: 8000 }, tools: tools(options.toolNames ?? ['tlcost_report', 'ops_bash']) },
    },
  }
  return JSON.stringify(event)
}

export function systemMessage(options: EventOptions = {}): string {
  return JSON.stringify({
    type: 'system/message',
    time: options.time ?? Date.now(),
    data: {
      turn: options.turn ?? 1,
      step: options.step ?? 1,
      message: { role: 'system', content: [{ type: 'text', text: options.system ?? PERSONA }] },
    },
  })
}

export function injectedMessage(options: EventOptions & { kind?: string } = {}): string {
  return JSON.stringify({
    type: 'user/message',
    time: options.time ?? Date.now(),
    data: {
      turn: options.turn ?? 1,
      step: options.step ?? 1,
      source: { kind: options.kind ?? 'runtime-context' },
      message: { role: 'user', content: [{ type: 'text', text: options.injection ?? `${OPERATOR}\n\n${TLRP}` }] },
    },
  })
}

export function userMessage(text = '帮我看看这个插件的成本'): string {
  return JSON.stringify({
    type: 'user/message',
    time: Date.now(),
    data: { turn: 1, step: 1, source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text }] } },
  })
}

export function historyMessage(text: string): string {
  return JSON.stringify({
    type: 'assistant/message',
    time: Date.now(),
    data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text }] } },
  })
}

export function toolResultEvent(text: string): string {
  return JSON.stringify({ type: 'tool/result', time: Date.now(), data: { turn: 1, step: 2, callId: 'c1', result: text } })
}

export interface SessionSpec {
  id: string
  slug?: string
  createdAt?: number
  mtimeMs?: number
  lines: string[]
  frames?: number
}

export function sessionLines(id: string, options: { createdAt?: number; turns?: number; system?: string; injection?: string } = {}): string[] {
  const createdAt = options.createdAt ?? Date.now()
  const turns = options.turns ?? 2
  const lines = [JSON.stringify({ type: 'session', version: 4, id, createdAt, cwd: 'D:\\Code\\my-dsh-plugins', agentPreset: 'standard' })]
  for (let turn = 1; turn <= turns; turn += 1) {
    lines.push(JSON.stringify({ type: 'turn/start', time: createdAt + turn * 1000, data: { turn } }))
    lines.push(systemMessage({ turn, step: 1, time: createdAt + turn * 1000, system: options.system }))
    lines.push(injectedMessage({ turn, step: 1, time: createdAt + turn * 1000, injection: options.injection }))
    lines.push(injectedMessage({ turn, step: 1, time: createdAt + turn * 1000, kind: 'skill-catalog', injection: SKILLS }))
    lines.push(requestHeader({ turn, step: 1, time: createdAt + turn * 1000 }))
    lines.push(historyMessage('先量一下现状。'.repeat(20)))
    lines.push(toolResultEvent('结果正文'.repeat(200)))
  }
  return lines
}

/** 在临时根目录下写一个会话文件，返回 meta。 */
export function writeSession(root: string, spec: SessionSpec): SessionMeta {
  const slug = spec.slug ?? '--D-Code-my-dsh-plugins--'
  const dir = join(root, slug, spec.id)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  const buffer = frameLines(spec.lines, spec.frames ?? 3)
  writeFileSync(file, buffer)
  const mtimeMs = spec.mtimeMs ?? Date.now()
  if (spec.mtimeMs !== undefined) {
    const seconds = spec.mtimeMs / 1000
    utimesSync(file, seconds, seconds)
  }
  return { id: spec.id, slug, file, sizeBytes: buffer.length, mtimeMs }
}

export function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'tlcost-test-'))
}

/** 连续 N 天的日期键（相对今天，offset 为负数表示过去）。 */
export function dateKey(offsetDays = 0): string {
  const date = new Date(Date.now() + offsetDays * 86_400_000)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

export function ledgerJson(days: Record<string, { inputTokens: number; calls: number; cost?: number }>): string {
  const body: Record<string, unknown> = {}
  for (const [date, value] of Object.entries(days)) {
    body[date] = {
      deepseek: {
        'deepseek-chat': {
          inputTokens: value.inputTokens,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          calls: value.calls,
          cost: value.cost ?? 0,
        },
      },
    }
  }
  return JSON.stringify({ version: 1, pricingFingerprint: 'fp-test', days: body })
}
