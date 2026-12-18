// packages/tlembed/src/index.ts
//
// 插件装配层：解析配置 → 创建侧车与推理提供方 → 启动本地 OpenAI 兼容 HTTP 服务 → 注册状态工具。
// 调用方 dsh-prime-memory 只通过 POST http://127.0.0.1:<port>/v1/embeddings 使用本插件；
// 本包不做检索、不建索引、不写任何其它插件的全局状态。
//
// 装配规则：
//   1. **模型加载不阻塞装配**：warmup 是挂出去的后台任务；HTTP listen 只是本地 socket 绑定，
//      await 到绑定结果即可，让端口冲突/成功状态立刻反映在 tlembed_status。
//   2. **失败要可见，不崩宿主**：端口被占用、模型缺失、侧车崩溃都记录状态并经工具展示；
//      HTTP start() 永不抛错，侧车失败只影响嵌入请求（返回 503）。
//   3. **卸载即清理**：dispose 注销工具、停止 HTTP 监听并释放所有连接、停掉侧车进程。
import { appendFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from 'cordis'
import {
  CONFIG_DEFAULTS,
  liveConfig,
  resolveModelDir,
  resolveNumber,
  resolvePort,
  resolvePythonPath,
} from './config.js'
import type { Config as TlembedConfig } from './config.js'
import { EmbeddingHttpServer } from './http-server.js'
import { resolveModelIdentity, SidecarProvider } from './provider.js'
import { Sidecar } from './sidecar.js'
import { registerTlembedTools } from './tools.js'
import type { TlembedService } from './tools.js'

export { Config } from './config.js'

export const name = 'tlembed'

/**
 * 必须声明依赖的 Service，否则 cordis 在 `apply` 里取 `ctx.tools` 会直接抛
 * `Error: cannot get property "tools" without inject`（宿主里整个 fiber 变 failed，
 * 而独立进程用假 ctx 复现时永远看不到这个错）。
 */
export const inject = ['tools']

/** `import.meta.url` 在 CJS 产物里被 esbuild 替换成 `{}`，所以两种形态都要兜。 */
declare const __dirname: string | undefined

function resolvePackageRoot(): string {
  try {
    if (typeof __dirname === 'string' && __dirname.length > 0) return path.dirname(__dirname)
  } catch {
    /* ESM 下 __dirname 未定义 —— 走下面的 import.meta */
  }
  try {
    const meta = import.meta as unknown as { url?: string }
    if (typeof meta.url === 'string') return path.resolve(path.dirname(fileURLToPath(meta.url)), '..')
  } catch {
    /* 兜底 */
  }
  return process.cwd()
}

/** 插件日志：宿主的 logger 可能不存在（单测/嵌入场景），一律软失败。 */
function makeLogger(ctx: Context): (level: 'info' | 'warn' | 'error', message: string) => void {
  let logger: { info?: Function; warn?: Function; error?: Function } | undefined
  try {
    logger = (ctx as unknown as { logger?: typeof logger }).logger
  } catch {
    logger = undefined
  }
  return (level, message) => {
    try {
      const fn = logger?.[level]
      if (typeof fn === 'function') fn.call(logger, `[tlembed] ${message}`)
    } catch {
      /* 打日志失败不能影响嵌入服务 */
    }
  }
}

/**
 * 装配期的落盘痕迹。
 *
 * 宿主不一定把 fiber 堆栈写进用户可读的日志，装错时可能只看到 fiberPhase: failed。
 * 这里把 start / ok / failed 三个阶段与失败堆栈追加写进 %TEMP%\tlembed-apply.log，
 * 再原样 rethrow —— 不改变失败语义，只是让失败可读；写文件本身失败也绝不影响装配。
 */
function recordLifecycle(stage: 'start' | 'ok' | 'failed', error?: unknown): void {
  try {
    const target = path.join(os.tmpdir(), 'tlembed-apply.log')
    const stamp = new Date().toISOString()
    if (stage === 'failed') {
      const detail = error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ''}` : String(error)
      appendFileSync(target, `\n===== ${stamp} failed =====\n${detail}\n`, 'utf8')
      return
    }
    appendFileSync(target, `${stamp} ${stage} pid=${process.pid}\n`, 'utf8')
  } catch {
    /* 记录失败不能盖掉原始错误 */
  }
}

export async function apply(ctx: Context, config: TlembedConfig = {}): Promise<() => void> {
  recordLifecycle('start')
  try {
    const dispose = await applyInner(ctx, config)
    recordLifecycle('ok')
    return dispose
  } catch (error) {
    recordLifecycle('failed', error)
    throw error
  }
}

async function applyInner(ctx: Context, config: TlembedConfig = {}): Promise<() => void> {
  const readConfig = liveConfig(ctx, config)
  const log = makeLogger(ctx)

  let service: TlembedService | undefined
  let disposed = false

  const build = async (): Promise<void> => {
    const current = readConfig()
    if (current.enabled === false) {
      log('info', '未启用（enabled=false）：不监听嵌入端口，也不启动侧车')
      return
    }

    const modelDir = resolveModelDir(current)
    const identity = resolveModelIdentity(modelDir)
    const scriptPath =
      typeof current.sidecarScript === 'string' && current.sidecarScript.trim() !== ''
        ? current.sidecarScript.trim()
        : path.join(resolvePackageRoot(), 'sidecar', 'server.py')
    const port = resolvePort(current)

    const sidecar = new Sidecar({
      pythonPath: resolvePythonPath(current),
      scriptPath,
      modelDir,
      idleTimeoutSec: resolveNumber(current.idleTimeoutSec, CONFIG_DEFAULTS.idleTimeoutSec, 30, 24 * 3600),
      threads: resolveNumber(current.threads, CONFIG_DEFAULTS.threads, 1, 8),
      maxRestarts: resolveNumber(current.maxRestarts, CONFIG_DEFAULTS.maxRestarts, 0, 10),
      log,
    })
    const provider = new SidecarProvider(sidecar, identity.modelId, identity.dim)
    const http = new EmbeddingHttpServer({
      port,
      modelId: identity.modelId,
      dim: identity.dim,
      backend: provider,
      log,
    })

    const ensureHttp = async (): Promise<boolean> => {
      if (disposed) return false
      if (http.status().state === 'listening') return true
      return http.start()
    }

    const instance: TlembedService = {
      provider,
      http,
      restart: async () => {
        if (disposed) return { sidecar: false, http: false }
        const httpOk = await ensureHttp()
        if (disposed) return { sidecar: false, http: httpOk }
        const sidecarOk = await provider.restart()
        return { sidecar: sidecarOk, http: httpOk }
      },
    }
    service = instance
    log('info', `嵌入后端装配完成：model=${identity.modelId}（${identity.dim} 维），modelDir=${modelDir}，监听端口=${port}`)

    const listening = await http.start()
    if (disposed) {
      // 装配期间就被卸载：不留下监听或子进程。
      await http.stop()
      await provider.stop()
      return
    }
    if (!listening) {
      log(
        'error',
        `HTTP 服务未能监听 ${http.status().host}:${port}：${http.status().lastError ?? '未知原因'}。宿主继续运行；详情见 tlembed_status`,
      )
    }

    if (current.autoStart !== false) {
      // 不 await：模型加载与握手约 1s，不能拖住宿主启动。
      void provider
        .warmup()
        .then((ok) => {
          if (disposed) return
          if (!ok) {
            log(
              'warn',
              `侧车未就绪：${provider.sidecarStatus().detail ?? '未知原因'}（HTTP 仍保持监听；嵌入请求会返回 503）`,
            )
          } else {
            log('info', `侧车已就绪：model=${identity.modelId}（${identity.dim} 维）`)
          }
        })
        .catch((error: unknown) => {
          if (!disposed) log('warn', `侧车预热异常：${error instanceof Error ? error.message : String(error)}`)
        })
    } else {
      log('info', 'autoStart=false：HTTP 已监听，侧车延迟到首个嵌入请求时按需拉起')
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    const instance = service
    service = undefined
    if (instance === undefined) return
    // 先停 HTTP（释放端口与 keep-alive 连接），再停侧车；两者都软失败。
    void instance.http
      .stop()
      .catch(() => {})
      .then(() => instance.provider.stop())
      .catch(() => {})
  }

  const teardownTools = registerTlembedTools(ctx as unknown as Context, {
    service: () => service,
    config: readConfig,
    log,
  })

  await build()

  const finalize = (): void => {
    dispose()
    try {
      teardownTools()
    } catch {
      /* 卸载期异常不外抛 */
    }
  }

  try {
    const effect = (ctx as unknown as { effect?: (callback: () => void | (() => void), label?: string) => unknown })
      .effect
    if (typeof effect === 'function') {
      effect(() => finalize, 'tlembed: embedding http lifecycle')
      return finalize
    }
  } catch {
    /* 没有 effect 服务就退回返回 disposer */
  }
  return finalize
}
