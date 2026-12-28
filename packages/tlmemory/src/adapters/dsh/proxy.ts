// packages/tlmemory/src/adapters/dsh/proxy.ts
// Same-origin DSH webServer routes (/api/tlmemory/health + /api/tlmemory/proxy/*)
// with server-side Bearer token injection, plus optional loopback-only ctx.llm bridge.

import crypto from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import type { Context } from 'cordis'
import { validateHostOrigin, verifyBearerToken } from '../../daemon/auth.js'
import { DAEMON_VERSION } from '../../daemon/server.js'
import { readHostAuthToken } from './config.js'

export const HOST_HEALTH_PATH = '/api/tlmemory/health'
export const HOST_PROXY_PREFIX = '/api/tlmemory/proxy'

const MAX_PROXY_BODY_BYTES = 2 * 1024 * 1024
const PROXY_TIMEOUT_MS = 15_000
const LOOPBACK_HOST = '127.0.0.1'

interface WebServerLike {
  register?: (route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => unknown
  }) => () => void
}

export interface DshProxyOptions {
  homeDir?: string
  getDaemonConn: (opts?: { verifyHealth?: boolean }) => Promise<{ baseUrl: string; token: string } | null>
  invalidateDaemonConn?: (expectedBaseUrl?: string) => void
  readAuthToken?: () => string | null
  getDashboardPort?: () => number
  fetchImpl?: typeof fetch
}

export interface DshLlmCompleteInput {
  system?: string
  prompt: string
  messages?: Array<{ role: string; content: string }>
  maxTokens?: number
  temperature?: number
  provider?: string
  model?: string
  sessionId?: string
  signal?: AbortSignal
}

export interface DshLlmBridgeHandle {
  url: string
  port: number
  token: string
  close(): Promise<void>
}

export interface DshLlmBridge {
  complete(input: DshLlmCompleteInput): Promise<{ text: string }>
  start(): Promise<DshLlmBridgeHandle>
  close(): Promise<void>
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

function sanitizeError(err: unknown, secret?: string | null): string {
  const msg = err instanceof Error ? err.message : String(err ?? 'request failed')
  return secret ? msg.split(secret).join('[REDACTED]') : msg
}

/**
 * Strips `/api/tlmemory/proxy`, rejects traversal/encoded separators and non-`/api/` paths,
 * and blocks `/api/admin/*` from browser/webview callers.
 */
export function sanitizeProxySubpath(rawUrl: string | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null
  if (rawUrl.includes('\0') || rawUrl.includes('\\')) return null

  const parsed = new URL(rawUrl, 'http://127.0.0.1')
  const rawPathname = parsed.pathname
  if (!rawPathname.startsWith(HOST_PROXY_PREFIX)) return null

  const tail = rawPathname.slice(HOST_PROXY_PREFIX.length)
  if (!tail || !tail.startsWith('/')) return null

  // Reject encoded path separators / dots before and after decoding.
  const lowerTail = tail.toLowerCase()
  if (lowerTail.includes('%2e') || lowerTail.includes('%2f') || lowerTail.includes('%5c')) {
    return null
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(tail)
  } catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes('..')) {
    return null
  }
  const normalized = path.posix.normalize(decoded)
  if (!normalized.startsWith('/api/')) return null
  if (normalized === '/api/admin' || normalized.startsWith('/api/admin/')) return null

  return `${normalized}${parsed.search}`
}

async function readBodyLimited(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; body: Buffer } | { ok: false; status: 413 | 400 }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const finish = (result: { ok: true; body: Buffer } | { ok: false; status: 413 | 400 }): void => {
      if (done) return
      done = true
      resolve(result)
    }

    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      total += buf.length
      if (total > maxBytes) {
        finish({ ok: false, status: 413 })
        req.destroy?.()
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => finish({ ok: true, body: Buffer.concat(chunks) }))
    req.on('error', () => finish({ ok: false, status: 400 }))
  })
}

/**
 * Registers same-origin health and authenticated proxy routes on `ctx.webServer`.
 * The webview never holds the raw bearer token; it is injected server-side from
 * `~/.tlmemory/auth.token` only after Host/Origin validation succeeds.
 */
export function registerDshProxyRoutes(ctx: Context, opts: DshProxyOptions): () => void {
  const webServer = (ctx as unknown as { webServer?: WebServerLike }).webServer
  if (typeof webServer?.register !== 'function') {
    ctx.logger?.warn?.('[tlmemory] ctx.webServer unavailable; skipping same-origin health/proxy routes')
    return () => {}
  }

  const fetchImpl = opts.fetchImpl ?? fetch
  const readToken = opts.readAuthToken ?? (() => readHostAuthToken(opts.homeDir))
  const getPort = opts.getDashboardPort ?? (() => 4890)
  const disposers: Array<() => void> = []

  const disposeHealth = webServer.register({
    kind: 'exact',
    path: HOST_HEALTH_PATH,
    handler: async (_req, res) => {
      let daemonRunning = false
      let dashboard = `http://${LOOPBACK_HOST}:${getPort()}`
      try {
        const conn = await opts.getDaemonConn({ verifyHealth: true })
        if (conn) {
          daemonRunning = true
          dashboard = conn.baseUrl
        }
      } catch {
        daemonRunning = false
      }
      sendJson(res, 200, {
        ok: true,
        service: 'tlmemory',
        version: DAEMON_VERSION,
        daemonRunning,
        dashboard,
      })
    },
  })
  disposers.push(disposeHealth)

  const disposeProxy = webServer.register({
    kind: 'prefix',
    path: HOST_PROXY_PREFIX,
    handler: async (req, res) => {
      const hostCheck = validateHostOrigin(req)
      if (!hostCheck.ok) {
        sendJson(res, 403, { ok: false, error: hostCheck.reason ?? 'Forbidden' })
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()
      if (method === 'OPTIONS') {
        res.writeHead(204, { 'cache-control': 'no-store' })
        res.end()
        return
      }

      const subpath = sanitizeProxySubpath(req.url)
      if (!subpath) {
        sendJson(res, 403, { ok: false, error: 'Proxy path not allowed' })
        return
      }

      const conn = await opts.getDaemonConn().catch(() => null)
      const token = readToken() ?? conn?.token ?? null
      if (!conn || !token) {
        sendJson(res, 503, { ok: false, error: 'tlmemory daemon unavailable' })
        return
      }

      let bodyBuf: Buffer | undefined
      if (method !== 'GET' && method !== 'HEAD') {
        const bodyRes = await readBodyLimited(req, MAX_PROXY_BODY_BYTES)
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, {
            ok: false,
            error: bodyRes.status === 413 ? 'Payload too large' : 'Invalid request body',
          })
          return
        }
        if (bodyRes.body.length > 0) bodyBuf = bodyRes.body
      }

      const forwardToDaemon = async (
        targetConn: { baseUrl: string; token: string },
        bearerToken: string,
      ): Promise<Response> => {
        // Explicitly build outbound headers: NEVER forward client Authorization/Cookie/X-TLMemory-Token.
        const outHeaders: Record<string, string> = {
          Authorization: `Bearer ${bearerToken}`,
        }
        const reqContentType = req.headers['content-type']
        if (typeof reqContentType === 'string' && reqContentType.trim()) {
          outHeaders['Content-Type'] = reqContentType
        }
        const reqAccept = req.headers.accept
        if (typeof reqAccept === 'string' && reqAccept.trim()) {
          outHeaders.Accept = reqAccept
        }
        const upstreamUrl = `${targetConn.baseUrl.replace(/\/+$/, '')}${subpath}`
        return fetchImpl(upstreamUrl, {
          method,
          headers: outHeaders,
          body: bodyBuf ? new Uint8Array(bodyBuf) : undefined,
          signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
        })
      }

      let activeToken = token
      try {
        let upstream: Response
        try {
          upstream = await forwardToDaemon(conn, activeToken)
        } catch (firstErr) {
          opts.invalidateDaemonConn?.(conn.baseUrl)
          const freshConn = await opts.getDaemonConn({ verifyHealth: true }).catch(() => null)
          const freshToken = readToken() ?? freshConn?.token ?? null
          if (!freshConn || !freshToken || freshConn.baseUrl === conn.baseUrl) {
            throw firstErr
          }
          activeToken = freshToken
          upstream = await forwardToDaemon(freshConn, activeToken)
        }

        if (upstream.status === 401) {
          opts.invalidateDaemonConn?.(conn.baseUrl)
          const freshConn = await opts.getDaemonConn({ verifyHealth: true }).catch(() => null)
          const freshToken = readToken() ?? freshConn?.token ?? null
          if (freshConn && freshToken && (freshConn.baseUrl !== conn.baseUrl || freshToken !== activeToken)) {
            activeToken = freshToken
            upstream = await forwardToDaemon(freshConn, activeToken)
          }
        }

        const respBuf = Buffer.from(await upstream.arrayBuffer())
        const respHeaders: Record<string, string> = {
          'cache-control': 'no-store',
        }
        const ct = upstream.headers.get('content-type')
        if (ct) respHeaders['content-type'] = ct
        const cd = upstream.headers.get('content-disposition')
        if (cd) respHeaders['content-disposition'] = cd
        res.writeHead(upstream.status, respHeaders)
        res.end(respBuf)
      } catch (err) {
        opts.invalidateDaemonConn?.(conn.baseUrl)
        sendJson(res, 502, {
          ok: false,
          error: `Daemon proxy error: ${sanitizeError(err, activeToken)}`,
        })
      }
    },
  })
  disposers.push(disposeProxy)

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* ignore cleanup errors */
      }
    }
  }
}

/**
 * Optional loopback-only callback bridge exposing DSH `ctx.llm.stream` for users
 * without a direct OpenAI-compatible API key. Protected by an ephemeral 32-byte
 * random bearer token and strict loopback Host/Origin validation.
 */
export function createDshLlmBridge(ctx: Context): DshLlmBridge {
  let server: http.Server | null = null
  let activeHandle: DshLlmBridgeHandle | null = null
  const bridgeToken = crypto.randomBytes(32).toString('hex')

  const complete = async (input: DshLlmCompleteInput): Promise<{ text: string }> => {
    if (typeof ctx.llm?.stream !== 'function') {
      throw new Error('DSH ctx.llm.stream is unavailable')
    }
    const messages =
      Array.isArray(input.messages) && input.messages.length > 0
        ? input.messages
        : [{ role: 'user', content: input.prompt }]
    const stream = ctx.llm.stream({
      messages,
      system: input.system,
      maxTokens: input.maxTokens,
      temperature: input.temperature,
      provider: input.provider,
      model: input.model,
      sessionId: input.sessionId,
      purpose: 'tlmemory:bridge',
      signal: input.signal,
    })
    let text = ''
    for await (const chunk of stream) {
      if (typeof chunk?.delta === 'string') text += chunk.delta
      else if (typeof chunk?.text === 'string') text += chunk.text
      else if (typeof chunk?.content === 'string') text += chunk.content
    }
    return { text }
  }

  const close = async (): Promise<void> => {
    const target = server
    server = null
    activeHandle = null
    if (!target) return
    await new Promise<void>((resolve) => {
      target.close(() => resolve())
    })
  }

  const start = async (): Promise<DshLlmBridgeHandle> => {
    if (activeHandle) return activeHandle
    const srv = http.createServer(async (req, res) => {
      const hostCheck = validateHostOrigin(req)
      if (!hostCheck.ok) {
        sendJson(res, 403, { error: 'Forbidden' })
        return
      }
      if (!verifyBearerToken(req, bridgeToken, { allowQueryToken: false })) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }
      const method = (req.method ?? 'GET').toUpperCase()
      const pathname = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}`).pathname
      if (method !== 'POST' || pathname !== '/v1/chat/completions') {
        sendJson(res, 404, { error: 'Not found' })
        return
      }
      const bodyRes = await readBodyLimited(req, MAX_PROXY_BODY_BYTES)
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { error: 'Invalid request body' })
        return
      }
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(bodyRes.body.toString('utf8')) as Record<string, unknown>
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON' })
        return
      }
      const messages = Array.isArray(payload.messages)
        ? (payload.messages as Array<{ role: string; content: string }>)
        : []
      const systemMsg = messages.find((m) => m.role === 'system')?.content
      const chatMessages = messages.filter((m) => m.role !== 'system')
      try {
        const result = await complete({
          system: typeof systemMsg === 'string' ? systemMsg : undefined,
          prompt: '',
          messages: chatMessages,
          maxTokens: typeof payload.max_tokens === 'number' ? payload.max_tokens : undefined,
          temperature: typeof payload.temperature === 'number' ? payload.temperature : undefined,
        })
        sendJson(res, 200, {
          id: `tlmem-bridge-${Date.now()}`,
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: result.text },
              finish_reason: 'stop',
            },
          ],
        })
      } catch (err) {
        sendJson(res, 502, { error: sanitizeError(err, bridgeToken) })
      }
    })

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(0, LOOPBACK_HOST, () => {
        srv.removeListener('error', reject)
        resolve()
      })
    })
    const addr = srv.address() as { port: number }
    server = srv
    activeHandle = {
      port: addr.port,
      url: `http://${LOOPBACK_HOST}:${addr.port}/v1/chat/completions`,
      token: bridgeToken,
      close,
    }
    return activeHandle
  }

  return { complete, start, close }
}
