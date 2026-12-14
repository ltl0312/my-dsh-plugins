// packages/tlcomfyui/src/providers.ts
//
// 「API 生图」的提供商发现层：把 DSH profile 里已经登记过的所有模型商
// （providers: 段，含 apiKeyEnv + baseURL）解析出来，供画布切换。
//
// 为什么不走宿主的 ctx.llm.listProviders()：
//   LlmRuntime.listProviders() 返回的是 adapter 注册时声明的 provider 副本，
//   里面不含 baseURL / apiKeyEnv（密钥与网关地址属于 profile 配置，不进 llm 服务）。
//   而 /images/generations 需要这两样，所以这里直接读 profile 的 cordis.patch.yml。
//
// 只读、不写、不打印任何密钥（日志里只出现 provider id 与 env 变量名）。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface ProviderEntry {
  /** profile 里的 provider 键，例如 gpt-image / gpt / gemini */
  id: string
  label: string
  baseUrl: string
  keyEnv: string
  /** profile 里显式声明的模型 id（可能含文本模型，仅作提示） */
  declaredModels: string[]
  /** 声明来源文件，便于排查 */
  source: string
}

/**
 * 网关对 `size` 的承认模式，实测得来（见 api-engine.ts 的 sizeMode 说明）：
 *   free —— 传什么尺寸就回什么尺寸（只受长边硬边界约束）
 *   trio —— 只承认 OpenAI 三档（1024×1024 / 1024×1536 / 1536×1024），
 *           其余尺寸被网关**静默夹成 1254×1254**，画幅也一起丢
 *   unknown —— 没实测过，按 free 发，出图后由 canvas 记录纠正
 */
export type SizeMode = 'free' | 'trio' | 'unknown'

export interface ProviderModel {
  id: string
  label: string
  /** 该模型已知的单图上限描述，例如「已验证 7680×4320」 */
  capText: string
  /** 长边上限（像素）；未知时为 undefined */
  maxEdge?: number
  /** 是否值得一试点 8K 档 */
  supports8k: boolean
  /** 尺寸承认模式：trio 时前端必须提示「出不了你要的像素」 */
  sizeMode: SizeMode
}

/**
 * 已知尺寸能力的种子表：全部来自本项目实测，未列出的模型标「未知」。
 *
 * 2026-12-14 复测口径（gpt-image 提供商 https://media.a6api.net）：
 *   2.5-sunburst / 2.5-flare：请求 2160×3840、1152×2048、1536×2688 全部回 1254×1254；
 *     只有 1024×1024 / 1024×1536 / 1536×1024 原样返回 → 判定 trio
 *   2.6-sunburst / 2.6-flare：2160×3840、1152×2048 原样返回 → 判定 free
 * 结论：**同族大版本之间也不能互相继承能力**，旧种子里 2.5-sunburst 的
 * 「7680×4320 成功（68s）」是 2026-12-06 的路由行为，现在已被网关收回。
 */
export const MODEL_CAP_SEEDS: Array<{ prefix: string; maxEdge?: number; capText: string; sizeMode?: SizeMode }> = [
  { prefix: 'gpt-image-2.6-sunburst', maxEdge: 3840, sizeMode: 'free', capText: '实测 2160×3840 原样返回' },
  { prefix: 'gpt-image-2.6-flare', maxEdge: 3840, sizeMode: 'free', capText: '实测 2160×3840 / 1152×2048 原样返回' },
  {
    prefix: 'gpt-image-2.5-sunburst',
    maxEdge: 1536,
    sizeMode: 'trio',
    capText: '仅 1024×1024 / 1024×1536 / 1536×1024（余者被夹成 1254×1254）',
  },
  {
    prefix: 'gpt-image-2.5-flare',
    maxEdge: 1536,
    sizeMode: 'trio',
    capText: '仅 1024×1024 / 1024×1536 / 1536×1024（2160×3840 实测被夹成 1254×1254）',
  },
  { prefix: 'gpt-image-2.5', maxEdge: 1536, sizeMode: 'trio', capText: '未单独实测，按 2.5 系列 trio 处理' },
  { prefix: 'gpt-image-2', maxEdge: 3840, sizeMode: 'unknown', capText: '实测 3840×2160 成功（2026-12-05）' },
  { prefix: 'gpt-image-1', maxEdge: 1792, sizeMode: 'trio', capText: '仅三档合法尺寸，其余回 400' },
  { prefix: 'grok-imagine-image', maxEdge: 2816, sizeMode: 'unknown', capText: '实测上限 2816×1584（4.46MP）' },
  { prefix: 'flux-3-image', maxEdge: 0, sizeMode: 'unknown', capText: '上游拒绝对话式生图（400）' },
]

/** 同族里能出大尺寸的替代型号（2.5 → 2.6），面板与请求层都用它做自动换型。 */
export const FREE_SIZE_SIBLINGS: Record<string, string> = {
  'gpt-image-2.5-sunburst': 'gpt-image-2.6-sunburst',
  'gpt-image-2.5-flare': 'gpt-image-2.6-flare',
}

/** 命中种子表（按前缀从长到短匹配）。 */
export function capForModel(model: string): { maxEdge?: number; capText: string; sizeMode: SizeMode } {
  const ordered = [...MODEL_CAP_SEEDS].sort((a, b) => b.prefix.length - a.prefix.length)
  for (const seed of ordered) {
    if (model.toLowerCase().startsWith(seed.prefix.toLowerCase())) {
      return { maxEdge: seed.maxEdge, capText: seed.capText, sizeMode: seed.sizeMode ?? 'unknown' }
    }
  }
  return { capText: '尺寸能力未知（未实测）', sizeMode: 'unknown' }
}

/** 同族可换的大尺寸型号；没有就返回 null（调用方自己决定是否降级）。 */
export function suggestModel(model: string): string | null {
  const exact = FREE_SIZE_SIBLINGS[model]
  if (exact) return exact
  const seed = capForModel(model)
  if (seed.sizeMode === 'free') return null
  // 兜底：把 2.5 换成 2.6 再试一次（网关同族只有这两个大版本）
  const bumped = model.replace(/-2\.5(?=-|$)/, '-2.6')
  if (bumped !== model) return bumped
  return null
}

const IMAGE_ID_RE = /(gpt-image|dall-?e|imagine|flux|stable-?diffusion|sdxl|seedream|qwen-image|kolors|recraft|ideogram)/i

/** 从模型 id 猜它是不是生图模型（离线兜底，用于没有 supported_endpoint_types 的网关）。 */
export function looksLikeImageModel(id: string): boolean {
  return IMAGE_ID_RE.test(id)
}

interface RawModel {
  id?: unknown
  supported_endpoint_types?: unknown
}

/** 从网关的 /v1/models 响应里挑出生图模型。 */
export function pickImageModels(payload: unknown): string[] {
  const list = (payload as { data?: RawModel[] } | null)?.data
  if (!Array.isArray(list)) return []
  const out: string[] = []
  for (const item of list) {
    const id = typeof item?.id === 'string' ? item.id : ''
    if (!id) continue
    const types = Array.isArray(item.supported_endpoint_types)
      ? item.supported_endpoint_types.map(String)
      : []
    const declared = types.some((t) => /image-(generation|edit|edits)/i.test(t))
    if (declared || (types.length === 0 && looksLikeImageModel(id))) out.push(id)
    else if (declared) out.push(id)
  }
  return out
}

/** 极简 YAML 扫描：只认 profile 里 providers 段的固定形状（key / apiKeyEnv / baseURL / models）。 */
export function parseProvidersYaml(text: string, source: string): ProviderEntry[] {
  const lines = text.split(/\r?\n/)
  const out: ProviderEntry[] = []
  let provIndent = -1
  let current: ProviderEntry | null = null
  let modelIndent = -1

  const indentOf = (line: string) => line.length - line.trimStart().length

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = indentOf(line)

    if (provIndent < 0) {
      if (/^providers:\s*$/.test(trimmed)) provIndent = indent
      continue
    }
    if (indent <= provIndent) {
      // providers 段结束
      if (current) out.push(current)
      current = null
      provIndent = -1
      continue
    }
    if (provIndent >= 0 && indent === provIndent + 2) {
      const m = /^([A-Za-z0-9._-]+):\s*$/.exec(trimmed)
      if (m) {
        if (current) out.push(current)
        current = { id: m[1], label: m[1], baseUrl: '', keyEnv: '', declaredModels: [], source }
        modelIndent = -1
        continue
      }
    }
    if (!current) continue

    // `models:` 后面没有值，kv 正则匹配不到，必须单独认
    if (/^models:\s*$/.test(trimmed)) {
      modelIndent = indent
      continue
    }

    const kv = /^([A-Za-z][A-Za-z0-9_]*):\s*(.+)$/.exec(trimmed)
    if (kv) {
      const key = kv[1]
      const value = kv[2].trim().replace(/^["']|["']$/g, '')
      if (key === 'apiKeyEnv' && !current.keyEnv) current.keyEnv = value
      else if ((key === 'baseURL' || key === 'baseUrl') && !current.baseUrl) current.baseUrl = value
      else if (key === 'displayName' || key === 'name') {
        if (current.label === current.id) current.label = value
      }
      if (key === 'models') modelIndent = indent
      continue
    }
    if (modelIndent >= 0 && indent >= modelIndent + 2) {
      const idm = /^-\s*id:\s*([^\s#]+)/.exec(trimmed)
      if (idm && !current.declaredModels.includes(idm[1])) current.declaredModels.push(idm[1])
    }
  }
  if (current) out.push(current)
  return out
}

/** 找出所有候选 profile 配置文件（同一 provider 只保留首个有 baseURL 的）。 */
export function defaultProviderConfigFiles(homeDir = os.homedir()): string[] {
  const dsh = path.join(homeDir, '.dsh')
  const files: string[] = []
  const profilesDir = path.join(dsh, 'profiles')
  try {
    for (const name of readdirSync(profilesDir)) {
      const file = path.join(profilesDir, name, 'cordis.patch.yml')
      if (existsSync(file) && statSync(file).isFile()) files.push(file)
    }
  } catch {
    /* 没有 profiles 目录就跳过 */
  }
  const root = path.join(dsh, 'cordis.patch.yml')
  if (existsSync(root)) files.push(root)
  return files
}

/** 汇总所有 profile 里登记的 provider（按 id 去重，优先有 baseUrl 的条目）。 */
export function discoverProviders(options?: {
  files?: string[]
  homeDir?: string
}): ProviderEntry[] {
  const files = options?.files ?? defaultProviderConfigFiles(options?.homeDir)
  const byId = new Map<string, ProviderEntry>()
  for (const file of files) {
    let text = ''
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const entry of parseProvidersYaml(text, file)) {
      if (!entry.baseUrl) continue
      const prev = byId.get(entry.id)
      if (!prev || (!prev.baseUrl && entry.baseUrl)) byId.set(entry.id, entry)
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * 尺寸能力缓存：每次真出图后把「模型 × 实际尺寸」记下来，
 * 下次在模型下拉里直接标出「已实测 7680×4320」，不需要再花额度探测。
 * 落盘位置：<outputDir>/.model-caps.json（与图片同目录，便于随仓库迁移）。
 */
export interface CapsFile {
  version: 1
  models: Record<
    string,
    { maxWidth: number; maxHeight: number; seen: string[]; updatedAt: string; sizeMode?: SizeMode }
  >
}

export function readCaps(file: string): CapsFile {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as CapsFile
    if (parsed && parsed.version === 1 && parsed.models) return parsed
  } catch {
    /* 首次运行或文件损坏：从空表开始 */
  }
  return { version: 1, models: {} }
}

export function recordCap(
  file: string,
  model: string,
  width: number,
  height: number,
  write: (file: string, text: string) => void,
  extra?: { sizeMode?: SizeMode },
): CapsFile {
  const caps = readCaps(file)
  const prev = caps.models[model]
  const seenKey = `${width}x${height}`
  const seen = prev ? [...new Set([...prev.seen, seenKey])].slice(-8) : [seenKey]
  caps.models[model] = {
    maxWidth: Math.max(prev?.maxWidth ?? 0, width),
    maxHeight: Math.max(prev?.maxHeight ?? 0, height),
    seen,
    updatedAt: new Date().toISOString(),
    // 学到的 sizeMode 只增不减：一旦实测被夹过，就一直按 trio 对待（网关只会收紧，不会放宽）
    ...(extra?.sizeMode === 'trio' || prev?.sizeMode === 'trio'
      ? { sizeMode: 'trio' as SizeMode }
      : extra?.sizeMode
        ? { sizeMode: extra.sizeMode }
        : prev?.sizeMode
          ? { sizeMode: prev.sizeMode }
          : {}),
  }
  try {
    write(file, `${JSON.stringify(caps, null, 2)}\n`)
  } catch {
    /* 写不了就只在本次进程内生效 */
  }
  return caps
}

/**
 * 尺寸能力：种子表 ⊕ 实测缓存。
 *
 * `sizeMode` 以「实测 > 种子」为准，且 trio 一旦学到就锁死（见 recordCap）；
 * `maxEdge` 在 trio 模式下压到 1536 —— 面板据此把 4K/8K 档标成不可用，
 * 免得用户又选 2160×3840 拿到 1254×1254。
 */
export function capTextFor(
  model: string,
  caps?: CapsFile | null,
): { maxEdge?: number; capText: string; supports8k: boolean; sizeMode: SizeMode } {
  const seed = capForModel(model)
  const learned = caps?.models?.[model]
  const learnedEdge = learned ? Math.max(learned.maxWidth, learned.maxHeight) : 0
  const sizeMode: SizeMode = learned?.sizeMode === 'trio' ? 'trio' : seed.sizeMode
  const naiveEdge = Math.max(seed.maxEdge ?? 0, learnedEdge) || undefined
  const maxEdge = sizeMode === 'trio' ? Math.min(naiveEdge ?? 1536, 1536) : naiveEdge
  let capText = seed.capText
  if (sizeMode === 'trio') {
    capText = seed.sizeMode === 'trio' ? seed.capText : '实测被网关夹成 1254×1254，只认三档尺寸'
  } else if (learned && learnedEdge > 0) {
    capText = `已实测 ${learned.maxWidth}×${learned.maxHeight}`
  }
  if (seed.maxEdge === 0) capText = seed.capText
  return { maxEdge, capText, supports8k: sizeMode !== 'trio' && (maxEdge ?? 0) >= 7680, sizeMode }
}
