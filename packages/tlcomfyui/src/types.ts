// packages/tlcomfyui/src/types.ts
//
// 类型与错误契约。
//
// 这里的 ComfyGraph 刻意用「API format」（{ nodeId: { class_type, inputs } }），
// 而不是 ComfyUI 前端的 UI format（nodes/links/subgraph）：只有 API format 能直接
// POST 到 /prompt，而 UI format 需要前端展开 subgraph 才能执行。

/** 支持的画幅档位（工具参数里给模型看的枚举值） */
export type AspectRatioKey =
  | '1:1'
  | '2:3'
  | '3:2'
  | '3:4'
  | '4:3'
  | '9:16'
  | '16:9'
  | '21:9'

/** 单个 ComfyUI 节点（API format） */
export interface ComfyNode {
  class_type: string
  inputs: Record<string, unknown>
}

/** 整张图：节点 id → 节点。id 里带冒号的是 subgraph 展开后的内部节点（如 "459:451"） */
export type ComfyGraph = Record<string, ComfyNode>

/** tlcomfyui_paint 的入参 */
export interface PaintArgs {
  prompt: string
  aspect_ratio?: string
  negative_prompt?: string
  seed?: number
  steps?: number
  /** 提示词引导强度，1~10；不传走配置默认（模板 2.5） */
  cfg?: number
  /** 质量档：1k / 2k / 4k。只决定 megapixels + upscale 的默认值 */
  quality?: string
  megapixels?: number
  upscale?: boolean
  /**
   * 图生图起点：本地图片绝对路径（宿主会把它推进 ComfyUI 的 input/）。
   * 给了它就不再按画幅出空 latent，底座由原图编码得到。
   */
  source_path?: string
  /** 重绘强度（0.05~1），只在图生图时有意义；不传默认 0.6 */
  strength?: number
  /** 局部重绘遮罩：本地图片绝对路径，白区重画、黑区保留 */
  mask_path?: string
}

/** 解析后的运行时配置（每次调用现读，不缓存快照） */
export interface ResolvedConfig {
  baseUrl: string
  outputDir: string
  defaultNegative: string
  defaultAspectRatio: AspectRatioKey
  /** 提示词优化用的 provider 覆盖（留空自动取第一个） */
  optimizeProvider: string
  /** 提示词优化用的 model 覆盖（留空自动取第一个） */
  optimizeModel: string
  /** ComfyUI 安装目录（空 = 自动解析 Comfy Desktop 清单） */
  comfyInstallPath: string
  /** 出图前是否自动拉起 ComfyUI */
  autoStartComfy: boolean
  /** 拉起 ComfyUI 时追加的参数（空格分隔） */
  comfyExtraArgs: string
  /** 未指定 quality 时的默认质量档 */
  defaultQuality: string
  megapixels: number
  maxMegapixels: number
  steps: number
  cfg: number
  samplerName: string
  scheduler: string
  upscale: boolean
  upscaleModel: string
  unetName: string
  clipName: string
  vaeName: string
  filenamePrefix: string
  timeoutMs: number
  pollMs: number
  /** API 生图网关根地址（OpenAI 兼容，末尾不带 /） */
  apiBaseUrl: string
  /** 密钥环境变量名，同时用作 ~/.dsh/.credentials.yaml 里的键名 */
  apiKeyEnv: string
  /** 明文密钥（留空 = 走环境变量 / 凭据文件） */
  apiKey: string
  /** 凭据文件路径（留空 = ~/.dsh/.credentials.yaml）；测试用它把密钥解析指到空文件 */
  credentialsFile?: string
  /** 生图模型清单（逗号分隔，面板下拉直接展示） */
  apiModels: string
  /** 面板默认选中的生图模型 */
  defaultApiModel: string
  /** 型号出不了目标尺寸时是否自动换到同族大尺寸型号（默认 true） */
  apiAutoModelUpgrade: boolean
  /** 单次 API 生图超时（毫秒） */
  apiTimeoutMs: number
}

/** 一次成功的生图结果 */
export interface PaintResult {
  path: string
  metaPath: string
  filename: string
  width: number
  height: number
  baseWidth: number
  baseHeight: number
  seed: number
  promptId: string
  ratioLabel: string
  /** 实际生效的质量档（1k/2k/4k）；未指定时为 null */
  quality: string | null
  megapixels: number
  /** 实际生效的提示词引导强度 */
  cfg: number
  upscaled: boolean
  elapsedMs: number
  models: {
    unet: string
    clip: string
    vae: string
    upscaleModel: string | null
  }
  warnings: string[]
}

/**
 * 错误分类。
 *
 * 分类不是为了好看：每一类都对应一句能据以行动的中文提示——
 * 让模型把「ComfyUI 没起来」和「模型文件名对不上」原样转述给用户，
 * 而不是抛一段 ECONNREFUSED 让用户自己猜。
 */
export type ComfyErrorCode =
  | 'config'
  | 'offline'
  | 'timeout'
  | 'crashed'
  | 'execution'
  | 'http'
  | 'empty'
  | 'models'

const HINTS: Record<ComfyErrorCode, string> = {
  config: '插件配置有问题（提示词为空 / 工作流模板损坏）',
  offline: 'ComfyUI 没有在运行，或地址不对：确认 127.0.0.1:8188 在监听（设置页 baseUrl 可改）',
  timeout: '等待超时：任务可能仍在 ComfyUI 队列里，去 http://127.0.0.1:8188 看队列，或调大 timeoutMs',
  crashed: 'ComfyUI 在生成过程中断开——几乎总是显存/内存不足（Qwen-Image 2.1 + 4x 超分很吃内存），重启 ComfyUI 后降低 megapixels 或关闭 upscale 再试',
  execution: 'ComfyUI 执行节点时报错，详情见下方 node 错误',
  http: 'ComfyUI 返回了非预期状态码',
  empty: '任务跑完了但没有产出图像（检查 SaveImage 节点接线）',
  models: '工作流里写的模型文件在本机 ComfyUI 里不存在',
}

export class ComfyError extends Error {
  readonly code: ComfyErrorCode
  readonly hint: string
  readonly detail?: string

  constructor(code: ComfyErrorCode, message: string, detail?: string) {
    super(message)
    this.name = 'ComfyError'
    this.code = code
    this.hint = HINTS[code]
    this.detail = detail
  }
}

// ---------------------------------------------------------------------------
// Cordis 宿主服务声明合并（只声明本插件实际消费的两个服务）
//
// cordis 的 Context 本身不认识 logger / tools —— 它们是 DSH 宿主挂上去的服务。
// 不做这层声明就得在每个调用点写 `(ctx as any).logger`，那就把「拼错服务名」
// 这类错误从编译期推到了线上。tlsearch / tlmemory / tlnotify 用的是同一套声明。
// ---------------------------------------------------------------------------
declare module 'cordis' {
  interface Context {
    logger?: {
      info: (...args: unknown[]) => void
      warn: (...args: unknown[]) => void
      error: (...args: unknown[]) => void
    }
    tools?: {
      /**
       * 注册工具，返回精确注销器（宿主内部走 Cordis effect，随上下文销毁自动回收）。
       * 调用时必须保留接收者（`ctx.tools.register(def)`），摘下来单调用会丢 this。
       */
      register: (tool: unknown) => () => void
    }
    /**
     * Harness Web 载体（浏览器 HTTP 服务）。
     *
     * 画布面板的所有数据都从同源 HTTP 端点来（见 canvas.ts 的注释：
     * ComfyUI 的 8188 不带 CORS 头，浏览器直连会被拦掉）。纯 Host profile
     * 没有这个服务，所以它是可选的——没它时画布端点跳过，工具照常可用。
     */
    webServer?: {
      register: (route: {
        kind: 'exact' | 'prefix'
        path: string
        resource: (request: Request, peer?: unknown) => Promise<Response>
      }) => () => void
    }
  }
}

/** 供工具层直接渲染的错误文本：一行结论 + 一行修复建议 + 可选细节 */
export function describeError(error: unknown): string {
  if (error instanceof ComfyError) {
    const lines = [`❌ 生成失败（${error.code}）：${error.message}`, `修复：${error.hint}`]
    if (error.detail) lines.push(`细节：${error.detail}`)
    return lines.join('\n')
  }
  if (error instanceof Error) return `❌ 生成失败：${error.message}`
  return `❌ 生成失败：${String(error)}`
}
