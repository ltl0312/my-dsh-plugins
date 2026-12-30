// packages/tlmemory/tests/v3-dsh-adapter.spec.ts
import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { CORE_TOOL_NAMES, LEGACY_TOOL_ALIAS_NAMES } from '../src/core/tool-defs.js'
import { MemoryDB } from '../src/core/db.js'
import { DaemonServer } from '../src/daemon/server.js'
import { ensureDaemon } from '../src/daemon/client.js'
import { applyDshAdapter, type TLMemoryService } from '../src/adapters/dsh/index.js'
import { apply as rootApply } from '../src/index.js'
import type { Context } from 'cordis'

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(packageDir, 'dist')

function containsNullableKey(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some((item) => containsNullableKey(item))
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'nullable') return true
    if (containsNullableKey(val)) return true
  }
  return false
}

interface RegisteredRoute {
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => unknown
}

interface RegisteredTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (...params: unknown[]) => Array<{ type: string; text: string }>
  }
  execute: (args: Record<string, unknown>, execCtx?: unknown) => Promise<{ content: Array<{ type: string; text: string }> }>
}

interface FakeResCapture {
  status: number
  headers: Record<string, string | string[]>
  body: string
}

function createFakeHttpRes(): { res: http.ServerResponse; done: Promise<FakeResCapture> } {
  let resolveDone!: (value: FakeResCapture) => void
  const done = new Promise<FakeResCapture>((resolve) => {
    resolveDone = resolve
  })
  const headers: Record<string, string | string[]> = {}
  const chunks: Buffer[] = []
  let status = 200
  const res = {
    writeHead(code: number, hdrs?: Record<string, string | string[]>) {
      status = code
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = v
        }
      }
      return res
    },
    setHeader(k: string, v: string | string[]) {
      headers[k.toLowerCase()] = v
      return res
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
      }
      resolveDone({ status, headers, body: Buffer.concat(chunks).toString('utf8') })
      return res
    },
  } as unknown as http.ServerResponse
  return { res, done }
}

function createFakeHttpReq(
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: string,
): http.IncomingMessage {
  const emitter = new EventEmitter() as http.IncomingMessage & {
    method: string
    url: string
    headers: Record<string, string>
  }
  emitter.method = method
  emitter.url = url
  emitter.headers = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  )
  queueMicrotask(() => {
    if (body !== undefined) emitter.emit('data', Buffer.from(body, 'utf8'))
    emitter.emit('end')
  })
  return emitter
}

function createFakeDshContext() {
  const provided = new Map<string, unknown>()
  const tools = new Map<string, RegisteredTool>()
  const routes: RegisteredRoute[] = []
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

  const ctx = {
    logger,
    provide(serviceName: string, value: unknown) {
      provided.set(serviceName, value)
    },
    tools: {
      register(tool: RegisteredTool) {
        tools.set(tool.name, tool)
        return () => {
          tools.delete(tool.name)
        }
      },
    },
    webServer: {
      register(route: RegisteredRoute) {
        routes.push(route)
        return () => {
          const idx = routes.indexOf(route)
          if (idx >= 0) routes.splice(idx, 1)
        }
      },
    },
    on(event: string, listener: (...args: unknown[]) => unknown) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event)
        if (!current) return
        const idx = current.indexOf(listener)
        if (idx >= 0) current.splice(idx, 1)
      }
    },
    llm: {
      stream: vi.fn(async function* () {
        yield { type: 'delta', delta: 'synthesized-from-dsh-llm' }
      }),
    },
    systemPrompt: {
      section: () => () => {},
      variable: () => () => {},
    },
  }

  return {
    ctx: ctx as unknown as Context,
    provided,
    tools,
    routes,
    listeners,
    logger,
    findRoute(kind: 'exact' | 'prefix', routePath: string) {
      return routes.find((r) => r.kind === kind && r.path === routePath)
    },
    async emit(event: string, ...args: unknown[]) {
      const list = listeners.get(event) ?? []
      let last: unknown
      for (const fn of list) {
        last = await fn(...args)
      }
      return last
    },
  }
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('tlmemory v3 DSH adapter', () => {
  it('apply(ctx) provides tlmemory service, dual memory_*/tlmemory_* tools without nullable, and proxy routes', async () => {
    const homeDir = makeTempDir('tlmem-dsh-home-')
    const secretToken = 'super-secret-daemon-token-9f8e7d'
    fs.writeFileSync(path.join(homeDir, 'auth.token'), `${secretToken}\n`, { mode: 0o600 })

    const seenRequests: Array<{ method: string; url: string; auth: string | undefined; body: string }> = []
    const fakeDaemon = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        seenRequests.push({
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          auth: req.headers.authorization,
          body: Buffer.concat(chunks).toString('utf8'),
        })
        if (req.url === '/api/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, service: 'tlmemory', version: '3.0.0' }))
          return
        }
        if (req.url === '/api/status') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, service: 'tlmemory', version: '3.0.0', db: { nodes: 1, leaves: 1, pages: 0 } }))
          return
        }
        if (req.url?.startsWith('/api/nodes')) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ data: [{ id: 'n1', name: 'demo' }] }))
          return
        }
        if (req.url === '/api/recall') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ text: '<relevant-memories>alpha</relevant-memories>', hits: [], pageCount: 0, timedOut: false }))
          return
        }
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'not found' }))
      })
    })
    await new Promise<void>((resolve) => fakeDaemon.listen(0, '127.0.0.1', resolve))
    const addr = fakeDaemon.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const host = createFakeDshContext()
    const dispose = applyDshAdapter(
      host.ctx,
      { serverPort: addr.port },
      {
        homeDir,
        ensureDaemonFn: async () => ({ baseUrl, token: secretToken }),
      },
    )

    try {
      // 1) Root index delegates to DSH adapter cleanly.
      expect(typeof rootApply).toBe('function')

      // 2) Service provided with all required methods + daemonUrl.
      const service = host.provided.get('tlmemory') as TLMemoryService | undefined
      expect(service).toBeDefined()
      for (const method of ['search', 'reflect', 'save', 'correct', 'delete', 'retain', 'import', 'pages', 'status'] as const) {
        expect(typeof service![method]).toBe('function')
      }
      const status = await service!.status()
      expect(status?.ok).toBe(true)
      expect(service!.daemonUrl).toBe(baseUrl)

      // 3) Dual memory_* + tlmemory_* tools registered with zero nullable schema keys.
      for (const name of [...CORE_TOOL_NAMES, ...LEGACY_TOOL_ALIAS_NAMES]) {
        const tool = host.tools.get(name)
        expect(tool, `tool ${name} should be registered`).toBeDefined()
        expect(containsNullableKey(tool!.parameters), `tool ${name} schema must not contain nullable`).toBe(false)
        const rendered = tool!.output.render({}, { content: [{ type: 'text', text: 'ok' }] })
        expect(Array.isArray(rendered)).toBe(true)
        expect(rendered[0]).toEqual({ type: 'text', text: 'ok' })
      }

      // 4) Same-origin health route exposes zero secret token.
      const healthRoute = host.findRoute('exact', '/api/tlmemory/health')
      expect(healthRoute).toBeDefined()
      const healthCap = createFakeHttpRes()
      await healthRoute!.handler(
        createFakeHttpReq('GET', '/api/tlmemory/health', { host: '127.0.0.1:3000' }),
        healthCap.res,
      )
      const healthOut = await healthCap.done
      expect(healthOut.status).toBe(200)
      expect(healthOut.body).not.toContain(secretToken)
      expect(JSON.parse(healthOut.body).ok).toBe(true)

      // 5) Same-origin proxy injects server-side Bearer token & strips client Authorization.
      const proxyRoute = host.findRoute('prefix', '/api/tlmemory/proxy')
      expect(proxyRoute).toBeDefined()
      const proxyCap = createFakeHttpRes()
      await proxyRoute!.handler(
        createFakeHttpReq('GET', '/api/tlmemory/proxy/api/nodes?visibility=global', {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          authorization: 'Bearer spoofed-client-token',
        }),
        proxyCap.res,
      )
      const proxyOut = await proxyCap.done
      expect(proxyOut.status).toBe(200)
      expect(proxyOut.body).not.toContain(secretToken)
      const proxiedReq = seenRequests.find((r) => r.url === '/api/nodes?visibility=global')
      expect(proxiedReq).toBeDefined()
      expect(proxiedReq!.auth).toBe(`Bearer ${secretToken}`)

      // 6) Proxy blocks invalid Origin, invalid Host, traversal, and /api/admin/*.
      const badOriginCap = createFakeHttpRes()
      await proxyRoute!.handler(
        createFakeHttpReq('GET', '/api/tlmemory/proxy/api/status', {
          host: '127.0.0.1:3000',
          origin: 'https://evil.example',
        }),
        badOriginCap.res,
      )
      expect((await badOriginCap.done).status).toBe(403)

      const adminCap = createFakeHttpRes()
      await proxyRoute!.handler(
        createFakeHttpReq('POST', '/api/tlmemory/proxy/api/admin/shutdown', {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
        }),
        adminCap.res,
      )
      expect((await adminCap.done).status).toBe(403)

      const traversalCap = createFakeHttpRes()
      await proxyRoute!.handler(
        createFakeHttpReq('GET', '/api/tlmemory/proxy/api/..%2fadmin%2fshutdown', {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
        }),
        traversalCap.res,
      )
      expect((await traversalCap.done).status).toBe(403)

      const doubleSlashAdminCap = createFakeHttpRes()
      await proxyRoute!.handler(
        createFakeHttpReq('POST', '/api/tlmemory/proxy/api//admin/shutdown', {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
        }),
        doubleSlashAdminCap.res,
      )
      expect((await doubleSlashAdminCap.done).status).toBe(403)
    } finally {
      dispose()
      await new Promise<void>((resolve) => fakeDaemon.close(() => resolve()))
    }
  })

  it('agent/pre-step injects <relevant-memories> with recall source, skips duplicates, and fails open when daemon is down', async () => {
    const homeDir = makeTempDir('tlmem-dsh-hook-')
    const recallText = '<relevant-memories>\n- Prefer pnpm\n</relevant-memories>'
    let failRecall = false

    const fakeDaemon = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        if (req.url === '/api/recall') {
          if (failRecall) {
            res.writeHead(503, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'down' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              text: recallText,
              hits: [{ id: 'h1', name: 'pnpm', path: '/work/', scope: 'work', harness: 'dsh', source: 'manual', validity: 'current', score: 1, content: 'Prefer pnpm', truncated: false, channel: 'fts' }],
              pageCount: 0,
              timedOut: false,
            }),
          )
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise<void>((resolve) => fakeDaemon.listen(0, '127.0.0.1', resolve))
    const addr = fakeDaemon.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const host = createFakeDshContext()
    const dispose = applyDshAdapter(
      host.ctx,
      { serverPort: addr.port },
      {
        homeDir,
        ensureDaemonFn: async () => ({ baseUrl, token: 'tok' }),
      },
    )

    try {
      // Case A: normal injection with prepend: true and source { kind: 'plugin:memory', form: 'recall' }
      const injectedPayloads: Array<Record<string, unknown>> = []
      await host.emit('agent/pre-step', {
        query: 'which package manager?',
        sessionId: 's1',
        history: [{ role: 'user', content: 'which package manager?' }],
        inject: (entry: Record<string, unknown>) => {
          injectedPayloads.push(entry)
        },
      })
      expect(injectedPayloads).toHaveLength(1)
      expect(injectedPayloads[0].prepend).toBe(true)
      expect(injectedPayloads[0].source).toEqual({ kind: 'plugin:memory', form: 'recall' })
      expect(JSON.stringify(injectedPayloads[0].content)).toContain('<relevant-memories>')

      // Case B: duplicate guard — history already ends with identical recall text
      const dupPayloads: Array<Record<string, unknown>> = []
      await host.emit('agent/pre-step', {
        query: 'which package manager?',
        sessionId: 's1',
        history: [
          {
            role: 'user',
            content: [{ type: 'text', text: recallText }],
            source: { kind: 'plugin:memory', form: 'recall' },
          },
        ],
        inject: (entry: Record<string, unknown>) => {
          dupPayloads.push(entry)
        },
      })
      expect(dupPayloads).toHaveLength(0)

      // Case C: fail open when daemon returns 503
      failRecall = true
      const failPayloads: Array<Record<string, unknown>> = []
      await expect(
        host.emit('agent/pre-step', {
          query: 'which package manager?',
          sessionId: 's1',
          history: [],
          inject: (entry: Record<string, unknown>) => {
            failPayloads.push(entry)
          },
        }),
      ).resolves.toBeUndefined()
      expect(failPayloads).toHaveLength(0)
    } finally {
      dispose()
      await new Promise<void>((resolve) => fakeDaemon.close(() => resolve()))
    }

    // Case D: fail open when ensureDaemon returns null (daemon unreachable)
    const downHost = createFakeDshContext()
    const disposeDown = applyDshAdapter(
      downHost.ctx,
      {},
      {
        homeDir: makeTempDir('tlmem-dsh-down-'),
        ensureDaemonFn: async () => null,
      },
    )
    try {
      const inject = vi.fn()
      await expect(
        downHost.emit('agent/pre-step', { query: 'hello', history: [], inject }),
      ).resolves.toBeUndefined()
      expect(inject).not.toHaveBeenCalled()
    } finally {
      disposeDown()
    }
  })

  it('agent/turn-stopping triggers async retain when enabled and skips when disabled', async () => {
    const homeDir = makeTempDir('tlmem-dsh-retain-')
    const retainBodies: Array<Record<string, unknown>> = []
    const fakeDaemon = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        if (req.url === '/api/retain') {
          retainBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: 'accepted', insertedIds: [] }))
      })
    })
    await new Promise<void>((resolve) => fakeDaemon.listen(0, '127.0.0.1', resolve))
    const addr = fakeDaemon.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const host = createFakeDshContext()
    const dispose = applyDshAdapter(
      host.ctx,
      { enableAutoReflection: true, serverPort: addr.port },
      { homeDir, ensureDaemonFn: async () => ({ baseUrl, token: 'tok' }) },
    )
    try {
      await host.emit('agent/turn-stopping', {
        sessionId: 'sess-1',
        messages: [{ role: 'user', content: 'Remember we use pnpm' }],
      })
      await new Promise((r) => setTimeout(r, 120))
      expect(retainBodies).toHaveLength(1)
      expect(retainBodies[0].harness).toBe('dsh')
    } finally {
      dispose()
    }

    const hostOff = createFakeDshContext()
    const disposeOff = applyDshAdapter(
      hostOff.ctx,
      { enableAutoReflection: false, serverPort: addr.port },
      { homeDir, ensureDaemonFn: async () => ({ baseUrl, token: 'tok' }) },
    )
    try {
      await hostOff.emit('agent/turn-stopping', {
        sessionId: 'sess-2',
        messages: [{ role: 'user', content: 'Should not retain' }],
      })
      await new Promise((r) => setTimeout(r, 80))
      expect(retainBodies).toHaveLength(1)
    } finally {
      disposeOff()
      await new Promise<void>((resolve) => fakeDaemon.close(() => resolve()))
    }
  })

  it('DSH session/event retains completed turns, ignores recall/non-user/non-completed turns, and respects enableAutoReflection', async () => {
    const homeDir = makeTempDir('tlmem-dsh-session-ev-')
    const retainBodies: Array<Record<string, unknown>> = []
    const fakeDaemon = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        if (req.url === '/api/retain') {
          retainBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: 'accepted', insertedIds: [] }))
      })
    })
    await new Promise<void>((resolve) => fakeDaemon.listen(0, '127.0.0.1', resolve))
    const addr = fakeDaemon.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const session = { header: { id: 'dsh-s1', cwd: homeDir } }

    const host = createFakeDshContext()
    const dispose = applyDshAdapter(
      host.ctx,
      { enableAutoReflection: true, serverPort: addr.port },
      { homeDir, ensureDaemonFn: async () => ({ baseUrl, token: 'tok' }) },
    )
    try {
      // Completed turn with recall + plugin injection (skipped) + real user + assistant
      await host.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } })
      await host.emit('session/event', session, {
        type: 'user/message',
        data: { content: [{ type: 'text', text: '<relevant-memories>old</relevant-memories>' }], source: { kind: 'plugin:memory', form: 'recall' } },
      })
      await host.emit('session/event', session, {
        type: 'user/message',
        data: { content: [{ type: 'text', text: 'system noise' }], source: { kind: 'plugin' } },
      })
      await host.emit('session/event', session, {
        type: 'user/message',
        data: { content: [{ type: 'text', text: 'Remember we always use pnpm' }], source: { kind: 'user' } },
      })
      await host.emit('session/event', session, {
        type: 'assistant/message',
        data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'Noted, pnpm only.' }] } },
      })
      await host.emit('session/event', session, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'completed' } },
      })

      // Aborted turn must NOT retain
      await host.emit('session/event', session, { type: 'turn/start', data: { turn: 2 } })
      await host.emit('session/event', session, {
        type: 'user/message',
        data: { content: [{ type: 'text', text: 'Canceled turn' }], source: { kind: 'user' } },
      })
      await host.emit('session/event', session, {
        type: 'turn/end',
        data: { turn: 2, reason: { kind: 'aborted' } },
      })

      await new Promise((r) => setTimeout(r, 120))
      expect(retainBodies).toHaveLength(1)
      expect(retainBodies[0].harness).toBe('dsh')
      expect(retainBodies[0].sessionId).toBe('dsh-s1')
      expect(retainBodies[0].turnKey).toBe('dsh-s1:turn-1')
      expect(retainBodies[0].messages).toEqual([
        { role: 'user', content: 'Remember we always use pnpm' },
        { role: 'assistant', content: 'Noted, pnpm only.' },
      ])
    } finally {
      dispose()
      await new Promise<void>((resolve) => fakeDaemon.close(() => resolve()))
    }
  })

  it('loopback DSH ctx.llm callback bridge requires bearer token and streams via ctx.llm', async () => {
    const host = createFakeDshContext()
    const dispose = applyDshAdapter(
      host.ctx,
      {},
      { homeDir: makeTempDir('tlmem-dsh-llm-'), ensureDaemonFn: async () => null },
    )
    const service = host.provided.get('tlmemory') as TLMemoryService
    expect(service.llmBridge).toBeDefined()
    const started = await service.llmBridge!.start()
    try {
      expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/)

      const unauth = await fetch(started.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect(unauth.status).toBe(401)

      const authRes = await fetch(started.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${started.token}`,
        },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect(authRes.status).toBe(200)
      const body = (await authRes.json()) as { choices: Array<{ message: { content: string } }> }
      expect(body.choices[0].message.content).toBe('synthesized-from-dsh-llm')
    } finally {
      await started.close()
      dispose()
    }
  })

  it('ensureDaemon sets ELECTRON_RUN_AS_NODE=1 when running inside Electron', async () => {
    const homeDir = makeTempDir('tlmem-electron-')
    const stubScript = path.join(homeDir, 'stub-daemon.js')
    fs.writeFileSync(stubScript, '// stub', 'utf8')

    const originalElectron = (process.versions as Record<string, string | undefined>).electron
    Object.defineProperty(process.versions, 'electron', { value: '35.0.0', configurable: true })
    const spawnCalls: Array<{ env?: NodeJS.ProcessEnv }> = []
    try {
      await ensureDaemon({
        homeDir,
        daemonScript: stubScript,
        waitMs: 120,
        spawnFn: ((_cmd: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
          spawnCalls.push({ env: opts.env })
          return { on: () => {}, unref: () => {} }
        }) as unknown as typeof import('node:child_process').spawn,
      })
      expect(spawnCalls.length).toBe(1)
      expect(spawnCalls[0].env?.ELECTRON_RUN_AS_NODE).toBe('1')
    } finally {
      if (originalElectron === undefined) {
        delete (process.versions as Record<string, string | undefined>).electron
      } else {
        Object.defineProperty(process.versions, 'electron', { value: originalElectron, configurable: true })
      }
    }
  })

  it('multi-entry tsup artifacts exist and preserve node:sqlite literal', () => {
    for (const file of ['index.js', 'index.cjs', 'daemon.js', 'mcp.js']) {
      const full = path.join(distDir, file)
      expect(fs.existsSync(full), `missing build artifact ${file}`).toBe(true)
      const content = fs.readFileSync(full, 'utf8')
      expect(content, `${file} must not strip node: prefix from sqlite`).not.toMatch(
        /(from|require\()\s*["']sqlite["']/,
      )
    }
    expect(fs.readFileSync(path.join(distDir, 'daemon.js'), 'utf8')).toContain('node:sqlite')
  })

  it('invalidates cached daemon connection on restart/crash and recovers on a new port', async () => {
    const homeDir = makeTempDir('tlmem-dsh-restart-')
    const token = 'restart-test-token-abc123'
    fs.writeFileSync(path.join(homeDir, 'auth.token'), `${token}\n`, { mode: 0o600 })

    const makeServer = (label: string) =>
      http.createServer((req, res) => {
        req.resume()
        req.on('end', () => {
          if (req.url === '/api/health') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: true, service: 'tlmemory', version: '3.0.0' }))
            return
          }
          if (req.url === '/api/status') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: true, instance: label }))
            return
          }
          res.writeHead(404)
          res.end()
        })
      })

    const srv1 = makeServer('v1')
    await new Promise<void>((resolve) => srv1.listen(0, '127.0.0.1', resolve))
    const url1 = `http://127.0.0.1:${(srv1.address() as { port: number }).port}`

    let activeUrl = url1
    let ensureCalls = 0
    const host = createFakeDshContext()
    const dispose = applyDshAdapter(
      host.ctx,
      {},
      {
        homeDir,
        ensureDaemonFn: async () => {
          ensureCalls += 1
          return { baseUrl: activeUrl, token }
        },
      },
    )

    try {
      const service = host.provided.get('tlmemory') as TLMemoryService
      expect((await service.status())?.instance).toBe('v1')
      expect(service.daemonUrl).toBe(url1)
      expect(ensureCalls).toBe(1)

      // Kill daemon v1 and bring up daemon v2 on a different port.
      await new Promise<void>((resolve) => srv1.close(() => resolve()))
      const srv2 = makeServer('v2')
      await new Promise<void>((resolve) => srv2.listen(0, '127.0.0.1', resolve))
      const url2 = `http://127.0.0.1:${(srv2.address() as { port: number }).port}`
      activeUrl = url2

      try {
        // 1) Health endpoint re-probes and re-discovers v2.
        const healthRoute = host.findRoute('exact', '/api/tlmemory/health')!
        const healthCap = createFakeHttpRes()
        await healthRoute.handler(
          createFakeHttpReq('GET', '/api/tlmemory/health', { host: '127.0.0.1:3000' }),
          healthCap.res,
        )
        const healthJson = JSON.parse((await healthCap.done).body) as { dashboard: string; daemonRunning: boolean }
        expect(healthJson.daemonRunning).toBe(true)
        expect(healthJson.dashboard).toBe(url2)

        // 2) Service status recovers cleanly on v2.
        expect((await service.status())?.instance).toBe('v2')
        expect(service.daemonUrl).toBe(url2)
        expect(ensureCalls).toBeGreaterThanOrEqual(2)

        // 3) Proxy route recovers on v2 even if it hits a dead cached port first.
        const proxyRoute = host.findRoute('prefix', '/api/tlmemory/proxy')!
        const proxyCap = createFakeHttpRes()
        await proxyRoute.handler(
          createFakeHttpReq('GET', '/api/tlmemory/proxy/api/status', {
            host: '127.0.0.1:3000',
            origin: 'http://127.0.0.1:3000',
          }),
          proxyCap.res,
        )
        const proxyOut = await proxyCap.done
        expect(proxyOut.status).toBe(200)
        expect(JSON.parse(proxyOut.body).instance).toBe('v2')
      } finally {
        await new Promise<void>((resolve) => srv2.close(() => resolve()))
      }
    } finally {
      dispose()
    }
  })

  it('DaemonServer GET /api/pages supports visibility=global and visibility=workspace', async () => {
    const db = new MemoryDB(':memory:')
    db.upsertPage({
      bank_id: 'global',
      scope: 'core',
      family: 'work',
      slug: 'global-guide',
      title: 'Global Guide',
      body: 'Shared across workspaces',
    })
    db.upsertPage({
      bank_id: 'repo:ws-alpha',
      scope: 'work',
      family: 'work',
      slug: 'alpha-guide',
      title: 'Alpha Guide',
      body: 'Workspace specific',
    })

    const homeDir = makeTempDir('tlmem-pages-vis-')
    const token = 'pages-vis-token-xyz'
    const server = new DaemonServer({
      db,
      dbPath: ':memory:',
      homeDir,
      port: 0,
      token,
    })
    const bound = await server.start()
    expect(bound).toBe('bound')

    try {
      const baseUrl = server.getBaseUrl()
      const globalRes = await fetch(`${baseUrl}/api/pages?visibility=global`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(globalRes.status).toBe(200)
      const globalPages = ((await globalRes.json()) as { data: Array<{ bank_id: string; slug: string }> }).data
      expect(globalPages.map((p) => p.slug)).toEqual(['global-guide'])

      const wsRes = await fetch(`${baseUrl}/api/pages?visibility=workspace`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(wsRes.status).toBe(200)
      const wsPages = ((await wsRes.json()) as { data: Array<{ bank_id: string; slug: string }> }).data
      expect(wsPages.map((p) => p.slug)).toEqual(['alpha-guide'])
    } finally {
      await server.stop()
      db.close()
    }
  })

  it('client panel defaults to authenticated proxy nodes tab and does not mount unauthenticated board iframe', () => {
    const clientSrc = fs.readFileSync(path.join(packageDir, 'src', 'client', 'index.tsx'), 'utf8')
    expect(clientSrc).toContain("useState<PanelTab>('nodes')")
    expect(clientSrc).not.toContain("React.createElement('iframe'")
    expect(clientSrc).toContain('extractLiveDashboardUrl')
  })

  it('tlmemory_delete by ruleName scopes by resolved bankId and blocks cross-scope deletion without allowCrossScope', async () => {
    const homeDir = makeTempDir('tlmem-del-scope-')
    const repoHere = makeTempDir('tlmem-repo-here-')
    const hereBank = 'repo:here-111'
    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ bankMap: { [repoHere]: hereBank } }),
      'utf8',
    )

    const allNodes = [
      { id: 'n-other', name: 'dup-rule', bank_id: 'repo:other-222', tree_type: 'repo:other-222', visibility: 'workspace' },
      { id: 'n-here', name: 'dup-rule', bank_id: hereBank, tree_type: hereBank, visibility: 'workspace' },
      { id: 'n-global', name: 'dup-rule', bank_id: 'global', tree_type: 'global', visibility: 'global' },
      { id: 'n-only-other', name: 'only-other', bank_id: 'repo:other-222', tree_type: 'repo:other-222', visibility: 'workspace' },
    ]
    const seenUrls: string[] = []
    const deletedIds: string[] = []

    const fakeDaemon = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        seenUrls.push(`${req.method} ${req.url}`)
        if (req.method === 'GET' && req.url?.startsWith('/api/nodes?')) {
          const parsed = new URL(req.url, 'http://127.0.0.1')
          const bankId = parsed.searchParams.get('bankId')
          const vis = parsed.searchParams.get('visibility')
          const filtered = allNodes.filter((n) => {
            if (bankId && n.bank_id !== bankId) return false
            if (vis && n.visibility !== vis) return false
            return true
          })
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ data: filtered }))
          return
        }
        if (req.method === 'DELETE' && req.url?.startsWith('/api/nodes/')) {
          const id = decodeURIComponent(req.url.slice('/api/nodes/'.length))
          deletedIds.push(id)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true }))
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise<void>((resolve) => fakeDaemon.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${(fakeDaemon.address() as { port: number }).port}`

    const host = createFakeDshContext()
    const dispose = applyDshAdapter(
      host.ctx,
      {},
      { homeDir, ensureDaemonFn: async () => ({ baseUrl, token: 'tok' }) },
    )

    try {
      const delTool = host.tools.get('tlmemory_delete')!

      // 1) Duplicate name across workspaces + global: deletes ONLY repo:here-111 node.
      const okRes = await delTool.execute(
        { rule_name: 'dup-rule', tree_scope: 'project', confirm: true },
        { cwd: repoHere },
      )
      expect(JSON.parse(okRes.content[0].text)).toMatchObject({ ok: true, id: 'n-here', success: true })
      expect(deletedIds).toEqual(['n-here'])
      expect(seenUrls.some((u) => u.includes(`bankId=${encodeURIComponent(hereBank)}`))).toBe(true)

      // 2) Node only in another workspace: refused when allowCrossScope is false.
      const otherRes = await delTool.execute(
        { rule_name: 'only-other', tree_scope: 'project', confirm: true },
        { cwd: repoHere },
      )
      expect(JSON.parse(otherRes.content[0].text).ok).toBe(false)
      expect(deletedIds).toEqual(['n-here'])

      // 3) Global node deletion without allowCrossScope: refused.
      const globalRes = await delTool.execute(
        { rule_name: 'dup-rule', tree_scope: 'global', confirm: true },
        { cwd: repoHere },
      )
      expect(JSON.parse(globalRes.content[0].text).ok).toBe(false)
      expect(deletedIds).toEqual(['n-here'])
    } finally {
      dispose()
      await new Promise<void>((resolve) => fakeDaemon.close(() => resolve()))
    }
  })

  it('recovers per request on same-port restart with identical token and across two sequential transient failures', async () => {
    const homeDir = makeTempDir('tlmem-dsh-sameport-')
    const token = 'same-port-identical-token-xyz'
    fs.writeFileSync(path.join(homeDir, 'auth.token'), `${token}\n`, { mode: 0o600 })

    let attempt = 0
    const srv = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        if (req.url === '/api/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, service: 'tlmemory', version: '3.0.0' }))
          return
        }
        if (req.url === '/api/status') {
          attempt += 1
          if (attempt === 1) {
            // First call simulates stale connection (401 on restarted same-port daemon).
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'stale' }))
            return
          }
          if (attempt === 3) {
            // Third call simulates a second sequential transient failure on same client/port/token.
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'transient' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, attempt }))
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const sameUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`

    let ensureCalls = 0
    const host = createFakeDshContext()
    const dispose = applyDshAdapter(
      host.ctx,
      {},
      {
        homeDir,
        ensureDaemonFn: async () => {
          ensureCalls += 1
          return { baseUrl: sameUrl, token }
        },
      },
    )

    try {
      const service = host.provided.get('tlmemory') as TLMemoryService
      // First sequential failure recovers on identical port + identical token.
      expect((await service.status())?.attempt).toBe(2)
      // Second sequential failure also recovers per request.
      expect((await service.status())?.attempt).toBe(4)
      expect(ensureCalls).toBeGreaterThanOrEqual(3)

      // Proxy route also retries and recovers on same port + identical token after a transient 401.
      attempt = 0
      const proxyRoute = host.findRoute('prefix', '/api/tlmemory/proxy')!
      const proxyCap = createFakeHttpRes()
      await proxyRoute.handler(
        createFakeHttpReq('GET', '/api/tlmemory/proxy/api/status', {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
        }),
        proxyCap.res,
      )
      const proxyOut = await proxyCap.done
      expect(proxyOut.status).toBe(200)
      expect(JSON.parse(proxyOut.body).attempt).toBe(2)

      // Proxy route also recovers from a socket error on the same port + identical token.
      let proxyFetchCalls = 0
      const sockHost = createFakeDshContext()
      const disposeSock = applyDshAdapter(
        sockHost.ctx,
        {},
        {
          homeDir,
          ensureDaemonFn: async () => ({ baseUrl: sameUrl, token }),
          fetchImpl: async (input, init) => {
            const url = typeof input === 'string' ? input : input.toString()
            if (url.endsWith('/api/status')) {
              proxyFetchCalls += 1
              if (proxyFetchCalls === 1) throw new Error('ECONNRESET')
              return new Response(JSON.stringify({ ok: true, recovered: 'same-port-socket' }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            return fetch(input, init)
          },
        },
      )
      try {
        const sockRoute = sockHost.findRoute('prefix', '/api/tlmemory/proxy')!
        const sockCap = createFakeHttpRes()
        await sockRoute.handler(
          createFakeHttpReq('GET', '/api/tlmemory/proxy/api/status', {
            host: '127.0.0.1:3000',
            origin: 'http://127.0.0.1:3000',
          }),
          sockCap.res,
        )
        const sockOut = await sockCap.done
        expect(sockOut.status).toBe(200)
        expect(JSON.parse(sockOut.body).recovered).toBe('same-port-socket')
        expect(proxyFetchCalls).toBe(2)
      } finally {
        disposeSock()
      }
    } finally {
      dispose()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })
})
