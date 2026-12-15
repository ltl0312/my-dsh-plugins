// packages/tlcost/src/tools.ts
//
// 三个模型侧工具。共同点：只出标签与 token，永不回显系统提示原文 —— 报告是给人看的
// 占比表，不是「把人设念一遍」的通道。
//
// 报告很贵（解压几十个会话），所以进程内 5 秒缓存：同一轮里连问三次不该解压三次。

import { buildReport, breakDownSessions, formatBreakdown, formatReport, type BuildResult, type ReportOptions } from './report.js'

export const REPORT_TOOL_NAME = 'tlcost_report'
export const BREAKDOWN_TOOL_NAME = 'tlcost_breakdown'
export const TOOLS_TOOL_NAME = 'tlcost_tools'

const CACHE_TTL_MS = 5_000

interface CacheEntry {
  at: number
  key: string
  result: BuildResult
  text: string
}

let cache: CacheEntry | null = null

export function clearReportCache(): void {
  cache = null
}

function reportFor(options: ReportOptions): { result: BuildResult; text: string } {
  const key = JSON.stringify({
    days: options.days,
    sessionId: options.sessionId ?? null,
    slug: options.slug ?? null,
    maxSessions: options.maxSessions ?? 0,
    root: options.sessionsRoot ?? null,
  })
  const now = Date.now()
  if (cache !== null && cache.key === key && now - cache.at < CACHE_TTL_MS) {
    return { result: cache.result, text: cache.text }
  }
  const result = buildReport(options)
  const text = formatReport(result)
  cache = { at: now, key, result, text }
  return { result, text }
}

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>
}

function ok(text: string): ToolResult {
  return { content: [{ type: 'text', text }] }
}

/**
 * execute 信封的 schema（DSH 0.2.2 起工具必须声明 output，宿主在 render 之前按它校验返回值；
 * DSH 0.3.0 把 output 设为注册硬性前提 —— 缺 output.render 直接抛错，整个工具注册失败）。
 * 0.2.2 与 0.3.0 都接受这一份信封锁：execute 返回 `{ content: [{ type: 'text', text }] }`。
 */
export const TOOL_RESULT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    content: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', description: '内容块类型，恒为 text' },
          text: { type: 'string', description: '供模型读取的文本内容' },
        },
        required: ['type', 'text'],
      },
      description: '内容块数组，至少含一个 text 块',
    },
  },
  required: ['content'],
}

type ToolTextBlock = { type: 'text'; text: string }

function toContentBlocks(candidate: unknown): ToolTextBlock[] {
  if (typeof candidate === 'string') return [{ type: 'text', text: candidate }]
  if (Array.isArray(candidate)) {
    const blocks = candidate.filter(
      (block): block is ToolTextBlock =>
        !!block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string',
    )
    if (blocks.length > 0) return blocks.map((block) => ({ type: 'text', text: block.text }))
  }
  if (candidate !== null && typeof candidate === 'object') {
    const record = candidate as Record<string, unknown>
    if (Array.isArray(record.content)) return toContentBlocks(record.content)
    if (typeof record.text === 'string') return [{ type: 'text', text: record.text }]
  }
  try {
    const text = JSON.stringify(candidate)
    return [{ type: 'text', text: text === undefined ? String(candidate) : text }]
  } catch {
    return [{ type: 'text', text: String(candidate) }]
  }
}

function toolOutput(): { schema: Record<string, unknown>; render: (...params: unknown[]) => ToolTextBlock[] } {
  return {
    schema: TOOL_RESULT_SCHEMA,
    // 宿主以 (args, value) 双参调用；历史宿主以 (value) 单参调用 —— 用剩余参数接收并兜底
    render: (...params: unknown[]) => toContentBlocks(params[1] === undefined ? params[0] : params[1]),
  }
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: { schema: Record<string, unknown>; render: (...params: unknown[]) => ToolTextBlock[] }
  isConcurrencySafe: () => boolean
  execute: (args: Record<string, unknown>) => Promise<ToolResult>
}

function readDays(args: Record<string, unknown>, fallback: number): number {
  const value = args.days
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(90, Math.max(1, Math.round(value)))
}

function readString(args: Record<string, unknown>, name: string, fallback?: string): string | undefined {
  const value = args[name]
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

export function createReportTool(defaults: Partial<ReportOptions> = {}): ToolDefinition {
  return {
    name: REPORT_TOOL_NAME,
    description:
      '把最近若干天的请求输入按来源（人设/操作员授权/技能目录/tlrp 状态/记忆桥/AEGIS/工具 schema/历史）归因，输出每轮 token、出现轮次、占比与月成本估算。只统计标签与 token 数，不返回系统提示原文。',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '统计窗口（天，1-90）' },
        session: { type: 'string', description: '只统计某个会话（可给 session- 前缀）' },
        cwd: { type: 'string', description: '只统计某个 cwd slug 下的会话' },
      },
      required: [],
    },
    output: toolOutput(),
    isConcurrencySafe: () => true,
    async execute(args) {
      const { text } = reportFor({
        ...defaults,
        days: readDays(args, defaults.days ?? 7),
        sessionId: readString(args, 'session', defaults.sessionId),
        slug: readString(args, 'cwd', defaults.slug),
      })
      return ok(text)
    },
  }
}

export function createBreakdownTool(defaults: Partial<ReportOptions> = {}): ToolDefinition {
  return {
    name: BREAKDOWN_TOOL_NAME,
    description:
      '逐个会话拆解提示词：每个来源的每请求 token 与占比，外加上下文税（历史/工具）。用于回答「这个会话为什么这么贵」。',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '统计窗口（天，1-90）' },
        session: { type: 'string', description: '只看某个会话（可给 session- 前缀）；不给则列最近几个' },
      },
      required: [],
    },
    output: toolOutput(),
    isConcurrencySafe: () => true,
    async execute(args) {
      const days = readDays(args, defaults.days ?? 7)
      const sessionId = readString(args, 'session', defaults.sessionId)
      const { result } = reportFor({
        ...defaults,
        days,
        sessionId,
        maxSessions: sessionId === undefined ? 5 : 1,
      })
      const sections = breakDownSessions(result.analyses)
      const header = `${result.window.from} → ${result.window.to} · ${result.window.sessions} 会话 / ${result.window.requests} 请求`
      return ok(sections.length === 0 ? `${header}\n没有可拆解的会话` : `${header}\n\n${formatBreakdown(sections)}`)
    },
  }
}

export function createToolsTool(defaults: Partial<ReportOptions> = {}): ToolDefinition {
  return {
    name: TOOLS_TOOL_NAME,
    description:
      '工具税排行榜：每个工具的 schema 每请求都要重发一次，这里按 token 排序并归到所属插件（认不出的标 unknown）。',
    parameters: {
      type: 'object',
      properties: { top: { type: 'number', description: '列前 N 个工具，默认 15' } },
      required: [],
    },
    output: toolOutput(),
    isConcurrencySafe: () => true,
    async execute(args) {
      const requested = typeof args.top === 'number' && Number.isFinite(args.top) ? Math.round(args.top) : 15
      const top = Math.min(200, Math.max(1, requested))
      const { result } = reportFor({ ...defaults, days: defaults.days ?? 7 })
      const tax = result.toolTax
      const lines = [
        `工具税：${tax.count} 个工具合计 ${Math.round(tax.total).toLocaleString('en-US')} token/请求（平均 ${Math.round(tax.average).toLocaleString('en-US')}）`,
        '',
        ...tax.rows.slice(0, top).map((row, index) => {
          const percent = (row.share * 100).toFixed(1)
          return `${String(index + 1).padStart(3)}. ${row.name}  ${row.tokens.toLocaleString('en-US')}  (${percent}%)  ${row.owner}`
        }),
        '',
        ...tax.owners.map((owner) => `${owner.owner}  ${owner.tokens.toLocaleString('en-US')} token / ${owner.count} 个工具`),
      ]
      return ok(lines.join('\n'))
    },
  }
}
