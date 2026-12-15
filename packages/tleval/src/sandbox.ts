// packages/tleval/src/sandbox.ts
//
// 一次性体检沙箱。
//
// 隔离原语只有一条：`DSH_HOME` 指向临时目录。`dsh --help` 明确 `--profile <name>`
// 解析到 `$DSH_HOME/profiles`，所以把 DSH_HOME 指到 %TEMP%/tleval-xxxx，被体检的
// 插件就跑在一个全新的用户目录里：没有用户的会话、没有用户的插件栈、没有用户的
// settings。退出时整目录删除。
//
// 三条纪律（计划书 §5）：
//   1. **绝不写用户的 ~/.dsh**。唯一读取是 `--live` 时把 settings.yaml 与
//      .credentials.yaml **复制一份**进沙箱（否则沙箱里没有模型凭据，L1 连一次
//      真实请求都发不出去）——只读源文件，写的是临时目录；
//   2. 清理是 `finally` + `process.on('exit')` 双保险，任何异常路径都不留垃圾；
//   3. Windows 上删除会撞 EBUSY/EPERM，清理带 maxRetries 且失败只记录不抛。

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'

/** 沙箱里由宿主自己维护、绝不算作「插件写入」的顶层名 */
export const HOST_MANAGED_TOP_LEVEL: readonly string[] = [
  'sessions',
  'profiles',
  'cache',
  'logs',
  'attachments',
  'backups',
  'change-ledger',
  'storages',
  'node_modules',
  'tleval',
  'pet.json',
  'settings.yaml',
  'settings.yaml.imported',
  '.credentials.yaml',
  '.anonymous-user-id',
  '.dsh-usage-ledger.json',
  '.dsh-usage-stats.json',
  '.dsh-usage-reconcile.json',
  '.dshp-usage.json',
  'dsh-web-settings-legacy-import.json',
]

export interface SandboxOptions {
  /** 目录前缀标签，便于在 %TEMP% 里认人 */
  label?: string
  /** profile 名（缺省 'probe'） */
  profileName?: string
  /** profile 的 bundle 列表；L0 只用 base，L1 用 base + headless */
  bundles?: readonly string[]
}

/** 沙箱已被 cleanup 的根目录（进程退出时清理失败会留在这里，供 CLI 报出） */
const LIVE_ROOTS = new Set<string>()
let exitHookInstalled = false

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on('exit', () => {
    for (const root of LIVE_ROOTS) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 })
      } catch {
        /* 进程都要退了，尽力而为 */
      }
    }
    LIVE_ROOTS.clear()
  })
}

export class Sandbox {
  readonly root: string
  readonly home: string
  readonly profileName: string
  readonly profileDir: string
  private cleaned = false

  private constructor(root: string, profileName: string) {
    this.root = root
    this.home = root
    this.profileName = profileName
    this.profileDir = join(root, 'profiles', profileName)
  }

  /** 建一个空沙箱：%TEMP%/tleval-<label>-xxxxxx */
  static create(options: SandboxOptions = {}): Sandbox {
    installExitHook()
    const label = (options.label ?? 'run').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 24)
    const root = mkdtempSync(join(tmpdir(), `tleval-${label}-`))
    const profileName = options.profileName ?? 'probe'
    const sandbox = new Sandbox(root, profileName)

    mkdirSync(sandbox.profileDir, { recursive: true })
    writeFileSync(
      join(sandbox.profileDir, 'cordis.yml'),
      '# dsh profile root — 组合树来自 bundles 与 cordis.patch.yml\n[]\n',
      'utf8',
    )
    writeFileSync(join(sandbox.profileDir, 'cordis.patch.yml'), '[]\n', 'utf8')
    sandbox.writeProfileBundles(options.bundles ?? ['@deepseek-ai/dsh-base'])

    LIVE_ROOTS.add(root)
    return sandbox
  }

  /** 写 profile 的 package.json（bundles 决定组合树的底子） */
  writeProfileBundles(bundles: readonly string[]): void {
    const manifest = {
      name: `dsh-profile-${this.profileName}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [...bundles] } },
    }
    writeFileSync(join(this.profileDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    writeFileSync(
      join(this.profileDir, 'pnpm-workspace.yaml'),
      'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n',
      'utf8',
    )
  }

  /**
   * 把被体检的包「装」进 profile：junction（Windows 目录联接，无需管理员）。
   *
   * 为什么必须这一步：profile 里没有 node_modules 时，宿主拿到 patch 里的
   * `name: dsh-plugin-x` 会 `failed to import`——而 `--dump-config` 照样成功。
   * 也就是说**只做 L0 会漏掉「装不上」这个最致命的结论**，这正是 L1 存在的理由。
   */
  linkPackage(pkgName: string, targetDir: string): string {
    const nodeModules = join(this.profileDir, 'node_modules')
    mkdirSync(nodeModules, { recursive: true })
    const linkPath = join(nodeModules, pkgName)
    if (existsSync(linkPath)) rmSync(linkPath, { recursive: true, force: true })
    symlinkSync(targetDir, linkPath, 'junction')
    return linkPath
  }

  /**
   * 复制用户的两份状态进沙箱（**只读源**）。
   *
   * - `settings.yaml`：模型 provider / agent-default-model 都在这里，缺了它 L1
   *   连「用哪个模型」都不知道；
   * - `.credentials.yaml`：凭据存储，缺了它 L1 必然 MISSING_CREDENTIAL。
   *
   * 返回实际复制成功的文件名，便于卡片里写明「用了你的凭据」。
   */
  copyUserState(sourceHome: string): string[] {
    const copied: string[] = []
    for (const name of ['settings.yaml', '.credentials.yaml']) {
      const from = join(sourceHome, name)
      if (!existsSync(from)) continue
      copyFileSync(from, join(this.root, name))
      copied.push(name)
    }
    return copied
  }

  /** 写 profile 的 patch 层（缺省留空数组） */
  writeProfilePatch(text: string): void {
    writeFileSync(join(this.profileDir, 'cordis.patch.yml'), text, 'utf8')
  }

  /** 快照：相对路径 → 字节数，用于 L1 前后的写入 diff */
  snapshot(excludes: readonly string[] = HOST_MANAGED_TOP_LEVEL): Map<string, number> {
    const files = new Map<string, number>()
    const skip = new Set(excludes)
    const walk = (dir: string): void => {
      let entries: string[]
      try {
        entries = readdirSync(dir)
      } catch {
        return
      }
      for (const entry of entries) {
        const full = join(dir, entry)
        const rel = relative(this.root, full).split(sep).join('/')
        const top = rel.split('/')[0] ?? rel
        if (skip.has(top)) continue
        let stat
        try {
          stat = statSync(full)
        } catch {
          continue
        }
        if (stat.isDirectory()) walk(full)
        else if (stat.isFile()) files.set(rel, stat.size)
      }
    }
    walk(this.root)
    return files
  }

  /** 是否存在（沙箱被删后 CLI 还要打印日志，避免抛错） */
  exists(): boolean {
    return !this.cleaned && existsSync(this.root)
  }

  /** 删除整目录（幂等、不抛） */
  cleanup(): void {
    if (this.cleaned) return
    this.cleaned = true
    try {
      rmSync(this.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 })
    } catch {
      /* Windows 上偶发 EBUSY：退出钩子会再试一次 */
    }
    if (!existsSync(this.root)) LIVE_ROOTS.delete(this.root)
  }
}

/** 起沙箱、跑 fn、无论如何清理 */
export async function withSandbox<T>(
  options: SandboxOptions,
  fn: (sandbox: Sandbox) => Promise<T>,
): Promise<T> {
  const sandbox = Sandbox.create(options)
  try {
    return await fn(sandbox)
  } finally {
    sandbox.cleanup()
  }
}

/** 当前仍存在的沙箱根（诊断用） */
export function liveSandboxRoots(): string[] {
  return [...LIVE_ROOTS]
}

/** 读一个沙箱里某个相对路径的文本（不存在返回 null） */
export function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}
