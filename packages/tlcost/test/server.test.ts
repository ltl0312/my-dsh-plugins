import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { request as httpRequest } from 'node:http'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { clearServerCaches, isAllowedHost, isAllowedOrigin, snapshot, startServer, type TlcostServer } from '../src/server.js'
import { buildReport } from '../src/report.js'
import { sessionLines, tempRoot, writeSession } from './fixture.js'

const roots: string[] = []
let server: TlcostServer | null = null
let base = ''

function scratch(): string {
  const dir = tempRoot()
  roots.push(dir)
  return dir
}

async function pickPort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = 49_000 + Math.floor(Math.random() * 8_000)
    const candidate = await startServer({ port, defaults: {} })
    if (candidate !== null) {
      await candidate.close()
      return port
    }
  }
  throw new Error('找不到空闲端口')
}

beforeAll(async () => {
  const root = scratch()
  const work = scratch()
  writeSession(root, { id: 'session-served', lines: sessionLines('session-served', { turns: 2 }) })
  clearServerCaches()
  server = await startServer({
    port: await pickPort(),
    defaults: { days: 7, sessionsRoot: root, ledgerPath: join(work, 'missing.json'), cachePath: join(work, 'cache.json') },
  })
  if (server === null) throw new Error('面板端点没起来')
  base = `http://127.0.0.1:${server.port}`
})

afterAll(async () => {
  await server?.close()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('面板端点', () => {
  it('/api/health 报服务名', async () => {
    const response = await fetch(`${base}/api/health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, service: 'tlcost' })
  })

  it('/api/report 给出归因快照（不含会话原文）', async () => {
    const response = await fetch(`${base}/api/report?days=7`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body.rows).toBeInstanceOf(Array)
    expect(body.context).toBeInstanceOf(Array)
    expect(typeof body.coefficient).toBe('number')
    expect(JSON.stringify(body)).not.toContain('格拉默共和国铁骑兵团')
  })

  it('/api/breakdown 给出逐会话拆解', async () => {
    const response = await fetch(`${base}/api/breakdown?days=7`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { sessions: Array<{ id: string }> }
    expect(body.sessions.length).toBeGreaterThan(0)
    expect(body.sessions[0].id).toBe('session-served')
  })

  it('只读：非 GET 一律 405', async () => {
    const response = await fetch(`${base}/api/report`, { method: 'POST' })
    expect(response.status).toBe(405)
  })

  it('陌生 Host 头一律 403（防 DNS rebinding）', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        { host: '127.0.0.1', port: server!.port, path: '/api/health', headers: { host: 'evil.example.com' } },
        (response) => {
          response.resume()
          resolve(response.statusCode ?? 0)
        },
      )
      request.on('error', reject)
      request.end()
    })
    expect(status).toBe(403)
  })

  it('Host / Origin 白名单只认回环', () => {
    expect(isAllowedHost('127.0.0.1:4893')).toBe(true)
    expect(isAllowedHost('localhost:4893')).toBe(true)
    expect(isAllowedHost('evil-127.0.0.1.attacker.com')).toBe(false)
    expect(isAllowedHost(undefined)).toBe(false)
    expect(isAllowedOrigin('http://127.0.0.1:64616')).toBe(true)
    expect(isAllowedOrigin('dsh-app://settings')).toBe(true)
    expect(isAllowedOrigin('http://evil-127.0.0.1.attacker.com')).toBe(false)
    expect(isAllowedOrigin(undefined)).toBe(true)
  })

  it('snapshot 只放汇总，不放 analyses', () => {
    const root = scratch()
    const work = scratch()
    writeSession(root, { id: 'session-shape', lines: sessionLines('session-shape', { turns: 1 }) })
    const report = buildReport({ days: 7, sessionsRoot: root, ledgerPath: join(work, 'missing.json'), cachePath: join(work, 'cache.json') })
    const shape = snapshot(report)
    expect(shape).not.toHaveProperty('analyses')
    expect(shape.window.requests).toBe(1)
  })
})
