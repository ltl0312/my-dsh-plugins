// packages/tlmemory/src/core/pipeline/llm-client.ts
// Resilient multi-route LLM client with per-route full timeout, reasoningEffort max_tokens x4 scaling,
// 0-char & degenerate repetition failover, token_cost accounting, and safe JSON payload extraction.
// Hard constraint: zero cordis / dsh-* / schemastery imports; never log or echo API keys.

import type { MemoryDB } from '../db.js'
import { redactSecrets } from '../lifecycle/redact.js'
import type { DistillRoute } from '../types.js'

export const DEFAULT_ROUTE_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_TOKENS = 8_192
const HIGH_REASONING_EFFORTS = new Set(['high', 'xhigh', 'max'])

export type LlmLayer = 'l1' | 'l2' | 'l3' | 'reflect' | 'compact' | 'consolidate' | (string & {})
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | (string & {})

export interface PipelineLogger {
  info?(msg: string, ...args: unknown[]): void
  warn?(msg: string, ...args: unknown[]): void
  error?(msg: string, ...args: unknown[]): void
}

export interface LlmRouteConfig extends DistillRoute {
  reasoningEffort?: ReasoningEffort
  costPer1kInputUsd?: number
  costPer1kOutputUsd?: number
  headers?: Record<string, string>
}

export interface LlmRequest {
  layer: LlmLayer
  system: string
  prompt: string
  maxTokens?: number
  temperature?: number
  timeoutMs?: number
  reasoningEffort?: ReasoningEffort
  bankId?: string
  harness?: string
  signal?: AbortSignal
}

export interface LlmUsage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd?: number
}

export interface LlmResponse {
  text: string
  provider?: string
  model?: string
  usage?: LlmUsage
  attempts: number
  routeKind?: string
}

export type HostLlmCallback = (req: {
  layer: LlmLayer
  system: string
  prompt: string
  maxTokens: number
  temperature?: number
  reasoningEffort?: ReasoningEffort
  signal: AbortSignal
  route: LlmRouteConfig
}) => Promise<string | { text: string; usage?: Partial<LlmUsage>; provider?: string; model?: string }>

export interface LlmClientOptions {
  db?: MemoryDB | null
  layerRoutes?: Record<string, LlmRouteConfig | LlmRouteConfig[] | undefined>
  distillChain?: LlmRouteConfig[]
  hostLlmCallback?: HostLlmCallback | null
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  logger?: PipelineLogger
  defaultTimeoutMs?: number
  defaultMaxTokens?: number
}

/** Multiplies output token budget by 4 when `reasoningEffort` is `'high' | 'xhigh' | 'max'`. */
export function computeEffectiveMaxTokens(baseMaxTokens: number, reasoningEffort?: string): number {
  const base = Math.max(1, Math.trunc(Number.isFinite(baseMaxTokens) ? baseMaxTokens : DEFAULT_MAX_TOKENS))
  const effort = String(reasoningEffort ?? '').trim().toLowerCase()
  return HIGH_REASONING_EFFORTS.has(effort) ? base * 4 : base
}

/** Sanitizes an error message so secret patterns and explicit API key literals never leak. */
export function sanitizeErrorMessage(raw: unknown, secret?: string): string {
  let msg = raw instanceof Error ? raw.message : String(raw ?? 'unknown error')
  if (secret && secret.length > 0) {
    msg = msg.split(secret).join('[REDACTED:API_KEY]')
  }
  return redactSecrets(msg).text.slice(0, 400)
}

function hasConsecutiveCharRun(text: string, minRun: number): boolean {
  let run = 1
  for (let i = 1; i < text.length; i++) {
    const ch = text[i]!
    if (ch === text[i - 1]) {
      if (ch === '-' || ch === '=' || ch === '_' || ch === '*' || ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') {
        run = 1
        continue
      }
      run += 1
      if (run >= minRun) return true
    } else {
      run = 1
    }
  }
  return false
}

function hasRepeatedPeriod(compact: string): boolean {
  const len = compact.length
  if (len < 48) return false
  const maxPeriod = Math.min(60, Math.floor(len / 4))
  const anchors = [0, Math.floor(len * 0.25), Math.floor(len * 0.5)]
  for (const start of anchors) {
    for (let period = 1; period <= maxPeriod; period++) {
      if (start + period * 4 > len) break
      const unit = compact.slice(start, start + period)
      let reps = 1
      let pos = start + period
      while (pos + period <= len && compact.slice(pos, pos + period) === unit) {
        reps += 1
        pos += period
      }
      const covered = reps * period
      if ((period === 1 && reps >= 40) || (reps >= 6 && covered >= 48) || (reps >= 4 && covered >= len * 0.6)) {
        return true
      }
    }
  }
  return false
}

const JSON_STRUCTURAL_LINE_RE = /^[\[\]{},]+$/
const JSON_BOILERPLATE_KV_LINE_RE =
  /^"[A-Za-z0-9_-]+"\s*:\s*(?:"[A-Za-z0-9_.:/-]{0,32}"|-?\d+(?:\.\d+)?|true|false|null)\s*,?$/

function isBoilerplateJsonLine(line: string): boolean {
  return JSON_STRUCTURAL_LINE_RE.test(line) || JSON_BOILERPLATE_KV_LINE_RE.test(line)
}

/**
 * Detects degenerate decoder repetition loops in LLM output without risking regex backtracking
 * or falsely flagging pretty-printed JSON that shares schema keys/enum values across items.
 */
export function isDegenerateRepetition(raw: string): boolean {
  const text = String(raw ?? '').trim()
  if (text.length < 32) return false
  if (hasConsecutiveCharRun(text, 40)) return true

  const words = text.split(/\s+/).filter(Boolean)
  if (words.length >= 16) {
    let run = 1
    for (let i = 1; i < words.length; i++) {
      if (words[i] === words[i - 1]) {
        run += 1
        if (run >= 10) return true
      } else {
        run = 1
      }
    }
    if (words.length >= 20) {
      const distinct = new Set(words).size
      if (distinct / words.length < 0.25) return true
    }
  }

  const substantiveLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 6 && !isBoilerplateJsonLine(line))

  if (substantiveLines.length >= 5) {
    let run = 1
    const counts = new Map<string, number>()
    for (let i = 0; i < substantiveLines.length; i++) {
      const line = substantiveLines[i]!
      counts.set(line, (counts.get(line) ?? 0) + 1)
      if (i > 0 && line === substantiveLines[i - 1]) {
        run += 1
        if (run >= 5) return true
      } else {
        run = 1
      }
    }

    const totalCompactLen = Math.max(1, text.replace(/\s+/g, '').length)
    for (const [line, count] of counts) {
      if (count >= 5 && line.length >= 20 && (line.replace(/\s+/g, '').length * count) / totalCompactLen >= 0.4) {
        return true
      }
    }
    if (substantiveLines.length >= 8 && counts.size / substantiveLines.length < 0.3) return true
  }

  const compact = text.replace(/\s+/g, '')
  return hasRepeatedPeriod(compact)
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim()
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(trimmed)
  if (fence && fence[1]) return fence[1].trim()
  if (trimmed.startsWith('```')) {
    return trimmed.replace(/^```(?:json|JSON)?\s*/, '').replace(/```\s*$/, '').trim()
  }
  return trimmed
}

function scanBalanced(text: string, start: number): { complete: boolean; end: number } {
  const stack: string[] = []
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      stack.push('}')
    } else if (ch === '[') {
      stack.push(']')
    } else if (ch === '}' || ch === ']') {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) {
        return { complete: false, end: i }
      }
      stack.pop()
      if (stack.length === 0) return { complete: true, end: i }
    }
  }
  return { complete: false, end: text.length - 1 }
}

/**
 * Extracts a JSON object or array payload from fenced or prose-wrapped LLM output.
 * Self-contained replacement for `src/extractor.ts`'s `extractJsonPayload` (zero cordis imports).
 */
export function extractJsonPayload(raw: string): string {
  const text = stripCodeFence(String(raw ?? ''))
  if (!text) return ''

  const starts: number[] = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '{' || ch === '[') starts.push(i)
  }
  if (starts.length === 0) return text

  let firstArray: string | null = null
  for (const start of starts) {
    const scan = scanBalanced(text, start)
    if (!scan.complete) continue
    const slice = text.slice(start, scan.end + 1).trim()
    try {
      JSON.parse(slice)
      if (slice.startsWith('{')) return slice
      if (!firstArray) firstArray = slice
    } catch {
      /* keep scanning later candidates */
    }
  }
  return firstArray ?? text
}

function normalizeCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/chat/completions')) return trimmed
  return `${trimmed}/chat/completions`
}

function routeKey(route: LlmRouteConfig): string {
  return `${route.kind}|${route.provider ?? ''}|${route.model ?? ''}|${route.baseUrl ?? ''}`
}

function isCallerAbort(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function estimateUsage(req: LlmRequest, text: string, raw?: Partial<LlmUsage>): LlmUsage {
  const inputTokens =
    raw?.inputTokens !== undefined && Number.isFinite(raw.inputTokens)
      ? Math.max(0, Math.trunc(raw.inputTokens))
      : Math.ceil((req.system.length + req.prompt.length) / 4)
  const outputTokens =
    raw?.outputTokens !== undefined && Number.isFinite(raw.outputTokens)
      ? Math.max(0, Math.trunc(raw.outputTokens))
      : Math.ceil(text.length / 4)
  const totalTokens =
    raw?.totalTokens !== undefined && Number.isFinite(raw.totalTokens)
      ? Math.max(0, Math.trunc(raw.totalTokens))
      : inputTokens + outputTokens
  const costUsd = raw?.costUsd !== undefined && Number.isFinite(raw.costUsd) ? Math.max(0, raw.costUsd) : 0
  return { inputTokens, outputTokens, totalTokens, costUsd }
}

function computeCostUsd(usage: LlmUsage, route: LlmRouteConfig): number {
  if (usage.costUsd && usage.costUsd > 0) return usage.costUsd
  const inRate = route.costPer1kInputUsd ?? 0
  const outRate = route.costPer1kOutputUsd ?? 0
  if (inRate <= 0 && outRate <= 0) return 0
  return (usage.inputTokens / 1000) * inRate + (usage.outputTokens / 1000) * outRate
}

export class LlmClient {
  private readonly db: MemoryDB | null
  private readonly layerRoutes: Record<string, LlmRouteConfig | LlmRouteConfig[] | undefined>
  private readonly distillChain: LlmRouteConfig[]
  private readonly hostLlmCallback: HostLlmCallback | null
  private readonly fetchImpl: typeof fetch
  private readonly env: NodeJS.ProcessEnv
  private readonly logger?: PipelineLogger
  private readonly defaultTimeoutMs: number
  private readonly defaultMaxTokens: number

  constructor(opts: LlmClientOptions = {}) {
    this.db = opts.db ?? null
    this.layerRoutes = opts.layerRoutes ?? {}
    this.distillChain = Array.isArray(opts.distillChain) ? opts.distillChain.slice() : []
    this.hostLlmCallback = opts.hostLlmCallback ?? null
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch
    this.env = opts.env ?? process.env
    this.logger = opts.logger
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_ROUTE_TIMEOUT_MS
    this.defaultMaxTokens = opts.defaultMaxTokens ?? DEFAULT_MAX_TOKENS
  }

  private resolveRoutes(layer: LlmLayer): LlmRouteConfig[] {
    const out: LlmRouteConfig[] = []
    const seen = new Set<string>()
    const add = (route: LlmRouteConfig | undefined): void => {
      if (!route || route.kind === 'disabled') return
      const key = routeKey(route)
      if (seen.has(key)) return
      seen.add(key)
      out.push(route)
    }

    const layerEntry = this.layerRoutes[layer]
    if (Array.isArray(layerEntry)) {
      for (const r of layerEntry) add(r)
    } else if (layerEntry) {
      add(layerEntry)
    }
    for (const r of this.distillChain) add(r)
    return out
  }

  private resolveApiKey(route: LlmRouteConfig): string | undefined {
    if (typeof route.apiKey === 'string' && route.apiKey.trim()) return route.apiKey.trim()
    if (typeof route.apiKeyEnv === 'string' && route.apiKeyEnv.trim()) {
      const fromEnv = this.env[route.apiKeyEnv.trim()]
      if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
    }
    return undefined
  }

  private async callRoute(
    route: LlmRouteConfig,
    req: LlmRequest,
    effectiveMaxTokens: number,
    effectiveEffort: ReasoningEffort | undefined,
    signal: AbortSignal,
  ): Promise<{ text: string; usage?: Partial<LlmUsage>; provider?: string; model?: string }> {
    if (route.kind === 'dsh') {
      if (!this.hostLlmCallback) {
        throw new Error('hostLlmCallback is not configured for dsh route')
      }
      const res = await this.hostLlmCallback({
        layer: req.layer,
        system: req.system,
        prompt: req.prompt,
        maxTokens: effectiveMaxTokens,
        temperature: req.temperature ?? route.temperature,
        reasoningEffort: effectiveEffort,
        signal,
        route,
      })
      if (typeof res === 'string') return { text: res, provider: route.provider, model: route.model }
      return {
        text: String(res?.text ?? ''),
        usage: res?.usage,
        provider: res?.provider ?? route.provider,
        model: res?.model ?? route.model,
      }
    }

    if (route.kind === 'openai-compat') {
      if (!route.baseUrl) throw new Error('Missing baseUrl for openai-compat route')
      const apiKey = this.resolveApiKey(route)
      const url = normalizeCompletionsUrl(route.baseUrl)
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...(route.headers ?? {}),
      }
      if (apiKey) headers.authorization = `Bearer ${apiKey}`

      const payload: Record<string, unknown> = {
        model: route.model,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.prompt },
        ],
        max_tokens: effectiveMaxTokens,
        temperature: req.temperature ?? route.temperature ?? 0.1,
      }
      if (effectiveEffort) payload.reasoning_effort = effectiveEffort

      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
      })

      if (!response.ok) {
        let detail = ''
        try {
          detail = sanitizeErrorMessage(await response.text(), apiKey)
        } catch {
          /* ignore body read error */
        }
        throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
      }

      const data = (await response.json()) as {
        model?: string
        choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
      }
      const rawContent = data?.choices?.[0]?.message?.content
      const text = Array.isArray(rawContent)
        ? rawContent.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
        : typeof rawContent === 'string'
          ? rawContent
          : ''

      const usage: Partial<LlmUsage> | undefined = data?.usage
        ? {
            inputTokens: data.usage.prompt_tokens,
            outputTokens: data.usage.completion_tokens,
            totalTokens: data.usage.total_tokens,
          }
        : undefined
      return { text, usage, provider: route.provider, model: data?.model ?? route.model }
    }

    throw new Error(`Unsupported LLM route kind: ${String(route.kind)}`)
  }

  private recordCost(req: LlmRequest, route: LlmRouteConfig, usage: LlmUsage, model?: string, provider?: string): void {
    if (!this.db) return
    try {
      this.db.recordTokenCost({
        kind: req.layer,
        model: model ?? route.model ?? null,
        provider: provider ?? route.provider ?? route.kind,
        harness: req.harness ?? null,
        bankId: req.bankId ?? null,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        costUsd: computeCostUsd(usage, route),
      })
    } catch (err) {
      this.logger?.warn?.(`[tlmemory] failed to record token_cost: ${sanitizeErrorMessage(err)}`)
    }
  }

  public async complete(req: LlmRequest): Promise<LlmResponse> {
    const routes = this.resolveRoutes(req.layer)
    if (routes.length === 0) {
      throw new Error(`No enabled LLM routes configured for layer '${req.layer}'`)
    }

    const failureReasons: string[] = []
    let attempts = 0

    for (const route of routes) {
      if (isCallerAbort(req.signal)) {
        throw new DOMException('LLM request aborted by caller', 'AbortError')
      }

      attempts += 1
      const timeoutMs = Math.max(1, Math.trunc(req.timeoutMs ?? route.timeoutMs ?? this.defaultTimeoutMs))
      const effectiveEffort = req.reasoningEffort ?? route.reasoningEffort
      const baseMaxTokens = req.maxTokens ?? route.maxTokens ?? this.defaultMaxTokens
      const effectiveMaxTokens = computeEffectiveMaxTokens(baseMaxTokens, effectiveEffort)
      const apiKey = this.resolveApiKey(route)

      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort(new DOMException(`Route timed out after ${timeoutMs}ms`, 'TimeoutError'))
      }, timeoutMs)

      const onCallerAbort = (): void => {
        controller.abort(req.signal?.reason ?? new DOMException('Aborted', 'AbortError'))
      }
      if (req.signal) {
        req.signal.addEventListener('abort', onCallerAbort, { once: true })
      }

      try {
        const result = await this.callRoute(route, req, effectiveMaxTokens, effectiveEffort, controller.signal)
        const text = String(result.text ?? '')
        if (text.trim().length === 0) {
          throw new Error('empty 0-char output')
        }
        if (isDegenerateRepetition(text)) {
          throw new Error('degenerate repeated output detected')
        }
        const usage = estimateUsage(req, text, result.usage)
        this.recordCost(req, route, usage, result.model, result.provider)
        return {
          text,
          provider: result.provider ?? route.provider ?? route.kind,
          model: result.model ?? route.model,
          usage,
          attempts,
          routeKind: route.kind,
        }
      } catch (err) {
        if (isCallerAbort(req.signal)) {
          throw new DOMException('LLM request aborted by caller', 'AbortError')
        }
        const label = `${route.provider ?? route.kind}/${route.model ?? 'default'}`
        const reason = timedOut ? `timeout after ${timeoutMs}ms` : sanitizeErrorMessage(err, apiKey)
        failureReasons.push(`${label}: ${reason}`)
        this.logger?.warn?.(`[tlmemory] LLM route failed (${req.layer}, ${label}): ${reason}`)
      } finally {
        clearTimeout(timer)
        if (req.signal) {
          req.signal.removeEventListener('abort', onCallerAbort)
        }
      }
    }

    throw new Error(`All LLM routes failed for layer '${req.layer}': ${failureReasons.join('; ')}`)
  }
}
