import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../src/cli.js'
import { saveScoreCard } from '../src/store.js'
import type { ScoreCard } from '../src/types.js'

function card(partial: Partial<ScoreCard> = {}): ScoreCard {
  return {
    pkg: 'dsh-plugin-fake',
    version: '1.0.0',
    layers: { l0: 'ran', l1: 'ran', l2: 'ran' },
    boot: { ok: true, ms: 1200 },
    tools: [{ name: 'tlsearch', descriptionChars: 160, schemaChars: 240, tokens: 146 }],
    promptTokens: 201,
    writes: [],
    egress: [],
    violations: [],
    score: 100,
    checkedAt: '2026-11-05T00:00:00.000Z',
    notes: [],
    ...partial,
  }
}

let home: string
let out: string[]
let err: string[]
let originalOut: typeof process.stdout.write
let originalErr: typeof process.stderr.write
let originalHome: string | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tleval-cli-'))
  originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  out = []
  err = []
  originalOut = process.stdout.write.bind(process.stdout)
  originalErr = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return true
  }) as typeof process.stderr.write
})

afterEach(() => {
  process.stdout.write = originalOut
  process.stderr.write = originalErr
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
  rmSync(home, { recursive: true, force: true })
})

const stdout = () => out.join('')
const stderr = () => err.join('')

describe('tleval CLI', () => {
  it('--help：退出 0，讲清三层与「只跑 L0 分数封顶」', async () => {
    expect(await main(['--help'])).toBe(0)
    expect(stdout()).toContain('分层语义')
    expect(stdout()).toContain('L0')
    expect(stdout()).toContain('上限 60')
    expect(stderr()).toBe('')
  })

  it('未知选项：退出 2，且不静默吞掉', async () => {
    expect(await main(['--nope'])).toBe(2)
    expect(stderr()).toContain('未知选项 --nope')
    expect(stdout()).toBe('')
  })

  it('一个参数都不给：退出 2，把帮助写到 stderr（不污染 stdout）', async () => {
    expect(await main([])).toBe(2)
    expect(stderr()).toContain('用法')
    expect(stdout()).toBe('')
  })

  it('--report 没有记录：退出 1，并指出会去哪个路径找', async () => {
    expect(await main(['--report', 'dsh-plugin-fake'])).toBe(1)
    expect(stderr()).toContain('没有 dsh-plugin-fake 的体检记录')
    expect(stderr()).toContain('score.json')
  })

  it('--report 有记录：退出 0，默认渲染卡片，--json 时是纯 JSON', async () => {
    saveScoreCard(card(), home)

    expect(await main(['--report', 'dsh-plugin-fake'])).toBe(0)
    expect(stdout()).toContain('dsh-plugin-fake 1.0.0')
    expect(stdout()).toContain('100 / 100')

    out.length = 0
    expect(await main(['--report', 'dsh-plugin-fake', '--json'])).toBe(0)
    const parsed = JSON.parse(stdout()) as ScoreCard
    expect(parsed.pkg).toBe('dsh-plugin-fake')
    expect(parsed.layers).toEqual({ l0: 'ran', l1: 'ran', l2: 'ran' })
    expect(parsed.promptTokens).toBe(201)
  })

  it('--list 空库时给一句人话，有记录时一行一个包', async () => {
    expect(await main(['--list'])).toBe(0)
    expect(stdout()).toContain('还没有体检记录')

    out.length = 0
    saveScoreCard(card(), home)
    expect(await main(['--list'])).toBe(0)
    expect(stdout()).toContain('dsh-plugin-fake')
    expect(stdout()).toContain('100/100')
    expect(stdout()).toContain('L0=ran L1=ran L2=ran')
  })

  it('--json：stdout 只有 JSON，进度全走 stderr', async () => {
    const evaluated = card({ score: 80 })
    expect(
      await main(
        ['dsh-plugin-fake', '--json', '--no-save', '--live'],
        {
          evaluate: (async (input: { onProgress?: (message: string) => void }) => {
            input.onProgress?.('L0 组合树探针…')
            return evaluated
          }) as never,
        },
      ),
    ).toBe(0)

    const parsed = JSON.parse(stdout()) as ScoreCard
    expect(parsed.score).toBe(80)
    expect(stderr()).toContain('L0 组合树探针')
    expect(() => JSON.parse(stdout())).not.toThrow()
  })

  it('默认输出：卡片 + 落盘路径；--no-save 时不报路径', async () => {
    expect(
      await main(['dsh-plugin-fake'], {
        evaluate: (async () => {
          const result = card()
          saveScoreCard(result)
          return result
        }) as never,
      }),
    ).toBe(0)
    expect(stdout()).toContain('卡已落盘')

    out.length = 0
    expect(
      await main(['dsh-plugin-fake', '--no-save'], { evaluate: (async () => card()) as never }),
    ).toBe(0)
    expect(stdout()).not.toContain('卡已落盘')
  })

  it('卡片没被写进去时（保留上次完整体检）不谎报「已落盘」', async () => {
    saveScoreCard(card({ checkedAt: '2026-11-05T00:00:00.000Z' }))
    const partial = card({
      score: 60,
      layers: { l0: 'ran', l1: 'skipped', l2: 'skipped' },
      checkedAt: '2026-11-06T00:00:00.000Z',
    })

    expect(await main(['dsh-plugin-fake'], { evaluate: (async () => partial) as never })).toBe(0)
    expect(stdout()).toContain('磁盘上的卡没动')
    expect(stdout()).not.toContain('卡已落盘')
  })

  it('退出码只看「装不装得上」：L0 致命 → 1，分数低但能装 → 0', async () => {
    const fatal = card({
      layers: { l0: 'ran', l1: 'skipped', l2: 'skipped' },
      score: 40,
      violations: [{ kind: 'not-mounted', layer: 'l0', reason: '组合树里没有它', penalty: 40 }],
    })
    expect(await main(['dsh-plugin-fake'], { evaluate: (async () => fatal) as never })).toBe(1)

    const lowButFine = card({ score: 70 })
    expect(await main(['dsh-plugin-fake'], { evaluate: (async () => lowButFine) as never })).toBe(0)
  })
})
