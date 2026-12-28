import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockGitFailure = vi.hoisted(() => ({ error: null as Error | null }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFileSync: ((...args: Parameters<typeof actual.execFileSync>) => {
      if (mockGitFailure.error && args[0] === 'git') {
        const err = mockGitFailure.error
        mockGitFailure.error = null
        throw err
      }
      return actual.execFileSync(...args)
    }) as typeof actual.execFileSync,
  }
})
import {
  defaultDbPath,
  defaultHomeDir,
  ensureAuthToken,
  loadConfig,
  savePrivateConfig,
} from '../src/core/config-store.js'
import {
  buildSyntheticPath,
  defaultPolicyForHarness,
  disambiguateName,
  mapPathToBank,
  resolveBank,
  resolveGitCommonRoot,
  SEGMENT_WHITELIST,
} from '../src/core/scope.js'
import {
  EXTERNAL_MEMORY_TYPES,
  HOST_MEMORY_TYPES,
  LEGACY_MEMORY_TYPES,
  MEMORY_TYPES,
  NON_EXTRACT_TYPES,
  RESERVED_META_PREFIX,
  familyOfType,
  stripReservedMeta,
} from '../src/core/types.js'
import { projectScopeOf } from '../src/workspaces.js'

const tempDirs: string[] = []
const savedEnv = new Map<string, string | undefined>()

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.fsmonitor=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

afterEach(() => {
  mockGitFailure.error = null
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('v3 core types', () => {
  it('exposes legacy 7 + host 29 + external_fact vocabulary with NON_EXTRACT_TYPES guard', () => {
    expect(LEGACY_MEMORY_TYPES).toHaveLength(7)
    expect(HOST_MEMORY_TYPES).toHaveLength(29)
    expect(EXTERNAL_MEMORY_TYPES).toEqual(['external_fact'])
    expect(MEMORY_TYPES).toHaveLength(37)
    expect(new Set(MEMORY_TYPES).size).toBe(37)
    expect(NON_EXTRACT_TYPES.has('external_fact')).toBe(true)
    expect(NON_EXTRACT_TYPES.has('work_fact')).toBe(false)
    expect(familyOfType('user_info')).toBe('chat')
    expect(familyOfType('persona')).toBe('chat')
    expect(familyOfType('project_architecture')).toBe('work')
    expect(familyOfType('work_fact')).toBe('work')
    expect(familyOfType('external_fact')).toBe('work')
  })

  it('stripReservedMeta strips tl_* keys without mutating input', () => {
    expect(RESERVED_META_PREFIX).toBe('tl_')
    const input = { tl_superseded: true, tl_origin: 'x', userKey: 1, nested: { tl_inner: 2 } }
    expect(stripReservedMeta(input)).toEqual({ userKey: 1, nested: { tl_inner: 2 } })
    expect(input.tl_superseded).toBe(true)
    expect(stripReservedMeta(null)).toEqual({})
    expect(stripReservedMeta(['tl_a'])).toEqual({})
  })
})

describe('v3 config-store', () => {
  it('resolves defaultHomeDir and defaultDbPath from env/config/defaults', () => {
    const home = makeTempDir('tlmem-v3-home-')
    setEnv('TLMEMORY_HOME', undefined)
    expect(defaultHomeDir()).toBe(path.join(os.homedir(), '.tlmemory'))

    setEnv('TLMEMORY_HOME', home)
    expect(defaultHomeDir()).toBe(path.normalize(home))
    expect(defaultDbPath()).toBe(path.join(os.homedir(), '.dsh', 'tlmemory.db'))

    const customDb = path.join(home, 'custom.db')
    savePrivateConfig({ dbPath: customDb }, home)
    expect(defaultDbPath()).toBe(customDb)
  })

  it('layers defaults < env < config.json < harnesses.<name> < banks.<id>', () => {
    const home = makeTempDir('tlmem-v3-layer-')
    setEnv('TLMEMORY_SERVER_PORT', '5101')
    setEnv('TLMEMORY_MAX_RECALL_COUNT', '8')
    setEnv('TLMEMORY_AUTO_EVOLVE', 'false')

    savePrivateConfig(
      {
        serverPort: 5202,
        maxRecallCount: 10,
        bankMap: { 'D:/Code/root': 'root-bank' },
        harnesses: {
          codex: {
            maxRecallCount: 12,
            distill: { kind: 'openai-compat', model: 'codex-mini' },
          },
        },
        banks: {
          'repo:alpha': {
            maxRecallCount: 15,
            enableAutoMerge: false,
          },
        },
      },
      home,
    )

    // env overrides defaults
    const envOnlyHome = makeTempDir('tlmem-v3-envonly-')
    const envOnly = loadConfig({ homeDir: envOnlyHome })
    expect(envOnly.serverPort).toBe(5101)
    expect(envOnly.maxRecallCount).toBe(8)
    expect(envOnly.enableAutoEvolve).toBe(false)

    // config.json overrides env
    const fromFile = loadConfig({ homeDir: home })
    expect(fromFile.serverPort).toBe(5202)
    expect(fromFile.maxRecallCount).toBe(10)
    expect(fromFile.enableAutoEvolve).toBe(false)

    // harnesses.<name> overrides config.json
    const fromHarness = loadConfig({ homeDir: home, harness: 'codex' })
    expect(fromHarness.maxRecallCount).toBe(12)
    expect(fromHarness.distill.model).toBe('codex-mini')

    // banks.<id> overrides harnesses.<name>
    const fromBank = loadConfig({ homeDir: home, harness: 'codex', bankId: 'repo:alpha' })
    expect(fromBank.maxRecallCount).toBe(15)
    expect(fromBank.enableAutoMerge).toBe(false)
    expect(fromBank.distill.model).toBe('codex-mini')
  })

  it('uses harness-specific defaultPolicy when loading config for tlrp', () => {
    const home = makeTempDir('tlmem-v3-tlrp-')
    expect(loadConfig({ homeDir: home, harness: 'tlrp' }).defaultPolicy).toEqual({
      readFamilies: ['chat'],
      writeFamily: 'chat',
      partitions: ['rp', 'lore', 'core'],
      includePersonaChatReadOnly: false,
      excludeRpLore: false,
    })

    savePrivateConfig({ defaultPolicy: { excludeRpLore: true } }, home)
    expect(loadConfig({ homeDir: home, harness: 'tlrp' }).defaultPolicy.excludeRpLore).toBe(true)
  })

  it('never leaks secret values in error messages when config.json is malformed', () => {
    const home = makeTempDir('tlmem-v3-badcfg-')
    const secret = 'sk-super-secret-value-9876543210'
    fs.writeFileSync(path.join(home, 'config.json'), `{"authToken":"${secret}",`, 'utf8')
    let caught: unknown
    try {
      loadConfig({ homeDir: home })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).not.toContain(secret)
    expect((caught as Error).message).not.toContain('authToken')
  })

  it('ensureAuthToken creates a 32-byte hex token once and persists it across calls', () => {
    const home = makeTempDir('tlmem-v3-token-')
    const first = ensureAuthToken(home)
    expect(first).toMatch(/^[a-f0-9]{64}$/)
    const second = ensureAuthToken(home)
    expect(second).toBe(first)
    const tokenPath = path.join(home, 'auth.token')
    expect(fs.readFileSync(tokenPath, 'utf8').trim()).toBe(first)
    if (process.platform !== 'win32') {
      expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600)
    }
  })

  it('savePrivateConfig preserves existing fields and writes atomically with 0600 on POSIX', () => {
    const home = makeTempDir('tlmem-v3-save-')
    savePrivateConfig({ serverPort: 4999, authToken: 'tok-abc' }, home)
    savePrivateConfig({ maxRecallCount: 7 }, home)
    const cfgPath = path.join(home, 'config.json')
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
    expect(parsed.serverPort).toBe(4999)
    expect(parsed.authToken).toBe('tok-abc')
    expect(parsed.maxRecallCount).toBe(7)
    if (process.platform !== 'win32') {
      expect(fs.statSync(cfgPath).mode & 0o777).toBe(0o600)
    }
  })
})

describe('v3 scope resolver', () => {
  it('returns global when cwd is empty', () => {
    const cfg = loadConfig({ homeDir: makeTempDir('tlmem-v3-s1-') })
    expect(resolveBank('', cfg)).toEqual({
      bankId: 'global',
      repoKey: 'global',
      workspaceId: null,
      isGit: false,
    })
    expect(resolveBank('   ', cfg)).toEqual({
      bankId: 'global',
      repoKey: 'global',
      workspaceId: null,
      isGit: false,
    })
  })

  it('matches mapPathToBank using longest boundary-safe prefix', () => {
    const bankMap = {
      'D:\\Code': 'code-root',
      'D:/Code/my-dsh-plugins': 'dsh-plugins',
      'D:/Code/my-dsh-plugins-extra': 'extra-plugins',
    }
    expect(mapPathToBank('D:\\Code\\other\\proj', bankMap)).toBe('code-root')
    expect(mapPathToBank('d:/code/my-dsh-plugins/packages/tlmemory', bankMap)).toBe('dsh-plugins')
    expect(mapPathToBank('D:/Code/my-dsh-plugins-extra/src', bankMap)).toBe('extra-plugins')
    expect(mapPathToBank('D:/Code2/foo', bankMap)).toBeNull()

    const cfg = loadConfig({ homeDir: makeTempDir('tlmem-v3-s2-') })
    cfg.bankMap = bankMap
    const missingDir = path.join(makeTempDir('tlmem-v3-miss-'), 'deleted-sub')
    const resolved = resolveBank(missingDir, cfg)
    expect(resolved.isGit).toBe(false)
    expect(resolved.repoKey).toBe(projectScopeOf(missingDir))
    expect(resolved.bankId).toBe(projectScopeOf(missingDir))

    cfg.bankMap = { [path.dirname(missingDir)]: 'mapped-parent' }
    expect(resolveBank(missingDir, cfg).bankId).toBe('mapped-parent')
  })

  it('resolves linked git worktree to the same repo:<12-hex> as its main checkout', () => {
    const parent = makeTempDir('tlmem-v3-git-')
    const mainDir = path.join(parent, 'main')
    const wtDir = path.join(parent, 'wt')
    fs.mkdirSync(mainDir, { recursive: true })
    runGit(mainDir, ['init'])
    runGit(mainDir, ['config', 'user.email', 'test@example.com'])
    runGit(mainDir, ['config', 'user.name', 'Test User'])
    fs.writeFileSync(path.join(mainDir, 'README.md'), 'hello\n', 'utf8')
    runGit(mainDir, ['add', 'README.md'])
    runGit(mainDir, ['commit', '-m', 'init'])
    runGit(mainDir, ['worktree', 'add', '-b', 'wt-branch', wtDir])

    const cfg = loadConfig({ homeDir: makeTempDir('tlmem-v3-s3-') })
    const mainBank = resolveBank(mainDir, cfg)
    const wtBank = resolveBank(wtDir, cfg)
    expect(mainBank.isGit).toBe(true)
    expect(wtBank.isGit).toBe(true)
    expect(mainBank.repoKey).toMatch(/^repo:[a-f0-9]{12}$/)
    expect(mainBank.repoKey).toBe(projectScopeOf(mainDir))
    expect(wtBank.repoKey).toBe(mainBank.repoKey)
    expect(wtBank.bankId).toBe(mainBank.bankId)

    // Non-git existing directory returns null from resolveGitCommonRoot
    const plainDir = makeTempDir('tlmem-v3-plain-')
    expect(resolveGitCommonRoot(plainDir)).toBeNull()
  }, 15000)

  it('marks probeFailed when git probe fails unexpectedly', () => {
    const dir = makeTempDir('tlmem-v3-probe-err-')
    const cfg = loadConfig({ homeDir: makeTempDir('tlmem-v3-probe-home-') })
    const timeoutErr = Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })
    mockGitFailure.error = timeoutErr
    expect(resolveGitCommonRoot(dir)).toBe('probe_error')

    mockGitFailure.error = timeoutErr
    const resolved = resolveBank(dir, cfg)
    expect(resolved.isGit).toBe(false)
    expect(resolved.probeFailed).toBe(true)
    expect(resolved.repoKey).toBe(projectScopeOf(dir))
    expect(resolved.bankId).toBe(projectScopeOf(dir))
  })

  it('returns work policy with read-only persona and excluded rp/lore for antigravity and codex', () => {
    for (const harness of ['antigravity', 'codex']) {
      expect(defaultPolicyForHarness(harness)).toEqual({
        readFamilies: ['work'],
        writeFamily: 'work',
        partitions: ['work', 'core'],
        includePersonaChatReadOnly: true,
        excludeRpLore: true,
      })
    }
  })

  it('buildSyntheticPath sanitizes segments against SEGMENT_WHITELIST and returns /work/.../', () => {
    const built = buildSyntheticPath('work', 'DSH/插件:治理', 'work_fact')
    expect(built.startsWith('/work/')).toBe(true)
    expect(built.endsWith('/')).toBe(true)
    const parts = built.split('/').filter(Boolean)
    expect(parts.length).toBe(3)
    for (const part of parts) {
      expect(part.replace(SEGMENT_WHITELIST, '')).toBe(part)
    }
    expect(built).toContain('DSH插件治理')
    expect(built).toContain('work_fact')
  })

  it('disambiguateName appends sanitized shortId', () => {
    const name = disambiguateName('构建:规则', 'abcdef123456')
    expect(name).toBe('构建规则-abcdef12')
    expect(name.replace(SEGMENT_WHITELIST, '')).toBe(name)
  })
})
