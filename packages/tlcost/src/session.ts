// packages/tlcost/src/session.ts
//
// 一个会话文件的解析器：把事件流折成「每次请求的输入构成」。
//
// 口径决定（每条都是实测逼出来的，改回去会让报告出现系统性谎报）：
//  1. system/message 每个 step 重发一次，所以它只**替换**当前快照，不累加；每次
//     request/header 都按当时的快照重新计一次 prompt。
//  2. user/message 里的注入块（技能目录、tlrp 状态、记忆桥、AEGIS）留在上下文里
//     不消失，所以累加。
//  3. 历史只算 tool/result + assistant/message + tool/call 的**内容**。
//     assistant/message 一行里塞了 usage、流式片段，按行长估算会虚高 11 倍
//     （1,322,337 vs 118,794，见 scripts/probe-history.cjs），必须 JSON.parse；
//     tool/result 的行长/解析比是 1.04，按行长算，省掉最大的那批解析。
//  4. request/header 每个 step 一条、每条 130 KB tools JSON：只解析一次，之后用
//     缓存的工具税早退。缓存条件必须是「拿到过非空 tools」，不能挂在
//     toolSizes === null 上——有些会话首个 header 不带 tools，会把工具税算成 0。

import { estimateJsonTokens, estimateTokens } from './tokens.js'
import { labelForKind } from './fingerprints.js'
import { segmentText, toSegments, type TextSegment } from './segmentation.js'
import type { RequestProfile, Segment, SessionAnalysis, SessionMeta, SourceLabel, ToolSize } from './types.js'

/** 只按行长估 token 的事件类型（其余必须解析）。 */
export const HISTORY_EVENTS = new Set(['tool/result'])
const PREVIEW = 160
const TIME_PREVIEW = 200
const TURN_PREVIEW = 512

export function quickType(line: string): string | null {
  const head = line.length > PREVIEW ? line.slice(0, PREVIEW) : line
  const match = /"type"\s*:\s*"([^"]+)"/.exec(head)
  return match === null ? null : match[1]
}

export function turnStepOf(line: string): { turn: number; step: number } | null {
  const head = line.length > TURN_PREVIEW ? line.slice(0, TURN_PREVIEW) : line
  const turn = /"turn"\s*:\s*(\d+)/.exec(head)
  const step = /"step"\s*:\s*(\d+)/.exec(head)
  if (turn === null && step === null) return null
  return { turn: turn === null ? 0 : Number(turn[1]), step: step === null ? 0 : Number(step[1]) }
}

export function timeOf(line: string): number | undefined {
  const head = line.length > TIME_PREVIEW ? line.slice(0, TIME_PREVIEW) : line
  const match = /"time"\s*:\s*(\d{10,16})/.exec(head)
  return match === null ? undefined : Number(match[1])
}

export function sourceKind(data: unknown): string | undefined {
  const source = (data as { source?: { kind?: unknown } } | undefined)?.source
  return typeof source?.kind === 'string' ? source.kind : undefined
}

export function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : ''))
      .join('')
  }
  const text = (content as { text?: unknown } | undefined)?.text
  return typeof text === 'string' ? text : ''
}

interface Event {
  type?: string
  time?: number
  data?: Record<string, unknown>
}

export interface AnalyzeOptions {
  maxLines?: number
}

export function analyzeSession(
  decoded: { text: string; frames: number; truncated: boolean; capped: boolean },
  meta: SessionMeta,
  options: AnalyzeOptions = {},
): SessionAnalysis {
  const maxLines = options.maxLines ?? Number.POSITIVE_INFINITY
  const warnings: string[] = []
  const requests: RequestProfile[] = []
  let turns = 0
  let steps = 0
  let systemSegments: Segment[] = []
  const injections: Segment[] = []
  let historyTokens = 0
  let toolSizes: ToolSize[] | null = null
  let cachedToolTokens = 0
  let cachedToolNames: string[] = []
  let sawInjection = false
  const resolved: SessionMeta = { ...meta }

  const lines = decoded.text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.length === 0) continue
    if (index >= maxLines) {
      warnings.push(`只分析了前 ${maxLines} 行（maxLines 上限）`)
      break
    }
    const type = quickType(line)
    if (type === null) continue

    if (type === 'session') {
      let event: Record<string, unknown>
      try {
        event = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (typeof event.id === 'string') resolved.id = event.id
      if (typeof event.cwd === 'string') resolved.cwd = event.cwd
      if (typeof event.agentPreset === 'string') resolved.agentPreset = event.agentPreset
      if (typeof event.createdAt === 'number') resolved.createdAt = event.createdAt
      if (typeof event.version === 'number') resolved.version = event.version
      continue
    }

    if (type === 'turn/start') {
      turns += 1
      continue
    }
    if (type === 'step/start') {
      steps += 1
      continue
    }

    if (type === 'tool/result') {
      if (HISTORY_EVENTS.has(type)) {
        historyTokens += estimateTokens(line)
        continue
      }
    }

    if (type === 'request/header') {
      const position = turnStepOf(line)
      const time = timeOf(line)
      // 已经解析过工具表：不再碰这 130 KB，直接用上次的结果
      if (cachedToolTokens > 0) {
        requests.push({
          seq: requests.length + 1,
          turn: position?.turn ?? 0,
          step: position?.step ?? 0,
          time,
          prompt: mergePrompt(systemSegments, injections),
          historyTokens,
          toolTokens: cachedToolTokens,
          toolNames: cachedToolNames,
        })
        continue
      }
      let event: Event
      try {
        event = JSON.parse(line) as Event
      } catch {
        warnings.push('有一条 request/header 解析失败，已跳过')
        continue
      }
      const header = (event.data?.header ?? {}) as { tools?: unknown }
      const tools = Array.isArray(header.tools) ? (header.tools as Array<{ name?: unknown }>) : []
      const tokens = tools.length > 0 ? estimateJsonTokens(tools) : 0
      const names = tools.map((tool) => (typeof tool.name === 'string' ? tool.name : 'unknown'))
      if (tools.length > 0 && cachedToolTokens === 0) {
        cachedToolTokens = tokens
        cachedToolNames = names
      }
      if (toolSizes === null && tools.length > 0) {
        toolSizes = tools.map((tool, toolIndex) => ({
          name: typeof tool.name === 'string' ? tool.name : `unknown-${toolIndex}`,
          tokens: estimateJsonTokens(tool),
        }))
      }
      requests.push({
        seq: requests.length + 1,
        turn: position?.turn ?? 0,
        step: position?.step ?? 0,
        time: time ?? event.time,
        prompt: mergePrompt(systemSegments, injections),
        historyTokens,
        toolTokens: tokens > 0 ? tokens : cachedToolTokens,
        toolNames: names.length > 0 ? names : cachedToolNames,
      })
      continue
    }

    let event: Event
    try {
      event = JSON.parse(line) as Event
    } catch {
      continue
    }

    if (type === 'system/message') {
      const text = extractText((event.data?.message as { content?: unknown } | undefined)?.content)
      if (text.length > 0) {
        systemSegments = toSegments(segmentText(text, 'persona'))
      }
      continue
    }

    if (type === 'user/message') {
      const kind = sourceKind(event.data)
      const text = extractText((event.data?.message as { content?: unknown } | undefined)?.content)
      if (text.length === 0) continue
      if (kind === 'user') continue // 真实用户输入不算「固定成本」
      sawInjection = true
      const label = labelForKind(kind)
      if (label !== null && label !== 'user-turn') {
        injections.push({ label, tokens: estimateTokens(text) })
      } else {
        for (const block of segmentText(text, 'runtime-context')) {
          injections.push({ label: block.label, tokens: block.tokens })
        }
      }
      continue
    }

    if (type === 'assistant/message') {
      const content = (event.data?.message as { content?: unknown } | undefined)?.content
      historyTokens += estimateJsonTokens(content ?? '')
      continue
    }

    if (type === 'tool/call') {
      const args = event.data?.arguments
      historyTokens += estimateTokens(typeof args === 'string' ? args : JSON.stringify(args ?? ''))
      continue
    }
  }

  if (requests.length === 0) {
    warnings.push('没有找到 request/header，无法归因')
  }
  if (!sawInjection && requests.length > 0) {
    warnings.push('没有独立注入块，提示词全部来自 system/message')
  }
  if (decoded.capped) {
    warnings.push(`解压后超过 400000000 字符，只分析了前 ${decoded.frames} 帧（报告偏小）`)
  } else if (decoded.truncated) {
    warnings.push('最后一帧不完整，尾部事件已丢弃')
  }

  return {
    meta: resolved,
    requests,
    turns: turns === 0 ? Math.max(1, new Set(requests.map((request) => request.turn)).size) : turns,
    steps: steps === 0 ? requests.length : steps,
    toolSizes: toolSizes ?? [],
    warnings,
  }
}

function mergePrompt(system: Segment[], injections: Segment[]): Segment[] {
  const merged = new Map<SourceLabel, number>()
  for (const segment of [...system, ...injections]) {
    merged.set(segment.label, (merged.get(segment.label) ?? 0) + segment.tokens)
  }
  return [...merged.entries()].map(([label, tokens]) => ({ label, tokens }))
}

export type { TextSegment }
