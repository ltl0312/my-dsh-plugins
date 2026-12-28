// packages/tlmemory/tests/v3-auto-layers-routing.spec.ts
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../src/core/config-store.js'
import { MemoryDB } from '../src/core/db.js'
import { MarkdownStore } from '../src/core/markdown-store.js'
import type { LlmRequest, LlmResponse } from '../src/core/pipeline/llm-client.js'
import { DaemonServer } from '../src/daemon/server.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('v3 multi-route config & auto L2/L3 daemon scheduling', () => {
  it('loads and sanitizes distillChain and layerRoutes in config-store', () => {
    const homeDir = makeTempDir('tlm-cfg-')
    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        distill: { kind: 'openai-compat', model: 'fallback-m', baseUrl: 'http://127.0.0.1:9999/v1' },
        distillChain: [
          { kind: 'openai-compat', model: 'primary-m', baseUrl: 'http://127.0.0.1:9998/v1' },
          'bad-entry',
        ],
        layerRoutes: {
          l2: [{ kind: 'openai-compat', model: 'l2-m', baseUrl: 'http://127.0.0.1:9997/v1' }, 123],
          l3: { kind: 'openai-compat', model: 'l3-m', baseUrl: 'http://127.0.0.1:9996/v1' },
          emptyBad: 'nope',
        },
      }),
      'utf8',
    )

    const cfg = loadConfig({ homeDir })
    expect(cfg.distillChain).toHaveLength(1)
    expect(cfg.distillChain?.[0]?.model).toBe('primary-m')
    expect(Array.isArray(cfg.layerRoutes?.l2)).toBe(true)
    expect((cfg.layerRoutes?.l2 as unknown[]).length).toBe(1)
    expect((cfg.layerRoutes?.l3 as { model?: string } | undefined)?.model).toBe('l3-m')
    expect(cfg.layerRoutes?.emptyBad).toBeUndefined()
  })

  it('reports autoLayers/routing in /api/status, guards rp/lore, and triggers L2/L3 automatically on retain', async () => {
    const homeDir = makeTempDir('tlm-layers-')
    const db = new MemoryDB(':memory:')
    const markdownStore = new MarkdownStore(homeDir)
    const token = 'test-token-layers'
    const calls: string[] = []

    const llm = {
      complete: vi.fn(async (req: LlmRequest): Promise<LlmResponse> => {
        calls.push(req.layer)
        if (req.layer === 'l1') {
          return {
            text: JSON.stringify({
              memories: [
                { name: '包管理器规范', content: '仓库统一使用 pnpm 安装依赖与运行工作区脚本。', mem_type: 'project_rule', scene: '工程规范', keywords: ['pnpm', 'workspace'] },
                { name: '数据库约束', content: '持久化存储限定 node:sqlite，避免引入 native 绑定。', mem_type: 'project_rule', scene: '架构约束', keywords: ['sqlite', 'native'] },
                { name: '打包选项保留', content: 'tsup 配置需要保留 removeNodeProtocol 为 false。', mem_type: 'work_fact', scene: '构建配置', keywords: ['tsup', 'protocol'] },
                { name: '测试命令习惯', content: '回归验证统一跑 vitest 串行模式规避文件并发超时。', mem_type: 'work_fact', scene: '测试策略', keywords: ['vitest', 'serial'] },
                { name: '安全监听策略', content: '本地守护进程仅绑定回环地址 127.0.0.1 并校验 bearer token。', mem_type: 'project_rule', scene: '安全边界', keywords: ['loopback', 'token'] },
              ],
            }),
            attempts: 1,
          }
        }
        if (req.layer === 'l2') {
          return {
            text: JSON.stringify({
              scenes: [
                {
                  slug: '工程规范',
                  title: '工程规范',
                  body: '统一使用 pnpm test 运行验证。',
                  personaUpdate: true,
                },
              ],
              personaUpdateRequested: true,
            }),
            attempts: 1,
          }
        }
        return {
          text: '# Work Persona\n\n- 统一使用 pnpm test。',
          attempts: 1,
        }
      }),
    }

    const cfg = loadConfig({ homeDir })
    cfg.distillChain = [
      { kind: 'openai-compat', model: 'm1', baseUrl: 'http://127.0.0.1:9999/v1' },
      { kind: 'openai-compat', model: 'm2', baseUrl: 'http://127.0.0.1:9998/v1' },
    ]
    cfg.layerRoutes = {
      l2: { kind: 'openai-compat', model: 'l2-m', baseUrl: 'http://127.0.0.1:9997/v1' },
    }
    cfg.enableAutoReflection = true

    const server = new DaemonServer({
      db,
      homeDir,
      port: 39481,
      token,
      config: cfg,
      llm,
      markdownStore,
      autoLayerMinMessages: 1,
      autoLayerIdleFlushMs: 5000,
    })

    const outcome = await server.start()
    expect(outcome).toBe('bound')
    const baseUrl = server.getBaseUrl()
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

    try {
      const statusRes = await fetch(`${baseUrl}/api/status`, { headers })
      const statusJson = (await statusRes.json()) as {
        autoLayers?: { enabled?: boolean }
        routing?: { distillChainLength?: number; layerRoutes?: string[] }
      }
      expect(statusRes.status).toBe(200)
      expect(statusJson.autoLayers?.enabled).toBe(true)
      expect(statusJson.routing?.distillChainLength).toBe(2)
      expect(statusJson.routing?.layerRoutes).toEqual(['l2'])

      // Reject rp/lore in explicit layers endpoint
      const badRes = await fetch(`${baseUrl}/api/distill/layers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ scope: 'rp', force: true }),
      })
      expect(badRes.status).toBe(400)

      // Retain triggers L1 synchronously and queues L2/L3 automatically in background (minMessages=1)
      const retainRes = await fetch(`${baseUrl}/api/retain`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          bankId: 'global',
          harness: 'codex',
          scope: 'work',
          maxItemsPerChunk: 5,
          messages: [{ role: 'user', content: '我们默认用 pnpm test 验证。' }],
        }),
      })
      expect(retainRes.status).toBe(200)
      const retainJson = (await retainRes.json()) as { insertedIds: string[]; errors?: string[]; status?: string }
      expect(retainJson.insertedIds.length).toBeGreaterThanOrEqual(5)

      // Wait briefly for queued background L2/L3 cycle to finish writing persona file
      const deadline = Date.now() + 2000
      while (Date.now() < deadline && !markdownStore.readPersona('work')) {
        await new Promise((r) => setTimeout(r, 25))
      }
      expect(calls).toContain('l1')
      expect(calls).toContain('l2')
      expect(calls).toContain('l3')
      expect(markdownStore.readPersona('work')?.body ?? '').toContain('pnpm test')

      // Explicit manual trigger still works
      const manualRes = await fetch(`${baseUrl}/api/distill/layers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ family: 'work', bankId: 'global', force: true }),
      })
      expect(manualRes.status).toBe(200)
      const manualJson = (await manualRes.json()) as { ok?: boolean; l2?: { ran?: boolean } }
      expect(manualJson.ok).toBe(true)
      expect(manualJson.l2?.ran).toBe(true)
    } finally {
      await server.stop()
      db.close()
    }
  })
})
