// packages/tlembed/src/sidecar.ts
//
// 侧车进程的生命周期：spawn → 握手 → 健康探活 → 空闲/崩溃处理 → 停止。
//
// 设计要点（对应 doc/plans/2026-11-05-tlembed.md §7 T1/T2）：
//   1. **不内嵌**：Node 侧没有 onnxruntime（DSH 宿主也不带），且本仓库有 ABI 教训
//      （AGENTS.md：禁止 better-sqlite3 那种按 NODE_MODULE_VERSION 编译的驱动），
//      所以模型跑在一个独立的 Python 进程里，进程间只用 loopback HTTP 说话；
//   2. **端口 0 + 握手行**：侧车自己让内核分配随机端口，父进程只读 stdout 的第一行
//      JSON。这样不必维护端口分配表，也不会和别的服务撞端口；
//   3. **token 文件**：侧车把 32 字节随机 token 写进 %TEMP%\tlembed-<pid>.token，
//      父进程读出后放进 `x-token` 头。防的是同机其它进程误连（也顺手挡住浏览器
//      打过来的跨站请求——它们不会带这个头）；
//   4. **降级优先**：本类任何失败都只改变 `status()`，绝不抛到调用方的召回路径上。
//      `embed()` 会抛，但 `provider.embed()` 那一层已经兜住并回退 FTS。
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

/** 侧车状态。`stopped` 与 `degraded` 的区别：前者是「没在跑」，后者是「该跑但坏了」。 */
export type SidecarState = 'stopped' | 'starting' | 'ready' | 'degraded' | 'missing-model' | 'failed'

export interface SidecarStatus {
  state: SidecarState
  /** 人话原因：为什么停摆、退了几次、最后一条 stderr。 */
  detail?: string
  pid?: number
  port?: number
  model?: string
  dim?: number
  /** 自动重启次数（崩溃计数，不含空闲退出后的按需重启）。 */
  restarts: number
  /** 最近一次 embed 的耗时（毫秒）。 */
  lastEmbedMs?: number
  /** 最近一次成功 embed 的时间戳（毫秒）。 */
  lastEmbedAt?: number
}

/** 侧车 stdout 的第一行：握手。字段名与 sidecar/server.py 的 handshake 一一对应。 */
export interface SidecarHandshake {
  ready: boolean
  host: string
  port: number
  pid: number
  model: string
  dim: number
  model_dir: string
  token_path: string
}

export type SidecarLogger = (level: 'info' | 'warn' | 'error', message: string) => void

export interface SidecarOptions {
  pythonPath: string
  scriptPath: string
  modelDir: string
  idleTimeoutSec: number
  threads: number
  /** 崩溃后最多自动重启几次（默认 2）。 */
  maxRestarts?: number
  /** 等握手的时间上限（首次加载模型约 1s，给足余量但必须有限）。 */
  handshakeTimeoutMs?: number
  /** spawn 之后的健康探活次数与间隔（计划书：3 次 × 500ms）。 */
  healthAttempts?: number
  healthIntervalMs?: number
  embedTimeoutMs?: number
  log?: SidecarLogger
}

/** 侧车侧的失败原因分类：用来决定「显示缺失模型」还是「显示崩溃」。 */
export type SidecarFailureKind = 'spawn' | 'missing-model' | 'bind-refused' | 'crash' | 'protocol' | 'timeout' | 'unavailable'

export class SidecarError extends Error {
  constructor(
    readonly kind: SidecarFailureKind,
    message: string,
  ) {
    super(message)
    this.name = 'SidecarError'
  }
}

/** 单次 /embed 请求最多带多少条文本（server.py 的上限是 512，这里留足余量）。 */
const MAX_TEXTS_PER_REQUEST = 256

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref?.())

export class Sidecar {
  private child: ChildProcess | undefined
  private handshake: SidecarHandshake | undefined
  private token = ''
  private state: SidecarState = 'stopped'
  private detail: string | undefined
  private restarts = 0
  private starting: Promise<boolean> | undefined
  private stopping = false
  /** 我们自己 kill 掉的子进程被标记一次，onExit 里据此不做「崩溃」判定。 */
  private suppressExit = false
  private stderrTail = ''
  private lastEmbedMs: number | undefined
  private lastEmbedAt: number | undefined

  constructor(private readonly options: SidecarOptions) {}

  status(): SidecarStatus {
    return {
      state: this.state,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      ...(this.handshake === undefined ? {} : { pid: this.handshake.pid, port: this.handshake.port, model: this.handshake.model, dim: this.handshake.dim }),
      restarts: this.restarts,
      ...(this.lastEmbedMs === undefined ? {} : { lastEmbedMs: this.lastEmbedMs }),
      ...(this.lastEmbedAt === undefined ? {} : { lastEmbedAt: this.lastEmbedAt }),
    }
  }

  /** 握手拿到的模型标识；未就绪时 undefined。 */
  model(): string | undefined {
    return this.handshake?.model
  }

  dim(): number | undefined {
    return this.handshake?.dim
  }

  /**
   * 确保侧车可用：已就绪直接返回 true，否则尝试拉起。
   *
   * 失败语义（这是「降级不报错」的关键）：
   *   - `missing-model` / `failed` 是**终态**，不再反复 spawn（否则每轮召回都白烧
   *     一次 python 启动），要重试请显式 `restart()`；
   *   - 并发调用共享同一次启动过程（`this.starting`）。
   */
  async ensure(): Promise<boolean> {
    if (this.state === 'ready' && this.child !== undefined) return true
    if (this.state === 'missing-model' || this.state === 'failed') return false
    // 崩溃到上限后不要再「每轮召回都试一次」：那是 spawn 风暴，会把宿主的每轮
    // 提示词装配拖成秒级。要重试必须显式 restart()（状态工具就是这么用的）。
    if (this.state === 'degraded' && this.restarts > (this.options.maxRestarts ?? 2)) return false
    return this.start()
  }

  /** 显式重启（清掉终态闩锁，restarts 计数归零）。 */
  async restart(): Promise<boolean> {
    await this.stop()
    this.restarts = 0
    this.detail = undefined
    this.state = 'stopped'
    return this.start()
  }

  private async start(): Promise<boolean> {
    if (this.starting !== undefined) return this.starting
    const run = this.doStart().finally(() => {
      this.starting = undefined
    })
    this.starting = run
    return run
  }

  private async doStart(): Promise<boolean> {
    this.stopping = false
    this.suppressExit = false
    this.stderrTail = ''

    if (!existsSync(this.options.scriptPath)) {
      return this.fail('failed', `侧车脚本不存在: ${this.options.scriptPath}`)
    }
    // 先看模型目录：不值得为了「模型没下」去启一个 python 进程
    if (!existsSync(this.options.modelDir)) {
      return this.fail('missing-model', `模型目录不存在: ${this.options.modelDir}`)
    }

    const args = [
      this.options.scriptPath,
      '--model-dir',
      this.options.modelDir,
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--idle-timeout',
      String(this.options.idleTimeoutSec),
      '--threads',
      String(this.options.threads),
    ]

    this.setState('starting')
    let child: ChildProcess
    try {
      child = spawn(this.options.pythonPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          // Windows 上 python 默认按 locale 编码 stdout，中文错误信息会变乱码
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
        },
      })
    } catch (error) {
      return this.fail('spawn', `无法启动 python (${this.options.pythonPath}): ${messageOf(error)}`)
    }

    this.child = child
    child.stderr?.on('data', (chunk: Buffer) => {
      // 只留尾部：侧车正常时不写 stderr，写就是有话说
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4096)
    })
    // spawn 失败（ENOENT）在 'error' 事件里，不在 try/catch 里
    child.on('error', (error) => {
      this.fail('spawn', `无法启动 python (${this.options.pythonPath}): ${messageOf(error)}`)
    })
    child.on('exit', (code, signal) => this.onExit(code, signal))

    let handshake: SidecarHandshake
    try {
      handshake = await this.waitForHandshake(child, this.options.handshakeTimeoutMs ?? 20000)
    } catch (error) {
      const kind = error instanceof SidecarError ? error.kind : 'crash'
      // 握手失败时进程可能还活着（超时），必须收掉，否则会留下一个僵尸侧车
      this.killChild()
      // 起不来也算一次失败：否则「每一轮召回都 spawn 一次、每次都立刻死」就是
      // spawn 风暴（宿主提示词装配会被拖成秒级）。这里与崩溃共用同一套重试计数。
      if (kind === 'crash' || kind === 'timeout' || kind === 'protocol') {
        return this.handleCrash(`启动握手失败（${kind}）：${error instanceof Error ? error.message : String(error)}`)
      }
      return this.fail(kind, error instanceof Error ? error.message : String(error))
    }

    if (this.stopping) return this.fail('crash', '启动过程中被取消')
    this.handshake = handshake

    try {
      this.token = (await readFile(handshake.token_path, 'utf8')).trim()
    } catch (error) {
      this.killChild()
      return this.fail('protocol', `读不到握手给的 token 文件 ${handshake.token_path}: ${messageOf(error)}`)
    }
    if (this.token === '') {
      this.killChild()
      return this.fail('protocol', `token 文件是空的: ${handshake.token_path}`)
    }

    const healthy = await this.probeHealth(handshake)
    if (!healthy) {
      this.killChild()
      // 进程起了但健康检查不过（模型加载失败、端口被占）：同样是「起不来」，
      // 必须计进重试上限，否则下一次 ensure() 会再 spawn 一遍。
      return this.handleCrash(`侧车启动后健康检查失败（${this.options.healthAttempts ?? 3} 次）`)
    }

    this.setState('ready')
    this.detail = undefined
    this.options.log?.('info', `sidecar ready (pid ${handshake.pid}, port ${handshake.port}, ${handshake.model} ${handshake.dim}d)`)
    return true
  }

  /**
   * 读 stdout 的第一行 JSON 作为握手。
   *
   * 三个信号都要听：`data`（正常）、`exit`（python 起不来/模型缺失时退出）、
   * `error`（可执行文件不存在）。任何一个先到就定案，其余忽略。
   */
  private waitForHandshake(child: ChildProcess, timeoutMs: number): Promise<SidecarHandshake> {
    return new Promise<SidecarHandshake>((resolve, reject) => {
      let buffer = ''
      let settled = false
      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.stdout?.removeListener('data', onData)
        fn()
      }
      const timer = setTimeout(() => {
        finish(() => reject(new SidecarError('timeout', `侧车在 ${timeoutMs}ms 内没有输出握手行`)))
      }, timeoutMs)
      timer.unref?.()

      const onData = (chunk: Buffer): void => {
        buffer += chunk.toString('utf8')
        const newline = buffer.indexOf('\n')
        if (newline < 0) {
          // 防御：不该有这么大的握手行
          if (buffer.length > 64 * 1024) {
            finish(() => reject(new SidecarError('protocol', '握手行异常长，判定为协议错误')))
          }
          return
        }
        const line = buffer.slice(0, newline).trim()
        finish(() => {
          try {
            const parsed = JSON.parse(line) as SidecarHandshake
            if (parsed.ready !== true || typeof parsed.port !== 'number' || typeof parsed.token_path !== 'string') {
              reject(new SidecarError('protocol', `握手行字段不全: ${line.slice(0, 200)}`))
              return
            }
            resolve(parsed)
          } catch {
            reject(new SidecarError('protocol', `握手行不是 JSON: ${line.slice(0, 200)}`))
          }
        })
      }

      child.stdout?.on('data', onData)
      child.once('exit', (code, signal) => {
        const kind = exitKind(code)
        finish(() =>
          reject(
            new SidecarError(
              kind,
              kind === 'missing-model'
                ? `模型缺失：侧车以退出码 3 结束。${this.stderrTail.trim()}`
                : kind === 'bind-refused'
                  ? `侧车拒绝非回环绑定（退出码 4）。${this.stderrTail.trim()}`
                  : `侧车在握手前退出 (code=${code}, signal=${signal})。${this.stderrTail.trim()}`,
            ),
          ),
        )
      })
      child.once('error', (error) => {
        finish(() => reject(new SidecarError('spawn', messageOf(error))))
      })
    })
  }

  /** 计划书 §7 T2：spawn 之后探活 3 次、间隔 500ms。 */
  private async probeHealth(handshake: SidecarHandshake): Promise<boolean> {
    const attempts = this.options.healthAttempts ?? 3
    const interval = this.options.healthIntervalMs ?? 500
    for (let i = 0; i < attempts; i += 1) {
      if (i > 0) await delay(interval)
      try {
        const response = await fetch(`http://127.0.0.1:${handshake.port}/health`, {
          signal: AbortSignal.timeout(5000),
        })
        if (!response.ok) continue
        const body = (await response.json()) as { ok?: boolean }
        if (body.ok === true) return true
      } catch {
        // 探活失败就是没起来，继续下一次
      }
    }
    return false
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    const wasReady = this.state === 'ready'
    const suppressed = this.suppressExit
    this.suppressExit = false
    this.child = undefined
    this.handshake = undefined
    this.token = ''

    if (this.stopping) {
      this.setState('stopped', '已停止')
      return
    }
    if (suppressed) {
      // 启动失败路径自己 kill 掉的进程：状态与 detail 已由 handleCrash/fail 写好，
      // 这里只清句柄，不能覆盖成「崩溃」（否则会多记一次失败、还会多排一次重启）
      if (this.state !== 'degraded' && this.state !== 'failed') {
        this.setState('degraded', '启动过程中被终止')
      }
      return
    }
    if (code === 0) {
      // 空闲自退（server.py 的看门狗）——不是故障，下次召回按需重启
      this.setState('stopped', '空闲退出')
      return
    }
    if (code === 3) {
      this.setState('missing-model', `模型缺失：${this.stderrTail.trim() || '侧车退出码 3'}`)
      return
    }
    if (code === 4) {
      this.setState('failed', `侧车拒绝非回环绑定（退出码 4）：${this.stderrTail.trim()}`)
      return
    }

    // wasReady 只用于日志：崩溃前是否曾经就绪，决定了这是一次「热重启」还是「从没起来」
    if (wasReady) this.options.log?.('warn', 'sidecar was ready before the crash')
    this.handleCrash(`code=${code}, signal=${signal}`)
  }

  /**
   * 记一次崩溃并决定「再试」还是「放弃」。
   *
   * 已被 onExit 与 doStart 的失败路径共用：一条 python 起不来和一条 python 跑到一半
   * 崩掉，对调用方是同一件事——侧车坏了。计数超过 `maxRestarts` 后停在 degraded 并
   * 关掉自动重启（`ensure()` 也会因终态闩锁直接返回 false），要恢复必须显式 restart()。
   */
  private handleCrash(reason: string): false {
    this.restarts += 1
    const limit = this.options.maxRestarts ?? 2
    if (this.restarts > limit) {
      this.setState('degraded', `侧车已连续失败 ${this.restarts} 次，停止自动重启（${reason}）`)
      this.options.log?.('error', `sidecar failed ${this.restarts} times, giving up: ${reason}`)
      return false
    }
    this.setState('degraded', `侧车失败（${reason}），第 ${this.restarts}/${limit} 次自动重启`)
    this.options.log?.('warn', `sidecar down, restarting (${this.restarts}/${limit}): ${reason}`)
    const timer = setTimeout(() => {
      if (this.stopping) return
      void this.start()
    }, 1000)
    timer.unref?.()
    return false
  }

  /** 调一次 /embed。超过 256 条自动分批（server.py 上限 512，这里留余量）。 */
  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return []
    const ready = await this.ensure()
    if (!ready || this.handshake === undefined) {
      throw new SidecarError('unavailable', this.detail ?? '侧车不可用')
    }
    const started = Date.now()
    const out: Float32Array[] = []
    try {
      for (let offset = 0; offset < texts.length; offset += MAX_TEXTS_PER_REQUEST) {
        const batch = texts.slice(offset, offset + MAX_TEXTS_PER_REQUEST)
        out.push(...(await this.requestEmbed(batch)))
      }
    } catch (error) {
      // 侧车在请求期间挂掉：把状态改成 degraded，并把异常原样抛给上层（上层会回退 FTS）
      if (error instanceof SidecarError && error.kind === 'unavailable') {
        this.setState('degraded', error.message)
      }
      throw error
    }
    this.lastEmbedMs = Date.now() - started
    this.lastEmbedAt = Date.now()
    return out
  }

  private async requestEmbed(texts: string[]): Promise<Float32Array[]> {
    const handshake = this.handshake
    if (handshake === undefined) throw new SidecarError('unavailable', '侧车未就绪')
    let response: Response
    try {
      response = await fetch(`http://127.0.0.1:${handshake.port}/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-token': this.token },
        body: JSON.stringify({ texts }),
        signal: AbortSignal.timeout(this.options.embedTimeoutMs ?? 30000),
      })
    } catch (error) {
      throw new SidecarError('unavailable', `侧车请求失败: ${messageOf(error)}`)
    }
    if (!response.ok) {
      let detail = ''
      try {
        detail = JSON.stringify(await response.json())
      } catch {
        detail = ''
      }
      throw new SidecarError(
        response.status === 401 ? 'protocol' : 'unavailable',
        `侧车返回 ${response.status}: ${detail.slice(0, 300)}`,
      )
    }
    const payload = (await response.json()) as { dim?: number; vectors?: unknown }
    const vectors = payload.vectors
    if (!Array.isArray(vectors) || vectors.length !== texts.length) {
      throw new SidecarError('protocol', `侧车返回的向量条数不符：期望 ${texts.length}，得到 ${Array.isArray(vectors) ? vectors.length : '非数组'}`)
    }
    return vectors.map((row) => {
      if (!Array.isArray(row)) throw new SidecarError('protocol', '侧车返回的向量不是数组')
      return Float32Array.from(row as number[])
    })
  }

  async stop(): Promise<void> {
    this.stopping = true
    const child = this.child
    if (child === undefined) {
      this.reset()
      this.setState('stopped', '已停止')
      this.stopping = false
      return
    }
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve())
    })
    try {
      child.kill()
    } catch {
      /* 已经死了 */
    }
    await Promise.race([exited, delay(3000)])
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        /* 尽力而为 */
      }
    }
    this.reset()
    this.setState('stopped', '已停止')
    this.stopping = false
    this.suppressExit = false
  }

  private reset(): void {
    this.child = undefined
    this.handshake = undefined
    this.token = ''
  }

  private killChild(): void {
    const child = this.child
    this.child = undefined
    if (child === undefined) return
    // 标记「这次退出是我们自己造成的」：onExit 里不再计一次崩溃
    this.suppressExit = true
    try {
      child.kill()
    } catch {
      /* 已经死了 */
    }
  }

  /**
   * 记一次失败并返回 `false`（`ensure()` / `start()` 的统一出口）。
   *
   * 入参既可以是「失败种类」（spawn / protocol / timeout …），也可以直接是目标状态
   * （`degraded` / `failed` / `missing-model`）。种类先映射成状态——对外暴露的只有状态，
   * 种类是内部诊断用词，不该漏到 `tlembed_status` 里让用户猜。
   */
  private fail(kind: SidecarFailureKind | SidecarState, detail: string): false {
    const mapped = (FAILURE_STATE as Record<string, SidecarState | undefined>)[kind]
    const state: SidecarState = mapped ?? (kind as SidecarState)
    this.setState(state, detail)
    this.options.log?.(state === 'missing-model' ? 'warn' : 'error', detail)
    return false
  }

  private setState(state: SidecarState, detail?: string): void {
    this.state = state
    this.detail = detail
  }
}

/** 失败种类 → 对外状态。`crash` 映射成 `degraded`：还能重试，不是永久失败。 */
const FAILURE_STATE: Record<SidecarFailureKind, SidecarState> = {
  spawn: 'failed',
  'missing-model': 'missing-model',
  'bind-refused': 'failed',
  crash: 'degraded',
  protocol: 'degraded',
  timeout: 'degraded',
  unavailable: 'degraded',
}

function exitKind(code: number | null): SidecarFailureKind {
  if (code === 3) return 'missing-model'
  if (code === 4) return 'bind-refused'
  return 'crash'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
