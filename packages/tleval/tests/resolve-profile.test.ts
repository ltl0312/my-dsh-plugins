// 宿主里的包解析：process.cwd() 不是会话工作目录，靠 profile 的 file: 依赖兜底。
//
// 这条路径是真实事故的产物：桌面宿主里 `tleval_run dsh-plugin-tlsearch` 报
// package-missing，因为宿主进程的 cwd 是 profile 目录而不是仓库根。但 profile 的
// package.json 里就写着 `"dsh-plugin-tlsearch": "file:D:/Code/.../packages/tlsearch"`。

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolvePackage, readPackageInfo } from '../src/resolve-package.js'

const temps: string[] = []

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tleval-resolve-'))
  temps.push(dir)
  return dir
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
}

function makePackage(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true })
  writeJson(join(dir, 'package.json'), { name, version: '1.2.3', main: 'index.js' })
  return dir
}

function makeProfileHome(home: string, profile: string, manifest: unknown): string {
  const profileDir = join(home, 'profiles', profile)
  mkdirSync(profileDir, { recursive: true })
  writeJson(join(profileDir, 'package.json'), manifest)
  return profileDir
}

afterEach(() => {
  temps.length = 0
})

describe('resolvePackage：从 profile 登记里找包', () => {
  it('cwd 里找不到时，按 profile 的 file: 依赖解析（相对路径）', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const pkgDir = makePackage(join(root, 'repo', 'packages', 'ghost'), 'dsh-plugin-ghost')
    makeProfileHome(home, 'desktop', {
      dependencies: { 'dsh-plugin-ghost': `file:${pkgDir.replace(/\\/g, '/')}` },
    })

    const emptyCwd = join(root, 'elsewhere')
    mkdirSync(emptyCwd, { recursive: true })

    const info = resolvePackage('dsh-plugin-ghost', { cwd: emptyCwd, home })
    expect(info).not.toBeNull()
    expect(info?.name).toBe('dsh-plugin-ghost')
    expect(info?.version).toBe('1.2.3')
    expect(info?.dir).toBe(pkgDir)
  })

  it('profile 的 file: 项指向的目录 name 不匹配时不冒充命中', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const other = makePackage(join(root, 'repo', 'packages', 'other'), 'dsh-plugin-other')
    makeProfileHome(home, 'desktop', {
      dependencies: { 'dsh-plugin-ghost': `file:${other.replace(/\\/g, '/')}` },
    })
    const emptyCwd = join(root, 'elsewhere')
    mkdirSync(emptyCwd, { recursive: true })

    expect(resolvePackage('dsh-plugin-ghost', { cwd: emptyCwd, home })).toBeNull()
  })

  it('profile 的 node_modules 里有就直接用它', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const profileDir = makeProfileHome(home, 'desktop', { dependencies: {} })
    const installed = makePackage(join(profileDir, 'node_modules', 'dsh-plugin-installed'), 'dsh-plugin-installed')
    const emptyCwd = join(root, 'elsewhere')
    mkdirSync(emptyCwd, { recursive: true })

    const info = resolvePackage('dsh-plugin-installed', { cwd: emptyCwd, home })
    expect(info?.dir).toBe(installed)
  })

  it('devDependencies 里的 file: 也算登记', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const pkgDir = makePackage(join(root, 'repo', 'packages', 'dev'), 'dsh-plugin-dev')
    makeProfileHome(home, 'desktop', {
      devDependencies: { 'dsh-plugin-dev': `file:${pkgDir.replace(/\\/g, '/')}` },
    })
    const emptyCwd = join(root, 'elsewhere')
    mkdirSync(emptyCwd, { recursive: true })

    expect(resolvePackage('dsh-plugin-dev', { cwd: emptyCwd, home })?.dir).toBe(pkgDir)
  })

  it('npm 版本号依赖不会被当成目录（不是本地包）', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    makeProfileHome(home, 'desktop', { dependencies: { 'dsh-plugin-npm': '^1.0.0' } })
    const emptyCwd = join(root, 'elsewhere')
    mkdirSync(emptyCwd, { recursive: true })

    expect(resolvePackage('dsh-plugin-npm', { cwd: emptyCwd, home })).toBeNull()
  })

  it('开发目录优先于已装好的副本（体检要量正在改的那份）', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const devDir = makePackage(join(root, 'repo', 'packages', 'both'), 'dsh-plugin-both')
    const profileDir = makeProfileHome(home, 'desktop', {
      dependencies: { 'dsh-plugin-both': `file:${devDir.replace(/\\/g, '/')}` },
    })
    makePackage(join(profileDir, 'node_modules', 'dsh-plugin-both'), 'dsh-plugin-both')
    const emptyCwd = join(root, 'elsewhere')
    mkdirSync(emptyCwd, { recursive: true })

    expect(resolvePackage('dsh-plugin-both', { cwd: emptyCwd, home })?.dir).toBe(devDir)
  })

  it('profile 目录不存在时安静返回 null，不抛', () => {
    const root = tempRoot()
    const emptyCwd = join(root, 'elsewhere')
    mkdirSync(emptyCwd, { recursive: true })

    expect(resolvePackage('dsh-plugin-ghost', { cwd: emptyCwd, home: join(root, 'no-home') })).toBeNull()
  })
})

describe('readPackageInfo：不做 UI 型猜测', () => {
  it('有 ./client 与 web/ 的包，也只是普通包信息（结构分不开面板包和工具包）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tleval-ui-'))
    writeJson(join(dir, 'package.json'), {
      name: 'dsh-plugin-ui',
      version: '1.0.0',
      main: './dist/index.js',
      exports: { '.': './dist/index.js', './client': './web/client.js' },
    })
    mkdirSync(join(dir, 'web'), { recursive: true })
    const info = readPackageInfo(dir)
    expect(info?.name).toBe('dsh-plugin-ui')
    expect(info?.mainEntry).toBe('./dist/index.js')
    expect(Object.keys(info ?? {})).not.toContain('uiOnly')
  })
})
