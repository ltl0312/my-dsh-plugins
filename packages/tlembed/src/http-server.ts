// packages/tlembed/src/http-server.ts
//
// 本地 OpenAI 兼容嵌入服务：POST /v1/embeddings（+ GET /health）。
// 只监听 127.0.0.1，不引入第三方依赖，也不做鉴权（契约允许无 Authorization）。
//
// 契约（调用方 dsh-prime-memory 0.32.x 只走远程 OpenAI 兼容协议）：
//   请求  { model: string, input: string | string[], dimensions?: number,
//           encoding_format?: 'float' }
//   响应  { object: 'list', model: string,
//           data: [{ object: 'embedding', index: number, embedding: number[] }, ...] }
//   data 条数 = 输入条数，index 与输入顺序一致，每条向量维度 = 模型 manifest 的 dim。
//   归一化（L2）由调用方自己再做一次，这里原样返回侧车结果。
//
// 这个模块只管 HTTP 协议、校验、错误码与关闭清理；推理全部交给注入的 backend.embed
// （线上是 SidecarProvider，单测可用假后端）。
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import type { AddressInfo } from 'node:net'

/** 只能绑定 IPv4 回环地址，不提供改 host 的入口。 */
export const LISTEN_HOST = '127.0.0.1' as const
export const EMBEDDINGS_PATH = '/v1/embeddings'
export const HEALTH_PATH = '/health'

/** 默认请求体上限 16 MiB：足够一批 2048 条以内的记忆文本，同时挡住误发的大包。 */
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024
/** 单次请求最多输入条数。 */
export const DEFAULT_MAX_INPUTS = 2048
/** 单条输入最大字符数（与调用方 maxInputChars 的上限一致）。 */
export const DEFAULT_MAX_INPUT_CHARS = 100_000

export type HttpLogger = (level: 'info' | 'warn' | 'error', message: string) => void

/** 推理后端的最小形状：SidecarProvider（返回 Float32Array[]）结构上满足它。 */
export interface EmbeddingBackend {
  embed(texts: string[]): Promise<readonly ArrayLike<number>[]>
}

export type HttpServerState = 'stopped' | 'starting' | 'listening' | 'failed'

export interface HttpServerStatus {
  state: HttpServerState
  host: typeof LISTEN_HOST
  /** 监听中为实际端口；未监听时为配置端口。 */
  port: number
  /** OpenAI baseUrl（监听中才有）：http://127.0.0.1:<port>/v1 */
  url?: string
  /** 健康检查地址（监听中才有）。 */
  healthUrl?: string
  model: string
  dim: number
  /** 最近一次监听失败的原因（EADDRINUSE / EACCES / 其他），成功后清空。 */
  lastError?: string
  startedAt?: number
  embedRequests: number
  embedFailures: number
}

export interface HttpServerOptions {
  /** 0 表示由系统分配（单测用）；线上来自 config.port（1..65535）。 */
  port: number
  modelId: string
  dim: number
  backend: EmbeddingBackend
  maxBodyBytes?: number
  maxInputs?: number
  maxInputChars?: number
  log?: HttpLogger
}

interface ErrorPayload {
  message: string
  type: 'invalid_request_error' | 'server_error'
  param?: string | null
  code?: string | null
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function formatListenError(error: unknown, port: number): string {
  const err = error as NodeJS.ErrnoException | undefined
  const code = typeof err?.code === 'string' ? err.code : undefined
  if (code === 'EADDRINUSE') return `端口 ${port} 已被占用（${LISTEN_HOST}:${port}，EADDRINUSE）`
  if (code === 'EACCES') return `没有权限监听端口 ${port}（EACCES）`
  const detail = err instanceof Error ? err.message : String(error)
  return `监听 ${LISTEN_HOST}:${port} 失败：${detail}${code !== undefined ? `（${code}）` : ''}`
}

function errorText(error: unknown, maxLength = 400): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.length > maxLength ? `${raw.slice(0, maxLength)}…` : raw
}

type BodyResult = { ok: true; body: Buffer } | { ok: false; reason: 'too_large' | 'aborted' }

/**
 * 读完整个请求体；超过上限立即放弃累积（返回 too_large），不把大包留在内存里。
 * 不抛错：客户端中途断开时返回 aborted，由调用方安静收场。
 */
function readBody(req: IncomingMessage, limit: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const finish = (result: BodyResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      size += buffer.length
      if (size > limit) {
        chunks.length = 0
        finish({ ok: false, reason: 'too_large' })
        return
      }
      chunks.push(buffer)
    })
    req.on('end', () => finish({ ok: true, body: Buffer.concat(chunks, size) }))
    req.on('error', () => finish({ ok: false, reason: 'aborted' }))
    req.on('aborted', () => finish({ ok: false, reason: 'aborted' }))
    req.on('close', () => {
      if (!req.complete) finish({ ok: false, reason: 'aborted' })
    })
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class EmbeddingHttpServer {
  private readonly requestedPort: number
  private readonly modelId: string
  private readonly dim: number
  private readonly backend: EmbeddingBackend
  private readonly maxBodyBytes: number
  private readonly maxInputs: number
  private readonly maxInputChars: number
  private readonly log?: HttpLogger

  private state: HttpServerState = 'stopped'
  private active?: { server: Server; sockets: Set<Socket> }
  private boundPort?: number
  private lastError?: string
  private startedAt?: number
  /** 每次 stop 自增；在途的 listen 回调看到代数不同就自行关闭。 */
  private generation = 0
  private starting?: Promise<boolean>

  private embedRequests = 0
  private embedFailures = 0

  constructor(options: HttpServerOptions) {
    const { port, modelId, dim, backend } = options
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new RangeError(`invalid port: ${String(port)} (expected integer 0..65535)`)
    }
    if (typeof modelId !== 'string' || modelId.trim() === '') {
      throw new RangeError('modelId must be a non-empty string')
    }
    if (!Number.isInteger(dim) || dim <= 0) {
      throw new RangeError(`invalid dim: ${String(dim)} (expected positive integer)`)
    }
    if (backend === null || typeof backend !== 'object' || typeof backend.embed !== 'function') {
      throw new TypeError('backend.embed must be a function')
    }
    const positive = (value: number | undefined, fallback: number, name: string): number => {
      if (value === undefined) return fallback
      if (!Number.isInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`)
      return value
    }
    this.requestedPort = port
    this.modelId = modelId
    this.dim = dim
    this.backend = backend
    this.maxBodyBytes = positive(options.maxBodyBytes, DEFAULT_MAX_BODY_BYTES, 'maxBodyBytes')
    this.maxInputs = positive(options.maxInputs, DEFAULT_MAX_INPUTS, 'maxInputs')
    this.maxInputChars = positive(options.maxInputChars, DEFAULT_MAX_INPUT_CHARS, 'maxInputChars')
    this.log = options.log
  }

  /**
   * 开始监听。永不 reject：端口冲突 / 权限不足等失败会记进 status().lastError 并返回 false，
   * 让宿主继续活着，由 tlembed_status 把原因展示出来。
   */
  start(): Promise<boolean> {
    if (this.state === 'listening' && this.active?.server.listening === true) return Promise.resolve(true)
    if (this.starting !== undefined) return this.starting

    const generation = this.generation
    this.state = 'starting'
    this.lastError = undefined

    const attempt = new Promise<boolean>((resolve) => {
      const sockets = new Set<Socket>()
      const server = createServer((req, res) => {
        void this.route(req, res)
      })
      const active = { server, sockets }
      this.active = active
      server.on('connection', (socket: Socket) => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
        socket.on('error', () => {
          // 客户端重置连接不是服务故障；错误由 socket 自己吞掉，避免成为未捕获异常。
        })
      })

      const onStartupError = (error: unknown): void => {
        if (generation !== this.generation) {
          resolve(false)
          return
        }
        const message = formatListenError(error, this.requestedPort)
        this.state = 'failed'
        this.lastError = message
        this.boundPort = undefined
        this.startedAt = undefined
        if (this.active === active) this.active = undefined
        for (const socket of sockets) socket.destroy()
        this.log?.('error', `HTTP 服务启动失败：${message}`)
        resolve(false)
      }
      server.once('error', onStartupError)

      server.listen({ host: LISTEN_HOST, port: this.requestedPort, exclusive: true }, () => {
        if (generation !== this.generation) {
          server.close()
          resolve(false)
          return
        }
        server.off('error', onStartupError)
        server.on('error', (error: unknown) => {
          if (this.active !== active) return
          const port = this.boundPort ?? this.requestedPort
          const message = formatListenError(error, port)
          this.state = 'failed'
          this.lastError = message
          this.boundPort = undefined
          this.startedAt = undefined
          this.active = undefined
          this.log?.('error', `HTTP 服务运行错误：${message}`)
          for (const socket of sockets) socket.destroy()
          try {
            server.close()
          } catch {
            /* 已经关闭 */
          }
        })
        const address = server.address() as AddressInfo | string | null
        this.boundPort = address !== null && typeof address === 'object' ? address.port : this.requestedPort
        this.startedAt = Date.now()
        this.state = 'listening'
        this.lastError = undefined
        this.log?.('info', `HTTP 服务已监听 http://${LISTEN_HOST}:${this.boundPort}/v1（model=${this.modelId}, dim=${this.dim}）`)
        resolve(true)
      })
    })

    this.starting = attempt
    void attempt.finally(() => {
      if (this.starting === attempt) this.starting = undefined
    })
    return attempt
  }

  /** 停止监听并释放所有连接（含 keep-alive 空闲连接）。可重复调用。 */
  async stop(): Promise<void> {
    this.generation += 1
    const pending = this.starting
    const active = this.active
    this.active = undefined
    this.starting = undefined
    this.boundPort = undefined
    this.startedAt = undefined
    this.state = 'stopped'
    if (active !== undefined) {
      const { server, sockets } = active
      if (server.listening) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          for (const socket of sockets) socket.destroy()
        })
      } else {
        for (const socket of sockets) socket.destroy()
      }
    }
    if (pending !== undefined) await pending
  }

  status(): HttpServerStatus {
    const listening = this.state === 'listening' && this.active?.server.listening === true
    const port = listening ? (this.boundPort ?? this.requestedPort) : this.requestedPort
    return {
      state: this.state,
      host: LISTEN_HOST,
      port,
      ...(listening
        ? {
            url: `http://${LISTEN_HOST}:${port}/v1`,
            healthUrl: `http://${LISTEN_HOST}:${port}${HEALTH_PATH}`,
          }
        : {}),
      model: this.modelId,
      dim: this.dim,
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
      ...(listening && this.startedAt !== undefined ? { startedAt: this.startedAt } : {}),
      embedRequests: this.embedRequests,
      embedFailures: this.embedFailures,
    }
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    headers: Record<string, string> = {},
  ): void {
    if (res.destroyed || res.writableEnded) return
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
      ...headers,
    })
    res.end(body)
  }

  private sendError(
    res: ServerResponse,
    status: number,
    error: ErrorPayload,
    headers: Record<string, string> = {},
  ): void {
    this.sendJson(res, status, { error }, headers)
  }

  /** 嵌入请求专用拒绝：计入失败数，错误统一走 OpenAI 兼容的 { error: {...} }。 */
  private rejectEmbed(
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
    param?: string,
    headers: Record<string, string> = {},
  ): void {
    this.embedFailures += 1
    this.sendError(res, status, {
      message,
      type: 'invalid_request_error',
      param: param ?? null,
      code,
    }, headers)
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = req.method ?? 'GET'
      let pathname: string
      try {
        pathname = new URL(req.url ?? '/', `http://${LISTEN_HOST}`).pathname
      } catch {
        this.sendError(res, 400, {
          message: 'Malformed request URL.',
          type: 'invalid_request_error',
          code: 'invalid_request',
        })
        return
      }

      // 只接受回环主机名，挡住 DNS rebinding 借浏览器打本机端口。
      const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : ''
      const hostName = hostHeader.startsWith('[')
        ? hostHeader.slice(0, hostHeader.indexOf(']') + 1)
        : hostHeader.split(':')[0] ?? ''
      if (hostHeader !== '' && !LOOPBACK_HOSTS.has(hostName)) {
        this.sendError(res, 403, {
          message: 'Only loopback Host headers are accepted.',
          type: 'invalid_request_error',
          code: 'forbidden_host',
        })
        return
      }

      if (pathname === HEALTH_PATH) {
        if (method !== 'GET') {
          this.sendError(res, 405, {
            message: 'Method not allowed. Use GET /health.',
            type: 'invalid_request_error',
            code: 'method_not_allowed',
          }, { allow: 'GET' })
          return
        }
        this.sendJson(res, 200, {
          status: 'ok',
          model: this.modelId,
          dim: this.dim,
          embeddings: EMBEDDINGS_PATH,
        })
        return
      }

      if (pathname !== EMBEDDINGS_PATH) {
        this.sendError(res, 404, {
          message: `Unknown endpoint ${pathname}. Use POST ${EMBEDDINGS_PATH} or GET ${HEALTH_PATH}.`,
          type: 'invalid_request_error',
          code: 'not_found',
        })
        return
      }

      if (method !== 'POST') {
        this.embedFailures += 1
        this.sendError(res, 405, {
          message: `Method not allowed. Use POST ${EMBEDDINGS_PATH}.`,
          type: 'invalid_request_error',
          code: 'method_not_allowed',
        }, { allow: 'POST' })
        return
      }

      await this.handleEmbeddings(req, res)
    } catch (error) {
      this.log?.('error', `HTTP 请求处理异常：${errorText(error)}`)
      if (!res.headersSent) {
        this.sendError(res, 500, {
          message: 'Internal server error.',
          type: 'server_error',
          code: 'internal_error',
        })
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  }

  private async handleEmbeddings(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.embedRequests += 1

    const contentType = req.headers['content-type']
    if (contentType !== undefined) {
      const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
      if (mediaType !== 'application/json') {
        req.resume()
        this.rejectEmbed(res, 415, 'unsupported_media_type', 'Content-Type must be application/json.')
        return
      }
    }

    const declared = req.headers['content-length']
    if (declared !== undefined) {
      const length = Number(declared)
      if (!Number.isInteger(length) || length < 0) {
        this.rejectEmbed(res, 400, 'invalid_content_length', 'Invalid Content-Length header.')
        return
      }
      if (length > this.maxBodyBytes) {
        req.resume()
        this.rejectEmbed(
          res,
          413,
          'payload_too_large',
          `Request body exceeds ${this.maxBodyBytes} bytes.`,
          undefined,
          { connection: 'close' },
        )
        return
      }
    }

    const result = await readBody(req, this.maxBodyBytes)
    if (!result.ok) {
      if (result.reason === 'aborted') return
      req.resume()
      this.rejectEmbed(
        res,
        413,
        'payload_too_large',
        `Request body exceeds ${this.maxBodyBytes} bytes.`,
        undefined,
        { connection: 'close' },
      )
      return
    }

    let parsed: unknown
    try {
      let text = result.body.toString('utf8')
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      parsed = JSON.parse(text) as unknown
    } catch {
      this.rejectEmbed(res, 400, 'invalid_json', 'Request body must be valid JSON.')
      return
    }
    if (!isPlainObject(parsed)) {
      this.rejectEmbed(res, 400, 'invalid_request', 'Request body must be a JSON object.')
      return
    }
    const body = parsed

    // —— model ——
    if (typeof body.model !== 'string' || body.model.trim() === '') {
      this.rejectEmbed(res, 400, 'invalid_model', 'model must be a non-empty string.', 'model')
      return
    }
    if (body.model !== this.modelId) {
      this.rejectEmbed(
        res,
        404,
        'model_not_found',
        `Model "${body.model}" is not served here. Available model: "${this.modelId}".`,
        'model',
      )
      return
    }

    // —— encoding_format：只支持默认的 float；base64 等一律明确拒绝 ——
    if (body.encoding_format !== undefined && body.encoding_format !== 'float') {
      this.rejectEmbed(
        res,
        400,
        'unsupported_encoding_format',
        'Only encoding_format="float" is supported.',
        'encoding_format',
      )
      return
    }

    // —— dimensions：可省略；给了就必须等于本机模型的实际维度 ——
    if (body.dimensions !== undefined) {
      if (typeof body.dimensions !== 'number' || !Number.isInteger(body.dimensions) || body.dimensions <= 0) {
        this.rejectEmbed(res, 400, 'invalid_dimensions', 'dimensions must be a positive integer.', 'dimensions')
        return
      }
      if (body.dimensions !== this.dim) {
        this.rejectEmbed(
          res,
          400,
          'dimensions_mismatch',
          `Model "${this.modelId}" produces ${this.dim}-dimensional embeddings; dimensions=${body.dimensions} is not supported.`,
          'dimensions',
        )
        return
      }
    }

    // —— input：字符串或字符串数组（单条也按数组批量走同一条路径） ——
    const rawInput = body.input
    let inputs: string[]
    if (typeof rawInput === 'string') {
      inputs = [rawInput]
    } else if (Array.isArray(rawInput)) {
      if (rawInput.length === 0) {
        this.rejectEmbed(res, 400, 'invalid_input', 'input must not be an empty array.', 'input')
        return
      }
      if (rawInput.length > this.maxInputs) {
        this.rejectEmbed(
          res,
          400,
          'too_many_inputs',
          `input has ${rawInput.length} items; at most ${this.maxInputs} per request.`,
          'input',
        )
        return
      }
      for (let i = 0; i < rawInput.length; i += 1) {
        if (typeof rawInput[i] !== 'string') {
          this.rejectEmbed(res, 400, 'invalid_input', `input[${i}] must be a string.`, `input[${i}]`)
          return
        }
      }
      inputs = rawInput as string[]
    } else {
      this.rejectEmbed(res, 400, 'invalid_input', 'input must be a string or an array of strings.', 'input')
      return
    }
    if (inputs.length > this.maxInputs) {
      this.rejectEmbed(
        res,
        400,
        'too_many_inputs',
        `input has ${inputs.length} items; at most ${this.maxInputs} per request.`,
        'input',
      )
      return
    }
    for (let i = 0; i < inputs.length; i += 1) {
      const text = inputs[i] as string
      if (text.length === 0) {
        this.rejectEmbed(res, 400, 'invalid_input', `input[${i}] must not be empty.`, `input[${i}]`)
        return
      }
      if (text.length > this.maxInputChars) {
        this.rejectEmbed(
          res,
          400,
          'input_too_long',
          `input[${i}] exceeds ${this.maxInputChars} characters.`,
          `input[${i}]`,
        )
        return
      }
    }

    // —— 推理：整批一次交给后端，保持输入顺序 ——
    let vectors: unknown
    try {
      vectors = await this.backend.embed(inputs.slice())
    } catch (error) {
      this.embedFailures += 1
      const detail = errorText(error)
      this.log?.('warn', `嵌入后端失败（${inputs.length} 条）：${detail}`)
      this.sendError(res, 503, {
        message: `Embedding backend is unavailable: ${detail}`,
        type: 'server_error',
        code: 'backend_unavailable',
      })
      return
    }

    const checked = this.validateVectors(vectors as unknown, inputs.length)
    if (!checked.ok) {
      this.embedFailures += 1
      this.log?.('error', `嵌入后端返回了不合约的向量：${checked.message}`)
      this.sendError(res, 502, {
        message: `Embedding backend returned an invalid response: ${checked.message}`,
        type: 'server_error',
        code: 'backend_invalid_response',
      })
      return
    }

    this.sendJson(res, 200, {
      object: 'list',
      model: this.modelId,
      data: checked.vectors.map((embedding, index) => ({
        object: 'embedding',
        index,
        embedding,
      })),
    })
  }

  /** 校验并复制后端结果：条数一致、每条维度正确、分量都是有限数。 */
  private validateVectors(
    candidate: unknown,
    expectedCount: number,
  ): { ok: true; vectors: number[][] } | { ok: false; message: string } {
    if (!Array.isArray(candidate)) return { ok: false, message: 'vectors is not an array' }
    if (candidate.length !== expectedCount) {
      return { ok: false, message: `expected ${expectedCount} vectors, got ${candidate.length}` }
    }
    const out: number[][] = []
    for (let i = 0; i < candidate.length; i += 1) {
      const raw = candidate[i] as unknown
      if (raw === null || typeof raw !== 'object' || typeof (raw as ArrayLike<number>).length !== 'number') {
        return { ok: false, message: `vector[${i}] is not an array-like vector` }
      }
      const vector = Array.from(raw as ArrayLike<number>)
      if (vector.length !== this.dim) {
        return { ok: false, message: `vector[${i}] has dim ${vector.length}, expected ${this.dim}` }
      }
      for (let j = 0; j < vector.length; j += 1) {
        const value = vector[j]
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          return { ok: false, message: `vector[${i}][${j}] is not a finite number` }
        }
      }
      out.push(vector)
    }
    return { ok: true, vectors: out }
  }
}
