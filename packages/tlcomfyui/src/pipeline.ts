// packages/tlcomfyui/src/pipeline.ts
//
// 一次生图的完整编排：预检 → 读模板 → 校正模型名 → 注入 → 提交 → 轮询 → 落盘。
//
// 这个文件里没有「策略」，只有顺序。所有策略都在 graph.ts（注入）和 comfy.ts（网络），
// 所以这里可以直接跑真机回归，而不必在单测里造假 ComfyUI。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ComfyClient, readPngSize } from './comfy.js'
import { buildGraph, resolveQuality } from './graph.js'
import { ComfyError, type ComfyGraph, type PaintArgs, type PaintResult, type ResolvedConfig } from './types.js'

const TEMPLATE_FILE = 'Qwen_Image_2.1_4K.json'

/** dist/index.js 与 workflows/ 是同级目录的兄弟 */
function packageRoot(): string {
  try {
    const url = import.meta.url
    if (typeof url === 'string' && url.length > 0) return path.dirname(fileURLToPath(url))
  } catch {
    // CJS 产物里 import.meta 不存在，落到 __dirname
  }
  return typeof __dirname === 'string' ? __dirname : process.cwd()
}

/** 模板只在进程内读一次（文件 2 KB，读一次省一次 syscall） */
let templateCache: { graph: ComfyGraph; at: number } | null = null

export async function loadTemplate(): Promise<ComfyGraph> {
  if (templateCache) return templateCache.graph
  const file = path.join(packageRoot(), '..', 'workflows', TEMPLATE_FILE)
  let text: string
  try {
    text = await readFile(file, 'utf-8')
  } catch (error) {
    throw new ComfyError(
      'config',
      `读不到工作流模板：${file}`,
      error instanceof Error ? error.message : String(error),
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new ComfyError('config', `工作流模板不是合法 JSON：${file}`, error instanceof Error ? error.message : '')
  }
  // 模板首键是 "_comment"（人类注释），注入前剔除，免得被当成节点提交
  const graph = parsed as ComfyGraph & { _comment?: unknown }
  delete graph._comment
  templateCache = { graph, at: Date.now() }
  return graph
}

/** 测试用：清掉模板缓存 */
export function resetTemplateCache(): void {
  templateCache = null
}

interface ModelPlan {
  key: 'unet' | 'clip' | 'vae' | 'upscaleModel'
  label: string
  nodeClass: string
  inputName: string
  desired: string
}

/**
 * 模型名校正。
 *
 * 这是真机上最容易踩的坑：导出的工作流写的是 `qwen_image_2.1_Q8_0.gguf` 与
 * `qwen3vl_8b_fp8_scaled.safetensors`，而本机装的是 Q4_K_M 与 w4a8。文件名不匹配时
 * ComfyUI 在**执行期**才报错，用户看到的是一段堆栈，不如在提交前就换成本机真实存在的那个，
 * 并把「换成了什么」写进返回结果。
 *
 * 拿不到 /object_info（节点类没装）时不报错——保留模板值，让 ComfyUI 自己报缺哪个。
 */
async function reconcileModels(
  client: ComfyClient,
  config: ResolvedConfig,
  upscaled: boolean,
): Promise<{ models: Record<string, string>; warnings: string[] }> {
  const plans: ModelPlan[] = [
    { key: 'unet', label: 'UNet', nodeClass: 'UnetLoaderGGUF', inputName: 'unet_name', desired: config.unetName },
    { key: 'clip', label: 'CLIP', nodeClass: 'CLIPLoader', inputName: 'clip_name', desired: config.clipName },
    { key: 'vae', label: 'VAE', nodeClass: 'VAELoader', inputName: 'vae_name', desired: config.vaeName },
  ]
  if (upscaled) {
    plans.push({
      key: 'upscaleModel',
      label: '超分模型',
      nodeClass: 'UpscaleModelLoader',
      inputName: 'model_name',
      desired: config.upscaleModel,
    })
  }

  const models: Record<string, string> = {}
  const warnings: string[] = []

  for (const plan of plans) {
    const options = await client.listEnumOptions(plan.nodeClass, plan.inputName)
    if (options.length === 0) {
      // 查不到清单：保留 desired（可能是空串 = 用模板值）
      if (plan.desired) models[plan.key] = plan.desired
      continue
    }
    if (plan.desired && options.includes(plan.desired)) {
      models[plan.key] = plan.desired
      continue
    }
    const fallback = options[0]
    models[plan.key] = fallback
    warnings.push(
      plan.desired
        ? `${plan.label}：本机没有「${plan.desired}」，改用「${fallback}」`
        : `${plan.label}：未配置，自动选用本机第一个「${fallback}」`,
    )
  }

  return { models, warnings }
}

export interface RunOptions {
  signal?: AbortSignal
  /** 进度回调（宿主日志用；不要在回调里 await 网络） */
  log?: (message: string) => void
  /**
   * 任务已进 ComfyUI 队列时回调，给出订阅进度所需的两个 id。
   * 画布用它立刻挂上 /ws，才能在采样期间拿到 8/25 这种步数。
   */
  onQueued?: (info: { clientId: string; promptId: string }) => void
}

/** POSIX/Windows 双安全的时间戳：20261109-173012 */
function stamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/** 文件名前缀只留安全字符，避免 `a/b` 之类把产物写到别处 */
function safePrefix(prefix: string): string {
  const cleaned = prefix.replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '')
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'tlcomfyui'
}

/**
 * 跑一次生图。
 *
 * @throws ComfyError 分类错误（config / offline / crashed / execution / timeout / empty / models）
 */
export async function runPaint(
  args: PaintArgs,
  config: ResolvedConfig,
  options: RunOptions = {},
): Promise<PaintResult> {
  const client = new ComfyClient({
    baseUrl: config.baseUrl,
    timeoutMs: config.timeoutMs,
    pollMs: config.pollMs,
    signal: options.signal,
  })

  // 1) 预检：连接失败直接归为 offline，避免用户等 10 分钟才看到 ECONNREFUSED
  await client.preflight()

  // 2) 模板
  const template = await loadTemplate()

  // 3) 画幅枚举（真实清单，用于校验 9:16 这类档位标签）
  const ratioOptions = await client.listEnumOptions('ResolutionSelector', 'aspect_ratio')

  // 4) 质量档 → megapixels + upscale（显式给的那两个旋钮优先）
  const quality = resolveQuality(args.quality ?? config.defaultQuality)
  const upscaled = args.upscale ?? quality.preset?.upscale ?? config.upscale
  const megapixels = args.megapixels ?? quality.preset?.megapixels ?? config.megapixels
  // 引导强度：调用方给了就用（钳到 1~10），否则用配置默认；cfg>1 每步跑两遍条件分支，是最省时间的旋钮
  const guidance = Math.min(10, Math.max(1, args.cfg ?? config.cfg))

  // 5) 模型名校正
  const { models, warnings } = await reconcileModels(client, config, upscaled)

  // 5b) 图生图：把原图（必要时连同遮罩）推进 ComfyUI 的 input/，拿到 LoadImage 能用的名字。
  //     放在注入之前，是因为节点要引用上传后的文件名，而不是本地路径。
  let source: { image: string; strength?: number; scale?: { width: number; height: number } } | undefined
  let mask: string | undefined
  if (args.source_path) {
    const origin = await readFile(args.source_path)
    source = {
      image: await client.uploadImage(path.basename(args.source_path), origin),
      strength: args.strength,
    }
    if (args.mask_path) {
      mask = await client.uploadImage(path.basename(args.mask_path), await readFile(args.mask_path))
    }
    // 起点图常是 4K 大图：原样编码会让采样分辨率是文本出图的十几倍，6GB 卡必 OOM。
    // 所以按质量档的目标像素先缩一次（8 的倍数）。
    // 带遮罩时也缩：ComfyUI 的 SetLatentNoiseMask 会把遮罩插值到 latent 尺寸，
    // 两边比例一致，缩了不会错位；不缩则会拿 4K latent 去采样。
    {
      const originSize = readPngSize(origin)
      if (originSize) {
        const targetPixels = megapixels * 1e6
        const originPixels = originSize.width * originSize.height
        if (originPixels > targetPixels * 1.1) {
          const factor = Math.sqrt(targetPixels / originPixels)
          source.scale = {
            width: Math.max(64, Math.round((originSize.width * factor) / 8) * 8),
            height: Math.max(64, Math.round((originSize.height * factor) / 8) * 8),
          }
          options.log?.(
            `[tlcomfyui] 起点图 ${originSize.width}×${originSize.height} 缩到 ${source.scale.width}×${source.scale.height}（目标 ${megapixels}MP）`,
          )
        }
      }
    }
    options.log?.(
      `[tlcomfyui] 图生图起点 ${source.image}（强度 ${args.strength ?? 0.6}${mask ? '，带遮罩' : ''}）`,
    )
  }

  // 6) 注入
  const built = buildGraph(template, {
    prompt: args.prompt,
    negativePrompt: (args.negative_prompt ?? config.defaultNegative).trim(),
    aspectRatio: args.aspect_ratio ?? config.defaultAspectRatio,
    ratioOptions,
    quality: quality.key ?? undefined,
    megapixels,
    maxMegapixels: config.maxMegapixels,
    seed: args.seed,
    steps: args.steps ?? config.steps,
    cfg: guidance,
    samplerName: config.samplerName,
    scheduler: config.scheduler,
    upscale: upscaled,
    filenamePrefix: safePrefix(config.filenamePrefix),
    models,
    source,
    mask,
  })
  warnings.push(...built.warnings)

  options.log?.(
    `[tlcomfyui] 提交 ${built.ratioLabel} · ${built.megapixels}MP${built.upscaled ? ' +4x' : ''}` +
      `${built.quality ? ` · 质量 ${built.quality}` : ''} · seed=${built.seed}`,
  )

  // 7) 提交 + 等待
  const promptId = await client.submit(built.graph)
  // 赶在第一批 progress 帧之前挂上 /ws（ComfyUI 每个采样步推一次，早期几帧丢了也不影响）
  options.onQueued?.({ clientId: client.clientId, promptId })
  const { images, elapsedMs } = await client.waitFor(promptId)

  // 8) 取图
  const buffer = await client.download(images[0])
  const size = readPngSize(buffer)
  if (!size) {
    warnings.push('产物不是 PNG（读不出 IHDR），尺寸未知')
  }

  // 9) 落盘：PNG + 同名 .meta.json（复现用，含完整提示词与采样参数）
  const outputDir = config.outputDir.length > 0 ? config.outputDir : path.join(process.cwd(), 'output')
  await mkdir(outputDir, { recursive: true })
  const base = `${safePrefix(config.filenamePrefix)}_${stamp(new Date())}_${built.seed}`
  const filePath = path.join(outputDir, `${base}.png`)
  const metaPath = path.join(outputDir, `${base}.meta.json`)
  await writeFile(filePath, buffer)
  await writeFile(
    metaPath,
    JSON.stringify(
      {
        promptId,
        prompt: args.prompt,
        negative_prompt: (args.negative_prompt ?? config.defaultNegative).trim(),
        aspect_ratio: built.ratioLabel,
        quality: built.quality,
        megapixels: built.megapixels,
        seed: built.seed,
        steps: args.steps ?? config.steps,
        cfg: guidance,
        sampler: `${config.samplerName}/${config.scheduler}`,
        upscaled: built.upscaled,
        models,
        size: size ?? null,
        warnings,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  )

  // 8b) 反推基础分辨率：超分是 4x 时，产物尺寸 /4 就是模型真正画的那张
  const baseWidth = built.upscaled && size ? Math.round(size.width / 4) : (size?.width ?? 0)
  const baseHeight = built.upscaled && size ? Math.round(size.height / 4) : (size?.height ?? 0)

  return {
    path: filePath,
    metaPath,
    filename: path.basename(filePath),
    width: size?.width ?? 0,
    height: size?.height ?? 0,
    baseWidth,
    baseHeight,
    seed: built.seed,
    promptId,
    ratioLabel: built.ratioLabel,
    quality: built.quality,
    megapixels: built.megapixels,
    cfg: guidance,
    upscaled: built.upscaled,
    elapsedMs,
    models: {
      unet: models.unet ?? '',
      clip: models.clip ?? '',
      vae: models.vae ?? '',
      upscaleModel: built.upscaled ? (models.upscaleModel ?? null) : null,
    },
    warnings,
  }
}
