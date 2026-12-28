// packages/tlmemory/tests/scope-guard.spec.ts
// v3 作用域防漂移端到端守门：
// 1. 装配期不做任何跨工程搬迁：白名单外孤儿 scope 的存量记忆原地保留；
// 2. agent/turn-stopping 依据 cwd / header.cwd 解析 bankId（名单外目录留在自身 scope，绝不改道）；
// 3. 无会话线索时回退 'global'，不污染其他工作区；
// 4. 工具路径 exec.agent.session.header.cwd 正确归属到对应工作区并落库真实 SQLite；
// 5. llmBridge 正确将 provider / model / sessionId 透传给宿主 ctx.llm.stream（D2 契约）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Context } from 'cordis'
import { apply, type Config, type TLMemoryService } from '../src/index.js'
import { MemoryDB as LegacyMemoryDB } from '../src/db.js'
import { MemoryDB as CoreMemoryDB } from '../src/core/db.js'
import { DaemonServer } from '../src/daemon/server.js'
import { writeDaemonInfo } from '../src/daemon/client.js'
import { projectScopeOf, resetWorkspaceRegistryCache } from '../src/workspaces.js'

const PLUGINS_ROOT = path.normalize('D:/Code/my-dsh-plugins')
const PLUGINS_SCOPE = projectScopeOf(PLUGINS_ROOT)
const ORPHAN_ROOT = path.normalize('C:/Users/ZhuanZ')
const ORPHAN_SCOPE = projectScopeOf(ORPHAN_ROOT)
const TOOLBOX_ROOT = path.normalize('D:/Code/Rust/TLToolBox')
const TOOLBOX_SCOPE = projectScopeOf(TOOLBOX_ROOT)

type EventHandler = (...args: unknown[]) => unknown

function createFakeCtx() {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const handlers = new Map<string, EventHandler[]>()
  const tools: Array<{ name: string; execute: (args: unknown, exec?: unknown) => Promise<unknown> }> = []
  const provided = new Map<string, unknown>()
  const streamMock = vi.fn().mockReturnValue(
    (async function* () {
      yield { delta: 'bridge ok' }
    })(),
  )
  const ctx = {
    logger,
    provide: (key: string, value: unknown) => {
      provided.set(key, value)
    },
    on: (name: string, fn: EventHandler) => {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
      return () => true
    },
    tools: {
      register: (definition: { name: string; execute: (args: unknown, exec?: unknown) => Promise<unknown> }) => {
        tools.push(definition)
        return () => {}
      },
    },
    webServer: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, variable: () => () => {} },
    llm: { stream: streamMock },
  }
  return {
    ctx: ctx as unknown as Context,
    logger,
    tools,
    provided,
    streamMock,
    async emit(event: string, payload: unknown): Promise<void> {
      for (const fn of handlers.get(event) ?? []) {
        await fn(payload, async () => undefined)
      }
    },
  }
}

function writeFixtureDshHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tlm-scope-guard-'))
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
  fs.writeFileSync(
    path.join(home, 'storages', 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['ws-1'] },
      tables: {
        workspaces: {
          'ws-1': { path: PLUGINS_ROOT, title: 'my-dsh-plugins', sessionIds: [], createdAt: '', updatedAt: '' },
        },
      },
    }),
    'utf8',
  )
  return home
}

describe('tlmemory v3 作用域防漂移（装配端到端）', () => {
  const tempDirs: string[] = []
  const dbFiles: string[] = []
  const activeServers: DaemonServer[] = []
  const activeStubs: http.Server[] = []
  let savedDshHome: string | undefined
  let savedTlmemoryHome: string | undefined
  let savedWorkspaceDir: string | undefined

  afterEach(async () => {
    while (activeServers.length > 0) {
      await activeServers.pop()!.stop()
    }
    while (activeStubs.length > 0) {
      const srv = activeStubs.pop()!
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
    if (savedDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedDshHome
    if (savedTlmemoryHome === undefined) delete process.env.TLMEMORY_HOME
    else process.env.TLMEMORY_HOME = savedTlmemoryHome
    if (savedWorkspaceDir === undefined) delete process.env.DSH_WORKSPACE_DIR
    else process.env.DSH_WORKSPACE_DIR = savedWorkspaceDir
    resetWorkspaceRegistryCache()
    for (const file of dbFiles.splice(0)) {
      for (const suffix of ['', '-wal', '-shm']) {
        fs.rmSync(`${file}${suffix}`, { force: true })
      }
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  function setupHomes(): { dshHome: string; tlmemoryHome: string } {
    savedDshHome = process.env.DSH_HOME
    savedTlmemoryHome = process.env.TLMEMORY_HOME
    savedWorkspaceDir = process.env.DSH_WORKSPACE_DIR
    const dshHome = writeFixtureDshHome()
    const tlmemoryHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tlm-scope-home-'))
    tempDirs.push(dshHome, tlmemoryHome)
    process.env.DSH_HOME = dshHome
    process.env.TLMEMORY_HOME = tlmemoryHome
    delete process.env.DSH_WORKSPACE_DIR
    fs.writeFileSync(path.join(tlmemoryHome, 'auth.token'), 'scope-guard-token\n', { mode: 0o600 })
    resetWorkspaceRegistryCache()
    return { dshHome, tlmemoryHome }
  }

  function tempDbPath(): string {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tlm-scope-db-')), 'tlmemory.db')
    tempDirs.push(path.dirname(file))
    dbFiles.push(file)
    return file
  }

  async function mountRetainStub(tlmemoryHome: string): Promise<Array<Record<string, unknown>>> {
    const retains: Array<Record<string, unknown>> = []
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      req.on('end', () => {
        if (req.url === '/api/health') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, service: 'tlmemory', version: '3.0.0' }))
          return
        }
        if (req.url === '/api/retain') {
          retains.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ receiptId: 'r-sg', status: 'accepted' }))
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    activeStubs.push(srv)
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const port = (srv.address() as { port: number }).port
    writeDaemonInfo(tlmemoryHome, {
      pid: process.pid,
      port,
      host: '127.0.0.1',
      baseUrl: `http://127.0.0.1:${port}`,
      version: '3.0.0',
      startedAt: Date.now(),
    })
    return retains
  }

  it('装配期不再搬记忆：名单外 scope 的存量记忆原地保留，白名单工程一条不增', () => {
    setupHomes()
    const dbPath = tempDbPath()
    const seeded = new LegacyMemoryDB(dbPath)
    seeded.registerProject(ORPHAN_SCOPE, 'ZhuanZ', ORPHAN_ROOT)
    seeded.upsertLeaf(ORPHAN_SCOPE, ['安全红线', '前端XSS'], '富文本禁v-html', '前端渲染富文本严禁使用 v-html', ['xss'])
    seeded.registerProject(PLUGINS_SCOPE, 'my-dsh-plugins', PLUGINS_ROOT)
    seeded.close()

    const { ctx, logger } = createFakeCtx()
    const disposer = apply(ctx, { dbPath, serverPort: 0, enableAutoReflection: false } as Config)
    disposer()

    const db = new LegacyMemoryDB(dbPath)
    expect(db.countNodes(ORPHAN_SCOPE)).toBe(3)
    expect(
      db.getNodesByScope(PLUGINS_SCOPE).some((n) => n.is_leaf === 1 && n.name === '富文本禁v-html'),
    ).toBe(false)
    db.close()
    expect(
      logger.warn.mock.calls.some((call) =>
        call.some((arg) => typeof arg === 'string' && arg.includes('孤儿工程记忆已归并')),
      ),
    ).toBe(false)
  })

  it('agent/turn-stopping 按 cwd / header.cwd 解析 bankId，名单外不改道且无线索回退 global', async () => {
    const { tlmemoryHome } = setupHomes()
    const retains = await mountRetainStub(tlmemoryHome)
    const { ctx, emit } = createFakeCtx()
    const disposer = apply(ctx, { dbPath: ':memory:', serverPort: 0 } as Config)

    const sampleMessages = [
      { role: 'user', content: '请记住：对外 HTTP API 路由统一 kebab-case 命名。' },
      { role: 'assistant', content: '已记住：对外 HTTP API 路由统一 kebab-case 命名。' },
    ]

    const cases: Array<{ payload: Record<string, unknown>; expected: string }> = [
      { payload: { cwd: PLUGINS_ROOT, turn: 1, messages: sampleMessages }, expected: PLUGINS_SCOPE },
      { payload: { cwd: ORPHAN_ROOT, turn: 2, messages: sampleMessages }, expected: ORPHAN_SCOPE },
      { payload: { header: { cwd: PLUGINS_ROOT }, turn: 3, messages: sampleMessages }, expected: PLUGINS_SCOPE },
      { payload: { header: { cwd: ORPHAN_ROOT }, turn: 4, messages: sampleMessages }, expected: ORPHAN_SCOPE },
      { payload: { turn: 5, messages: sampleMessages }, expected: 'global' },
    ]
    for (let i = 0; i < cases.length; i += 1) {
      await emit('agent/turn-stopping', cases[i].payload)
      // Wait for each async retain before the next synchronous git probe blocks the event loop past the 450ms health timeout.
      const deadline = Date.now() + 2000
      while (retains.length < i + 1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 15))
      }
    }
    disposer()

    expect(retains.map((r) => r.bankId)).toEqual(cases.map((c) => c.expected))
  }, 15_000)

  it('D2：llmBridge 将 provider / model / sessionId 透传给宿主 ctx.llm.stream', async () => {
    setupHomes()
    const { ctx, provided, streamMock } = createFakeCtx()
    const disposer = apply(ctx, { dbPath: ':memory:', serverPort: 0 } as Config)

    const service = provided.get('tlmemory') as TLMemoryService
    expect(service.llmBridge).toBeTruthy()
    const out = await service.llmBridge!.complete({
      system: 'sys',
      prompt: 'hello',
      provider: 'deepseek',
      model: 'chat-model',
      sessionId: 'sess-d2',
    })
    expect(out.text).toBe('bridge ok')
    expect(streamMock).toHaveBeenCalledTimes(1)
    expect(streamMock.mock.calls[0][0]).toMatchObject({
      provider: 'deepseek',
      model: 'chat-model',
      sessionId: 'sess-d2',
      system: 'sys',
    })

    disposer()
  })

  it('工具路径：exec 把会话挂在 agent.session 下 ⇒ tlmemory_save 落库正确 scope', async () => {
    const { tlmemoryHome } = setupHomes()
    const dbPath = tempDbPath()
    const coreDb = new CoreMemoryDB(dbPath)
    const server = new DaemonServer({
      db: coreDb,
      dbPath,
      homeDir: tlmemoryHome,
      port: 0,
      token: 'scope-guard-token',
      logLevel: 'silent',
    })
    activeServers.push(server)
    expect(await server.start()).toBe('bound')
    writeDaemonInfo(tlmemoryHome, {
      pid: process.pid,
      port: server.getPort(),
      host: '127.0.0.1',
      baseUrl: server.getBaseUrl(),
      dbPath,
      version: '3.0.0',
      startedAt: Date.now(),
    })

    const { ctx, tools } = createFakeCtx()
    const disposer = apply(ctx, { dbPath, serverPort: 0 } as Config)

    try {
      const save = tools.find((t) => t.name === 'tlmemory_save')
      expect(save, 'tlmemory_save 必须已注册').toBeTruthy()
      await save!.execute(
        {
          tree_scope: 'project',
          path_segments: ['工程化', '包管理'],
          rule_name: 'pnpm唯一包管理器',
          content: '本仓库一律用pnpm管依赖与跑脚本，禁用npm',
          keywords: ['pnpm'],
        },
        { agent: { session: { header: { cwd: TOOLBOX_ROOT } } } },
      )

      const toolboxNodes = coreDb.listNodesFiltered({ bankId: TOOLBOX_SCOPE, leavesOnly: true })
      const pluginsNodes = coreDb.listNodesFiltered({ bankId: PLUGINS_SCOPE, leavesOnly: true })
      expect(toolboxNodes.some((n) => n.name === 'pnpm唯一包管理器')).toBe(true)
      expect(pluginsNodes.some((n) => n.name === 'pnpm唯一包管理器')).toBe(false)
    } finally {
      disposer()
      await server.stop()
      activeServers.pop()
      coreDb.close()
    }
  })
})
