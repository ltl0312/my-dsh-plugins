// packages/tlmemory/src/core/vector-provider.ts
// HTTP embedding provider targeting tlembed (POST /embeddings) with optional legacy Symbol.for fallback.
// Hard constraint: zero cordis / dsh-* / schemastery imports.

import {
  clearProvider,
  getProvider,
  getReadyProvider,
  notifyVectorIndexRebuilt,
  onVectorIndexRebuilt,
  registerProvider,
  type ChannelMode,
  type EmbeddingProvider,
  type ProviderRegistration,
  type ProviderState,
  type ProviderStatus,
} from '../vector-provider.js'

export {
  clearProvider,
  getProvider,
  getReadyProvider,
  notifyVectorIndexRebuilt,
  onVectorIndexRebuilt,
  registerProvider,
}
export type { ChannelMode, EmbeddingProvider, ProviderRegistration, ProviderState, ProviderStatus }

export const DEFAULT_EMBEDDING_BASE_URL = 'http://127.0.0.1:17890/v1'
export const DEFAULT_EMBEDDING_MODEL = 'bge-small-zh-v1.5'
const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_RECOVER_AFTER_MS = 5_000

export interface HttpEmbeddingProviderConfig {
  baseUrl: string
  model: string
  dimensions?: number
  apiKey?: string
  timeoutMs?: number
  recoverAfterMs?: number
}

interface EmbeddingApiItem {
  index?: number
  embedding?: unknown
}

interface EmbeddingApiResponse {
  data?: unknown
}

/**
 * Creates an OpenAI-compatible HTTP `EmbeddingProvider` for `tlembed`
 * (`POST ${baseUrl}/embeddings`). Authorization header is omitted unless `apiKey` is provided.
 */
export function createHttpEmbeddingProvider(cfg: HttpEmbeddingProviderConfig): EmbeddingProvider {
  const baseUrl = String(cfg.baseUrl || DEFAULT_EMBEDDING_BASE_URL).trim().replace(/\/+$/, '')
  const modelId = String(cfg.model || DEFAULT_EMBEDDING_MODEL).trim()
  const expectedDim =
    typeof cfg.dimensions === 'number' && Number.isFinite(cfg.dimensions) && cfg.dimensions > 0
      ? Math.trunc(cfg.dimensions)
      : undefined
  const apiKey = typeof cfg.apiKey === 'string' && cfg.apiKey.trim() ? cfg.apiKey.trim() : undefined
  const timeoutMs =
    typeof cfg.timeoutMs === 'number' && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0
      ? cfg.timeoutMs
      : DEFAULT_TIMEOUT_MS
  const recoverAfterMs =
    typeof cfg.recoverAfterMs === 'number' && Number.isFinite(cfg.recoverAfterMs) && cfg.recoverAfterMs >= 0
      ? cfg.recoverAfterMs
      : DEFAULT_RECOVER_AFTER_MS

  let currentDim = expectedDim ?? 0
  let state: ProviderState = 'ready'
  let detail: string | undefined
  let lastOkAt: number | undefined
  let lastFailedAt = 0

  const markDegraded = (reason: string): void => {
    state = 'degraded'
    detail = reason
    lastFailedAt = Date.now()
  }

  return {
    id: 'tlembed-http',
    modelId,
    get dim(): number {
      return currentDim
    },
    status(): ProviderStatus {
      if (state === 'degraded' && Date.now() - lastFailedAt >= recoverAfterMs) {
        state = 'ready'
      }
      return {
        state,
        detail,
        modelId,
        dim: currentDim,
        lastOkAt,
      }
    },
    async embed(texts: string[]): Promise<Float32Array[]> {
      if (texts.length === 0) return []
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        }
        if (apiKey) {
          headers.Authorization = `Bearer ${apiKey}`
        }
        const payload: Record<string, unknown> = {
          model: modelId,
          input: texts,
        }
        if (expectedDim !== undefined) {
          payload.dimensions = expectedDim
        }

        const res = await fetch(`${baseUrl}/embeddings`, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
        })
        if (!res.ok) {
          const msg = `embedding HTTP ${res.status}`
          markDegraded(msg)
          throw new Error(msg)
        }

        const json = (await res.json()) as EmbeddingApiResponse
        if (!Array.isArray(json.data) || json.data.length !== texts.length) {
          const msg = `embedding response count mismatch: expected ${texts.length}`
          markDegraded(msg)
          throw new Error(msg)
        }

        const items = [...(json.data as EmbeddingApiItem[])]
        items.sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0))

        const vectors: Float32Array[] = []
        for (const item of items) {
          if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
            const msg = 'embedding vector is empty or invalid'
            markDegraded(msg)
            throw new Error(msg)
          }
          const vec = Float32Array.from(item.embedding, (v) => Number(v))
          if (expectedDim !== undefined && vec.length !== expectedDim) {
            const msg = `embedding dim mismatch: expected ${expectedDim}, got ${vec.length}`
            markDegraded(msg)
            throw new Error(msg)
          }
          if (vectors.length > 0 && vec.length !== vectors[0].length) {
            const msg = `embedding dim mismatch within batch: expected ${vectors[0].length}, got ${vec.length}`
            markDegraded(msg)
            throw new Error(msg)
          }
          vectors.push(vec)
        }

        currentDim = vectors[0].length
        state = 'ready'
        detail = undefined
        lastOkAt = Date.now()
        return vectors
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (state !== 'degraded' || !detail) {
          markDegraded(message)
        }
        throw err instanceof Error ? err : new Error(message)
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/**
 * Resolves an embedding provider from explicit HTTP config, falling back to the legacy
 * globalThis `Symbol.for('dsh.tlembed.vector-provider.v1')` slot when registered and ready.
 */
export function resolveEmbeddingProvider(
  cfg?: Partial<HttpEmbeddingProviderConfig> & { enabled?: boolean },
): EmbeddingProvider | null {
  if (cfg?.enabled === false) return null
  if (cfg?.baseUrl || cfg?.model) {
    return createHttpEmbeddingProvider({
      baseUrl: cfg.baseUrl ?? DEFAULT_EMBEDDING_BASE_URL,
      model: cfg.model ?? DEFAULT_EMBEDDING_MODEL,
      dimensions: cfg.dimensions,
      apiKey: cfg.apiKey,
      timeoutMs: cfg.timeoutMs,
      recoverAfterMs: cfg.recoverAfterMs,
    })
  }
  return getReadyProvider()?.provider ?? null
}
