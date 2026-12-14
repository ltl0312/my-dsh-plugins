// packages/tlcomfyui/src/canvas.ts
//
// 「无限画布」面板的宿主半边：给浏览器里的画布面板提供三个 HTTP 端点。
//
// 为什么走 webServer 而不是让浏览器直连 ComfyUI：
//   ComfyUI 的 8188 与 Harness Web 界面不同源，且不带 CORS 头，fetch 会被浏览器拦掉；
//   而画布要读图列表、要触发生图、要回报进度，全都需要宿主进程的能力（读 output 目录、
//   复用 runPaint 的模型校正与错误分类）。所以画布只跟同源的 /tlcomfyui-canvas 说话。
//
// 路由注册成 prefix：'/tlcomfyui-canvas'。宿主按 exact → 最长 prefix → fallback 匹配，
// 所以这条 prefix 一定先于 SPA 兜底命中，不会把界面路由吃掉。

import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'

import { QUALITY_KEYS, QUALITY_PRESETS, RATIO_LABELS, resolveQuality } from './graph.js'
import {
  API_MODEL_NOTES,
  MAX_API_EDGE,
  API_SIZE_TABLE,
  ApiEngineError,
  QUALITY_SHORT_EDGE,
  editViaApi,
  QUALITY_LONG_EDGE,
  generateViaApi,
  legalSizeFor,
  parseModels,
  resolveApiKey,
  sizeFidelity,
  sizeForRatio,
} from './api-engine.js'
import type { ComfyState } from './comfyui-process.js'
import { optimizePrompt, type LlmLike } from './optimize.js'
import {
  capTextFor,
  discoverProviders,
  looksLikeImageModel,
  pickImageModels,
  readCaps,
  recordCap,
  suggestModel,
} from './providers.js'
import type { ProviderEntry } from './providers.js'
import { runPaint } from './pipeline.js'
import { watchProgress, type ProgressSnapshot } from './progress.js'
import { ComfyError, type PaintArgs, type ResolvedConfig } from './types.js'

/** 画布路由前缀（客户端硬编码同一个值） */
export const CANVAS_ROUTE = '/tlcomfyui-canvas'

/** 本地 ComfyUI 一次只跑一个任务：本机显存 6 GB，并行只会把提交上限撞穿 */
const MAX_CONCURRENT_JOBS = 1

/** API 生图在云端跑，不吃本机显存，允许 3 个并行（再多网关也会限流） */
const MAX_CONCURRENT_API_JOBS = 3

/** 网关回来的图可能是 PNG 也可能是 JPEG（output_format 决定），按魔数判 mime */
function sniffMime(bytes: Buffer): string {
  if (bytes.length > 1 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (bytes.length > 8 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return 'image/webp'
  return 'image/png'
}

/** 软删除的回收站目录（相对 outputDir；无需额外路由，删除走 rename） */
const TRASH_DIR = '.trash'

/** 回收站 id：UUID v4 形态，restore 只认这个形状，避免路径穿越 */
const TRASH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** 画廊一次最多回多少张（再多的历史图对画布没意义，还会拖慢首屏） */
const GALLERY_LIMIT = 240

/** 只认这些后缀，避免把 .meta.json 当图返回 */
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i

/** 资源型路由：只收 GET / HEAD（宿主 `RESOURCE_METHODS = "GET, HEAD"`，其他方法在匹配后先回 405） */
export interface ResourceRoute {
  kind: 'exact' | 'prefix'
  path: string
  resource: (request: Request, peer?: unknown) => Promise<Response>
}

/** 处理器型路由：拿到原生 req/res，能收 POST 与请求体 */
export interface HandlerRoute {
  kind: 'exact' | 'prefix'
  path: string
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
}

export interface WebServerLike {
  register(route: ResourceRoute | HandlerRoute): () => void
}

/** ComfyUI 进程监护的最小接口（ComfySupervisor 实现它；这里的接口只为解耦，不重复声明实现） */
export interface ComfyControl {
  snapshot(): ComfyState
  refresh(): Promise<ComfyState>
  ensure(): Promise<ComfyState>
  start(): Promise<ComfyState>
  stop(): Promise<ComfyState>
}

export interface CanvasDeps {
  /** 现解析的运行时配置（改了配置不用重启插件） */
  config: () => ResolvedConfig
  log: (message: string) => void
  /** 进程监护（启动/关闭 ComfyUI）；缺失时相关端点回 503，画布其余功能照常 */
  comfy?: () => ComfyControl | undefined
  /** 出图前是否自动拉起 ComfyUI */
  autoStartComfy?: () => boolean
  /** 宿主 llm 服务（提示词优化用）；缺失时 /optimize 回 503，画布其余功能照常。
   *  取成函数：llm 可能比本插件晚就绪，装配期抓一次会永久拿不到。 */
  llm?: () => LlmLike | undefined
  /** 优化用的路由覆盖（配置里留空则自动取第一个 provider 的第一个模型） */
  llmRoute?: () => { provider?: string; model?: string }
  /** 生图提供商清单（测试注入桩用；缺省读 profile 的 cordis.patch.yml） */
  providers?: () => ProviderEntry[]
  /** 单次优化的超时（毫秒），默认 60s */
  optimizeTimeoutMs?: number
}

interface GalleryItem {
  file: string
  url: string
  width: number
  height: number
  bytes: number
  mtime: number
  prompt?: string
  seed?: number
  ratio?: string
  quality?: string
  cfg?: number
  elapsedMs?: number
}

type JobState = 'queued' | 'running' | 'done' | 'failed'

type EngineKind = 'comfy' | 'api'

/**
 * 一次请求里发生的「能力降级」：用户选的尺寸/型号没被网关满足。
 * 面板据此把状态条染成告警色并说清「选的是 X，实际出的是 Y，为什么」。
 */
interface JobDegrade {
  requestedModel: string
  usedModel: string
  requestedSize: string
  sentSize: string
  reason: string
}

interface Job {
  id: string
  /** 哪个引擎跑出来的：本地 ComfyUI / 云端 API */
  engine: EngineKind
  state: JobState
  startedAt: number
  prompt: string
  aspectRatio: string
  /** 采样进度：宿主 Node 没有全局 WebSocket 时永远停在 queued */
  progress: ProgressSnapshot
  /** API 引擎实际用的模型、画质档与请求尺寸（本地任务为空） */
  apiModel?: string
  /** 用户按画幅+画质算出来的目标尺寸（降级前的愿望） */
  requestedSize?: string
  /** 真正发给网关的尺寸（trio 型模型会退到三档） */
  size?: string
  quality?: string
  degrade?: JobDegrade
  result?: Record<string, unknown>
  error?: { code: string; message: string; detail?: string; hint?: string }
}

/** 读 PNG 的 IHDR 宽高（没有 meta.json 的历史图也能正确排版） */
function pngSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null
  if (buffer.readUInt32BE(0) !== 0x89504e47) return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** 处理器型路由的回包：和 json() 同一份约定，只是走 Node 的 res */
function writeJson(response: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

/** 读 POST 体（上限 64 KiB：画布的请求体只有一个提示词，多出来的都是误用） */
function readJsonBody(request: IncomingMessage, limit = 65_536): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch (error) {
        reject(error)
      }
    })
    request.on('error', reject)
  })
}

/** 文件名安全校验：只允许单段、以图片后缀结尾的名字 */
function safeName(raw: string): string | null {
  const name = path.basename(raw)
  if (name !== raw) return null
  if (name.includes('..')) return null
  if (!IMAGE_EXT.test(name)) return null
  return name
}

/**
 * 列出出图目录里的图片，新的在前。
 *
 * 目录不存在（还没出过图）不算错误，回空数组——首屏空画布是正常状态。
 */
async function listGallery(outputDir: string): Promise<GalleryItem[]> {
  let entries: string[]
  try {
    const dirents = await readdir(outputDir, { withFileTypes: true })
    entries = dirents
      .filter((entry) => entry.isFile() && IMAGE_EXT.test(entry.name))
      // 局部重绘的遮罩也落在同一个目录，不能当成品图显示
      .filter((entry) => !entry.name.startsWith('mask-') && !entry.name.includes('.mask.'))
      .map((entry) => entry.name)
  } catch {
    return []
  }

  const stats = await Promise.all(
    entries.map(async (file) => {
      try {
        const info = await stat(path.join(outputDir, file))
        return { file, mtime: info.mtimeMs, bytes: info.size }
      } catch {
        return null
      }
    }),
  )

  const files = stats
    .filter((entry): entry is { file: string; mtime: number; bytes: number } => entry !== null)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, GALLERY_LIMIT)

  return Promise.all(
    files.map(async ({ file, mtime, bytes }): Promise<GalleryItem> => {
      const item: GalleryItem = {
        file,
        url: `${CANVAS_ROUTE}/file/${encodeURIComponent(file)}`,
        width: 0,
        height: 0,
        bytes,
        mtime,
      }
      // meta.json 由 runPaint 写，历史图可能有也可能没有
      try {
        const raw = await readFile(path.join(outputDir, `${file.replace(IMAGE_EXT, '')}.meta.json`), 'utf-8')
        const meta = JSON.parse(raw) as {
          prompt?: string
          seed?: number
          ratioLabel?: string
          quality?: string | null
          cfg?: number
          elapsedMs?: number
          width?: number
          height?: number
        }
        if (typeof meta.prompt === 'string') item.prompt = meta.prompt
        if (typeof meta.seed === 'number') item.seed = meta.seed
        if (typeof meta.ratioLabel === 'string') item.ratio = meta.ratioLabel
        if (typeof meta.quality === 'string') item.quality = meta.quality
        if (typeof meta.cfg === 'number' && meta.cfg > 0) item.cfg = meta.cfg
        if (typeof meta.elapsedMs === 'number') item.elapsedMs = meta.elapsedMs
        if (typeof meta.width === 'number' && meta.width > 0) item.width = meta.width
        if (typeof meta.height === 'number' && meta.height > 0) item.height = meta.height
      } catch {
        // 没有 meta 就是没有，不报错
      }
      if (item.width > 0 && item.height > 0) return item
      // 退回读 IHDR：只读头 32 字节，不做整文件解码
      try {
        const handle = await readFile(path.join(outputDir, file))
        const size = pngSize(handle)
        if (size) {
          item.width = size.width
          item.height = size.height
        }
      } catch {
        // 读不到就交给前端用 natural size 兜底
      }
      return item
    }),
  )
}

function describe(error: unknown): { code: string; message: string; detail?: string; hint?: string } {
  if (error instanceof ComfyError) {
    return { code: error.code, message: error.message, detail: error.detail, hint: error.hint }
  }
  return { code: 'http', message: error instanceof Error ? error.message : String(error) }
}

/**
 * 注册画布端点，返回注销函数。
 *
 * 端点：
 *   GET  {prefix}/config            画幅档位与默认参数（面板初始化用）
 *   GET  {prefix}/gallery           出图目录里的图片清单
 *   GET  {prefix}/file/<name>       单张图片字节
 *   POST {prefix}/paint             发起一次生图，立刻回 jobId
 *   GET  {prefix}/job?id=<jobId>    查询任务状态
 */
export function registerCanvasRoutes(webServer: WebServerLike, deps: CanvasDeps): () => void {
  // ---- 提供商发现（缓存 10 分钟；读 profile 的 cordis.patch.yml，只读不写） ----
  let providerCacheAt = 0
  let providerCacheList = deps.providers ? deps.providers() : discoverProviders()
  const listProviders = () => {
    if (deps.providers) return deps.providers()
    if (Date.now() - providerCacheAt > 10 * 60 * 1000) {
      providerCacheList = discoverProviders()
      providerCacheAt = Date.now()
    }
    return providerCacheList
  }
  const gatewayModels = new Map<string, { at: number; models: string[] }>()
  const capsFile = () => path.join(deps.config().outputDir, '.model-caps.json')
  const providerModels = (providerId: string): string[] => {
    const cached = gatewayModels.get(providerId)
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.models
    const declared = listProviders().find((entry) => entry.id === providerId)?.declaredModels ?? []
    const fromDeclared = declared.filter((id) => looksLikeImageModel(id))
    if (fromDeclared.length > 0) return fromDeclared
    return providerId === 'gpt-image' ? parseModels(deps.config().apiModels) : []
  }

  const jobs = new Map<string, Job>()
  const controllers = new Map<string, AbortController>()

  /** 按引擎计数：本地 ComfyUI 与云端 API 的并发预算不同（显存 vs 网关配额） */
  const runningBy = (engine: EngineKind): number => {
    let count = 0
    for (const job of jobs.values()) {
      if (job.engine !== engine) continue
      if (job.state === 'running' || job.state === 'queued') count += 1
    }
    return count
  }

  /** 本地任务计数（/config 的 busy 与 POST 的 409 都只看它） */
  const running = (): number => runningBy('comfy')

  /** 只保留最近 40 条任务记录，避免长时间开着面板把内存吃满 */
  const prune = (): void => {
    if (jobs.size <= 40) return
    const done = [...jobs.values()]
      .filter((job) => job.state === 'done' || job.state === 'failed')
      .sort((a, b) => a.startedAt - b.startedAt)
    for (const job of done.slice(0, jobs.size - 40)) jobs.delete(job.id)
  }

  /**
   * 起一个生图任务（**唯一实现**，资源路由与 POST 处理器路由共用）。
   * 返回 `{ status, body }`，怎么回包交给调用方。
   */
  const startPaint = (raw: unknown): { status: number; body: unknown } => {
    const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    if (prompt.length === 0) return { status: 400, body: { error: 'prompt 不能为空' } }

    // 引擎分流：api 走云端网关，comfy 走本机。两条链路各自的并发闸分开算。
    if (body.engine === 'api') return startApiPaint(body, prompt)

    // 8K 只有 API 引擎给得起：本机 6 GB 显存跑不动 7680 长边，直接挡掉而不是悄悄降级
    if (typeof body.quality === 'string' && body.quality.toLowerCase().includes('8k')) {
      return {
        status: 400,
        body: { error: '8K 仅 API 引擎支持', hint: '本地引擎请选 4K 档（显存不够跑 7680 长边）' },
      }
    }

    if (running() >= MAX_CONCURRENT_JOBS) {
      return {
        status: 409,
        body: { error: 'busy', message: '已有一个任务在跑，等它出图再点（本机显存只够串行）' },
      }
    }

    const config = deps.config()
    const args: PaintArgs = { prompt }
    if (typeof body.aspectRatio === 'string') args.aspect_ratio = body.aspectRatio
    if (typeof body.negativePrompt === 'string') args.negative_prompt = body.negativePrompt
    if (typeof body.steps === 'number') args.steps = body.steps
    if (typeof body.cfg === 'number' && Number.isFinite(body.cfg)) args.cfg = Math.min(10, Math.max(1, body.cfg))
    if (typeof body.quality === 'string') args.quality = body.quality
    if (typeof body.megapixels === 'number') args.megapixels = body.megapixels
    if (typeof body.upscale === 'boolean') args.upscale = body.upscale
    // 同种子重掷：画布把旧图的 seed 原样带回来，就能在同样的噪声起点上出变体
    if (typeof body.seed === 'number' && Number.isFinite(body.seed) && body.seed >= 0) args.seed = Math.trunc(body.seed)

    // 图生图 / 局部重绘：body.source 是 output 目录里的图片名（画布上的那张），
    // 由宿主编成本地绝对路径交给 pipeline 上传。名字必须过 safeName，避免路径穿越。
    if (typeof body.source === 'string' && body.source.trim().length > 0) {
      const name = safeName(body.source.trim())
      if (!name) return { status: 400, body: { error: 'source 必须是 output 目录里的图片文件名' } }
      args.source_path = path.join(config.outputDir, name)
      if (typeof body.strength === 'number' && Number.isFinite(body.strength)) {
        args.strength = Math.min(1, Math.max(0.05, body.strength))
      }
      if (typeof body.mask === 'string' && body.mask.trim().length > 0) {
        const maskName = safeName(body.mask.trim())
        if (!maskName) return { status: 400, body: { error: 'mask 必须是 output 目录里的图片文件名' } }
        args.mask_path = path.join(config.outputDir, maskName)
      }
    }

    const job: Job = {
      id: randomUUID(),
      engine: 'comfy',
      state: 'running',
      startedAt: Date.now(),
      prompt,
      aspectRatio: args.aspect_ratio ?? config.defaultAspectRatio,
      progress: { phase: 'queued', value: 0, max: 0, node: null },
    }
    jobs.set(job.id, job)
    prune()

    const controller = new AbortController()
    controllers.set(job.id, controller)
    deps.log(`[tlcomfyui] 画布发起生图 ${job.id} ratio=${job.aspectRatio} prompt=${prompt.slice(0, 60)}`)

    // 不 await：立刻回 jobId，进度靠 /job 轮询（4K 超分可能 3-5 分钟）
    let stopWatch: (() => void) | undefined
    void runPaint(args, config, {
      signal: controller.signal,
      log: (message) => deps.log(`[tlcomfyui] ${message}`),
      onQueued: ({ clientId, promptId }) => {
        job.progress = { phase: 'running', value: 0, max: 0, node: null }
        stopWatch = watchProgress({
          baseUrl: config.baseUrl,
          clientId,
          promptId,
          onUpdate: (snapshot) => {
            job.progress = snapshot
          },
          onError: (error) => deps.log(`[tlcomfyui] 进度通道不可用：${error.message}`),
        })
      },
    })
      .then((result) => {
        job.state = 'done'
        job.progress = { phase: 'done', value: job.progress.max, max: job.progress.max, node: null }
        job.result = {
          file: path.basename(result.path),
          url: `${CANVAS_ROUTE}/file/${encodeURIComponent(path.basename(result.path))}`,
          width: result.width,
          height: result.height,
          baseWidth: result.baseWidth,
          baseHeight: result.baseHeight,
          seed: result.seed,
          promptId: result.promptId,
          ratioLabel: result.ratioLabel,
          quality: result.quality,
          megapixels: result.megapixels,
          cfg: result.cfg,
          upscaled: result.upscaled,
          elapsedMs: result.elapsedMs,
          warnings: result.warnings,
        }
        deps.log(`[tlcomfyui] 画布任务完成 ${job.id} → ${result.path} (${result.width}x${result.height})`)
      })
      .catch((error: unknown) => {
        job.state = 'failed'
        job.error = describe(error)
        deps.log(`[tlcomfyui] 画布任务失败 ${job.id}: ${job.error.code} ${job.error.message}`)
      })
      .finally(() => {
        stopWatch?.()
        controllers.delete(job.id)
      })

    return { status: 200, body: { id: job.id, state: job.state } }
  }

  // ── API 引擎 ────────────────────────────────────────────────────────────

  /** 时间戳：与本地产物的命名风格一致，按名字就能大致排序 */
  const stamp = (): string => {
    const now = new Date()
    const p = (value: number): string => String(value).padStart(2, '0')
    return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}_${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  }

  /** 文件名里的模型名净化：gpt-image-2.5-flare 原样保留，其余字符折叠成 - */
  const tag = (raw: string): string => raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'api'

  /**
   * 起一个 API 生图任务。
   *
   * 与本地任务的差别：
   *   ① 云端出图 40~90 秒且不吃本机显存 → 并行上限 3，不参与 comfy 的那道 409 闸；
   *   ② 产物直接落 outputDir，meta.json 与本地任务同构，画廊/筛选/软删除全部复用；
   *   ③ 失败按 ApiEngineError 的 code 分类（auth/rate/timeout/network/upstream），前端据此给文案。
   */
  const startApiPaint = (body: Record<string, unknown>, prompt: string): { status: number; body: unknown } => {
    const config = deps.config()
    const providerId =
      typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : 'gpt-image'
    const provider = listProviders().find((entry) => entry.id === providerId)
    if (!provider && providerId !== 'gpt-image') {
      return {
        status: 400,
        body: { error: `未知的生图提供商：${providerId}`, providers: listProviders().map((entry) => entry.id) },
      }
    }
    const baseUrl = (provider?.baseUrl || config.apiBaseUrl).replace(/\/+$/, '')
    const key = resolveApiKey({ explicit: config.apiKey, envName: provider?.keyEnv || config.apiKeyEnv, ...(config.credentialsFile ? { credentialsFile: config.credentialsFile } : {}) })
    if (!key.key) {
      return {
        status: 503,
        body: {
          error: '未配置生图密钥',
          hint: `在环境变量或 ~/.dsh/.credentials.yaml 里提供 ${key.envName}，或在插件设置里填 apiKey`,
        },
      }
    }

    const models = providerModels(providerId)
    const requested = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : config.defaultApiModel
    if (models.length > 0 && !models.includes(requested)) {
      return { status: 400, body: { error: `未知的生图模型：${requested}`, models } }
    }

    if (runningBy('api') >= MAX_CONCURRENT_API_JOBS) {
      return {
        status: 409,
        body: { error: 'busy', message: `API 生图已有 ${MAX_CONCURRENT_API_JOBS} 个在跑，等一张回来再点` },
      }
    }

    const ratio =
      typeof body.aspectRatio === 'string' && body.aspectRatio.trim() ? body.aspectRatio.trim() : config.defaultAspectRatio
    const quality =
      typeof body.quality === 'string' && body.quality.trim() ? body.quality.trim().toLowerCase() : config.defaultQuality
    const target = sizeForRatio(ratio, quality, requested)

    // ── 尺寸对账（发请求之前）──────────────────────────────────────────
    // 网关实测：gpt-image-2.5-* 只认 1024×1024 / 1024×1536 / 1536×1024，
    // 别的尺寸会被**静默换成 1254×1254**（画幅也一起丢）。所以这里先问能力表：
    //   ① 同族有能出大尺寸的型号（2.5 → 2.6）→ 自动换型，用户拿到他选的那张；
    //   ② 换不了 → 退到最接近的合法档，保住画幅，把降级写进 job/meta/面板。
    let useModel = requested
    let sentSize = target.size
    let degrade: JobDegrade | undefined
    const capsNow = readCaps(capsFile())
    if (config.apiAutoModelUpgrade !== false) {
      const cap = capTextFor(requested, capsNow)
      if (cap.sizeMode === 'trio') {
        const sibling = suggestModel(requested)
        if (sibling && (models.length === 0 || models.includes(sibling))) {
          useModel = sibling
          degrade = {
            requestedModel: requested,
            usedModel: sibling,
            requestedSize: target.size,
            sentSize: target.size,
            reason: `${requested} 只认三档尺寸（长边 1536），已自动改用同族 ${sibling} 出 ${target.size}`,
          }
        }
      }
    }
    if (!degrade) {
      const cap = capTextFor(useModel, capsNow)
      const legal = legalSizeFor(ratio)
      if (cap.sizeMode === 'trio' && legal.size !== target.size) {
        sentSize = legal.size
        degrade = {
          requestedModel: useModel,
          usedModel: useModel,
          requestedSize: target.size,
          sentSize: legal.size,
          reason: `${useModel} 只认 1024×1024 / 1024×1536 / 1536×1024，已按 ${ratio} 画幅退到 ${legal.size}`,
        }
      }
    }

    const job: Job = {
      id: randomUUID(),
      engine: 'api',
      state: 'queued',
      startedAt: Date.now(),
      prompt,
      aspectRatio: ratio,
      apiModel: useModel,
      requestedSize: target.size,
      size: sentSize,
      quality,
      ...(degrade ? { degrade } : {}),
      progress: { phase: 'queued', value: 0, max: 0, node: 'api' },
    }
    jobs.set(job.id, job)
    prune()

    const controller = new AbortController()
    controllers.set(job.id, controller)
    deps.log(
      `[tlcomfyui] API 生图 ${job.id} model=${useModel}${useModel === requested ? '' : `（原选 ${requested}）`} size=${sentSize}${sentSize === target.size ? '' : `（目标 ${target.size}）`} prompt=${prompt.slice(0, 60)}`,
    )

    void (async () => {
      job.state = 'running'
      job.progress = { phase: 'running', value: 0, max: 0, node: 'api' }
      try {
        const image = await generateViaApi({
          baseUrl,
          apiKey: key.key as string,
          model: useModel,
          prompt,
          size: sentSize,
          timeoutMs: config.apiTimeoutMs,
          signal: controller.signal,
        })
        // 出图后对账：网关是否真给了我们要的尺寸（决定要不要把这个型号记成 trio）
        const fidelity = sizeFidelity(target.size, { width: image.width, height: image.height })
        if (fidelity.status === 'aspect-lost' && !degrade) {
          degrade = {
            requestedModel: useModel,
            usedModel: useModel,
            requestedSize: target.size,
            sentSize,
            reason: `网关把 ${sentSize} 换成了 ${image.width}×${image.height}（画幅丢失 ${fidelity.deviationPct}%）：该型号只认三档尺寸`,
          }
          job.degrade = degrade
        }
        const ext = image.mimeType === 'image/jpeg' ? '.jpg' : image.mimeType === 'image/webp' ? '.webp' : '.png'
        const file = `${config.filenamePrefix}_api_${stamp()}_${Math.random().toString(36).slice(2, 6)}${ext}`
        const outPath = path.join(config.outputDir, file)
        await mkdir(config.outputDir, { recursive: true })
        await writeFile(outPath, image.buffer)
        await writeFile(
          outPath.replace(IMAGE_EXT, '.meta.json'),
          JSON.stringify(
            {
              engine: 'api',
              provider: providerId,
              baseUrl,
              model: image.model,
              prompt,
              revisedPrompt: image.revisedPrompt ?? null,
              ratioLabel: ratio,
              size: image.size,
              requestedSize: target.size,
              sentSize,
              width: image.width,
              height: image.height,
              cfg: null,
              quality,
              elapsedMs: image.elapsedMs,
              seed: null,
              ...(degrade ? { degraded: degrade } : {}),
              createdAt: new Date().toISOString(),
            },
            null,
            2,
          ),
        ).catch(() => undefined)

        try {
          // 学到的东西比尺寸更值钱：trio 一旦确认就写死，下次不再浪费一次出图
          const learnedMode = fidelity.status === 'aspect-lost' ? 'trio' : fidelity.status === 'matched' ? 'free' : undefined
          recordCap(
            capsFile(),
            useModel,
            image.width,
            image.height,
            (file, text) => writeFileSync(file, text, 'utf8'),
            learnedMode ? { sizeMode: learnedMode } : undefined,
          )
        } catch {
          /* 能力缓存只是提示，写不了不影响出图 */
        }
        job.state = 'done'
        job.progress = { phase: 'done', value: 1, max: 1, node: 'api' }
        job.result = {
          file,
          url: `${CANVAS_ROUTE}/file/${encodeURIComponent(file)}`,
          width: image.width,
          height: image.height,
          baseWidth: target.width,
          baseHeight: target.height,
          engine: 'api',
          provider: providerId,
          model: image.model,
          size: image.size,
          ratioLabel: ratio,
          revisedPrompt: image.revisedPrompt ?? null,
          elapsedMs: image.elapsedMs,
          seed: null,
          promptId: null,
          quality: null,
          cfg: null,
          megapixels: null,
          upscaled: false,
          requestedSize: target.size,
          sentSize,
          ...(degrade ? { degraded: degrade } : {}),
          warnings: [...(target.note ? [target.note] : []), ...(degrade ? [degrade.reason] : [])],
        }
        deps.log(
          `[tlcomfyui] API 生图完成 ${job.id} → ${file} (${image.width}x${image.height}, ${Math.round(image.elapsedMs / 1000)}s)${degrade ? ` ⚠ ${degrade.reason}` : ''}`,
        )
      } catch (error) {
        job.state = 'failed'
        job.error =
          error instanceof ApiEngineError
            ? { code: error.code, message: error.message, detail: error.detail, hint: error.hint }
            : describe(error)
        deps.log(`[tlcomfyui] API 生图失败 ${job.id}: ${job.error?.code} ${job.error?.message}`)
      } finally {
        controllers.delete(job.id)
      }
    })()

    return {
      status: 200,
      body: {
        id: job.id,
        state: job.state,
        engine: 'api',
        model: useModel,
        requestedModel: requested,
        requestedSize: target.size,
        size: sentSize,
        ...(degrade ? { degraded: degrade } : {}),
      },
    }
  }

  // ── 回收站（软删除）────────────────────────────────────────────────────

  const trashDir = (config: ResolvedConfig): string => path.join(config.outputDir, TRASH_DIR)

  const exists = async (file: string): Promise<boolean> => {
    try {
      await stat(file)
      return true
    } catch {
      return false
    }
  }

  /**
   * 删除一张出图：图片与同名 meta 一起 rename 进 `.trash/`。
   *
   * 为什么不是 unlink：画布是高频连续出图的界面，误删一张就没了无法接受。
   * `.trash/` 以点开头，listGallery 只收 isFile 且不以 mask- 开头的图片，
   * 目录项天然被跳过（Dirent.isFile() === false），所以不会重新出现在画廊里。
   */
  const startDelete = async (raw: unknown): Promise<{ status: number; body: unknown }> => {
    const payload = (raw ?? {}) as { file?: unknown }
    const requested = typeof payload.file === 'string' ? payload.file : ''
    const name = safeName(requested)
    if (name === null) return { status: 400, body: { error: '坏的图片名' } }

    const config = deps.config()
    const source = path.join(config.outputDir, name)
    const id = randomUUID()
    const ext = path.extname(name)
    const bin = path.join(trashDir(config), `${id}${ext}`)

    try {
      await mkdir(trashDir(config), { recursive: true })
      await rename(source, bin)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'ENOENT') return { status: 404, body: { error: '文件已不存在', file: name } }
      return { status: 500, body: { error: `删不掉：${(error as Error).message}` } }
    }

    let movedMeta = false
    const metaSource = source.replace(IMAGE_EXT, '.meta.json')
    if (await exists(metaSource)) {
      try {
        await rename(metaSource, path.join(trashDir(config), `${id}.meta.json`))
        movedMeta = true
      } catch {
        /* meta 搬不动不影响图片已经在回收站这件事 */
      }
    }

    await writeFile(
      path.join(trashDir(config), `${id}.json`),
      JSON.stringify({ id, file: name, deletedAt: Date.now(), movedMeta }),
    ).catch(() => undefined)

    deps.log(`[tlcomfyui] 已移入回收站 ${name} → .trash/${id}${ext}`)
    return { status: 200, body: { ok: true, file: name, trashId: id, soft: true, movedMeta } }
  }

  /** 回收站清单：只读侧车 .json，不解析图片本体 */
  const listTrash = async (
    config: ResolvedConfig,
  ): Promise<Array<{ trashId: string; file: string; deletedAt: number }>> => {
    let entries: string[]
    try {
      entries = await readdir(trashDir(config))
    } catch {
      return []
    }
    const out: Array<{ trashId: string; file: string; deletedAt: number }> = []
    for (const entry of entries) {
      if (!entry.endsWith('.json') || entry.endsWith('.meta.json')) continue
      try {
        const raw = await readFile(path.join(trashDir(config), entry), 'utf8')
        const record = JSON.parse(raw) as { id?: unknown; file?: unknown; deletedAt?: unknown }
        if (typeof record.id !== 'string' || typeof record.file !== 'string') continue
        out.push({
          trashId: record.id,
          file: record.file,
          deletedAt: typeof record.deletedAt === 'number' ? record.deletedAt : 0,
        })
      } catch {
        // 半截文件（写到一半崩了）直接跳过
      }
    }
    return out.sort((a, b) => b.deletedAt - a.deletedAt)
  }

  /** 撤销删除：按 trashId 把图片与 meta 搬回原目录；同名被占用时改名而不是覆盖 */
  const startRestore = async (raw: unknown): Promise<{ status: number; body: unknown }> => {
    const payload = (raw ?? {}) as { ids?: unknown }
    const ids = Array.isArray(payload.ids) ? payload.ids.filter((id): id is string => typeof id === 'string') : []
    if (ids.length === 0) return { status: 400, body: { error: 'ids 不能为空' } }

    const config = deps.config()
    const restored: Array<{ id: string; file: string; original: string; url: string }> = []
    const missing: Array<{ id: string; reason: string }> = []

    for (const id of ids) {
      if (!TRASH_ID.test(id)) {
        missing.push({ id, reason: 'id 形状不对' })
        continue
      }
      const sidecar = path.join(trashDir(config), `${id}.json`)
      let record: { file?: unknown }
      try {
        record = JSON.parse(await readFile(sidecar, 'utf8')) as { file?: unknown }
      } catch {
        missing.push({ id, reason: '回收站里没有这条记录' })
        continue
      }
      const original = typeof record.file === 'string' ? safeName(record.file) : null
      if (!original) {
        missing.push({ id, reason: '记录里的文件名不可用' })
        continue
      }

      const ext = path.extname(original)
      const from = path.join(trashDir(config), `${id}${ext}`)
      let target = original
      if (await exists(path.join(config.outputDir, target))) {
        target = `${path.basename(original, ext)}-restored-${Date.now()}${ext}`
      }
      try {
        await rename(from, path.join(config.outputDir, target))
      } catch {
        missing.push({ id, reason: '图片本体已不在回收站' })
        continue
      }
      try {
        await rename(
          path.join(trashDir(config), `${id}.meta.json`),
          path.join(config.outputDir, target.replace(IMAGE_EXT, '.meta.json')),
        )
      } catch {
        /* 没有 meta 就算了 */
      }
      await unlink(sidecar).catch(() => undefined)
      restored.push({ id, file: target, original, url: `${CANVAS_ROUTE}/file/${encodeURIComponent(target)}` })
    }

    deps.log(`[tlcomfyui] 回收站还原 ${restored.length} 张（缺失 ${missing.length}）`)
    return { status: 200, body: { ok: true, restored, missing } }
  }

  /** 彻底清理回收站：默认清 30 天前的条目 */
  const startPurge = async (raw: unknown): Promise<{ status: number; body: unknown }> => {
    const payload = (raw ?? {}) as { olderThanDays?: unknown }
    const days = Number(payload.olderThanDays)
    const window = Number.isFinite(days) && days > 0 ? days : 30
    const cutoff = Date.now() - window * 86_400_000

    const config = deps.config()
    const entries = await listTrash(config)
    let removed = 0
    for (const entry of entries) {
      if (entry.deletedAt >= cutoff) continue
      for (const suffix of [path.extname(entry.file), '.meta.json', '.json']) {
        await unlink(path.join(trashDir(config), `${entry.trashId}${suffix}`)).catch(() => undefined)
      }
      removed += 1
    }
    deps.log(`[tlcomfyui] 回收站清理 ${removed} 条（>${window} 天）`)
    return { status: 200, body: { ok: true, removed, olderThanDays: window } }
  }

  /**
   * 局部重绘的遮罩上传：前端把选区画在 canvas 上导出 PNG（白=重绘区），
   * base64 发到这里落盘，再把文件名回给 /paint 的 mask 字段。
   * 落盘文件名统一带 `mask-` 前缀，图库过滤器会跳过它们。
   */
  const startMask = async (raw: unknown): Promise<{ status: number; body: unknown }> => {
    const payload = (raw ?? {}) as { data?: unknown }
    const dataUrl = typeof payload.data === 'string' ? payload.data : ''
    if (!dataUrl) return { status: 400, body: { error: '遮罩数据是空的' } }

    const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl
    let bytes: Buffer
    try {
      bytes = Buffer.from(base64, 'base64')
    } catch {
      return { status: 400, body: { error: '遮罩不是合法的 base64' } }
    }
    if (bytes.length < 8) return { status: 400, body: { error: '遮罩太小，疑似空图' } }
    if (bytes.length > 16 * 1024 * 1024) return { status: 413, body: { error: '遮罩超过 16MB' } }
    // PNG 魔数：89 50 4E 47 0D 0A 1A 0A —— 只收 PNG，避免把任意字节写进目录
    const isPng =
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    if (!isPng) return { status: 400, body: { error: '遮罩必须是 PNG' } }

    const config = deps.config()
    const name = `mask-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`
    try {
      await writeFile(path.join(config.outputDir, name), bytes)
    } catch (error) {
      return { status: 500, body: { error: `遮罩写盘失败：${(error as Error).message}` } }
    }

    deps.log(`[tlcomfyui] 收到局部重绘遮罩 ${name}（${Math.round(bytes.length / 1024)} KB）`)
    return { status: 200, body: { ok: true, file: name } }
  }

  /**
   * 保存浏览器侧渲染出来的图（放大 / 拼图结果）。
   *
   * 面板用 canvas 做高质量重采样或分块拼接，产物是一张 PNG dataURL，
   * 这里只负责校验（PNG 魔数、大小上限）并落到输出目录，顺带写 meta。
   * 与 /mask 的区别：遮罩是临时中间件，这张是要进画廊的正片。
   */
  const startSaveImage = async (raw: unknown): Promise<{ status: number; body: unknown }> => {
    const payload = (raw ?? {}) as { data?: unknown; source?: unknown; scale?: unknown; label?: unknown; width?: unknown; height?: unknown }
    const dataUrl = typeof payload.data === 'string' ? payload.data : ''
    if (!dataUrl) return { status: 400, body: { error: '图像数据是空的' } }

    const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl
    let bytes: Buffer
    try {
      bytes = Buffer.from(base64, 'base64')
    } catch {
      return { status: 400, body: { error: '图像不是合法的 base64' } }
    }
    if (bytes.length < 8) return { status: 400, body: { error: '图像太小，疑似空图' } }
    if (bytes.length > 96 * 1024 * 1024) return { status: 413, body: { error: '图像超过 96MB，8K 请分块保存' } }
    const isPng =
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    if (!isPng) return { status: 400, body: { error: '只接受 PNG' } }

    const config = deps.config()
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    const scale = Number(payload.scale) > 0 ? Number(payload.scale) : null
    const file = `${config.filenamePrefix}_up_${stamp()}_${Math.random().toString(36).slice(2, 6)}.png`
    const target = path.join(config.outputDir, file)
    try {
      await writeFile(target, bytes)
      await writeFile(
        `${target}.meta.json`,
        JSON.stringify(
          {
            engine: 'upscale',
            model: null,
            source: typeof payload.source === 'string' ? payload.source : null,
            label: typeof payload.label === 'string' ? payload.label : null,
            scale,
            width,
            height,
            bytes: bytes.length,
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        'utf8',
      )
    } catch (error) {
      return { status: 500, body: { error: `写盘失败：${(error as Error).message}` } }
    }

    deps.log(`[tlcomfyui] 保存放大产物 ${file}（${width}×${height}，${Math.round(bytes.length / 1024)} KB）`)
    return {
      status: 200,
      body: { ok: true, file, url: `${CANVAS_ROUTE}/file/${encodeURIComponent(file)}`, width, height, bytes: bytes.length },
    }
  }

  /**
   * 重绘放大的一片瓦片：面板把裁好的源图瓦片发来，这里转给 /images/edits 重绘。
   *
   * 与 /save-image 的分工：这条不落盘、只回图（dataURL），因为拼接发生在前端 canvas，
   * 中间瓦片不该进画廊；成品最后仍然走一次 /save-image。
   * 一次只允许一片在飞：瓦片是串行的，并发只会把网关的 429 撞出来。
   */
  let editRunning = false
  const startApiEdit = async (
    raw: unknown,
  ): Promise<{ status: number; body: { error?: string; hint?: string; message?: string; data?: string; width?: number; height?: number; model?: string } }> => {
    if (editRunning) return { status: 409, body: { error: '上一片重绘还没回来，稍等' } }
    const payload = (raw ?? {}) as { image?: unknown; prompt?: unknown; model?: unknown; size?: unknown }
    const config = deps.config()
    const source = typeof payload.image === 'string' ? payload.image : ''
    const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : ''
    if (!source) return { status: 400, body: { error: '缺少瓦片图像' } }
    if (!prompt) return { status: 400, body: { error: '缺少提示词（重绘需要知道画的是什么）' } }

    const key = resolveApiKey({ explicit: config.apiKey, envName: config.apiKeyEnv, ...(config.credentialsFile ? { credentialsFile: config.credentialsFile } : {}) })
    if (!key.key) {
      return { status: 503, body: { error: '没有可用的 API Key', hint: `在 ${config.apiKeyEnv} 或插件配置 apiKey 里放一个能访问 ${config.apiBaseUrl} 的密钥` } }
    }
    const models = parseModels(config.apiModels)
    const requested = typeof payload.model === 'string' && payload.model ? payload.model : config.defaultApiModel
    const model = requested && models.includes(requested) ? requested : models[0]
    if (!model) return { status: 400, body: { error: '配置里没有可用的生图模型' } }

    const base64 = source.includes(',') ? source.slice(source.indexOf(',') + 1) : source
    let bytes: Buffer
    try {
      bytes = Buffer.from(base64, 'base64')
    } catch {
      return { status: 400, body: { error: '瓦片不是合法的 base64' } }
    }
    if (bytes.length < 8) return { status: 400, body: { error: '瓦片太小，疑似空图' } }
    if (bytes.length > 32 * 1024 * 1024) return { status: 413, body: { error: '瓦片超过 32MB，请减少瓦片尺寸' } }

    const size = typeof payload.size === 'string' && /^\d+x\d+$/.test(payload.size) ? payload.size : '1024x1024'
    editRunning = true
    try {
      const edited = await editViaApi({
        baseUrl: config.apiBaseUrl,
        apiKey: key.key,
        model,
        prompt,
        image: bytes,
        mimeType: sniffMime(bytes),
        size,
        timeoutMs: config.apiTimeoutMs,
      })
      deps.log(`[tlcomfyui] 重绘瓦片 ${edited.width}×${edited.height} · ${edited.model} · ${edited.elapsedMs}ms`)
      return {
        status: 200,
        body: {
          data: `data:${edited.mimeType};base64,${edited.buffer.toString('base64')}`,
          width: edited.width,
          height: edited.height,
          model: edited.model,
        },
      }
    } catch (error) {
      if (error instanceof ApiEngineError) {
        return { status: 502, body: { error: error.message, hint: error.hint } }
      }
      return { status: 500, body: { error: (error as Error).message } }
    } finally {
      editRunning = false
    }
  }

  /**
   * 图生图 / 按提示词改图：源图 + 一句话要求 → 一次性改图并落盘成画廊里的正片。
   *
   * 与 /api-edit 的分工：那条给前端拼瓦片用、只回 dataURL 不落盘；这条返回 file，
   * 让会话侧和画布侧都能直接把它当成「一张新图」继续用。
   * 源图两种给法：source = 画廊里的文件名（画布上有过的图），或 image = dataURL（手头刚拍的/拖进来的）。
   */
  let img2imgRunning = false
  const startImg2Img = async (
    raw: unknown,
  ): Promise<{ status: number; body: { error?: string; hint?: string; message?: string } & Record<string, unknown> }> => {
    if (img2imgRunning) return { status: 409, body: { error: '上一张改图还没回来，稍等' } }
    const payload = (raw ?? {}) as Record<string, unknown>
    const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : ''
    if (!prompt) return { status: 400, body: { error: '缺少提示词：要改成什么样得说一句' } }

    const config = deps.config()
    const providerId =
      typeof payload.provider === 'string' && payload.provider.trim() ? payload.provider.trim() : 'gpt-image'
    const provider = listProviders().find((entry) => entry.id === providerId)
    if (!provider && providerId !== 'gpt-image') {
      return {
        status: 400,
        body: { error: `未知的生图提供商：${providerId}`, providers: listProviders().map((entry) => entry.id) },
      }
    }
    const baseUrl = (provider?.baseUrl || config.apiBaseUrl).replace(/\/+$/, '')
    const key = resolveApiKey({ explicit: config.apiKey, envName: provider?.keyEnv || config.apiKeyEnv })
    if (!key.key) {
      return {
        status: 503,
        body: {
          error: '未配置生图密钥',
          hint: `在环境变量或 ~/.dsh/.credentials.yaml 里提供 ${key.envName}，或在插件设置里填 apiKey`,
        },
      }
    }
    const models = providerModels(providerId)
    const requested = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : config.defaultApiModel
    if (models.length > 0 && !models.includes(requested)) {
      return { status: 400, body: { error: `未知的生图模型：${requested}`, models } }
    }
    const model = requested || models[0]
    if (!model) return { status: 400, body: { error: '配置里没有可用的生图模型' } }

    // 源图：先看 filename，再看 dataURL。
    let bytes: Buffer | null = null
    let sourceLabel = ''
    const sourceFile = typeof payload.source === 'string' ? payload.source.trim() : ''
    if (sourceFile) {
      const base = path.basename(sourceFile)
      if (base !== sourceFile || !IMAGE_EXT.test(base)) {
        return { status: 400, body: { error: 'source 只接受输出目录里的图片文件名' } }
      }
      try {
        bytes = await readFile(path.join(config.outputDir, base))
        sourceLabel = base
      } catch {
        return { status: 404, body: { error: `找不到源图：${base}` } }
      }
    } else if (typeof payload.image === 'string' && payload.image) {
      const dataUrl = payload.image
      const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl
      try {
        bytes = Buffer.from(base64, 'base64')
      } catch {
        return { status: 400, body: { error: '源图不是合法的 base64' } }
      }
      sourceLabel = 'inline'
    }
    if (!bytes || bytes.length < 8) return { status: 400, body: { error: '缺少源图（source 文件名或 image dataURL）' } }
    if (bytes.length > 40 * 1024 * 1024) return { status: 413, body: { error: '源图超过 40MB，先缩小再发' } }

    const ratio =
      typeof payload.aspectRatio === 'string' && payload.aspectRatio.trim() ? payload.aspectRatio.trim() : config.defaultAspectRatio
    const quality =
      typeof payload.quality === 'string' && payload.quality.trim() ? payload.quality.trim().toLowerCase() : config.defaultQuality
    const size =
      typeof payload.size === 'string' && /^\d+x\d+$/.test(payload.size) ? payload.size : sizeForRatio(ratio, quality, model).size

    img2imgRunning = true
    const startedAt = Date.now()
    try {
      const edited = await editViaApi({
        baseUrl,
        apiKey: key.key,
        model,
        prompt,
        image: bytes,
        mimeType: sniffMime(bytes),
        size,
        timeoutMs: config.apiTimeoutMs,
      })
      const ext = edited.mimeType === 'image/png' ? '.png' : edited.mimeType === 'image/webp' ? '.webp' : '.jpg'
      const file = `${config.filenamePrefix}_i2i_${stamp()}_${Math.random().toString(36).slice(2, 6)}${ext}`
      const target = path.join(config.outputDir, file)
      await writeFile(target, edited.buffer)
      await writeFile(
        `${target}.meta.json`,
        JSON.stringify(
          {
            engine: 'img2img',
            provider: providerId,
            model: edited.model,
            prompt,
            negativePrompt: typeof payload.negativePrompt === 'string' ? payload.negativePrompt : null,
            source: sourceLabel,
            size,
            width: edited.width,
            height: edited.height,
            bytes: edited.buffer.length,
            elapsedMs: Date.now() - startedAt,
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        'utf8',
      )
      recordCap(capsFile(), model, edited.width, edited.height, writeFileSync)
      deps.log(`[tlcomfyui] 图生图完成 ${file}（${edited.width}×${edited.height} · ${edited.model}）`)
      return {
        status: 200,
        body: {
          ok: true,
          file,
          url: `${CANVAS_ROUTE}/file/${encodeURIComponent(file)}`,
          width: edited.width,
          height: edited.height,
          model: edited.model,
          elapsedMs: Date.now() - startedAt,
          source: sourceLabel,
        },
      }
    } catch (error) {
      if (error instanceof ApiEngineError) {
        return { status: 502, body: { error: error.message, hint: error.hint } }
      }
      return { status: 500, body: { error: (error as Error).message } }
    } finally {
      img2imgRunning = false
    }
  }

  /**
   * 提示词优化：把一句话扩写成「正向 + 反向」两条提示词并回给面板。
   *
   * 失败语义分三种，客户端据此给不同文案：
   *   503 —— 宿主没有 llm 服务（或没有可用 provider），优化能力不存在；
   *   502 —— 有服务但这次调用失败（超时、模型报错）；
   *   400 —— 请求体里没有提示词。
   */
  const startOptimize = async (raw: unknown): Promise<{ status: number; body: unknown }> => {
    const payload = (raw ?? {}) as {
      prompt?: unknown
      negativePrompt?: unknown
      ratio?: unknown
      quality?: unknown
    }
    const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : ''
    if (prompt.length === 0) return { status: 400, body: { error: 'prompt 不能为空' } }

    const llm = deps.llm?.()
    if (!llm) {
      return {
        status: 503,
        body: { error: '宿主 llm 服务不可用', hint: '确认 DSH 已登录某个模型 provider 后重启宿主' },
      }
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), deps.optimizeTimeoutMs ?? 60_000)
    try {
      const result = await optimizePrompt(
        {
          prompt,
          negative: typeof payload.negativePrompt === 'string' ? payload.negativePrompt : undefined,
          ratio: typeof payload.ratio === 'string' ? payload.ratio : undefined,
          quality: typeof payload.quality === 'string' ? payload.quality : undefined,
        },
        { llm, preferred: deps.llmRoute?.(), signal: controller.signal },
      )
      deps.log(
        `[tlcomfyui] 提示词优化完成 ${result.provider}/${result.model} ${result.elapsedMs}ms positive=${result.positive.length}ch negative=${result.negative.length}ch`,
      )
      return { status: 200, body: result }
    } catch (error) {
      const aborted = (error as Error)?.name === 'AbortError'
      deps.log(`[tlcomfyui] 提示词优化失败：${(error as Error)?.message ?? String(error)}`)
      return {
        status: 502,
        body: {
          error: aborted ? '优化超时' : '优化失败',
          detail: (error as Error)?.message ?? String(error),
        },
      }
    } finally {
      clearTimeout(timeout)
    }
  }

  /**
   * 启动/关闭 ComfyUI。
   *
   * 两条路都要能扛住「用户连点」：ensure() 在 starting 阶段直接复用同一次等待，
   * stop() 在 stopping 阶段直接返回快照，所以不需要额外的互斥锁。
   */
  const comfyAction = async (action: 'start' | 'stop'): Promise<{ status: number; body: unknown }> => {
    const control = deps.comfy?.()
    if (!control) {
      return {
        status: 503,
        body: {
          error: '进程监护不可用',
          hint: '插件没拿到 webServer（画布端点未挂载），或宿主版本不支持',
        },
      }
    }
    try {
      const state = action === 'start' ? await control.ensure() : await control.stop()
      return { status: 200, body: state }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      deps.log(`[tlcomfyui] ${action === 'start' ? '启动' : '关闭'} ComfyUI 失败：${detail}`)
      return { status: 500, body: { error: `${action === 'start' ? '启动' : '关闭'}失败`, detail, state: control.snapshot() } }
    }
  }

  const startComfy = (): Promise<{ status: number; body: unknown }> => comfyAction('start')
  const stopComfy = (): Promise<{ status: number; body: unknown }> => comfyAction('stop')

  const resource = async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const sub = url.pathname.slice(CANVAS_ROUTE.length) || '/'
    const config = deps.config()

    if (sub === '/config') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method' }, 405)
      const control = deps.comfy?.()
      // 密钥只报来源，绝不回显：面板据此决定 API 段是否可点
      const key = resolveApiKey({ explicit: config.apiKey, envName: config.apiKeyEnv })
      const apiModels = parseModels(config.apiModels).map((id) => ({ id, label: id }))
      return json({
        ratios: RATIO_LABELS,
        allowCustomRatio: true,
        optimizeAvailable: Boolean(deps.llm?.()),
        autoStartComfy: deps.autoStartComfy?.() ?? false,
        comfy: control ? control.snapshot() : null,
        qualities: [
          ...QUALITY_KEYS.map((key) => QUALITY_PRESETS[key]),
          { key: '8k', megapixels: 0, upscale: false, label: '8K 巨图', output: '7680×4320（仅 API）', apiOnly: true },
        ],
        defaultQuality: config.defaultQuality,
        defaultAspectRatio: config.defaultAspectRatio,
        megapixels: config.megapixels,
        maxMegapixels: config.maxMegapixels,
        steps: config.steps,
        cfg: config.cfg,
        cfgPresets: [
          { key: 'low', label: '低', value: 1.5 },
          { key: 'mid', label: '中', value: 2 },
          { key: 'high', label: '高', value: 2.5 },
        ],
        cfgRange: { min: 1, max: 10 },
        upscale: config.upscale,
        upscaleModel: config.upscaleModel,
        baseUrl: config.baseUrl,
        outputDir: config.outputDir,
        engines: {
          local: {
            id: 'comfy',
            label: '本地 ComfyUI',
            available: Boolean(control),
            running: runningBy('comfy'),
            maxConcurrent: MAX_CONCURRENT_JOBS,
            hint: '慢但免费，参数全可调（本机 4K 约 3-5 分钟）',
          },
          api: {
            id: 'api',
            label: 'API 生图',
            provider: 'gpt-image',
            providers: listProviders().map((entry) => {
              const entryKey = resolveApiKey({ explicit: config.apiKey, envName: entry.keyEnv, ...(config.credentialsFile ? { credentialsFile: config.credentialsFile } : {}) })
              const ids = providerModels(entry.id)
              return {
                id: entry.id,
                label: entry.label,
                baseUrl: entry.baseUrl,
                keyEnv: entry.keyEnv,
                available: Boolean(entryKey.key),
                keySource: entryKey.source,
                defaultModel: entry.id === 'gpt-image' ? config.defaultApiModel : ids[0] || '',
                models: ids.map((id) => {
                  const cap = capTextFor(id, readCaps(capsFile()))
                  return {
                    id,
                    label: id,
                    capText: cap.capText,
                    maxEdge: cap.maxEdge ?? null,
                    supports8k: cap.supports8k,
                    sizeMode: cap.sizeMode,
                  }
                }),
              }
            }),
            caps: readCaps(capsFile()).models,
            available: Boolean(key.key),
            keySource: key.source,
            keyEnv: key.envName,
            hint: key.key
              ? '约 20-90 秒出图；4K/8K 档直接按尺寸请求，实际返回多大以成图为准（部分上游路由会改写尺寸）'
              : `未检测到 ${key.envName}，API 引擎不可用`,
            baseUrl: config.apiBaseUrl,
            models: apiModels,
            defaultModel: config.defaultApiModel,
            sizes: API_SIZE_TABLE,
            shortEdges: QUALITY_SHORT_EDGE,
            maxEdge: MAX_API_EDGE,
            longEdges: QUALITY_LONG_EDGE,
            modelNotes: API_MODEL_NOTES,
            running: runningBy('api'),
            maxConcurrent: MAX_CONCURRENT_API_JOBS,
            timeoutMs: config.apiTimeoutMs,
          },
        },
        busy: running() >= MAX_CONCURRENT_JOBS,
      })
    }

    if (sub === '/api-models') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method' }, 405)
      const providerId =
        typeof url.searchParams.get('provider') === 'string' && url.searchParams.get('provider')
          ? String(url.searchParams.get('provider'))
          : 'gpt-image'
      const entry = listProviders().find((item) => item.id === providerId)
      if (!entry) return json({ error: `未知的生图提供商：${providerId}` }, 400)
      const entryKey = resolveApiKey({ explicit: config.apiKey, envName: entry.keyEnv })
      if (!entryKey.key) {
        return json({ provider: providerId, source: 'declared', models: providerModels(providerId).map((id) => ({ id, label: id })), error: `未检测到 ${entry.keyEnv}` })
      }
      const baseUrl = entry.baseUrl.replace(/\/+$/, '')
      try {
        const response = await fetch(`${baseUrl}/models`, {
          headers: { authorization: `Bearer ${entryKey.key}` },
          signal: AbortSignal.timeout(8000),
        })
        const payload = await response.json().catch(() => null)
        const ids = pickImageModels(payload)
        gatewayModels.set(providerId, { at: Date.now(), models: ids })
        const caps = readCaps(capsFile())
        return json({
          provider: providerId,
          source: 'gateway',
          total: Array.isArray((payload as { data?: unknown[] } | null)?.data) ? (payload as { data: unknown[] }).data.length : 0,
          models: ids.map((id) => {
            const cap = capTextFor(id, caps)
            return { id, label: id, capText: cap.capText, maxEdge: cap.maxEdge ?? null, supports8k: cap.supports8k, sizeMode: cap.sizeMode }
          }),
        })
      } catch (error) {
        const caps = readCaps(capsFile())
        return json({
          provider: providerId,
          source: 'declared',
          error: error instanceof Error ? error.message : String(error),
          models: providerModels(providerId).map((id) => {
            const cap = capTextFor(id, caps)
            return { id, label: id, capText: cap.capText, maxEdge: cap.maxEdge ?? null, supports8k: cap.supports8k, sizeMode: cap.sizeMode }
          }),
        })
      }
    }

    if (sub === '/trash') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method' }, 405)
      const entries = await listTrash(config)
      return json({
        outputDir: config.outputDir,
        items: entries.map((entry) => ({
          ...entry,
          url: `${CANVAS_ROUTE}/file/${encodeURIComponent(entry.file)}`,
        })),
        retainDays: 30,
      })
    }

    if (sub === '/gallery') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method' }, 405)
      const images = await listGallery(config.outputDir)
      return json({ outputDir: config.outputDir, images, busy: running() >= MAX_CONCURRENT_JOBS })
    }

    if (sub.startsWith('/file/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method' }, 405)
      const name = safeName(decodeURIComponent(sub.slice('/file/'.length)))
      if (name === null) return json({ error: 'bad name' }, 400)
      // ?download=1 → 按附件下发，页面里的「下载」按钮走这条
      const asAttachment = url.searchParams.get('download') !== null
      try {
        const buffer = await readFile(path.join(config.outputDir, name))
        return new Response(buffer, {
          status: 200,
          headers: {
            'content-type': name.toLowerCase().endsWith('.png')
              ? 'image/png'
              : name.toLowerCase().endsWith('.webp')
                ? 'image/webp'
                : 'image/jpeg',
            'content-length': String(buffer.length),
            'cache-control': 'no-store',
            ...(asAttachment
              ? { 'content-disposition': `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}` }
              : {}),
          },
        })
      } catch {
        return json({ error: 'not found' }, 404)
      }
    }

    /* GET /comfyui：当前进程状态。每次请求都真探一次 /system_stats，
       否则用户在外部关掉 ComfyUI 后画布会一直显示"就绪"。 */
    if (sub === '/comfyui') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method' }, 405)
      const control = deps.comfy?.()
      if (!control) return json({ error: '进程监护不可用', comfy: null }, 503)
      try {
        return json(await control.refresh())
      } catch (error) {
        return json({ ...control.snapshot(), error: error instanceof Error ? error.message : String(error) })
      }
    }

    /* POST /paint 不在这里处理：资源路由被宿主限制为 GET/HEAD
       （dsh-host-webserver 的 RESOURCE_METHODS = "GET, HEAD"），
       它在 registerCanvasRoutes 末尾用 exact 处理器路由单独接管。 */

    if (sub === '/job') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method' }, 405)
      const id = url.searchParams.get('id')
      if (!id) return json({ error: 'missing id' }, 400)
      const job = jobs.get(id)
      if (!job) return json({ error: 'not found' }, 404)
      return json({
        id: job.id,
        engine: job.engine,
        state: job.state,
        elapsedMs: Date.now() - job.startedAt,
        progress: job.progress,
        apiModel: job.apiModel,
        size: job.size,
        result: job.result,
        error: job.error,
      })
    }

    return json({ error: 'not found', path: sub }, 404)
  }

  const dispose = webServer.register({ kind: 'prefix', path: CANVAS_ROUTE, resource })

  /**
   * 生图入口只能走处理器路由：宿主的资源路由一律只收 GET/HEAD，
   * 其余方法在匹配后立刻 405 且不读请求体，所以 POST 必须单独注册。
   * exact 优先于最长 prefix 匹配，且 (kind, path) 不与上面那条重复。
   */
  const disposePaint = webServer.register({
    kind: 'exact',
    path: `${CANVAS_ROUTE}/paint`,
    handler: async (request, response) => {
      // exact 路由在方法匹配之前就命中了，GET/HEAD 打到这里要明确拒绝
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'method not allowed', allow: 'POST' })
        return
      }
      try {
        const raw = await readJsonBody(request)
        const outcome = startPaint(raw)
        writeJson(response, outcome.status, outcome.body)
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === 'body too large'
        writeJson(response, tooLarge ? 413 : 400, {
          error: tooLarge ? 'body too large' : 'bad json',
        })
      }
    },
  })

  /** 删除同理：POST 只能走处理器路由 */
  const disposeDelete = webServer.register({
    kind: 'exact',
    path: `${CANVAS_ROUTE}/delete`,
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'method not allowed', allow: 'POST' })
        return
      }
      try {
        const outcome = await startDelete(await readJsonBody(request))
        writeJson(response, outcome.status, outcome.body)
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === 'body too large'
        writeJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'body too large' : 'bad json' })
      }
    },
  })

  /** 撤销删除：把 .trash 里的图搬回 output（POST，同上只能走处理器路由） */
  const disposeRestore = webServer.register({
    kind: 'exact',
    path: `${CANVAS_ROUTE}/restore`,
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'method not allowed', allow: 'POST' })
        return
      }
      try {
        const outcome = await startRestore(await readJsonBody(request))
        writeJson(response, outcome.status, outcome.body)
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === 'body too large'
        writeJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'body too large' : 'bad json' })
      }
    },
  })

  /** 清空回收站：默认只清 30 天前的，`olderThanDays: 0.0001` 可以立刻清空 */
  const disposePurge = webServer.register({
    kind: 'exact',
    path: `${CANVAS_ROUTE}/trash/purge`,
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'method not allowed', allow: 'POST' })
        return
      }
      try {
        const outcome = await startPurge(await readJsonBody(request))
        writeJson(response, outcome.status, outcome.body)
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === 'body too large'
        writeJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'body too large' : 'bad json' })
      }
    },
  })

  /** 局部重绘的遮罩上传：PNG base64 落盘后，/paint 用 mask 字段引用它 */
  const disposeMask = webServer.register({
    kind: 'exact',
    path: `${CANVAS_ROUTE}/mask`,
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'method not allowed', allow: 'POST' })
        return
      }
      try {
        const outcome = await startMask(await readJsonBody(request))
        writeJson(response, outcome.status, outcome.body)
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === 'body too large'
        writeJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'body too large' : 'bad json' })
      }
    },
  })

  /** 放大/拼图产物的落盘（POST）：面板把 canvas 渲染出来的 PNG 交回来 */
  const disposeSaveImage = webServer.register({
    kind: 'exact',
    path: `${CANVAS_ROUTE}/save-image`,
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'method not allowed', allow: 'POST' })
        return
      }
      try {
        const outcome = await startSaveImage(await readJsonBody(request, 100 * 1024 * 1024))
        writeJson(response, outcome.status, outcome.body)
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === 'body too large'
        writeJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'body too large' : 'bad json' })
      }
    },
  })

  /** 重绘放大的一片瓦片（POST）：转 /images/edits，只回图不落盘 */
  const disposeApiEdit = webServer.register({
    kind: 'exact',
    path: `${CANVAS_ROUTE}/api-edit`,
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'method not allowed', allow: 'POST' })
        return
      }
      try {
        const outcome = await startApiEdit(await readJsonBody(request, 40 * 1024 * 1024))
        writeJson(response, outcome.status, outcome.body)
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === 'body too large'
        writeJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'body too large' : 'bad json' })
      }
    },
  })

  /** 图生图（POST）：源图 + 提示词 → 改图并落盘 */
  const disposeImg2Img = webServer.register({
    kind: 'exact',
    path: `${CANVAS_ROUTE}/img2img`,
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'method not allowed', allow: 'POST' })
        return
      }
      try {
        const outcome = await startImg2Img(await readJsonBody(request, 64 * 1024 * 1024))
        writeJson(response, outcome.status, outcome.body)
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === 'body too large'
        writeJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'body too large' : 'bad json' })
      }
    },
  })

  /** 提示词优化同样走处理器路由（POST） */
  const disposeOptimize = webServer.register({
    kind: 'exact',
    path: `${CANVAS_ROUTE}/optimize`,
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'method not allowed', allow: 'POST' })
        return
      }
      try {
        const outcome = await startOptimize(await readJsonBody(request))
        writeJson(response, outcome.status, outcome.body)
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === 'body too large'
        writeJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'body too large' : 'bad json' })
      }
    },
  })

  /** 启动 / 关闭 ComfyUI：同样只能走处理器路由（POST） */
  const disposeComfyStart = webServer.register({
    kind: 'exact',
    path: `${CANVAS_ROUTE}/comfyui/start`,
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'method not allowed', allow: 'POST' })
        return
      }
      const outcome = await startComfy()
      writeJson(response, outcome.status, outcome.body)
    },
  })

  const disposeComfyStop = webServer.register({
    kind: 'exact',
    path: `${CANVAS_ROUTE}/comfyui/stop`,
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'method not allowed', allow: 'POST' })
        return
      }
      const outcome = await stopComfy()
      writeJson(response, outcome.status, outcome.body)
    },
  })

  deps.log(
    `[tlcomfyui] 画布端点已挂载：${CANVAS_ROUTE}（GET config / gallery / trash / file(+-download) / job / comfyui；POST ${CANVAS_ROUTE}/paint、/mask、/save-image、/delete、/restore、/trash/purge、/img2img、/optimize、/comfyui/start、/comfyui/stop）`,
  )

  return () => {
    for (const controller of controllers.values()) controller.abort()
    controllers.clear()
    jobs.clear()
    disposePurge()
    disposeRestore()
    disposeComfyStop()
    disposeComfyStart()
    disposeOptimize()
    disposeSaveImage()
    disposeApiEdit()
    disposeImg2Img()
    disposeMask()
    disposeDelete()
    disposePaint()
    dispose()
  }
}
