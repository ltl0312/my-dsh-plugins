// packages/tlcomfyui/src/comfy.ts
//
// ComfyUI HTTP 客户端。
//
// 三个刻意的选择：
//
// 1. **轮询负责判定，WebSocket 只负责步数**。/history/{id} + /queue 的轮询
//    （每 1.5 秒一个几 KB 的 GET）是唯一权威：任务在队列里凭空消失（ComfyUI 崩了/
//    被重启）能立刻识别，不依赖任何长连接。步数进度由 progress.ts 另外订阅
//    /ws?clientId=，宿主 Node 没有全局 WebSocket 时它自己降级为空订阅。
//    这样进度通道断了只是没有 8/25 步，不会把整张图的等待判死。
//
// 2. **连接失败要分类**。预检阶段 ECONNREFUSED = ComfyUI 没启动；轮询中途
//    ECONNREFUSED = ComfyUI 崩了（在 15.8 GiB 内存的机器上跑 Qwen-Image 2.1 + 4x
//    超分，这是最常见的失败）。两者给用户的下一步动作完全不同，不能混成一句
//    "fetch failed"。
//
// 3. **/object_info/{class} 而不是 /object_info**。整份清单约 2 MB，而这里只需要
//    四个 loader 的枚举值，按类取只要几 KB。

import { ComfyError, type ComfyGraph } from './types.js'

export interface ComfyClientOptions {
  baseUrl: string
  /** 轮询总超时（毫秒） */
  timeoutMs: number
  /** 轮询间隔（毫秒） */
  pollMs: number
  /** 宿主传入的中止信号（用户取消 / 会话结束） */
  signal?: AbortSignal
}

export interface OutputImage {
  filename: string
  subfolder: string
  type: string
}

interface CacheEntry {
  at: number
  options: string[]
}

/** 枚举值缓存：5 分钟内不重复问 ComfyUI（模型清单不会在一次会话里频繁变） */
const ENUM_CACHE = new Map<string, CacheEntry>()
const ENUM_TTL_MS = 5 * 60 * 1000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 把 fetch 的失败翻译成可行动的类别 */
function classifyTransport(error: unknown, phase: 'connect' | 'run'): ComfyError {
  const cause = (error as { cause?: { code?: string } } | undefined)?.cause
  const code = typeof cause?.code === 'string' ? cause.code : ''
  if (error instanceof Error && error.name === 'AbortError') {
    return new ComfyError('timeout', '请求被中止（超时或调用方取消）')
  }
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ECONNRESET') {
    return phase === 'connect'
      ? new ComfyError('offline', `连不上 ComfyUI（${code}）`, '先确认 ComfyUI 已启动并监听 8188')
      : new ComfyError('crashed', `生成途中与 ComfyUI 的连接断开（${code}）`)
  }
  const message = error instanceof Error ? error.message : String(error)
  return phase === 'connect'
    ? new ComfyError('offline', `连不上 ComfyUI：${message}`)
    : new ComfyError('crashed', `生成途中请求失败：${message}`)
}

/** 从 PNG 的 IHDR 里读出真实像素尺寸（用来核对 4x 超分到底生没生效） */
export function readPngSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null
  const signature = buffer.subarray(0, 8).toString('hex')
  if (signature !== '89504e470d0a1a0a') return null
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  return width > 0 && height > 0 ? { width, height } : null
}

export class ComfyClient {
  private readonly base: string
  private readonly timeoutMs: number
  private readonly pollMs: number
  private readonly signal?: AbortSignal

  constructor(options: ComfyClientOptions) {
    this.base = options.baseUrl.replace(/\/+$/, '')
    this.timeoutMs = options.timeoutMs
    this.pollMs = options.pollMs
    this.signal = options.signal
  }

  get baseUrl(): string {
    return this.base
  }

  /**
   * 本客户端复用同一个 clientId：`POST /prompt` 带上它，`/ws?clientId=` 也带上，
   * ComfyUI 才会把该任务的进度帧发给这一条连接。
   */
  readonly clientId = `tlcomfyui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

  /** 单次 HTTP：自带超时 + 转发宿主的中止信号 */
  private async request(path: string, init: RequestInit, phase: 'connect' | 'run', perRequestMs?: number): Promise<Response> {
    if (this.signal?.aborted) throw new ComfyError('timeout', '调用已被取消')
    const controller = new AbortController()
    const budget = Math.max(1000, perRequestMs ?? Math.min(this.timeoutMs, 30_000))
    const timer = setTimeout(() => controller.abort(), budget)
    const forward = (): void => controller.abort()
    this.signal?.addEventListener('abort', forward, { once: true })
    try {
      const response = await fetch(`${this.base}${path}`, { ...init, signal: controller.signal })
      return response
    } catch (error) {
      throw classifyTransport(error, phase)
    } finally {
      clearTimeout(timer)
      this.signal?.removeEventListener('abort', forward)
    }
  }

  private async json<T>(path: string, phase: 'connect' | 'run', init?: RequestInit): Promise<T> {
    const response = await this.request(path, init ?? { method: 'GET' }, phase)
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      // 404 是「这个节点类不存在」，交给调用方当空清单处理
      throw new ComfyError('http', `${path} → HTTP ${response.status}`, text.slice(0, 800))
    }
    return (await response.json()) as T
  }

  /** 预检：能拿到 /system_stats 就说明 ComfyUI 活着 */
  async preflight(): Promise<Record<string, unknown>> {
    return this.json<Record<string, unknown>>('/system_stats', 'connect', {
      method: 'GET',
      headers: { accept: 'application/json' },
    })
  }

  /**
   * 读某个节点某个输入口的枚举候选值。
   *
   * 返回 [] 表示「查不到」（节点类不存在 / 该输入不是 COMBO），调用方据此
   * 决定是保留模板里的值还是报错——绝不在这里抛，缺一个 loader 不代表整次调用该死。
   */
  async listEnumOptions(nodeClass: string, inputName: string): Promise<string[]> {
    const key = `${this.base}|${nodeClass}|${inputName}`
    const cached = ENUM_CACHE.get(key)
    if (cached && Date.now() - cached.at < ENUM_TTL_MS) return cached.options

    let payload: Record<string, unknown>
    try {
      payload = await this.json<Record<string, unknown>>(`/object_info/${encodeURIComponent(nodeClass)}`, 'connect')
    } catch (error) {
      if (error instanceof ComfyError && error.code === 'http') return []
      throw error
    }

    const info = payload[nodeClass] as
      | { input?: { required?: Record<string, unknown>; optional?: Record<string, unknown> } }
      | undefined
    const spec = info?.input?.required?.[inputName] ?? info?.input?.optional?.[inputName]
    const first = Array.isArray(spec) ? (spec as unknown[])[0] : undefined
    const options = Array.isArray(first) ? first.filter((item): item is string => typeof item === 'string') : []

    ENUM_CACHE.set(key, { at: Date.now(), options })
    return options
  }

  /** 提交任务，返回 prompt_id */
  /**
   * 把本地图片推进 ComfyUI 的 `input/`，返回可在 LoadImage 里引用的名字。
   *
   * `/upload/image` 收 multipart（字段 image + overwrite），返回
   * `{name, subfolder, type}`；LoadImage 要的是 `subfolder/name` 这种相对路径。
   */
  async uploadImage(filename: string, bytes: Buffer): Promise<string> {
    const form = new FormData()
    form.append('image', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), filename)
    form.append('overwrite', 'true')
    const response = await this.request('/upload/image', { method: 'POST', body: form }, 'run', 120_000)
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new ComfyError('http', `图片上传失败：HTTP ${response.status}`, text.slice(0, 800))
    }
    const payload = (await response.json()) as { name?: unknown; subfolder?: unknown }
    const name = typeof payload.name === 'string' ? payload.name : ''
    if (name.length === 0) throw new ComfyError('http', '图片上传后没拿到文件名')
    const subfolder = typeof payload.subfolder === 'string' ? payload.subfolder : ''
    return subfolder.length > 0 ? `${subfolder}/${name}` : name
  }

  async submit(graph: ComfyGraph): Promise<string> {
    const clientId = this.clientId
    const response = await this.request(
      '/prompt',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: graph, client_id: clientId }),
      },
      'connect',
      60_000,
    )

    const text = await response.text()
    if (!response.ok) {
      throw new ComfyError('http', `POST /prompt → HTTP ${response.status}`, text.slice(0, 1500))
    }

    let payload: { prompt_id?: unknown; node_errors?: unknown; error?: unknown }
    try {
      payload = JSON.parse(text) as typeof payload
    } catch {
      throw new ComfyError('http', 'POST /prompt 返回的不是 JSON', text.slice(0, 800))
    }

    const nodeErrors = payload.node_errors
    if (nodeErrors && typeof nodeErrors === 'object' && Object.keys(nodeErrors).length > 0) {
      throw new ComfyError(
        'execution',
        '工作流校验未通过（node_errors 非空）',
        JSON.stringify(nodeErrors).slice(0, 1500),
      )
    }
    if (payload.error) {
      throw new ComfyError('execution', 'ComfyUI 拒绝了这张图', JSON.stringify(payload.error).slice(0, 1200))
    }
    if (typeof payload.prompt_id !== 'string' || payload.prompt_id.length === 0) {
      throw new ComfyError('http', 'POST /prompt 没有返回 prompt_id', text.slice(0, 800))
    }
    return payload.prompt_id
  }

  /** 轮询直到出图 / 报错 / 超时 / 任务凭空消失 */
  async waitFor(promptId: string): Promise<{ images: OutputImage[]; elapsedMs: number }> {
    const started = Date.now()
    let vanished = 0

    while (Date.now() - started <= this.timeoutMs) {
      const history = await this.json<Record<string, HistoryEntry>>(`/history/${promptId}`, 'run')
      const entry = history[promptId]

      if (entry) {
        const statusStr = entry.status?.status_str
        if (statusStr === 'error') {
          throw new ComfyError('execution', 'ComfyUI 执行节点时报错', extractExecutionError(entry.status))
        }
        const images = collectImages(entry.outputs)
        if (images.length > 0) return { images, elapsedMs: Date.now() - started }
        if (entry.status?.completed === true || statusStr === 'success') {
          throw new ComfyError('empty', '任务已完成但没有产出图像', '检查 SaveImage / SaveImageAdvanced 节点的 images 接线')
        }
      }

      // 队列里也找不到、历史也没有：进程重启过，这条 prompt 已经不存在了
      const queue = await this.json<QueueSnapshot>('/queue', 'run')
      const queued = [...(queue.queue_running ?? []), ...(queue.queue_pending ?? [])].some(
        (item) => Array.isArray(item) && item[1] === promptId,
      )
      if (!queued && !entry) {
        vanished += 1
        if (vanished >= 3) {
          throw new ComfyError(
            'crashed',
            '任务从 ComfyUI 队列里消失了，且没有历史记录',
            '通常是进程崩溃或被重启（常见原因：显存/内存不足）',
          )
        }
      } else {
        vanished = 0
      }

      await sleep(this.pollMs)
    }

    throw new ComfyError('timeout', `等待 ${Math.round(this.timeoutMs / 1000)} 秒仍未出图`, `prompt_id=${promptId}`)
  }

  /** 取回产物二进制 */
  async download(image: OutputImage): Promise<Buffer> {
    const query = new URLSearchParams({
      filename: image.filename,
      subfolder: image.subfolder,
      type: image.type,
      rand: String(Date.now()),
    })
    const response = await this.request(`/view?${query.toString()}`, { method: 'GET' }, 'run', 120_000)
    if (!response.ok) {
      throw new ComfyError('http', `GET /view → HTTP ${response.status}`, image.filename)
    }
    return Buffer.from(await response.arrayBuffer())
  }
}

interface HistoryEntry {
  outputs?: Record<string, { images?: unknown }>
  status?: { status_str?: string; completed?: boolean; messages?: unknown }
}

interface QueueSnapshot {
  queue_running?: unknown[]
  queue_pending?: unknown[]
}

/** 优先取 461（SaveImage），退化到任意带 images 的输出 */
function collectImages(outputs: unknown): OutputImage[] {
  if (!outputs || typeof outputs !== 'object') return []
  const record = outputs as Record<string, { images?: unknown }>
  const preferred = record['461']?.images
  const pool = Array.isArray(preferred)
    ? preferred
    : Object.values(record).flatMap((entry) => (Array.isArray(entry?.images) ? entry.images : []))

  return pool.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const image = item as { filename?: unknown; subfolder?: unknown; type?: unknown }
    if (typeof image.filename !== 'string' || image.filename.length === 0) return []
    return [
      {
        filename: image.filename,
        subfolder: typeof image.subfolder === 'string' ? image.subfolder : '',
        type: typeof image.type === 'string' ? image.type : 'output',
      },
    ]
  })
}

/** 从 status.messages 里挖出可读的异常文本 */
function extractExecutionError(status: HistoryEntry['status']): string {
  const messages = Array.isArray(status?.messages) ? (status?.messages as unknown[]) : []
  for (const message of messages) {
    if (!Array.isArray(message)) continue
    const [kind, data] = message as [unknown, Record<string, unknown> | undefined]
    if (kind === 'execution_error' && data) {
      const node = typeof data.node_type === 'string' ? data.node_type : 'unknown node'
      const text = typeof data.exception_message === 'string' ? data.exception_message : '未知错误'
      return `${node}: ${text}`
    }
  }
  return JSON.stringify(status?.messages ?? null).slice(0, 1200)
}
