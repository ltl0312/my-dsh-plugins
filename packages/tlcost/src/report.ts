// packages/tlcost/src/report.ts
//
// 把「一个窗口内的会话」变成一张可读的账。
//
// 三个不可省的细节（都是被真实数据打回来过的）：
//  1. 提示词来源与上下文税用两个分母：前者问「系统提示里谁最贵」，后者是每请求输入的
//     大头（实测 96%），混在一个分母里提示词块会被压到 0.1%。
//  2. 校准必须**按天**对拍：不按天算的话 errorPct 恒等于 0（系数就是用总量除出来的），
//     「误差 ≤15%」形同虚设。今天不参与——账本按天结算，当天的会话还在写。
//  3. 逐会话的「没有 request/header」在窗口模式下聚合成一条，否则 66 个会话刷屏。

import { readFileSync, writeFileSync } from 'node:fs'
import { discoverSessions, defaultSessionsRoot } from './discover.js'
import { decodeSessionFile } from './decode.js'
import { analyzeSession } from './session.js'
import { attribute, sessionBlocks } from './attribution.js'
import { defaultLedgerPath, defaultUsageCachePath, readLedger, readPricingFingerprint } from './ledger.js'
import { cacheKey, defaultCachePath, readAnalysisCache, writeAnalysisCache, type AnalysisCache } from './cache.js'
import { buildAdvice, type AdviceRow } from './advice.js'
import { toolTax, type ToolTaxReport } from './tool-tax.js'
import { estimateTokens, formatPct, formatTokens } from './tokens.js'
import type {
  CalibrationDay,
  Report,
  ReportRow,
  SessionAnalysis,
  SessionMeta,
  SourceLabel,
  SourceStat,
} from './types.js'

export interface ReportOptions {
  days: number
  now?: number
  sessionsRoot?: string
  ledgerPath?: string
  usageCachePath?: string
  cachePath?: string
  noCache?: boolean
  maxSessions?: number
  sessionId?: string
  slug?: string
  readSession?: (file: string) => Buffer
  readText?: (file: string) => string
  writeText?: (file: string, text: string) => void
}

const defaultReadSession = (file: string): Buffer => readFileSync(file)
const defaultReadText = (file: string): string => readFileSync(file, 'utf8')
const defaultWriteText = (file: string, text: string): void => writeFileSync(file, text, 'utf8')
const TOLERANCE = 0.15
const DAY_MS = 86_400_000

export function dateKey(time: number): string {
  const date = new Date(time)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function daysBetween(from: string, to: string): number {
  const start = new Date(`${from}T00:00:00`).getTime()
  const end = new Date(`${to}T00:00:00`).getTime()
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 1
  return Math.max(1, Math.round((end - start) / DAY_MS) + 1)
}

/** 解析一批会话；命中缓存就完全不解压（第二次打开面板是秒开的原因）。 */
export function analyzeSessions(
  metas: SessionMeta[],
  options: { readSession?: (file: string) => Buffer; cache?: AnalysisCache; maxLines?: number } = {},
): SessionAnalysis[] {
  const readSession = options.readSession ?? defaultReadSession
  const analyses: SessionAnalysis[] = []
  for (const meta of metas) {
    const key = cacheKey(meta.file, meta.sizeBytes, meta.mtimeMs)
    const cached = options.cache?.get(key)
    if (cached !== undefined) {
      analyses.push({ ...cached, meta })
      continue
    }
    let analysis: SessionAnalysis
    try {
      const decoded = decodeSessionFile(meta.file, () => readSession(meta.file))
      analysis = analyzeSession(decoded, meta, { maxLines: options.maxLines })
    } catch (error) {
      analysis = {
        meta,
        requests: [],
        turns: 0,
        steps: 0,
        toolSizes: [],
        warnings: [`解码失败：${(error as Error).message}`],
      }
    }
    options.cache?.set(key, analysis)
    analyses.push(analysis)
  }
  return analyses
}

export function analyzeWithCache(metas: SessionMeta[], options: Partial<ReportOptions> = {}): SessionAnalysis[] {
  const path = options.cachePath ?? defaultCachePath()
  const cache = options.noCache === true ? new Map() : readAnalysisCache(path, options.readText ?? defaultReadText)
  const analyses = analyzeSessions(metas, {
    readSession: options.readSession,
    cache,
  })
  if (options.noCache !== true) writeAnalysisCache(path, cache, options.writeText ?? defaultWriteText)
  return analyses
}

function requestDateRange(analyses: SessionAnalysis[]): { from: string; to: string } | null {
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const analysis of analyses) {
    for (const request of analysis.requests) {
      const time = request.time ?? analysis.meta.mtimeMs
      if (time < min) min = time
      if (time > max) max = time
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null
  return { from: dateKey(min), to: dateKey(max) }
}

export interface BuildResult extends Report {
  toolTax: ToolTaxReport
  /** 已解析的会话（tools 的拆解与面板复用，避免重复解压）。 */
  analyses: SessionAnalysis[]
}

export function buildReport(options: ReportOptions): BuildResult {
  const now = options.now ?? Date.now()
  const today = dateKey(now)
  const days = options.days
  const discovery = discoverSessions({
    root: options.sessionsRoot ?? defaultSessionsRoot(),
    days: options.sessionId === undefined ? days : Math.max(days, 3650),
    sessionId: options.sessionId,
    slug: options.slug,
    now,
  })
  let metas = discovery.sessions
  if (options.maxSessions !== undefined && options.maxSessions > 0) metas = metas.slice(0, options.maxSessions)
  const analyses = analyzeWithCache(metas, options)
  const attribution = attribute({ sessions: analyses })

  const range = options.sessionId === undefined ? null : requestDateRange(analyses)
  const fromDate = range?.from ?? dateKey(now - days * DAY_MS)
  const toDate = range?.to ?? today
  const windowDays = options.sessionId === undefined ? days : daysBetween(fromDate, toDate)

  const ledgerPath = options.ledgerPath !== undefined && options.ledgerPath.length > 0 ? options.ledgerPath : defaultLedgerPath()
  const ledger = readLedger(ledgerPath, fromDate, options.readText ?? defaultReadText)
  const pricingFingerprint = ledger.pricingFingerprint ?? readPricingFingerprint(options.usageCachePath ?? defaultUsageCachePath(), options.readText ?? defaultReadText)
  ledger.pricingFingerprint = pricingFingerprint

  const requests = attribution.requests
  const estimated = attribution.totalTokens
  const price = ledger.pricePerInputToken
  const coefficient = ledger.inputTokens > 0 && estimated > 0 ? ledger.inputTokens / estimated : 1
  const requestsPerDay = requests > 0 ? requests / windowDays : 0
  const monthlyFactor = requestsPerDay * 30

  const toRow = (stat: SourceStat, denominator: number): ReportRow => {
    const tokensPerTurn = requests > 0 ? (stat.rawTokens / requests) * coefficient : 0
    return {
      label: stat.label,
      tokensPerTurn,
      occurrences: stat.occurrences,
      share: denominator > 0 ? stat.rawTokens / denominator : 0,
      monthlyCost: price === undefined ? null : tokensPerTurn * monthlyFactor * price,
    }
  }

  const promptSources = attribution.sources.filter((stat) => stat.label !== 'history' && stat.label !== 'tools')
  const contextSources = attribution.sources.filter((stat) => stat.label === 'history' || stat.label === 'tools')
  const rows = promptSources.map((stat) => toRow(stat, attribution.promptTokens))
  const context = contextSources.map((stat) => toRow(stat, attribution.totalTokens))

  // 建议按整体输入算省下的比例（历史+工具占 96%，关掉技能目录只省 0.1%/轮），
  // 括号里的「占系统提示」另按提示词分母算。
  const adviceRows: AdviceRow[] = attribution.sources.map((stat) => ({
    ...toRow(stat, attribution.totalTokens),
    shareText: formatPct(attribution.totalTokens > 0 ? stat.rawTokens / attribution.totalTokens : 0),
  }))
  const promptShares = new Map<SourceLabel, number>(
    promptSources.map((stat) => [stat.label, attribution.promptTokens > 0 ? stat.rawTokens / attribution.promptTokens : 0] as const),
  )
  const advice = buildAdvice(adviceRows, 3, promptShares)

  // ---- 逐日对拍 ----
  const estimatedByDay = new Map<string, { estimated: number; requests: number }>()
  for (const analysis of analyses) {
    for (const request of analysis.requests) {
      const key = dateKey(request.time ?? analysis.meta.mtimeMs)
      const entry = estimatedByDay.get(key) ?? { estimated: 0, requests: 0 }
      entry.estimated += request.historyTokens + request.toolTokens
      for (const segment of request.prompt) entry.estimated += segment.tokens
      entry.requests += 1
      estimatedByDay.set(key, entry)
    }
  }

  const calibrationDays: CalibrationDay[] = []
  let worstDate: string | undefined
  let worstError: number | null = null
  let ledgerOnlyDays = 0
  let coverageSum = 0
  let coverageCount = 0

  for (const day of ledger.days) {
    if (day.date === today) continue
    if (day.inputTokens <= 0) continue
    const estimate = estimatedByDay.get(day.date)
    const dayEstimated = estimate?.estimated ?? 0
    const dayRequests = estimate?.requests ?? 0
    const coverage = day.calls > 0 ? Math.min(1, dayRequests / day.calls) : 0
    const evaluated = dayEstimated > 0 && coverage >= 0.5
    const dayLedger = day.inputTokens * coverage
    const errorPct = evaluated && dayLedger > 0 ? (dayEstimated * coefficient - dayLedger) / dayLedger : null
    if (dayRequests === 0) ledgerOnlyDays += 1
    if (coverage > 0) {
      coverageSum += coverage
      coverageCount += 1
    }
    calibrationDays.push({
      date: day.date,
      estimated: dayEstimated,
      ledger: day.inputTokens,
      requests: dayRequests,
      calls: day.calls,
      coverage,
      evaluated,
      errorPct,
    })
    if (evaluated && errorPct !== null) {
      if (worstError === null || Math.abs(errorPct) > Math.abs(worstError)) {
        worstError = errorPct
        worstDate = day.date
      }
    }
  }

  const withinTolerance = worstError !== null && Math.abs(worstError) <= TOLERANCE
  const averageCoverage = coverageCount > 0 ? coverageSum / coverageCount : 0

  // ---- 告警 ----
  const warnings: string[] = []
  let noHeaders = 0
  let noInjection = 0
  const others = new Set<string>()
  for (const analysis of analyses) {
    for (const warning of analysis.warnings) {
      if (warning.includes('没有找到 request/header')) noHeaders += 1
      else if (warning.includes('没有独立注入块')) noInjection += 1
      else others.add(warning)
    }
  }
  const grouped = options.sessionId === undefined
  if (noHeaders > 0) {
    warnings.push(
      grouped
        ? `${noHeaders} 个会话里没有 request/header（太短或被截断），无法归因，已跳过`
        : '这个会话里没有 request/header，无法归因',
    )
  }
  if (noInjection > 0 && grouped) {
    warnings.push(`${noInjection} 个会话没有独立注入块：提示词整体来自 system/message，技能目录/tlrp/记忆桥按 H2 块归因`)
  }
  warnings.push(...others)
  if (!ledger.found) {
    warnings.push(`没有找到用量账本（${ledgerPath}）：校准系数退回 1×，占比仍然可用`)
  } else if (ledger.inputTokens === 0) {
    warnings.push('账本在这个窗口内没有记录：校准系数退回 1×，占比仍然可用')
  }
  if (ledgerOnlyDays > 0 && grouped) {
    warnings.push(`${ledgerOnlyDays} 天账本有花销但磁盘上没有对应会话：系数仍按总量算，占比可用、绝对量偏低`)
  }
  if (coverageCount > 0 && averageCoverage < 0.5) {
    warnings.push(
      `账本调用只有 ${formatPct(averageCoverage)} 能在磁盘上找到会话：按天对拍被覆盖率折算，剩余差额来自子代理/其它 profile/已清理的会话`,
    )
  }
  if (worstDate === undefined) {
    warnings.push('没有可对拍的日子（每个账本日要么覆盖率 <50%、要么磁盘上没有会话）：系数只能按总量算')
  } else if (!withinTolerance) {
    warnings.push(`按天对拍最差 ${formatPct(Math.abs(worstError ?? 0))} @${worstDate}，超出 ±15%：系数被单日峰值带偏`)
  }
  if (price === undefined) {
    warnings.push('账本没有可用的 cost（宿主拿不到定价），月成本显示 —')
  }

  const systemTokensPerTurn = requests > 0 ? (attribution.promptTokens / requests) * coefficient : 0
  const historyTokensPerTurn = requests > 0 ? (attribution.historyTokens / requests) * coefficient : 0
  const toolsTokensPerTurn = requests > 0 ? (attribution.toolTokens / requests) * coefficient : 0
  const tokensPerTurn = systemTokensPerTurn + historyTokensPerTurn + toolsTokensPerTurn
  const monthlyTotal = price === undefined ? null : tokensPerTurn * monthlyFactor * price

  return {
    window: {
      days: windowDays,
      from: fromDate,
      to: toDate,
      sessions: attribution.sessions,
      requests,
      turns: attribution.turns,
    },
    coefficient,
    calibration: {
      estimatedTokens: estimated,
      ledgerInputTokens: ledger.inputTokens,
      coefficient,
      errorPct: worstError,
      withinTolerance,
      days: calibrationDays,
      worstDate,
      pricingFingerprint,
      ledgerPath,
      ledgerFound: ledger.found,
    },
    rows,
    context,
    totals: {
      tokensPerTurn,
      systemTokensPerTurn,
      historyTokensPerTurn,
      toolsTokensPerTurn,
      monthlyCost: monthlyTotal,
      estimatedTokens: estimated,
      toolCount: attribution.toolSizes.length,
    },
    advice,
    warnings,
    toolTax: toolTax(attribution.toolSizes),
    analyses,
  }
}

// ---------------------------------------------------------------------------
// 单会话拆解（--breakdown 与右栏卡）
// ---------------------------------------------------------------------------

export interface SessionBreakdown {
  id: string
  slug: string
  cwd?: string
  agentPreset?: string
  requests: number
  turns: number
  blocks: Array<{ label: SourceLabel; tokensPerRequest: number; share: number }>
  historyPerRequest: number
  toolsPerRequest: number
  toolCount: number
  warnings: string[]
}

export function breakDownSessions(analyses: SessionAnalysis[]): SessionBreakdown[] {
  // 没有 request/header 的会话没有可拆的东西（它们的告警已经单独汇总过），
  // 混在列表里只会把真正吃 token 的会话挤出 40 条上限。
  const usable = analyses
    .filter((analysis) => analysis.requests.length > 0)
    .sort((a, b) => b.requests.length - a.requests.length)

  return usable.map((analysis) => {
    const blocks = sessionBlocks(analysis)
    const total = blocks.reduce((sum, block) => sum + block.tokens, 0)
    const count = Math.max(1, analysis.requests.length)
    return {
      id: analysis.meta.id,
      slug: analysis.meta.slug,
      cwd: analysis.meta.cwd,
      agentPreset: analysis.meta.agentPreset,
      requests: analysis.requests.length,
      turns: analysis.turns,
      blocks: blocks.map((block) => ({
        label: block.label,
        tokensPerRequest: block.tokens,
        share: total > 0 ? block.tokens / total : 0,
      })),
      historyPerRequest: analysis.requests.reduce((sum, request) => sum + request.historyTokens, 0) / count,
      toolsPerRequest: analysis.requests.reduce((sum, request) => sum + request.toolTokens, 0) / count,
      toolCount: analysis.toolSizes.length,
      warnings: analysis.warnings,
    }
  })
}

// ---------------------------------------------------------------------------
// 文本渲染
// ---------------------------------------------------------------------------

const WIDE_CHAR = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/

/** 终端里中文占两格：不按显示宽度算，中文表头会比数据行窄一半，整张表散成三段。 */
export function displayWidth(text: string): number {
  let width = 0
  for (const char of text) width += WIDE_CHAR.test(char) ? 2 : 1
  return width
}

export function pad(text: string, width: number): string {
  const gap = width - displayWidth(text)
  return gap > 0 ? text + ' '.repeat(gap) : text
}

export function padLeft(text: string, width: number): string {
  const gap = width - displayWidth(text)
  return gap > 0 ? ' '.repeat(gap) + text : text
}

function money(value: number | null): string {
  if (value === null) return '—'
  return `$${value.toFixed(3)}`
}

function table(headers: string[], widths: number[], rows: string[][]): string[] {
  const line = headers.map((header, index) => pad(header, widths[index])).join('  ')
  const out = [line.trimEnd(), '─'.repeat(displayWidth(line))]
  for (const row of rows) {
    out.push(row.map((cell, index) => (index === 0 ? pad(cell, widths[index]) : padLeft(cell, widths[index]))).join('  ').trimEnd())
  }
  return out
}

export function calibrationText(report: Report): string {
  const calibration = report.calibration
  const base = `估算 ${formatTokens(calibration.estimatedTokens)} · 账本 ${formatTokens(calibration.ledgerInputTokens)} · 校准 ${report.coefficient.toFixed(3)}×`
  if (calibration.worstDate === undefined) {
    return `${base}（无日可对拍 · 覆盖 ${coverageText(report)}）`
  }
  return `${base}（按天对拍最差 ${formatPct(Math.abs(calibration.errorPct ?? 0))} @${calibration.worstDate}${calibration.withinTolerance ? '' : '，超线'}）`
}

export function coverageText(report: Report): string {
  const days = report.calibration.days.filter((day) => day.coverage > 0)
  if (days.length === 0) return '0%'
  const average = days.reduce((sum, day) => sum + day.coverage, 0) / days.length
  return formatPct(average)
}

export function formatReport(report: Report): string {
  const out: string[] = []
  out.push(...table(
    ['来源', '每轮token', '出现轮次', '占系统提示', '月成本估算'],
    [26, 11, 11, 13, 12],
    report.rows.map((row) => [
      row.label,
      formatTokens(row.tokensPerTurn),
      String(row.occurrences),
      formatPct(row.share),
      money(row.monthlyCost),
    ]),
  ))
  out.push('')
  out.push('上下文税（不参与上面的提示词占比，合计即每请求输入的大头）')
  out.push(...table(
    ['来源', '每轮token', '出现轮次', '占整体输入', '月成本估算'],
    [26, 11, 11, 13, 12],
    report.context.map((row) => [
      row.label,
      formatTokens(row.tokensPerTurn),
      String(row.occurrences),
      formatPct(row.share),
      money(row.monthlyCost),
    ]),
  ))
  out.push('')
  out.push(
    `窗口 ${report.window.from} → ${report.window.to}（${report.window.days} 天） · ${report.window.sessions} 会话 / ${report.window.requests} 请求 / ${report.window.turns} 轮`,
  )
  out.push(
    `每请求固定输入 ${formatTokens(report.totals.tokensPerTurn)} token（提示 ${formatTokens(report.totals.systemTokensPerTurn)} / 历史 ${formatTokens(report.totals.historyTokensPerTurn)} / 工具 ${formatTokens(report.totals.toolsTokensPerTurn)}）· 工具 ${report.totals.toolCount} 个`,
  )
  out.push(calibrationText(report))
  out.push(
    `月成本估算合计 ${money(report.totals.monthlyCost)}（按 ${report.window.days} 天外推 30 天）`,
  )
  out.push('')
  for (const advice of report.advice) out.push(`→ ${advice.action}，代价：${advice.cost}`)
  for (const warning of report.warnings) out.push(`! ${warning}`)
  return out.join('\n')
}

export function formatBreakdown(sections: SessionBreakdown[]): string {
  const out: string[] = []
  for (const section of sections) {
    out.push(
      `${section.id} · ${section.requests} 请求 / ${section.turns} 轮 · ${section.slug}${section.agentPreset === undefined ? '' : ` · ${section.agentPreset}`}`,
    )
    out.push(...table(
      ['来源', '每请求token', '占提示词'],
      [26, 13, 10],
      section.blocks.map((block) => [block.label, formatTokens(block.tokensPerRequest), formatPct(block.share)]),
    ))
    out.push(`历史 ${formatTokens(section.historyPerRequest)} · 工具 ${formatTokens(section.toolsPerRequest)}（${section.toolCount} 个）`)
    for (const warning of section.warnings) out.push(`! ${warning}`)
    out.push('')
  }
  return out.join('\n').trimEnd()
}

export { estimateTokens }
