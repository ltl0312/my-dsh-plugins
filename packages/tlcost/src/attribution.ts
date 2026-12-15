// packages/tlcost/src/attribution.ts
//
// 把每个会话的请求剖面折成「来源 → token」的排行。
//
// 两个分母（这个区分是报告能不能读的关键）：
//  - 提示词块（persona / operator / 技能目录 / tlrp / 记忆…）按 **promptTokens** 算占比，
//    因为用户问的是「系统提示里谁最贵」；
//  - 历史与工具 schema 按 **totalTokens** 算，它们才是每请求输入的大头（实测 ~96%），
//    混进同一个分母会把提示词块压到 0.1%，整张表失去意义。
//
// 「出现轮次」按 (session, turn) 去重，不是按请求：一个 turn 里 3 个 step 就是 3 条
// request/header，按请求计数会把出现次数虚高 5.7 倍（实测 2739 请求 / 480 轮）。

import type { Attribution, Segment, SessionAnalysis, SourceLabel, SourceStat } from './types.js'

export interface AttributeInput {
  sessions: SessionAnalysis[]
}

export function attribute(input: AttributeInput): Attribution {
  const sessions = input.sessions
  const raw = new Map<SourceLabel, number>()
  const occurrenceTurns = new Map<SourceLabel, Set<string>>()
  const warnings: string[] = []
  let requests = 0
  let turns = 0
  let promptTokens = 0
  let historyTokens = 0
  let toolTokens = 0

  const bump = (label: SourceLabel, tokens: number) => {
    raw.set(label, (raw.get(label) ?? 0) + tokens)
  }
  const mark = (label: SourceLabel, sessionId: string, turn: number) => {
    const key = `${sessionId}#${turn}`
    const set = occurrenceTurns.get(label)
    if (set === undefined) occurrenceTurns.set(label, new Set([key]))
    else set.add(key)
  }

  for (const session of sessions) {
    warnings.push(...session.warnings)
    turns += session.turns
    for (const request of session.requests) {
      requests += 1
      for (const segment of request.prompt) {
        bump(segment.label, segment.tokens)
        promptTokens += segment.tokens
        mark(segment.label, session.meta.id, request.turn)
      }
      historyTokens += request.historyTokens
      toolTokens += request.toolTokens
      mark('history', session.meta.id, request.turn)
      mark('tools', session.meta.id, request.turn)
    }
  }

  const sources: SourceStat[] = []
  for (const [label, tokens] of raw) {
    sources.push({ label, rawTokens: tokens, occurrences: occurrenceTurns.get(label)?.size ?? 0 })
  }
  sources.sort((a, b) => b.rawTokens - a.rawTokens)

  const historyStat: SourceStat = {
    label: 'history',
    rawTokens: historyTokens,
    occurrences: requests > 0 ? turns : 0,
  }
  const toolsStat: SourceStat = { label: 'tools', rawTokens: toolTokens, occurrences: requests > 0 ? turns : 0 }

  const toolSizes = new Map<string, number>()
  for (const session of sessions) {
    for (const tool of session.toolSizes) {
      // 同名工具在不同会话里的 schema 一样，取最大（宿主机重启后可能加字段）
      toolSizes.set(tool.name, Math.max(toolSizes.get(tool.name) ?? 0, tool.tokens))
    }
  }

  return {
    sessions: sessions.length,
    requests,
    turns,
    promptTokens,
    historyTokens,
    toolTokens,
    totalTokens: promptTokens + historyTokens + toolTokens,
    sources: [historyStat, toolsStat, ...sources].filter((stat) => stat.rawTokens > 0),
    toolSizes: [...toolSizes.entries()].map(([name, tokens]) => ({ name, tokens })).sort((a, b) => b.tokens - a.tokens),
    warnings,
  }
}

/** 单个会话的块排行（--breakdown 与右栏卡用）。 */
export function sessionBlocks(session: SessionAnalysis): Segment[] {
  const merged = new Map<SourceLabel, number>()
  for (const request of session.requests) {
    for (const segment of request.prompt) {
      merged.set(segment.label, (merged.get(segment.label) ?? 0) + segment.tokens)
    }
  }
  const count = Math.max(1, session.requests.length)
  return [...merged.entries()]
    .map(([label, tokens]) => ({ label, tokens: tokens / count }))
    .sort((a, b) => b.tokens - a.tokens)
}
