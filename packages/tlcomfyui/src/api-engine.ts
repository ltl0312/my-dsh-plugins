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
 * 画质档 → 目标长边像素。
 *
 * 实测（media.a6api.net，2026-12-05，gpt-image-2.5-sunburst）：
 *   1024×1024 → 1254×1254（网关把 1K 底座超分到 1.57MP）
 *   2160×2160 → 2160×2160、2560×1440 → 2560×1440、3840×3840 → 3840×3840、4096×4096 → 4096×4096
 * 同一型号在别的上游路由上曾被夹到 1254×1254 —— 网关行为随路由变化，**所以这里不做面积夹**：
 * 按用户意图请求原样尺寸，实际返回多大由 canvas.ts 写进 meta 与 job，面板据实显示。
 */
export const QUALITY_LONG_EDGE: Record<string, number> = { '1k': 1024, '2k': 2048, '4k': 3840, '8k': 7680 }

/** 旧字段名（/config.engines.api.shortEdges 与前端提示沿用） */
export const QUALITY_SHORT_EDGE = QUALITY_LONG_EDGE

/** 上游尺寸硬边界：超出截断并在 note 说明，不做等比缩（缩了就成静默降级） */
export const MAX_API_EDGE = 8192
export const MIN_API_EDGE = 256

/** 面板提示用的实测事实（只用于文案，不参与任何夹取） */
export const API_MODEL_NOTES = [
  { prefix: 'grok-imagine-image', note: '实测上限 2816×1584（4.46MP）' },
]

/**
 * 网关承认的合法尺寸。
 *
 * 2026-12-14 实测（https://media.a6api.net，gpt-image-2.5-*）：
 *   1024×1024 / 1024×1536 / 1536×1024 → 原样返回
 *   1152×2048、1536×2688、2160×3840 → **一律回 1254×1254**（1.57MP 方块，画幅也丢了）
 * 也就是说这类型号事实上退化成 OpenAI 三档；请求别的尺寸不是"被缩"，是"被换成另一张图"。
 * 2.6-* 实测仍按请求尺寸出图（2160×3840 原样）。
 */
export const API_LEGAL_SIZES = {
  square: { width: 1024, height: 1024 },
  portrait: { width: 1024, height: 1536 },
  landscape: { width: 1536, height: 1024 },
} as const

/** `9:16` / `9x16` / `16/9` → 宽高比数值；解析不出来按 1:1 */
export function parseRatio(ratio: string): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*[:x×/]\s*(\d+(?:\.\d+)?)\s*$/.exec(String(ratio || ''))
  if (!match) return 1
  const w = Number(match[1])
  const h = Number(match[2])
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return 1
  return w / h
}

/** 画幅 → 三档合法尺寸里最接近的那一档（trio 型模型专用） */
export function legalSizeFor(ratio: string): { width: number; height: number; size: string; orientation: 'portrait' | 'square' | 'landscape' } {
  const value = parseRatio(ratio)
  const orientation = value > 1.02 ? 'landscape' : value < 0.98 ? 'portrait' : 'square'
  const pick = API_LEGAL_SIZES[orientation]
  return { width: pick.width, height: pick.height, size: `${pick.width}x${pick.height}`, orientation }
}

export type SizeFidelity = 'matched' | 'ratio-kept' | 'aspect-lost'

/**
 * 请求尺寸 vs 实际出图尺寸的对账。
 *
 *   matched     —— 实际与请求一致（±1px）：模型 free 出图，能力缓存可记 free
 *   ratio-kept  —— 画幅对、像素少了（长边被夹）：可接受，但要在面板说明
 *   aspect-lost —— 画幅都被换掉了（trio 型模型收到非法尺寸）：必须记 trio 并告警
 */
export function sizeFidelity(
  wanted: string,
  actual: { width: number; height: number },
): { status: SizeFidelity; wantedAspect: number; actualAspect: number; deviationPct: number; areaRatio: number } {
  const [wantedW, wantedH] = String(wanted || '').split('x').map((part) => Number(part))
  const wantedAspect = wantedW > 0 && wantedH > 0 ? wantedW / wantedH : 1
  const actualAspect = actual.height > 0 ? actual.width / actual.height : 1
  const deviation = Math.abs(actualAspect - wantedAspect) / wantedAspect
  const deviationPct = Math.round(deviation * 1000) / 10
  const wantedArea = wantedW > 0 && wantedH > 0 ? wantedW * wantedH : 0
  const areaRatio = wantedArea > 0 ? (actual.width * actual.height) / wantedArea : 1
  let status: SizeFidelity = 'matched'
  if (Math.abs(actual.width - wantedW) > 1 || Math.abs(actual.height - wantedH) > 1) {
    status = deviation > 0.04 ? 'aspect-lost' : 'ratio-kept'
  }
  return { status, wantedAspect, actualAspect, deviationPct, areaRatio: Math.round(areaRatio * 100) / 100 }
}

function snapEdge(value: number): number {
  return Math.max(MIN_API_EDGE, Math.round(value / 16) * 16)
}

/**
 * 画幅 + 画质 → 请求尺寸。长边取画质档（1k/2k/4k/8k → 1024/2048/3840/7680），另一边按比例换算。
 * 返回的 size 可直接给 /images/generations；note 只描述实测事实与硬边界。
 */
export function sizeForRatio(
  ratio: string,
  quality = '2k',
  model?: string,
): { width: number; height: number; size: string; note?: string } {
  const value = parseRatio(ratio)
  const wanted = String(quality || '').toLowerCase().replace(/\s+/g, '')
  const tier = ['8k', '4k', '2k', '1k'].find((key) => wanted.includes(key)) || '2k'
  const longEdge = QUALITY_LONG_EDGE[tier] ?? QUALITY_LONG_EDGE['2k']
  let width: number
  let height: number
  if (value >= 1) {
    width = longEdge
    height = snapEdge(longEdge / value)
  } else {
    height = longEdge
    width = snapEdge(longEdge * value)
  }
  const notes: string[] = []
  if (Math.max(width, height) > MAX_API_EDGE) {
    const k = MAX_API_EDGE / Math.max(width, height)
    width = snapEdge(width * k)
    height = snapEdge(height * k)
    notes.push('长边上限 ' + MAX_API_EDGE + 'px，请求已截到 ' + width + '×' + height)
  }
  const fact = API_MODEL_NOTES.find((item) => item.prefix.length > 0 && String(model || '').startsWith(item.prefix))
  if (fact) notes.push(fact.note)
  const note = notes.length > 0 ? notes.join('；') : undefined
  return { width, height, size: width + 'x' + height, ...(note ? { note } : {}) }
}

/** 面板展示：各画幅在 4K 档下的请求尺寸 */
export const API_SIZE_TABLE = (['1:1', '3:4', '2:3', '9:16', '4:3', '3:2', '16:9', '21:9'] as const).map((key) => {
  const target = sizeForRatio(key, '4k')
  return { key, size: target.size, width: target.width, height: target.height }
})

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

    let text: string
    try {
      text = await response.text()
    } catch (error) {
      const name = (error as Error)?.name
      // 8K 一张 51 MB，b64 后 68 MB，回传时间经常超过 2 分钟。
      // 只在 headers 阶段 abort 会被上面的 catch 接住；这里是 body 阶段，必须单独归类，
      // 否则裸 AbortError 会漏到 describe() 变成误导性的 code 'http'。
      if (name === 'AbortError' || name === 'TimeoutError') {
        throw new ApiEngineError(
          'timeout',
          `生图请求超时（${Math.round((request.timeoutMs ?? 180_000) / 1000)} 秒）：图已开始回传但没下完`,
          (error as Error)?.message,
        )
      }
      throw new ApiEngineError('network', '读取响应体失败', (error as Error)?.message ?? String(error))
    }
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
