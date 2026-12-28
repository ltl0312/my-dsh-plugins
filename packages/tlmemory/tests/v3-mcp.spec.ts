// packages/tlmemory/tests/v3-mcp.spec.ts
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ensureAuthToken } from '../src/core/config-store.js'
import { MemoryDB } from '../src/core/db.js'
import { RecallStateStore } from '../src/core/lifecycle/recall-state.js'
import {
  ALL_TOOL_DEFS,
  CORE_TOOL_DEFS,
  LEGACY_TOOL_ALIAS_DEFS,
  normalizeToolCall,
} from '../src/core/tool-defs.js'
import { DaemonClient, writeDaemonInfo } from '../src/daemon/client.js'
import { DaemonServer } from '../src/daemon/server.js'
import { McpServer, resolveMcpHarness } from '../src/mcp/server.js'

const EXPECTED_CORE_TOOLS = [
  'memory_search',
  'memory_reflect',
  'memory_save',
  'memory_correct',
  'memory_delete',
  'memory_search_pages',
  'memory_read_page',
  'memory_list_pages',
  'memory_capture_initiative',
  'memory_consolidate',
  'memory_reindex',
  'memory_status',
] as const

const EXPECTED_LEGACY_ALIASES = [
  'tlmemory_query',
  'tlmemory_save',
  'tlmemory_delete',
  'tlmemory_consolidate',
  'tlmemory_reindex',
] as const

const tempDirs: string[] = []
const activeServers: DaemonServer[] = []
const activeDbs: MemoryDB[] = []

function makeTempDir(prefix = 'tlmemory-v3-mcp-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function createRunningDaemon(): Promise<{
  server: DaemonServer
  db: MemoryDB
  homeDir: string
  token: string
  baseUrl: string
  port: number
}> {
  const homeDir = makeTempDir('tlmemory-mcp-home-')
  const db = new MemoryDB(':memory:')
  activeDbs.push(db)
  const recallState = new RecallStateStore(path.join(homeDir, 'recall-state.json'))
  const token = ensureAuthToken(homeDir)
  const port = await getFreePort()
  const server = new DaemonServer({
    db,
    dbPath: ':memory:',
    homeDir,
    port,
    token,
    recallState,
    logLevel: 'silent',
  })
  activeServers.push(server)
  const outcome = await server.start()
  expect(outcome).toBe('bound')

  writeDaemonInfo(homeDir, {
    pid: process.pid,
    port: server.getPort(),
    host: '127.0.0.1',
    baseUrl: server.getBaseUrl(),
    version: '3.0.0',
    startedAt: Date.now(),
  })

  return {
    server,
    db,
    homeDir,
    token,
    baseUrl: server.getBaseUrl(),
    port: server.getPort(),
  }
}

interface JsonRpcResponse {
  jsonrpc: string
  id: number | string | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

async function runStdioSession(
  messages: Array<Record<string, unknown> | string>,
  opts: Omit<ConstructorParameters<typeof McpServer>[0], 'input' | 'output' | 'err'> = {},
): Promise<{ responses: JsonRpcResponse[]; rawOut: string; rawErr: string }> {
  const input = new PassThrough()
  const output = new PassThrough()
  const err = new PassThrough()

  let rawOut = ''
  let rawErr = ''
  output.setEncoding('utf8')
  err.setEncoding('utf8')
  output.on('data', (chunk) => {
    rawOut += chunk
  })
  err.on('data', (chunk) => {
    rawErr += chunk
  })

  const server = new McpServer({
    ...opts,
    input,
    output,
    err,
  })
  const done = server.start()

  for (const msg of messages) {
    const line = typeof msg === 'string' ? msg : JSON.stringify(msg)
    input.write(`${line}\n`)
  }
  input.end()
  await done

  const lines = rawOut
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const responses = lines.map((line) => JSON.parse(line) as JsonRpcResponse)
  return { responses, rawOut, rawErr }
}

function collectForbiddenSchemaIssues(node: unknown, pointer: string): string[] {
  const issues: string[] = []
  if (node === null || typeof node !== 'object') return issues
  if (Array.isArray(node)) {
    node.forEach((item, idx) => issues.push(...collectForbiddenSchemaIssues(item, `${pointer}[${idx}]`)))
    return issues
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'nullable') issues.push(`${pointer}.nullable is forbidden`)
    if (key === 'oneOf' || key === 'anyOf') issues.push(`${pointer}.${key} should be avoided for DSH DSL`)
    if (key === 'type' && Array.isArray(value)) issues.push(`${pointer}.type must not be an array`)
    issues.push(...collectForbiddenSchemaIssues(value, `${pointer}.${key}`))
  }
  return issues
}

function parseToolText(result: unknown): Record<string, unknown> {
  const envelope = result as { content: Array<{ type: string; text: string }>; isError?: boolean }
  expect(Array.isArray(envelope.content)).toBe(true)
  expect(envelope.content[0]?.type).toBe('text')
  return JSON.parse(envelope.content[0].text) as Record<string, unknown>
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!
    await srv.stop().catch(() => {})
  }
  while (activeDbs.length > 0) {
    activeDbs.pop()!.close()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
  vi.unstubAllEnvs()
})

describe('v3 shared tool definitions & stdio MCP server', () => {
  it('exposes all 12 core tools and 5 legacy aliases with zero nullable keys', () => {
    expect(CORE_TOOL_DEFS.map((t) => t.name)).toEqual([...EXPECTED_CORE_TOOLS])
    expect(LEGACY_TOOL_ALIAS_DEFS.map((t) => t.name)).toEqual([...EXPECTED_LEGACY_ALIASES])
    expect(ALL_TOOL_DEFS.length).toBe(17)

    for (const tool of ALL_TOOL_DEFS) {
      expect(tool.inputSchema.type).toBe('object')
      expect(collectForbiddenSchemaIssues(tool.inputSchema, tool.name)).toEqual([])
    }
  })

  it('defaults harness to mcp and never silently claims dsh', () => {
    expect(resolveMcpHarness(undefined, {})).toBe('mcp')
    expect(resolveMcpHarness('', { TLMEMORY_HARNESS: '   ' })).toBe('mcp')
    expect(resolveMcpHarness(undefined, { TLMEMORY_HARNESS: 'claude-code' })).toBe('claude-code')
    expect(resolveMcpHarness('codex', { TLMEMORY_HARNESS: 'claude-code' })).toBe('codex')
  })

  it('initialize, ping, notification, and tools/list work without spawning daemon eagerly', async () => {
    const ensureDaemonFn = vi.fn(async () => null)
    const { responses } = await runStdioSession(
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0.1.0' } },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
        { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      ],
      { ensureDaemonFn },
    )

    expect(ensureDaemonFn).not.toHaveBeenCalled()
    expect(responses).toHaveLength(3)

    const init = responses[0]
    expect(init.id).toBe(1)
    expect(init.result).toMatchObject({
      protocolVersion: '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'tlmemory' },
    })

    expect(responses[1]).toEqual({ jsonrpc: '2.0', id: 2, result: {} })

    const listResult = responses[2].result as { tools: Array<{ name: string; inputSchema: unknown }> }
    expect(listResult.tools.map((t) => t.name)).toEqual([...EXPECTED_CORE_TOOLS])
    for (const tool of listResult.tools) {
      expect(collectForbiddenSchemaIssues(tool.inputSchema, tool.name)).toEqual([])
    }
  })

  it('maps legacy aliases accurately', () => {
    expect(
      normalizeToolCall('tlmemory_query', {
        query: 'pnpm allowBuilds',
        scope: 'global',
        char_id: 'firefly',
        limit: 3,
      }),
    ).toEqual({
      name: 'memory_search',
      args: {
        query: 'pnpm allowBuilds',
        visibility: 'global',
        charId: 'firefly',
        maxResults: 3,
      },
      legacy: true,
    })

    expect(
      normalizeToolCall('tlmemory_query', { query: 'build', scope: 'project' }),
    ).toMatchObject({ name: 'memory_search', args: { query: 'build', visibility: 'workspace' } })

    const allQuery = normalizeToolCall('tlmemory_query', { query: 'build', scope: 'all' })
    expect(allQuery?.name).toBe('memory_search')
    expect(allQuery?.args).not.toHaveProperty('visibility')

    expect(
      normalizeToolCall('tlmemory_save', {
        tree_scope: 'project',
        path_segments: ['rp', 'firefly', '羁绊'],
        rule_name: '橡木蛋糕卷',
        content: '流萤喜欢橡木蛋糕卷',
        keywords: ['橡木蛋糕卷'],
        scope: 'rp',
        char_id: 'firefly',
        pinned: true,
      }),
    ).toEqual({
      name: 'memory_save',
      args: {
        title: '橡木蛋糕卷',
        content: '流萤喜欢橡木蛋糕卷',
        path: '/rp/firefly/羁绊/',
        keywords: ['橡木蛋糕卷'],
        partition: 'rp',
        visibility: 'global',
        charId: 'firefly',
        pinned: true,
      },
      legacy: true,
    })

    expect(
      normalizeToolCall('tlmemory_save', {
        tree_scope: 'project',
        path_segments: ['eng'],
        rule_name: 'rule1',
        content: 'use pnpm',
        keywords: ['pnpm'],
        scope: 'work',
      }),
    ).toMatchObject({
      name: 'memory_save',
      args: { partition: 'work', visibility: 'workspace' },
    })

    expect(normalizeToolCall('tlmemory_delete', { id: '42', confirm: true })).toMatchObject({
      name: 'memory_delete',
      args: { id: '42', confirm: true },
    })

    expect(
      normalizeToolCall('tlmemory_consolidate', { dry_run: false, limit: 4, list_partitions: true }),
    ).toMatchObject({
      name: 'memory_consolidate',
      args: { dryRun: false, limit: 4, listPartitions: true },
    })

    expect(normalizeToolCall('tlmemory_reindex', { force: true })).toMatchObject({
      name: 'memory_reindex',
      args: { forceVectors: true },
    })
  })

  it('stamps TLMEMORY_HARNESS and proxies memory_save + memory_search to a live DaemonServer', async () => {
    const daemon = await createRunningDaemon()
    const { responses } = await runStdioSession(
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'memory_save',
            arguments: {
              title: 'pnpm-rule',
              content: 'Always use pnpm rather than npm in this monorepo',
              keywords: ['pnpm', 'monorepo'],
              visibility: 'global',
              partition: 'core',
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'memory_search',
            arguments: {
              query: 'pnpm monorepo',
              visibility: 'global',
              maxResults: 5,
            },
          },
        },
      ],
      {
        homeDir: daemon.homeDir,
        env: { TLMEMORY_HARNESS: 'claude-code' },
      },
    )

    const saveRes = responses[1]
    expect(saveRes.error).toBeUndefined()
    const savePayload = parseToolText(saveRes.result)
    expect(savePayload.origin_harness).toBe('claude-code')
    expect(savePayload.scope).toBe('core')

    const stored = daemon.db.getNode(String(savePayload.id))
    expect(stored?.origin_harness).toBe('claude-code')
    expect(stored?.visibility).toBe('global')

    const searchRes = responses[2]
    expect(searchRes.error).toBeUndefined()
    const searchPayload = parseToolText(searchRes.result)
    const hits = searchPayload.hits as Array<{ id: string; harness: string; content: string }>
    expect(hits.length).toBeGreaterThanOrEqual(1)
    expect(hits.some((h) => h.id === String(savePayload.id) && h.harness === 'claude-code')).toBe(true)
  })

  it('proxies legacy tlmemory_save (rp) and tlmemory_query (global) against a live DaemonServer', async () => {
    const daemon = await createRunningDaemon()
    const fetchSpy = vi.fn(globalThis.fetch)
    const client = new DaemonClient({
      baseUrl: daemon.baseUrl,
      token: daemon.token,
      fetchImpl: fetchSpy,
    })

    const { responses } = await runStdioSession(
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'tlmemory_save',
            arguments: {
              tree_scope: 'project',
              path_segments: ['rp', 'firefly', 'bond'],
              rule_name: 'oak-cake-roll',
              content: 'Firefly likes oak cake rolls',
              keywords: ['firefly', 'oak', 'cake'],
              scope: 'rp',
              char_id: 'firefly',
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'memory_save',
            arguments: {
              title: 'ws-secret-note',
              content: 'Workspace build token marker zephyr42',
              keywords: ['zephyr42', 'workspace'],
              bankId: 'repo:other',
              visibility: 'workspace',
              partition: 'work',
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'memory_save',
            arguments: {
              title: 'global-note',
              content: 'Global build convention zephyr42',
              keywords: ['zephyr42', 'global'],
              visibility: 'global',
              partition: 'core',
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'tlmemory_query',
            arguments: {
              query: 'zephyr42',
              scope: 'global',
              limit: 5,
            },
          },
        },
      ],
      {
        client,
        env: {},
      },
    )

    const rpSaved = parseToolText(responses[0].result)
    expect(rpSaved.scope).toBe('rp')
    expect(rpSaved.tree_type).toBe('global')
    expect(rpSaved.origin_harness).toBe('mcp')

    const queryResult = parseToolText(responses[3].result)
    const hits = queryResult.hits as Array<{ name: string; id: string }>
    expect(hits.some((h) => h.name === 'global-note')).toBe(true)
    expect(hits.some((h) => h.name === 'ws-secret-note')).toBe(false)

    // Verify /api/recall request body carried visibility='global' and harness='mcp'.
    const recallCall = fetchSpy.mock.calls.find(([url]) => String(url).endsWith('/api/recall'))
    expect(recallCall).toBeDefined()
    const recallBody = JSON.parse(String(recallCall![1]?.body)) as Record<string, unknown>
    expect(recallBody.visibility).toBe('global')
    expect(recallBody.harness).toBe('mcp')
  })

  it('proxies remaining core tools (correct, delete, pages, initiative, consolidate, reindex, status, reflect)', async () => {
    const daemon = await createRunningDaemon()
    daemon.db.upsertPage({
      id: 'pg-arch',
      bank_id: 'global',
      scope: 'core',
      family: 'work',
      slug: 'architecture-overview',
      title: 'Daemon Architecture',
      kind: 'overview',
      body: 'Single-instance loopback daemon listens on 127.0.0.1 with bearer token auth.',
      source_node_ids: [],
      tags: ['daemon', 'loopback'],
    })

    const { responses } = await runStdioSession(
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'memory_capture_initiative',
            arguments: {
              title: 'v3-rollout',
              summary: 'Roll out cross-agent daemon and MCP server',
              status: 'active',
              nextSteps: ['Verify MCP stdio', 'Wire CLI installer'],
              keywords: ['rollout', 'mcp'],
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'memory_list_pages',
            arguments: { bankId: 'global' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'memory_search_pages',
            arguments: { query: 'loopback bearer', bankId: 'global', limit: 5 },
          },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'memory_read_page',
            arguments: { id: 'architecture-overview', bankId: 'global' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'memory_reflect',
            arguments: { query: 'loopback daemon auth', bankId: 'global' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'memory_consolidate',
            arguments: { listPartitions: true },
          },
        },
        {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'memory_reindex',
            arguments: { forceFts: false, forceVectors: false },
          },
        },
        {
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: {
            name: 'memory_status',
            arguments: {},
          },
        },
      ],
      { homeDir: daemon.homeDir, env: { TLMEMORY_HARNESS: 'opencode' } },
    )

    const initNode = parseToolText(responses[0].result)
    const initId = String(initNode.id)
    expect(initNode.origin_harness).toBe('opencode')
    expect(initNode.mem_type).toBe('task_summary_experience')

    const listedPages = parseToolText(responses[1].result)
    expect((listedPages.pages as Array<{ id: string }>).map((p) => p.id)).toContain('pg-arch')

    const searchedPages = parseToolText(responses[2].result)
    expect((searchedPages.pages as Array<{ id: string }>).map((p) => p.id)).toEqual(['pg-arch'])

    const readPage = parseToolText(responses[3].result)
    expect(readPage.id).toBe('pg-arch')

    const reflectRes = parseToolText(responses[4].result)
    expect(typeof reflectRes.answer).toBe('string')

    const consolidateRes = parseToolText(responses[5].result)
    expect(Array.isArray(consolidateRes.partitions)).toBe(true)

    const reindexRes = parseToolText(responses[6].result)
    expect(reindexRes.ok).toBe(true)

    const statusRes = parseToolText(responses[7].result)
    expect(statusRes.ok).toBe(true)
    expect(statusRes.harness).toBe('opencode')

    // Verify memory_correct and memory_delete refusal (confirm: false) keep the node alive.
    const correctAndRefuse = await runStdioSession(
      [
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'memory_correct',
            arguments: { id: initId, content: 'Updated rollout summary' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'memory_delete',
            arguments: { id: initId, confirm: false },
          },
        },
      ],
      { homeDir: daemon.homeDir, env: { TLMEMORY_HARNESS: 'opencode' } },
    )

    const corrected = parseToolText(correctAndRefuse.responses[0].result)
    expect(corrected.content).toBe('Updated rollout summary')

    const refused = correctAndRefuse.responses[1].result as { isError?: boolean }
    expect(refused.isError).toBe(true)
    expect(daemon.db.getNode(initId)).not.toBeNull()

    // Now confirm: true actually removes the node.
    const confirmedDelete = await runStdioSession(
      [
        {
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'memory_delete',
            arguments: { id: initId, confirm: true },
          },
        },
      ],
      { homeDir: daemon.homeDir, env: { TLMEMORY_HARNESS: 'opencode' } },
    )

    const deleted = parseToolText(confirmedDelete.responses[0].result)
    expect(deleted.success).toBe(true)
    expect(daemon.db.getNode(initId)).toBeNull()
  })

  it('returns structured MCP tool error when daemon is unreachable without crashing loop', async () => {
    const deadPort = await getFreePort()
    const secretToken = 'super-secret-do-not-leak-999'

    // Case 1: ensureDaemon returns null
    const res1 = await runStdioSession(
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'memory_status', arguments: {} },
        },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
      ],
      { ensureDaemonFn: async () => null },
    )
    expect(res1.responses).toHaveLength(2)
    const errResult1 = res1.responses[0].result as { isError?: boolean; content: Array<{ text: string }> }
    expect(errResult1.isError).toBe(true)
    expect(parseToolText(errResult1)).toMatchObject({ ok: false, error: 'tlmemory daemon unreachable' })
    expect(res1.responses[1]).toEqual({ jsonrpc: '2.0', id: 2, result: {} })

    // Case 2: daemon client connection refused
    const res2 = await runStdioSession(
      [
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'memory_search', arguments: { query: 'hello' } },
        },
        { jsonrpc: '2.0', id: 11, method: 'ping' },
      ],
      {
        client: new DaemonClient({
          baseUrl: `http://127.0.0.1:${deadPort}`,
          token: secretToken,
          timeoutMs: 400,
        }),
      },
    )
    expect(res2.responses).toHaveLength(2)
    const errResult2 = res2.responses[0].result as { isError?: boolean; content: Array<{ text: string }> }
    expect(errResult2.isError).toBe(true)
    expect(errResult2.content[0].text).not.toContain(secretToken)
    expect(parseToolText(errResult2)).toMatchObject({ ok: false })
    expect(res2.responses[1]).toEqual({ jsonrpc: '2.0', id: 11, result: {} })
  })

  it('handles malformed JSON, unknown methods, and unknown tools cleanly on stdout', async () => {
    const { responses } = await runStdioSession([
      '{not valid json',
      { jsonrpc: '2.0', id: 1, method: 'nonexistent/method' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } },
      { jsonrpc: '2.0', id: 3, method: 'ping' },
    ])

    expect(responses[0].error?.code).toBe(-32700)
    expect(responses[1].error?.code).toBe(-32601)
    expect(responses[2].error?.code).toBe(-32602)
    expect(responses[3]).toEqual({ jsonrpc: '2.0', id: 3, result: {} })
  })

  it('calls ensureDaemon lazily once on success and retries after null failure', async () => {
    const daemon = await createRunningDaemon()
    const ensureLazy = vi.fn(async () => ({ baseUrl: daemon.baseUrl, token: daemon.token }))
    await runStdioSession(
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_status', arguments: {} } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memory_status', arguments: {} } },
      ],
      { ensureDaemonFn: ensureLazy },
    )
    expect(ensureLazy).toHaveBeenCalledTimes(1)

    const ensureRetry = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ baseUrl: daemon.baseUrl, token: daemon.token })
    const retryRes = await runStdioSession(
      [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_status', arguments: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_status', arguments: {} } },
      ],
      { ensureDaemonFn: ensureRetry },
    )
    expect(ensureRetry).toHaveBeenCalledTimes(2)
    expect((retryRes.responses[0].result as { isError?: boolean }).isError).toBe(true)
    expect(parseToolText(retryRes.responses[1].result).ok).toBe(true)
  })

  it('refuses memory_consolidate compact: true unless dryRun: false without calling daemon', async () => {
    const daemon = await createRunningDaemon()
    const fetchSpy = vi.fn(globalThis.fetch)
    const client = new DaemonClient({
      baseUrl: daemon.baseUrl,
      token: daemon.token,
      fetchImpl: fetchSpy,
    })

    const res = await runStdioSession(
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'memory_consolidate', arguments: { compact: true } },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'memory_consolidate', arguments: { compact: true, dryRun: true } },
        },
      ],
      { client },
    )

    for (const r of res.responses) {
      const result = r.result as { isError?: boolean }
      expect(result.isError).toBe(true)
      expect(String(parseToolText(r.result).error)).toMatch(/dry-run/i)
    }
    const consolidateCalls = fetchSpy.mock.calls.filter(([url]) =>
      String(url).endsWith('/api/consolidate'),
    )
    expect(consolidateCalls).toHaveLength(0)
  })

  it('prevents tlmemory_delete with tree_scope: project from matching or deleting a global node', async () => {
    const daemon = await createRunningDaemon()
    const globalLeaf = daemon.db.createLeaf('global', 'manual', 'foo', 'Global rule foo', ['foo'])
    daemon.db.applyNodeV3Fields(globalLeaf.id, { visibility: 'global', scope: 'core' })

    const fetchSpy = vi.fn(globalThis.fetch)
    const client = new DaemonClient({
      baseUrl: daemon.baseUrl,
      token: daemon.token,
      fetchImpl: fetchSpy,
    })

    const res = await runStdioSession(
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'tlmemory_delete',
            arguments: { rule_name: 'foo', tree_scope: 'project', confirm: true },
          },
        },
      ],
      { client },
    )

    const result = res.responses[0].result as { isError?: boolean }
    expect(result.isError).toBe(true)
    expect(daemon.db.getNode(globalLeaf.id)).not.toBeNull()

    const listCall = fetchSpy.mock.calls.find(([url]) => String(url).includes('/api/nodes?'))
    expect(listCall).toBeDefined()
    expect(String(listCall![0])).toContain('visibility=workspace')
    const deleteCalls = fetchSpy.mock.calls.filter(
      ([, init]) => String(init?.method ?? '').toUpperCase() === 'DELETE',
    )
    expect(deleteCalls).toHaveLength(0)
  })
})
