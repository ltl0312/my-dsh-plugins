// packages/tlmemory/src/daemon/client.ts
// Fail-open HTTP client, daemon discovery file helpers (0600), and lease-coordinated single-flight autostart.

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultHomeDir, ensureAuthToken } from '../core/config-store.js'
import type { L1Result } from '../core/pipeline/l1.js'
import type { RecallRequest, RecallResponse } from '../core/recall.js'
import type { ReflectRequest, ReflectResponse } from '../core/reflect.js'
import type { MemoryNodeV3 } from '../core/types.js'
import { acquireLease } from './survey-lease.js'

const DAEMON_INFO_FILE = 'daemon.json'
const START_LOCK_DIR = 'daemon-start.lock'
const DEFAULT_WAIT_MS = 5_000
const DEFAULT_LEASE_TTL_MS = 10_000
const DEFAULT_CLIENT_TIMEOUT_MS = 3_000
const POLL_INTERVAL_MS = 75

export interface DaemonDiscoveryInfo {
  pid: number
  port: number
  host: string
  baseUrl: string
  dbPath?: string
  version: string
  startedAt: number
}

export interface DaemonClientOptions {
  baseUrl: string
  token: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface DaemonResponse<T> {
  ok: boolean
  status: number
  data: T | null
  error?: string
}

export interface EnsureDaemonOptions {
  homeDir?: string
  daemonScript?: string
  dbPath?: string
  port?: number
  waitMs?: number
  leaseTtlMs?: number
  nonBlocking?: boolean
  spawnFn?: typeof spawn
  env?: NodeJS.ProcessEnv
}

export function daemonInfoPath(homeDir?: string): string {
  return path.join(defaultHomeDir(homeDir), DAEMON_INFO_FILE)
}

export function readDaemonInfo(homeDir?: string): DaemonDiscoveryInfo | null {
  try {
    const raw = fs.readFileSync(daemonInfoPath(homeDir), 'utf8')
    const parsed = JSON.parse(raw) as Partial<DaemonDiscoveryInfo>
    if (
      typeof parsed.port !== 'number' ||
      !Number.isInteger(parsed.port) ||
      parsed.port <= 0 ||
      typeof parsed.baseUrl !== 'string' ||
      !parsed.baseUrl.startsWith('http://127.0.0.1:')
    ) {
      return null
    }
    return {
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      port: parsed.port,
      host: '127.0.0.1',
      baseUrl: parsed.baseUrl,
      dbPath: typeof parsed.dbPath === 'string' ? parsed.dbPath : undefined,
      version: typeof parsed.version === 'string' ? parsed.version : '3.0.0',
      startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
    }
  } catch {
    return null
  }
}

export function writeDaemonInfo(homeDir: string, info: DaemonDiscoveryInfo): void {
  const resolvedHome = defaultHomeDir(homeDir)
  fs.mkdirSync(resolvedHome, { recursive: true, mode: 0o700 })
  const targetPath = path.join(resolvedHome, DAEMON_INFO_FILE)
  const tmpPath = path.join(
    resolvedHome,
    `.${DAEMON_INFO_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  )
  try {
    const fd = fs.openSync(tmpPath, 'w', 0o600)
    try {
      fs.writeFileSync(fd, `${JSON.stringify(info, null, 2)}\n`, 'utf8')
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.chmodSync(tmpPath, 0o600)
    } catch {
      /* best effort on Windows */
    }
    fs.renameSync(tmpPath, targetPath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      /* ignore */
    }
    throw err
  }
}

export function removeDaemonInfo(homeDir: string, expectedPid?: number): void {
  const targetPath = daemonInfoPath(homeDir)
  if (expectedPid !== undefined) {
    const current = readDaemonInfo(homeDir)
    if (current && current.pid !== expectedPid) return
  }
  try {
    fs.unlinkSync(targetPath)
  } catch {
    /* ignore */
  }
}

function sanitizeClientError(err: unknown, secret?: string): string {
  const message = err instanceof Error ? err.message : String(err ?? 'request failed')
  return secret ? message.split(secret).join('[REDACTED]') : message
}

/** Probes `GET <baseUrl>/api/health` without auth. Returns true iff service is `tlmemory` and `ok: true`. */
export async function probeHealth(
  baseUrl: string,
  timeoutMs = 500,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const cleanBase = baseUrl.replace(/\/+$/, '')
    const res = await fetchImpl(`${cleanBase}/api/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status !== 200) return false
    const body = (await res.json()) as { ok?: unknown; service?: unknown }
    return body?.ok === true && body?.service === 'tlmemory'
  } catch {
    return false
  }
}

function resolveDefaultDaemonScript(): string | null {
  const currentDir =
    typeof __dirname !== 'undefined' ? __dirname : path.dirname(fileURLToPath(import.meta.url))
  for (const name of ['daemon.js', 'daemon.cjs', 'main.js', 'main.cjs', 'main.mjs']) {
    const candidate = path.join(currentDir, name)
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function discoverHealthyUrl(homeDir: string, fallbackPort?: number): Promise<string | null> {
  const info = readDaemonInfo(homeDir)
  if (info && (await probeHealth(info.baseUrl, 450))) {
    return info.baseUrl
  }
  if (typeof fallbackPort === 'number' && Number.isInteger(fallbackPort) && fallbackPort > 0) {
    const url = `http://127.0.0.1:${fallbackPort}`
    if (await probeHealth(url, 350)) return url
  }
  return null
}

/**
 * Lease-coordinated single-flight daemon autostart.
 * Concurrent callers race on `acquireLease(<homeDir>/daemon-start.lock)`:
 * only the lease holder spawns a detached silent daemon child process;
 * other callers poll until the daemon becomes healthy or `waitMs` elapses.
 * Fails open returning `null` on error, timeout, or when `TLMEMORY_DISABLE_HOOKS=1`.
 */
export async function ensureDaemon(
  opts: EnsureDaemonOptions = {},
): Promise<{ baseUrl: string; token: string } | null> {
  if (process.env.TLMEMORY_DISABLE_HOOKS === '1') return null
  try {
    const homeDir = defaultHomeDir(opts.homeDir)
    const token = ensureAuthToken(homeDir)
    const waitMs = typeof opts.waitMs === 'number' && opts.waitMs > 0 ? opts.waitMs : DEFAULT_WAIT_MS
    const leaseTtlMs =
      typeof opts.leaseTtlMs === 'number' && opts.leaseTtlMs > 0 ? opts.leaseTtlMs : DEFAULT_LEASE_TTL_MS
    const deadline = Date.now() + waitMs

    const existing = await discoverHealthyUrl(homeDir, opts.port)
    if (existing) return { baseUrl: existing, token }

    const daemonScript = opts.daemonScript ?? resolveDefaultDaemonScript()
    if (!daemonScript || !fs.existsSync(daemonScript)) return null

    const lockDir = path.join(homeDir, START_LOCK_DIR)
    const spawnFn = opts.spawnFn ?? spawn
    let spawned = false

    while (Date.now() < deadline) {
      const lease = acquireLease(lockDir, leaseTtlMs)
      if (lease) {
        try {
          const alreadyUp = await discoverHealthyUrl(homeDir, opts.port)
          if (alreadyUp) return { baseUrl: alreadyUp, token }

          if (!spawned) {
            const args = [daemonScript, 'start', '--home', homeDir]
            if (typeof opts.port === 'number' && Number.isInteger(opts.port) && opts.port > 0) {
              args.push('--port', String(opts.port))
            }
            if (opts.dbPath) {
              args.push('--db', opts.dbPath)
            }
            const baseEnv = opts.env ?? process.env
            const spawnEnv = process.versions.electron
              ? { ...baseEnv, ELECTRON_RUN_AS_NODE: '1' }
              : baseEnv
            const child = spawnFn(process.execPath, args, {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
              env: spawnEnv,
            })
            child.on('error', () => {})
            child.unref()
            spawned = true
          }

          if (opts.nonBlocking) return null

          let lastRenew = Date.now()
          while (Date.now() < deadline) {
            const url = await discoverHealthyUrl(homeDir, opts.port)
            if (url) return { baseUrl: url, token }
            if (Date.now() - lastRenew > Math.max(200, leaseTtlMs / 3)) {
              lease.renew()
              lastRenew = Date.now()
            }
            await sleep(POLL_INTERVAL_MS)
          }
          return null
        } finally {
          lease.release()
        }
      }

      if (opts.nonBlocking) return null

      // Another contender holds the startup lease; poll until healthy or lease frees/expires.
      const url = await discoverHealthyUrl(homeDir, opts.port)
      if (url) return { baseUrl: url, token }
      await sleep(POLL_INTERVAL_MS)
    }

    const finalUrl = await discoverHealthyUrl(homeDir, opts.port)
    return finalUrl ? { baseUrl: finalUrl, token } : null
  } catch {
    return null
  }
}

/** Fail-open authenticated HTTP client for the tlmemory loopback daemon. */
export class DaemonClient {
  private readonly baseUrl: string
  private readonly token: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(options: DaemonClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.token = options.token
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  public async health(timeoutMs = Math.min(this.timeoutMs, 1_000)): Promise<boolean> {
    return probeHealth(this.baseUrl, timeoutMs, this.fetchImpl)
  }

  public async request<T>(
    method: string,
    route: string,
    body?: unknown,
    opts: { timeoutMs?: number } = {},
  ): Promise<DaemonResponse<T>> {
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.token}`,
      }
      let payload: string | undefined
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json'
        payload = JSON.stringify(body)
      }
      const res = await this.fetchImpl(`${this.baseUrl}${route.startsWith('/') ? route : `/${route}`}`, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs),
      })
      const text = await res.text()
      let parsed: unknown = null
      if (text.trim().length > 0) {
        try {
          parsed = JSON.parse(text)
        } catch {
          parsed = null
        }
      }
      if (!res.ok) {
        const errMsg =
          parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error: unknown }).error === 'string'
            ? (parsed as { error: string }).error
            : `HTTP ${res.status}`
        return {
          ok: false,
          status: res.status,
          data: null,
          error: sanitizeClientError(errMsg, this.token),
        }
      }
      return { ok: true, status: res.status, data: parsed as T }
    } catch (err) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: sanitizeClientError(err, this.token),
      }
    }
  }

  public async status(): Promise<Record<string, unknown> | null> {
    const res = await this.request<Record<string, unknown>>('GET', '/api/status')
    return res.ok ? res.data : null
  }

  public async getNodes(
    params: Record<string, string | number | boolean | undefined> = {},
  ): Promise<MemoryNodeV3[] | null> {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) qs.set(k, String(v))
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    const res = await this.request<{ data?: MemoryNodeV3[] }>('GET', `/api/nodes${suffix}`)
    return res.ok && res.data && Array.isArray(res.data.data) ? res.data.data : null
  }

  public async createNode(body: Record<string, unknown>): Promise<MemoryNodeV3 | null> {
    const res = await this.request<{ data?: MemoryNodeV3 }>('POST', '/api/nodes', body)
    return res.ok && res.data?.data ? res.data.data : null
  }

  public async recall(req: RecallRequest): Promise<RecallResponse | null> {
    const res = await this.request<RecallResponse>('POST', '/api/recall', req)
    return res.ok ? res.data : null
  }

  public async reflect(req: ReflectRequest): Promise<ReflectResponse | null> {
    const res = await this.request<ReflectResponse>('POST', '/api/reflect', req)
    return res.ok ? res.data : null
  }

  public async retain(req: Record<string, unknown>): Promise<L1Result | null> {
    const res = await this.request<L1Result>('POST', '/api/retain', req, {
      timeoutMs: Math.max(this.timeoutMs, 30_000),
    })
    return res.ok ? res.data : null
  }

  public async importJsonl(body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const res = await this.request<Record<string, unknown>>('POST', '/api/import', body)
    return res.ok ? res.data : null
  }

  public async shutdown(): Promise<boolean> {
    const res = await this.request<{ ok?: boolean }>('POST', '/api/admin/shutdown', {})
    return res.ok
  }
}
