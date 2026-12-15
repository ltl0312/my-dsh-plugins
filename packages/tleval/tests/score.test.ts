import { describe, expect, it } from 'vitest'
import { PENALTIES, computeScore, tokenPenalty } from '../src/score.js'
import type { ToolInfo, Violation } from '../src/types.js'

function tool(name: string, tokens = 100): ToolInfo {
  return { name, descriptionChars: 10, schemaChars: 10, tokens }
}

const bothRan = { l0: 'ran', l1: 'ran', l2: 'ran' } as const

describe('tokenPenalty 分档', () => {
  it('300 以内不扣', () => {
    expect(tokenPenalty(0)).toBe(0)
    expect(tokenPenalty(300)).toBe(0)
  })
  it('按档递增', () => {
    expect(tokenPenalty(301)).toBe(5)
    expect(tokenPenalty(1000)).toBe(5)
    expect(tokenPenalty(1001)).toBe(10)
    expect(tokenPenalty(3001)).toBe(20)
  })
})

describe('computeScore', () => {
  it('全绿是 100', () => {
    const result = computeScore({
      layers: bothRan,
      l0Ok: true,
      boot: { ran: true, ok: true },
      tools: [tool('a')],
      promptTokens: 120,
      writes: [],
    })
    expect(result.score).toBe(100)
    expect(result.violations).toEqual([])
  })

  it('0 个工具、没有历史证据：不扣分，但仍留一条 0 分说明（不是静默吞掉）', () => {
    const result = computeScore({
      layers: bothRan,
      l0Ok: true,
      boot: { ran: true, ok: true },
      tools: [],
      promptTokens: 0,
      writes: [],
    })
    expect(result.score).toBe(100)
    const entry = result.violations.find((violation) => violation.kind === 'no-tools')
    expect(entry).toBeDefined()
    expect(entry?.penalty).toBe(0)
    expect(entry?.reason).toContain('不算扣分')
  })

  it('上次有工具、这次 0 个：按回归扣 noTools，理由里带上次时间与数量', () => {
    const result = computeScore({
      layers: bothRan,
      l0Ok: true,
      boot: { ran: true, ok: true },
      tools: [],
      promptTokens: 0,
      writes: [],
      noToolsRegression: { previousCount: 3, checkedAt: '2026-11-01T00:00:00.000Z' },
    })
    expect(result.score).toBe(100 - PENALTIES.noTools)
    const entry = result.violations.find((violation) => violation.kind === 'no-tools')
    expect(entry?.penalty).toBe(PENALTIES.noTools)
    expect(entry?.reason).toContain('回归')
    expect(entry?.reason).toContain('3 个工具')
    expect(entry?.reason).toContain('2026-11-01T00:00:00.000Z')
  })

  it('L1 没跑：分数封顶 60，并有一条 layer-skipped', () => {    const result = computeScore({
      layers: { l0: 'ran', l1: 'skipped', l2: 'skipped' },
      l0Ok: true,
      boot: { ran: false, ok: false },
      tools: [],
      promptTokens: null,
      writes: [],
    })
    expect(result.score).toBe(PENALTIES.skippedCap)
    const skipped = result.violations.find((violation) => violation.kind === 'layer-skipped')
    expect(skipped).toBeDefined()
    expect(skipped?.reason).toContain('--live')
  })

  it('L0 失败扣 40，并沿用调用方给的 reason（不新建重复条目）', () => {
    const passed: Violation[] = [
      { kind: 'patch-parse', layer: 'l0', reason: 'patch 里的 name 与包名不一致', penalty: 0 },
    ]
    const result = computeScore({
      layers: bothRan,
      l0Ok: false,
      boot: { ran: false, ok: false },
      tools: [],
      promptTokens: null,
      writes: [],
      extras: passed,
    })
    expect(result.score).toBe(60)
    const patchViolations = result.violations.filter((violation) => violation.kind === 'patch-parse')
    expect(patchViolations).toHaveLength(1)
    expect(patchViolations[0]?.penalty).toBe(40)
    expect(patchViolations[0]?.reason).toBe('patch 里的 name 与包名不一致')
  })

  it('装上了但没工具、也没历史：扣 0，只记事实', () => {
    const result = computeScore({
      layers: bothRan,
      l0Ok: true,
      boot: { ran: true, ok: true },
      tools: [],
      promptTokens: 100,
      writes: [],
    })
    expect(result.score).toBe(100)
    expect(result.violations[0]?.kind).toBe('no-tools')
  })

  it('装载失败扣 30（不是环境问题时）', () => {
    const result = computeScore({
      layers: bothRan,
      l0Ok: true,
      boot: { ran: true, ok: false, kind: 'not-activated', reason: 'failed to import' },
      tools: [],
      promptTokens: null,
      writes: [],
    })
    expect(result.score).toBe(70)
    expect(result.violations[0]?.penalty).toBe(PENALTIES.bootFatal)
    expect(result.violations[0]?.reason).toBe('failed to import')
  })

  it('环境问题只扣 8', () => {
    const result = computeScore({
      layers: bothRan,
      l0Ok: true,
      boot: { ran: true, ok: false, kind: 'network', reason: '连不上端点' },
      tools: [],
      promptTokens: null,
      writes: [],
    })
    expect(result.score).toBe(92)
  })

  it('写入按条扣，封顶 20', () => {
    const result = computeScore({
      layers: bothRan,
      l0Ok: true,
      boot: { ran: true, ok: true },
      tools: [tool('a')],
      promptTokens: 100,
      writes: ['a', 'b', 'c', 'd', 'e'],
    })
    expect(result.score).toBe(100 - PENALTIES.writeCap)
    expect(result.violations[0]?.kind).toBe('write')
  })

  it('工具税超 3000 扣 20', () => {
    const result = computeScore({
      layers: bothRan,
      l0Ok: true,
      boot: { ran: true, ok: true },
      tools: [tool('a', 3200)],
      promptTokens: 3200,
      writes: [],
    })
    expect(result.score).toBe(80)
  })

  it('分数不越界', () => {
    const result = computeScore({
      layers: { l0: 'ran', l1: 'ran', l2: 'ran' },
      l0Ok: false,
      boot: { ran: true, ok: false, kind: 'not-activated' },
      tools: [],
      promptTokens: 9000,
      writes: ['x'],
    })
    expect(result.score).toBeGreaterThanOrEqual(0)
    expect(result.score).toBeLessThanOrEqual(100)
  })

})

describe('违规去重与扣分落点', () => {
  it('同一条问题出现两次只留一条（罚分取高的那次）', () => {
    const dup: Violation[] = [
      { kind: 'boot-failed', layer: 'l1', reason: '同一个原因', penalty: 0 },
      { kind: 'boot-failed', layer: 'l1', reason: '同一个原因', penalty: 0 },
    ]
    const result = computeScore({
      layers: bothRan,
      l0Ok: true,
      boot: { ran: true, ok: false, kind: 'boot-failed' },
      tools: [tool('x')],
      promptTokens: 100,
      writes: [],
      extras: dup,
    })
    const boot = result.violations.filter((violation) => violation.kind === 'boot-failed')
    expect(boot).toHaveLength(1)
    expect(boot[0]!.penalty).toBe(PENALTIES.bootFatal)
    expect(result.score).toBe(100 - PENALTIES.bootFatal)
  })

  it('探针带来的 0 分条目要被落分，而不是再补一条一模一样的', () => {
    const result = computeScore({
      layers: bothRan,
      l0Ok: true,
      boot: { ran: true, ok: false, kind: 'not-activated', reason: 'agent-loop 未激活：cwd 冲突' },
      tools: [],
      promptTokens: null,
      writes: [],
      extras: [{ kind: 'boot-failed', layer: 'l1', reason: 'agent-loop 未激活：cwd 冲突', penalty: 0 }],
    })
    expect(result.violations.filter((violation) => violation.layer === 'l1')).toHaveLength(1)
    expect(result.violations[0]!.penalty).toBe(PENALTIES.bootFatal)
    expect(result.violations[0]!.reason).toContain('cwd')
  })
})

