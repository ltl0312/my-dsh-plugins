// packages/tlcomfyui/src/tool.ts
//
// 工具定义层：只负责「模型看得到什么」与「参数校验」，
// 真正的活全在 pipeline.ts。
//
// 两条宿主契约（与 tlsearch / tlmemory 同源，都是真事故换来的）：
//   A. execute 恒返回 `{ content: [{ type: 'text', text }] }` 信封；
//   B. output.render 恒返回内容块数组——返回裸字符串会让宿主 `.some()` 抛
//      `TypeError: content.some is not a function`，整条工具链崩掉。
// 本文件同样遵守：**execute 不抛**，失败也走信封（把分类错误原样交给模型转述）。

import { describeError, ComfyError, type PaintArgs, type PaintResult } from './types.js'
import { runPaint } from './pipeline.js'
import {
  QUALITY_KEYS,
  parseCustomRatio,
  resolutionFor,
  resolveQuality,
} from './graph.js'
import type { ResolvedConfig } from './types.js'

export interface ToolTextBlock {
  type: 'text'
  text: string
}

export interface ToolResultEnvelope {
  content: ToolTextBlock[]
  meta: Record<string, unknown>
}

export const PAINT_TOOL_NAME = 'tlcomfyui_paint'

export const PAINT_TOOL_DESCRIPTION = [
  'Generate one image with the local ComfyUI (Qwen-Image 2.1 GGUF + 4x-UltraSharp) and save it as a PNG on this machine.',
  'Use it for any drawing/illustration/wallpaper request. You must write the full descriptive prompt yourself: subject, appearance, clothing, pose, expression, environment, lighting, style, quality tags.',
  'aspect_ratio: 9:16 phone wallpaper (default) / 16:9 desktop or cinematic / 1:1 avatar / 3:4 half-body portrait / 4:3 classic landscape / 21:9 ultrawide, or any custom "W:H" ratio.',
  'quality: 1k / 2k (default) / 4k — each one fixes the TOTAL pixel budget (1k ~= 1.0MP, 2k ~= 0.25MP base + 4x upscale, 4k ~= 0.52MP base + 4x upscale); the ratio then decides the actual width x height.',
  'Each call takes roughly 40-180s and occupies the GPU. After success, show the returned absolute path to the user as a markdown image: ![label](<path>).',
  'Failures come back as classified text (offline / crashed / execution / timeout) — relay it instead of retrying blindly.',
].join(' ')

/** 工具体参数：给模型看的形状 */
const PAINT_PARAMETERS = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: 'Full descriptive prompt (Chinese is fine). Empty strings are rejected.',
    },
    aspect_ratio: {
      type: 'string',
      description:
        'Canvas ratio. Built-ins: 9:16 (default, phone), 16:9, 1:1, 3:4, 4:3, 2:3, 3:2, 21:9. '
        + 'Any other ratio is accepted as "W:H" (e.g. 5:4, 7:3, 2.35:1) and is laid out over the same total pixel budget.',
    },
    negative_prompt: {
      type: 'string',
      description:
        'What to avoid. Omit to use the built-in default (low quality, blur, bad hands, deformed limbs, facial collapse, oversaturation, noise).',
    },
    seed: { type: 'integer', description: 'Fix the seed to reproduce an earlier result. Omit for a random one.' },
    steps: { type: 'integer', description: 'Sampling steps 1-60. Omit to use the configured value (25).' },
    cfg: {
      type: 'number',
      description:
        'Prompt guidance scale 1-10: low 1.5 (fastest, flatter), mid 2.0, high 2.5 (template default, slowest). Above 1 costs a second conditioning pass per step. Omit to use the configured default.',
    },
    quality: {
      type: 'string',
      enum: [...QUALITY_KEYS],
      description:
        'Output quality tier. 1k = 750x1334 without upscale (fastest); 2k = 1500x2668 with 4x upscale (default); 4k = 2164x3848 with 4x upscale. Omit to use the configured default (2k).',
    },
    megapixels: {
      type: 'number',
      description:
        'Manual override of the base latent resolution in megapixels 0.1-2 (before the 4x upscale). Prefer quality; use this only when you need an exact base size.',
    },
    upscale: {
      type: 'boolean',
      description: 'Manual override of the 4x-UltraSharp pass. Prefer quality; false is much cheaper.',
    },
  },
  required: ['prompt'],
} as const

/** 返回信封的 schema：宿主会拿它校验 execute 的返回值 */
export const TOOL_RESULT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    content: {
      type: 'array',
      description: 'MCP 内容块数组，至少一个 text 块',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', description: '恒为 text' },
          text: { type: 'string' },
        },
        required: ['type', 'text'],
      },
    },
    meta: {
      type: 'object',
      description: '结构化结果，供宿主/调用方程序化读取',
      properties: {
        ok: { type: 'boolean' },
        code: { type: 'string' },
        path: { type: 'string' },
        metaPath: { type: 'string' },
        width: { type: 'integer' },
        height: { type: 'integer' },
        seed: { type: 'integer' },
        promptId: { type: 'string' },
        ratio: { type: 'string' },
        quality: { type: 'string' },
        megapixels: { type: 'number' },
        cfg: { type: 'number' },
        upscaled: { type: 'boolean' },
        elapsedMs: { type: 'integer' },
      },
      required: ['ok'],
    },
  },
  required: ['content'],
}

/** 质量档 → 人读的一行（未知/未指定时说明是配置默认值） */
function qualityLabel(quality: string | null, ratioLabel = '9:16', upscaled?: boolean): string {
  const resolved = resolveQuality(quality ?? undefined)
  const preset = resolved.preset
  if (!preset) return '配置默认（未指定质量档）'
  // 成品尺寸按「总像素 × 比例」现算：质量档只定总像素，宽高由比例决定
  const head = ratioLabel.split('(')[0].trim() || '9:16'
  const parsed = parseCustomRatio(head) ?? { w: 9, h: 16 }
  const base = resolutionFor(preset.megapixels, parsed)
  const factor = (upscaled ?? preset.upscale) ? 4 : 1
  return `${preset.key.toUpperCase()} · ${preset.label} · ${head} 约 ${base.width * factor}×${base.height * factor}`
}

/** 成功结果 → 人读文本 */
export function renderResult(result: PaintResult): string {
  const size = result.width > 0 ? `${result.width}×${result.height}` : '未知'
  const base =
    result.upscaled && result.baseWidth > 0 ? `${size}（4x 超分自 ${result.baseWidth}×${result.baseHeight}）` : size
  const seconds = (result.elapsedMs / 1000).toFixed(1)
  const lines = [
    '✅ 出图完成',
    `文件：${result.path}`,
    `尺寸：${base}`,
    `质量：${qualityLabel(result.quality, result.ratioLabel, result.upscaled)}`,
    `画幅：${result.ratioLabel} · ${result.megapixels}MP${result.upscaled ? ' + 4x 超分' : '（未超分）'} · cfg=${result.cfg} · seed=${result.seed}`,
    `耗时：${seconds}s · prompt_id=${result.promptId}`,
    `模型：${result.models.unet} / ${result.models.clip} / ${result.models.vae}` +
      (result.models.upscaleModel ? ` / ${result.models.upscaleModel}` : ''),
    `参数：${result.metaPath}`,
  ]
  if (result.warnings.length > 0) lines.push(`注意：${result.warnings.join('；')}`)
  // 宿主/用户侧直接可贴的图库引用
  lines.push(`![${result.filename}](${result.path})`)
  return lines.join('\n')
}

/** 从任意宿主调用形态里取中止信号 */
function extractExecSignal(exec: unknown): AbortSignal | undefined {
  if (!exec || typeof exec !== 'object') return undefined
  const signal = (exec as { signal?: unknown }).signal
  return signal instanceof AbortSignal ? signal : undefined
}

/** 取渲染用文本：兼容 (args, value) 双参与 (value) 单参 */
function pickValue(params: unknown[]): unknown {
  const second = params[1]
  if (second && typeof second === 'object') return second
  return params[0]
}

export interface PaintToolRuntime {
  config: () => ResolvedConfig
  log?: (message: string) => void
}

export function createPaintTool(runtime: PaintToolRuntime): Record<string, unknown> {
  return {
    name: PAINT_TOOL_NAME,
    description: PAINT_TOOL_DESCRIPTION,
    parameters: PAINT_PARAMETERS,
    output: {
      schema: TOOL_RESULT_SCHEMA,
      render: (...params: unknown[]): ToolTextBlock[] => {
        const value = pickValue(params)
        const blocks = (value as { content?: unknown } | undefined)?.content
        if (Array.isArray(blocks) && blocks.length > 0) {
          return blocks.filter(
            (block): block is ToolTextBlock =>
              !!block &&
              typeof block === 'object' &&
              (block as { type?: unknown }).type === 'text' &&
              typeof (block as { text?: unknown }).text === 'string',
          )
        }
        return [{ type: 'text', text: '（tlcomfyui 没有返回可显示的内容）' }]
      },
    },
    // 覆盖「等待 + 下载」全过程；宿主若在调用期读取，就跟着热更新的配置走
    get timeoutMs(): number {
      return runtime.config().timeoutMs + 60_000
    },
    isConcurrencySafe: () => false,
    async execute(args: PaintArgs): Promise<ToolResultEnvelope> {
      const config = runtime.config()
      const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt.length === 0) {
        return {
          content: [{ type: 'text', text: describeError(new ComfyError('config', 'prompt 不能为空')) }],
          meta: { ok: false, code: 'config' },
        }
      }

      try {
        const result = await runPaint({ ...args, prompt }, config, { log: runtime.log })
        return {
          content: [{ type: 'text', text: renderResult(result) }],
          meta: {
            ok: true,
            path: result.path,
            metaPath: result.metaPath,
            width: result.width,
            height: result.height,
            seed: result.seed,
            promptId: result.promptId,
            ratio: result.ratioLabel,
            elapsedMs: result.elapsedMs,
          },
        }
      } catch (error) {
        return {
          content: [{ type: 'text', text: describeError(error) }],
          meta: {
            ok: false,
            code: error instanceof ComfyError ? error.code : 'unknown',
          },
        }
      }
    },
  }
}
