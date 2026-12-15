// packages/tlembed/src/provider.ts
//
// 把 `Sidecar` 包成 tlmemory 认识的「向量提供方」（EmbeddingProvider）。
//
// 职责边界（很重要）：
//   - 本类**只**负责「文本 → 向量」与状态上报，召回逻辑、RRF 融合、分区过滤全部在
//     tlmemory 侧（recall.ts / vector-channel.ts），本包不碰。
//   - `embed()` 失败会抛异常：tlmemory 的 VectorChannel 捕获后回退 FTS。
//     这里不做任何「静默返回空数组」的兜底——空数组会被当成「向量通道可用但没命中」，
//     那才是真正的静默失败。
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DEFAULT_DIM } from './config.js'
import type { Sidecar, SidecarStatus } from './sidecar.js'
import type { EmbeddingProvider, ProviderState, ProviderStatus } from './slot.js'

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
    // manifest 坏了不影响召回，只用兜底值
    return undefined
  }
}

/**
 * 模型身份（modelId + dim）。
 *
 * 为什么必须在**启动侧车之前**就定下来：tlmemory 用 `modelId` 参与 `content_hash`
 * 的计算（`contentHashOf(text, modelId)`），身份一变整张 node_vec 就该重建。若等
 * 握手才拿到，注册那一刻填的值和入库时用的值可能不是同一个，索引会静默错位。
 * 因此身份取自磁盘上的 manifest，而不是运行期握手。
 */
export function resolveModelIdentity(modelDir: string): { modelId: string; dim: number } {
  const manifest = readModelManifest(modelDir)
  const fromManifest = typeof manifest?.model_id === 'string' ? manifest.model_id.trim() : ''
  const dim = typeof manifest?.dim === 'number' && manifest.dim > 0 ? Math.trunc(manifest.dim) : DEFAULT_DIM
  return { modelId: fromManifest === '' ? path.basename(modelDir) || 'unknown-model' : fromManifest, dim }
}

/** 侧车状态 → 提供方状态（两套词汇：前者是进程事实，后者是 tlmemory 的契约）。 */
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
        throw new Error(`tlembed: 向量维度 ${vector.length} 与声明的 ${this.dim} 不一致，拒绝写入索引`)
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
