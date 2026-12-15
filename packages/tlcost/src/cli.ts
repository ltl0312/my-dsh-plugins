#!/usr/bin/env node
// packages/tlcost/src/cli.ts
//
// `tlcost_report --days 7`。计划书里的验收命令就是它。
//
// 退出码：0 正常；1 参数错或窗口里没有任何请求；2 账本缺失（报告仍然出了，只是
// 系数退回 1×——脚本里想区分「没有账本」和「参数写错」时有用）。
//
// 刻意**不提供** --show-text：报告只出标签与 token。要在本地看系统提示原文，用
// 会话文件本身，别让这个工具变成「把上下文打到终端再上传」的通道。

import { buildReport, breakDownSessions, formatBreakdown, formatReport, type ReportOptions } from './report.js'
import { discoverSessions, defaultSessionsRoot } from './discover.js'
import { analyzeWithCache } from './report.js'
import { DEFAULT_PORT } from './server.js'

const USAGE = `tlcost_report — 把请求输入按来源归因

用法：
  tlcost_report [--days N] [--session ID] [--cwd SLUG] [--tools] [--breakdown] [--json]

选项：
  --days N          统计窗口（默认 7，1..90）
  --session ID      只统计某个会话（可给 session- 前缀；未给 --days 时窗口由会话自身决定）
  --cwd SLUG        只统计某个 cwd slug 下的会话
  --max-sessions N  最多分析多少个会话（0 = 不限，默认 0）
  --root PATH       会话目录（默认 ~/.dsh/sessions）
  --ledger PATH     用量账本（默认 ~/.dsh/dsh-usage/usage-ledger.json）
  --cache PATH      解析缓存（默认 ~/.dsh/storages/tlcost-analysis-cache.json）
  --no-cache        不读也不写解析缓存
  --tools           追加工具税排行
  --breakdown       追加逐会话拆解
  --top N           工具税列前 N 个（默认 15）
  --json            输出 JSON（不是给人读的表）
  -h, --help        显示帮助

说明：
  磁盘上没有 per-request token，账本按天聚合，所以这里的数字是「占比归因 + 全局
  一元系数校准」，不是精确账单。报告永不输出系统提示原文。`

interface Args {
  days: number
  daysGiven: boolean
  sessionId?: string
  slug?: string
  maxSessions: number
  sessionsRoot?: string
  ledgerPath?: string
  cachePath?: string
  noCache: boolean
  tools: boolean
  breakdown: boolean
  top: number
  json: boolean
  help: boolean
}

export function parseArgs(argv: string[]): Args {
  const args: Args = {
    days: 7,
    daysGiven: false,
    maxSessions: 0,
    noCache: false,
    tools: false,
    breakdown: false,
    top: 15,
    json: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = (): string => {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new Error(`${flag} 需要一个值`)
      index += 1
      return next
    }
    switch (flag) {
      case '--days':
        args.days = Number(value())
        args.daysGiven = true
        break
      case '--session':
        args.sessionId = value()
        break
      case '--cwd':
        args.slug = value()
        break
      case '--max-sessions':
        args.maxSessions = Number(value())
        break
      case '--root':
        args.sessionsRoot = value()
        break
      case '--ledger':
        args.ledgerPath = value()
        break
      case '--cache':
        args.cachePath = value()
        break
      case '--no-cache':
        args.noCache = true
        break
      case '--tools':
        args.tools = true
        break
      case '--breakdown':
        args.breakdown = true
        break
      case '--top':
        args.top = Number(value())
        break
      case '--json':
        args.json = true
        break
      case '-h':
      case '--help':
        args.help = true
        break
      default:
        throw new Error(`未知参数：${flag}`)
    }
  }
  if (!Number.isFinite(args.days) || args.days < 1 || args.days > 90) throw new Error('--days 必须在 1..90')
  if (!Number.isFinite(args.maxSessions) || args.maxSessions < 0) throw new Error('--max-sessions 必须 ≥ 0')
  if (!Number.isFinite(args.top) || args.top < 1) throw new Error('--top 必须 ≥ 1')
  return args
}

function options(args: Args): ReportOptions {
  return {
    days: args.sessionId !== undefined && !args.daysGiven ? 3650 : args.days,
    sessionId: args.sessionId,
    slug: args.slug,
    maxSessions: args.maxSessions,
    sessionsRoot: args.sessionsRoot,
    ledgerPath: args.ledgerPath,
    cachePath: args.cachePath,
    noCache: args.noCache,
  }
}

function breakdownSections(args: Args) {
  const resolved = options(args)
  const discovery = discoverSessions({
    root: resolved.sessionsRoot ?? defaultSessionsRoot(),
    days: resolved.days,
    sessionId: resolved.sessionId,
    slug: resolved.slug,
  })
  const metas =
    resolved.maxSessions !== undefined && resolved.maxSessions > 0
      ? discovery.sessions.slice(0, resolved.maxSessions)
      : discovery.sessions
  const analyses = analyzeWithCache(metas, resolved)
  return { sections: breakDownSessions(analyses), warnings: discovery.warnings }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let args: Args
  try {
    args = parseArgs(argv)
  } catch (error) {
    console.error(`参数错误：${(error as Error).message}\n`)
    console.error(USAGE)
    return 1
  }
  if (args.help) {
    console.log(USAGE)
    console.log(`\n面板端点默认端口：${DEFAULT_PORT}`)
    return 0
  }

  const resolved = options(args)
  const report = buildReport(resolved)

  if (report.window.requests === 0) {
    console.error(
      args.sessionId === undefined
        ? '没有找到任何请求：检查 --days / --root / --cwd'
        : `会话 ${args.sessionId} 里没有可归因的请求（没有 request/header 事件，或文件不完整）`,
    )
    for (const warning of report.warnings) console.error(`! ${warning}`)
    return 1
  }

  const payload: Record<string, unknown> = args.json
    ? { ...report, toolTax: report.toolTax }
    : {}

  if (args.breakdown) {
    const { sections, warnings } = breakdownSections(args)
    if (args.json) payload.breakdown = { sections, warnings }
    else {
      console.log(formatReport(report))
      console.log('')
      console.log(formatBreakdown(sections))
      if (warnings.length > 0) for (const warning of warnings) console.log(`! ${warning}`)
    }
  } else if (args.json) {
    console.log(JSON.stringify(payload, null, 2))
  } else {
    console.log(formatReport(report))
  }

  if (args.tools) {
    const tax = report.toolTax
    if (args.json) {
      /* 已经在 payload.toolTax 里 */
    } else {
      console.log('')
      console.log(`工具税：${tax.count} 个工具合计 ${Math.round(tax.total).toLocaleString('en-US')} token/请求`)
      for (const [index, row] of tax.rows.slice(0, args.top).entries()) {
        console.log(
          `${String(index + 1).padStart(3)}. ${row.name}  ${row.tokens.toLocaleString('en-US')}  (${(row.share * 100).toFixed(1)}%)  ${row.owner}`,
        )
      }
    }
  }

  return report.calibration.ledgerFound ? 0 : 2
}

function isEntry(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  return /(cli)\.(js|cjs|ts|mjs)$/.test(entry)
}

if (isEntry()) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.stack ?? error.message : String(error))
      process.exitCode = 1
    })
}
