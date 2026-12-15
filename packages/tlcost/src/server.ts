// packages/tlcost/src/server.ts
//
// 面板的数据端点。客户端 bundle 跑在渲染进程里，拿不到文件系统，也没有通用的
// 宿主 RPC 通道（只有 remote.settings 那三条），所以这里起一个**只绑回环**的小
// HTTP 服务，客户端跨源 fetch。
//
// 安全面刻意做窄：
//  - 只监听 127.0.0.1（不绑 0.0.0.0，局域网看不见）；
//  - Host 必须是回环主机名（挡 DNS rebinding）；
//  - Origin 用 URL 解析后严格比较 hostname（子串匹配会被
//    `http://evil-127.0.0.1.attacker.com` 绕过），另放行 `dsh-app:`；
//  - 只读：非 GET 一律 405；
//  - 报告不含系统提示原文，只有标签与 token。

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { buildReport, breakDownSessions, type ReportOptions, type SessionBreakdown } from './report.js'
import type { Report } from './types.js'

export const DEFAULT_PORT = 4893
const REPORT_TTL_MS = 60_000
const BREAKDOWN_TTL_MS = 5 * 60_000
const BREAKDOWN_LIMIT = 40

export interface ReportSnapshot extends Report {
  toolTaxTotal: number
  toolTaxCount: number
}

export interface BreakdownSnapshot {
  at: number
  window: { days: number; from: string; to: string }
  sessions: SessionBreakdown[]
  warnings: string[]
}

export interface TlcostServer {
  port: number
  close: () => Promise<void>
}

interface StartOptions {
  port?: number
  host?: string
  defaults?: Partial<ReportOptions>
}

/** 只把面板需要的字段送出去：analyses 是几十 MB 的解析结果，不出去。 */
export function snapshot(report: ReturnType<typeof buildReport>): ReportSnapshot {
  return {
    window: report.window,
    coefficient: report.coefficient,
    calibration: report.calibration,
    rows: report.rows,
    context: report.context,
    totals: report.totals,
    advice: report.advice,
    warnings: report.warnings,
    toolTaxTotal: report.toolTax.total,
    toolTaxCount: report.toolTax.count,
  }
}

const reportCache = new Map<number, { at: number; value: ReportSnapshot }>()
let breakdownCache: { at: number; days: number; value: BreakdownSnapshot } | null = null
let breakdownInFlight: { days: number; promise: Promise<BreakdownSnapshot> } | null = null

export function clearServerCaches(): void {
  reportCache.clear()
  breakdownCache = null
  breakdownInFlight = null
}

function reportSnapshot(days: number, options: Partial<ReportOptions>, fresh: boolean): ReportSnapshot {
  const now = Date.now()
  if (!fresh) {
    const hit = reportCache.get(days)
    if (hit !== undefined && now - hit.at < REPORT_TTL_MS) return hit.value
  }
  const value = snapshot(buildReport({ ...options, days }))
  reportCache.set(days, { at: now, value })
  return value
}

async function breakdownSnapshot(days: number, options: Partial<ReportOptions>, fresh: boolean): Promise<BreakdownSnapshot> {
  const now = Date.now()
  if (!fresh && breakdownCache !== null && breakdownCache.days === days && now - breakdownCache.at < BREAKDOWN_TTL_MS) {
    return breakdownCache.value
  }
  // 连点刷新不该叠出多次 20 秒解压：同一天的并发请求共用同一个 promise
  if (!fresh && breakdownInFlight !== null && breakdownInFlight.days === days) return breakdownInFlight.promise

  const promise = (async () => {
    const report = buildReport({ ...options, days, maxSessions: BREAKDOWN_LIMIT })
    const value: BreakdownSnapshot = {
      at: Date.now(),
      window: { days: report.window.days, from: report.window.from, to: report.window.to },
      sessions: breakDownSessions(report.analyses),
      warnings: report.warnings,
    }
    breakdownCache = { at: Date.now(), days, value }
    return value
  })()

  breakdownInFlight = { days, promise }
  try {
    return await promise
  } finally {
    if (breakdownInFlight !== null && breakdownInFlight.promise === promise) breakdownInFlight = null
  }
}

function loopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

export function isAllowedHost(host: string | undefined): boolean {
  if (host === undefined) return false
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
  return loopbackHostname(name)
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true // 同源/无 Origin（curl、probe）
  if (origin.startsWith('dsh-app:')) return true
  try {
    const url = new URL(origin)
    return loopbackHostname(url.hostname)
  } catch {
    return false
  }
}

function send(response: ServerResponse, status: number, body: unknown, origin?: string): void {
  const payload = JSON.stringify(body)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }
  if (origin !== undefined && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Vary'] = 'Origin'
  }
  response.writeHead(status, headers)
  response.end(payload)
}

export function startServer(options: StartOptions = {}): Promise<TlcostServer | null> {
  const port = options.port ?? DEFAULT_PORT
  const host = options.host ?? '127.0.0.1'
  const defaults = options.defaults ?? {}
  if (port === 0) return Promise.resolve(null)

  return new Promise((resolve) => {
    const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
      const origin = request.headers.origin
      if (!isAllowedHost(request.headers.host)) {
        send(response, 403, { error: 'forbidden host' })
        return
      }
      if (!isAllowedOrigin(origin)) {
        send(response, 403, { error: 'forbidden origin' })
        return
      }
      if (request.method !== 'GET') {
        send(response, 405, { error: 'read-only' }, origin)
        return
      }
      const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`)
      const daysParam = Number(url.searchParams.get('days') ?? '7')
      const days = Number.isFinite(daysParam) && daysParam >= 1 ? Math.min(90, Math.round(daysParam)) : (defaults.days ?? 7)
      const fresh = url.searchParams.get('fresh') === '1'

      if (url.pathname === '/api/health') {
        send(response, 200, { ok: true, service: 'tlcost' }, origin)
        return
      }
      if (url.pathname === '/api/report') {
        const started = Date.now()
        try {
          const value = reportSnapshot(days, defaults, fresh)
          send(response, 200, { ...value, ms: Date.now() - started }, origin)
        } catch (error) {
          send(response, 500, { error: (error as Error).message }, origin)
        }
        return
      }
      if (url.pathname === '/api/breakdown') {
        try {
          const value = await breakdownSnapshot(days, defaults, fresh)
          send(response, 200, value, origin)
        } catch (error) {
          send(response, 500, { error: (error as Error).message }, origin)
        }
        return
      }
      send(response, 404, { error: 'not found' }, origin)
    })

    server.once('error', () => resolve(null)) // 端口被占用：不抛，面板只是没有数据
    server.listen(port, host, () => {
      const address = server.address() as AddressInfo | null
      resolve({
        port: address?.port ?? port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
            server.closeAllConnections?.()
          }),
      })
    })
  })
}
