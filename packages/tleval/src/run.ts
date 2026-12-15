// packages/tleval/src/run.ts
//
// 子进程执行层：**显式解析**要跑的可执行文件，不留「在 Electron 里 spawn 到自己」的坑。
//
// 计划书 §9 的风险条目写得很直白：桌面宿主里的 `process.execPath` 是 DSH 自己的
// electron.exe，拿它去跑 CLI 会自举。所以这里一律走「先找 node，再找 dsh 的 bin.js」：
//
//   dsh.cmd 在 PATH 里 → 同目录的 node.exe + <dir>/node_modules/@deepseek-ai/dsh/lib/bin.js
//
// 找不到 bin.js 时退回直接跑 dsh（Windows 上必须 shell:true —— Node ≥ 18.20 起
// 不带 shell spawn .cmd/.bat 会 EINVAL）。两条路都记录在 `via` 里，出问题能一眼看出走了哪条。

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

export interface CommandSpec {
  command: string
  args: string[]
  /** 解析路径说明（'env-override' | 'node+bin.js' | 'shell-dsh'），只用于日志 */
  via: string
  /** 是否需要 shell（Windows 上的 .cmd/.bat 兜底路径） */
  shell?: boolean
}

export interface RunOptions {
  env?: NodeJS.ProcessEnv
  cwd?: string
  timeoutMs?: number
}

export interface RunResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  /** spawn → 首字节毫秒；无输出时等价于总耗时 */
  firstByteMs: number | null
  ms: number
  /** spawn 本身失败（ENOENT 等）时的错误文本；此时 exitCode 为 null */
  spawnError: string | null
  /** 是否被我们主动杀掉（超时） */
  killed: boolean
}

export type RunFn = (spec: CommandSpec, options?: RunOptions) => Promise<RunResult>

const DSH_BIN_RELATIVE = join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')

function pathEntries(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATH ?? env.Path ?? ''
  return raw.split(delimiter).filter((entry) => entry.trim().length > 0)
}

function firstExisting(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * 解析 `dsh` 的启动方式。
 *
 * 顺序：
 *   1. `TLEVAL_DSH_BIN` —— 显式覆盖，测试与非常规安装用；
 *   2. `<PATH 里的 dsh 目录>/node_modules/@deepseek-ai/dsh/lib/bin.js` + 同目录 node.exe；
 *   3. 直接 `dsh`（Windows 上带 shell）。
 */
export function resolveDshCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): CommandSpec {
  const override = env.TLEVAL_DSH_BIN?.trim()
  if (override && override.length > 0) {
    return { command: override, args: [], via: 'env-override' }
  }

  const exts = platform === 'win32' ? ['', '.cmd', '.bat', '.exe'] : ['']
  const dshCandidates: string[] = []
  for (const dir of pathEntries(env)) {
    for (const ext of exts) {
      dshCandidates.push(join(dir, `dsh${ext}`))
    }
  }

  for (const dir of pathEntries(env)) {
    const binJs = join(dir, DSH_BIN_RELATIVE)
    if (!existsSync(binJs)) continue
    const nodeBin = firstExisting([
      env.TLEVAL_NODE_BIN?.trim() ?? '',
      join(dir, platform === 'win32' ? 'node.exe' : 'node'),
    ].filter((value) => value.length > 0))
    if (nodeBin) return { command: nodeBin, args: [binJs], via: 'node+bin.js' }
  }

  const dshPath = firstExisting(dshCandidates)
  if (dshPath) {
    const needsShell = platform === 'win32' && !dshPath.toLowerCase().endsWith('.exe')
    return { command: dshPath, args: [], via: 'shell-dsh', shell: needsShell }
  }

  return {
    command: 'dsh',
    args: [],
    via: 'shell-dsh',
    shell: platform === 'win32',
  }
}

/** 杀掉整棵进程树（Windows 先 taskkill /T，失败再 process.kill） */
export function killTree(pid: number | undefined, child?: ChildProcess): void {
  if (!pid) {
    try {
      child?.kill('SIGKILL')
    } catch {
      /* 已经结束 */
    }
    return
  }
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {
      /* taskkill 不存在时退回下面 */
    }
  }
  try {
    // detached + 负 pid = 杀整个进程组（POSIX）
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      child?.kill('SIGKILL')
    } catch {
      /* 已经结束 */
    }
  }
}

/** 执行一条命令，收集 stdout/stderr 与首字节时间 */
export function runCommand(spec: CommandSpec, options: RunOptions = {}): Promise<RunResult> {
  const started = Date.now()
  const timeoutMs = options.timeoutMs ?? 20_000

  return new Promise<RunResult>((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(spec.command, spec.args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        windowsHide: true,
        shell: spec.shell === true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX 下建新进程组，超时才能整组杀掉（Windows 走 taskkill /T）
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        firstByteMs: null,
        ms: Date.now() - started,
        spawnError: error instanceof Error ? error.message : String(error),
        killed: false,
      })
      return
    }

    let stdout = ''
    let stderr = ''
    let firstByteMs: number | null = null
    let timedOut = false
    let settled = false

    const timer = setTimeout(() => {
      timedOut = true
      killTree(child.pid, child)
    }, timeoutMs)

    // 首字节时间只在**第一次**收到任何输出时记一次：它是 L1 里「宿主起来了没」的
    // 早期信号（比总耗时更能区分「启动慢」与「请求慢」）。
    const markFirstByte = (): void => {
      if (firstByteMs === null) firstByteMs = Date.now() - started
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      markFirstByte()
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      markFirstByte()
      stderr += chunk.toString('utf8')
    })

    const settle = (exitCode: number | null, spawnError: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        firstByteMs: firstByteMs ?? Date.now() - started,
        ms: Date.now() - started,
        spawnError,
        killed: timedOut,
      })
    }

    child.on('error', (error) => settle(null, error.message))
    child.on('close', (code) => settle(code, null))
  })
}

/** 默认执行器（测试里替换成假实现，不去真的 spawn） */
export const defaultRun: RunFn = runCommand
