// packages/tlembed/src/index.ts
//
// 插件装配层：解析配置 → 拉起侧车 → 把「向量提供方」注册进 tlmemory 的槽位 → 注册状态工具。
//
// 本文件的三条硬规则：
//   1. **装配期不许阻塞**：侧车启动是异步的，`apply` 只把 warmup 挂出去就返回。
//      首次加载模型约 1s，若在这里 await，宿主每次启动都要多等那一秒。
//   2. **失败要可见，不要静默**：任何一步失败都反映在 `tlembed_status` 与配置面板里；
//      绝不「悄悄地不启动」——计划书 §9 的风险项就是侧车静默失败。
//   3. **卸载即回到 FTS**：dispose 里注销槽位 + 停进程；tlmemory 下一次召回读不到
//      提供方，自动退回纯 FTS（行为与装本插件之前完全一致）。
import { appendFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from 'cordis'
import {
  CONFIG_DEFAULTS,
  liveConfig,
  resolveMode,
  resolveModelDir,
  resolveNumber,
  resolvePythonPath,
} from './config.js'
import type { Config as TlembedConfig } from './config.js'
import { resolveModelIdentity, SidecarProvider } from './provider.js'
import { Sidecar } from './sidecar.js'
import { loadProviderSlotApi } from './slot.js'
import { registerTlembedTools } from './tools.js'
import {
  REINDEX_SUCCESS_PREFIX,
  markerPath,
  readExecutedMarker,
  shouldRunReindex,
  writeExecutedMarker,
} from './reindex-request.js'

export { Config } from './config.js'

export const name = 'tlembed'

/**
 * 必须声明依赖的 Service，否则 cordis 在 `apply` 里取 `ctx.tools` 会直接抛
 * `Error: cannot get property "tools" without inject`（宿主里整个 fiber 变 failed，
 * 而独立进程用假 ctx 复现时永远看不到这个错）。tlmemory / tlsearch 同款写法。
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
      /* 打日志失败不能影响召回 */
    }
  }
}

/**
 * 装配期的落盘痕迹。
 *
 * 宿主不落盘插件错误（`~/.dsh/logs` 与 `%APPDATA%` 下都查不到 fiber 的堆栈），
 * 装错时只能看到 `fiberPhase: failed` 和一句 `installed:false`。这里把 start / ok /
 * failed 三个阶段和失败堆栈追加写进 `%TEMP%\tlembed-apply.log`，再原样 rethrow ——
 * 不改变失败语义，只是让失败可读；写文件本身失败也绝不影响装配。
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

  let provider: SidecarProvider | undefined
  let unregisterProvider: () => void = () => {}
  let slotApi: Awaited<ReturnType<typeof loadProviderSlotApi>> = null
  let disposed = false

  const decide = (): { enabled: boolean; mode: ReturnType<typeof resolveMode> } => {
    const current = readConfig()
    return { enabled: current.enabled !== false, mode: resolveMode(current) }
  }

  /**
   * 执行一次「面板按钮请求的重建」。
   *
   * 只在两件事都成立时动手：①配置里的请求戳比 %TEMP% 里记的已执行戳新；
   * ②侧车已经就绪（没有提供方时重建必然是空转）。成功执行后写回标记，
   * 所以宿主重启不会把同一次点击重放第二遍。
   */
  const runPendingReindex = async (): Promise<void> => {
    const requested = readConfig().reindexRequestAt ?? 0
    const marker = markerPath()
    if (!shouldRunReindex(requested, readExecutedMarker(marker))) return
    if (typeof slotApi?.requestReindex !== 'function') {
      log('warn', 'tlmemory 没有暴露 requestReindex（版本偏旧），跳过面板请求的重建')
      return
    }
    try {
      const message = await slotApi.requestReindex(true)
      if (message.startsWith(REINDEX_SUCCESS_PREFIX)) {
        writeExecutedMarker(marker, requested)
        log('info', message)
      } else {
        // 没真跑成（提供方未就绪 / 维度不符）：不写标记，下次启动再试一次
        log('warn', message)
      }
    } catch (error) {
      log('error', `重建向量索引失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const build = async (): Promise<void> => {
    const current = readConfig()
    const { enabled, mode } = decide()
    if (!enabled || mode === 'off') {
      log('info', `未启用（enabled=${enabled}, mode=${mode}），召回保持纯 FTS`)
      return
    }

    const modelDir = resolveModelDir(current)
    const identity = resolveModelIdentity(modelDir)
    const scriptPath =
      typeof current.sidecarScript === 'string' && current.sidecarScript.trim() !== ''
        ? current.sidecarScript.trim()
        : path.join(resolvePackageRoot(), 'sidecar', 'server.py')

    const sidecar = new Sidecar({
      pythonPath: resolvePythonPath(current),
      scriptPath,
      modelDir,
      idleTimeoutSec: resolveNumber(current.idleTimeoutSec, CONFIG_DEFAULTS.idleTimeoutSec, 30, 24 * 3600),
      threads: resolveNumber(current.threads, CONFIG_DEFAULTS.threads, 1, 8),
      maxRestarts: resolveNumber(current.maxRestarts, CONFIG_DEFAULTS.maxRestarts, 0, 10),
      log,
    })

    const instance = new SidecarProvider(sidecar, identity.modelId, identity.dim)
    const slot = await loadProviderSlotApi()
    if (slot === null) {
      log('error', '找不到提供方槽位（tlmemory 未安装），向量通道不会生效')
      return
    }
    slotApi = slot
    unregisterProvider = slot.registerProvider({
      provider: instance,
      mode,
      topK: resolveNumber(current.topK, CONFIG_DEFAULTS.topK, 5, 200),
      minScore: resolveNumber(current.minScore, CONFIG_DEFAULTS.minScore, -1, 1),
    })
    provider = instance
    log('info', `已注册向量提供方 ${identity.modelId} (${identity.dim}d)，mode=${mode}，modelDir=${modelDir}`)

    if (current.autoStart !== false) {
      // 不 await：见文件头第 1 条
      void instance.warmup().then((ok) => {
        if (!ok) {
          if (!disposed) log('warn', `侧车未就绪：${instance.sidecarStatus().detail ?? '未知原因'}（召回仍走 FTS）`)
          return
        }
        return runPendingReindex()
      })
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    try {
      unregisterProvider()
    } catch {
      /* 槽位可能已被别人清掉 */
    }
    unregisterProvider = () => {}
    const instance = provider
    provider = undefined
    if (instance !== undefined) {
      void instance.stop().catch(() => {})
    }
  }

  const teardownTools = registerTlembedTools(ctx as unknown as Context, {
    provider: () => provider,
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
      effect(() => finalize, 'tlembed: sidecar lifecycle')
      return finalize
    }
  } catch {
    /* 没有 effect 服务就退回返回 disposer */
  }
  return finalize
}
