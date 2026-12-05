// packages/tlcomfyui/tests/graph.test.ts
//
// 注入层回归：这一层错了不会报错，只会安静地出废图 / 出 9:16 / 不出图。
// 所以断言必须落在**具体节点字段**上，而不是「看起来没抛异常」。

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  NODE_CLIP,
  NODE_DECODE,
  NODE_ENCODE,
  NODE_RATIO,
  NODE_SAMPLER,
  NODE_SAVE,
  NODE_UPSCALE,
  NODE_UNET,
  NODE_UP_MODEL,
  NODE_VAE,
  QUALITY_KEYS,
  QUALITY_PRESETS,
  RATIO_LABELS,
  SOURCE_ENCODE_ID,
  SOURCE_LOAD_ID,
  SOURCE_MASK_ID,
  SOURCE_NOISE_ID,
  SOURCE_SCALE_ID,
  buildGraph,
  pickOutputImages,
  randomSeed,
  parseCustomRatio,
  resolutionFor,
  resolveQuality,
  resolveRatio,
} from '../src/graph.js'
import type { ComfyGraph } from '../src/types.js'

const here = path.dirname(fileURLToPath(import.meta.url))

/** 直接用真模板做夹具：模板被改坏时这个测试先红 */
function template(): ComfyGraph {
  const raw = JSON.parse(readFileSync(path.join(here, '..', 'workflows', 'Qwen_Image_2.1_4K.json'), 'utf-8'))
  delete (raw as { _comment?: unknown })._comment
  return raw as ComfyGraph
}

describe('resolveRatio', () => {
  it('档位映射到 ResolutionSelector 的真实枚举字面量', () => {
    for (const [key, label] of Object.entries(RATIO_LABELS)) {
      expect(resolveRatio(key).label).toBe(label)
    }
  })

  it('空值走默认竖屏', () => {
    expect(resolveRatio(undefined).label).toBe(RATIO_LABELS['9:16'])
    expect(resolveRatio('   ').label).toBe(RATIO_LABELS['9:16'])
  })

  it('完整标签原样接受（大小写与空格不敏感）', () => {
    expect(resolveRatio('16:9 (cinema widescreen)').label).toBe(RATIO_LABELS['16:9'])
  })

  it('本机枚举里没有该标签时，退回同档位近邻', () => {
    const options = ['9:16 (Portrait)', '16:9 (Cinema Widescreen)']
    expect(resolveRatio('9:16', options).label).toBe('9:16 (Portrait)')
  })

  it('无法识别时退回 9:16 并给出 warning', () => {
    const result = resolveRatio('99:1')
    expect(result.label).toBe(RATIO_LABELS['9:16'])
    expect(result.warning).toContain('无法识别')
  })
})

describe('buildGraph', () => {
  it('注入提示词 / 负向提示词 / seed / steps', () => {
    const tpl = template()
    const built = buildGraph(tpl, {
      prompt: '  银灰长发的少女站在星海边  ',
      negativePrompt: '模糊',
      aspectRatio: '9:16',
      seed: 42,
      steps: 8,
      cfg: 1,
    })

    expect(built.graph[NODE_ENCODE].inputs.prompt).toBe('银灰长发的少女站在星海边')
    expect(built.graph[NODE_ENCODE].inputs.negative_prompt).toBe('模糊')
    expect(built.graph[NODE_SAMPLER].inputs.seed).toBe(42)
    expect(built.graph[NODE_SAMPLER].inputs.steps).toBe(8)
    expect(built.graph[NODE_RATIO].inputs.aspect_ratio).toBe(RATIO_LABELS['9:16'])
    expect(built.seed).toBe(42)
  })

  it('不改动调用方传进来的模板（深拷贝）', () => {
    const tpl = template()
    const before = JSON.stringify(tpl)
    buildGraph(tpl, { prompt: 'test', seed: 1, aspectRatio: '1:1' })
    expect(JSON.stringify(tpl)).toBe(before)
  })

  it('upscale=true 保留 4x 超分链', () => {
    const built = buildGraph(template(), { prompt: 'test', seed: 1, upscale: true })
    expect(built.graph[NODE_SAVE].inputs.images).toEqual([NODE_UPSCALE, 0])
    expect(built.graph[NODE_UPSCALE]).toBeDefined()
    expect(built.graph[NODE_UP_MODEL]).toBeDefined()
    expect(built.upscaled).toBe(true)
  })

  it('upscale=false 把 SaveImage 直接接 VAEDecode，并删掉超分节点', () => {
    const built = buildGraph(template(), { prompt: 'test', seed: 1, upscale: false })
    expect(built.graph[NODE_SAVE].inputs.images).toEqual([NODE_DECODE, 0])
    // 留着 471 会被 ComfyUI 当成「未引用但仍执行」的节点，白跑一遍超分
    expect(built.graph[NODE_UPSCALE]).toBeUndefined()
    expect(built.graph[NODE_UP_MODEL]).toBeUndefined()
    expect(built.upscaled).toBe(false)
  })

  it('megapixels 超出上限时被钳制并回 warning', () => {
    const built = buildGraph(template(), { prompt: 'test', seed: 1, megapixels: 9, maxMegapixels: 2 })
    expect(built.graph[NODE_RATIO].inputs.megapixels).toBe(2)
    expect(built.warnings.join()).toContain('megapixels')
  })

  it('换模型名只改 loader 的输入口', () => {
    const built = buildGraph(template(), {
      prompt: 'test',
      seed: 1,
      models: { unet: 'qwen_image_2.1_Q4_K_M.gguf', clip: 'qwen3vl_8b_w4a8.safetensors', vae: 'vae.safetensors' },
    })
    expect(built.graph[NODE_UNET].inputs.unet_name).toBe('qwen_image_2.1_Q4_K_M.gguf')
    expect(built.graph[NODE_CLIP].inputs.clip_name).toBe('qwen3vl_8b_w4a8.safetensors')
    expect(built.graph[NODE_VAE].inputs.vae_name).toBe('vae.safetensors')
  })

  it('空提示词直接拒绝', () => {
    expect(() => buildGraph(template(), { prompt: '   ' })).toThrowError(/提示词不能为空/)
  })

  it('模板缺节点时报 config 类错误，而不是 undefined 崩溃', () => {
    const broken = template()
    delete broken[NODE_RATIO]
    expect(() => buildGraph(broken, { prompt: 'test' })).toThrowError(/缺少节点/)
  })
})

describe('pickOutputImages', () => {
  it('优先取 461 的产物', () => {
    const images = pickOutputImages({
      '471': { images: [{ filename: 'upscaled.png', subfolder: '', type: 'temp' }] },
      '461': { images: [{ filename: 'final.png', subfolder: '', type: 'output' }] },
    })
    expect(images).toEqual([{ filename: 'final.png', subfolder: '', type: 'output' }])
  })

  it('没有 461 时退化到任意带 images 的节点', () => {
    expect(pickOutputImages({ '9': { images: [{ filename: 'a.png' }] } })).toEqual([
      { filename: 'a.png', subfolder: '', type: 'output' },
    ])
  })

  it('脏数据返回空数组而不是抛错', () => {
    expect(pickOutputImages(null)).toEqual([])
    expect(pickOutputImages({ '461': { images: 'nope' } })).toEqual([])
    expect(pickOutputImages({ '461': { images: [{ nope: 1 }] } })).toEqual([])
  })
})

describe('randomSeed', () => {
  it('落在 JS 安全整数范围内且可重复性由显式 seed 保证', () => {
    for (let i = 0; i < 100; i += 1) {
      const seed = randomSeed()
      expect(Number.isSafeInteger(seed)).toBe(true)
      expect(seed).toBeGreaterThanOrEqual(0)
    }
  })
})

describe('resolveQuality', () => {
  it('三档都映射到 megapixels + upscale 的组合', () => {
    expect(resolveQuality('1k').preset).toEqual(QUALITY_PRESETS['1k'])
    expect(resolveQuality('2k').preset).toEqual(QUALITY_PRESETS['2k'])
    expect(resolveQuality('4k').preset).toEqual(QUALITY_PRESETS['4k'])
    // 用户给的档位表：1K 不超分；2K/4K 走 4x 超分
    expect(QUALITY_PRESETS['1k']).toMatchObject({ megapixels: 1, upscale: false })
    expect(QUALITY_PRESETS['2k']).toMatchObject({ megapixels: 0.25, upscale: true })
    expect(QUALITY_PRESETS['4k']).toMatchObject({ megapixels: 0.52, upscale: true })
  })

  it('大小写与后缀都容错', () => {
    expect(resolveQuality('4K').key).toBe('4k')
    expect(resolveQuality('  2K 均衡 ').key).toBe('2k')
  })

  it('空值不算错误，只是没有档位', () => {
    expect(resolveQuality(undefined)).toEqual({ key: null })
    expect(resolveQuality('')).toEqual({ key: null })
  })

  it('无法识别时给 warning 且不选档', () => {
    const result = resolveQuality('8k')
    expect(result.key).toBeNull()
    expect(result.preset).toBeUndefined()
    expect(result.warning).toBeTruthy()
  })

  it('QUALITY_KEYS 与 presets 对齐', () => {
    expect([...QUALITY_KEYS]).toEqual(['1k', '2k', '4k'])
    for (const key of QUALITY_KEYS) expect(QUALITY_PRESETS[key].key).toBe(key)
  })
})

describe('buildGraph × 质量档', () => {
  it('quality=2k：底座 0.25MP 且保留 4x 超分链', () => {
    const built = buildGraph(template(), { prompt: '测试', quality: '2k' })
    expect(built.graph[NODE_RATIO].inputs.megapixels).toBe(0.25)
    expect(built.upscaled).toBe(true)
    expect(built.quality).toBe('2k')
    expect(built.graph[NODE_SAVE].inputs.images).toEqual([NODE_UPSCALE, 0])
  })

  it('quality=1k：底座 1MP，超分链被删掉，产物直接吃 VAEDecode', () => {
    const built = buildGraph(template(), { prompt: '测试', quality: '1k' })
    expect(built.graph[NODE_RATIO].inputs.megapixels).toBe(1)
    expect(built.upscaled).toBe(false)
    expect(built.quality).toBe('1k')
    expect(built.graph[NODE_SAVE].inputs.images).toEqual([NODE_DECODE, 0])
    expect(built.graph[NODE_UPSCALE]).toBeUndefined()
  })

  it('quality=4k：底座 0.52MP + 超分', () => {
    const built = buildGraph(template(), { prompt: '测试', quality: '4k' })
    expect(built.graph[NODE_RATIO].inputs.megapixels).toBe(0.52)
    expect(built.upscaled).toBe(true)
  })

  it('显式 megapixels / upscale 覆盖档位', () => {
    const built = buildGraph(template(), { prompt: '测试', quality: '4k', megapixels: 0.75, upscale: false })
    expect(built.graph[NODE_RATIO].inputs.megapixels).toBe(0.75)
    expect(built.upscaled).toBe(false)
  })

  it('没有 quality 时退回调用方给的原始默认值（不偷偷改行为）', () => {
    const built = buildGraph(template(), { prompt: '测试' })
    expect(built.quality).toBeNull()
    expect(built.graph[NODE_RATIO].inputs.megapixels).toBe(1)
    expect(built.upscaled).toBe(true)
  })

  it('节点 id 被改名也能定位（按 class_type 找）', () => {
    const renamed = template()
    const moved: ComfyGraph = {}
    let index = 0
    for (const [id, entry] of Object.entries(renamed)) {
      moved[`renamed_${index++}`] = entry
      expect(id).toBeTruthy()
    }
    const built = buildGraph(moved, { prompt: '改名测试', quality: '2k' })
    expect(built.graph[`renamed_${index - 1}`]).toBeDefined()
    const sampler = Object.values(built.graph).find((entry) => entry.class_type === 'KSampler')
    expect(sampler?.inputs.seed).toBeTypeOf('number')
  })
})

// ---------------------------------------------------------------------------
// 自定义比例：内置 8 档走 COMBO，任意 W:H 就自己算宽高、把 ResolutionSelector 摘掉
// ---------------------------------------------------------------------------
describe('parseCustomRatio', () => {
  it('接受 W:H / WxH / W：H 多种写法', () => {
    expect(parseCustomRatio('21:9')?.label).toBe('21:9')
    expect(parseCustomRatio(' 5x4 ')?.label).toBe('5:4')
    expect(parseCustomRatio('2.35：1')?.label).toBe('2.35:1')
    expect(parseCustomRatio('16/10')?.label).toBe('16:10')
  })

  it('内置档位也能被解析成同一套比例（不会误判成非法）', () => {
    expect(parseCustomRatio('9:16')?.label).toBe('9:16')
  })

  it('空值、乱写、零、极端比例一律 null', () => {
    expect(parseCustomRatio('')).toBeNull()
    expect(parseCustomRatio(undefined)).toBeNull()
    expect(parseCustomRatio('portrait')).toBeNull()
    expect(parseCustomRatio('0:9')).toBeNull()
    expect(parseCustomRatio('1:30')).toBeNull()
  })
})

describe('resolutionFor', () => {
  it('总像素达标、宽高按比例分配、都对齐 8', () => {
    const { width, height } = resolutionFor(0.52, { w: 21, h: 9 })
    expect(width % 8).toBe(0)
    expect(height % 8).toBe(0)
    expect(Math.abs(width / height - 21 / 9)).toBeLessThan(0.02)
    expect(Math.abs((width * height) / 1_000_000 - 0.52)).toBeLessThan(0.05)
  })

  it('竖屏比例把像素铺高', () => {
    const { width, height } = resolutionFor(0.25, { w: 9, h: 16 })
    expect(height).toBeGreaterThan(width)
    expect(Math.abs(width / height - 9 / 16)).toBeLessThan(0.02)
  })
})

describe('buildGraph · 自定义比例', () => {
  it('绕开 ResolutionSelector，宽高直接写进 EmptyLatentImage', () => {
    const built = buildGraph(template(), { prompt: 'x', aspectRatio: '7:3', quality: '4k' })
    expect(built.graph[NODE_RATIO]).toBeUndefined()
    const latent = (built.graph['476'] as { inputs: Record<string, unknown> }).inputs
    expect(typeof latent.width).toBe('number')
    expect(typeof latent.height).toBe('number')
    expect((latent.width as number) % 8).toBe(0)
    expect((latent.height as number) % 8).toBe(0)
    expect(built.ratioLabel).toBe('7:3')
    expect(built.warnings.join(' ')).toContain('自定义比例')
  })

  it('内置比例仍然走 COMBO，不删节点', () => {
    const built = buildGraph(template(), { prompt: 'x', aspectRatio: '21:9', quality: '2k' })
    const ratioNode = built.graph[NODE_RATIO] as { inputs: Record<string, unknown> }
    expect(ratioNode.inputs.aspect_ratio).toBe('21:9 (Ultrawide)')
  })
})

describe('buildGraph · 图生图与局部重绘', () => {
  it('起点图接管 latent，采样改成 denoise=强度，画幅与空 latent 都被摘掉', () => {
    const built = buildGraph(template(), { prompt: 'x', source: { image: 'in.png', strength: 0.45 } })
    expect(built.graph[NODE_RATIO]).toBeUndefined()
    expect(built.graph['476']).toBeUndefined()
    const load = built.graph[SOURCE_LOAD_ID] as { class_type: string; inputs: Record<string, unknown> }
    expect(load.class_type).toBe('LoadImage')
    expect(load.inputs.image).toBe('in.png')
    const sampler = (built.graph[NODE_SAMPLER] as { inputs: Record<string, unknown> }).inputs
    expect(sampler.denoise).toBe(0.45)
    expect(sampler.latent_image).toEqual([SOURCE_ENCODE_ID, 0])
    expect(built.ratioLabel).toBe('图生图')
  })

  it('给了目标尺寸就在 LoadImage 与 VAEEncode 之间插 ImageScale（4K 起点不缩会 OOM）', () => {
    const built = buildGraph(template(), {
      prompt: 'x',
      source: { image: 'big.png', scale: { width: 752, height: 1328 } },
    })
    const scale = built.graph[SOURCE_SCALE_ID] as { class_type: string; inputs: Record<string, unknown> }
    expect(scale.class_type).toBe('ImageScale')
    expect(scale.inputs.width).toBe(752)
    expect(scale.inputs.height).toBe(1328)
    expect(scale.inputs.image).toEqual([SOURCE_LOAD_ID, 0])
    const encode = (built.graph[SOURCE_ENCODE_ID] as { inputs: Record<string, unknown> }).inputs
    expect(encode.pixels).toEqual([SOURCE_SCALE_ID, 0])
  })

  it('带遮罩时套 SetLatentNoiseMask，并把标签改成局部重绘', () => {
    const built = buildGraph(template(), { prompt: 'x', source: { image: 'in.png' }, mask: 'mask.png' })
    const noise = (built.graph[SOURCE_NOISE_ID] as { inputs: Record<string, unknown> }).inputs
    expect(noise.samples).toEqual([SOURCE_ENCODE_ID, 0])
    expect(noise.mask).toEqual([SOURCE_MASK_ID, 0])
    const sampler = (built.graph[NODE_SAMPLER] as { inputs: Record<string, unknown> }).inputs
    expect(sampler.latent_image).toEqual([SOURCE_NOISE_ID, 0])
    expect(built.ratioLabel).toBe('局部重绘')
  })

  it('强度会被钳到 0.05~1', () => {
    const built = buildGraph(template(), { prompt: 'x', source: { image: 'in.png', strength: 3 } })
    const sampler = (built.graph[NODE_SAMPLER] as { inputs: Record<string, unknown> }).inputs
    expect(sampler.denoise).toBe(1)
  })
})
