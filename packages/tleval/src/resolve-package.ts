// packages/tleval/src/resolve-package.ts
//
// 把一个包名解析成本地目录。
//
// 为什么不用 `import.meta.resolve` / `createRequire().resolve`：它们只能解析到
// **能被当前进程 import 的入口**，而体检要在「装之前」跑——很多候选包根本没有
// 构建产物，`resolve` 会直接失败，于是「没构建」被误报成「包不存在」。
// 这里只认 package.json 的 name 字段，与产物状态无关。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { PackageInfo } from './types.js'

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function stringField(source: Record<string, unknown> | null, key: string): string | null {
  const value = source?.[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** 读一个目录的 package.json，产出包元信息（不校验产物） */
export function readPackageInfo(dir: string): PackageInfo | null {
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) return null
  const manifest = readJson(manifestPath)
  const name = stringField(manifest, 'name')
  if (!name) return null

  const bundle = (manifest?.dsh as { bundle?: { patch?: unknown } } | undefined)?.bundle
  const patchRelative = bundle && typeof bundle.patch === 'string' ? bundle.patch : null
  const patchCandidate = patchRelative ? resolve(dir, patchRelative) : join(dir, 'cordis.patch.yml')
  const hasTestsScript = typeof (manifest?.scripts as Record<string, unknown> | undefined)?.test === 'string'

  // 注意：这里**不判断**「这个包是不是 UI 型」。实测 tlsearch 与 tlcost 的 exports
  // 都含 `./client`、都有 web/ 目录，静态结构分不开「工具包」和「面板包」；
  // 0 工具要不要扣分只能靠证据（上次体检有没有工具），见 score.ts 的 noToolsRegression。

  return {
    name,
    version: stringField(manifest, 'version'),
    dir,
    patchPath: existsSync(patchCandidate) ? patchCandidate : null,
    mainEntry: stringField(manifest, 'main') ?? stringField(manifest, 'module'),
    hasTests: hasTestsScript || existsSync(join(dir, 'test')) || existsSync(join(dir, 'tests')) || existsSync(join(dir, '__tests__')),
    private: manifest?.private === true,
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function dshHomeDir(): string {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  return join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh')
}

function stringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, spec] of Object.entries(value as Record<string, unknown>)) {
    if (typeof spec === 'string') out[key] = spec
  }
  return out
}

/**
 * 从 DSH 的 profile 登记表里找包。
 *
 * 为什么需要这一层：宿主（Electron 主进程）里 `process.cwd()` 不是会话工作目录，
 * 于是「仓库里的 packages/*」这条线索断了。但 profile 的 `package.json` 里通常留着
 * `"dsh-plugin-x": "file:D:/Code/.../packages/x"` 这样的本地依赖——那是宿主自己用来
 * 装插件的真地址，比 cwd 可靠得多。
 *
 * 两轮查找，顺序有意义：
 *   1. 先找 `file:` / `link:` 指向的**开发目录**——体检的目的是「装之前先看」，
 *      量仓库里正在改的那份才有意义；
 *   2. 再退到 `<profile>/node_modules/<pkg>`——那是已经装好的副本（npm 版本号依赖
 *      就只有这一份）。
 * 同一个包在多 profile 里都有时，优先 `dsh.profile.bundles` 点了名的那个 profile。
 */
function resolveFromProfiles(pkg: string, home: string): PackageInfo | null {
  const profilesRoot = join(home, 'profiles')
  if (!isDir(profilesRoot)) return null

  let entries: string[] = []
  try {
    entries = readdirSync(profilesRoot)
  } catch {
    return null
  }

  const profileDirs = entries.map((entry) => join(profilesRoot, entry)).filter((dir) => isDir(dir))

  /** 这个 profile 是否真的在用它（bundles 里点了名） */
  const listedIn = (profileDir: string): boolean => {
    const manifest = readJson(join(profileDir, 'package.json'))
    const bundles = (manifest?.dsh as { profile?: { bundles?: unknown } } | undefined)?.profile?.bundles
    return Array.isArray(bundles) && bundles.includes(pkg)
  }

  const ordered = [...profileDirs].sort((a, b) => Number(listedIn(b)) - Number(listedIn(a)))

  // 第一轮：开发目录（file: / link:）
  for (const profileDir of ordered) {
    const manifest = readJson(join(profileDir, 'package.json'))
    const specs = {
      ...stringMap(manifest?.dependencies),
      ...stringMap(manifest?.devDependencies),
    }
    const spec = specs[pkg]
    if (!spec) continue
    if (!spec.startsWith('file:') && !spec.startsWith('link:')) continue
    const raw = spec.slice(5)
    // 一律过一遍 resolve：`file:D:/x/y` 这种正斜杠写法在 Windows 上要归一成反斜杠，
    // 否则同一路径会产出两种字符串，dir 相等比较与去重都会失准。
    // resolve 也顺带处理相对写法：file:../packages/x 会相对 profile 目录展开。
    const info = readPackageInfo(resolve(profileDir, raw))
    if (info && info.name === pkg) return info
  }

  // 第二轮：已装好的副本
  for (const profileDir of ordered) {
    const info = readPackageInfo(join(profileDir, 'node_modules', pkg))
    if (info && info.name === pkg) return info
  }

  return null
}

/**
 * 解析包名 → 目录。
 *
 * 查找顺序（命中即返回，全部只读）：
 *   1. `pkgDir` 显式指定；
 *   2. `pkg` 本身是路径（含分隔符或绝对路径）→ 当作目录；
 *   3. 从 cwd 逐级向上：`<dir>/node_modules/<pkg>`；
 *   4. 同一级：`<dir>/packages/<任意子目录>` 里 name 命中的仓库（monorepo 常见形态）；
 *   5. cwd 自身；
 *   6. `<DSH_HOME>/profiles/*` 的 `file:`/`link:` 本地依赖与 `node_modules`（宿主里 cwd 不可靠时的兜底）。
 */
export function resolvePackage(
  pkg: string,
  options: { cwd?: string; pkgDir?: string; home?: string } = {},
): PackageInfo | null {
  if (options.pkgDir) {
    const info = readPackageInfo(resolve(options.pkgDir))
    if (info) return info
  }

  if (isAbsolute(pkg) || pkg.includes('/') || pkg.includes('\\')) {
    const direct = readPackageInfo(resolve(options.cwd ?? process.cwd(), pkg))
    if (direct) return direct
  }

  let dir = resolve(options.cwd ?? process.cwd())
  const seen = new Set<string>()

  for (let depth = 0; depth < 12; depth += 1) {
    if (seen.has(dir)) break
    seen.add(dir)

    const installed = join(dir, 'node_modules', pkg)
    if (isDir(installed)) {
      const info = readPackageInfo(installed)
      if (info && info.name === pkg) return info
      if (info) return info
    }

    const workspaceRoot = join(dir, 'packages')
    if (isDir(workspaceRoot)) {
      let children: string[] = []
      try {
        children = readdirSync(workspaceRoot)
      } catch {
        children = []
      }
      for (const child of children) {
        const candidate = join(workspaceRoot, child)
        if (!isDir(candidate)) continue
        const info = readPackageInfo(candidate)
        if (info && info.name === pkg) return info
      }
    }

    const self = readPackageInfo(dir)
    if (self && self.name === pkg) return self

    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  return resolveFromProfiles(pkg, options.home ?? dshHomeDir())
}
