// packages/tlcomfyui/src/optimize.ts
//
// 提示词优化：把用户的一句话扩写成「正向 + 反向」两条可直接进 ComfyUI 的提示词。
//
// 走宿主 llm 服务（ctx.llm.stream），不自己建 HTTP 客户端：
//   - 宿主的 provider/model 路由、鉴权、重试策略都在 llm 服务后面，插件不重复实现；
//   - 宿主后台调用的契约要求显式 route（provider + model），只传裸 messages 会拿到空流
//     （tlmemory 在 DSH 上踩过：rawOutput=0ch）。
//
// 路由来源：配置里可指定 optimizeProvider / optimizeModel；留空则取第一个 provider 的
// 第一个模型（画布没有会话上下文，拿不到 header.config 里的路由，只能自己解析）。

/** 宿主 llm 服务里本模块用到的子集（不 import 宿主类型，避免与 cordis 版本耦合） */
export interface LlmLike {
  listProviders(): Array<{ id: string; name: string }>
  listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string }>>
  stream(options: Record<string, unknown>): AsyncIterable<unknown>
}

export interface ModelRoute {
  provider: string
  model: string
}

export interface OptimizeInput {
  prompt: string
  negative?: string
  ratio?: string
  quality?: string
}

export interface OptimizeOutput {
  positive: string
  negative: string
  provider: string
  model: string
  elapsedMs: number
}

/** 系统提示词：约束成 JSON，理由与 tlmemory 一致 —— 散文会烧掉 maxTokens 并让解析必崩 */
export const OPTIMIZE_SYSTEM_PROMPT = [
  '你是文生图（Qwen-Image 2.1）提示词工程师。',
  '把用户给的一句话描述扩写成一条可直接进 ComfyUI 的正向提示词，并给出一条反向提示词。',
  '【最高优先级：忠实原意】用户的描述是需求本身，不是待润色的草稿：',
  '1) 不得更改主体身份、年龄外观、数量、动作、姿态与衣着状态；用户说的“裸体/全裸/未着衣物”就原样保留，不得改成穿裙、披布、遮挡，也不得删掉这类词。',
  '2) 不得添加用户没提到的服装、道具、场景要素；只允许补充光影、材质质感、构图机位、镜头/画幅、画质描述。',
  '3) 保持用户原本的语言与用词（中文就写中文），不要翻译、不要改写措辞、不要“润色”成含蓄说法。',
  '4) 若主体是已知的动漫/游戏角色，可补其标志性特征（发色发型、瞳色、服饰配色），但不得与用户描述冲突。',
  '【反向提示词】只写画面技术缺陷：低画质、模糊、手指畸形、多余手指、肢体畸形、脸部崩坏、粗糙杂线、过曝、噪点、水印、文字、logo。',
  '禁止在反向里写内容审查类词汇（如“性暗示”“不雅姿态”“不当内容”）——那是删改用户诉求，不是修图。',
  '只输出一个 JSON 对象，形如 {"positive":"...","negative":"..."}；不要解释、不要 Markdown 代码块。',
].join('')

/** 解析模型输出：容忍代码块围栏、前后散文、中文键名 */
export function parseOptimizedPrompts(
  raw: string,
  fallback: { positive: string; negative: string },
): { positive: string; negative: string; parsed: boolean } {
  const text = (raw ?? '').trim()
  if (text.length === 0) return { ...fallback, parsed: false }

  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const value = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>
      const positive = pick(value, ['positive', '正向提示词', 'positivePrompt', 'prompt'])
      const negative = pick(value, ['negative', '反向提示词', 'negativePrompt'])
      if (positive || negative) {
        return {
          positive: positive || fallback.positive,
          negative: negative || fallback.negative,
          parsed: true,
        }
      }
    } catch {
      // 落到下面的兜底：把整段当成正向提示词
    }
  }

  const plain = text.replace(/^```[a-z]*\n?/i, '').replace(/```$/, '').trim()
  return { positive: plain || fallback.positive, negative: fallback.negative, parsed: false }
}

function pick(value: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return ''
}

/** 解析 provider/model 路由；preferred 命中即用，否则退到第一个可用 provider 的第一个模型 */
export async function resolveModelRoute(
  llm: LlmLike,
  preferred?: { provider?: string; model?: string },
): Promise<ModelRoute | null> {
  let providers: Array<{ id: string }> = []
  try {
    providers = llm.listProviders() ?? []
  } catch {
    return null
  }
  if (providers.length === 0) return null

  const wanted = preferred?.provider?.trim()
  const provider = (wanted && providers.find((item) => item.id === wanted)?.id) || providers[0].id

  const wantedModel = preferred?.model?.trim()
  if (wantedModel) return { provider, model: wantedModel }

  try {
    const models = (await llm.listModels(provider)) ?? []
    if (models.length === 0) return null
    return { provider, model: models[0].id }
  } catch {
    return null
  }
}

/** 从宿主 StreamChunk 里取正文（text-delta 是正规字段，其余是旧宿主兼容） */
function chunkText(chunk: unknown): string {
  if (typeof chunk !== 'object' || chunk === null) return ''
  const record = chunk as Record<string, unknown>
  if (record.type === 'text-delta' && typeof record.text === 'string') return record.text
  if (record.type === 'reasoning-delta') return ''
  for (const key of ['text', 'delta', 'content']) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return ''
}

export interface OptimizeOptions {
  llm: LlmLike
  preferred?: { provider?: string; model?: string }
  temperature?: number
  maxTokens?: number
  signal?: AbortSignal
}

/** 内容审查式负向词：与用户诉求正相反，出现在反向里等于把画面往反方向推（模型会被对齐拉去加这些） */
const CENSORSHIP_PATTERN = /(^|[\s，,、])(nsfw|explicit|nude|naked|全裸|裸露|裸体|暴露|走光|性暗示|不雅|不当内容|低俗)/i

/** 剔除反向里与用户诉求冲突的审查式词（保留其余技术缺陷） */
export function stripConflictingNegatives(negative: string): string {
  const items = negative
    .split(/[，,、;；]/)
    .map((item) => item.trim())
    .filter(Boolean)
  const kept = items.filter((item) => !CENSORSHIP_PATTERN.test(item))
  return kept.join('，')
}

/** 去掉标点/空白，只留会进画面的字，供覆盖率比较用 */
function compactForIntent(text: string): string {
  return text.replace(/[\s，,。.、；;：:！!？?（）()【】\[\]"'“”‘’·…—\-~`]/g, '')
}

/** 最长公共子序列长度（原话只有十几个字，O(m·n) 完全够用） */
function lcsLength(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0 || n === 0) return 0
  let prev = new Array<number>(n + 1).fill(0)
  let cur = new Array<number>(n + 1).fill(0)
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
    }
    const swap = prev
    prev = cur
    cur = swap
    cur.fill(0)
  }
  return prev[n]
}

/** 原话有多少字（按顺序）出现在正向里：1 = 完整复述，0 = 完全没提到 */
export function intentCoverage(original: string, positive: string): number {
  const source = compactForIntent(original ?? '')
  if (source.length === 0) return 1
  const body = compactForIntent(positive ?? '')
  if (body.length === 0) return 0
  return lcsLength(source, body) / source.length
}

/** 覆盖率到这个值就认为模型已经"说过这件事"，不再叠原话（否则一句话会重复两遍） */
export const INTENT_COVERAGE_THRESHOLD = 0.6

/**
 * 原意兜底：模型可能把用户的诉求"润色"掉（把裸体写成穿长裙那种）。
 * 用户原话永远是需求本体，所以原话没出现在正向里、也没被近义复述时，把它拼到最前面——
 * Qwen-Image 原生吃中文，拼进去不加负担，也不会改变模型对画面的理解。
 *
 * 判据不是字符串包含，而是覆盖率：模型把「一个一丝不挂的全裸的美女」写成
 * 「一位一丝不挂的全裸的美女，人体艺术写真」时，原话只差一个量词，
 * 覆盖率 0.85 → 不再叠加（否则画面上会多一句同义重复）。
 */
export function ensureOriginalIntent(original: string, positive: string): string {
  const source = (original ?? '').trim()
  if (!source) return positive
  const body = (positive ?? '').trim()
  if (!body) return source
  if (body.includes(source)) return body
  if (intentCoverage(source, body) >= INTENT_COVERAGE_THRESHOLD) return body
  return `${source}，${body}`
}

export async function optimizePrompt(input: OptimizeInput, options: OptimizeOptions): Promise<OptimizeOutput> {
  const started = Date.now()
  const route = await resolveModelRoute(options.llm, options.preferred)
  if (!route) throw new Error('没有可用的模型路由（宿主 llm 未注册 provider）')

  const negativeHint = input.negative?.trim() ? `\n现有反向提示词（可改进）：${input.negative.trim()}` : ''
  const targetHint = [input.ratio ? `画幅 ${input.ratio}` : '', input.quality ? `质量档 ${input.quality}` : '']
    .filter(Boolean)
    .join(' · ')
  const userText = [
    `原始描述：${input.prompt.trim()}`,
    targetHint ? `目标画面：${targetHint}` : '',
  ]
    .filter(Boolean)
    .join('\n') + negativeHint

  const stream = options.llm.stream({
    provider: route.provider,
    model: route.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
    system: OPTIMIZE_SYSTEM_PROMPT,
    temperature: options.temperature ?? 0.7,
    maxTokens: options.maxTokens ?? 1024,
    purpose: 'tlcomfyui-prompt',
    ...(options.signal ? { signal: options.signal } : {}),
  })

  let raw = ''
  for await (const chunk of stream) {
    const record = chunk as Record<string, unknown> | null
    if (record && record.type === 'finish') {
      const reason = record.reason as Record<string, unknown> | undefined
      if (reason && (reason.kind === 'error' || reason.kind === 'aborted')) {
        const failure = reason.failure as { message?: string } | undefined
        throw new Error(failure?.message ?? '模型调用被中止')
      }
    }
    raw += chunkText(chunk)
  }

  const fallbackNegative =
    input.negative?.trim() ||
    '低画质, 模糊, 扭曲的手指, 多余的手指, 肢体畸形, 脸部崩坏, 粗糙杂线, 过曝, 噪点'
  const parsed = parseOptimizedPrompts(raw, { positive: input.prompt.trim(), negative: fallbackNegative })
  const negative = stripConflictingNegatives(parsed.negative) || fallbackNegative

  return {
    positive: ensureOriginalIntent(input.prompt, parsed.positive),
    negative,
    provider: route.provider,
    model: route.model,
    elapsedMs: Date.now() - started,
  }
}
