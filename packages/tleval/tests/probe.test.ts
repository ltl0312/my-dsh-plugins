import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findPluginEntry, parseComposedTree, probeDump } from '../src/probe-dump.js'
import { classifyBootFailure, describeActivationFailure, probeBoot } from '../src/probe-boot.js'
import { Sandbox } from '../src/sandbox.js'
import type { RunResult } from '../src/run.js'

const DUMP = `# == /tmp/probe/profiles/probe/package.json
- id: dsh-base
  name: '@deepseek-ai/dsh-base'
- id: dsh-headless
  name: '@deepseek-ai/dsh-headless'
  config:
    retries: 2
# == /repo/packages/fake/cordis.patch.yml
- id: dsh-plugin-fake
  name: dsh-plugin-fake
  disabled: !!js 'false'
`

function result(partial: Partial<RunResult>): RunResult {
  return {
    exitCode: 0,
    stdout: '',
    stderr: '',
    timedOut: false,
    firstByteMs: 10,
    ms: 20,
    spawnError: null,
    killed: false,
    ...partial,
  }
}

function tempPackage(patch: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'tleval-pkg-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-plugin-fake', version: '0.0.1' }), 'utf8')
  if (patch !== null) writeFileSync(join(dir, 'cordis.patch.yml'), patch, 'utf8')
  return dir
}

describe('parseComposedTree', () => {
  it('读出 id / name / disabled 与来源层', () => {
    const entries = parseComposedTree(DUMP)
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({ id: 'dsh-base', name: '@deepseek-ai/dsh-base' })
    expect(entries[2]).toMatchObject({
      id: 'dsh-plugin-fake',
      name: 'dsh-plugin-fake',
      disabled: false,
      source: '/repo/packages/fake/cordis.patch.yml',
    })
  })

  it('空输出不炸', () => {
    expect(parseComposedTree('')).toEqual([])
  })

  it('忽略缩进内的 config 与注释', () => {
    const entries = parseComposedTree(DUMP)
    expect(entries.map((entry) => entry.id)).toEqual(['dsh-base', 'dsh-headless', 'dsh-plugin-fake'])
  })
})

describe('findPluginEntry', () => {
  it('优先取来自 cordis.patch.yml 的那条', () => {
    const entries = [
      { id: 'x', name: 'dsh-plugin-fake', disabled: false, source: '/a/package.json' },
      { id: 'y', name: 'dsh-plugin-fake', disabled: false, source: '/b/cordis.patch.yml' },
    ]
    expect(findPluginEntry(entries, 'dsh-plugin-fake')?.id).toBe('y')
  })

  it('没命中返回 null（交给 not-mounted）', () => {
    expect(findPluginEntry(parseComposedTree(DUMP), 'dsh-plugin-other')).toBeNull()
  })
})

describe('probeDump', () => {
  it('成功时返回插件条目', async () => {
    const pkgDir = tempPackage('- insert:\n    - id: dsh-plugin-fake\n      name: dsh-plugin-fake\n')
    const sandbox = Sandbox.create({ label: 't' })
    try {
      const dump = await probeDump({
        sandbox,
        pkgName: 'dsh-plugin-fake',
        pkgDir,
        dsh: { command: 'dsh', args: [], via: 'test' },
        run: async () => result({ stdout: DUMP }),
      })
      expect(dump.ok).toBe(true)
      expect(dump.plugin?.name).toBe('dsh-plugin-fake')
      expect(dump.violations).toEqual([])
    } finally {
      sandbox.cleanup()
      rmSync(pkgDir, { recursive: true, force: true })
    }
  })

  it('patch 缺失 → patch-missing（不是「装上了」）', async () => {
    const pkgDir = tempPackage(null)
    const sandbox = Sandbox.create({ label: 't' })
    try {
      const dump = await probeDump({
        sandbox,
        pkgName: 'dsh-plugin-fake',
        pkgDir,
        dsh: { command: 'dsh', args: [], via: 'test' },
        run: async () => result({ stdout: DUMP }),
      })
      expect(dump.ok).toBe(false)
      expect(dump.violations[0]?.kind).toBe('patch-missing')
      expect(dump.violations[0]?.reason).toContain('cordis.patch.yml')
    } finally {
      sandbox.cleanup()
      rmSync(pkgDir, { recursive: true, force: true })
    }
  })

  it('组合树里没有它 → not-mounted', async () => {
    const pkgDir = tempPackage('[]\n')
    const sandbox = Sandbox.create({ label: 't' })
    try {
      const dump = await probeDump({
        sandbox,
        pkgName: 'dsh-plugin-absent',
        pkgDir,
        dsh: { command: 'dsh', args: [], via: 'test' },
        run: async () => result({ stdout: DUMP }),
      })
      expect(dump.ok).toBe(false)
      expect(dump.violations[0]?.kind).toBe('not-mounted')
    } finally {
      sandbox.cleanup()
      rmSync(pkgDir, { recursive: true, force: true })
    }
  })

  it('YAML 错时归为 patch-parse', async () => {
    const pkgDir = tempPackage('[]\n')
    const sandbox = Sandbox.create({ label: 't' })
    try {
      const dump = await probeDump({
        sandbox,
        pkgName: 'dsh-plugin-fake',
        pkgDir,
        dsh: { command: 'dsh', args: [], via: 'test' },
        run: async () => result({ exitCode: 1, stderr: 'YAMLException: bad indentation of a sequence entry' }),
      })
      expect(dump.violations[0]?.kind).toBe('patch-parse')
    } finally {
      sandbox.cleanup()
      rmSync(pkgDir, { recursive: true, force: true })
    }
  })

  it('起不来时给 internal 并带原因', async () => {
    const pkgDir = tempPackage('[]\n')
    const sandbox = Sandbox.create({ label: 't' })
    try {
      const dump = await probeDump({
        sandbox,
        pkgName: 'dsh-plugin-fake',
        pkgDir,
        dsh: { command: 'dsh', args: [], via: 'test' },
        run: async () => result({ exitCode: null, spawnError: 'ENOENT' }),
      })
      expect(dump.violations[0]?.kind).toBe('internal')
      expect(dump.violations[0]?.reason).toContain('ENOENT')
    } finally {
      sandbox.cleanup()
      rmSync(pkgDir, { recursive: true, force: true })
    }
  })
})

describe('classifyBootFailure', () => {
  it('缺凭据', () => {
    expect(
      classifyBootFailure(result({ exitCode: 1, stderr: 'dsh: MISSING_CREDENTIAL: llm-deepseek: no API key' })).kind,
    ).toBe('credential')
  })

  it('装不上（import 失败）', () => {
    expect(
      classifyBootFailure(result({ stdout: 'dsh: warning: 1 entry did not activate / dsh-plugin-x: failed to import' }))
        .kind,
    ).toBe('not-activated')
  })

  it('网络', () => {
    expect(classifyBootFailure(result({ exitCode: 1, stderr: 'fetch failed: getaddrinfo ENOTFOUND api.example' })).kind).toBe(
      'network',
    )
  })

  it('超时优先于其它信号', () => {
    expect(classifyBootFailure(result({ timedOut: true, exitCode: null, stderr: 'ENOTFOUND' })).kind).toBe('timeout')
  })

  it('未知错误落 boot-failed 且带退出码', () => {
    const failure = classifyBootFailure(result({ exitCode: 3, stderr: 'something odd' }))
    expect(failure.kind).toBe('boot-failed')
    expect(failure.reason).toContain('3')
  })
})

describe('probeBoot', () => {
  it('把 --patch 交给 L1（否则量的是空宿主，永远是假绿）', async () => {
    const pkgDir = tempPackage('[]\n')
    const sandbox = Sandbox.create({ label: 't' })
    const seen: string[][] = []
    try {
      const boot = await probeBoot({
        sandbox,
        patchPath: join(pkgDir, 'cordis.patch.yml'),
        dsh: { command: 'dsh', args: [], via: 'test' },
        run: async (spec) => {
          seen.push(spec.args)
          return result({ stdout: 'OK\n' })
        },
      })
      expect(boot.ok).toBe(true)
      expect(seen[0]).toContain('--patch')
      expect(seen[0]?.[seen[0].indexOf('--patch') + 1]).toContain('cordis.patch.yml')
    } finally {
      sandbox.cleanup()
      rmSync(pkgDir, { recursive: true, force: true })
    }
  })

  it('退出码 0 但宿主报了 did not activate → 判负（不放过假绿）', async () => {
    const sandbox = Sandbox.create({ label: 't' })
    try {
      const boot = await probeBoot({
        sandbox,
        dsh: { command: 'dsh', args: [], via: 'test' },
        run: async () =>
          result({ stdout: 'dsh: warning: 1 entry did not activate / dsh-plugin-fake: failed to import\nOK\n' }),
      })
      expect(boot.ok).toBe(false)
      expect(boot.failure?.kind).toBe('not-activated')
      expect(boot.violations[0]?.layer).toBe('l1')
    } finally {
      sandbox.cleanup()
    }
  })

  it('正常会话不误伤（OK 里没有告警字样）', async () => {
    const sandbox = Sandbox.create({ label: 't' })
    try {
      const boot = await probeBoot({
        sandbox,
        dsh: { command: 'dsh', args: [], via: 'test' },
        run: async () => result({ stdout: 'OK\n' }),
      })
      expect(boot.violations).toEqual([])
      expect(boot.failure).toBeNull()
    } finally {
      sandbox.cleanup()
    }
  })

})

describe('describeActivationFailure', () => {
  // 实测抓下来的真实文本（packages/prompt-clock 在 0.2.1-rc.2 上就是这么挂的）
  const REAL = [
    'dsh: no agent factory registered (load an agent-loop plugin)',
    'dsh: startup failed: 1 required plugin did not activate',
    '',
    'Failed plugins (1):',
    '  agent-loop (required)',
    '    Package: @deepseek-ai/dsh-agent-loop',
    '    Error: prompt variable "cwd" is already registered (for a per-agent value, register through that agent 的 `agent.ctx` instead)',
    '        at NamedEntries.duplicateError (file:///E:/node_modules/@deepseek-ai/dsh-system-prompt/lib/index.js:192:63)',
    '',
    'Full diagnostics: C:\Temp\logs\startup.log',
  ].join('\n')

  it('抠出「哪个插件没起来、为什么」而不是笼统一句装不上', () => {
    const described = describeActivationFailure(REAL)
    expect(described).not.toBeNull()
    expect(described).toContain('agent-loop')
    expect(described).toContain('@deepseek-ai/dsh-agent-loop')
    expect(described).toContain('cwd')
    // 不把栈帧当成原因
    expect(described).not.toContain('at NamedEntries')
  })

  it('认得单个挂载项的 import 失败', () => {
    const described = describeActivationFailure(
      ['dsh: warning: 1 entry did not activate', 'dsh-plugin-fake: failed to import'].join('\n'),
    )
    expect(described).toContain('dsh-plugin-fake')
    expect(described).toContain('import')
  })

  it('认不出来就返回 null，绝不编造', () => {
    expect(describeActivationFailure('dsh: something odd happened')).toBeNull()
    expect(describeActivationFailure('')).toBeNull()
  })

  it('分类结果把真实原因带进 reason', () => {
    const failure = classifyBootFailure(result({ exitCode: 1, stderr: REAL }))
    expect(failure.kind).toBe('not-activated')
    expect(failure.reason).toContain('agent-loop')
    expect(failure.reason).toContain('cwd')
  })
})

