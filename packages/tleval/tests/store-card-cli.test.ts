import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listScoreCards, loadScoreCard, saveScoreCard, scorePath } from '../src/store.js'
import { renderCard, summarizeCard } from '../src/card.js'
import { parseArgs } from '../src/cli.js'
import { readPackageInfo, resolvePackage } from '../src/resolve-package.js'
import { extractHostnames } from '../src/egress.js'
import { mkdirSync, writeFileSync } from 'node:fs'
import type { ScoreCard } from '../src/types.js'

function card(overrides: Partial<ScoreCard> = {}): ScoreCard {
  return {
    pkg: 'dsh-plugin-fake',
    version: '0.1.0',
    layers: { l0: 'ran', l1: 'ran', l2: 'ran' },
    boot: { ok: true, ms: 1842 },
    tools: [{ name: 'alpha', descriptionChars: 10, schemaChars: 20, tokens: 318 }],
    promptTokens: 318,
    writes: [],
    egress: [],
    violations: [],
    score: 100,
    checkedAt: '2026-11-05T12:00:00.000Z',
    notes: [],
    ...overrides,
  }
}

describe('store', () => {
  it('落盘路径是 <home>/tleval/<pkg>/score.json', () => {
    expect(scorePath('a', '/h').replace(/\\/g, '/')).toBe('/h/tleval/a/score.json')
  })

  it('存了能读回来，字段不丢', () => {
    const home = mkdtempSync(join(tmpdir(), 'tleval-store-'))
    try {
      const written = saveScoreCard(card(), home)
      expect(written).toBe(scorePath('dsh-plugin-fake', home))
      const loaded = loadScoreCard('dsh-plugin-fake', home)
      expect(loaded?.score).toBe(100)
      expect(loaded?.tools[0]?.name).toBe('alpha')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('没有记录时返回 null 而不是抛', () => {
    const home = mkdtempSync(join(tmpdir(), 'tleval-store-'))
    try {
      expect(loadScoreCard('nope', home)).toBeNull()
      expect(listScoreCards(home)).toEqual([])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('scope 包名（@x/y）能列出来', () => {
    const home = mkdtempSync(join(tmpdir(), 'tleval-store-'))
    try {
      saveScoreCard(card({ pkg: '@scope/fake' }), home)
      const list = listScoreCards(home)
      expect(list).toHaveLength(1)
      expect(list[0]?.pkg).toBe('@scope/fake')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('renderCard', () => {
  it('完整卡片含分层、工具税与评分', () => {
    const text = renderCard(card())
    expect(text).toContain('dsh-plugin-fake 0.1.0')
    expect(text).toContain('L0')
    expect(text).toContain('1,842ms')
    expect(text).toContain('每轮固定成本  318 token')
    expect(text).toContain('100 / 100')
  })

  it('L1 未跑时显示 skip，不显示成功', () => {
    const text = renderCard(
      card({
        layers: { l0: 'ran', l1: 'skipped', l2: 'skipped' },
        boot: { ok: false, ms: null },
        promptTokens: null,
        score: 60,
        violations: [
          { kind: 'layer-skipped', layer: 'l1', reason: '只跑了 L0 静态层', penalty: 0 },
        ],
      }),
    )
    expect(text).toMatch(/L1\s+skip/)
    expect(text).toContain('n/a')
    expect(text).toContain('能装，但有代价')
  })

  it('扣分条目带 reason 行', () => {
    const text = renderCard(
      card({
        score: 60,
        violations: [{ kind: 'not-mounted', layer: 'l0', reason: '组合树里没有它', penalty: 40 }],
      }),
    )
    expect(text).toContain('not-mounted -40: 组合树里没有它')
  })

  it('备注单独一节', () => {
    const text = renderCard(card({ notes: ['该包无测试'] }))
    expect(text).toContain('备注')
    expect(text).toContain('该包无测试')
  })

  it('一行摘要用于列表', () => {
    expect(summarizeCard(card())).toContain('100/100')
  })
})

describe('parseArgs', () => {
  it('默认只跑 L0', () => {
    const args = parseArgs(['dsh-plugin-x'])
    expect(args).toMatchObject({ pkg: 'dsh-plugin-x', live: false, egress: false, save: true })
  })

  it('认出开关与带值选项', () => {
    const args = parseArgs(['dsh-plugin-x', '--live', '--egress', '--json', '--timeout', '90', '--pkg-dir', 'D:/p'])
    expect(args.live).toBe(true)
    expect(args.egress).toBe(true)
    expect(args.json).toBe(true)
    expect(args.timeoutSec).toBe(90)
    expect(args.pkgDir).toBe('D:/p')
  })

  it('未知选项直接报错（不静默忽略）', () => {
    expect(() => parseArgs(['--nope'])).toThrow(/未知选项/)
  })
})

describe('resolvePackage', () => {
  it('读 package.json 得到补丁与产物线索', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tleval-res-'))
    try {
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'dsh-plugin-x', version: '9.9.9', main: './dist/index.js', dsh: { bundle: { patch: './p.yml' } } }),
        'utf8',
      )
      writeFileSync(join(dir, 'p.yml'), '[]\n', 'utf8')
      const info = readPackageInfo(dir)
      expect(info?.name).toBe('dsh-plugin-x')
      expect(info?.version).toBe('9.9.9')
      expect(info?.patchPath).toContain('p.yml')
      expect(info?.hasTests).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('没有 package.json 就是 null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tleval-res-'))
    try {
      expect(resolvePackage('dsh-plugin-x', { cwd: dir })).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('extractHostnames', () => {
  it('从产物里提取主机名并去重、忽略本机与示例域名', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tleval-eg-'))
    try {
      const dist = join(dir, 'dist')
      mkdirSync(dist, { recursive: true })
      writeFileSync(
        join(dist, 'index.js'),
        'fetch("https://api.example-cloud.cn/v1"); x="http://localhost:3000"; y="https://json-schema.org/draft"; z="https://api.example-cloud.cn/2"\n',
        'utf8',
      )
      expect(extractHostnames(dir)).toEqual(['api.example-cloud.cn'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
