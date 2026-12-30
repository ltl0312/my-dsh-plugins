// packages/tlmemory/src/adapters/dsh/index.ts
// DSH v3 adapter: delegates memory operations to the single-instance loopback daemon,
// provides ctx.provide('tlmemory', service), registers dual memory_*/tlmemory_* tools,
// mounts same-origin webServer health + token-injecting proxy routes, and attaches
// agent/session-start, agent/pre-step, and agent/turn-stopping lifecycle hooks.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from 'cordis'
import type { RecallRequest, RecallResponse } from '../../core/recall.js'
import type { ReflectRequest, ReflectResponse } from '../../core/reflect.js'
import type { L1Result } from '../../core/pipeline/l1.js'
import type { MemoryNodeV3, PageRecord } from '../../core/types.js'
import {
  DaemonClient,
  ensureDaemon,
  probeHealth,
  type EnsureDaemonOptions,
} from '../../daemon/client.js'
import {
  Config,
  extractSessionCwd,
  extractSessionId,
  hasDirectApiKey,
  liveConfig,
  loadDshV3Config,
  readHostAuthToken,
  resolveDbPath,
  resolveDshBank,
  resolveDshHomeDir,
} from './config.js'
import {
  createDshLlmBridge,
  registerDshProxyRoutes,
  type DshLlmBridge,
} from './proxy.js'
import { registerDshMemoryTools } from './tools.js'

export { Config }
export const name = 'tlmemory'
export const inject = ['tools', 'llm', 'systemPrompt', 'webServer']

export const RECALL_SOURCE = { kind: 'plugin:memory', form: 'recall' } as const

export interface DshAdapterOptions {
  homeDir?: string
  daemonScript?: string
  ensureDaemonFn?: (opts?: EnsureDaemonOptions) => Promise<{ baseUrl: string; token: string } | null>
  readAuthToken?: () => string | null
  fetchImpl?: typeof fetch
  clientFactory?: (conn: { baseUrl: string; token: string }) => DaemonClient
}

export interface TLMemoryService {
  search(req: RecallRequest): Promise<RecallResponse>
  reflect(req: ReflectRequest): Promise<ReflectResponse | null>
  save(req: Record<string, unknown>): Promise<MemoryNodeV3 | null>
  correct(
    id: string,
    patch: { title?: string; content?: string; path?: string; status?: 'confirmed' | 'pending' },
  ): Promise<MemoryNodeV3 | null>
  delete(id: string): Promise<boolean>
  retain(req: Record<string, unknown>): Promise<L1Result | null>
  import(req: Record<string, unknown>): Promise<Record<string, unknown> | null>
  pages(filter?: Record<string, string | number | boolean | undefined>): Promise<PageRecord[]>
  status(): Promise<Record<string, unknown> | null>
  readonly daemonUrl: string | null
  readonly llmBridge?: DshLlmBridge
}

interface HookInjectPayload {
  role?: string
  content: Array<{ type: 'text'; text: string }>
  prepend: true
  source: typeof RECALL_SOURCE
}

function resolveDefaultDshDaemonScript(): string | undefined {
  const currentDir =
    typeof __dirname !== 'undefined' ? __dirname : path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.join(currentDir, 'daemon.js'),
    path.join(currentDir, 'daemon.cjs'),
    path.resolve(currentDir, '../../daemon/main.js'),
    path.resolve(currentDir, '../../daemon/main.cjs'),
  ]
  return candidates.find((candidate) => fs.existsSync(candidate))
}

function extractMessageText(message: unknown): string {
  if (typeof message === 'string') return message.trim()
  if (!message || typeof message !== 'object') return ''
  const rec = message as Record<string, unknown>
  const content = rec.content ?? rec.text
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block
        if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
          return (block as { text: string }).text
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
      .trim()
  }
  return ''
}

function isRecallMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  const src = (message as { source?: { kind?: unknown; form?: unknown } }).source
  return src?.kind === 'plugin:memory' && src?.form === 'recall'
}

/** True when trailing history already ends with the identical recall block text. */
export function historyEndsWithRecall(history: unknown, recallText: string): boolean {
  const target = recallText.trim()
  if (!target || !Array.isArray(history) || history.length === 0) return false
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i]
    const text = extractMessageText(entry)
    if (i === history.length - 1 && text === target) return true
    if (isRecallMessage(entry)) {
      if (text === target) return true
      continue
    }
    break
  }
  return false
}

function extractPreStepQuery(payload: Record<string, unknown>): string {
  for (const key of ['query', 'prompt', 'userText']) {
    if (typeof payload[key] === 'string' && (payload[key] as string).trim()) {
      return (payload[key] as string).trim()
    }
  }
  const history = Array.isArray(payload.history)
    ? payload.history
    : Array.isArray(payload.messages)
      ? payload.messages
      : []
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i] as Record<string, unknown> | undefined
    if (entry?.role === 'user' && !isRecallMessage(entry)) {
      const text = extractMessageText(entry)
      if (text) return text
    }
  }
  return ''
}

function emptyRecallResponse(): RecallResponse {
  return { text: '', hits: [], pageCount: 0, timedOut: false }
}

function normalizeRetainMessages(raw: unknown): Array<{ role: string; content: string }> {
  if (!Array.isArray(raw)) return []
  const out: Array<{ role: string; content: string }> = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    if (isRecallMessage(rec)) continue
    const role = typeof rec.role === 'string' && rec.role.trim() ? rec.role.trim() : 'user'
    const content = extractMessageText(rec)
    if (content) out.push({ role, content })
  }
  return out
}

export function applyDshAdapter(
  ctx: Context,
  config: Config = {},
  opts: DshAdapterOptions = {},
): () => void {
  const readConfig = liveConfig(ctx, config)
  const homeDir = resolveDshHomeDir(opts.homeDir)
  const v3Cfg = loadDshV3Config(homeDir)
  const ensureFn = opts.ensureDaemonFn ?? ensureDaemon
  const daemonScript = opts.daemonScript ?? resolveDefaultDshDaemonScript()
  const fetchImpl = opts.fetchImpl ?? fetch
  const clientFactory =
    opts.clientFactory ??
    ((conn: { baseUrl: string; token: string }) =>
      new DaemonClient({ baseUrl: conn.baseUrl, token: conn.token, fetchImpl }))

  let disposed = false
  let connEpoch = 0
  let currentConn: { baseUrl: string; token: string } | null = null
  let currentClient: DaemonClient | null = null
  let inflightConn: Promise<{ baseUrl: string; token: string } | null> | null = null

  const invalidateDaemonConn = (expectedBaseUrl?: string): void => {
    if (expectedBaseUrl && currentConn && currentConn.baseUrl !== expectedBaseUrl) return
    connEpoch += 1
    currentConn = null
    currentClient = null
    inflightConn = null
  }

  const buildRecoveringClient = (conn: { baseUrl: string; token: string }): DaemonClient => {
    const rawClient = clientFactory(conn)
    const origRequest = rawClient.request.bind(rawClient)
    const boundBaseUrl = conn.baseUrl
    rawClient.request = async <T>(
      method: string,
      route: string,
      body?: unknown,
      reqOpts?: { timeoutMs?: number },
    ) => {
      const res = await origRequest<T>(method, route, body, reqOpts)
      if ((res.status === 0 || res.status === 401) && !disposed) {
        invalidateDaemonConn(boundBaseUrl)
        const freshConn = await getDaemonConn({ verifyHealth: true })
        if (freshConn) {
          const freshClient = clientFactory(freshConn)
          return freshClient.request<T>(method, route, body, reqOpts)
        }
      }
      return res
    }
    return rawClient
  }

  const getDaemonConn = async (
    connOpts: { verifyHealth?: boolean } = {},
  ): Promise<{ baseUrl: string; token: string } | null> => {
    if (disposed) return null
    if (currentConn) {
      if (connOpts.verifyHealth) {
        const healthy = await probeHealth(currentConn.baseUrl, 500, fetchImpl).catch(() => false)
        if (!healthy) {
          invalidateDaemonConn(currentConn.baseUrl)
        } else {
          return currentConn
        }
      } else {
        return currentConn
      }
    }
    if (inflightConn) return inflightConn

    const epochAtStart = connEpoch
    const cfgNow = readConfig()
    const promise = ensureFn({
      homeDir,
      daemonScript,
      port: cfgNow.serverPort ?? v3Cfg.serverPort,
      dbPath: resolveDbPath(cfgNow) ?? v3Cfg.dbPath,
    })
      .then((conn) => {
        if (inflightConn === promise) inflightConn = null
        if (disposed || epochAtStart !== connEpoch || !conn) return null
        currentConn = conn
        currentClient = buildRecoveringClient(conn)
        return conn
      })
      .catch(() => {
        if (inflightConn === promise) inflightConn = null
        return null
      })

    inflightConn = promise
    return promise
  }

  const getClient = async (): Promise<DaemonClient | null> => {
    const conn = await getDaemonConn()
    if (!conn) return null
    if (!currentClient) currentClient = buildRecoveringClient(conn)
    return currentClient
  }

  const resolveBankIdFromSource = (source: unknown): string | undefined => {
    const cwd = extractSessionCwd(source)
    if (!cwd) return undefined
    try {
      return resolveDshBank(cwd, v3Cfg).bankId
    } catch {
      return undefined
    }
  }

  const llmBridge =
    typeof ctx.llm?.stream === 'function' && !hasDirectApiKey(v3Cfg)
      ? createDshLlmBridge(ctx)
      : undefined

  const service: TLMemoryService = {
    async search(req) {
      const client = await getClient()
      if (!client) return emptyRecallResponse()
      const res = await client.recall({ harness: 'dsh', ...req })
      return res ?? emptyRecallResponse()
    },
    async reflect(req) {
      const client = await getClient()
      if (!client) return null
      return client.reflect({ harness: 'dsh', ...req })
    },
    async save(req) {
      const client = await getClient()
      if (!client) return null
      return client.createNode({ harness: 'dsh', ...req })
    },
    async correct(id, patch) {
      const client = await getClient()
      if (!client) return null
      const { status, ...rest } = patch
      let latest: MemoryNodeV3 | null = null
      if (Object.keys(rest).length > 0) {
        const res = await client.request<{ data?: MemoryNodeV3 }>(
          'PUT',
          `/api/nodes/${encodeURIComponent(id)}`,
          rest,
        )
        if (!res.ok) return null
        latest = res.data?.data ?? null
      }
      if (status) {
        const res = await client.request<{ data?: MemoryNodeV3 }>(
          'PATCH',
          `/api/nodes/${encodeURIComponent(id)}/status`,
          { status },
        )
        if (!res.ok) return null
        latest = res.data?.data ?? latest
      }
      return latest
    },
    async delete(id) {
      const client = await getClient()
      if (!client) return false
      const res = await client.request<{ success?: boolean }>(
        'DELETE',
        `/api/nodes/${encodeURIComponent(id)}`,
      )
      return res.ok && res.data?.success === true
    },
    async retain(req) {
      const client = await getClient()
      if (!client) return null
      return client.retain({ harness: 'dsh', ...req })
    },
    async import(req) {
      const client = await getClient()
      if (!client) return null
      return client.importJsonl(req)
    },
    async pages(filter = {}) {
      const client = await getClient()
      if (!client) return []
      const qs = new URLSearchParams()
      for (const [k, v] of Object.entries(filter)) {
        if (v !== undefined) qs.set(k, String(v))
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      const res = await client.request<{ data?: PageRecord[] }>('GET', `/api/pages${suffix}`)
      return res.ok && res.data && Array.isArray(res.data.data) ? res.data.data : []
    },
    async status() {
      const client = await getClient()
      if (!client) return null
      return client.status()
    },
    get daemonUrl() {
      return currentConn?.baseUrl ?? null
    },
    ...(llmBridge ? { llmBridge } : {}),
  }

  const providerHost = ctx as unknown as { provide?: (key: string, value: unknown) => void }
  if (typeof providerHost.provide === 'function') {
    providerHost.provide('tlmemory', service)
  }

  const disposeProxy = registerDshProxyRoutes(ctx, {
    homeDir,
    getDaemonConn,
    invalidateDaemonConn,
    readAuthToken: opts.readAuthToken ?? (() => readHostAuthToken(homeDir)),
    getDashboardPort: () => readConfig().serverPort ?? v3Cfg.serverPort,
    fetchImpl,
  })

  const disposeTools = registerDshMemoryTools(ctx, {
    getClient,
    resolveBankId: resolveBankIdFromSource,
  })

  const onEvent = ctx.on as unknown as
    | ((event: string, listener: (...args: any[]) => any) => () => void)
    | undefined
  const hookDisposers: Array<() => void> = []

  if (typeof onEvent === 'function') {
    // 1) Cold seed ping on session start (non-blocking, fail open).
    hookDisposers.push(
      onEvent('agent/session-start', async (payload: unknown, next?: () => Promise<unknown>) => {
        try {
          const cwd = extractSessionCwd(payload)
          if (cwd) {
            const bank = resolveDshBank(cwd, v3Cfg)
            if (bank.isGit && bank.workspaceId) {
              void getClient()
                .then((client) =>
                  client?.request('POST', '/api/seed', {
                    repoRoot: bank.workspaceId,
                    bankId: bank.bankId,
                  }),
                )
                .catch(() => {})
            }
          }
        } catch {
          /* fail open */
        }
        return typeof next === 'function' ? next() : undefined
      }),
    )

    // 2) Pre-step recall injection with duplicate guard and fail-open degradation.
    hookDisposers.push(
      onEvent('agent/pre-step', async (payload: unknown, next?: () => Promise<unknown>) => {
        try {
          if (payload && typeof payload === 'object') {
            const rec = payload as Record<string, unknown>
            const query = extractPreStepQuery(rec)
            if (query) {
              const client = await getClient()
              if (client) {
                const bankId = resolveBankIdFromSource(rec)
                const sessionId = extractSessionId(rec)
                const cfgNow = readConfig()
                const recalled = await client.recall({
                  query,
                  harness: 'dsh',
                  bankId,
                  sessionId,
                  maxResults: cfgNow.maxRecallCount ?? v3Cfg.maxRecallCount,
                })
                const recallText = recalled?.text?.trim() ?? ''
                const history = Array.isArray(rec.history)
                  ? rec.history
                  : Array.isArray(rec.messages)
                    ? rec.messages
                    : []
                if (recallText && !historyEndsWithRecall(history, recallText)) {
                  const injection: HookInjectPayload = {
                    role: 'user',
                    content: [{ type: 'text', text: recallText }],
                    prepend: true,
                    source: RECALL_SOURCE,
                  }
                  if (typeof rec.inject === 'function') {
                    rec.inject(injection)
                  } else if (Array.isArray(rec.messages)) {
                    rec.messages.unshift(injection)
                  }
                }
              }
            }
          }
        } catch {
          /* fail open — never block agent turn */
        }
        return typeof next === 'function' ? next() : undefined
      }),
    )

    // 3) Async incremental retain on turn stopping (non-blocking, fail open).
    hookDisposers.push(
      onEvent('agent/turn-stopping', async (payload: unknown, next?: () => Promise<unknown>) => {
        try {
          const cfgNow = readConfig()
          if ((cfgNow.enableAutoReflection ?? true) && payload && typeof payload === 'object') {
            const rec = payload as Record<string, unknown>
            const messages = normalizeRetainMessages(rec.messages ?? rec.turnMessages ?? rec.history)
            if (messages.length > 0) {
              const bankId = resolveBankIdFromSource(rec) ?? 'global'
              const sessionId = extractSessionId(rec)
              const turnKey =
                typeof rec.turnKey === 'string' && rec.turnKey.trim()
                  ? rec.turnKey.trim()
                  : typeof rec.turn === 'number'
                    ? `${sessionId ?? 'dsh'}:turn-${rec.turn}`
                    : undefined
              void getClient()
                .then((client) =>
                  client?.retain({
                    bankId,
                    harness: 'dsh',
                    source: 'dsh',
                    sessionId,
                    turnKey,
                    messages,
                  }),
                )
                .catch(() => {})
            }
          }
        } catch {
          /* fail open */
        }
        return typeof next === 'function' ? next() : undefined
      }),
    )

    // 4) Real DSH host event stream: `session/event` (session, { type, data }).
    // Accumulates user/message + assistant/message per turn and retains asynchronously on completed turn/end.
    const MAX_TURN_BUFFERS = 64
    const turnBuffers = new Map<string, { turn: number | null; messages: Array<{ role: string; content: string }> }>()
    const getOrResetTurnBuffer = (key: string, turn?: number) => {
      let buf = turnBuffers.get(key)
      if (!buf) {
        if (turnBuffers.size >= MAX_TURN_BUFFERS) {
          const oldestKey = turnBuffers.keys().next().value
          if (oldestKey !== undefined) turnBuffers.delete(oldestKey)
        }
        buf = { turn: typeof turn === 'number' ? turn : null, messages: [] }
        turnBuffers.set(key, buf)
      } else if (typeof turn === 'number' && buf.turn !== turn) {
        buf.turn = turn
        buf.messages = []
      }
      return buf
    }

    hookDisposers.push(
      onEvent('session/event', (session: unknown, event: unknown) => {
        try {
          if (!event || typeof event !== 'object') return
          const ev = event as { type?: unknown; data?: unknown }
          const evType = typeof ev.type === 'string' ? ev.type : ''
          if (
            evType !== 'turn/start' &&
            evType !== 'user/message' &&
            evType !== 'assistant/message' &&
            evType !== 'turn/end'
          ) {
            return
          }
          const sessionId = extractSessionId(session)
          const bufKey = sessionId ?? '__default__'
          const data = ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : {}

          if (evType === 'turn/start') {
            getOrResetTurnBuffer(bufKey, typeof data.turn === 'number' ? data.turn : undefined)
            return
          }

          if (evType === 'user/message') {
            if (isRecallMessage(data)) return
            const srcKind = (data.source as { kind?: unknown } | undefined)?.kind
            if (typeof srcKind === 'string' && srcKind !== 'user') return
            const text = extractMessageText(data)
            if (!text) return
            const buf = getOrResetTurnBuffer(bufKey)
            buf.messages.push({ role: 'user', content: text })
            return
          }

          if (evType === 'assistant/message') {
            const msg = data.message ?? data
            const text = extractMessageText(msg)
            if (!text) return
            const buf = getOrResetTurnBuffer(bufKey, typeof data.turn === 'number' ? data.turn : undefined)
            buf.messages.push({ role: 'assistant', content: text })
            return
          }

          // turn/end
          const buf = turnBuffers.get(bufKey)
          turnBuffers.delete(bufKey)
          if (!buf || buf.messages.length === 0) return

          const reasonObj = data.reason as { kind?: unknown } | string | undefined
          const reasonKind = typeof reasonObj === 'string' ? reasonObj : reasonObj?.kind
          if (reasonKind !== 'completed') return

          const cfgNow = readConfig()
          if (cfgNow.enableAutoReflection === false) return

          const bankId = resolveBankIdFromSource(session) ?? 'global'
          const turnNum = typeof data.turn === 'number' ? data.turn : buf.turn
          const turnKey =
            turnNum !== null && turnNum !== undefined ? `${sessionId ?? 'dsh'}:turn-${turnNum}` : undefined
          const messages = buf.messages
          void getClient()
            .then((client) =>
              client?.retain({
                bankId,
                harness: 'dsh',
                source: 'dsh',
                sessionId,
                turnKey,
                messages,
              }),
            )
            .catch((err) => {
              ctx.logger?.warn?.('[tlmemory] session/event retain failed:', err)
            })
        } catch (err) {
          ctx.logger?.warn?.('[tlmemory] session/event handler error:', err)
        }
      }),
    )
    hookDisposers.push(() => {
      turnBuffers.clear()
    })
  }

  return () => {
    if (disposed) return
    disposed = true
    currentClient = null
    currentConn = null
    for (const dispose of hookDisposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
    disposeTools()
    disposeProxy()
    if (llmBridge) {
      void llmBridge.close().catch(() => {})
    }
  }
}

export function apply(ctx: Context, config: Config = {}): () => void {
  return applyDshAdapter(ctx, config)
}
