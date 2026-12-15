import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evaluatePackage } from '../src/evaluator.js'
import type { RunResult } from '../src/run.js'

const DUMP = `# == /tmp/probe/profiles/probe/package.json
- id: dsh-base
  name: '@deepseek-ai/dsh-base'
# == /repo/packages/fake/cordis.patch.yml
- id: dsh-plugin-fake
  name: dsh-plugin-fake
`

function result(partial: Partial<RunResult> = {}): RunResult {
  return {
    exitCode: 0,
    stdout: '',
    stderr: '',
    timedOut: false,
    firstByteMs: 40,
    ms: 60,
    spawnError: null,
    killed: false,
    ...partial,
  }
}

function makePackage(name = 'dsh-plugin-fake'): string {
  const dir = mkdtempSync(join(tmpdir(), 'tleval-eval-'))
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name, version: '1.2.3', main: './dist/index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }),
    'utf8',
  )
  writeFileSync(join(dir, 'cordis.patch.yml'), '- insert:\n    - id: dsh-plugin-fake\n      name: dsh-plugin-fake\n', 'utf8')
  return dir
}

const DSH = { command: 'dsh', args: [], via: 'test' as const }

describe('evaluatePackage', () => {
  it('L0-only：字段齐全，L1/L2 是 skipped，分数封顶 60', async () => {
    const dir = makePackage()
    try {
      const card = await evaluatePackage({
        pkg: 'dsh-plugin-fake',
        pkgDir: dir,
        save: false,
        dsh: DSH,
        run: async () => result({ stdout: DUMP }),
      })

      expect(card.pkg).toBe('dsh-plugin-fake')
      expect(card.version).toBe('1.2.3')
      expect(card.layers).toEqual({ l0: 'ran', l1: 'skipped', l2: 'skipped' })
      expect(card.boot).toEqual({ ok: false, ms: null })
      expect(card.tools).toEqual([])
      expect(card.promptTokens).toBeNull()
      expect(card.writes).toEqual([])
      expect(card.egress).toEqual([])
      expect(card.score).toBe(60)
      expect(card.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
      expect(card.violations.some((violation) => violation.kind === 'layer-skipped')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('入口文件不存在时给出可行动的备注，但仍算 L0 通过', async () => {
    const dir = makePackage() // main: ./dist/index.js，但故意不创建它
    try {
      const card = await evaluatePackage({
        pkg: 'dsh-plugin-fake',
        pkgDir: dir,
        save: false,
        dsh: DSH,
        run: async () => result({ stdout: DUMP }),
      })
      expect(card.notes.some((note) => note.includes('index.js') && note.includes('不存在'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('入口存在时（哪怕没有 dist 目录）不吓唬人', async () => {
    const dir = makePackage()
    try {
      writeFileSync(join(dir, 'index.js'), 'export const name = "dsh-plugin-fake"\n', 'utf8')
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, main: './index.js' }), 'utf8')

      const card = await evaluatePackage({
        pkg: 'dsh-plugin-fake',
        pkgDir: dir,
        save: false,
        dsh: DSH,
        run: async () => result({ stdout: DUMP }),
      })
      expect(card.notes.some((note) => note.includes('不存在'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('live：L1 起来但没有任何工具、也没历史 → 只记 0 分条目，不扣分', async () => {
    const dir = makePackage()
    try {
      const card = await evaluatePackage({
        pkg: 'dsh-plugin-fake',
        pkgDir: dir,
        save: false,
        live: true,
        userHome: join(dir, 'userhome'),
        dsh: DSH,
        run: async (spec) =>
          spec.args.includes('--dump-config') ? result({ stdout: DUMP }) : result({ stdout: 'OK\n' }),
      })

      expect(card.layers).toEqual({ l0: 'ran', l1: 'ran', l2: 'skipped' })
      expect(card.boot.ok).toBe(true)
      expect(card.boot.ms).toBe(40)
      expect(card.violations.some((violation) => violation.kind === 'no-tools')).toBe(true)
      const noTools = card.violations.find((violation) => violation.kind === 'no-tools')
      expect(noTools?.penalty).toBe(0)
      expect(noTools?.reason).toContain('不算扣分')
      expect(card.score).toBe(100)
      expect(card.notes.some((note) => note.includes('会话日志'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('live：上次体检有工具、这次 0 个 → 按回归扣分（靠历史证据，不猜包类型）', async () => {
    const dir = makePackage()
    const home = join(dir, 'userhome')
    mkdirSync(join(home, 'tleval', 'dsh-plugin-fake'), { recursive: true })
    writeFileSync(
      join(home, 'tleval', 'dsh-plugin-fake', 'score.json'),
      JSON.stringify({
        pkg: 'dsh-plugin-fake',
        version: '1.0.0',
        layers: { l0: 'ran', l1: 'ran', l2: 'ran' },
        boot: { ok: true, ms: 100 },
        tools: [
          { name: 'fake_a', tokens: 10 },
          { name: 'fake_b', tokens: 20 },
        ],
        promptTokens: 30,
        writes: [],
        egress: [],
        violations: [],
        score: 100,
        checkedAt: '2026-11-05T00:00:00.000Z',
      }),
    )
    try {
      const card = await evaluatePackage({
        pkg: 'dsh-plugin-fake',
        pkgDir: dir,
        live: true,
        userHome: home,
        dsh: DSH,
        run: async (spec) =>
          spec.args.includes('--dump-config') ? result({ stdout: DUMP }) : result({ stdout: 'OK\n' }),
      })

      expect(card.score).toBe(80)
      const noTools = card.violations.find((violation) => violation.kind === 'no-tools')
      expect(noTools?.penalty).toBe(20)
      expect(noTools?.reason).toContain('回归')
      expect(noTools?.reason).toContain('2026-11-05T00:00:00.000Z')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('L0-only 不覆盖已有的 L1 卡：磁盘保留上次完整体检，本次结果只在返回值里', async () => {
    const dir = makePackage()
    const home = join(dir, 'userhome')
    const cardPath = join(home, 'tleval', 'dsh-plugin-fake', 'score.json')
    mkdirSync(join(home, 'tleval', 'dsh-plugin-fake'), { recursive: true })
    writeFileSync(
      cardPath,
      JSON.stringify({
        pkg: 'dsh-plugin-fake',
        version: '1.0.0',
        layers: { l0: 'ran', l1: 'ran', l2: 'ran' },
        boot: { ok: true, ms: 100 },
        tools: [{ name: 'fake_a', tokens: 10 }],
        promptTokens: 10,
        writes: [],
        egress: [],
        violations: [],
        score: 100,
        checkedAt: '2026-11-05T00:00:00.000Z',
      }),
    )
    try {
      const card = await evaluatePackage({
        pkg: 'dsh-plugin-fake',
        pkgDir: dir,
        userHome: home,
        dsh: DSH,
        run: async () => result({ stdout: DUMP }),
      })

      expect(card.score).toBe(60)
      expect(card.notes.some((note) => note.includes('保留未覆盖'))).toBe(true)
      const onDisk = JSON.parse(readFileSync(cardPath, 'utf8'))
      expect(onDisk.score).toBe(100)
      expect(onDisk.checkedAt).toBe('2026-11-05T00:00:00.000Z')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('live 缺凭据时提示「不会写回你的目录」', async () => {
    const dir = makePackage()
    try {
      const card = await evaluatePackage({
        pkg: 'dsh-plugin-fake',
        pkgDir: dir,
        save: false,
        live: true,
        userHome: join(dir, 'missing-home'),
        dsh: DSH,
        run: async (spec) =>
          spec.args.includes('--dump-config')
            ? result({ stdout: DUMP })
            : result({ exitCode: 1, stderr: 'dsh: MISSING_CREDENTIAL: llm-deepseek: no API key' }),
      })

      expect(card.boot.ok).toBe(false)
      expect(card.layers.l1).toBe('ran')
      const credential = card.violations.filter((violation) => violation.kind === 'credential')
      expect(credential.length).toBeGreaterThan(0)
      // 环境问题只扣 8，不重罚
      expect(card.score).toBeGreaterThanOrEqual(90)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('L0 不过时不去花 L1 的请求', async () => {
    const dir = makePackage()
    const calls: string[][] = []
    try {
      const card = await evaluatePackage({
        pkg: 'dsh-plugin-fake',
        pkgDir: dir,
        save: false,
        live: true,
        dsh: DSH,
        run: async (spec) => {
          calls.push(spec.args)
          return result({ exitCode: 1, stderr: 'YAMLException: bad indentation' })
        },
      })

      expect(calls).toHaveLength(1)
      expect(calls[0]).toContain('--dump-config')
      expect(card.layers.l1).toBe('skipped')
      expect(card.score).toBe(60)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('解析不到包时给 package-missing 与 0 分', async () => {
    const card = await evaluatePackage({ pkg: 'dsh-plugin-does-not-exist', cwd: tmpdir(), save: false, dsh: DSH })
    expect(card.score).toBe(0)
    expect(card.violations[0]?.kind).toBe('package-missing')
    expect(card.violations[0]?.reason).toContain('--pkg-dir')
  })

  it('自动解析仓库里的包（packages/<dir> 形态）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tleval-repo-'))
    try {
      const pkgDir = join(root, 'packages', 'fake')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-plugin-fake' }), 'utf8')
      writeFileSync(join(pkgDir, 'cordis.patch.yml'), '[]\n', 'utf8')

      const card = await evaluatePackage({
        pkg: 'dsh-plugin-fake',
        cwd: root,
        save: false,
        dsh: DSH,
        run: async () => result({ stdout: DUMP }),
      })
      expect(card.pkg).toBe('dsh-plugin-fake')
      expect(card.layers.l0).toBe('ran')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
