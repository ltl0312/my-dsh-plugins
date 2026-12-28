// packages/tlmemory/src/daemon/tlembed-ensure.ts
// Non-blocking loopback auto-starter for local `tlembed` so Antigravity/Codex still have
// vector search even when DSH is not running. Never interferes with an already-listening DSH
// backend and stops only the child process it spawned on daemon shutdown.

import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { EmbeddingConfigV3 } from '../core/types.js'
import { DEFAULT_EMBEDDING_BASE_URL } from '../core/vector-provider.js'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const DEFAULT_PROBE_TIMEOUT_MS = 350

export interface LoopbackEndpoint {
  host: string
  port: number
}

export interface EnsureTlembedOptions {
  explicitEntry?: string
  probeTimeoutMs?: number
  spawnImpl?: typeof spawn
  probeImpl?: (host: string, port: number, timeoutMs: number) => Promise<boolean>
  existsImpl?: (filePath: string) => boolean
  env?: NodeJS.ProcessEnv
}

export interface EnsureTlembedResult {
  state:
    | 'disabled'
    | 'non_loopback'
    | 'already_listening'
    | 'entry_missing'
    | 'spawned'
    | 'spawn_failed'
  host?: string
  port?: number
  entry?: string
  child?: ChildProcess
  stop?: () => void
  error?: string
}

/** Parses `baseUrl` and returns `{ host, port }` only if it targets loopback. */
export function parseLoopbackEndpoint(baseUrl?: string): LoopbackEndpoint | null {
  const raw = (baseUrl && baseUrl.trim()) || DEFAULT_EMBEDDING_BASE_URL
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const hostname = parsed.hostname.toLowerCase()
    if (!LOOPBACK_HOSTS.has(hostname)) return null
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === 'https:' ? 443 : 80
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
    const host = hostname === 'localhost' ? '127.0.0.1' : hostname.replace(/^\[|\]$/g, '')
    return { host, port }
  } catch {
    return null
  }
}

/** Fast TCP reachability probe (does not depend on `/health` or `/v1/models`). */
export function probeLoopbackPort(
  host: string,
  port: number,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const socket = net.createConnection({ host, port })
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

/** Resolves the sibling `packages/tlembed/dist/index.js` entrypoint when installed in this workspace. */
export function resolveTlembedEntry(
  explicitEntry?: string,
  existsImpl: (filePath: string) => boolean = fs.existsSync,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const candidates: string[] = []
  if (explicitEntry && explicitEntry.trim()) candidates.push(path.resolve(explicitEntry.trim()))
  if (env.TLMEMORY_TLEMBED_ENTRY && env.TLMEMORY_TLEMBED_ENTRY.trim()) {
    candidates.push(path.resolve(env.TLMEMORY_TLEMBED_ENTRY.trim()))
  }
  const currentDir =
    typeof __dirname !== 'undefined' ? __dirname : path.dirname(fileURLToPath(import.meta.url))
  candidates.push(path.resolve(currentDir, '../../tlembed/dist/index.js'))
  candidates.push(path.resolve(currentDir, '../../../tlembed/dist/index.js'))

  for (const candidate of candidates) {
    try {
      if (existsImpl(candidate)) return candidate
    } catch {
      /* ignore unreadable candidate */
    }
  }
  return null
}

/** Minimal ESM bootstrap executed in the spawned child; reads entry URL & port from env to avoid quoting bugs. */
export const TLEMBED_CHILD_BOOTSTRAP = [
  "const url = process.env.TLMEMORY_TLEMBED_URL;",
  "const port = Number(process.env.TLMEMORY_TLEMBED_PORT || '17890');",
  "if (!url) process.exit(1);",
  "const mod = await import(url);",
  "const ctx = { tools: { register: () => () => {} }, logger: {}, effect: () => {} };",
  "const dispose = await mod.apply(ctx, { enabled: true, port, autoStart: true, idleTimeoutSec: 600, threads: 2 });",
  "const shutdown = () => { try { dispose?.(); } catch {} setTimeout(() => process.exit(0), 200).unref(); };",
  "process.once('SIGTERM', shutdown);",
  "process.once('SIGINT', shutdown);",
].join(' ')

/**
 * Ensures a loopback `tlembed` backend is listening.
 * Safe no-op when disabled, pointing to a remote host, already listening (e.g. DSH), or missing entry.
 */
export async function ensureLocalTlembed(
  embeddingCfg?: EmbeddingConfigV3,
  opts: EnsureTlembedOptions = {},
): Promise<EnsureTlembedResult> {
  if (embeddingCfg?.enabled === false) {
    return { state: 'disabled' }
  }
  const endpoint = parseLoopbackEndpoint(embeddingCfg?.baseUrl)
  if (!endpoint) {
    return { state: 'non_loopback' }
  }
  const probe = opts.probeImpl ?? probeLoopbackPort
  const timeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  if (await probe(endpoint.host, endpoint.port, timeoutMs)) {
    return { state: 'already_listening', host: endpoint.host, port: endpoint.port }
  }
  const entry = resolveTlembedEntry(opts.explicitEntry, opts.existsImpl, opts.env)
  if (!entry) {
    return { state: 'entry_missing', host: endpoint.host, port: endpoint.port }
  }

  const spawnFn = opts.spawnImpl ?? spawn
  try {
    const child = spawnFn(process.execPath, ['--input-type=module', '-e', TLEMBED_CHILD_BOOTSTRAP], {
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...(opts.env ?? process.env),
        TLMEMORY_TLEMBED_URL: pathToFileURL(entry).href,
        TLMEMORY_TLEMBED_PORT: String(endpoint.port),
      },
    })
    child.on?.('error', () => {})
    child.unref?.()

    const stop = (): void => {
      try {
        if (!child.killed && child.exitCode === null) {
          child.kill('SIGTERM')
        }
      } catch {
        /* ignore */
      }
    }
    return {
      state: 'spawned',
      host: endpoint.host,
      port: endpoint.port,
      entry,
      child,
      stop,
    }
  } catch (err) {
    return {
      state: 'spawn_failed',
      host: endpoint.host,
      port: endpoint.port,
      entry,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
