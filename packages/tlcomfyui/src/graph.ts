// packages/tlcomfyui/src/graph.ts
//
// 工作流注入层：纯函数，不碰网络、不碰磁盘。
//
// 之所以把这一层单独拆出来，是因为它是整个插件唯一「错了就出废图」的地方：
// 节点 id 写错、接线接反、画幅标签和 ResolutionSelector 的 COMBO 选项对不上，
// 都不会报错，只会安安静静地给你一张 9:16 或者干脆没图。所以它必须可单测。

import { ComfyError, type ComfyGraph, type AspectRatioKey } from './types.js'

// ---------------------------------------------------------------------------
// 节点定位：class_type 优先，id 只作兜底
//
// 这里有两份事实，用途不同：
//   * `NODE_*` 是**当前模板**（用户从 ComfyUI 导出的那份，cfg=2.5）的节点 id；
//   * `NODE_CLASSES` 是节点类名 —— 运行期真正用于定位的是它。
//
// 之前把 id 写死过一次，用户换一份导出件（subgraph 展平的 `459:451` → 扁平 `472`）
// 就整体错位：不报错，只是安静地不出图。所以 buildGraph 一律先按 class_type 找，
// 找不到才退回 NODE_*，让「换导出件」这件事不再需要改代码。
// ---------------------------------------------------------------------------

/** ResolutionSelector：width/height 的唯一来源 */
export const NODE_RATIO = '13'
/** UnetLoaderGGUF */
export const NODE_UNET = '472'
/** CLIPLoader（type=qwen_image） */
export const NODE_CLIP = '474'
/** VAELoader */
export const NODE_VAE = '475'
/** TextEncodeQwenImage21：输出 CONDITIONING/CONDITIONING/LATENT */
export const NODE_ENCODE = '473'
/** EmptyLatentImage：宽高接 NODE_RATIO 的两个输出口 */
export const NODE_LATENT = '476'
/** KSampler */
export const NODE_SAMPLER = '478'
/** VAEDecode */
export const NODE_DECODE = '477'
/** UpscaleModelLoader（4x-UltraSharp） */
export const NODE_UP_MODEL = '470'
/** ImageUpscaleWithModel */
export const NODE_UPSCALE = '471'
/** 产物节点：SaveImageAdvanced（旧模板是 SaveImage），产物在 /history 的 outputs['461'] */
export const NODE_SAVE = '461'

/**
 * 图生图动态插入的节点 id。
 *
 * 用带前缀的非数字 id，避免和模板里的节点 id 撞车（模板 id 全是纯数字，
 * 换导出件时可能整批改名，所以这里不能依赖某几个固定数字）。
 */
export const SOURCE_LOAD_ID = 'tlc-source-load'
export const SOURCE_ENCODE_ID = 'tlc-source-encode'
export const SOURCE_MASK_ID = 'tlc-source-mask'
export const SOURCE_NOISE_ID = 'tlc-source-noise'
export const SOURCE_SCALE_ID = 'tlc-source-scale'

export type NodeKey =
  | 'ratio'
  | 'unet'
  | 'clip'
  | 'vae'
  | 'encode'
  | 'latent'
  | 'sampler'
  | 'decode'
  | 'upModel'
  | 'upscale'
  | 'save'

export type NodeIds = Record<NodeKey, string>

/** class_type → 候选类名（按优先级）。同一个类出现多次时取第一个 */
const NODE_CLASSES: Record<NodeKey, readonly string[]> = {
  ratio: ['ResolutionSelector'],
  unet: ['UnetLoaderGGUF'],
  clip: ['CLIPLoader', 'CLIPLoaderGGUF'],
  vae: ['VAELoader'],
  encode: ['TextEncodeQwenImage21'],
  latent: ['EmptyLatentImage'],
  sampler: ['KSampler'],
  decode: ['VAEDecode'],
  upModel: ['UpscaleModelLoader'],
  upscale: ['ImageUpscaleWithModel'],
  save: ['SaveImageAdvanced', 'SaveImage'],
}

/** 当前模板的 id，作为 class 查找失败时的兜底 */
const NODE_FALLBACK: NodeIds = {
  ratio: NODE_RATIO,
  unet: NODE_UNET,
  clip: NODE_CLIP,
  vae: NODE_VAE,
  encode: NODE_ENCODE,
  latent: NODE_LATENT,
  sampler: NODE_SAMPLER,
  decode: NODE_DECODE,
  upModel: NODE_UP_MODEL,
  upscale: NODE_UPSCALE,
  save: NODE_SAVE,
}

/**
 * 按 class_type 解析出这张图里各节点的真实 id。
 *
 * 找不到的键保留 NODE_* 兜底值：交给注入阶段抛 `config` 类错误，
 * 报错里带的是「你以为在的那个 id」，比在这里静默返回 undefined 好定位。
 */
export function resolveNodes(graph: ComfyGraph): NodeIds {
  const byClass = new Map<string, string>()
  for (const [id, entry] of Object.entries(graph)) {
    if (!entry || typeof entry !== 'object') continue
    const classType = (entry as { class_type?: unknown }).class_type
    if (typeof classType === 'string' && !byClass.has(classType)) byClass.set(classType, id)
  }
  const ids: NodeIds = { ...NODE_FALLBACK }
  for (const key of Object.keys(NODE_CLASSES) as NodeKey[]) {
    const hit = NODE_CLASSES[key].map((name) => byClass.get(name)).find((id): id is string => typeof id === 'string')
    if (hit) ids[key] = hit
  }
  return ids
}

// ---------------------------------------------------------------------------
// 画幅
// ---------------------------------------------------------------------------

/**
 * 档位 → ResolutionSelector 的 aspect_ratio 枚举值。
 *
 * 这五个字符串必须与 ComfyUI 里 ResolutionSelector 的 COMBO 选项逐字一致，
 * 差一个空格就会被判成非法枚举（工作流校验失败）。运行时还会拿
 * /object_info/ResolutionSelector 的真实选项再校一次，见 resolveRatio()。
 */
export const RATIO_LABELS: Record<AspectRatioKey, string> = {
  '1:1': '1:1 (Square)',
  '2:3': '2:3 (Portrait Photo)',
  '3:2': '3:2 (Photo)',
  '3:4': '3:4 (Portrait Standard)',
  '4:3': '4:3 (Standard)',
  '9:16': '9:16 (Portrait Widescreen)',
  '16:9': '16:9 (Widescreen)',
  '21:9': '21:9 (Ultrawide)',
}

export const RATIO_KEYS = ['9:16', '16:9', '1:1', '3:4', '4:3', '2:3', '3:2', '21:9'] as const

/** 宽高都必须是 8 的倍数（SD 系潜空间的硬约束，ResolutionSelector 自己也是 multiple=8） */
export const RATIO_MULTIPLE = 8

/** 默认负向提示词：用户指定，作为 config.defaultNegative 的默认值 */
export const DEFAULT_NEGATIVE =
  '低画质, 模糊, 扭曲的手指, 多余的手指, 肢体畸形, 脸部崩坏, 粗糙杂线, 过曝, 噪点'

const FALLBACK_RATIO = RATIO_LABELS['9:16']

/**
 * 把「用户/模型给的画幅」解析成 ResolutionSelector 能接受的字面量。
 *
 * 接受三种写法：档位（`9:16`）、完整标签（`9:16 (Portrait Widescreen)`）、
 * 带噪声的标签（`9:16 (portrait widescreen)`）。给了 options 时以真实枚举为准，
 * 不匹配就退回 1:1 → 9:16 → 第一个选项，并回一条 warning 说明改了什么。
 */
export function resolveRatio(
  requested: string | undefined,
  options?: readonly string[],
): { label: string; warning?: string } {
  const pick = (label: string, warning?: string): { label: string; warning?: string } => ({ label, warning })

  const wanted = typeof requested === 'string' ? requested.trim() : ''
  const known = options && options.length > 0 ? options : null

  /** 从任意写法里抽出档位前缀，例如 "9:16 (Portrait Widescreen)" → "9:16" */
  const ratioOf = (text: string): AspectRatioKey | null => {
    const head = text.split('(')[0].trim()
    return (RATIO_KEYS as readonly string[]).includes(head) ? (head as AspectRatioKey) : null
  }

  const normalize = (label: string): string => label.replace(/\s+/g, ' ').trim().toLowerCase()

  // 1) 空值：默认竖屏
  if (wanted.length === 0) {
    const label = RATIO_LABELS['9:16']
    if (!known || known.some((option) => normalize(option) === normalize(label))) return pick(label)
    return pick(known[0], `画幅选项里没有「${label}」，改用「${known[0]}」`)
  }

  // 2) 档位直给
  const key = ratioOf(wanted)
  const canonical = key ? RATIO_LABELS[key] : null
  if (canonical) {
    if (!known || known.some((option) => normalize(option) === normalize(canonical))) return pick(canonical)
    // 档位对得上、但本机这个 COMBO 里没有该标签：在同一档位前缀里找近邻
    const samePrefix = known?.find((option) => ratioOf(option) === key)
    if (samePrefix) return pick(samePrefix)
    return pick(FALLBACK_RATIO, `画幅选项里没有「${canonical}」，退回「${FALLBACK_RATIO}」`)
  }

  // 3) 完整/近似标签
  if (known) {
    const exact = known.find((option) => normalize(option) === normalize(wanted))
    if (exact) return pick(exact)
    const fuzzy = known.find((option) => normalize(option).startsWith(normalize(wanted)))
    if (fuzzy) return pick(fuzzy)
  } else if (wanted.includes('(')) {
    // 没有 options 可校（例如单测）：原样透传，交给 ComfyUI 校验
    return pick(wanted)
  }

  return pick(
    FALLBACK_RATIO,
    `无法识别的画幅「${wanted}」，可用值 ${RATIO_KEYS.join(' / ')}，已退回「${FALLBACK_RATIO}」`,
  )
}

// ---------------------------------------------------------------------------
// 自定义比例
//
// ResolutionSelector 的 aspect_ratio 是 COMBO —— 它只认本机那 8 个内置标签
// （1:1 / 2:3 / 3:2 / 3:4 / 4:3 / 9:16 / 16:9 / 21:9），传别的就直接校验失败。
// 所以「5:4」「7:3」「2.35:1」这类比例不能走它：绕开该节点，按
//   width × height ≈ megapixels × 1e6
// 自己算底座像素，直接写进 EmptyLatentImage，并把 ResolutionSelector 删掉。
// ---------------------------------------------------------------------------

/** 解析任意 `W:H`（也容忍 `WxH` / `W/H` / `W：H`，允许小数），返回约分后的整数对 */
export function parseCustomRatio(text: string | undefined): { w: number; h: number; label: string } | null {
  if (typeof text !== 'string') return null
  const match = text.trim().match(/^(\d+(?:\.\d+)?)\s*(?::|：|x|X|×|\/)\s*(\d+(?:\.\d+)?)$/)
  if (!match) return null

  const w = Number(match[1])
  const h = Number(match[2])
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null

  const aspect = w / h
  // 极端比例（细过 1:20 或宽过 20:1）画不出有意义的内容，直接判非法
  if (aspect < 0.05 || aspect > 20) return null

  const trim = (value: number): string => {
    const fixed = Number(value.toFixed(3))
    return Number.isInteger(fixed) ? String(fixed) : String(fixed)
  }
  return { w, h, label: `${trim(w)}:${trim(h)}` }
}

/**
 * 按「总像素 + 比例」算底座宽高。
 *
 * 这正是用户要的语义：质量档定的是**总像素**（megapixels），比例只决定这些像素
 * 怎么铺成宽高。结果按 multiple（默认 8）对齐，并保证最小边不小于 64。
 */
export function resolutionFor(
  megapixels: number,
  ratio: { w: number; h: number },
  multiple = RATIO_MULTIPLE,
): { width: number; height: number } {
  const total = Math.max(0.01, megapixels) * 1_000_000
  const aspect = ratio.w / ratio.h
  const snap = (value: number): number => Math.max(64, Math.round(value / multiple) * multiple)
  const height = Math.sqrt(total / aspect)
  return { width: snap(height * aspect), height: snap(height) }
}

// ---------------------------------------------------------------------------
// 出图质量档位
//
// 档位不是新的工作流，只是同一张图的两个旋钮：
//   megapixels  —— 模型真正画多大的底座（喂给 ResolutionSelector）
//   upscale     —— 是否过 4x-UltraSharp 把像素放大四倍
// 1K 用「大底座不超分」，2K/4K 用「小底座 + 超分」，因为超分链本身很便宜，
// 而底座越大显存/内存占用涨得越快（本机 6 GB 显存 + 16 GB 内存的廉价解）。
// ---------------------------------------------------------------------------

export type QualityKey = '1k' | '2k' | '4k'

export const QUALITY_KEYS = ['1k', '2k', '4k'] as const

export interface QualityPreset {
  key: QualityKey
  /** 超分前的基础分辨率（百万像素），直接喂给 ResolutionSelector */
  megapixels: number
  /** 是否过 4x-UltraSharp */
  upscale: boolean
  /** 档位短名（UI 用） */
  label: string
  /** 9:16 下的成品尺寸，仅用于 UI 提示 */
  output: string
}

export const QUALITY_PRESETS: Record<QualityKey, QualityPreset> = {
  '1k': { key: '1k', megapixels: 1, upscale: false, label: '1K 快出', output: '750×1334' },
  '2k': { key: '2k', megapixels: 0.25, upscale: true, label: '2K 均衡', output: '1500×2668' },
  '4k': { key: '4k', megapixels: 0.52, upscale: true, label: '4K 大图', output: '2164×3848' },
}

/** 默认档位：2K。1K 太糊、4K 单张 25 MB 且要 5 分钟，2K 是「能当壁纸又不折腾」的那档 */
export const DEFAULT_QUALITY: QualityKey = '2k'

/**
 * 解析质量档。接受 `1k` / `2k` / `4k`（大小写与空格随意），也接受 `4K 大图` 这种带后缀的写法。
 * 无法识别时返回 `key: null` 并回一条 warning —— 由调用方决定退回配置默认值。
 */
export function resolveQuality(requested: string | undefined): {
  key: QualityKey | null
  preset?: QualityPreset
  warning?: string
} {
  const wanted = typeof requested === 'string' ? requested.trim().toLowerCase().replace(/\s+/g, '') : ''
  if (wanted.length === 0) return { key: null }

  const exact = QUALITY_KEYS.find((key) => key === wanted)
  if (exact) return { key: exact, preset: QUALITY_PRESETS[exact] }

  const loose = QUALITY_KEYS.find((key) => wanted.includes(key))
  if (loose) {
    return { key: loose, preset: QUALITY_PRESETS[loose], warning: `质量档「${requested}」按「${loose}」处理` }
  }

  return {
    key: null,
    warning: `无法识别的质量档「${requested}」，可用 ${QUALITY_KEYS.join(' / ')}，已按配置默认值出图`,
  }
}

// ---------------------------------------------------------------------------
// 注入
// ---------------------------------------------------------------------------

/** 深拷贝一张图：模板每次都要保持干净，绝不能就地改到 cached 的那份 */
export function cloneGraph(graph: ComfyGraph): ComfyGraph {
  return structuredClone(graph)
}

export interface BuildOptions {
  prompt: string
  negativePrompt?: string
  aspectRatio?: string
  /** ResolutionSelector 的真实枚举（/object_info 取回）；缺省则不校验 */
  ratioOptions?: readonly string[]
  /** 质量档（1k/2k/4k）。只决定 megapixels/upscale 的默认值，显式传入的那两个优先 */
  quality?: string
  megapixels?: number
  maxMegapixels?: number
  seed?: number
  steps?: number
  cfg?: number
  samplerName?: string
  scheduler?: string
  upscale?: boolean
  filenamePrefix?: string
  /**
   * 图生图起点：`image` 是已经在 ComfyUI `input/` 里的文件名（由宿主先上传）。
   * 给了它就不再走 EmptyLatentImage，底座由 VAEEncode 从这张图里编出来；
   * `strength` 直接写进 KSampler 的 denoise（1 = 完全重画，0.2 = 只微调）。
   */
  source?: { image: string; strength?: number; scale?: { width: number; height: number } }
  /** 局部重绘遮罩：同一套 input/ 文件名，白区重画、黑区保留 */
  mask?: string
  models?: {
    unet?: string
    clip?: string
    vae?: string
    upscaleModel?: string
  }
}

export interface BuildResult {
  graph: ComfyGraph
  ratioLabel: string
  seed: number
  megapixels: number
  upscaled: boolean
  /** 实际生效的质量档；没给/没认出时为 null（说明用的是配置里的 megapixels + upscale） */
  quality: QualityKey | null
  warnings: string[]
}

/** 生成一个 JS 安全整数范围的随机种子（ComfyUI 接受到 2^64，但没必要冒精度风险） */
export function randomSeed(): number {
  return Math.floor(Math.random() * 1e15)
}

function node(graph: ComfyGraph, id: string): Record<string, unknown> {
  const entry = graph[id]
  if (!entry || typeof entry !== 'object' || typeof entry.inputs !== 'object' || entry.inputs === null) {
    throw new ComfyError('config', `工作流模板缺少节点 ${id}`, 'workflows/Qwen_Image_2.1_4K.json 被改坏了')
  }
  return entry.inputs
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * 把一次调用的参数注入模板，返回可 POST 的图。
 *
 * 纯函数：同样的入参 + 同样的模板 → 同样的图（seed 显式传入时）。
 */
export function buildGraph(template: ComfyGraph, options: BuildOptions): BuildResult {
  const prompt = typeof options.prompt === 'string' ? options.prompt.trim() : ''
  if (prompt.length === 0) throw new ComfyError('config', '提示词不能为空')

  const warnings: string[] = []
  const graph = cloneGraph(template)
  const ids = resolveNodes(graph)

  // ── 质量档：先定默认值，显式给的那两个旋钮再覆盖 ────────────────────────
  const quality = resolveQuality(options.quality)
  if (quality.warning) warnings.push(quality.warning)
  const preset = quality.preset

  // ── 底座像素：质量档给默认值，显式 megapixels 覆盖 ──────────────────────
  const maxMp = options.maxMegapixels ?? 2
  const requestedMp = options.megapixels ?? preset?.megapixels ?? 1
  const megapixels = clamp(Number.isFinite(requestedMp) ? requestedMp : 1, 0.1, maxMp)
  if (Math.abs(megapixels - requestedMp) > 1e-6) {
    warnings.push(`megapixels ${requestedMp} 超出允许范围 0.1–${maxMp}，已取 ${megapixels}`)
  }

  // ── 画幅：内置 8 档走 ResolutionSelector（它的两个输出口被 EmptyLatentImage 直接引用），
  //    自定义 `W:H` 则绕开它、自己算宽高写进 EmptyLatentImage ────────────────
  // 内置 8 档必须先判：它们是 COMBO 的合法值，不能被当成「自定义比例」绕开节点
  const ratioInput = (options.aspectRatio ?? '').trim()
  const builtinRatio = RATIO_KEYS.find((key) => key === ratioInput.replace(/\s+/g, ''))
  const customRatio = builtinRatio ? null : parseCustomRatio(ratioInput)
  let ratioLabel: string

  if (options.source) {
    // ── 图生图 / 局部重绘：底座从这张图编出来，画幅与空 latent 都不参与 ──────
    const strength = clamp(
      Number.isFinite(options.source.strength) ? (options.source.strength as number) : 0.6,
      0.05,
      1,
    )
    graph[SOURCE_LOAD_ID] = { class_type: 'LoadImage', inputs: { image: options.source.image } }
    // 起点图若是 4K 大图，直接编码会让采样分辨率是文本出图的十几倍（6GB 卡必崩），
    // 所以由调用方给一个按质量档算好的目标尺寸，这里先缩到那个尺寸再编码。
    let pixels: unknown = [SOURCE_LOAD_ID, 0]
    if (options.source.scale) {
      graph[SOURCE_SCALE_ID] = {
        class_type: 'ImageScale',
        inputs: {
          image: [SOURCE_LOAD_ID, 0],
          upscale_method: 'lanczos',
          width: options.source.scale.width,
          height: options.source.scale.height,
          crop: 'disabled',
        },
      }
      pixels = [SOURCE_SCALE_ID, 0]
    }
    graph[SOURCE_ENCODE_ID] = {
      class_type: 'VAEEncode',
      inputs: { pixels, vae: [ids.vae, 0] },
    }
    let latent: unknown = [SOURCE_ENCODE_ID, 0]
    if (options.mask) {
      graph[SOURCE_MASK_ID] = { class_type: 'LoadImageMask', inputs: { image: options.mask, channel: 'red' } }
      graph[SOURCE_NOISE_ID] = {
        class_type: 'SetLatentNoiseMask',
        inputs: { samples: [SOURCE_ENCODE_ID, 0], mask: [SOURCE_MASK_ID, 0] },
      }
      latent = [SOURCE_NOISE_ID, 0]
    }

    const samplerInputs = node(graph, ids.sampler)
    samplerInputs.latent_image = latent
    samplerInputs.denoise = strength

    // 原图已经决定了画幅，这两个节点留着只会白跑一遍
    delete graph[ids.ratio]
    delete graph[ids.latent]
    ratioLabel = options.mask ? '局部重绘' : '图生图'
    warnings.push(`图生图：重绘强度 ${strength}（1 = 完全重画，越小越贴近原图）`)
  } else if (customRatio) {
    const size = resolutionFor(megapixels, customRatio)
    const latentInputs = node(graph, ids.latent)
    latentInputs.width = size.width
    latentInputs.height = size.height
    // ResolutionSelector 已无人引用；留着 ComfyUI 也会跑一遍，删掉更干净
    delete graph[ids.ratio]
    ratioLabel = customRatio.label
    warnings.push(
      `自定义比例 ${customRatio.label}：底座 ${size.width}×${size.height}（目标 ${megapixels}MP，按 8 的倍数对齐）`,
    )
  } else {
    const ratio = resolveRatio(options.aspectRatio, options.ratioOptions)
    if (ratio.warning) warnings.push(ratio.warning)
    const ratioInputs = node(graph, ids.ratio)
    ratioInputs.aspect_ratio = ratio.label
    ratioInputs.megapixels = megapixels
    ratioLabel = ratio.label
  }

  // ── 提示词 ────────────────────────────────────────────────────────────
  const encodeInputs = node(graph, ids.encode)
  encodeInputs.prompt = prompt
  const negative = (options.negativePrompt ?? '').trim()
  encodeInputs.negative_prompt = negative

  // ── 采样 ──────────────────────────────────────────────────────────────
  const seed = Number.isFinite(options.seed) ? Math.trunc(options.seed as number) : randomSeed()
  const samplerInputs = node(graph, ids.sampler)
  samplerInputs.seed = seed
  if (options.steps !== undefined) samplerInputs.steps = clamp(Math.trunc(options.steps), 1, 60)
  if (options.cfg !== undefined) samplerInputs.cfg = options.cfg
  if (options.samplerName) samplerInputs.sampler_name = options.samplerName
  if (options.scheduler) samplerInputs.scheduler = options.scheduler

  // ── 模型（由调用方用 /object_info 校正过再传进来） ──────────────────────
  if (options.models?.unet) node(graph, ids.unet).unet_name = options.models.unet
  if (options.models?.clip) node(graph, ids.clip).clip_name = options.models.clip
  if (options.models?.vae) node(graph, ids.vae).vae_name = options.models.vae

  // ── 超分开关 ──────────────────────────────────────────────────────────
  const upscaled = options.upscale ?? preset?.upscale ?? true
  const saveInputs = node(graph, ids.save)
  if (upscaled) {
    // 显式接线，不依赖模板原本接的是哪个节点：换导出件时 id 会变
    saveInputs.images = [ids.upscale, 0]
    if (options.models?.upscaleModel) node(graph, ids.upModel).model_name = options.models.upscaleModel
  } else {
    // 断开超分链：产物节点直接吃 VAEDecode，并删掉两个超分节点。
    // 删掉是必须的——ComfyUI 会把没有被引用的节点也一起执行，
    // 留着超分节点就照样加载 4x-UltraSharp 跑一遍，白烧内存。
    saveInputs.images = [ids.decode, 0]
    delete graph[ids.upscale]
    delete graph[ids.upModel]
  }

  if (options.filenamePrefix) saveInputs.filename_prefix = options.filenamePrefix

  return { graph, ratioLabel, seed, megapixels, upscaled, quality: quality.key, warnings }
}

/** 从 /history 的 outputs 里挑出 SaveImage 产物（优先 461，再退化到任意带 images 的节点） */
export function pickOutputImages(outputs: unknown): Array<{ filename: string; subfolder: string; type: string }> {
  if (!outputs || typeof outputs !== 'object') return []
  const record = outputs as Record<string, { images?: unknown }>
  const preferred = record[NODE_SAVE]?.images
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
