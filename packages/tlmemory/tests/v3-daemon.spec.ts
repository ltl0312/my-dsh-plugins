import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import {
  assertImportPathAllowed,
  validateHostOrigin,
  verifyBearerToken,
} from '../src/daemon/auth.js'
import { DaemonClient, ensureDaemon } from '../src/daemon/client.js'
import { SerialTaskQueue } from '../src/daemon/queue.js'
import { DaemonServer, type DaemonServerOptions } from '../src/daemon/server.js'
import { createDaemonServer } from '../src/daemon/main.js'
import { acquireLease } from '../src/daemon/survey-lease.js'
import { MemoryDB } from '../src/core/db.js'
import { MarkdownStore } from '../src/core/markdown-store.js'
import { RecallStateStore } from '../src/core/lifecycle/recall-state.js'

const tempDirs: string[] = []
const activeServers: DaemonServer[] = []
const activeDbs: MemoryDB[] = []
const activeWs: WebSocket[] = []
const shutdownTargets: Array<{ baseUrl: string; token: string }> = []

function makeTempDir(prefix = 'tlmemory-v3-daemon-'): string {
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

async function createRunningDaemon(opts: {
  token?: string
  allowDirs?: string[]
  useFileDb?: boolean
  distPath?: string
  llm?: DaemonServerOptions['llm']
} = {}): Promise<{
  server: DaemonServer
  db: MemoryDB
  homeDir: string
  dbPath: string
  token: string
  baseUrl: string
  port: number
  recallState: RecallStateStore
}> {
  const homeDir = makeTempDir('tlmemory-daemon-home-')
  const dbPath = opts.useFileDb ? path.join(homeDir, 'tlmemory.db') : ':memory:'
  const db = new MemoryDB(dbPath)
  activeDbs.push(db)
  const recallState = new RecallStateStore(path.join(homeDir, 'recall-state.json'))
  const token = opts.token ?? 'test-secret-token-abcdef0123456789'
  const port = await getFreePort()

  const server = new DaemonServer({
    db,
    dbPath,
    homeDir,
    port,
    token,
    recallState,
    llm: opts.llm,
    importAllowDirs: opts.allowDirs,
    distPath: opts.distPath,
    logLevel: 'silent',
  })
  activeServers.push(server)
  const outcome = await server.start()
  expect(outcome).toBe('bound')

  return {
    server,
    db,
    homeDir,
    dbPath,
    token,
    baseUrl: server.getBaseUrl(),
    port: server.getPort(),
    recallState,
  }
}

function rawHttpRequest(
  urlStr: string,
  options: {
    method?: string
    headers?: Record<string, string>
    body?: string
  } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr)
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          data += chunk
        })
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

function wsUpgradeStatus(urlStr: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(urlStr, { headers })
    activeWs.push(ws)
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('WebSocket upgrade timed out'))
    }, 3000)
    ws.on('open', () => {
      clearTimeout(timer)
      ws.close()
      resolve(101)
    })
    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timer)
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    ws.on('error', () => {
      // unexpected-response already handles HTTP rejections
    })
  })
}

afterEach(async () => {
  for (const ws of activeWs.splice(0)) {
    try {
      ws.terminate()
    } catch {
      /* ignore */
    }
  }
  for (const target of shutdownTargets.splice(0)) {
    try {
      await fetch(`${target.baseUrl}/api/admin/shutdown`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${target.token}` },
        signal: AbortSignal.timeout(1500),
      })
    } catch {
      /* ignore */
    }
  }
  for (const server of activeServers.splice(0)) {
    await server.stop()
  }
  for (const db of activeDbs.splice(0)) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best effort on Windows */
    }
  }
})

describe('daemon auth helpers', () => {
  it('validates loopback Host and Origin allowlist strictly including IPv6 and dsh-app://app', () => {
    expect(validateHostOrigin({ headers: { host: '127.0.0.1:4890' } }).ok).toBe(true)
    expect(validateHostOrigin({ headers: { host: 'localhost:4890', origin: 'http://localhost:3000' } }).ok).toBe(true)
    expect(validateHostOrigin({ headers: { host: '[::1]:4890', origin: 'http://[::1]:5173' } }).ok).toBe(true)
    expect(validateHostOrigin({ headers: { host: '127.0.0.1:4890', origin: 'dsh-app://app' } }).ok).toBe(true)

    expect(validateHostOrigin({ headers: { host: 'evil.example.com:4890' } }).ok).toBe(false)
    expect(validateHostOrigin({ headers: { host: '127.0.0.1:4890', origin: 'http://evil-127.0.0.1.attacker.com' } }).ok).toBe(false)
    expect(validateHostOrigin({ headers: { host: '127.0.0.1:4890', origin: 'null' } }).ok).toBe(false)
    expect(validateHostOrigin({ headers: { host: '127.0.0.1:4890', origin: 'dsh-app://evil' } }).ok).toBe(false)
  })

  it('verifies bearer tokens via Authorization, X-TLMemory-Token, and WS-only query token', () => {
    const expected = 'secret-value-123456'
    expect(verifyBearerToken({ headers: { authorization: `Bearer ${expected}` }, url: '/api/nodes' }, expected)).toBe(true)
    expect(verifyBearerToken({ headers: { 'x-tlmemory-token': expected }, url: '/api/nodes' }, expected)).toBe(true)
    expect(verifyBearerToken({ headers: {}, url: `/api/nodes?token=${expected}` }, expected)).toBe(false)
    expect(
      verifyBearerToken({ headers: {}, url: `/ws?token=${expected}` }, expected, { allowQueryToken: true }),
    ).toBe(true)
    expect(verifyBearerToken({ headers: { authorization: 'Bearer wrong' }, url: '/api/nodes' }, expected)).toBe(false)
  })

  it('restricts import paths via realpath prefix check', () => {
    const root = makeTempDir('tlmemory-import-check-')
    const allowed = path.join(root, 'allowed')
    const outside = path.join(root, 'outside')
    fs.mkdirSync(allowed, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    const goodFile = path.join(allowed, 'facts.jsonl')
    const badFile = path.join(outside, 'secret.jsonl')
    fs.writeFileSync(goodFile, '{"content":"ok"}\n', 'utf8')
    fs.writeFileSync(badFile, '{"content":"no"}\n', 'utf8')

    expect(assertImportPathAllowed(goodFile, [allowed])).toBe(fs.realpathSync(goodFile))
    expect(() => assertImportPathAllowed(badFile, [allowed])).toThrow()
    expect(() => assertImportPathAllowed(path.join(allowed, '..', 'outside', 'secret.jsonl'), [allowed])).toThrow()
    // Prefix collision check: allowed-evil must not match allowed
    const prefixSibling = path.join(root, 'allowed-evil')
    fs.mkdirSync(prefixSibling, { recursive: true })
    const siblingFile = path.join(prefixSibling, 'x.jsonl')
    fs.writeFileSync(siblingFile, '{"content":"no"}\n', 'utf8')
    expect(() => assertImportPathAllowed(siblingFile, [allowed])).toThrow()
  })
})

describe('survey lease & serial queue', () => {
  it('acquires, blocks fresh contender, renews, releases, and reclaims stale lock older than TTL', () => {
    const dir = makeTempDir('tlmemory-lease-')
    const lockDir = path.join(dir, 'start.lock')

    const first = acquireLease(lockDir, 200)
    expect(first).not.toBeNull()
    expect(acquireLease(lockDir, 200)).toBeNull()

    first!.renew()
    first!.release()
    expect(fs.existsSync(lockDir)).toBe(false)

    // Create a stale lock older than TTL
    const stale = acquireLease(lockDir, 50)
    expect(stale).not.toBeNull()
    const ownerFile = path.join(lockDir, 'owner.json')
    const past = new Date(Date.now() - 10_000)
    fs.utimesSync(ownerFile, past, past)
    fs.utimesSync(lockDir, past, past)

    const reclaimed = acquireLease(lockDir, 50)
    expect(reclaimed).not.toBeNull()
    // Old owner releasing must NOT delete reclaimed owner's lock
    stale!.release()
    expect(fs.existsSync(lockDir)).toBe(true)
    reclaimed!.release()
    expect(fs.existsSync(lockDir)).toBe(false)
  })

  it('runs queued tasks strictly sequentially without stalling on errors', async () => {
    const queue = new SerialTaskQueue()
    const order: string[] = []
    const p1 = queue.enqueue('one', async () => {
      order.push('1-start')
      await new Promise((r) => setTimeout(r, 20))
      order.push('1-end')
      return 1
    })
    const p2 = queue.enqueue('two', async () => {
      order.push('2-start')
      throw new Error('boom')
    })
    const p3 = queue.enqueue('three', async () => {
      order.push('3-start')
      return 3
    })
    expect(await p1).toBe(1)
    await expect(p2).rejects.toThrow('boom')
    expect(await p3).toBe(3)
    expect(order).toEqual(['1-start', '1-end', '2-start', '3-start'])
  })
})

describe('DaemonServer HTTP/WS security & routes', () => {
  it('serves GET /api/health unauthenticated with zero memory content', async () => {
    const { db, baseUrl } = await createRunningDaemon()
    db.createLeaf('global', ['secret'], 'Private Fact', 'TOP_SECRET_MEMORY_BODY_XYZ', ['secret'])

    const res = await rawHttpRequest(`${baseUrl}/api/health`)
    expect(res.status).toBe(200)
    const body = JSON.parse(res.body) as Record<string, unknown>
    expect(body).toEqual({ ok: true, service: 'tlmemory', version: '3.0.0' })
    expect(res.body).not.toContain('TOP_SECRET_MEMORY_BODY_XYZ')
    expect(res.body).not.toContain('Private Fact')
  })

  it('rejects unauthenticated requests on all protected endpoints and WS upgrade', async () => {
    const { baseUrl, port, token } = await createRunningDaemon()

    const rNodes = await rawHttpRequest(`${baseUrl}/api/nodes`)
    expect(rNodes.status).toBe(401)

    const rRecall = await rawHttpRequest(`${baseUrl}/api/recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'hello' }),
    })
    expect(rRecall.status).toBe(401)

    const rCreate = await rawHttpRequest(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'x', content: 'y', scope: 'global' }),
    })
    expect(rCreate.status).toBe(401)

    const rImport = await rawHttpRequest(`${baseUrl}/api/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath: '/etc/passwd' }),
    })
    expect(rImport.status).toBe(401)

    // Query token must NOT authorize HTTP endpoints
    const rQueryToken = await rawHttpRequest(`${baseUrl}/api/nodes?token=${token}`)
    expect(rQueryToken.status).toBe(401)

    // WS upgrade without token rejected with 401
    expect(await wsUpgradeStatus(`ws://127.0.0.1:${port}/`)).toBe(401)
    // WS upgrade with disallowed Origin rejected with 403
    expect(
      await wsUpgradeStatus(`ws://127.0.0.1:${port}/?token=${token}`, {
        Origin: 'https://evil.example.com',
      }),
    ).toBe(403)
    // WS upgrade with valid ?token= succeeds
    expect(await wsUpgradeStatus(`ws://127.0.0.1:${port}/?token=${token}`)).toBe(101)
  })

  it('enforces import allowlist (403 on outside/traversal) and imports valid JSONL inside allowlist', async () => {
    const outsideDir = makeTempDir('tlmemory-import-outside-')
    const outsideFile = path.join(outsideDir, 'outside.jsonl')
    fs.writeFileSync(outsideFile, JSON.stringify({ title: 'Leak', content: 'nope' }) + '\n', 'utf8')

    const { baseUrl, homeDir, token } = await createRunningDaemon()
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }

    const rOutside = await rawHttpRequest(`${baseUrl}/api/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ filePath: outsideFile }),
    })
    expect(rOutside.status).toBe(403)

    const traversal = path.join(homeDir, '..', path.basename(outsideDir), 'outside.jsonl')
    const rTraversal = await rawHttpRequest(`${baseUrl}/api/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ filePath: traversal }),
    })
    expect(rTraversal.status).toBe(403)

    const insideFile = path.join(homeDir, 'import-valid.jsonl')
    fs.writeFileSync(
      insideFile,
      [
        JSON.stringify({ title: 'Imported Rule', content: 'Use pnpm exclusively', bankId: 'global', path: 'rules' }),
        JSON.stringify({ title: 'Second Fact', content: 'SQLite uses node:sqlite', bankId: 'global', path: 'stack' }),
      ].join('\n') + '\n',
      'utf8',
    )

    const rOk = await rawHttpRequest(`${baseUrl}/api/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ filePath: insideFile }),
    })
    expect(rOk.status).toBe(200)
    const okBody = JSON.parse(rOk.body) as { imported: number; skipped: number }
    expect(okBody.imported).toBe(2)
    expect(okBody.skipped).toBe(0)

    const rList = await rawHttpRequest(`${baseUrl}/api/nodes`, {
      headers: { 'X-TLMemory-Token': token },
    })
    expect(rList.status).toBe(200)
    expect(rList.body).toContain('Use pnpm exclusively')
  })

  it('escapes formula prefixes in CSV export and supports core CRUD/pages/recall/reflect routes', async () => {
    const { baseUrl, port, token, recallState } = await createRunningDaemon({ useFileDb: true })
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }

    // Open WS listener to verify broadcast events
    const receivedEvents: Array<{ type: string }> = []
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    activeWs.push(ws)
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve())
      ws.on('error', reject)
    })
    ws.on('message', (data) => {
      try {
        receivedEvents.push(JSON.parse(data.toString()) as { type: string })
      } catch {
        /* ignore */
      }
    })

    // Create node with formula prefixes
    const rCreate = await rawHttpRequest(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        scope: 'global',
        path: 'csv',
        title: '=CMD|calc',
        content: '+12345 @SUM(A1) -evil',
      }),
    })
    expect(rCreate.status).toBe(201)
    const created = (JSON.parse(rCreate.body) as { data: { id: string } }).data

    const rCsv = await rawHttpRequest(`${baseUrl}/api/nodes?format=csv`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(rCsv.status).toBe(200)
    expect(rCsv.headers['content-type']).toContain('text/csv')
    expect(rCsv.body).toContain("'=CMD|calc")
    expect(rCsv.body).toContain("'+12345 @SUM(A1) -evil")

    // Also verify leading '@' and '-' get escaped independently
    await rawHttpRequest(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ scope: 'global', path: 'csv', title: '@at', content: '-dash' }),
    })
    const rCsv2 = await rawHttpRequest(`${baseUrl}/api/nodes?format=csv`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(rCsv2.body).toContain("'@at")
    expect(rCsv2.body).toContain("'-dash")

    // Update, pending status, recall, reflect, pages, status, cost, snapshot, cleanup-retired
    const rPut = await rawHttpRequest(`${baseUrl}/api/nodes/${created.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: 'Updated daemon fact port 4890' }),
    })
    expect(rPut.status).toBe(200)

    const rPatch = await rawHttpRequest(`${baseUrl}/api/nodes/${created.id}/status`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'pending' }),
    })
    expect(rPatch.status).toBe(200)
    await rawHttpRequest(`${baseUrl}/api/nodes/${created.id}/status`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'confirmed' }),
    })

    recallState.registerPending('sess-1', [created.id])
    recallState.ack('sess-1', [created.id])
    recallState.recordUsage('sess-1', [created.id])

    const rUsage = await rawHttpRequest(`${baseUrl}/api/recall-usage?sessionId=sess-1`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(rUsage.status).toBe(200)
    expect(JSON.parse(rUsage.body).usage[created.id]).toBe(1)

    const rRecalled = await rawHttpRequest(`${baseUrl}/api/session-recalled?sessionId=sess-1`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(rRecalled.status).toBe(200)
    expect(JSON.parse(rRecalled.body).sentIds).toContain(created.id)

    const rPagePut = await rawHttpRequest(`${baseUrl}/api/pages`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        bank_id: 'global',
        scope: 'core',
        family: 'work',
        slug: 'daemon-overview',
        title: 'Daemon Overview',
        body: 'Runs on 127.0.0.1:4890',
      }),
    })
    expect(rPagePut.status).toBe(200)
    const pageId = (JSON.parse(rPagePut.body) as { data: { id: string } }).data.id
    expect((await rawHttpRequest(`${baseUrl}/api/pages/${pageId}`, { headers })).status).toBe(200)
    expect((await rawHttpRequest(`${baseUrl}/api/pages`, { headers })).status).toBe(200)

    const rRecall = await rawHttpRequest(`${baseUrl}/api/recall`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: 'daemon fact port 4890', sessionId: 'sess-2' }),
    })
    expect(rRecall.status).toBe(200)

    const rReflect = await rawHttpRequest(`${baseUrl}/api/reflect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: 'daemon fact port 4890' }),
    })
    expect(rReflect.status).toBe(200)

    expect((await rawHttpRequest(`${baseUrl}/api/status`, { headers })).status).toBe(200)
    expect((await rawHttpRequest(`${baseUrl}/api/cost`, { headers })).status).toBe(200)
    expect((await rawHttpRequest(`${baseUrl}/api/projects`, { headers })).status).toBe(200)
    expect((await rawHttpRequest(`${baseUrl}/api/partitions`, { headers })).status).toBe(200)
    expect(
      (await rawHttpRequest(`${baseUrl}/api/snapshot`, { method: 'POST', headers, body: '{}' })).status,
    ).toBe(200)
    expect(
      (
        await rawHttpRequest(`${baseUrl}/api/cleanup-retired`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ dryRun: true }),
        })
      ).status,
    ).toBe(200)

    // Allow microtask/socket flush for WS events
    await new Promise((r) => setTimeout(r, 80))
    const types = new Set(receivedEvents.map((e) => e.type))
    expect(types.has('TREE_CHANGED')).toBe(true)
    expect(types.has('PAGE_UPDATED')).toBe(true)
    expect(types.has('MEMORY_HITS')).toBe(true)

    const rDel = await rawHttpRequest(`${baseUrl}/api/nodes/${created.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(rDel.status).toBe(200)
  })
})

describe('ensureDaemon single-flight & fail-open DaemonClient', () => {
  it('spawns exactly one detached child process for three concurrent ensureDaemon calls', async () => {
    const homeDir = makeTempDir('tlmemory-ensuredaemon-')
    const port = await getFreePort()
    const countFile = path.join(homeDir, 'spawns.log')
    const stubScript = path.join(homeDir, 'stub-daemon.mjs')

    fs.writeFileSync(
      stubScript,
      `
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const args = process.argv.slice(2)
const readArg = (flag) => {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}
const homeDir = readArg('--home')
const port = Number(readArg('--port') || 0)
fs.appendFileSync(path.join(homeDir, 'spawns.log'), process.pid + '\\n', 'utf8')
const token = fs.readFileSync(path.join(homeDir, 'auth.token'), 'utf8').trim()

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, service: 'tlmemory', version: '3.0.0' }))
    return
  }
  if (req.method === 'POST' && req.url === '/api/admin/shutdown') {
    if (req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401)
      res.end('unauthorized')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
    setTimeout(() => { server.close(); process.exit(0) }, 20)
    return
  }
  res.writeHead(404)
  res.end()
})

// Small delay so concurrent callers hit the lease while startup is in flight
setTimeout(() => {
  server.listen(port, '127.0.0.1', () => {
    const addr = server.address()
    const boundPort = addr.port
    const info = {
      pid: process.pid,
      port: boundPort,
      host: '127.0.0.1',
      baseUrl: 'http://127.0.0.1:' + boundPort,
      version: '3.0.0',
      startedAt: Date.now(),
    }
    fs.writeFileSync(path.join(homeDir, 'daemon.json'), JSON.stringify(info), { mode: 0o600 })
  })
}, 150)
`,
      'utf8',
    )

    const results = await Promise.all([
      ensureDaemon({ homeDir, daemonScript: stubScript, port, waitMs: 5000 }),
      ensureDaemon({ homeDir, daemonScript: stubScript, port, waitMs: 5000 }),
      ensureDaemon({ homeDir, daemonScript: stubScript, port, waitMs: 5000 }),
    ])

    expect(results[0]).not.toBeNull()
    expect(results[1]).not.toBeNull()
    expect(results[2]).not.toBeNull()
    expect(results[0]!.baseUrl).toBe(`http://127.0.0.1:${port}`)
    expect(results[1]!.baseUrl).toBe(results[0]!.baseUrl)
    expect(results[2]!.baseUrl).toBe(results[0]!.baseUrl)
    expect(results[0]!.token).toBeTruthy()
    shutdownTargets.push(results[0]!)

    const spawns = fs.readFileSync(countFile, 'utf8').trim().split(/\r?\n/).filter(Boolean)
    expect(spawns).toHaveLength(1)

    const healthRes = await fetch(`${results[0]!.baseUrl}/api/health`)
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toEqual({ ok: true, service: 'tlmemory', version: '3.0.0' })
  })

  it('fails open cleanly without throwing when daemon is unreachable', async () => {
    const port = await getFreePort()
    const client = new DaemonClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token: 'unused-token',
      timeoutMs: 300,
    })

    await expect(client.health()).resolves.toBe(false)
    await expect(client.status()).resolves.toBeNull()
    await expect(client.recall({ query: 'test' })).resolves.toBeNull()
    await expect(client.reflect({ query: 'test' })).resolves.toBeNull()
    await expect(client.getNodes()).resolves.toBeNull()
    const raw = await client.request('GET', '/api/status')
    expect(raw.ok).toBe(false)
    expect(raw.data).toBeNull()
    expect(raw.error).not.toContain('unused-token')
  })
})

describe('review fix regressions', () => {
  it('returns 400 invalid JSON body for malformed JSON on mutating routes', async () => {
    const { baseUrl, token } = await createRunningDaemon()
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }

    const rConsolidate = await rawHttpRequest(`${baseUrl}/api/consolidate`, {
      method: 'POST',
      headers,
      body: '{bad json',
    })
    expect(rConsolidate.status).toBe(400)
    expect(JSON.parse(rConsolidate.body)).toEqual({ ok: false, error: 'invalid JSON body' })

    const rArray = await rawHttpRequest(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers,
      body: '[1,2,3]',
    })
    expect(rArray.status).toBe(400)
    expect(JSON.parse(rArray.body)).toEqual({ ok: false, error: 'invalid JSON body' })
  })

  it('persists v3 fields on POST /api/nodes even when extKey is omitted', async () => {
    const { baseUrl, token } = await createRunningDaemon()
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }

    const rCreate = await rawHttpRequest(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        bankId: 'proj-alpha',
        scope: 'work',
        path: 'rules',
        title: 'Strict Rule: pnpm',
        content: 'Use pnpm only',
        status: 'pending',
        pinned: true,
        memType: 'project_rule',
        harness: 'codex',
        factKind: 'world',
        tags: ['pnpm', 'policy'],
        sessionId: 'sess-codex-1',
        metadata: { ticket: 'TLM-7' },
      }),
    })
    expect(rCreate.status).toBe(201)
    const created = (JSON.parse(rCreate.body) as { data: Record<string, unknown> }).data
    expect(created.name).toBe('Strict Rule: pnpm')
    expect(created.status).toBe('pending')
    expect(created.is_pinned).toBe(1)
    expect(created.mem_type).toBe('project_rule')
    expect(created.origin_harness).toBe('codex')
    expect(created.fact_kind).toBe('world')
    expect(created.origin_session).toBe('sess-codex-1')
    expect(created.scope).toBe('work')
    expect(created.metadata).toEqual({ ticket: 'TLM-7' })

    const rRead = await rawHttpRequest(`${baseUrl}/api/nodes?bankId=proj-alpha&status=pending`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(rRead.status).toBe(200)
    const rows = (JSON.parse(rRead.body) as { data: Array<Record<string, unknown>> }).data
    const match = rows.find((n) => n.id === created.id)
    expect(match).toBeDefined()
    expect(match!.status).toBe('pending')
    expect(match!.is_pinned).toBe(1)
    expect(match!.mem_type).toBe('project_rule')
    expect(match!.origin_harness).toBe('codex')
    expect(match!.tags).toContain('pnpm')
  })

  it('rolls back POST /api/import atomically when an error occurs mid-import and commits valid batches', async () => {
    const { baseUrl, homeDir, db, token } = await createRunningDaemon()
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }
    const importFile = path.join(homeDir, 'atomic-batch.jsonl')
    fs.writeFileSync(
      importFile,
      [
        JSON.stringify({ title: 'Batch One', content: 'First fact', bankId: 'atomic-bank', path: 'a' }),
        JSON.stringify({ title: 'Batch Two', content: 'Second fact', bankId: 'atomic-bank', path: 'b' }),
      ].join('\n') + '\n',
      'utf8',
    )

    const origUpsert = db.upsertByExtKey.bind(db)
    let calls = 0
    const spy = vi.spyOn(db, 'upsertByExtKey').mockImplementation((input) => {
      calls += 1
      if (calls === 2) throw new Error('simulated mid-import failure')
      return origUpsert(input)
    })

    const rFail = await rawHttpRequest(`${baseUrl}/api/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ filePath: importFile }),
    })
    spy.mockRestore()

    expect(rFail.status).toBe(500)
    const failBody = JSON.parse(rFail.body) as { ok: boolean; imported: number }
    expect(failBody.ok).toBe(false)
    expect(failBody.imported).toBe(0)
    expect(db.listNodesFiltered({ bankId: 'atomic-bank', leavesOnly: true })).toHaveLength(0)

    const rOk = await rawHttpRequest(`${baseUrl}/api/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ filePath: importFile }),
    })
    expect(rOk.status).toBe(200)
    expect((JSON.parse(rOk.body) as { imported: number }).imported).toBe(2)
    expect(db.listNodesFiltered({ bankId: 'atomic-bank', leavesOnly: true })).toHaveLength(2)
  })

  it('serves static files with case-insensitive drive prefix matching on Windows', async () => {
    const distDir = makeTempDir('tlmemory-dist-case-')
    fs.writeFileSync(path.join(distDir, 'index.html'), '<h1>ok</h1>', 'utf8')
    const flippedDist =
      process.platform === 'win32' && /^[A-Za-z]:/.test(distDir)
        ? (distDir[0] === distDir[0].toUpperCase() ? distDir[0].toLowerCase() : distDir[0].toUpperCase()) +
          distDir.slice(1)
        : distDir

    const { baseUrl, token } = await createRunningDaemon({ distPath: flippedDist })
    const rOk = await rawHttpRequest(`${baseUrl}/`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(rOk.status).toBe(200)
    expect(rOk.body).toBe('<h1>ok</h1>')

    const rTraverse = await rawHttpRequest(`${baseUrl}/../secret.txt`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect([403, 200]).toContain(rTraverse.status)
    // Verify URL normalization or raw traversal never escapes distDir
    if (rTraverse.status === 200) {
      expect(rTraverse.body).toBe('<h1>ok</h1>')
    }
  })

  it('does not delete a replaced lock when stale handle releases', () => {
    const dir = makeTempDir('tlmemory-lease-race-')
    const lockDir = path.join(dir, 'start.lock')
    const ownerFile = path.join(lockDir, 'owner.json')

    const handle = acquireLease(lockDir, 5_000)
    expect(handle).not.toBeNull()

    // Simulate another contender having replaced owner.json
    const current = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as { token: string }
    fs.writeFileSync(ownerFile, JSON.stringify({ ...current, token: 'different-owner-token' }), 'utf8')

    handle!.release()
    expect(fs.existsSync(lockDir)).toBe(true)
    const after = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as { token: string }
    expect(after.token).toBe('different-owner-token')
  })

  it('wires markdownStore via main.ts so persona-chat.md is injected read-only on POST /api/recall for codex', async () => {
    const homeDir = makeTempDir('tlmemory-main-persona-')
    new MarkdownStore(homeDir).writePersona(
      'chat',
      { family: 'chat' },
      'Prefers concise TypeScript reviews and pnpm.\n',
    )
    const created = createDaemonServer({ command: 'start', home: homeDir, db: ':memory:', port: 0 })
    activeServers.push(created.server)
    activeDbs.push(created.db)
    expect(await created.server.start()).toBe('bound')

    const token = fs.readFileSync(path.join(homeDir, 'auth.token'), 'utf8').trim()
    const res = await rawHttpRequest(`${created.server.getBaseUrl()}/api/recall`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query: 'typescript reviews', harness: 'codex' }),
    })
    expect(res.status).toBe(200)
    const body = JSON.parse(res.body) as { text: string; personaIncluded?: boolean }
    expect(body.personaIncluded).toBe(true)
    expect(body.text).toContain('<user-persona source="persona-chat.md" readonly="true">')
    expect(body.text).toContain('Prefers concise TypeScript reviews and pnpm.')
  })

  it('defaults POST /api/consolidate with {} to dryRun: true without mutating the DB', async () => {
    const mockLlm = {
      complete: vi.fn().mockImplementation(async (req: { prompt: string }) => {
        const match = /"cluster_id"\s*:\s*"([^"]+)"/.exec(req.prompt)
        const cid = match ? match[1] : 'c0'
        return {
          text: JSON.stringify({
            summaries: [
              {
                cluster_id: cid,
                name: 'Merged Summary',
                summary: 'Consolidated summary of duplicate pnpm package manager rules across the project.',
              },
            ],
          }),
          provider: 'mock',
          model: 'mock-model',
        }
      }),
    }
    const { baseUrl, db, token } = await createRunningDaemon({ llm: mockLlm })
    db.upsertLeaf('repo:cons', ['rules', 'pkg'], 'pnpm rule alpha', 'Use pnpm strictly in repo alpha', ['pnpm', 'install'])
    db.upsertLeaf('repo:cons', ['rules', 'pkg'], 'pnpm rule beta', 'Use pnpm strictly in repo beta', ['pnpm', 'install'])
    const before = db.listNodesFiltered({ bankId: 'repo:cons', leavesOnly: true, includeHistorical: true })
    expect(before).toHaveLength(2)

    const res = await rawHttpRequest(`${baseUrl}/api/consolidate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    })
    expect(res.status).toBe(200)
    const body = JSON.parse(res.body) as { ok: boolean; dryRun: boolean; applied: unknown[] }
    expect(body.ok).toBe(true)
    expect(body.dryRun).toBe(true)
    expect(body.applied).toEqual([])

    const after = db.listNodesFiltered({ bankId: 'repo:cons', leavesOnly: true, includeHistorical: true })
    expect(after).toHaveLength(2)
    expect(after.every((n) => n.status === 'confirmed')).toBe(true)
  })
})
