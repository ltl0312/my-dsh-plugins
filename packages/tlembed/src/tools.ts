// packages/tlembed/src/tools.ts
//
// 工具注册与返回契约层：只注册一个运维/诊断工具 tlembed_status。
//
// 返回契约（宿主对工具输出有同样要求，故这里刻意显式构造，不依赖调用方兜底）：
//   A. execute 返回值恒为 `{ content: [{ type: 'text', text }] }`；
//   B. 该信封恒满足 output.schema（宿主在 render 之前会校验）；
//   C. output.render(args, value) 以双参调用，也兼容旧宿主的单参调用，对畸形输入恒返回文本块数组。
import type { Context } from 'cordis'
import type { ConfigReader } from './config.js'
import { resolvePort } from './config.js'
import type { EmbeddingHttpServer, HttpServerStatus } from './http-server.js'
import type { SidecarProvider } from './provider.js'

export interface ToolTextBlock {
  type: 'text'
  text: string
}

export interface ToolResultEnvelope {
  content: ToolTextBlock[]
}

const MAX_TOOL_TEXT_CHARS = 20_000

function clampText(text: string): string {
  return text.length > MAX_TOOL_TEXT_CHARS ? `${text.slice(0, MAX_TOOL_TEXT_CHARS)}\n…（内容过长，已截断）` : text
}

function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text
  } catch {
    return String(value)
  }
}

function isTextBlock(value: unknown): value is ToolTextBlock {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'text' &&
    typeof (value as { text?: unknown }).text === 'string'
  )
}

function extractTextBlocks(candidate: unknown): ToolTextBlock[] {
  if (typeof candidate === 'string') return [{ type: 'text', text: clampText(candidate) }]
  if (Array.isArray(candidate)) {
    return candidate.filter(isTextBlock).map((block) => ({ type: 'text' as const, text: clampText(block.text) }))
  }
  if (typeof candidate === 'object' && candidate !== null) {
    const record = candidate as Record<string, unknown>
    if (Array.isArray(record.content)) return extractTextBlocks(record.content)
    if (typeof record.message === 'string') return [{ type: 'text', text: clampText(record.message) }]
    if (typeof record.text === 'string') return [{ type: 'text', text: clampText(record.text) }]
  }
  return []
}

export function toContentBlocks(candidate: unknown): ToolTextBlock[] {
  const blocks = extractTextBlocks(candidate)
  if (blocks.length > 0) return blocks
  return [{ type: 'text', text: clampText(safeStringify(candidate)) }]
}

export function toToolResult(result: unknown): ToolResultEnvelope {
  return {
    content: [
      {
        type: 'text',
        text: typeof result === 'string' ? result : safeStringify(result),
      },
    ],
  }
}

const TOOL_RESULT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    content: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', description: '内容块类型，恒为 text' },
          text: { type: 'string', description: '供模型读取的文本内容' },
        },
        required: ['type', 'text'],
      },
      description: 'MCP 规范内容块数组，至少含一个 text 块',
    },
  },
  required: ['content'],
}

function toolOutput(): { schema: Record<string, unknown>; render: (...params: unknown[]) => ToolTextBlock[] } {
  return {
    schema: TOOL_RESULT_SCHEMA,
    // 宿主以 (args, value) 双参调用；旧宿主以 (value) 单参调用 —— 用剩余参数接收并兜底
    render: (...params: unknown[]) => toContentBlocks(params[1] === undefined ? params[0] : params[1]),
  }
}

/** 运行中的本地嵌入服务：推理提供方 + HTTP 监听器 + 一起重启的入口。 */
export interface TlembedService {
  readonly provider: SidecarProvider
  readonly http: EmbeddingHttpServer
  restart(): Promise<{ sidecar: boolean; http: boolean }>
}

export interface TlembedToolDeps {
  /** 当前服务（插件禁用时为 undefined）。 */
  service: () => TlembedService | undefined
  config: ConfigReader
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

function describeHttp(http: HttpServerStatus): string[] {
  if (http.state === 'listening' && http.url !== undefined) {
    return [
      `HTTP 服务：listening，baseUrl=${http.url}（POST ${http.url}/embeddings；仅绑定 ${http.host}；健康检查 ${http.healthUrl ?? `${http.url}/health`}）`,
      `嵌入请求：累计 ${http.embedRequests} 次，失败 ${http.embedFailures} 次`,
    ]
  }
  if (http.state === 'failed') {
    return [
      `HTTP 服务：failed —— ${http.lastError ?? '未知监听错误'}`,
      `影响：${http.host}:${http.port} 没有在监听，调用方的嵌入请求会连接失败。`,
      '下一步：处理端口占用或权限问题后执行 tlembed_status restart=true，或在设置页修改 port。',
    ]
  }
  if (http.state === 'starting') return [`HTTP 服务：starting（正在绑定 ${http.host}:${http.port}）`]
  return [`HTTP 服务：stopped（未监听 ${http.host}:${http.port}）`]
}

/** 状态文本：把进程与端口事实翻译成可以据以行动的话，并给出调用方配置示例。 */
function describeStatus(service: TlembedService | undefined, config: ConfigReader): string[] {
  if (service === undefined) {
    return [
      'tlembed：未启用（enabled=false）—— 不监听本地嵌入端口，也不启动侧车。',
      '调用方 dsh-prime-memory 如果仍把 embedding.baseUrl 指向本机端口，请把 tlembed 的 enabled 改回 true，或让 prime-memory 使用别的嵌入来源。',
    ]
  }
  const { provider } = service
  const raw = provider.sidecarStatus()
  const http = service.http.status()
  const lines: string[] = [...describeHttp(http)]

  lines.push(`模型：${provider.modelId}（dimensions=${provider.dim}）`)
  lines.push(`侧车状态：${raw.state}${raw.detail === undefined ? '' : `（${raw.detail}）`}`)
  if (raw.pid !== undefined) lines.push(`进程：pid ${raw.pid}，loopback 端口 ${raw.port ?? '?'}`)
  if (raw.lastEmbedAt !== undefined) {
    lines.push(`上次嵌入：${raw.lastEmbedMs ?? '?'} ms（${new Date(raw.lastEmbedAt).toLocaleString()}）`)
  }
  lines.push(`自动重启次数：${raw.restarts}`)

  if (raw.state === 'ready') {
    lines.push('结论：嵌入推理可用；HTTP 请求会转发给侧车并返回 OpenAI 兼容向量。')
  } else if (raw.state === 'missing-model') {
    lines.push(
      '结论：模型缺失，嵌入请求会返回 503 backend_unavailable。',
      '下一步：把 bge-small-zh-v1.5（model.onnx / tokenizer.json / manifest.json）放到配置的 modelDir，再执行 tlembed_status restart=true。',
    )
  } else if (raw.state === 'failed' || raw.state === 'degraded') {
    lines.push(
      '结论：侧车不可用，嵌入请求会返回 503 backend_unavailable。',
      '下一步：确认 python 可用且装了 onnxruntime / numpy / tokenizers，然后执行 tlembed_status restart=true。',
    )
  } else if (raw.state === 'stopped') {
    lines.push('结论：侧车当前未运行（空闲退出或尚未预热）；下一个嵌入请求会按需拉起。')
  } else {
    lines.push('结论：侧车正在启动；就绪前到达的嵌入请求会等待，超时则返回 503。')
  }

  const port = http.state === 'listening' ? http.port : resolvePort(config())
  lines.push(
    `dsh-prime-memory 接入参数：baseUrl=http://${http.host}:${port}/v1，model=${provider.modelId}，dimensions=${provider.dim}（无需 apiKey；只接受 encoding_format=float，客户端自行 L2 归一化）。`,
    '静态配置键：embedding.enabled=true、embedding.baseUrl、embedding.model、embedding.dimensions；运行时覆盖键：embedRemoteBaseURL、embedRemoteModel、embedRemoteDimensions。',
  )
  return lines
}

/** 通过真实 HTTP 端点跑一次嵌入，验证协议 + 模型 + 维度整条链。 */
async function probeHttp(service: TlembedService): Promise<string> {
  const { provider } = service
  const http = service.http.status()
  if (http.state !== 'listening' || http.url === undefined) {
    return `嵌入自检失败：HTTP 服务未监听（${http.lastError ?? http.state}）`
  }
  const started = Date.now()
  try {
    const response = await fetch(`${http.url}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: provider.modelId, input: ['tlembed 自检'], dimensions: provider.dim }),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    let payload: unknown
    try {
      payload = JSON.parse(text) as unknown
    } catch {
      throw new Error(`响应不是合法 JSON（HTTP ${response.status}）`)
    }
    if (!response.ok) {
      const message = (payload as { error?: { message?: unknown } } | null)?.error?.message
      throw new Error(`HTTP ${response.status}：${typeof message === 'string' ? message : text.slice(0, 200)}`)
    }
    const first = (payload as { data?: unknown } | null)?.data
    const vector = Array.isArray(first)
      ? ((first[0] as { embedding?: unknown } | undefined)?.embedding as unknown)
      : undefined
    if (!Array.isArray(vector)) throw new Error('响应缺少 data[0].embedding')
    if (vector.length !== provider.dim) throw new Error(`向量维度 ${vector.length} 与声明的 ${provider.dim} 不一致`)
    if (!vector.every((value) => typeof value === 'number' && Number.isFinite(value))) {
      throw new Error('响应向量含非有限数值')
    }
    const norm = Math.sqrt(vector.reduce((sum: number, value: number) => sum + value * value, 0))
    return `嵌入自检通过：POST ${http.url}/embeddings → ${provider.dim} 维，L2 范数 ${norm.toFixed(4)}，往返 ${Date.now() - started} ms`
  } catch (error) {
    return `嵌入自检失败：${error instanceof Error ? error.message : String(error)}`
  }
}

export function registerTlembedTools(ctx: Context, deps: TlembedToolDeps): () => void {
  let unregister: (() => void) | undefined
  const tools = (ctx as unknown as { tools?: { register?: (definition: unknown) => () => void } }).tools
  if (tools === undefined || typeof tools.register !== 'function') {
    deps.log?.('warn', 'tlembed: 宿主没有 tools 服务，tlembed_status 未注册（嵌入服务本身不受影响）')
    return () => {}
  }

  unregister = tools.register({
    name: 'tlembed_status',
    description:
      '查看本地 OpenAI 兼容嵌入后端（tlembed）的状态：HTTP 监听 URL 与端口冲突原因、模型与维度、侧车进程是否就绪、自动重启次数，' +
      '并给出 dsh-prime-memory 的 embedding 配置示例。可选 restart=true 重启侧车并重试 HTTP 监听、probe=true 经本地 /v1/embeddings 真跑一次嵌入自检',
    parameters: {
      type: 'object',
      properties: {
        restart: { type: 'boolean', description: '重启侧车并重试 HTTP 监听（清掉 missing-model / failed / 端口冲突的失败态）' },
        probe: { type: 'boolean', description: '经本地 HTTP /v1/embeddings 真跑一次嵌入自检，验证端到端可用' },
      },
    },
    output: toolOutput(),
    async execute(args: { restart?: boolean; probe?: boolean }) {
      const service = deps.service()
      if (service === undefined) {
        return toToolResult(describeStatus(undefined, deps.config).join('\n'))
      }

      if (args.restart === true) {
        let outcome: string
        try {
          const result = await service.restart()
          outcome = `已重启：侧车 ${result.sidecar ? '成功' : '失败'}；HTTP 服务 ${result.http ? '成功监听' : '失败'}`
        } catch (error) {
          outcome = `重启过程抛出异常：${error instanceof Error ? error.message : String(error)}`
        }
        return toToolResult([outcome, ...describeStatus(service, deps.config)].join('\n'))
      }

      if (args.probe === true) {
        const probe = await probeHttp(service)
        return toToolResult([probe, ...describeStatus(service, deps.config)].join('\n'))
      }

      return toToolResult(describeStatus(service, deps.config).join('\n'))
    },
  })

  return () => {
    try {
      unregister?.()
    } catch {
      /* 卸载期异常不再外抛 */
    }
  }
}
