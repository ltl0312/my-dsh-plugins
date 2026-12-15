// packages/tlmemory/src/vector-provider.ts
// 向量通道的**提供方插槽**：tlmemory 只认识这个接口，不认识侧车、Python、ONNX。
//
// 为什么要这一层（而不是 tlmemory 直接依赖 dsh-plugin-tlembed）：
//   1. 依赖方向必须是「插件 → 宿主插件」，反向依赖会让 tlmemory 在没装 tlembed
//      时整包加载失败 —— 而 tlmemory 是记忆主链，不能为可选增强付出可用性代价；
//   2. 关掉 tlembed 必须**行为不变**地回到今天的 FTS（计划书硬约束），
//      槽位为空时召回路径根本不会进入融合分支，不存在「半开」状态。
//
// 约定：提供方在 apply 时 register、dispose 时 unregister。槽位存在 globalThis 上，
// 因为两个插件各自被独立加载（不同模块图），不能靠 import 共享单例。
import type { SearchResult } from './types.js'

/** 通道模式：off/fts 都等于「今天的 tlmemory」，vec/hybrid 才需要提供方 */
export type ChannelMode = 'off' | 'fts' | 'vec' | 'hybrid'

export type ProviderState = 'ready' | 'starting' | 'degraded' | 'missing-model' | 'stopped' | 'failed'

export interface ProviderStatus {
  state: ProviderState
  /** 不可用原因（人类可读，直接进 tlembed_status 与设置面板） */
  detail?: string
  modelId?: string
  dim?: number
  pid?: number
  /** 侧车自启动以来被自动重启的次数 */
  restarts?: number
  /** 最近一次成功请求的时间戳 */
  lastOkAt?: number
}

export interface EmbeddingProvider {
  /** 提供方标识，写进 node_vec.model_id 的前缀语义里（如 'tlembed'） */
  readonly id: string
  /** 模型标识，直接落 node_vec.model_id（换模型即视为全量失效） */
  readonly modelId: string
  /** 向量维度（0 = 尚未成功加载模型） */
  readonly dim: number
  status(): ProviderStatus
  embed(texts: string[]): Promise<Float32Array[]>
}

export interface ProviderRegistration {
  provider: EmbeddingProvider
  /** 提供方希望的通道模式；tlmemory 每次召回都会重读，切开关无需重启 */
  mode: ChannelMode
  /** 向量通道取前 N 名进融合 */
  topK: number
  /** 余弦下限：低于它的向量命中直接丢弃（防语义噪声注入系统提示词） */
  minScore: number
}

/** 槽位键：Symbol.for 保证跨模块图取到同一个 globalThis 属性 */
const SLOT_KEY = Symbol.for('dsh.tlembed.vector-provider.v1')

type Slot = {
  registration: ProviderRegistration | null
  /**
   * 「重建索引」入口也挂在同一个槽位上。
   *
   * 为什么不能只导出模块函数：tlembed 与本包在宿主里可能是两个模块实例，甚至
   * 根本解析不到本包（两个插件各自在自己的 node_modules 下）。那种情况下
   * `import { requestReindex } from 'dsh-plugin-tlmemory'` 拿到的是 undefined，
   * 设置面板上的按钮就成了静默失效。槽位挂在 globalThis 上只有一处，把入口
   * 放上去，两条路径调到的是同一份实现，也就没有「装了但点了没反应」。
   */
  reindex?: (force?: boolean) => Promise<string>
}

function slot(): Slot {
  const host = globalThis as unknown as Record<symbol, Slot | undefined>
  let existing = host[SLOT_KEY]
  if (!existing) {
    existing = { registration: null }
    host[SLOT_KEY] = existing
  }
  return existing
}

/** 提供方注册（tlembed apply 时调用）；同一时刻只允许一个提供方 */
export function registerProvider(registration: ProviderRegistration): () => void {
  const current = slot()
  current.registration = registration
  return () => {
    // 只清自己：先注册后卸载的顺序错位时，不能把别人的注册抹掉
    if (current.registration === registration) current.registration = null
  }
}

/** 取当前注册（无提供方 = null，召回走纯 FTS） */
export function getProvider(): ProviderRegistration | null {
  return slot().registration
}

/** 便捷读取：提供方存在且真的可用时才返回，否则 null */
export function getReadyProvider(): ProviderRegistration | null {
  const registration = getProvider()
  if (!registration) return null
  return registration.provider.status().state === 'ready' ? registration : null
}

/** 供测试与 disarm 使用 */
export function clearProvider(): void {
  slot().registration = null
}

/**
 * 把「重建索引」入口挂到槽位上（apply 时填、dispose 时撤）。
 * 与 `requestReindex()` 是同一份实现的两条入口，详见 `Slot.reindex` 的注释。
 */
export function setReindexHandler(
  handler: ((force?: boolean) => Promise<string>) | undefined,
): void {
  slot().reindex = handler
}

/**
 * 索引重建后的失效通知。
 *
 * `VectorChannel` 会把 int8 行缓存 60 秒；重建索引之后如果不清缓存，接下来
 * 一分钟内召回仍在用旧向量 —— 表现为「重建成功但效果没变」，是最难排查的一类
 * 假成功。工具层重建完必须调 `notifyVectorIndexRebuilt()`，而不是依赖 TTL 自然过期。
 */
const rebuildListeners = new Set<() => void>()

export function onVectorIndexRebuilt(listener: () => void): () => void {
  rebuildListeners.add(listener)
  return () => {
    rebuildListeners.delete(listener)
  }
}

export function notifyVectorIndexRebuilt(): void {
  for (const listener of rebuildListeners) {
    try {
      listener()
    } catch {
      /* 单个监听器抛错不应影响其余监听器，更不能让重建工具报失败 */
    }
  }
}

/** 召回结果的通道标记（对外形状只多这一个字段） */
export type RecallChannel = 'fts' | 'vec' | 'both'

export interface HybridRecallResult extends SearchResult {
  channel?: RecallChannel
}
