// packages/tlcomfyui/src/comfyui-process.ts
//
// ComfyUI 进程监护：让画布能"开机就有人管"，不必每次手动点 ComfyUI Desktop。
//
// 设计取舍：
//   1. **不 spawn ComfyUI Desktop 的 Electron 外壳**，只拉起后端的 python 入口。
//      Desktop 外壳还带窗口、托盘、更新器，headless 场景全是不需要的副作用；
//      而后端命令行在真机上已经被读出来过（见 discoverLaunchSpec 注释）。
//   2. **轮询 /system_stats 才是"就绪"的唯一判据**。进程起来了不等于端口在听，
//      端口在听了也不等于模型扫描完成（第一张图会因此慢一大截），
//      所以进度按"进程已起 → 端口响应 → 就绪"三段推进。
//   3. 关闭优先"温和信号 → 进程树强杀"。ComfyUI 没有稳定的 /shutdown 端点，
//      所以对外部启动的实例只做友善提示，不硬杀别人的进程。

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createWriteStream, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

import { describeError } from './types.js'

/** 监护状态机 */
export type ComfyPhase = 'stopped' | 'starting' | 'ready' | 'stopping' | 'error'

export interface ComfyState {
  phase: ComfyPhase
  /** 0~1，仅 starting 阶段有意义 */
  progress: number
  /** 人读的一句话，直接显示在画布状态栏 */
  detail: string
  /** 本插件拉起的进程号；外部启动的实例为 null */
  pid: number | null
  /** 进入当前 phase 的时间戳（ms） */
  since: number | null
  error: string | null
  /** 子进程输出落盘位置 */
  logPath: string | null
  /** 解析到的安装目录，便于排障 */
  installPath: string | null
  /** 是否由本插件拉起（只有它才能被 stop 关掉） */
  managed: boolean
}

export interface LaunchSpec {
  command: string
  args: string[]
  cwd: string
  logPath: string
  installPath: string
}

/** Comfy Desktop 写的一份安装清单（这里只声明用到的字段） */
interface InstallationRecord {
  id?: string
  installPath?: string
  launchArgs?: string
}

export interface DiscoverOptions {
  /** 显式指定安装目录（配置项优先） */
  installPath?: string
  /** 覆盖/追加的启动参数 */
  extraArgs?: string[]
  /** Comfy Desktop 的 AppData 目录，默认 %APPDATA%\Comfy Desktop */
  appDataDir?: string
}

/** 拆命令行参数：尊重双引号（Windows 路径里空格很常见） */
export function splitArgs(raw: string): string[] {
  const out: string[] = []
  let current = ''
  let quoted = false
  for (const char of raw) {
    if (char === '"') {
      quoted = !quoted
      continue
    }
    if (!quoted && /\s/.test(char)) {
      if (current.length > 0) {
        out.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (current.length > 0) out.push(current)
  return out
}

function firstExisting(candidates: string[]): string | null {
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      /* 权限异常等一律当作不存在 */
    }
  }
  return null
}

/**
 * 解析启动方式。
 *
 * 真机上 Desktop 拉起的命令行（`Get-CimInstance Win32_Process` 读到的）：
 *   E:\...\ComfyUI-Installs\ComfyUI\ComfyUI\.venv\Scripts\python.exe
 *     -s ComfyUI\main.py --feature-flag show_signin_button=true --enable-assets
 *     --enable-manager --disable-dynamic-vram --lowvram
 *     --extra-model-paths-config "…\instance-model-paths\inst-….yaml"
 *     --input-directory E:\...\ComfyUI-Shared\input --output-directory E:\...\ComfyUI-Shared\output
 *   cwd = E:\...\ComfyUI-Installs\ComfyUI（main.py 在 ComfyUI\main.py）
 *
 * 我们复用同一形状：launchArgs 从 installations.json 读（用户改过 LOW_VRAM 之类会自然带过来），
 * 模型路径/输入输出目录按安装目录的相对位置推出来（存在才加）。
 */
export function discoverLaunchSpec(options: DiscoverOptions = {}): LaunchSpec | null {
  const appDataDir =
    options.appDataDir ?? path.join(process.env.APPDATA ?? path.join(homedir(), 'AppData', 'Roaming'), 'Comfy Desktop')

  let record: InstallationRecord = {}
  try {
    const raw = readFileSync(path.join(appDataDir, 'installations.json'), 'utf8')
    const parsed = JSON.parse(raw) as InstallationRecord[] | InstallationRecord
    record = Array.isArray(parsed) ? (parsed[0] ?? {}) : parsed
  } catch {
    /* 没有 Desktop 清单也能靠显式 installPath 走 */
  }

  const installPath =
    (options.installPath && options.installPath.trim()) || (record.installPath ?? '').trim() || ''
  if (!installPath) return null

  const workDir = installPath
  const python = firstExisting([
    path.join(workDir, 'ComfyUI', '.venv', 'Scripts', 'python.exe'),
    path.join(workDir, 'standalone-env', 'python.exe'),
    path.join(workDir, '.venv', 'Scripts', 'python.exe'),
  ])
  const mainPy = firstExisting([path.join(workDir, 'ComfyUI', 'main.py'), path.join(workDir, 'main.py')])
  if (!python || !mainPy) return null

  const desktopArgs = splitArgs(record.launchArgs ?? '')
  const args = ['-s', path.relative(workDir, mainPy)]

  // 与 Desktop 一致的基础开关；extraArgs 允许从配置里再补（例如换端口）
  if (!desktopArgs.includes('--enable-assets')) args.push('--enable-assets')
  args.push(...desktopArgs)

  const modelPaths = record.id
    ? path.join(appDataDir, 'instance-model-paths', `${record.id}.yaml`)
    : ''
  if (modelPaths && existsSync(modelPaths)) args.push('--extra-model-paths-config', modelPaths)

  // 共享目录：<桌面根>\ComfyUI-Shared（installPath = <桌面根>\ComfyUI-Installs\ComfyUI）
  const sharedRoot = path.join(path.dirname(path.dirname(workDir)), 'ComfyUI-Shared')
  const inputDir = path.join(sharedRoot, 'input')
  const outputDir = path.join(sharedRoot, 'output')
  if (existsSync(inputDir)) args.push('--input-directory', inputDir)
  if (existsSync(outputDir)) args.push('--output-directory', outputDir)

  args.push('--listen', '127.0.0.1')
  for (const extra of options.extraArgs ?? []) args.push(extra)

  return {
    command: python,
    args,
    cwd: workDir,
    logPath: path.join(workDir, 'logs', 'tlcomfyui-spawn.log'),
    installPath,
  }
}

export interface SupervisorOptions {
  baseUrl: string
  spec?: LaunchSpec | null
  /** 单次探测超时 */
  probeTimeoutMs?: number
  /** 判定"就绪"的最长等待 */
  startTimeoutMs?: number
  /** 轮询间隔 */
  pollMs?: number
  onState?: (state: ComfyState) => void
  log?: (message: string) => void
}

function initialState(): ComfyState {
  return {
    phase: 'stopped',
    progress: 0,
    detail: '未启动',
    pid: null,
    since: null,
    error: null,
    logPath: null,
    installPath: null,
    managed: false,
  }
}

export class ComfySupervisor {
  private child: ChildProcess | null = null
  /** 本次启动时日志文件的字节偏移：只看这之后新写的内容，避免命中上一次失败留下的旧行 */
  private logMark = 0
  private state: ComfyState = initialState()
  private readonly options: Required<Pick<SupervisorOptions, 'baseUrl' | 'probeTimeoutMs' | 'startTimeoutMs' | 'pollMs'>> &
    SupervisorOptions

  constructor(options: SupervisorOptions) {
    this.options = {
      probeTimeoutMs: 1500,
      startTimeoutMs: 240_000,
      pollMs: 600,
      ...options,
    }
    this.state.logPath = options.spec?.logPath ?? null
    this.state.installPath = options.spec?.installPath ?? null
  }

  snapshot(): ComfyState {
    return { ...this.state }
  }

  private set(patch: Partial<ComfyState>): ComfyState {
    this.state = { ...this.state, ...patch }
    if (patch.phase && patch.since === undefined) this.state.since = Date.now()
    try {
      this.options.onState?.(this.snapshot())
    } catch {
      /* 回调异常不能影响监护 */
    }
    return this.snapshot()
  }

  /** 只读探测：端口有没有应答 */
  async probe(): Promise<boolean> {
    try {
      const response = await fetch(`${this.options.baseUrl}/system_stats`, {
        signal: AbortSignal.timeout(this.options.probeTimeoutMs),
      })
      return response.ok
    } catch {
      return false
    }
  }

  /** 用一次真实探测校正状态机（例如用户在外部关了 ComfyUI） */
  async refresh(): Promise<ComfyState> {
    if (this.state.phase === 'starting' || this.state.phase === 'stopping') return this.snapshot()
    const alive = await this.probe()
    if (alive) {
      if (this.state.phase !== 'ready') {
        return this.set({ phase: 'ready', progress: 1, detail: '就绪', error: null, since: Date.now() })
      }
      return this.snapshot()
    }
    if (this.state.phase === 'ready') {
      return this.set({ phase: 'stopped', progress: 0, detail: '已停止', pid: null, managed: false })
    }
    return this.snapshot()
  }

  /** 已经在跑就直接返回，否则拉起来并等到真的能出图 */
  async ensure(): Promise<ComfyState> {
    if (this.state.phase === 'starting') return this.waitReady()
    if (await this.probe()) return this.set({ phase: 'ready', progress: 1, detail: '就绪' })
    return this.start()
  }

  async start(): Promise<ComfyState> {
    if (this.state.phase === 'starting') return this.waitReady()
    if (await this.probe()) {
      return this.set({ phase: 'ready', progress: 1, detail: '已在运行（外部启动）', managed: false })
    }
    const spec = this.options.spec
    if (!spec) {
      return this.set({
        phase: 'error',
        progress: 0,
        detail: '找不到 ComfyUI 安装',
        error: '未解析到 ComfyUI 安装目录：请安装 ComfyUI Desktop，或在插件配置里填 comfyInstallPath',
      })
    }

    this.set({
      phase: 'starting',
      progress: 0.05,
      detail: '正在拉起 ComfyUI 进程…',
      error: null,
      managed: true,
      since: Date.now(),
    })

    let stream: ReturnType<typeof createWriteStream> | null = null
    try {
      // 先记住追加前的位置：失败判定只看这次启动新写的行，旧日志里的历史报错不能算数
      try {
        this.logMark = statSync(spec.logPath).size
      } catch {
        this.logMark = 0
      }
      stream = createWriteStream(spec.logPath, { flags: 'a' })
      stream.write(`\n=== ${new Date().toISOString()} spawn ${spec.command} ${spec.args.join(' ')}\n`)
    } catch {
      stream = null
    }

    let child: ChildProcess
    try {
      child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      return this.set({
        phase: 'error',
        progress: 0,
        detail: '启动失败',
        error: error instanceof Error ? error.message : String(error),
      })
    }

    this.child = child
    child.stdout?.on('data', (chunk: Buffer) => stream?.write(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stream?.write(chunk))
    child.once('exit', (code, signal) => {
      stream?.write(`\n=== ${new Date().toISOString()} exit code=${code} signal=${signal}\n`)
      stream?.end()
      this.child = null
      if (this.state.phase === 'starting' || this.state.phase === 'ready') {
        this.set({
          phase: 'error',
          progress: 0,
          detail: `ComfyUI 进程退出（code=${code ?? 'null'}）`,
          error: this.readLogTail(6) || `ComfyUI 进程退出（code=${code ?? 'null'}）`,
          pid: null,
        })
      }
    })
    child.once('error', (error: Error) => {
      this.child = null
      this.set({ phase: 'error', progress: 0, detail: '启动失败', error: error.message, pid: null })
    })

    this.set({ pid: child.pid ?? null, progress: 0.12, detail: `进程已拉起 pid=${child.pid ?? '?'}，等待端口…` })
    this.options.log?.(`[tlcomfyui] 已拉起 ComfyUI pid=${child.pid ?? '?'} cwd=${spec.cwd}`)
    return this.waitReady()
  }

  /** 等 /system_stats 变 200；超时按 error 收尾 */
  private async waitReady(): Promise<ComfyState> {
    const startedAt = Date.now()
    const { startTimeoutMs, pollMs } = this.options
    while (Date.now() - startedAt < startTimeoutMs) {
      if (this.state.phase === 'error') return this.snapshot()
      if (await this.probe()) {
        const seconds = Math.round((Date.now() - startedAt) / 1000)
        this.options.log?.(`[tlcomfyui] ComfyUI 就绪，用时 ${seconds}s`)
        return this.set({
          phase: 'ready',
          progress: 1,
          detail: seconds > 3 ? `就绪（启动 ${seconds}s）` : '就绪',
          error: null,
          since: Date.now(),
        })
      }
      // 启动失败要立刻认，别等满 240s：日志里出现「数据库被占 / 端口被占」就是死局
      const fatal = this.detectFatal()
      if (fatal) {
        this.killChild()
        return this.set({ phase: 'error', progress: 0, detail: '启动失败', error: fatal })
      }
      const ratio = Math.min(0.95, 0.15 + 0.8 * ((Date.now() - startedAt) / startTimeoutMs))
      const seconds = Math.round((Date.now() - startedAt) / 1000)
      this.set({ progress: ratio, detail: `等待端口响应… ${seconds}s` })
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
    return this.set({
      phase: 'error',
      progress: 0,
      detail: '启动超时',
      error: `ComfyUI 在 ${Math.round(startTimeoutMs / 1000)}s 内没有响应 ${this.options.baseUrl}，` +
        `日志：${this.state.logPath ?? '(无)'}`,
    })
  }

  /** 从日志尾部认出「注定失败」的启动错误，返回可读原因 */
  private detectFatal(): string | null {
    const tail = this.readLogSinceMark()
    if (!tail) return null
    if (/ASSETS_STARTUP_FAILED|Another ComfyUI is already using this database/i.test(tail)) {
      return (
        '另一个 ComfyUI 正占用同一个数据库（很可能是 Comfy Desktop 开的实例）。' +
        '先关掉它再点启动，或在插件配置的 comfyExtraArgs 里加 --disable-assets。' +
        `日志：${this.state.logPath ?? '(无)'}`
      )
    }
    if (/Errno 10048|Address already in use|only one usage of each socket address/i.test(tail)) {
      return `端口 ${new URL(this.options.baseUrl).port} 已被占用：先关掉占用的进程再启动。日志：${this.state.logPath ?? '(无)'}`
    }
    return null
  }

  private killChild(): void {
    const pid = this.state.pid
    if (!pid) return
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch (error) {
      this.options.log?.('[tlcomfyui] 清理失败的子进程时出错：' + describeError(error))
    }
  }

  async stop(): Promise<ComfyState> {
    if (this.state.phase === 'stopping') return this.snapshot()
    this.set({ phase: 'stopping', progress: 0, detail: '正在关闭…', since: Date.now() })

    const child = this.child
    if (!child || child.exitCode !== null || !child.pid) {
      if (await this.probe()) {
        return this.set({
          phase: 'error',
          progress: 0,
          detail: '这一份 ComfyUI 不是我拉起的',
          error: '该实例由 ComfyUI Desktop 或你手动启动，请用原来的方式关闭（本插件不硬杀不属于自己的进程）',
          managed: false,
        })
      }
      return this.set({ phase: 'stopped', progress: 0, detail: '已停止', pid: null, managed: false })
    }

    const pid = child.pid
    const exited = new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 15_000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })

    // 先温和后强杀：taskkill 不带 /F 发 WM_CLOSE，python 控制台进程可能不响应，
    // 5 秒后仍活着就上 /F 连子进程树一起收（ComfyUI 会 fork 子进程跑节点）。
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on(
      'error',
      () => {
        /* 拿不到 taskkill 就靠下面的超时兜底 */
      },
    )
    await exited
    this.child = null

    const stillAlive = await this.probe()
    if (stillAlive) {
      return this.set({
        phase: 'error',
        progress: 0,
        detail: '进程已结束但端口仍在响应',
        error: '端口仍有服务应答，可能还有另一个 ComfyUI 实例在跑',
        pid: null,
      })
    }
    this.options.log?.(`[tlcomfyui] 已关闭 ComfyUI pid=${pid}`)
    return this.set({ phase: 'stopped', progress: 0, detail: '已停止', pid: null, managed: false, error: null })
  }

  /** 读日志尾部若干行（排障用，不让用户去翻路径） */
  /** 本次启动之后新写入的日志片段（按字节切，避免 UTF-16 索引与文件大小错位） */
  private readLogSinceMark(limit = 16_384): string {
    const logPath = this.state.logPath
    if (!logPath) return ''
    try {
      const buffer = readFileSync(logPath)
      return buffer.subarray(this.logMark, this.logMark + limit).toString('utf8')
    } catch {
      return ''
    }
  }

  readLogTail(lines = 8): string {
    const logPath = this.state.logPath
    if (!logPath) return ''
    try {
      const content = readFileSync(logPath, 'utf8')
      return content.trimEnd().split(/\r?\n/).slice(-lines).join('\n')
    } catch {
      return ''
    }
  }

  /** 插件卸载时调用；默认不杀进程（用户可能还在 ComfyUI 界面里画图） */
  dispose(stopChild = false): void {
    if (!stopChild) return
    const child = this.child
    if (child?.pid) {
      try {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } catch {
        /* 忽略 */
      }
    }
    this.child = null
  }
}
