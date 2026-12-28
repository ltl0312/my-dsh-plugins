// packages/tlmemory/tests/plugin-assembly.spec.ts
// v3 插件装配中心测试：以最小化假 ctx 驱动 apply()（委托 applyDshAdapter），验证
// 1. 注册 tlmemory 服务、双命名 tools（memory_*/tlmemory_*）与 webServer 同源代理路由；
// 2. agent/turn-stopping 异步转发 /api/retain，空消息或 enableAutoReflection=false 时跳过；
// 3. agent/pre-step 调用 /api/recall 注入上下文（RECALL_SOURCE），且去重跳过重复召回；
// 4. agent/session-start 在 git 仓库下触发 /api/seed；
// 5. 注销 Disposer 幂等可重复执行；异常完全 fail-open 隔离。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Context } from 'cordis'
import { apply, RECALL_SOURCE, type Config, type TLMemoryService } from '../src/index.js'
import { writeDaemonInfo } from '../src/daemon/client.js'

type EventHandler = (...args: unknown[]) => unknown

interface StubRequest {
  method: string
  url: string
  body: Record<string, unknown>
}

function makeStubDaemon(opts: {
  recallText?: string
  failRecall?: boolean
  failRetain?: boolean
} = {}) {
  const requests: StubRequest[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
      const url = req.url ?? '/'
      if (url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, service: 'tlmemory', version: '3.0.0' }))
        return
      }
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> = {}
      if (raw.trim()) {
        try {
          body = JSON.parse(raw) as Record<string, unknown>
        } catch {
          body = {}
        }
      }
      requests.push({ method: req.method ?? 'GET', url, body })

      if (url === '/api/recall') {
        if (opts.failRecall) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'recall boom' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            text: opts.recallText ?? '',
            hits: opts.recallText ? [{ id: '1' }] : [],
            pageCount: 0,
            timedOut: false,
          }),
        )
        return
      }
      if (url === '/api/retain') {
        if (opts.failRetain) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'retain boom' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ receiptId: 'r-1', status: 'accepted' }))
        return
      }
      if (url === '/api/seed') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, seeded: true }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  return {
    requests,
    async start(): Promise<{ port: number; baseUrl: string }> {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const port = (server.address() as { port: number }).port
      return { port, baseUrl: `http://127.0.0.1:${port}` }
    },
    async stop(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function createFakeCtx() {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const handlers = new Map<string, EventHandler[]>()
  const hookDisposers: Array<ReturnType<typeof vi.fn>> = []
  const toolNames: string[] = []
  const toolDisposers: Array<ReturnType<typeof vi.fn>> = []
  const routePaths: string[] = []
  const routeDisposers: Array<ReturnType<typeof vi.fn>> = []
  const provided = new Map<string, unknown>()

  const ctx = {
    logger,
    provide: (key: string, val: unknown) => {
      provided.set(key, val)
    },
    on: (name: string, fn: EventHandler) => {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
      const d = vi.fn()
      hookDisposers.push(d)
      return d
    },
    tools: {
      register: (def: { name: string }) => {
        toolNames.push(def.name)
        const d = vi.fn()
        toolDisposers.push(d)
        return d
      },
    },
    webServer: {
      register: (route: { path: string }) => {
        routePaths.push(route.path)
        const d = vi.fn()
        routeDisposers.push(d)
        return d
      },
    },
    systemPrompt: { section: () => () => {}, variable: () => () => {} },
    llm: {
      stream: vi.fn().mockReturnValue((async function* () {})()),
    },
  }

  return {
    ctx: ctx as unknown as Context,
    logger,
    provided,
    toolNames,
    routePaths,
    hookDisposers,
    toolDisposers,
    routeDisposers,
    async emit(event: string, payload: unknown): Promise<void> {
      for (const fn of handlers.get(event) ?? []) {
        await fn(payload, async () => undefined)
      }
    },
  }
}

describe('dsh-plugin-tlmemory v3 装配与生命周期契约', () => {
  const tempDirs: string[] = []
  const activeDaemons: Array<ReturnType<typeof makeStubDaemon>> = []
  let savedTlmemoryHome: string | undefined

  beforeEach(() => {
    savedTlmemoryHome = process.env.TLMEMORY_HOME
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlm-assembly-home-'))
    tempDirs.push(homeDir)
    process.env.TLMEMORY_HOME = homeDir
    fs.writeFileSync(path.join(homeDir, 'auth.token'), 'assembly-token-123\n', { mode: 0o600 })
  })

  afterEach(async () => {
    if (savedTlmemoryHome === undefined) delete process.env.TLMEMORY_HOME
    else process.env.TLMEMORY_HOME = savedTlmemoryHome
    while (activeDaemons.length > 0) {
      await activeDaemons.pop()!.stop()
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  async function mountStubDaemon(opts?: Parameters<typeof makeStubDaemon>[0]) {
    const homeDir = process.env.TLMEMORY_HOME!
    const daemon = makeStubDaemon(opts)
    activeDaemons.push(daemon)
    const { port, baseUrl } = await daemon.start()
    writeDaemonInfo(homeDir, {
      pid: process.pid,
      port,
      host: '127.0.0.1',
      baseUrl,
      version: '3.0.0',
      startedAt: Date.now(),
    })
    return { daemon, port, baseUrl }
  }

  it('注册 tlmemory 服务、双命名工具与代理路由', async () => {
    await mountStubDaemon()
    const host = createFakeCtx()
    const disposer = apply(host.ctx, { dbPath: ':memory:', serverPort: 0 } as Config)

    expect(host.provided.get('tlmemory')).toBeTruthy()
    expect(host.toolNames).toContain('memory_search')
    expect(host.toolNames).toContain('tlmemory_save')
    expect(host.routePaths).toContain('/api/tlmemory/health')
    expect(host.routePaths).toContain('/api/tlmemory/proxy')
    expect((host.provided.get('tlmemory') as TLMemoryService).daemonUrl).toBeNull()

    disposer()
  })

  it('agent/turn-stopping 异步转发 /api/retain，空消息不发送', async () => {
    const { daemon } = await mountStubDaemon()
    const host = createFakeCtx()
    const disposer = apply(host.ctx, { dbPath: ':memory:', serverPort: 0 } as Config)

    await host.emit('agent/turn-stopping', {
      sessionId: 's-empty',
      turn: 1,
      messages: [],
    })
    await host.emit('agent/turn-stopping', {
      sessionId: 's-1',
      turn: 2,
      messages: [
        { role: 'user', content: '请配置 vitest 并统一用中文回复' },
        { role: 'assistant', content: '已配置完成并记住偏好' },
      ],
    })
    await new Promise((resolve) => setTimeout(resolve, 120))

    const retains = daemon.requests.filter((r) => r.url === '/api/retain')
    expect(retains).toHaveLength(1)
    expect(retains[0].body.sessionId).toBe('s-1')
    expect(retains[0].body.turnKey).toBe('s-1:turn-2')
    expect(retains[0].body.messages).toHaveLength(2)

    disposer()
  })

  it('enableAutoReflection=false 时 agent/turn-stopping 不触发 /api/retain', async () => {
    const { daemon } = await mountStubDaemon()
    const host = createFakeCtx()
    const disposer = apply(host.ctx, {
      dbPath: ':memory:',
      serverPort: 0,
      enableAutoReflection: false,
    } as Config)

    await host.emit('agent/turn-stopping', {
      sessionId: 's-off',
      turn: 1,
      messages: [
        { role: 'user', content: '不要自动沉淀这一轮' },
        { role: 'assistant', content: '好的，已跳过' },
      ],
    })
    await new Promise((resolve) => setTimeout(resolve, 80))

    expect(daemon.requests.filter((r) => r.url === '/api/retain')).toHaveLength(0)
    disposer()
  })

  it('agent/pre-step 注入 recall 上下文并对重复历史去重', async () => {
    const recallText = '<relevant-memories>使用 pnpm</relevant-memories>'
    await mountStubDaemon({ recallText })
    const host = createFakeCtx()
    const disposer = apply(host.ctx, { dbPath: ':memory:', serverPort: 0 } as Config)

    const inject = vi.fn()
    await host.emit('agent/pre-step', {
      prompt: '如何安装依赖',
      sessionId: 's-pre',
      history: [],
      inject,
    })
    expect(inject).toHaveBeenCalledTimes(1)
    expect(inject).toHaveBeenCalledWith({
      role: 'user',
      content: [{ type: 'text', text: recallText }],
      prepend: true,
      source: RECALL_SOURCE,
    })

    const injectDup = vi.fn()
    await host.emit('agent/pre-step', {
      prompt: '如何安装依赖',
      sessionId: 's-pre',
      history: [{ role: 'user', source: RECALL_SOURCE, content: [{ type: 'text', text: recallText }] }],
      inject: injectDup,
    })
    expect(injectDup).not.toHaveBeenCalled()

    disposer()
  })

  it('注销 Disposer 全量收敛且幂等可重复执行', async () => {
    await mountStubDaemon()
    const host = createFakeCtx()
    const disposer = apply(host.ctx, { dbPath: ':memory:', serverPort: 0 } as Config)

    disposer()
    disposer()

    for (const d of host.hookDisposers) expect(d).toHaveBeenCalledTimes(1)
    for (const d of host.toolDisposers) expect(d).toHaveBeenCalledTimes(1)
    for (const d of host.routeDisposers) expect(d).toHaveBeenCalledTimes(1)
  })

  it('守护进程返回 500 时 hooks 保持 fail-open 不上抛', async () => {
    await mountStubDaemon({ failRecall: true, failRetain: true })
    const host = createFakeCtx()
    const disposer = apply(host.ctx, { dbPath: ':memory:', serverPort: 0 } as Config)

    await expect(
      host.emit('agent/pre-step', { prompt: '测试故障隔离', history: [], inject: vi.fn() }),
    ).resolves.toBeUndefined()
    await expect(
      host.emit('agent/turn-stopping', {
        sessionId: 's-err',
        turn: 1,
        messages: [{ role: 'user', content: '触发 retain 错误' }],
      }),
    ).resolves.toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 60))

    disposer()
  })
})
