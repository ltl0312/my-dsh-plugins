// packages/tleval/src/probe-dump.ts
//
// L0 静态探针：`dsh --profile <tmp> --patch <pkg>/cordis.patch.yml --dump-config`
//
// 只看一件事——**宿主能不能把这层 patch 合进组合树，以及合进去之后那个插件在不在**。
// 不挂载、不联网、不消耗请求，所以它是默认层。
//
// 已知边界（必须记住，否则会高估 L0 的结论）：`--dump-config` **不做模块解析**。
// 一个 `dist` 根本不存在、或者名字写错的包，L0 也能「成功合并」。这就是为什么
// L1 存在，也是为什么 L0-only 的卡片必须标 l1=skipped。

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { defaultRun, resolveDshCommand, type CommandSpec, type RunFn } from './run.js'
import type { Sandbox } from './sandbox.js'
import type { Violation } from './types.js'

/** 组合树里的一条装载项（`- id: x` + `name: y`） */
export interface ComposedEntry {
  id: string
  name: string
  disabled: boolean
  /** 来自哪一层：`# == <source>` 注释 */
  source: string | null
}

export interface DumpProbeOptions {
  sandbox: Sandbox
  pkgName: string
  pkgDir: string
  timeoutMs?: number
  run?: RunFn
  dsh?: CommandSpec
}

export interface DumpProbeResult {
  ok: boolean
  ms: number
  entries: ComposedEntry[]
  plugin: ComposedEntry | null
  violations: Violation[]
  stderrTail: string
  /** 实际走的启动方式，出错时能一眼看出是不是 spawn 解析的问题 */
  command: string
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

/**
 * 解析 `--dump-config` 的文本输出。
 *
 * 输出是**逐行的 YAML**，但它含 `!!js` 自定义标签与嵌套 config，用通用 YAML
 * 解析器反而要处理标签（还要引入依赖）。这里只需要 id / name / disabled 三样，
 * 行解析比全量解析更稳：宿主改缩进、加注释都不会崩。
 */
export function parseComposedTree(text: string): ComposedEntry[] {
  const entries: ComposedEntry[] = []
  let source: string | null = null
  let current: ComposedEntry | null = null

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '')
    if (line.startsWith('# ==')) {
      source = line.slice(4).trim()
      current = null
      continue
    }
    if (line.trim().startsWith('#')) continue

    const idMatch = /^- id:\s*(.+)$/.exec(line)
    if (idMatch) {
      current = { id: unquote(idMatch[1]), name: '', disabled: false, source }
      entries.push(current)
      continue
    }
    if (!current) continue

    const nameMatch = /^ {2}name:\s*(.+)$/.exec(line)
    if (nameMatch && current.name.length === 0) {
      current.name = unquote(nameMatch[1])
      continue
    }
    if (/^ {2}disabled:\s*true\s*$/.test(line)) current.disabled = true
  }

  return entries
}

/** 在组合树里找被体检的插件：名字或 id 命中包名，优先取来自 patch 层的那条 */
export function findPluginEntry(
  entries: readonly ComposedEntry[],
  pkgName: string,
): ComposedEntry | null {
  const hits = entries.filter((entry) => entry.name === pkgName || entry.id === pkgName)
  if (hits.length === 0) return null
  const fromPatch = hits.find((entry) => (entry.source ?? '').toLowerCase().endsWith('cordis.patch.yml'))
  return fromPatch ?? hits[0] ?? null
}

function tail(text: string, max = 600): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max)}`
}

/** 跑一次 L0 */
export async function probeDump(options: DumpProbeOptions): Promise<DumpProbeResult> {
  const run = options.run ?? defaultRun
  const dsh = options.dsh ?? resolveDshCommand()
  const patchPath = join(options.pkgDir, 'cordis.patch.yml')

  if (!existsSync(patchPath)) {
    return {
      ok: false,
      ms: 0,
      entries: [],
      plugin: null,
      stderrTail: '',
      command: `${dsh.command} ${dsh.args.join(' ')} (${dsh.via})`.trim(),
      violations: [
        {
          kind: 'patch-missing',
          layer: 'l0',
          reason: '包内没有 cordis.patch.yml，宿主不会把它当成 bundle——要么不是插件包，要么 dsh.bundle.patch 指向了别的文件',
          detail: patchPath,
          penalty: 0,
        },
      ],
    }
  }

  const spec: CommandSpec = {
    ...dsh,
    args: [...dsh.args, '--profile', options.sandbox.profileName, '--patch', patchPath, '--dump-config'],
  }

  const result = await run(spec, {
    env: { ...process.env, DSH_HOME: options.sandbox.home },
    cwd: options.sandbox.root,
    timeoutMs: options.timeoutMs ?? 20_000,
  })

  const command = `${spec.command} ${spec.args.join(' ')} (${spec.via})`
  const stderrTail = tail(result.stderr)

  if (result.spawnError) {
    return {
      ok: false,
      ms: result.ms,
      entries: [],
      plugin: null,
      stderrTail: `${result.spawnError}`,
      command,
      violations: [
        {
          kind: 'internal',
          layer: 'l0',
          reason: `无法启动 dsh（${spec.via}）：${result.spawnError}。检查 TLEVAL_DSH_BIN 或 PATH`,
          detail: command,
          penalty: 0,
        },
      ],
    }
  }

  if (result.timedOut) {
    return {
      ok: false,
      ms: result.ms,
      entries: [],
      plugin: null,
      stderrTail,
      command,
      violations: [
        {
          kind: 'timeout',
          layer: 'l0',
          reason: `dump-config 超过 ${Math.round((options.timeoutMs ?? 20_000) / 1000)}s 未结束，已杀进程树`,
          detail: stderrTail,
          penalty: 0,
        },
      ],
    }
  }

  const entries = parseComposedTree(result.stdout)

  if (result.exitCode !== 0) {
    const looksLikePatchError = /yaml|patch|flow|unexpected|duplicate|invalid|parse/i.test(result.stderr)
    return {
      ok: false,
      ms: result.ms,
      entries,
      plugin: null,
      stderrTail,
      command,
      violations: [
        {
          kind: looksLikePatchError ? 'patch-parse' : 'boot-failed',
          layer: 'l0',
          reason: looksLikePatchError
            ? 'cordis.patch.yml 无法被宿主合并（YAML 语法或补丁结构有误）'
            : `dump-config 以退出码 ${result.exitCode} 结束`,
          detail: stderrTail,
          penalty: 0,
        },
      ],
    }
  }

  const plugin = findPluginEntry(entries, options.pkgName)
  if (!plugin) {
    return {
      ok: false,
      ms: result.ms,
      entries,
      plugin: null,
      stderrTail,
      command,
      violations: [
        {
          kind: 'not-mounted',
          layer: 'l0',
          reason: `patch 合并成功，但组合树里没有 ${options.pkgName}——patch 里的 name 与包名不一致，或被 disabled 掉了`,
          detail: `entries=${entries.length}`,
          penalty: 0,
        },
      ],
    }
  }

  return { ok: true, ms: result.ms, entries, plugin, violations: [], stderrTail, command }
}
