// packages/tlmemory/src/daemon/main.ts
// CLI entrypoint for the single-instance tlmemory v3 daemon: start | status | stop.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultHomeDir, ensureAuthToken, loadConfig } from '../core/config-store.js'
import { MemoryDB } from '../core/db.js'
import { MarkdownStore } from '../core/markdown-store.js'
import { LlmClient } from '../core/pipeline/llm-client.js'
import {
  probeHealth,
  readDaemonInfo,
  removeDaemonInfo,
  writeDaemonInfo,
} from './client.js'
import { DAEMON_VERSION, DaemonServer } from './server.js'
import { ensureLocalTlembed } from './tlembed-ensure.js'
import type { TLMemoryConfigV3 } from '../core/types.js'

export interface ParsedDaemonArgs {
  command: 'start' | 'status' | 'stop'
  port?: number
  home?: string
  db?: string
}

export function parseDaemonArgs(argv: readonly string[]): ParsedDaemonArgs {
  let command: 'start' | 'status' | 'stop' = 'start'
  let port: number | undefined
  let home: string | undefined
  let db: string | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === 'start' || arg === 'status' || arg === 'stop') {
      command = arg
      continue
    }
    if (arg === '--port' && argv[i + 1] !== undefined) {
      const num = Number.parseInt(argv[++i], 10)
      if (Number.isInteger(num) && num > 0 && num <= 65535) port = num
      continue
    }
    if (arg.startsWith('--port=')) {
      const num = Number.parseInt(arg.slice('--port='.length), 10)
      if (Number.isInteger(num) && num > 0 && num <= 65535) port = num
      continue
    }
    if (arg === '--home' && argv[i + 1] !== undefined) {
      home = argv[++i]
      continue
    }
    if (arg.startsWith('--home=')) {
      home = arg.slice('--home='.length)
      continue
    }
    if (arg === '--db' && argv[i + 1] !== undefined) {
      db = argv[++i]
      continue
    }
    if (arg.startsWith('--db=')) {
      db = arg.slice('--db='.length)
    }
  }

  return { command, port, home, db }
}

function readExistingToken(homeDir: string): string | null {
  try {
    const token = fs.readFileSync(path.join(homeDir, 'auth.token'), 'utf8').trim()
    return token.length > 0 ? token : null
  } catch {
    return null
  }
}

export function createDaemonServer(
  args: ParsedDaemonArgs,
  onShutdown?: () => void,
): { server: DaemonServer; db: MemoryDB; dbPath: string; homeDir: string; config: TLMemoryConfigV3 } {
  const homeDir = defaultHomeDir(args.home)
  const cfg = loadConfig({ homeDir })
  const dbPath = args.db ?? cfg.dbPath
  const port = args.port ?? cfg.serverPort
  const token = ensureAuthToken(homeDir)

  const db = new MemoryDB(dbPath)
  const markdownStore = new MarkdownStore(homeDir)
  const distillChain =
    Array.isArray(cfg.distillChain) && cfg.distillChain.length > 0
      ? cfg.distillChain.filter((r) => r && typeof r === 'object' && r.kind === 'openai-compat')
      : cfg.distill.kind === 'openai-compat'
        ? [cfg.distill]
        : []
  const layerRoutes = cfg.layerRoutes && Object.keys(cfg.layerRoutes).length > 0 ? cfg.layerRoutes : undefined
  const hasUsableLayerRoute =
    layerRoutes !== undefined &&
    Object.values(layerRoutes).some((entry) => {
      const list = Array.isArray(entry) ? entry : [entry]
      return list.some((r) => r && typeof r === 'object' && r.kind === 'openai-compat')
    })
  const llm =
    distillChain.length > 0 || hasUsableLayerRoute
      ? new LlmClient({ db, distillChain, layerRoutes })
      : null

  const server = new DaemonServer({
    db,
    dbPath,
    homeDir,
    port,
    token,
    config: cfg,
    llm,
    markdownStore,
    onShutdown,
  })
  return { server, db, dbPath, homeDir, config: cfg }
}

async function runStart(args: ParsedDaemonArgs): Promise<number> {
  let cleanedUp = false
  let server: DaemonServer | null = null
  let db: MemoryDB | null = null
  let stopTlembed: (() => void) | null = null
  let homeDir = defaultHomeDir(args.home)

  const cleanupAndExit = async (code: number): Promise<void> => {
    if (cleanedUp) return
    cleanedUp = true
    removeDaemonInfo(homeDir, process.pid)
    try {
      stopTlembed?.()
    } catch {
      /* ignore */
    }
    try {
      await server?.stop()
    } catch {
      /* ignore */
    }
    try {
      db?.close()
    } catch {
      /* ignore */
    }
    process.exit(code)
  }

  const created = createDaemonServer(args, () => {
    void cleanupAndExit(0)
  })
  server = created.server
  db = created.db
  homeDir = created.homeDir
  const dbPath = created.dbPath

  const outcome = await server.start()
  if (outcome === 'delegated') {
    db.close()
    return 0
  }
  if (outcome !== 'bound') {
    db.close()
    return 1
  }

  writeDaemonInfo(homeDir, {
    pid: process.pid,
    port: server.getPort(),
    host: '127.0.0.1',
    baseUrl: server.getBaseUrl(),
    dbPath,
    version: DAEMON_VERSION,
    startedAt: Date.now(),
  })

  // Fire-and-forget: start local loopback tlembed only when unreachable (e.g. DSH not open).
  void ensureLocalTlembed(created.config.embedding).then((res) => {
    if (res.stop && !cleanedUp) {
      stopTlembed = res.stop
    } else if (res.stop && cleanedUp) {
      res.stop()
    }
  })

  process.once('SIGINT', () => {
    void cleanupAndExit(0)
  })
  process.once('SIGTERM', () => {
    void cleanupAndExit(0)
  })
  // Keep alive until signal or POST /api/admin/shutdown.
  await new Promise<void>(() => {})
  return 0
}

async function runStatus(args: ParsedDaemonArgs): Promise<number> {
  const homeDir = defaultHomeDir(args.home)
  const info = readDaemonInfo(homeDir)
  if (!info || !(await probeHealth(info.baseUrl, 500))) {
    process.stdout.write(`${JSON.stringify({ running: false })}\n`)
    return 1
  }
  process.stdout.write(
    `${JSON.stringify({
      running: true,
      pid: info.pid,
      port: info.port,
      baseUrl: info.baseUrl,
      version: info.version,
    })}\n`,
  )
  return 0
}

async function runStop(args: ParsedDaemonArgs): Promise<number> {
  const homeDir = defaultHomeDir(args.home)
  const info = readDaemonInfo(homeDir)
  if (!info) {
    process.stdout.write(`${JSON.stringify({ stopped: true, reason: 'not_running' })}\n`)
    return 0
  }

  const healthyBefore = await probeHealth(info.baseUrl, 500)
  if (!healthyBefore) {
    removeDaemonInfo(homeDir, info.pid)
    process.stdout.write(`${JSON.stringify({ stopped: true, reason: 'stale_discovery' })}\n`)
    return 0
  }

  const token = readExistingToken(homeDir)
  if (!token) {
    process.stdout.write(`${JSON.stringify({ stopped: false, reason: 'missing_token' })}\n`)
    return 1
  }

  try {
    await fetch(`${info.baseUrl}/api/admin/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    })
  } catch {
    /* verify below */
  }

  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    if (!(await probeHealth(info.baseUrl, 300))) {
      removeDaemonInfo(homeDir, info.pid)
      process.stdout.write(`${JSON.stringify({ stopped: true })}\n`)
      return 0
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }

  process.stdout.write(`${JSON.stringify({ stopped: false, reason: 'timeout' })}\n`)
  return 1
}

export async function runDaemonCli(argv: readonly string[]): Promise<number> {
  const args = parseDaemonArgs(argv)
  if (args.command === 'status') return runStatus(args)
  if (args.command === 'stop') return runStop(args)
  return runStart(args)
}

function isMainModule(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMainModule()) {
  void runDaemonCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
