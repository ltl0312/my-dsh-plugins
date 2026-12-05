// packages/tlcomfyui/src/api-engine.ts
//
// 「API 生图」引擎：直连 OpenAI 兼容的 /images/generations。
//
// 为什么插件自己发 HTTP，而不是借宿主的 llm 服务：
//   宿主 llm 只暴露 listProviders / listModels / stream（见 optimize.ts 的 LlmLike），
//   拿不到 provider 的 baseURL 与 apiKey；而 gpt-image 在 profile 里登记的是
//   `api: openai-completions` + `apiKeyEnv: GPT_IMAGE_API_KEY`，宿主没有 image 专用服务。
//   所以这里按 provider 的 registry 形态（baseURL + key）直连，语义与 dsh-image-gen 一致。
//
// 密钥解析顺序（任一命中即用，全部缺失才算不可用）：
//   1. 插件配置 apiKey（明文，只要用户愿意）；
//   2. 进程环境变量 apiKeyEnv（默认 GPT_IMAGE_API_KEY）；
//   3. ~/.dsh/.credentials.yaml 里的同名键（宿主凭据库落盘形态）。
// 第 3 条是为「宿主用凭据服务托管 key、但插件进程拿不到解析接口」准备的兜底；
// 只读取、不回写、不落日志（日志里只出现来源名）。

import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type ApiErrorCode = 'config' | 'auth' | 'rate' | 'timeout' | 'network' | 'upstream' | 'empty'

const HINTS: Record<ApiErrorCode, string> = {
  config: 'API 生图配置不完整：检查 baseUrl / 模型名 / 密钥',
  auth: '密钥被拒绝（401/403）：确认 GPT_IMAGE_API_KEY 有效且能访问该网关',
  rate: '网关限流或额度用尽（429）：等一会儿再试，或换一个生图模型',
  timeout: '等待超时：API 出图通常 40~90 秒，可在设置里调大 apiTimeoutMs',
  network: '连不上生图网关：检查 baseUrl 与网络（代理 / DNS）',
  upstream: '网关返回了错误，详情见 detail',
  empty: '网关返回成功但没有图片数据（b64_json / url 都为空）',
}

export class ApiEngineError extends Error {
  readonly code: ApiErrorCode
  readonly hint: string
  readonly detail?: string
  readonly status?: number

  constructor(code: ApiErrorCode, message: string, detail?: string, status?: number) {
    super(message)
    this.name = 'ApiEngineError'
    this.code = code
    this.hint = HINTS[code]
    this.detail = detail
    this.status = status
  }
}

/**
 * 画质档 → 短边像素（面板展示用的「意图档位」）。
 *
 * 实测结论（media.a6api.net，2026-12）：**该网关把每张图的总像素封在约 1.57MP**，
 * 与请求尺寸无关 —— 请求 2160x2160 / 3840x2160 回来的都是 1254x1254 级别的图，
 * 请求 1024x1024 反而被放大到 1254x1254，16:9 请求 1664x936 回来 1672x941（面积恒等）。
 * 所以 API 引擎拿不到真 4K；反应到请求上是「把意图档位夹到上限」，需要真 4K 时用本地 ComfyUI。
 */
export const QUALITY_SHORT_EDGE: Record<string, number> = { '1k': 1024, '2k': 1440, '4k': 2160 }

/** gpt-image 系列的单图上限面积（实测 1:1 → 1254×1254） */
export const API_MAX_AREA = 1254 * 1254

/**
 * 不同模型的上游上限并不一样，实测（2026-12）：
 * - gpt-image-* ：面积恒定约 1.57MP（1254×1254 / 1671×941）
 * - grok-imagine-image：请求 4096² → 2048²，请求 7680×4320 → 2816×1584，约 4.46MP
 * 所以「能上多大」取决于模型，而不是网关整体。
 */
export const API_MAX_AREA_GROK = 2816 * 1584

/** 按模型前缀取单图面积上限（默认走 gpt-image 的 1.57MP） */
export function maxAreaForModel(model?: string): number {
  return /^grok-/i.test(String(model || '')) ? API_MAX_AREA_GROK : API_MAX_AREA
}

/** 面板展示：模型前缀 → 上限面积，前端据此算提示 */
export const API_MODEL_CAPS = [
  { prefix: 'grok-', area: API_MAX_AREA_GROK, note: '约 4.5MP（2816×1584 / 2048²）' },
  { prefix: '', area: API_MAX_AREA, note: '约 1.57MP（1254×1254 / 1671×941）' },
]

const MAX_EDGE = 4096
const MIN_EDGE = 256

function snapEdge(value: number): number {
  const rounded = Math.round(value / 32) * 32
  return Math.max(MIN_EDGE, Math.min(MAX_EDGE, rounded))
}

/** 画幅 + 画质 → 网关尺寸（短边取画质档，长边按比例换算并对齐 32、上限 4096） */
export function sizeForRatio(
  ratio: string,
  quality = '2k',
  model?: string,
): { width: number; height: number; size: string; note?: string } {
  const match = /^\s*(\d+(?:\.\d+)?)\s*[:x×/]\s*(\d+(?:\.\d+)?)\s*$/.exec(String(ratio || ''))
  let value = 1
  if (match) {
    const w = Number(match[1])
    const h = Number(match[2])
    if (Number.isFinite(w) && Number.isFinite(h) && h > 0 && w > 0) value = w / h
  }
  const short = QUALITY_SHORT_EDGE[String(quality || '').toLowerCase()] ?? QUALITY_SHORT_EDGE['2k']
  let width: number
  let height: number
  // 短边原样保留（2160 不是 32 的倍数，snap 会把 4K 方形顶成 2176），只对换算出来的长边取整
  if (value === 1) {
    width = short
    height = short
  } else if (value > 1) {
    height = short
    width = snapEdge(short * value)
  } else {
    width = short
    height = snapEdge(short / value)
  }
  const notes: string[] = []
  if ((value >= 1 ? Math.round(short * value) : Math.round(short / value)) > MAX_EDGE) {
    notes.push(`长边上限 ${MAX_EDGE}px`)
  }
  // 面积夹到该模型的上限：超标就等比缩，缩完再取整（不加 32 对齐 —— 上游自己就是按面积等比归一）
  const maxArea = maxAreaForModel(model)
  if (width * height > maxArea) {
    const k = Math.sqrt(maxArea / (width * height))
    width = Math.max(MIN_EDGE, Math.round(width * k))
    height = Math.max(MIN_EDGE, Math.round(height * k))
    // 取整可能让面积溢出几十像素，逐像素回收到上限之下（宁可小一点也不要越界）
    while (width * height > maxArea) {
      if (width >= height) width -= 1
      else height -= 1
    }
    notes.push(
      `该模型单图上限约 ${(maxArea / 1e6).toFixed(2)}MP，实际请求 ${width}×${height}；再大的尺寸请用画布「放大」或本地引擎`,
    )
  }
  const note = notes.length > 0 ? notes.join('；') : undefined
  return { width, height, size: `${width}x${height}`, ...(note ? { note } : {}) }
}

/** 面板展示用的三档尺寸表（客户端不再自己算） */
export const API_SIZE_TABLE = [
  { key: '1:1', size: '1024x1024', width: 1024, height: 1024 },
  { key: '2:3', size: '1024x1536', width: 1024, height: 1536 },
  { key: '3:4', size: '1024x1536', width: 1024, height: 1536 },
  { key: '9:16', size: '1024x1536', width: 1024, height: 1536 },
  { key: '3:2', size: '1536x1024', width: 1536, height: 1024 },
  { key: '4:3', size: '1536x1024', width: 1536, height: 1024 },
  { key: '16:9', size: '1536x1024', width: 1536, height: 1024 },
  { key: '21:9', size: '1536x1024', width: 1536, height: 1024 },
]

/** 模型清单：配置里的逗号分隔串 → 去空去重的数组 */
export function parseModels(raw: string): string[] {
  return String(raw || '')
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/** 读 ~/.dsh/.credentials.yaml 的扁平键值（只认 `KEY: value`，够用且不引 yaml 依赖） */
function readCredentialFile(file: string): Record<string, string> {
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return {}
  }
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+?)\s*$/.exec(line)
    if (!match) continue
    let value = match[2]
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (value.length > 0) out[match[1]] = value
  }
  return out
}

export interface ApiKeyResolution {
  key: string | null
  /** 密钥来源：config / env / credentials-file / none —— 只用于面板与日志，绝不回显 key 本身 */
  source: 'config' | 'env' | 'credentials-file' | 'none'
  envName: string
}

/** 解析 API 密钥（见文件头注释的三级顺序） */
export function resolveApiKey(options: {
  explicit?: string
  envName?: string
  credentialsFile?: string
  env?: Record<string, string | undefined>
}): ApiKeyResolution {
  const envName = (options.envName || 'GPT_IMAGE_API_KEY').trim() || 'GPT_IMAGE_API_KEY'
  const explicit = typeof options.explicit === 'string' ? options.explicit.trim() : ''
  if (explicit.length > 0) return { key: explicit, source: 'config', envName }

  const env = options.env ?? process.env
  const fromEnv = typeof env[envName] === 'string' ? String(env[envName]).trim() : ''
  if (fromEnv.length > 0) return { key: fromEnv, source: 'env', envName }

  const file = options.credentialsFile || path.join(os.homedir(), '.dsh', '.credentials.yaml')
  const fromFile = readCredentialFile(file)[envName]
  if (typeof fromFile === 'string' && fromFile.trim().length > 0) {
    return { key: fromFile.trim(), source: 'credentials-file', envName }
  }
  return { key: null, source: 'none', envName }
}

export interface ApiImageRequest {
  baseUrl: string
  apiKey: string
  model: string
  prompt: string
  size: string
  timeoutMs?: number
  signal?: AbortSignal
}

export interface ApiImageResult {
  buffer: Buffer
  mimeType: string
  width: number
  height: number
  size: string
  model: string
  revisedPrompt?: string
  elapsedMs: number
}

function mimeForFormat(format: unknown): string {
  const value = String(format || '').toLowerCase()
  if (value === 'jpg' || value === 'jpeg') return 'image/jpeg'
  if (value === 'webp') return 'image/webp'
  return 'image/png'
}

/** PNG 的 IHDR 宽高（网关不回报尺寸时用它兜底） */
function pngSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null
  if (buffer.readUInt32BE(0) !== 0x89504e47) return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

function classify(status: number, text: string): ApiEngineError {
  const detail = text.slice(0, 2000)
  if (status === 401 || status === 403) return new ApiEngineError('auth', `密钥被拒绝（HTTP ${status}）`, detail, status)
  if (status === 429) return new ApiEngineError('rate', '网关限流（HTTP 429）', detail, status)
  if (status >= 500) return new ApiEngineError('upstream', `网关内部错误（HTTP ${status}）`, detail, status)
  return new ApiEngineError('upstream', `生图请求失败（HTTP ${status}）`, detail, status)
}

/**
 * 发起一次 API 生图。
 *
 * 网关实测（gpt-image 系）返回 `{ data: [{ b64_json, revised_prompt }] }`，没有 url 字段，
 * 所以优先读 b64_json；个别兼容网关会回 url，这里也兜一层（再 GET 一次）。
 */
export async function generateViaApi(request: ApiImageRequest): Promise<ApiImageResult> {
  const base = String(request.baseUrl || '').trim().replace(/\/+$/, '')
  if (base.length === 0) throw new ApiEngineError('config', 'baseUrl 为空')
  if (!request.apiKey) throw new ApiEngineError('config', 'API Key 为空')
  if (!request.model) throw new ApiEngineError('config', '没有指定生图模型')
  if (!request.prompt || !request.prompt.trim()) throw new ApiEngineError('config', 'prompt 为空')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? 180_000)
  const abortByCaller = () => controller.abort()
  request.signal?.addEventListener('abort', abortByCaller, { once: true })
  const startedAt = Date.now()

  try {
    let response: Response
    try {
      response = await fetch(`${base}/images/generations`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${request.apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ model: request.model, prompt: request.prompt, n: 1, size: request.size }),
        signal: controller.signal,
      })
    } catch (error) {
      const aborted = (error as Error)?.name === 'AbortError'
      if (aborted) throw new ApiEngineError('timeout', '生图请求超时或被取消', (error as Error)?.message)
      throw new ApiEngineError('network', `连不上 ${base}`, (error as Error)?.message ?? String(error))
    }

    const text = await response.text()
    if (!response.ok) throw classify(response.status, text)

    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      throw new ApiEngineError('upstream', '网关返回的不是 JSON', text.slice(0, 500))
    }

    const record = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
    const data = Array.isArray(record.data) ? record.data : []
    const first = (data[0] && typeof data[0] === 'object' ? data[0] : {}) as Record<string, unknown>
    const revisedPrompt = typeof first.revised_prompt === 'string' ? first.revised_prompt : undefined

    let buffer: Buffer | null = null
    if (typeof first.b64_json === 'string' && first.b64_json.length > 0) {
      buffer = Buffer.from(first.b64_json, 'base64')
    } else if (typeof first.url === 'string' && first.url.length > 0) {
      const image = await fetch(first.url, { signal: controller.signal })
      if (!image.ok) {
        throw new ApiEngineError('upstream', `图片下载失败（HTTP ${image.status}）`, first.url.slice(0, 200), image.status)
      }
      buffer = Buffer.from(await image.arrayBuffer())
    }
    if (!buffer || buffer.length === 0) throw new ApiEngineError('empty', '网关没有返回图片数据', text.slice(0, 500))

    const format = typeof first.output_format === 'string' ? first.output_format : undefined
    const measured = pngSize(buffer)
    const [width, height] = measured
      ? [measured.width, measured.height]
      : request.size.split('x').map((part) => Number(part) || 0)

    return {
      buffer,
      mimeType: mimeForFormat(format),
      width,
      height,
      size: request.size,
      model: request.model,
      ...(revisedPrompt ? { revisedPrompt } : {}),
      elapsedMs: Date.now() - startedAt,
    }
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', abortByCaller)
  }
}

export interface ApiEditRequest {
  baseUrl: string
  apiKey: string
  model: string
  prompt: string
  /** 源图字节（浏览器裁好的瓦片，PNG / JPEG 都行） */
  image: Buffer
  mimeType: string
  /** 期望输出尺寸 "WxH"；网关按需夹到模型上限 */
  size: string
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * 「重绘放大」用的一次调用：POST /images/edits（multipart）。
 *
 * 与 /images/generations 的区别：这里带一张图进去，模型在它的基础上重绘并补细节，
 * 所以放大后是真的多了信息，而不像画布插值那样只是把像素拉大。
 * 代价是按瓦片调用（一张 4K 要 4 次、8K 要 9 次），且相邻瓦片的风格会有轻微差异。
 */
export async function editViaApi(request: ApiEditRequest): Promise<ApiImageResult> {
  const base = String(request.baseUrl || '').trim().replace(/\/+$/, '')
  if (base.length === 0) throw new ApiEngineError('config', 'baseUrl 为空')
  if (!request.apiKey) throw new ApiEngineError('config', 'API Key 为空')
  if (!request.model) throw new ApiEngineError('config', '没有指定生图模型')
  if (!request.prompt || !request.prompt.trim()) throw new ApiEngineError('config', 'prompt 为空')
  if (!request.image || request.image.length === 0) throw new ApiEngineError('config', '源图为空')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? 240_000)
  const abortByCaller = () => controller.abort()
  request.signal?.addEventListener('abort', abortByCaller, { once: true })
  const startedAt = Date.now()

  try {
    const form = new FormData()
    form.append('model', request.model)
    form.append('prompt', request.prompt)
    form.append('n', '1')
    form.append('size', request.size)
    form.append('image', new Blob([new Uint8Array(request.image)], { type: request.mimeType }), 'tile.png')

    let response: Response
    try {
      response = await fetch(`${base}/images/edits`, {
        method: 'POST',
        headers: { authorization: `Bearer ${request.apiKey}`, accept: 'application/json' },
        body: form,
        signal: controller.signal,
      })
    } catch (error) {
      const aborted = (error as Error)?.name === 'AbortError'
      if (aborted) throw new ApiEngineError('timeout', '重绘请求超时或被取消', (error as Error)?.message)
      throw new ApiEngineError('network', `连不上 ${base}`, (error as Error)?.message ?? String(error))
    }

    const text = await response.text()
    if (!response.ok) throw classify(response.status, text)

    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      throw new ApiEngineError('upstream', '网关返回的不是 JSON', text.slice(0, 500))
    }

    const record = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
    const data = Array.isArray(record.data) ? record.data : []
    const first = (data[0] && typeof data[0] === 'object' ? data[0] : {}) as Record<string, unknown>
    const revisedPrompt = typeof first.revised_prompt === 'string' ? first.revised_prompt : undefined

    let buffer: Buffer | null = null
    if (typeof first.b64_json === 'string' && first.b64_json.length > 0) {
      buffer = Buffer.from(first.b64_json, 'base64')
    } else if (typeof first.url === 'string' && first.url.length > 0) {
      const image = await fetch(first.url, { signal: controller.signal })
      if (!image.ok) {
        throw new ApiEngineError('upstream', `图片下载失败（HTTP ${image.status}）`, first.url.slice(0, 200), image.status)
      }
      buffer = Buffer.from(await image.arrayBuffer())
    }
    if (!buffer || buffer.length === 0) throw new ApiEngineError('empty', '重绘没有返回图片数据', text.slice(0, 500))

    const format = typeof first.output_format === 'string' ? first.output_format : undefined
    const measured = pngSize(buffer)
    const [width, height] = measured
      ? [measured.width, measured.height]
      : request.size.split('x').map((part) => Number(part) || 0)

    return {
      buffer,
      mimeType: mimeForFormat(format),
      width,
      height,
      size: request.size,
      model: request.model,
      ...(revisedPrompt ? { revisedPrompt } : {}),
      elapsedMs: Date.now() - startedAt,
    }
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', abortByCaller)
  }
}
