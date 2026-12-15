// packages/tlembed/src/tools.ts
//
// 工具注册与返回契约层。
//
// 这里刻意**复刻** tlmemory/src/tools.ts 的信封契约，而不是从它 import：
//   A. execute 返回值恒为 `{ content: [{ type: 'text', text }] }`；
//   B. 该信封恒满足 output.schema（宿主在 render 之前会校验）；
//   C. output.render(args, value) 双参调用，且对畸形输入也恒返回文本块数组。
// 事故背景见 tlmemory/src/tools.ts:5-14（`content.some is not a function`）：宿主把
// render 的第一个形参当 exec.arguments，返回裸字符串会让整个工具链崩掉。
import type { Context } from 'cordis'
import type { ConfigReader } from './config.js'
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
    // 宿主以 (args, value) 双参调用；历史宿主以 (value) 单参调用 —— 用剩余参数接收并兜底
    render: (...params: unknown[]) => toContentBlocks(params[1] === undefined ? params[0] : params[1]),
  }
}

export interface TlembedToolDeps {
  /** 当前提供方（插件禁用时返回 undefined）。 */
  provider: () => SidecarProvider | undefined
  config: ConfigReader
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

/** 状态文本：把「进程事实」翻译成「模型/用户能据以行动的话」。 */
function describeStatus(provider: SidecarProvider | undefined, config: ConfigReader): string[] {
  if (provider === undefined) {
    return [
      '侧车状态：未启用（tlembed 插件当前 disabled 或 mode=off）',
      'tlmemory 的召回完全走 FTS —— 与装本插件之前一致，没有降级风险。',
      '启用方法：把配置 enabled 设为 true 且 mode 设为 hybrid（或 vec）。',
    ]
  }
  const raw = provider.sidecarStatus()
  const status = provider.status()
  const mode = config().mode ?? 'hybrid'
  const lines = [
    `侧车状态：${raw.state}${raw.detail === undefined ? '' : `（${raw.detail}）`}`,
    `提供方状态：${status.state}；通道模式：${mode}`,
    `模型：${provider.modelId}（${provider.dim} 维，int8 量化）`,
  ]
  if (raw.pid !== undefined) lines.push(`进程：pid ${raw.pid}，loopback 端口 ${raw.port}`)
  if (raw.lastEmbedAt !== undefined) {
    lines.push(`上次嵌入：${raw.lastEmbedMs ?? '?'} ms（${new Date(raw.lastEmbedAt).toLocaleString()}）`)
  }
  lines.push(`自动重启次数：${raw.restarts}`)

  if (raw.state === 'ready') {
    lines.push('结论：向量通道可用；tlmemory 召回为 FTS + 向量混合（RRF 融合）。')
  } else if (raw.state === 'missing-model') {
    lines.push(
      '结论：模型缺失，向量通道不参与召回，**FTS 仍在正常工作**。',
      '下一步：把 bge-small-zh-v1.5 放到配置的 modelDir（默认 C:\\Models\\bge-small-zh-v1.5），再执行 tlembed_status restart=true。',
    )
  } else if (raw.state === 'failed' || raw.state === 'degraded') {
    lines.push(
      '结论：侧车不可用，向量通道已降级退出，**FTS 仍在正常工作**。',
      '下一步：确认 python 可用且装了 onnxruntime / numpy / tokenizers，然后 tlembed_status restart=true。',
    )
  } else if (raw.state === 'stopped') {
    lines.push('结论：侧车未运行（空闲退出或尚未启动）；下一次召回会按需拉起。')
  } else {
    lines.push('结论：侧车正在启动；本次召回若赶不上会先用 FTS 结果。')
  }
  return lines
}

export function registerTlembedTools(ctx: Context, deps: TlembedToolDeps): () => void {
  let unregister: (() => void) | undefined
  const tools = (ctx as unknown as { tools?: { register?: (definition: unknown) => () => void } }).tools
  if (tools === undefined || typeof tools.register !== 'function') {
    deps.log?.('warn', 'tlembed: 宿主没有 tools 服务，tlembed_status 未注册（召回不受影响）')
    return () => {}
  }

  unregister = tools.register({
    name: 'tlembed_status',
    description:
      '查看本地嵌入侧车（tlembed）的状态：进程是否在跑、模型与维度、自动重启次数、通道模式与降级原因。' +
      '可选 restart=true 强制重启侧车、probe=true 真跑一次嵌入自检',
    parameters: {
      type: 'object',
      properties: {
        restart: { type: 'boolean', description: '强制重启侧车（清掉 missing-model / failed 终态）' },
        probe: { type: 'boolean', description: '真跑一次嵌入式自检，验证端到端可用' },
      },
    },
    output: toolOutput(),
    async execute(args: { restart?: boolean; probe?: boolean }) {
      const provider = deps.provider()
      if (provider === undefined) {
        return toToolResult(describeStatus(undefined, deps.config).join('\n'))
      }

      if (args.restart === true) {
        const ok = await provider.restart()
        return toToolResult(
          [`已重启侧车：${ok ? '成功' : '失败'}`, ...describeStatus(provider, deps.config)].join('\n'),
        )
      }

      if (args.probe === true) {
        const started = Date.now()
        try {
          const [vector] = await provider.embed(['tlembed 自检'])
          const norm = vector === undefined ? 0 : Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
          return toToolResult(
            [
              `嵌入自检通过：${provider.dim} 维，L2 范数 ${norm.toFixed(4)}，往返 ${Date.now() - started} ms`,
              ...describeStatus(provider, deps.config),
            ].join('\n'),
          )
        } catch (error) {
          return toToolResult(
            [
              `嵌入自检失败：${error instanceof Error ? error.message : String(error)}`,
              ...describeStatus(provider, deps.config),
            ].join('\n'),
          )
        }
      }

      return toToolResult(describeStatus(provider, deps.config).join('\n'))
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
