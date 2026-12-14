// packages/tlcomfyui/src/index.ts
//
// 插件入口：配置 schema + 工具注册。
//
// 装配期只做两件事，且任何一步失败都不允许拖垮 profile 装载：
//   1. 打印一行可核对的生效配置（地址、出图目录、默认分辨率/步数/超分）；
//   2. 注册 tlcomfyui_paint（ctx.tools 未就绪时告警降级，绝不抛错）。
//
// 这里**不做连通性探测**：ComfyUI 没开的时候插件照样能装、能列在工具清单里，
// 调用时返回分类错误（offline）。把「没装 ComfyUI」变成「装不上插件」是更糟的失败。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { Context } from 'cordis'
import Schema from 'schemastery'

import { DEFAULT_NEGATIVE, DEFAULT_QUALITY, QUALITY_KEYS, RATIO_KEYS, resolveQuality } from './graph.js'
import type { QualityKey } from './graph.js'
import { registerCanvasRoutes, type WebServerLike } from './canvas.js'
import { ComfySupervisor, discoverLaunchSpec, splitArgs } from './comfyui-process.js'
import type { LlmLike } from './optimize.js'
import { createPaintTool, PAINT_TOOL_NAME, type PaintToolRuntime } from './tool.js'
import type { AspectRatioKey, ResolvedConfig } from './types.js'

/**
 * 拉起 ComfyUI 时的默认追加参数。
 * `--disable-assets` 是必需的：assets 系统会独占 `<install>/ComfyUI/user/comfyui.db`，
 * 而 Comfy Desktop 起的实例常年持有这个库，两边并存时后起的一方会
 * `ASSETS_STARTUP_FAILED: in_use` 直接退出。关掉 assets 不影响出图。
 */
const DEFAULT_COMFY_EXTRA_ARGS = '--disable-assets'

export { ComfyClient, readPngSize } from './comfy.js'
export type { ComfyClientOptions, OutputImage } from './comfy.js'
export {
  DEFAULT_NEGATIVE,
  RATIO_KEYS,
  RATIO_LABELS,
  buildGraph,
  cloneGraph,
  pickOutputImages,
  randomSeed,
  resolveRatio,
} from './graph.js'
export type { BuildOptions, BuildResult } from './graph.js'
export { loadTemplate, resetTemplateCache, runPaint } from './pipeline.js'
export type { RunOptions } from './pipeline.js'
export { CANVAS_ROUTE, registerCanvasRoutes } from './canvas.js'
export type { CanvasDeps, WebServerLike } from './canvas.js'
export { hasWebSocket, socketUrl, watchProgress } from './progress.js'
export { ComfySupervisor, discoverLaunchSpec, splitArgs } from './comfyui-process.js'
export type { ComfyPhase, ComfyState, DiscoverOptions, LaunchSpec, SupervisorOptions } from './comfyui-process.js'

// 优化器的纯函数：给排障脚本 / 自检跑「同一段模型输出经过兜底后长什么样」用
export {
  OPTIMIZE_SYSTEM_PROMPT,
  ensureOriginalIntent,
  intentCoverage,
  optimizePrompt,
  parseOptimizedPrompts,
  stripConflictingNegatives,
} from './optimize.js'
export type { ProgressSnapshot, WatchOptions } from './progress.js'
export { PAINT_TOOL_DESCRIPTION, PAINT_TOOL_NAME, TOOL_RESULT_SCHEMA, createPaintTool, renderResult } from './tool.js'
export type { PaintToolRuntime, ToolResultEnvelope, ToolTextBlock } from './tool.js'
export { ComfyError, describeError } from './types.js'
export type { ComfyErrorCode, ComfyGraph, ComfyNode, PaintArgs, PaintResult, ResolvedConfig } from './types.js'

/** 插件配置（设置页表单 + 装载期校验） */
export interface PluginConfig {
  baseUrl?: string
  outputDir?: string
  defaultAspectRatio?: AspectRatioKey
  /** 未指定 quality 时的默认质量档：1k / 2k / 4k */
  defaultQuality?: QualityKey
  megapixels?: number
  maxMegapixels?: number
  steps?: number
  cfg?: number
  samplerName?: string
  scheduler?: string
  upscale?: boolean
  upscaleModel?: string
  unetName?: string
  clipName?: string
  vaeName?: string
  filenamePrefix?: string
  defaultNegative?: string
  optimizeProvider?: string
  optimizeModel?: string
  /** ComfyUI 安装目录（留空 = 从 Comfy Desktop 的 installations.json 自动解析） */
  comfyInstallPath?: string
  /** 出图前自动拉起 ComfyUI（画布与工具都会用到） */
  autoStartComfy?: boolean
  /** 插件卸载时是否顺带关掉自己拉起的 ComfyUI（默认否：用户可能还要用它的界面） */
  stopComfyOnExit?: boolean
  /** 拉起 ComfyUI 时追加的命令行参数（空格分隔，默认 --disable-assets，避开与 Desktop 实例的数据库互斥） */
  comfyExtraArgs?: string
  timeoutMs?: number
  pollMs?: number
  /** API 生图网关（OpenAI 兼容，走 /images/generations） */
  apiBaseUrl?: string
  /** 密钥的环境变量名；同时用作 ~/.dsh/.credentials.yaml 的键名 */
  apiKeyEnv?: string
  /** 明文密钥（通常留空，交给环境变量 / 凭据文件） */
  apiKey?: string
  /** 凭据文件路径（留空 = ~/.dsh/.credentials.yaml）；一般不用改 */
  credentialsFile?: string
  /** 生图模型清单（逗号分隔） */
  apiModels?: string
  /** 面板默认选中的生图模型 */
  defaultApiModel?: string
  /** 型号出不了目标尺寸时，是否自动换到同族大尺寸型号（gpt-image 2.5 → 2.6），默认 true */
  apiAutoModelUpgrade?: boolean
  /** 单次 API 生图超时（毫秒） */
  apiTimeoutMs?: number
}

/**
 * 默认出图目录。
 *
 * 刻意不用 `process.cwd()`：DSH 的 cwd 是会话工作区，可能是任何一个 git 仓库，
 * 往别人的仓库里丢 PNG 是污染。统一收在用户目录下的 .dsh 里，路径可预测。
 */
function defaultOutputDir(): string {
  return path.join(os.homedir(), '.dsh', 'tlcomfyui', 'output')
}

export const Config: Schema<PluginConfig> = Schema.object({
  baseUrl: Schema.string()
    .default('http://127.0.0.1:8188')
    .description('ComfyUI 服务根地址。默认本机 8188；填远端地址时记得先打通端口转发'),
  outputDir: Schema.string()
    .default('')
    .description('出图目录（绝对路径）。留空 = 用户目录下的 .dsh/tlcomfyui/output'),
  defaultAspectRatio: Schema.union([...RATIO_KEYS])
    .default('9:16')
    .description('未指定 aspect_ratio 时的默认画幅：9:16 竖屏壁纸 / 16:9 / 1:1 / 3:4 / 4:3'),
  defaultQuality: Schema.union([...QUALITY_KEYS])
    .default(DEFAULT_QUALITY)
    .description(
      '默认出图质量档：1k（750×1334，不过超分，最快）/ 2k（1500×2668，底座 0.25MP + 4x）/ 4k（2164×3848，底座 0.52MP + 4x，约 25 MB、5 分钟）',
    ),
  megapixels: Schema.number()
    .min(0.1)
    .max(2)
    .default(0.5)
    .description(
      '**手动**基础分辨率（百万像素，超分之前）——只在显式传 megapixels 且没给 quality 时生效；平时请用 defaultQuality',
    ),
  maxMegapixels: Schema.number()
    .min(0.1)
    .max(4)
    .default(2)
    .description('单次调用的 megapixels 上限（护栏）。内存吃紧的机器保持在 1 以下'),
  steps: Schema.number().min(1).max(60).default(25).description('KSampler 采样步数'),
  cfg: Schema.number()
    .min(0)
    .max(10)
    .default(2.5)
    .description('CFG。对齐用户导出的工作流（2.5）；调低会更「乖」但细节变少'),
  samplerName: Schema.string().default('euler').description('采样器名（KSampler.sampler_name）'),
  scheduler: Schema.string().default('simple').description('调度器名（KSampler.scheduler）'),
  upscale: Schema.boolean()
    .default(true)
    .description('**手动**超分开关——只在没给 quality 时生效；平时请用 defaultQuality'),
  upscaleModel: Schema.string()
    .default('4x-UltraSharp.pth')
    .description('超分模型文件名；本机不存在时自动换成本机第一个可用模型'),
  unetName: Schema.string()
    .default('')
    .description('UNet GGUF 文件名。留空 = 用工作流模板里的值；本机没有时自动换成本机第一个'),
  clipName: Schema.string()
    .default('')
    .description('CLIP 文件名。留空 = 用工作流模板里的值；本机没有时自动换成本机第一个'),
  vaeName: Schema.string().default('').description('VAE 文件名。留空 = 用工作流模板里的值'),
  filenamePrefix: Schema.string().default('Qwen_image_2.1').description('产物文件名前缀（会自动补时间戳与 seed）'),
  /* ---------------------------------------------------------------- API 生图 */
  apiBaseUrl: Schema.string()
    .default('https://media.a6api.net/v1')
    .description('API 生图网关（OpenAI 兼容，走 /images/generations）。默认取本机 gpt-image 提供商的 baseURL'),
  apiKeyEnv: Schema.string()
    .default('GPT_IMAGE_API_KEY')
    .description('密钥的环境变量名；环境变量缺失时会再读 ~/.dsh/.credentials.yaml 里的同名键'),
  apiKey: Schema.string().default('').description('明文密钥（通常留空，交给环境变量 / 凭据文件）'),
  credentialsFile: Schema.string().default('').description('凭据文件路径。留空 = ~/.dsh/.credentials.yaml'),
  apiModels: Schema.string()
    .default('gpt-image-2.6-flare,gpt-image-2.5-flare,gpt-image-2.5,gpt-image-2.6-sunburst,gpt-image-2.5-sunburst,gpt-image-2')
    .description('生图模型清单（逗号分隔，面板下拉按此顺序展示）'),
  defaultApiModel: Schema.string().default('gpt-image-2.6-flare').description('面板默认选中的 API 生图模型'),
  apiAutoModelUpgrade: Schema.boolean()
    .default(true)
    .description(
      '选中的型号出不了目标尺寸时（如 gpt-image-2.5-* 只认三档），自动改用同族能出大图的型号（2.5 → 2.6）并在面板说明；关掉则退到三档并只告警',
    ),
  apiTimeoutMs: Schema.number()
    .default(180_000)
    .description('单次 API 生图超时（毫秒）；实测 40~90 秒出图，默认 180s'),
  defaultNegative: Schema.string()
    .default(DEFAULT_NEGATIVE)
    .description('未指定 negative_prompt 时使用的负向提示词'),
  optimizeProvider: Schema.string()
    .default('')
    .description('提示词优化用的 provider（留空 = 自动取宿主第一个 provider）'),
  optimizeModel: Schema.string()
    .default('')
    .description('提示词优化用的模型 id（留空 = 自动取该 provider 的第一个模型）'),
  comfyInstallPath: Schema.string()
    .default('')
    .description(
      'ComfyUI 安装目录（含 ComfyUI/main.py 的那一层）。留空 = 从 Comfy Desktop 的 installations.json 自动解析，通常无需填写',
    ),
  autoStartComfy: Schema.boolean()
    .default(true)
    .description('出图前发现 ComfyUI 没开就自动拉起（画布与 tlcomfyui_paint 都生效）；关掉则只报离线错误'),
  stopComfyOnExit: Schema.boolean()
    .default(false)
    .description('插件卸载/宿主退出时是否关掉由本插件拉起的 ComfyUI。默认否，免得把用户正在用的界面掐掉'),
  comfyExtraArgs: Schema.string()
    .default('--disable-assets')
    .description(
      '拉起 ComfyUI 时追加的参数（空格分隔）。默认 --disable-assets：Desktop 起的实例会独占 user/comfyui.db，' +
        '关掉 assets 才能两边并存；想复用同一数据库就清空并确保只留一个实例',
    ),
  timeoutMs: Schema.number()
    .min(30_000)
    .max(3_600_000)
    .default(600_000)
    .description('等待出图的总超时（毫秒）。4K + 超分在笔记本上可能 3-5 分钟'),
  pollMs: Schema.number().min(300).max(10_000).default(1500).description('轮询 /history 的间隔（毫秒）'),
})

/** Cordis 插件名（日志与补丁里显示的名字；包名是 dsh-plugin-tlcomfyui） */
export const name = 'tlcomfyui'

/**
 * 依赖注入。
 *
 * 必须把 `webServer` 也声明出来：声明过的服务名才允许在 apply 里直接读，
 * 未声明时 cordis 的 Context（Proxy）读它会**抛** `cannot get property "x" without inject`
 * ——而 `ctx.get()` 反射对未声明的服务名返回 `undefined`，于是上一版即便反射取到了
 * 「没有 webServer」，延迟挂载又去读 `ctx.using` 再抛一次，整条 fiber 变 failed。
 * 声明之后 cordis 会等这两个服务就绪再执行 apply，这两条路都不再需要赌顺序。
 */
export const inject = ['tools', 'webServer']

function clamp(value: number, min: number, max: number, fallback: number): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(max, Math.max(min, numeric))
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback
}

/**
 * 把（可能来自 schema 校验、也可能是 `apply` 收到的原始对象）配置解析成运行时配置。
 *
 * 每次调用现解析：配置项全是标量，解析成本可以忽略，换来的是「改配置不用重启插件」
 * （宿主若替换了 `ctx.fiber.config`，下一次调用就能读到新值）。
 */
export function resolveConfig(raw: PluginConfig | undefined): ResolvedConfig {
  const input = raw ?? {}
  const ratio = (RATIO_KEYS as readonly string[]).includes(String(input.defaultAspectRatio))
    ? (input.defaultAspectRatio as AspectRatioKey)
    : '9:16'
  const configuredOutput = typeof input.outputDir === 'string' ? input.outputDir.trim() : ''
  const qualityKey = resolveQuality(
    typeof input.defaultQuality === 'string' ? input.defaultQuality : DEFAULT_QUALITY,
  ).key

  return {
    baseUrl: text(input.baseUrl, 'http://127.0.0.1:8188').replace(/\/+$/, ''),
    outputDir: configuredOutput.length > 0 ? configuredOutput : defaultOutputDir(),
    defaultNegative: typeof input.defaultNegative === 'string' ? input.defaultNegative : DEFAULT_NEGATIVE,
    optimizeProvider: typeof input.optimizeProvider === 'string' ? input.optimizeProvider.trim() : '',
    optimizeModel: typeof input.optimizeModel === 'string' ? input.optimizeModel.trim() : '',
    comfyInstallPath: typeof input.comfyInstallPath === 'string' ? input.comfyInstallPath.trim() : '',
    comfyExtraArgs:
      typeof input.comfyExtraArgs === 'string' ? input.comfyExtraArgs.trim() : DEFAULT_COMFY_EXTRA_ARGS,
    autoStartComfy: input.autoStartComfy !== false,
    defaultAspectRatio: ratio,
    defaultQuality: qualityKey ?? DEFAULT_QUALITY,
    megapixels: clamp(input.megapixels ?? 0.5, 0.1, 2, 0.5),
    maxMegapixels: clamp(input.maxMegapixels ?? 2, 0.1, 4, 2),
    steps: Math.round(clamp(input.steps ?? 25, 1, 60, 25)),
    cfg: clamp(input.cfg ?? 2.5, 0, 10, 2.5),
    samplerName: text(input.samplerName, 'euler'),
    scheduler: text(input.scheduler, 'simple'),
    upscale: input.upscale !== false,
    upscaleModel: text(input.upscaleModel, '4x-UltraSharp.pth'),
    unetName: typeof input.unetName === 'string' ? input.unetName.trim() : '',
    clipName: typeof input.clipName === 'string' ? input.clipName.trim() : '',
    vaeName: typeof input.vaeName === 'string' ? input.vaeName.trim() : '',
    filenamePrefix: text(input.filenamePrefix, 'Qwen_image_2.1'),
    timeoutMs: Math.round(clamp(input.timeoutMs ?? 600_000, 30_000, 3_600_000, 600_000)),
    pollMs: Math.round(clamp(input.pollMs ?? 1500, 300, 10_000, 1500)),
    apiBaseUrl: text(input.apiBaseUrl, 'https://media.a6api.net/v1').replace(/\/+$/, ''),
    apiKeyEnv: text(input.apiKeyEnv, 'GPT_IMAGE_API_KEY'),
    apiKey: typeof input.apiKey === 'string' ? input.apiKey.trim() : '',
    apiModels: text(input.apiModels, 'gpt-image-2.6-flare,gpt-image-2.5-flare,gpt-image-2.5,gpt-image-2.6-sunburst,gpt-image-2.5-sunburst,gpt-image-2'),
    defaultApiModel: text(input.defaultApiModel, 'gpt-image-2.6-flare'),
    apiAutoModelUpgrade: input.apiAutoModelUpgrade !== false,
    apiTimeoutMs: Math.round(clamp(input.apiTimeoutMs ?? 600_000, 10_000, 900_000, 600_000)),
  }
}

/** 宿主 logger 的结构化视图（只声明用到的三个方法） */
type HostLogger = {
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
}

/**
 * 反射取服务：读一个没在 `inject` 里声明、也不是自有属性的服务名时，
 * cordis 的 Context（Proxy）会**抛** `Error: cannot get property "x" without inject`
 * （见 `@deepseek-ai/cordis/lib/index.js` 的 get 陷阱），`?.` 挡不住抛异常的 getter。
 * apply 阶段抛异常 → 整个 fiber 变 failed → 工具与路由都不会出现，且只有一行宿主日志。
 * `ctx.get(name)` 是反射入口：取不到返回 `undefined` 而不抛。
 */
function peekService(ctx: Context, name: string): unknown {
  try {
    const getter = (ctx as unknown as { get?: (key: string) => unknown }).get
    if (typeof getter === 'function') return getter.call(ctx, name)
  } catch {
    /* 宿主版本没有 ctx.get：退回下面的直读 */
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[name]
  } catch {
    return undefined
  }
}

/** 装配期 safe 取 logger：某些宿主版本里它只走 store，直读会抛 */
function resolveLogger(ctx: Context): HostLogger | undefined {
  const found = peekService(ctx, 'logger')
  return found && typeof found === 'object' ? (found as HostLogger) : undefined
}

/**
 * 装配信标。
 *
 * 宿主里 apply 抛异常只会把 fiberPhase 变成 failed，外加一行没有堆栈的 diagnostic。
 * 往临时目录落一行小字，是唯一能在真机上事后看到「apply 走到哪一步、死在哪一句」的办法
 * （tlembed 用同一招：`%LOCALAPPDATA%\Temp\tlembed-apply.log`）。
 * 写失败一律忽略——信标绝不能反过来影响装配。
 */
function beacon(stage: string, detail?: string): void {
  try {
    const line = `${new Date().toISOString()} ${stage} pid=${process.pid}${detail ? ` ${detail}` : ''}\n`
    fs.appendFileSync(path.join(os.tmpdir(), 'tlcomfyui-apply.log'), line, 'utf8')
  } catch {
    /* 信标失败不影响装配 */
  }
}

/** 装配期打印一行可核对的生效配置（不打印提示词，也绝不会有密钥） */
function logEffective(logger: HostLogger | undefined, config: ResolvedConfig, prefix = '装配'): void {
  logger?.info?.(
    `[tlcomfyui] ${prefix}: ${config.baseUrl} → ${config.outputDir}` +
      ` ratio=${config.defaultAspectRatio} quality=${config.defaultQuality} mp=${config.megapixels}(max ${config.maxMegapixels})` +
      ` steps=${config.steps} cfg=${config.cfg} sampler=${config.samplerName}/${config.scheduler}` +
      ` upscale=${config.upscale ? config.upscaleModel : 'off'} timeout=${config.timeoutMs}ms`,
  )
}

/**
 * 插件装配。
 *
 * @param ctx    Cordis 上下文（宿主已挂载 tools 服务）
 * @param config 由 Config schema 校验后的配置
 * @returns      幂等注销函数（宿主不消费也无副作用残留，真正的卸载走 ctx.on('dispose')）
 */
export function apply(ctx: Context, config: PluginConfig = {}): () => void {
  try {
    const dispose = runApply(ctx, config)
    beacon('ok')
    return dispose
  } catch (error) {
    /* 最后一道闸：装配期任何抛错都不许把整条 profile 拖成 failed */
    beacon('error', error instanceof Error ? `${error.name}: ${error.message}` : String(error))
    resolveLogger(ctx)?.error?.('[tlcomfyui] 装配失败（已隔离，不再拖垮整条 profile）:', error)
    return () => {}
  }
}

/** 真实装配体；抛错由 apply 兜住并落信标 */
function runApply(ctx: Context, config: PluginConfig): () => void {
  beacon('start')
  const fiber = (ctx as unknown as { fiber?: { config?: unknown } }).fiber
  /** 双路回读：优先宿主当前 config（配置改动即时可见），退回 apply 收到的对象 */
  const readConfig = (): ResolvedConfig => {
    const current = fiber?.config
    return resolveConfig((current && typeof current === 'object' ? current : config) as PluginConfig)
  }

  const logger = resolveLogger(ctx)

  logEffective(logger, readConfig())

  const runtime: PaintToolRuntime = {
    config: readConfig,
    log: (message) => logger?.info?.(message),
  }

  // ── ComfyUI 进程监护：按需创建，解析不到安装目录也不影响插件装配 ──────────
  let supervisor: ComfySupervisor | null = null
  const getSupervisor = (): ComfySupervisor | undefined => {
    if (supervisor) return supervisor
    try {
      const current = readConfig()
      const spec = discoverLaunchSpec({
        installPath: current.comfyInstallPath || undefined,
        extraArgs: splitArgs(current.comfyExtraArgs),
      })
      supervisor = new ComfySupervisor({
        baseUrl: current.baseUrl,
        spec,
        log: (message) => logger?.info?.(message),
        onState: (state) => {
          if (state.phase === 'error') logger?.warn?.(`[tlcomfyui] ComfyUI ${state.detail}${state.error ? `：${state.error}` : ''}`)
        },
      })
      logger?.info?.(
        `[tlcomfyui] ComfyUI 监护就绪 installPath=${spec?.installPath ?? '(未解析到，启动按钮会报错)'} autoStart=${current.autoStartComfy}`,
      )
      return supervisor
    } catch (error) {
      logger?.error?.('[tlcomfyui] 进程监护初始化失败（画布其余功能不受影响）:', error)
      return undefined
    }
  }

  // ── 两半各自独立：谁没就绪都不拖累另一半 ─────────────────────────────
  // 先挂画布端点，再挂工具。这样 `ctx.tools` 缺失时画布还能用，
  // `webServer` 缺失时（纯 Host profile）对话侧工具照常。
  const disposers: Array<() => void> = []

  const mountCanvas = (server: WebServerLike): void => {
    try {
      disposers.push(
        registerCanvasRoutes(server, {
          config: readConfig,
          log: (message) => logger?.info?.(message),
          comfy: getSupervisor,
          autoStartComfy: () => readConfig().autoStartComfy,
          // llm 同样走反射：inject 里没声明它，直读会抛（见 peekService 注释）
          llm: () => peekService(ctx, 'llm') as LlmLike | undefined,
          llmRoute: () => {
            const current = readConfig()
            return {
              provider: current.optimizeProvider || undefined,
              model: current.optimizeModel || undefined,
            }
          },
        }),
      )
    } catch (error) {
      logger?.error?.('[tlcomfyui] 画布端点挂载失败（对话侧工具不受影响）:', error)
    }
  }

  /**
   * 取 webServer **必须走反射**。
   *
   * 本插件 `inject` 只有 `['tools']`；cordis 的 Context 是 Proxy，读一个没声明的服务名
   * 会直接抛 `Error: cannot get property "webServer" without inject`，而 apply 抛出会让
   * 整个 fiber 变 failed —— 现象就是「工具表里没有 tlcomfyui_paint、/tlcomfyui-canvas/*
   * 全 404、宿主日志里也没有一行（只有启动时的 failed）」。所以用 `ctx.get()` 反射读。
   */
  // `inject` 里已声明 webServer，cordis 会等它就绪再调用 apply，这里必然可取。
  // 上一版为了「晚挂载」去读 `ctx.using` / `ctx.inject`：这两个都不是 Context 的自有属性，
  // 直读同样抛 `cannot get property "using" without inject` —— 正是 v0.2.0 fiber failed 的死因。
  // 依赖顺序交给 cordis 声明式解决，代码里不再赌服务先后。
  const webServer = peekService(ctx, 'webServer') as WebServerLike | undefined
  if (webServer && typeof webServer.register === 'function') {
    mountCanvas(webServer)
  } else {
    logger?.warn?.('[tlcomfyui] 没有 webServer 服务：画布面板不可用（对话侧工具正常）')
  }

  const tools = peekService(ctx, 'tools') as { register?: (tool: unknown) => () => void } | undefined
  if (typeof tools?.register === 'function') {
    /**
     * 注册必须保持「带接收者的调用」。
     *
     * dsh-tools 的 register 内部读 `this.layers`；把方法摘下来单独调用
     * （`const register = ctx.tools.register`）会丢接收者 →
     * `TypeError: Cannot read properties of undefined (reading 'layers')`，
     * 而异常发生在 apply 阶段会让整条 profile 装载失败。
     */
    disposers.push(tools.register(createPaintTool(runtime)))
  } else {
    logger?.warn?.('[tlcomfyui] ctx.tools 未就绪，跳过工具注册（画布端点不受影响）')
  }

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const disposer of disposers.reverse()) {
      try {
        disposer()
      } catch (error) {
        logger?.error?.('[tlcomfyui] 注销异常（已隔离）:', error)
      }
    }
    try {
      // stopComfyOnExit 只影响「我们自己拉起的那个进程」，默认不动它：
      // 用户可能正开着 ComfyUI 界面在画图，插件卸载顺手杀掉会很讨厌。
      const raw = ((fiber?.config ?? config) ?? {}) as PluginConfig
      supervisor?.dispose(raw.stopComfyOnExit === true)
    } catch {
      /* 忽略 */
    }
    logger?.info?.(`[tlcomfyui] 插件已注销（工具 ${PAINT_TOOL_NAME}、画布端点均已摘除）`)
  }

  ctx.on('dispose', dispose)
  return dispose
}
