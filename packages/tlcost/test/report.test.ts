import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildReport, calibrationText, formatReport, displayWidth } from '../src/report.js'
import { buildAdvice } from '../src/advice.js'
import { ownerForTool, toolTax } from '../src/tool-tax.js'
import { estimateTokens } from '../src/tokens.js'
import { dateKey, ledgerJson, sessionLines, writeSession } from './fixture.js'

const cleanups: string[] = []
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Setup {
  root: string
  ledger: string
  cache: string
}

function setup(options: { inputTokens?: number; calls?: number; cost?: number; withSession?: boolean; extraLedgerDay?: boolean } = {}): Setup {
  const root = mkdtempSync(join(tmpdir(), 'tlcost-root-'))
  const work = mkdtempSync(join(tmpdir(), 'tlcost-work-'))
  cleanups.push(root, work)
  const yesterday = Date.now() - 86_400_000
  if (options.withSession !== false) {
    writeSession(root, {
      id: 'session-fixture',
      lines: sessionLines('session-fixture', { createdAt: yesterday, turns: 2 }),
      mtimeMs: yesterday,
    })
  }
  const days: Record<string, { inputTokens: number; calls: number; cost?: number }> = {
    [dateKey(-1)]: { inputTokens: options.inputTokens ?? 6000, calls: options.calls ?? 2, cost: options.cost ?? 0.06 },
  }
  if (options.extraLedgerDay === true) days[dateKey(-2)] = { inputTokens: 5000, calls: 1, cost: 0 }
  const ledger = join(work, 'usage-ledger.json')
  writeFileSync(ledger, ledgerJson(days), 'utf8')
  return { root, ledger, cache: join(work, 'cache.json') }
}

describe('报告', () => {
  it('把提示词归因到人设/操作员/技能目录/tlrp，上下文税单独成表', () => {
    const { root, ledger, cache } = setup()
    const report = buildReport({ days: 7, sessionsRoot: root, ledgerPath: ledger, cachePath: cache })
    const labels = report.rows.map((row) => row.label)
    expect(labels).toContain('persona')
    expect(labels).toContain('operator')
    expect(labels).toContain('skill-catalog')
    expect(labels).toContain('tlrp-state')
    expect(report.context.map((row) => row.label).sort()).toEqual(['history', 'tools'])
    expect(report.window.requests).toBe(2)
    // 提示词占比自成一个分母
    expect(report.rows.reduce((sum, row) => sum + row.share, 0)).toBeCloseTo(1, 6)
    expect(report.totals.toolsTokensPerTurn).toBeGreaterThan(0)
  })

  it('校准系数 = 账本总量 / 估算总量，并按天对拍', () => {
    const { root, ledger, cache } = setup({ inputTokens: 6000, calls: 2 })
    const report = buildReport({ days: 7, sessionsRoot: root, ledgerPath: ledger, cachePath: cache })
    expect(report.coefficient).toBeCloseTo(6000 / report.calibration.estimatedTokens, 10)
    const day = report.calibration.days.find((entry) => entry.date === dateKey(-1))
    expect(day).toBeDefined()
    expect(day!.coverage).toBe(1)
    expect(day!.evaluated).toBe(true)
    expect(report.calibration.worstDate).toBe(dateKey(-1))
    expect(report.calibration.withinTolerance).toBe(true)
  })

  it('今天不参与对拍（账本按天结算，当天还在写）', () => {
    const { root, ledger, cache } = setup()
    const report = buildReport({ days: 7, sessionsRoot: root, ledgerPath: ledger, cachePath: cache })
    expect(report.calibration.days.some((entry) => entry.date === dateKey(0))).toBe(false)
  })

  it('账本有花销但磁盘上没有会话的那天必须点名', () => {
    const { root, ledger, cache } = setup({ extraLedgerDay: true })
    const report = buildReport({ days: 7, sessionsRoot: root, ledgerPath: ledger, cachePath: cache })
    const day = report.calibration.days.find((entry) => entry.date === dateKey(-2))
    expect(day).toBeDefined()
    expect(day!.requests).toBe(0)
    expect(day!.evaluated).toBe(false)
    expect(day!.errorPct).toBeNull()
    expect(report.warnings.some((warning) => warning.includes('账本有花销但磁盘上没有对应会话'))).toBe(true)
  })

  it('覆盖率不足半天不参与判定，且校准文案不能自称完美', () => {
    const { root, ledger, cache } = setup({ calls: 40 })
    const report = buildReport({ days: 7, sessionsRoot: root, ledgerPath: ledger, cachePath: cache })
    const day = report.calibration.days.find((entry) => entry.date === dateKey(-1))
    expect(day!.coverage).toBeCloseTo(2 / 40, 6)
    expect(day!.evaluated).toBe(false)
    expect(report.calibration.worstDate).toBeUndefined()
    expect(report.calibration.withinTolerance).toBe(false)
    expect(report.warnings.some((warning) => warning.includes('没有可对拍的日子'))).toBe(true)
    expect(calibrationText(report)).toContain('无日可对拍')
    expect(calibrationText(report)).not.toContain('最差 0.0%')
  })

  it('账本缺失时系数退回 1×，并明确告警', () => {
    const { root, cache } = setup()
    const report = buildReport({ days: 7, sessionsRoot: root, ledgerPath: join(root, 'nope.json'), cachePath: cache })
    expect(report.coefficient).toBe(1)
    expect(report.calibration.ledgerFound).toBe(false)
    expect(report.warnings.some((warning) => warning.includes('没有找到用量账本'))).toBe(true)
  })

  it('没有 cost 时月成本是 null 而不是 0', () => {
    const { root, ledger, cache } = setup({ cost: 0 })
    const report = buildReport({ days: 7, sessionsRoot: root, ledgerPath: ledger, cachePath: cache })
    expect(report.rows.every((row) => row.monthlyCost === null)).toBe(true)
    expect(report.totals.monthlyCost).toBeNull()
    expect(report.warnings.some((warning) => warning.includes('月成本显示 —'))).toBe(true)
  })

  it('建议至少三条，每条都写清代价', () => {
    const { root, ledger, cache } = setup()
    const report = buildReport({ days: 7, sessionsRoot: root, ledgerPath: ledger, cachePath: cache })
    expect(report.advice.length).toBeGreaterThanOrEqual(3)
    for (const advice of report.advice) {
      expect(advice.cost.length).toBeGreaterThan(0)
      expect(advice.cost).not.toBe('暂无')
      expect(advice.action.length).toBeGreaterThan(0)
    }
    const savings = report.advice.map((advice) => advice.saving)
    expect([...savings].sort((a, b) => b - a)).toEqual(savings)
  })

  it('formatReport 有验收要求的五列与建议行，且不泄露系统提示原文', () => {
    const { root, ledger, cache } = setup()
    const text = formatReport(buildReport({ days: 7, sessionsRoot: root, ledgerPath: ledger, cachePath: cache }))
    for (const column of ['来源', '每轮token', '出现轮次', '占系统提示', '月成本估算']) expect(text).toContain(column)
    expect(text).toContain('→ ')
    expect(text).toContain('代价：')
    expect(text).not.toContain('格拉默共和国铁骑兵团')
    expect(text).not.toContain('AR-26710')
  })

  it('中文列按显示宽度对齐（2 格），不是按字符数', () => {
    expect(displayWidth('来源')).toBe(4)
    expect(displayWidth('persona')).toBe(7)
  })

  it('buildAdvice 不足三条时用固定三条补齐', () => {
    const advice = buildAdvice([
      {
        label: 'persona',
        tokensPerTurn: 100,
        occurrences: 1,
        share: 0.5,
        monthlyCost: null,
        shareText: '50.0%',
      },
    ])
    expect(advice.length).toBeGreaterThanOrEqual(3)
    expect(advice.every((item) => item.cost.length > 0)).toBe(true)
  })

  it('工具税按 token 排序并归到插件', () => {
    const tax = toolTax([
      { name: 'mcp__rea__compare_web_captures', tokens: 900 },
      { name: 'ops_bash', tokens: 300 },
      { name: 'tlmemory_query', tokens: 100 },
      { name: 'memory_search', tokens: 80 },
      { name: 'something_new', tokens: 50 },
    ])
    expect(tax.total).toBe(1430)
    expect(tax.rows[0].name).toBe('mcp__rea__compare_web_captures')
    expect(tax.rows[0].owner).toBe('mcp:rea')
    expect(ownerForTool('ops_bash')).toBe('harness-core')
    expect(ownerForTool('tlmemory_query')).toBe('tlmemory')
    expect(ownerForTool('memory_search')).toBe('prime-memory')
    expect(ownerForTool('memory_read_scene')).toBe('prime-memory')
    expect(ownerForTool('memory:add')).toBe('prime-memory')
    expect(ownerForTool('conversation_search')).toBe('prime-memory')
    expect(ownerForTool('something_new')).toBe('unknown')
  })

  it('estimateTokens：CJK 按 1 字 1 token，英文按 4 字符 1 token', () => {
    expect(estimateTokens('中文四个字')).toBe(5)
    expect(estimateTokens('abcd')).toBe(1)
    expect(estimateTokens('')).toBe(0)
  })
})
