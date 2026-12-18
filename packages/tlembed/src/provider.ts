// packages/tlembed/src/provider.ts
//
// 把 Python 侧车（Sidecar）包成本地嵌入服务的推理后端。
//
// 职责边界（很重要）：
//   - 本类**只**负责「文本 → 向量（Float32Array）」与状态上报；HTTP 协议在
//     http-server.ts，索引、重嵌与检索策略由调用方（dsh-prime-memory）自己管理。
//   - `embed()` 失败会抛异常：HTTP 层把它翻译成 503 / 502，绝不静默返回空数组。
//   - modelId 与 dim 取自磁盘上的 manifest（不是等握手才拿到）：HTTP 的 model 校验与
//     dimensions 回显从第一刻起就要有确定身份，调用方建的索引维度也依赖它保持稳定。
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DEFAULT_DIM } from './config.js'
import type { Sidecar, SidecarStatus } from './sidecar.js'

/** 模型目录里的 manifest.json（T0 下载脚本写的；字段缺失全部按兜底处理）。 */
export interface ModelManifest {
  model_id?: string
  dim?: number
  pooling?: string
  quantization?: string
  source?: string
}

export function readModelManifest(modelDir: string): ModelManifest | undefined {
  const file = path.join(modelDir, 'manifest.json')
  if (!existsSync(file)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    return typeof parsed === 'object' && parsed !== null ? (parsed as ModelManifest) : undefined
  } catch {
    // manifest 坏了不影响启动，只用兜底值
    return undefined
  }
}

/**
 * 模型身份（modelId + dim）：优先 manifest 的 model_id / dim，缺失时用目录名与 512 兜底。
 * 空白 model_id 视为缺失；dim 只接受正数，取整后使用。
 */
export function resolveModelIdentity(modelDir: string): { modelId: string; dim: number } {
  const manifest = readModelManifest(modelDir)
  const fromManifest = typeof manifest?.model_id === 'string' ? manifest.model_id.trim() : ''
  const dim = typeof manifest?.dim === 'number' && manifest.dim > 0 ? Math.trunc(manifest.dim) : DEFAULT_DIM
  return { modelId: fromManifest === '' ? path.basename(modelDir) || 'unknown-model' : fromManifest, dim }
}

/** 提供方状态词汇（与侧车进程状态同构，保留独立的导出给工具与单测使用）。 */
export type ProviderState = 'stopped' | 'starting' | 'ready' | 'degraded' | 'missing-model' | 'failed'

export interface ProviderStatus {
  state: ProviderState
  detail?: string
  modelId: string
  dim: number
  pid?: number
  restarts: number
  lastOkAt?: number
}

/** 嵌入提供方契约：批量文本进、等长向量出。 */
export interface EmbeddingProvider {
  readonly id: string
  readonly modelId: string
  readonly dim: number
  status(): ProviderStatus
  embed(texts: string[]): Promise<Float32Array[]>
}

/** 侧车状态 → 提供方状态（两套词汇：前者是进程事实，后者是调用方看到的可用性）。 */
export function toProviderState(status: SidecarStatus): ProviderState {
  switch (status.state) {
    case 'ready':
      return 'ready'
    case 'starting':
      return 'starting'
    case 'missing-model':
      return 'missing-model'
    case 'degraded':
      return 'degraded'
    case 'failed':
      return 'failed'
    default:
      return 'stopped'
  }
}

export class SidecarProvider implements EmbeddingProvider {
  readonly id = 'tlembed-sidecar'

  constructor(
    private readonly sidecar: Sidecar,
    readonly modelId: string,
    readonly dim: number,
  ) {}

  /** 侧车的原始状态（工具与设置面板要看到 pid/port/restarts 这些进程事实）。 */
  sidecarStatus(): SidecarStatus {
    return this.sidecar.status()
  }

  status(): ProviderStatus {
    const raw = this.sidecar.status()
    return {
      state: toProviderState(raw),
      ...(raw.detail === undefined ? {} : { detail: raw.detail }),
      modelId: this.modelId,
      dim: this.dim,
      ...(raw.pid === undefined ? {} : { pid: raw.pid }),
      restarts: raw.restarts,
      ...(raw.lastEmbedAt === undefined ? {} : { lastOkAt: raw.lastEmbedAt }),
    }
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    const vectors = await this.sidecar.embed(texts)
    for (const vector of vectors) {
      if (vector.length !== this.dim) {
        throw new Error(`tlembed: 向量维度 ${vector.length} 与声明的 ${this.dim} 不一致，拒绝返回非法向量`)
      }
    }
    return vectors
  }

  async warmup(): Promise<boolean> {
    return this.sidecar.ensure()
  }

  async restart(): Promise<boolean> {
    return this.sidecar.restart()
  }

  async stop(): Promise<void> {
    await this.sidecar.stop()
  }
}
