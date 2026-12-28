// packages/tlmemory/tests/scope-live-registry.spec.ts
// 缺陷 1 / 2 根因回归：宿主**运行期间**新建的工作区必须立刻对写路径与白名单读取生效。
import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Context } from 'cordis'
import { apply, type Config } from '../src/index.js'
import { MemoryDB as CoreMemoryDB } from '../src/core/db.js'
import { DaemonServer } from '../src/daemon/server.js'
import { writeDaemonInfo } from '../src/daemon/client.js'
import { loadWorkspaceRegistry, projectScopeOf, resetWorkspaceRegistryCache } from '../src/workspaces.js'

/** 白名单首位工作区（旧实现的「降级降落点」） */
const FIRST_ROOT = path.normalize('D:/Code/Rust/deskcraft')
const FIRST_SCOPE = projectScopeOf(FIRST_ROOT)
/** 装配之后才创建的中文名工作区 */
const CN_ROOT = path.normalize('D:/Code/DSH工作区/磁盘清理')
const CN_SCOPE = projectScopeOf(CN_ROOT)

function createFakeCtx() {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const tools: Array<{ name: string; execute: (args: unknown, exec?: unknown) => Promise<unknown> }> = []
  const ctx = {
    logger,
    on: () => () => true,
    tools: {
      register: (def: { name: string; execute: (args: unknown, exec?: unknown) => Promise<unknown> }) => {
        tools.push(def)
        return () => {}
      },
    },
    webServer: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, variable: () => () => {} },
    llm: { stream: vi.fn() },
  }
  return { ctx: ctx as unknown as Context, logger, tools }
}

/** 写一份宿主工作区登记表；roots 中的第一项即「白名单首位」降级降落点 */
function writeRegistry(home: string, workspaces: Array<{ path: string; title: string }>): void {
  const tables: Record<string, unknown> = {}
  workspaces.forEach((workspace, index) => {
    tables[`ws-${index}`] = { path: workspace.path, title: workspace.title, sessionIds: [], createdAt: '', updatedAt: '' }
  })
  fs.writeFileSync(
    path.join(home, 'storages', 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: Object.keys(tables) },
      tables: { workspaces: tables },
    }),
    'utf8',
  )
}

describe('缺陷 1/2 根因：工作区白名单必须实时读取（不得在装配期冻结）', () => {
  const tempDirs: string[] = []
  const dbFiles: string[] = []
  let savedDshHome: string | undefined
  let savedTlmemoryHome: string | undefined

  afterEach(() => {
    if (savedDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedDshHome
    if (savedTlmemoryHome === undefined) delete process.env.TLMEMORY_HOME
    else process.env.TLMEMORY_HOME = savedTlmemoryHome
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

  function setupHomes(initial: Array<{ path: string; title: string }>): { dshHome: string; tlmemoryHome: string } {
    savedDshHome = process.env.DSH_HOME
    savedTlmemoryHome = process.env.TLMEMORY_HOME
    const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tlm-live-registry-'))
    const tlmemoryHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tlm-live-home-'))
    fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true })
    fs.writeFileSync(path.join(tlmemoryHome, 'auth.token'), 'live-registry-token\n', { mode: 0o600 })
    tempDirs.push(dshHome, tlmemoryHome)
    writeRegistry(dshHome, initial)
    process.env.DSH_HOME = dshHome
    process.env.TLMEMORY_HOME = tlmemoryHome
    resetWorkspaceRegistryCache()
    return { dshHome, tlmemoryHome }
  }

  function tempDbPath(): string {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tlm-live-db-')), 'tlmemory.db')
    tempDirs.push(path.dirname(file))
    dbFiles.push(file)
    return file
  }

  it('装配后新建的中文工作区立刻生效：记忆落该工作区，绝不落白名单首位', async () => {
    const { dshHome, tlmemoryHome } = setupHomes([{ path: FIRST_ROOT, title: 'deskcraft' }])
    const dbPath = tempDbPath()
    const coreDb = new CoreMemoryDB(dbPath)
    const server = new DaemonServer({
      db: coreDb,
      dbPath,
      homeDir: tlmemoryHome,
      port: 0,
      token: 'live-registry-token',
      logLevel: 'silent',
    })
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
      // 宿主在运行期间把新工作区（中文名）写进登记表：实时读取必须立刻看到它
      writeRegistry(dshHome, [
        { path: FIRST_ROOT, title: 'deskcraft' },
        { path: CN_ROOT, title: '磁盘清理' },
      ])
      const registry = loadWorkspaceRegistry()
      expect(registry?.has(CN_SCOPE)).toBe(true)
      expect(registry?.has(FIRST_SCOPE)).toBe(true)

      const save = tools.find((t) => t.name === 'tlmemory_save')!
      await save.execute(
        {
          tree_scope: 'project',
          path_segments: ['工具链', '磁盘管理'],
          rule_name: 'vhdx回收顺序',
          content: '先 wsl --shutdown 再 docker system prune，最后回收 vhdx',
          keywords: ['vhdx', 'wsl'],
        },
        { agent: { session: { header: { cwd: CN_ROOT } } } },
      )

      // ① 记忆归属会话自己的工作区
      expect(coreDb.listNodesFiltered({ bankId: CN_SCOPE, leavesOnly: true }).some((n) => n.name === 'vhdx回收顺序')).toBe(true)
      // ② 绝不被改道写入白名单首位那个无关工程
      expect(coreDb.listNodesFiltered({ bankId: FIRST_SCOPE, leavesOnly: true })).toHaveLength(0)
      // ③ 该工作区可被项目列表找到
      expect(coreDb.listProjects().some((item) => item.scope === CN_SCOPE)).toBe(true)
    } finally {
      disposer()
      await server.stop()
      coreDb.close()
    }
  })

  it('中文工作区的会话作用域＝登记表里的权威 scope（哈希与白名单口径一致）', () => {
    setupHomes([
      { path: FIRST_ROOT, title: 'deskcraft' },
      { path: CN_ROOT, title: '磁盘清理' },
    ])
    const registry = loadWorkspaceRegistry()
    expect(projectScopeOf(CN_ROOT)).toBe(CN_SCOPE)
    expect(registry?.nameOf(CN_SCOPE)).toBe('磁盘清理')
    expect(registry?.alignTitleByName('磁盘清理')).toBe('磁盘清理')
  })
})
