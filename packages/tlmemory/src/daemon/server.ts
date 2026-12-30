// packages/tlmemory/src/daemon/server.ts
// Single-instance loopback-only (127.0.0.1) HTTP + WebSocket daemon server for tlmemory v3.
// Security baseline:
//   - Only GET /api/health is unauthenticated (returns { ok: true, service: 'tlmemory', version: '3.0.0' }).
//   - Every other HTTP route and WS upgrade validates Host/Origin allowlist AND constant-time bearer token.
//   - POST /api/import enforces fs.realpathSync allowlist.
//   - CSV export escapes formula prefixes (=, +, -, @, \t, \r).

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { defaultHomeDir } from '../core/config-store.js'
import type { ListNodesFilter, ListPagesFilter, MemoryDB, UpsertByExtKeyInput } from '../core/db.js'
import { RecallStateStore } from '../core/lifecycle/recall-state.js'
import { RetireJournal } from '../core/lifecycle/retire-journal.js'
import { seedGitLog } from '../core/lifecycle/seed.js'
import { cleanupRetired, createVerifiedSnapshot } from '../core/lifecycle/snapshot.js'
import { MarkdownStore } from '../core/markdown-store.js'
import { runCompaction } from '../core/pipeline/compactor.js'
import { MemoryConsolidatorV3 } from '../core/pipeline/consolidator.js'
import { runL1Distill, type L1Message } from '../core/pipeline/l1.js'
import { getL2PendingCount, runL2Scenes, type L2Result } from '../core/pipeline/l2.js'
import { getL3PendingCount, runL3Persona, type L3Result } from '../core/pipeline/l3.js'
import type { LlmClient } from '../core/pipeline/llm-client.js'
import { RouteHealthStore } from '../core/pipeline/route-health.js'
import { TriggerController } from '../core/pipeline/trigger.js'
import { RecallEngine, type RecallRequest } from '../core/recall.js'
import { reflect, type ReflectRequest } from '../core/reflect.js'
import { reindexAll } from '../core/reindex.js'
import type {
  FactKind,
  MemoryFamily,
  MemoryStatusV3,
  MemoryVisibility,
  TLMemoryConfigV3,
} from '../core/types.js'
import { VectorChannel } from '../core/vector-channel.js'
import { resolveEmbeddingProvider, type EmbeddingProvider } from '../core/vector-provider.js'
import type { MemoryPartition } from '../partition.js'
import { isFetchForbiddenPort, type ServerStartOutcome } from '../server.js'
import {
  assertImportPathAllowed,
  defaultImportAllowDirs,
  escapeCsvCell,
  ImportPathError,
  isAllowedOrigin,
  isWithinDir,
  validateHostOrigin,
  verifyBearerToken,
} from './auth.js'
import { SerialTaskQueue } from './queue.js'

export const DAEMON_VERSION = '3.0.0'
const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_PORT = 4890
const MAX_PORT_ATTEMPTS = 10
const MAX_BODY_BYTES = 1024 * 1024
const MAX_IMPORT_BYTES = 16 * 1024 * 1024
const CORS_ALLOW_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
const CORS_ALLOW_HEADERS = 'Content-Type, Authorization, X-TLMemory-Token'
const VALID_PARTITIONS = new Set<string>(['core', 'work', 'rp', 'lore'])
const VALID_FAMILIES = new Set<string>(['chat', 'work'])
const VALID_VISIBILITIES = new Set<string>(['global', 'workspace'])
const VALID_FACT_KINDS = new Set<string>(['world', 'experience', 'observation'])
const VALID_STATUSES = new Set<string>(['confirmed', 'pending', 'merged', 'superseded', 'retired'])

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

const CSV_COLUMNS = [
  'id',
  'tree_type',
  'bank_id',
  'family',
  'visibility',
  'scope',
  'char_id',
  'path',
  'name',
  'mem_type',
  'status',
  'validity',
  'is_leaf',
  'is_pinned',
  'reinforce_count',
  'source',
  'keywords',
  'tags',
  'content',
  'created_at',
  'updated_at',
] as const

export type DaemonEvent =
  | { type: 'MEMORY_HITS'; treeType: string; hitNodeIds: string[]; timestamp: number }
  | { type: 'TREE_CHANGED'; treeType: string; timestamp: number }
  | {
      type: 'DISTILL_STATUS'
      status: 'running' | 'completed' | 'partial' | 'failed'
      bankId?: string
      receiptId?: string
      detail?: string
      timestamp: number
    }
  | { type: 'PAGE_UPDATED'; bankId: string; pageId: string; slug: string; timestamp: number }

export interface DaemonServerOptions {
  db: MemoryDB
  dbPath?: string
  homeDir?: string
  port?: number
  token: string
  config?: TLMemoryConfigV3
  llm?: Pick<LlmClient, 'complete'> | null
  vectorProvider?: EmbeddingProvider | null
  recallState?: RecallStateStore | null
  routeHealth?: RouteHealthStore | null
  retireJournal?: RetireJournal | null
  markdownStore?: MarkdownStore | null
  importAllowDirs?: string[]
  distPath?: string
  logLevel?: TLMemoryConfigV3['logLevel']
  autoLayerMinMessages?: number
  autoLayerIdleFlushMs?: number
  onShutdown?: () => void
}

function resolveDefaultWebDist(): string {
  const currentDir =
    typeof __dirname !== 'undefined' ? __dirname : path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(currentDir, '../../web/dist')
}

function parseBoolParam(raw: string | null): boolean {
  if (!raw) return false
  const norm = raw.trim().toLowerCase()
  return norm === '1' || norm === 'true' || norm === 'yes'
}

function parseIntParam(raw: string | null): number | undefined {
  if (!raw || !/^-?\d+$/.test(raw.trim())) return undefined
  const num = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(num) ? num : undefined
}

function parseCsvParam(raw: string | null): string[] | undefined {
  if (!raw) return undefined
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return items.length > 0 ? items : undefined
}

function parseKeywords(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((x) => String(x ?? '').trim()).filter(Boolean)
  if (typeof raw === 'string') {
    return raw
      .split(/[\s,]+/)
      .map((x) => x.trim())
      .filter(Boolean)
  }
  return []
}

function safeDecodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw)
    if (!decoded || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
      return null
    }
    return decoded
  } catch {
    return null
  }
}

export class DaemonServer {
  private readonly db: MemoryDB
  private readonly dbPath: string
  private readonly homeDir: string
  private readonly basePort: number
  private readonly token: string
  private readonly config?: TLMemoryConfigV3
  private readonly llm: Pick<LlmClient, 'complete'> | null
  private readonly vectorProvider: EmbeddingProvider | null
  private readonly vectorChannel: VectorChannel | null
  private readonly recallState: RecallStateStore
  private readonly routeHealth: RouteHealthStore
  private readonly retireJournal: RetireJournal
  private readonly markdownStore: MarkdownStore | null
  private readonly recallEngine: RecallEngine
  private readonly consolidator: MemoryConsolidatorV3
  private readonly queue = new SerialTaskQueue()
  private readonly triggers = new Map<string, TriggerController>()
  private readonly pendingLayerKeys = new Set<string>()
  private readonly autoLayerMinMessages: number
  private readonly autoLayerIdleFlushMs: number
  private idleFlushTimer: NodeJS.Timeout | null = null
  private readonly importAllowDirs: string[]
  private readonly distPath: string
  private readonly onShutdown?: () => void
  private readonly clients = new Set<WebSocket>()
  private readonly startedAt = Date.now()
  private server: http.Server | null = null
  private wss: WebSocketServer | null = null
  private boundPort = 0
  private stopping = false

  constructor(options: DaemonServerOptions) {
    this.db = options.db
    this.homeDir = defaultHomeDir(options.homeDir ?? options.config?.homeDir)
    this.dbPath = options.dbPath ?? options.config?.dbPath ?? ':memory:'
    this.basePort =
      typeof options.port === 'number' && Number.isInteger(options.port) && options.port > 0
        ? options.port
        : (options.config?.serverPort ?? DEFAULT_PORT)
    this.token = options.token
    this.config = options.config
    this.llm = options.llm ?? null
    this.vectorProvider =
      options.vectorProvider !== undefined
        ? options.vectorProvider
        : resolveEmbeddingProvider(options.config?.embedding)
    this.vectorChannel = this.vectorProvider
      ? new VectorChannel(this.db.vectors, this.vectorProvider)
      : null
    this.recallState =
      options.recallState ?? new RecallStateStore(path.join(this.homeDir, 'recall-state.json'))
    this.routeHealth =
      options.routeHealth ?? new RouteHealthStore(path.join(this.homeDir, 'route-health.json'))
    this.retireJournal =
      options.retireJournal ?? new RetireJournal(path.join(this.homeDir, 'retire-journal.jsonl'))
    this.markdownStore =
      options.markdownStore !== undefined
        ? options.markdownStore
        : options.homeDir
          ? new MarkdownStore(options.homeDir)
          : null
    this.recallEngine = new RecallEngine({
      db: this.db,
      vector: this.vectorChannel,
      recallState: this.recallState,
      markdownStore: this.markdownStore,
    })
    this.consolidator = new MemoryConsolidatorV3(this.llm, this.db, {
      enabled: () => this.config?.enableAutoMerge !== false,
    })

    const cfgAllowDirs = options.config?.importAllowDirs
    const extraAllowDirs = [
      ...(Array.isArray(cfgAllowDirs) ? cfgAllowDirs.filter((x): x is string => typeof x === 'string') : []),
      ...(options.importAllowDirs ?? []),
    ]
    this.importAllowDirs = defaultImportAllowDirs(this.homeDir, extraAllowDirs)
    this.distPath = options.distPath ? path.resolve(options.distPath) : resolveDefaultWebDist()
    this.autoLayerMinMessages =
      typeof options.autoLayerMinMessages === 'number' && options.autoLayerMinMessages > 0
        ? Math.trunc(options.autoLayerMinMessages)
        : 6
    this.autoLayerIdleFlushMs =
      typeof options.autoLayerIdleFlushMs === 'number' && options.autoLayerIdleFlushMs >= 0
        ? Math.trunc(options.autoLayerIdleFlushMs)
        : 300_000
    this.onShutdown = options.onShutdown
  }

  public getPort(): number {
    return this.boundPort
  }

  public getBaseUrl(): string {
    return this.boundPort > 0 ? `http://${LOOPBACK_HOST}:${this.boundPort}` : ''
  }

  public async start(): Promise<ServerStartOutcome> {
    if (this.server) return 'bound'
    let attempts = 0
    for (let offset = 0; offset < MAX_PORT_ATTEMPTS * 2 && attempts < MAX_PORT_ATTEMPTS; offset += 1) {
      const candidatePort = this.basePort + offset
      if (candidatePort > 65535) break
      if (isFetchForbiddenPort(candidatePort)) continue
      attempts += 1

      const outcome = await this.tryBind(candidatePort)
      if (outcome === 'bound') {
        this.boundPort = candidatePort
        this.startIdleFlushTimer()
        return 'bound'
      }
      if (outcome === 'eaddrinuse') {
        const peerOk = await this.probeTlmemoryPeer(candidatePort)
        if (peerOk) {
          this.boundPort = candidatePort
          return 'delegated'
        }
        continue
      }
      return 'failed'
    }
    return 'failed'
  }

  public stop(): Promise<void> {
    if (this.stopping) return Promise.resolve()
    this.stopping = true
    if (this.idleFlushTimer) {
      clearInterval(this.idleFlushTimer)
      this.idleFlushTimer = null
    }
    for (const client of this.clients) {
      try {
        client.terminate()
      } catch {
        /* ignore */
      }
    }
    this.clients.clear()
    const wss = this.wss
    const server = this.server
    this.wss = null
    this.server = null
    return new Promise((resolve) => {
      try {
        wss?.close()
      } catch {
        /* ignore */
      }
      if (!server) {
        resolve()
        return
      }
      try {
        server.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }

  public broadcast(event: DaemonEvent): void {
    const payload = JSON.stringify(event)
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(payload)
        } catch {
          /* ignore dropped socket */
        }
      }
    }
  }

  public broadcastHits(treeType: string, hitNodeIds: string[]): void {
    this.broadcast({ type: 'MEMORY_HITS', treeType, hitNodeIds, timestamp: Date.now() })
  }

  public notifyTreeChanged(treeType: string): void {
    this.broadcast({ type: 'TREE_CHANGED', treeType, timestamp: Date.now() })
  }

  public notifyDistillStatus(
    status: 'running' | 'completed' | 'partial' | 'failed',
    meta: { bankId?: string; receiptId?: string; detail?: string } = {},
  ): void {
    this.broadcast({ type: 'DISTILL_STATUS', status, ...meta, timestamp: Date.now() })
  }

  public notifyPageUpdated(bankId: string, pageId: string, slug: string): void {
    this.broadcast({ type: 'PAGE_UPDATED', bankId, pageId, slug, timestamp: Date.now() })
  }

  private getOrCreateTrigger(family: MemoryFamily, bankId: string): TriggerController {
    const key = `${family}:${bankId}`
    let ctrl = this.triggers.get(key)
    if (!ctrl) {
      ctrl = new TriggerController({
        minMessages: this.autoLayerMinMessages,
        idleFlushMs: this.autoLayerIdleFlushMs,
      })
      this.triggers.set(key, ctrl)
    }
    return ctrl
  }

  private startIdleFlushTimer(): void {
    if (this.idleFlushTimer || this.stopping) return
    const intervalMs = Math.min(60_000, Math.max(50, Math.floor(this.autoLayerIdleFlushMs / 2) || 50))
    this.idleFlushTimer = setInterval(() => {
      if (this.stopping) return
      const now = Date.now()
      for (const [key, trigger] of this.triggers.entries()) {
        if (!trigger.shouldTrigger(now).trigger) continue
        const sep = key.indexOf(':')
        if (sep <= 0) continue
        const family = key.slice(0, sep) as MemoryFamily
        const bankId = key.slice(sep + 1)
        if (family !== 'work' && family !== 'chat') continue
        void this.enqueueAutoLayers(family, bankId, { trigger })
      }
    }, intervalMs)
    this.idleFlushTimer.unref?.()
  }

  private async runLayerCycle(
    family: MemoryFamily,
    bankId: string,
    opts: { force?: boolean } = {},
  ): Promise<{ l2: L2Result; l3: L3Result }> {
    const l2 = await runL2Scenes(
      { db: this.db, llm: this.llm!, markdownStore: this.markdownStore! },
      family,
      bankId,
      { force: opts.force },
    )
    for (const page of l2.pages) {
      this.notifyPageUpdated(bankId, page.id, page.slug)
    }
    const l3 = await runL3Persona(
      { db: this.db, llm: this.llm!, markdownStore: this.markdownStore! },
      family,
      { force: opts.force, l2Requested: l2.personaUpdateRequested, bankId },
    )
    return { l2, l3 }
  }

  private enqueueAutoLayers(
    family: MemoryFamily,
    bankId: string,
    opts: { trigger?: TriggerController } = {},
  ): Promise<{ l2: L2Result; l3: L3Result } | null> {
    if (this.stopping || !this.llm || !this.markdownStore) return Promise.resolve(null)
    if (this.config?.enableAutoReflection === false) return Promise.resolve(null)
    const key = `${family}:${bankId}`
    if (this.pendingLayerKeys.has(key)) return Promise.resolve(null)
    this.pendingLayerKeys.add(key)
    return this.queue
      .enqueue('layers', () => this.runLayerCycle(family, bankId))
      .then((out) => {
        if (out.l2.skippedReason === 'llm_failed' || out.l3.skippedReason === 'llm_failed') {
          opts.trigger?.recordFailure()
        } else {
          opts.trigger?.recordSuccess()
        }
        return out
      })
      .catch(() => {
        opts.trigger?.recordFailure()
        return null
      })
      .finally(() => {
        this.pendingLayerKeys.delete(key)
      })
  }

  private tryBind(port: number): Promise<'bound' | 'eaddrinuse' | 'error'> {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        void this.handleHttp(req, res)
      })
      const wss = new WebSocketServer({ noServer: true })
      wss.on('connection', (ws: WebSocket) => {
        this.clients.add(ws)
        ws.on('close', () => {
          this.clients.delete(ws)
        })
        ws.on('error', () => {
          this.clients.delete(ws)
        })
      })

      server.on('upgrade', (req, socket, head) => {
        const hostCheck = validateHostOrigin(req)
        if (!hostCheck.ok) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        if (!verifyBearerToken(req, this.token, { allowQueryToken: true })) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req)
        })
      })

      const onError = (err: NodeJS.ErrnoException): void => {
        server.removeListener('listening', onListening)
        try {
          wss.close()
        } catch {
          /* ignore */
        }
        if (err.code === 'EADDRINUSE') resolve('eaddrinuse')
        else resolve('error')
      }

      const onListening = (): void => {
        server.removeListener('error', onError)
        this.server = server
        this.wss = wss
        resolve('bound')
      }

      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, LOOPBACK_HOST)
    })
  }

  private probeTlmemoryPeer(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const req = http.get(
        { host: LOOPBACK_HOST, port, path: '/api/health', timeout: 800 },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume()
            resolve(false)
            return
          }
          let raw = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            raw += chunk
            if (raw.length > 4096) req.destroy()
          })
          res.on('end', () => {
            try {
              const body = JSON.parse(raw) as { ok?: unknown; service?: unknown }
              resolve(body.service === 'tlmemory' && body.ok === true)
            } catch {
              resolve(false)
            }
          })
        },
      )
      req.on('timeout', () => {
        req.destroy()
        resolve(false)
      })
      req.on('error', () => resolve(false))
    })
  }

  private applyCors(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origin = req.headers.origin
    if (typeof origin === 'string' && isAllowedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Access-Control-Allow-Methods', CORS_ALLOW_METHODS)
      res.setHeader('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS)
      res.setHeader('Vary', 'Origin')
    }
  }

  private sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(data))
  }

  private async readBodyOr413(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<Record<string, unknown> | null> {
    const { body, tooLarge, invalidJson } = await new Promise<{
      body: Record<string, unknown>
      tooLarge: boolean
      invalidJson: boolean
    }>((resolve) => {
      let raw = ''
      let bytes = 0
      let overflow = false
      let settled = false
      const finish = (
        large: boolean,
        parsed: Record<string, unknown> = {},
        badJson = false,
      ): void => {
        if (settled) return
        settled = true
        resolve({ body: parsed, tooLarge: large, invalidJson: badJson })
      }
      req.on('data', (chunk: Buffer) => {
        if (overflow) return
        bytes += chunk.length
        if (bytes > MAX_BODY_BYTES) {
          overflow = true
          raw = ''
          finish(true)
          return
        }
        raw += chunk.toString('utf8')
      })
      req.on('end', () => {
        if (overflow) {
          finish(true)
          return
        }
        if (raw.trim() === '') {
          finish(false, {})
          return
        }
        try {
          const parsed = JSON.parse(raw)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            finish(false, {}, true)
            return
          }
          finish(false, parsed as Record<string, unknown>)
        } catch {
          finish(false, {}, true)
        }
      })
      req.on('error', () => finish(false, {}, true))
    })
    if (tooLarge) {
      req.resume()
      this.sendJson(res, 413, { error: `Request body exceeds ${MAX_BODY_BYTES} byte limit` })
      return null
    }
    if (invalidJson) {
      this.sendJson(res, 400, { ok: false, error: 'invalid JSON body' })
      return null
    }
    return body
  }

  private buildNodeFilter(params: URLSearchParams): ListNodesFilter {
    const filter: ListNodesFilter = {}
    const visibility = params.get('visibility')?.trim()
    if (visibility && VALID_VISIBILITIES.has(visibility)) {
      filter.visibility = visibility as MemoryVisibility
    }
    const family = params.get('family')?.trim()
    if (family && VALID_FAMILIES.has(family)) {
      filter.family = family as MemoryFamily
    }
    const charId = params.get('charId')?.trim()
    if (charId) filter.charId = charId
    const harness = params.get('harness')?.trim()
    if (harness) filter.harness = harness

    const explicitPartitions = parseCsvParam(params.get('partitions') ?? params.get('partition'))
    if (explicitPartitions) {
      filter.partitions = explicitPartitions.filter((p) => VALID_PARTITIONS.has(p))
    }

    const bankId = params.get('bankId')?.trim() ?? params.get('project')?.trim()
    const scopeParam = params.get('scope')?.trim()
    if (bankId) {
      filter.bankId = bankId
    } else if (scopeParam) {
      if (VALID_PARTITIONS.has(scopeParam) && !filter.partitions) {
        filter.partitions = [scopeParam]
      } else {
        filter.bankId = scopeParam
      }
    }

    const statusRaw = parseCsvParam(params.get('status'))
    if (statusRaw) {
      const valid = statusRaw.filter((s): s is MemoryStatusV3 => VALID_STATUSES.has(s))
      if (valid.length === 1) filter.status = valid[0]
      else if (valid.length > 1) filter.status = valid
    }

    if (parseBoolParam(params.get('includeHistorical'))) filter.includeHistorical = true
    if (parseBoolParam(params.get('leavesOnly'))) filter.leavesOnly = true
    const limit = parseIntParam(params.get('limit'))
    if (limit !== undefined && limit > 0) filter.limit = limit
    const offset = parseIntParam(params.get('offset'))
    if (offset !== undefined && offset >= 0) filter.offset = offset
    return filter
  }

  private renderNodesCsv(nodes: ReturnType<MemoryDB['listNodesFiltered']>): string {
    const header = CSV_COLUMNS.join(',')
    const lines = nodes.map((node) =>
      CSV_COLUMNS.map((col) => escapeCsvCell((node as unknown as Record<string, unknown>)[col])).join(','),
    )
    return [header, ...lines].join('\r\n') + '\r\n'
  }

  private async handleImportJsonl(body: Record<string, unknown>, res: http.ServerResponse): Promise<void> {
    const rawPath = typeof body.filePath === 'string' ? body.filePath : ''
    let allowedPath: string
    try {
      allowedPath = assertImportPathAllowed(rawPath, this.importAllowDirs)
    } catch (err) {
      if (err instanceof ImportPathError) {
        this.sendJson(res, err.statusCode, { error: err.message })
        return
      }
      this.sendJson(res, 403, { error: 'Import path rejected' })
      return
    }

    let rawText: string
    try {
      const stat = fs.statSync(allowedPath)
      if (stat.size > MAX_IMPORT_BYTES) {
        this.sendJson(res, 413, { error: `Import file exceeds ${MAX_IMPORT_BYTES} byte limit` })
        return
      }
      rawText = fs.readFileSync(allowedPath, 'utf8')
    } catch {
      this.sendJson(res, 403, { error: 'Import file cannot be read' })
      return
    }

    const defaultBankId = typeof body.bankId === 'string' && body.bankId.trim() ? body.bankId.trim() : 'global'
    const defaultHarness = typeof body.harness === 'string' && body.harness.trim() ? body.harness.trim() : 'import'
    const defaultScope =
      typeof body.scope === 'string' && VALID_PARTITIONS.has(body.scope)
        ? (body.scope as MemoryPartition)
        : 'work'
    const defaultFamily =
      typeof body.family === 'string' && VALID_FAMILIES.has(body.family)
        ? (body.family as MemoryFamily)
        : 'work'
    const defaultVisibility =
      typeof body.visibility === 'string' && VALID_VISIBILITIES.has(body.visibility)
        ? (body.visibility as MemoryVisibility)
        : defaultBankId === 'global'
          ? 'global'
          : 'workspace'
    const defaultSource = typeof body.source === 'string' && body.source.trim() ? body.source.trim() : 'import'
    const defaultCharId = typeof body.charId === 'string' ? body.charId : undefined

    const lines = rawText.split(/\r?\n/)
    let skipped = 0
    const errors: Array<{ line: number; error: string }> = []
    const inputs: UpsertByExtKeyInput[] = []

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim()
      if (!line) continue
      let rec: unknown
      try {
        rec = JSON.parse(line)
      } catch {
        skipped += 1
        errors.push({ line: i + 1, error: 'Invalid JSON' })
        continue
      }
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
        skipped += 1
        errors.push({ line: i + 1, error: 'Expected JSON object' })
        continue
      }
      const obj = rec as Record<string, unknown>
      const content = typeof obj.content === 'string' ? obj.content.trim() : ''
      if (!content) {
        skipped += 1
        errors.push({ line: i + 1, error: 'Missing content' })
        continue
      }
      const bankId = typeof obj.bankId === 'string' && obj.bankId.trim() ? obj.bankId.trim() : defaultBankId
      const name =
        (typeof obj.title === 'string' && obj.title.trim()) ||
        (typeof obj.name === 'string' && obj.name.trim()) ||
        content.slice(0, 60)
      const nodePath =
        typeof obj.path === 'string' || Array.isArray(obj.path) ? (obj.path as string | string[]) : 'import'
      const extKey =
        typeof obj.extKey === 'string' && obj.extKey.trim()
          ? obj.extKey.trim()
          : `import:${crypto.createHash('sha256').update(`${bankId}\0${String(nodePath)}\0${name}\0${content}`).digest('hex').slice(0, 32)}`
      const scope =
        typeof obj.scope === 'string' && VALID_PARTITIONS.has(obj.scope)
          ? (obj.scope as MemoryPartition)
          : defaultScope
      const family =
        typeof obj.family === 'string' && VALID_FAMILIES.has(obj.family)
          ? (obj.family as MemoryFamily)
          : defaultFamily
      const visibility =
        typeof obj.visibility === 'string' && VALID_VISIBILITIES.has(obj.visibility)
          ? (obj.visibility as MemoryVisibility)
          : bankId === 'global'
            ? 'global'
            : defaultVisibility
      const factKind =
        typeof obj.factKind === 'string' && VALID_FACT_KINDS.has(obj.factKind)
          ? (obj.factKind as FactKind)
          : undefined
      const status =
        typeof obj.status === 'string' && VALID_STATUSES.has(obj.status)
          ? (obj.status as MemoryStatusV3)
          : 'confirmed'

      inputs.push({
        extKey,
        treeType: bankId,
        bankId,
        visibility,
        family,
        scope,
        charId: typeof obj.charId === 'string' ? obj.charId : defaultCharId,
        memType: typeof obj.memType === 'string' && obj.memType.trim() ? obj.memType.trim() : 'external_fact',
        factKind,
        path: nodePath,
        name,
        content,
        keywords: parseKeywords(obj.keywords),
        tags: parseKeywords(obj.tags),
        pinned: obj.pinned === true,
        source: typeof obj.source === 'string' && obj.source.trim() ? obj.source.trim() : defaultSource,
        status,
        harness: typeof obj.harness === 'string' && obj.harness.trim() ? obj.harness.trim() : defaultHarness,
        metadata:
          obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
            ? (obj.metadata as Record<string, unknown>)
            : null,
      })
    }

    let imported = 0
    const touchedBanks = new Set<string>()
    try {
      await this.queue.enqueue('import', () =>
        this.db.transaction(() => {
          for (const input of inputs) {
            this.db.upsertByExtKey(input)
            imported += 1
            if (input.bankId) touchedBanks.add(input.bankId)
          }
        }),
      )
    } catch (err) {
      this.sendJson(res, 500, {
        ok: false,
        error: `Import failed and was rolled back: ${(err as Error).message}`,
        imported: 0,
        skipped,
        errors,
      })
      return
    }

    for (const bankId of touchedBanks) this.notifyTreeChanged(bankId)
    this.sendJson(res, 200, { ok: true, imported, skipped, errors })
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const hostCheck = validateHostOrigin(req)
    if (!hostCheck.ok) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }

    this.applyCors(req, res)
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    let url: URL
    try {
      url = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}:${this.boundPort || this.basePort}`)
    } catch {
      this.sendJson(res, 400, { error: 'Invalid request URL' })
      return
    }

    const pathname = url.pathname
    const method = req.method ?? 'GET'

    // ONLY GET /api/health is unauthenticated — zero memory content, zero secrets.
    if (method === 'GET' && pathname === '/api/health') {
      this.sendJson(res, 200, { ok: true, service: 'tlmemory', version: DAEMON_VERSION })
      return
    }

    // All other HTTP endpoints require valid bearer token (no query ?token= on HTTP).
    if (!verifyBearerToken(req, this.token, { allowQueryToken: false })) {
      this.sendJson(res, 401, { error: 'Unauthorized' })
      return
    }

    try {
      if (method === 'GET' && pathname === '/api/status') {
        const allNodes = this.db.listNodesFiltered({ includeHistorical: true })
        const leafCount = allNodes.filter((n) => n.is_leaf === 1).length
        const pages = this.db.listPages()
        const pendingBuckets = Array.from(this.triggers.entries())
          .filter(([, t]) => t.pending() > 0)
          .map(([key, t]) => ({
            key,
            pending: t.pending(),
            threshold: t.currentThreshold(),
            backedOff: t.isBackedOff(),
          }))
        const distillRoutes =
          Array.isArray(this.config?.distillChain) && this.config!.distillChain.length > 0
            ? this.config!.distillChain.length
            : this.config?.distill?.kind === 'openai-compat'
              ? 1
              : 0
        const layerRouteKeys = this.config?.layerRoutes
          ? Object.keys(this.config.layerRoutes)
          : []
        this.sendJson(res, 200, {
          ok: true,
          service: 'tlmemory',
          version: DAEMON_VERSION,
          pid: process.pid,
          port: this.boundPort,
          uptimeMs: Date.now() - this.startedAt,
          db: { nodes: allNodes.length, leaves: leafCount, pages: pages.length },
          queue: this.queue.stats(),
          vectorReady: this.vectorProvider !== null,
          wsClients: this.clients.size,
          autoLayers: {
            enabled:
              this.config?.enableAutoReflection !== false &&
              this.llm !== null &&
              this.markdownStore !== null,
            pendingBuckets,
            l3Pending: {
              work: getL3PendingCount(this.db, 'work'),
              chat: getL3PendingCount(this.db, 'chat'),
            },
            l2GlobalPending: {
              work: getL2PendingCount(this.db, 'work', 'global'),
              chat: getL2PendingCount(this.db, 'chat', 'global'),
            },
          },
          routing: {
            distillChainLength: distillRoutes,
            layerRoutes: layerRouteKeys,
          },
        })
        return
      }

      if (method === 'GET' && pathname === '/api/vector') {
        const provider = this.vectorProvider
        if (!provider) {
          this.sendJson(res, 200, { ok: true, installed: false })
          return
        }
        let status: Record<string, unknown>
        try {
          status = provider.status() as unknown as Record<string, unknown>
        } catch {
          status = { state: 'failed', detail: 'Provider status unavailable' }
        }
        let index: Record<string, unknown> = { rows: 0, expected: 0, coverage: 1, byModel: [] }
        try {
          const expected = this.db.listLeafEmbeddingSources().length
          const stats = this.db.vectors.stats()
          const mine = stats.byModel.find((entry) => entry.modelId === provider.modelId)
          const rows = mine?.rows ?? 0
          index = {
            rows,
            expected,
            coverage: expected === 0 ? 1 : Math.min(1, rows / expected),
            updatedAt: stats.updatedAt,
            byModel: stats.byModel,
          }
        } catch {
          /* vector index stats optional */
        }
        this.sendJson(res, 200, {
          ok: true,
          installed: true,
          provider: { id: provider.id, modelId: provider.modelId, dim: provider.dim, ...status },
          index,
        })
        return
      }

      if (method === 'GET' && pathname === '/api/cost') {
        const sinceMs = parseIntParam(url.searchParams.get('sinceMs'))
        this.sendJson(res, 200, this.db.getCostSummary(sinceMs))
        return
      }

      if (method === 'GET' && (pathname === '/api/nodes' || pathname === '/api/memories')) {
        const q = (url.searchParams.get('q') ?? '').trim().toLowerCase()
        const filter = this.buildNodeFilter(url.searchParams)
        let nodes: ReturnType<MemoryDB['listNodesFiltered']>
        if (q) {
          const reqLimit = filter.limit ?? 50
          const reqOffset = filter.offset ?? 0
          const unfiltered = this.db.listNodesFiltered({ ...filter, limit: undefined, offset: undefined })
          const matched = unfiltered.filter((n) => {
            const hay = `${n.name ?? ''} ${n.content ?? ''} ${n.keywords ?? ''} ${n.scene_name ?? ''} ${n.tags ?? ''}`.toLowerCase()
            return hay.includes(q)
          })
          nodes = matched.slice(reqOffset, reqOffset + reqLimit)
        } else {
          nodes = this.db.listNodesFiltered(filter)
        }
        if (url.searchParams.get('format')?.toLowerCase() === 'csv') {
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="tlmemory-nodes.csv"',
          })
          res.end(this.renderNodesCsv(nodes))
          return
        }
        this.sendJson(res, 200, { data: nodes })
        return
      }

      if (method === 'POST' && pathname === '/api/nodes/restore') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        const ids = Array.isArray(body.ids)
          ? body.ids.map((x) => String(x))
          : body.id !== undefined
            ? [String(body.id)]
            : []
        if (ids.length === 0) {
          this.sendJson(res, 400, { error: 'id or ids is required' })
          return
        }
        let restored = 0
        const touched = new Set<string>()
        for (const id of ids) {
          const ok = this.db.restoreNode(id)
          if (ok) {
            restored += 1
            const node = this.db.getNode(id)
            if (node) touched.add(node.tree_type)
          }
        }
        for (const treeType of touched) this.notifyTreeChanged(treeType)
        const single = ids.length === 1 ? this.db.getNode(ids[0]) : undefined
        this.sendJson(res, 200, { success: restored > 0, restored, data: single })
        return
      }

      if (method === 'POST' && pathname === '/api/nodes') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        const title =
          (typeof body.title === 'string' && body.title.trim()) ||
          (typeof body.name === 'string' && body.name.trim()) ||
          ''
        const content = typeof body.content === 'string' ? body.content.trim() : ''
        if (!title || !content) {
          this.sendJson(res, 400, { error: 'title and content are required' })
          return
        }
        const rawScope = typeof body.scope === 'string' ? body.scope.trim() : ''
        const explicitBank =
          (typeof body.bankId === 'string' && body.bankId.trim()) ||
          (typeof body.project === 'string' && body.project.trim()) ||
          ''
        const treeType = explicitBank || (rawScope && !VALID_PARTITIONS.has(rawScope) ? rawScope : 'global')
        const pathInput =
          typeof body.path === 'string' || Array.isArray(body.path) ? (body.path as string | string[]) : 'manual'
        const keywords = parseKeywords(body.keywords)

        const v3Patch = {
          visibility:
            typeof body.visibility === 'string' && VALID_VISIBILITIES.has(body.visibility)
              ? (body.visibility as MemoryVisibility)
              : undefined,
          family:
            typeof body.family === 'string' && VALID_FAMILIES.has(body.family)
              ? (body.family as MemoryFamily)
              : undefined,
          scope: VALID_PARTITIONS.has(rawScope) ? (rawScope as MemoryPartition) : undefined,
          charId: typeof body.charId === 'string' ? body.charId : undefined,
          memType: typeof body.memType === 'string' ? body.memType : undefined,
          factKind:
            typeof body.factKind === 'string' && VALID_FACT_KINDS.has(body.factKind)
              ? (body.factKind as FactKind)
              : undefined,
          tags: body.tags !== undefined ? parseKeywords(body.tags) : undefined,
          pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
          source: typeof body.source === 'string' ? body.source : undefined,
          status:
            typeof body.status === 'string' && VALID_STATUSES.has(body.status)
              ? (body.status as MemoryStatusV3)
              : undefined,
          harness: typeof body.harness === 'string' ? body.harness : undefined,
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          metadata:
            body.metadata === null
              ? null
              : body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
                ? (body.metadata as Record<string, unknown>)
                : undefined,
        }

        try {
          let created
          if (typeof body.extKey === 'string' && body.extKey.trim()) {
            const scope =
              v3Patch.scope ?? (treeType === 'global' ? 'core' : 'work')
            created = this.db.upsertByExtKey({
              extKey: body.extKey.trim(),
              treeType,
              bankId: treeType,
              visibility: v3Patch.visibility ?? (treeType === 'global' ? 'global' : 'workspace'),
              family: v3Patch.family ?? (scope === 'work' ? 'work' : 'chat'),
              scope,
              charId: v3Patch.charId,
              memType: v3Patch.memType,
              factKind: v3Patch.factKind,
              path: pathInput,
              name: title,
              content,
              keywords,
              tags: v3Patch.tags ?? [],
              pinned: v3Patch.pinned === true,
              source: v3Patch.source ?? 'manual',
              status: v3Patch.status ?? 'confirmed',
              harness: v3Patch.harness,
              sessionId: v3Patch.sessionId,
              metadata: v3Patch.metadata ?? null,
            })
          } else {
            created = this.db.transaction(() => {
              const leaf = this.db.createLeaf(treeType, pathInput, title, content, keywords)
              const hasV3Fields = Object.values(v3Patch).some((v) => v !== undefined)
              if (!hasV3Fields) return leaf
              return this.db.applyNodeV3Fields(leaf.id, v3Patch) ?? leaf
            })
          }
          this.notifyTreeChanged(created.tree_type)
          this.sendJson(res, 201, { data: created })
        } catch (err) {
          this.sendJson(res, 400, { error: (err as Error).message })
        }
        return
      }

      if (method === 'PATCH' && pathname.startsWith('/api/nodes/') && pathname.endsWith('/status')) {
        const rawId = pathname.slice('/api/nodes/'.length, -'/status'.length)
        const id = safeDecodeSegment(rawId)
        if (!id) {
          this.sendJson(res, 400, { error: 'Invalid node id' })
          return
        }
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        const status = typeof body.status === 'string' ? body.status.trim() : ''
        if (status !== 'confirmed' && status !== 'pending') {
          this.sendJson(res, 400, { error: "status must be 'confirmed' or 'pending'" })
          return
        }
        const ok = this.db.setStatus(id, status)
        if (!ok) {
          this.sendJson(res, 404, { error: `Node ${id} not found` })
          return
        }
        const node = this.db.getNode(id)
        if (node) this.notifyTreeChanged(node.tree_type)
        this.sendJson(res, 200, { success: true, data: node })
        return
      }

      if (method === 'POST' && pathname.startsWith('/api/nodes/') && pathname.endsWith('/promote')) {
        const rawId = pathname.slice('/api/nodes/'.length, -'/promote'.length)
        const id = safeDecodeSegment(rawId)
        if (!id) {
          this.sendJson(res, 400, { error: 'Invalid node id' })
          return
        }
        const existing = this.db.getNode(id)
        if (!existing) {
          this.sendJson(res, 404, { error: `Node ${id} not found` })
          return
        }
        if (existing.scope === 'rp' || existing.scope === 'lore') {
          this.sendJson(res, 400, { error: 'Isolated rp/lore memories cannot be promoted to global' })
          return
        }
        if (existing.tree_type === 'global' && existing.visibility === 'global') {
          this.sendJson(res, 200, { ok: true, alreadyGlobal: true, data: existing })
          return
        }
        const contentHash = existing.content_hash ?? undefined
        const promoted = this.db.upsertByExtKey({
          extKey: `promoted:${contentHash ?? existing.id}`,
          bankId: 'global',
          treeType: 'global',
          visibility: 'global',
          family: (existing.family as MemoryFamily | undefined) ?? (existing.scope === 'core' ? 'chat' : 'work'),
          scope: existing.scope === 'core' ? 'core' : 'work',
          memType: existing.mem_type ?? 'project_rule',
          sceneName: existing.scene_name ?? 'general',
          name: existing.name,
          content: existing.content ?? '',
          keywords: existing.keywords ? existing.keywords.split(/\s+/).filter(Boolean) : [],
          tags: existing.tags ? existing.tags.split(/\s+/).filter(Boolean) : [],
          source: 'promoted',
          status: 'confirmed',
          harness: existing.origin_harness ?? 'manual',
          contentHash,
          metadata: {
            promotedFromNodeId: existing.id,
            promotedFromBankId: existing.tree_type,
            promotedAt: Date.now(),
          },
        })
        this.notifyTreeChanged('global')
        this.sendJson(res, 200, { ok: true, alreadyGlobal: false, data: promoted })
        return
      }

      if (method === 'PUT' && pathname.startsWith('/api/nodes/')) {
        const id = safeDecodeSegment(pathname.slice('/api/nodes/'.length))
        if (!id) {
          this.sendJson(res, 400, { error: 'Invalid node id' })
          return
        }
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        const patch: { title?: string; content?: string; path?: string } = {}
        if (typeof body.title === 'string') patch.title = body.title
        if (typeof body.content === 'string') patch.content = body.content
        if (typeof body.path === 'string') patch.path = body.path
        if (Object.keys(patch).length === 0) {
          this.sendJson(res, 400, { error: 'Provide at least one of title, content, or path' })
          return
        }
        try {
          const updated = this.db.updateNode(id, patch)
          if (!updated) {
            this.sendJson(res, 404, { error: `Node ${id} not found` })
            return
          }
          this.notifyTreeChanged(updated.tree_type)
          this.sendJson(res, 200, { data: updated })
        } catch (err) {
          this.sendJson(res, 409, { error: (err as Error).message })
        }
        return
      }

      if (method === 'DELETE' && pathname.startsWith('/api/nodes/')) {
        const id = safeDecodeSegment(pathname.slice('/api/nodes/'.length))
        if (!id) {
          this.sendJson(res, 400, { error: 'Invalid node id' })
          return
        }
        const existing = this.db.getNode(id)
        const removed = this.db.deleteNode(id)
        if (removed && existing) this.notifyTreeChanged(existing.tree_type)
        this.sendJson(res, 200, { success: removed })
        return
      }

      if (method === 'POST' && pathname === '/api/recall') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        const query = typeof body.query === 'string' ? body.query.trim() : ''
        if (!query) {
          this.sendJson(res, 400, { error: 'query is required' })
          return
        }
        const visibility =
          typeof body.visibility === 'string' && VALID_VISIBILITIES.has(body.visibility.trim())
            ? (body.visibility.trim() as MemoryVisibility)
            : undefined
        const result = await this.recallEngine.recall({
          ...(body as unknown as RecallRequest),
          query,
          visibility,
        })
        if (result.hits.length > 0) {
          this.broadcastHits(
            typeof body.bankId === 'string' ? body.bankId : 'global',
            result.hits.map((h) => h.id),
          )
        }
        this.sendJson(res, 200, result)
        return
      }

      if (method === 'POST' && pathname === '/api/reflect') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        const query = typeof body.query === 'string' ? body.query.trim() : ''
        if (!query) {
          this.sendJson(res, 400, { error: 'query is required' })
          return
        }
        const visibility =
          typeof body.visibility === 'string' && VALID_VISIBILITIES.has(body.visibility.trim())
            ? (body.visibility.trim() as MemoryVisibility)
            : undefined
        const result = await reflect(
          { db: this.db, vector: this.vectorChannel, llm: this.llm },
          { ...(body as unknown as ReflectRequest), query, visibility },
        )
        this.sendJson(res, 200, result)
        return
      }

      if (method === 'POST' && pathname === '/api/retain') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        if (!this.llm) {
          this.sendJson(res, 503, { error: 'LLM distillation is not configured' })
          return
        }
        const messages = Array.isArray(body.messages) ? (body.messages as L1Message[]) : []
        if (messages.length === 0) {
          this.sendJson(res, 400, { error: 'messages array is required' })
          return
        }
        const bankId = typeof body.bankId === 'string' && body.bankId.trim() ? body.bankId.trim() : 'global'
        const harness = typeof body.harness === 'string' && body.harness.trim() ? body.harness.trim() : 'default'
        this.notifyDistillStatus('running', { bankId })
        try {
          const result = await this.queue.enqueue('retain', () =>
            runL1Distill(
              {
                db: this.db,
                llm: this.llm!,
                vector: this.vectorChannel,
                routeHealth: this.routeHealth,
                retireJournal: this.retireJournal,
              },
              {
                bankId,
                harness,
                source: typeof body.source === 'string' ? body.source : undefined,
                sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
                turnKey: typeof body.turnKey === 'string' ? body.turnKey : undefined,
                branch: typeof body.branch === 'string' ? body.branch : null,
                workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : null,
                repoKey: typeof body.repoKey === 'string' ? body.repoKey : null,
                scope:
                  typeof body.scope === 'string' && VALID_PARTITIONS.has(body.scope)
                    ? (body.scope as MemoryPartition)
                    : undefined,
                charId: typeof body.charId === 'string' ? body.charId : undefined,
                visibility:
                  typeof body.visibility === 'string' && VALID_VISIBILITIES.has(body.visibility)
                    ? (body.visibility as MemoryVisibility)
                    : undefined,
                observationScopes:
                  body.observationScopes === 'harness' || body.observationScopes === 'shared'
                    ? body.observationScopes
                    : undefined,
                messages,
                defaultChunkChars:
                  typeof body.defaultChunkChars === 'number' ? body.defaultChunkChars : undefined,
                routeKey: typeof body.routeKey === 'string' ? body.routeKey : undefined,
                maxItemsPerChunk:
                  typeof body.maxItemsPerChunk === 'number' ? body.maxItemsPerChunk : undefined,
              },
            ),
          )
          this.notifyDistillStatus(
            result.status === 'accepted' ? 'completed' : result.status,
            { bankId, receiptId: result.receiptId },
          )
          if (result.insertedIds.length > 0) {
            this.notifyTreeChanged(bankId)
            const retainScope =
              typeof body.scope === 'string' && VALID_PARTITIONS.has(body.scope)
                ? (body.scope as MemoryPartition)
                : 'work'
            if (retainScope !== 'rp' && retainScope !== 'lore') {
              const family: MemoryFamily = retainScope === 'core' ? 'chat' : 'work'
              const trigger = this.getOrCreateTrigger(family, bankId)
              const now = Date.now()
              for (let i = 0; i < result.insertedIds.length; i += 1) {
                trigger.recordMessage(now)
              }
              if (trigger.shouldTrigger(now).trigger) {
                void this.enqueueAutoLayers(family, bankId, { trigger })
              }
            }
          }
          this.sendJson(res, 200, result)
        } catch (err) {
          this.notifyDistillStatus('failed', { bankId, detail: (err as Error).message })
          this.sendJson(res, 500, { error: (err as Error).message })
        }
        return
      }

      if (method === 'POST' && pathname === '/api/import') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        await this.handleImportJsonl(body, res)
        return
      }

      if (method === 'GET' && pathname === '/api/pages') {
        const filter: ListPagesFilter = {}
        const bankId = url.searchParams.get('bankId')?.trim()
        if (bankId) filter.bankId = bankId
        const visibility = url.searchParams.get('visibility')?.trim()
        if (visibility && VALID_VISIBILITIES.has(visibility)) {
          filter.visibility = visibility as MemoryVisibility
        }
        const scope = url.searchParams.get('scope')?.trim()
        if (scope && VALID_PARTITIONS.has(scope)) filter.scope = scope as MemoryPartition
        const partitions = parseCsvParam(url.searchParams.get('partitions'))
        if (partitions) {
          filter.partitions = partitions.filter((p): p is MemoryPartition => VALID_PARTITIONS.has(p))
        }
        const family = url.searchParams.get('family')?.trim()
        if (family && VALID_FAMILIES.has(family)) filter.family = family as MemoryFamily
        const charId = url.searchParams.get('charId')?.trim()
        if (charId) filter.charId = charId
        const kind = url.searchParams.get('kind')?.trim()
        if (kind) filter.kind = kind
        const staleParam = url.searchParams.get('stale')
        if (staleParam !== null) filter.stale = parseBoolParam(staleParam)
        const limit = parseIntParam(url.searchParams.get('limit'))
        if (limit !== undefined && limit > 0) filter.limit = limit
        this.sendJson(res, 200, { data: this.db.listPages(filter) })
        return
      }

      if (method === 'PUT' && pathname === '/api/pages') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        const bankId =
          (typeof body.bank_id === 'string' && body.bank_id.trim()) ||
          (typeof body.bankId === 'string' && body.bankId.trim()) ||
          ''
        const slug = typeof body.slug === 'string' ? body.slug.trim() : ''
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        if (!bankId || !slug || !title) {
          this.sendJson(res, 400, { error: 'bank_id, slug, and title are required' })
          return
        }
        const scope =
          typeof body.scope === 'string' && VALID_PARTITIONS.has(body.scope)
            ? (body.scope as MemoryPartition)
            : 'core'
        const family =
          typeof body.family === 'string' && VALID_FAMILIES.has(body.family)
            ? (body.family as MemoryFamily)
            : 'work'
        const page = this.db.upsertPage({
          id: typeof body.id === 'string' ? body.id : undefined,
          bank_id: bankId,
          scope,
          family,
          char_id:
            typeof body.char_id === 'string'
              ? body.char_id
              : typeof body.charId === 'string'
                ? body.charId
                : undefined,
          slug,
          title,
          kind: typeof body.kind === 'string' ? body.kind : undefined,
          body: typeof body.body === 'string' ? body.body : '',
          source_node_ids: Array.isArray(body.source_node_ids)
            ? body.source_node_ids.map(String)
            : Array.isArray(body.sourceNodeIds)
              ? body.sourceNodeIds.map(String)
              : [],
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          version: typeof body.version === 'number' ? body.version : undefined,
          stale: body.stale === true,
        })
        if (this.markdownStore) {
          try {
            this.markdownStore.writePage(
              bankId,
              slug,
              {
                id: page.id,
                bank_id: page.bank_id,
                scope: page.scope,
                family: page.family,
                title: page.title,
                kind: page.kind,
                version: page.version,
              },
              page.body,
            )
          } catch {
            /* best-effort mirror */
          }
        }
        this.notifyPageUpdated(page.bank_id, page.id, page.slug)
        this.sendJson(res, 200, { data: page })
        return
      }

      if (method === 'GET' && pathname.startsWith('/api/pages/')) {
        const id = safeDecodeSegment(pathname.slice('/api/pages/'.length))
        if (!id) {
          this.sendJson(res, 400, { error: 'Invalid page id' })
          return
        }
        const bankId = url.searchParams.get('bankId')?.trim() || undefined
        const page = this.db.getPage(id, bankId)
        if (!page) {
          this.sendJson(res, 404, { error: `Page ${id} not found` })
          return
        }
        this.sendJson(res, 200, { data: page })
        return
      }

      if (method === 'POST' && pathname === '/api/snapshot') {
        if (this.dbPath === ':memory:') {
          this.sendJson(res, 400, { error: 'Cannot snapshot an in-memory database' })
          return
        }
        const backupRoot = path.join(this.homeDir, 'backups')
        const snapshot = createVerifiedSnapshot(this.dbPath, backupRoot)
        this.sendJson(res, 200, { ok: true, snapshot })
        return
      }

      if (method === 'POST' && pathname === '/api/cleanup-retired') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        const dryRun = body.dryRun !== false
        const backupRoot = path.join(this.homeDir, 'backups')
        const result = cleanupRetired(this.db, {
          dryRun,
          backupRoot,
          dbPath: this.dbPath === ':memory:' ? undefined : this.dbPath,
        })
        if (!dryRun && result.deleted > 0) this.notifyTreeChanged('global')
        this.sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'POST' && pathname === '/api/reindex') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        const report = await this.queue.enqueue('reindex', () =>
          reindexAll(this.db, {
            forceFts: body.forceFts === true,
            forceVectors: body.forceVectors === true,
            provider: this.vectorProvider,
            vectorChannel: this.vectorChannel,
          }),
        )
        this.sendJson(res, 200, { ok: true, ...report })
        return
      }

      if (method === 'GET' && pathname === '/api/projects') {
        const harnessMap = this.db.listProjectHarnesses()
        const projects = this.db.listProjects().map((p) => {
          let rootExists: boolean | null = null
          if (p.root) {
            try {
              rootExists = fs.existsSync(p.root)
            } catch {
              rootExists = false
            }
          }
          return {
            ...p,
            rootExists,
            harnesses: harnessMap.get(p.scope) ?? [],
          }
        })
        this.sendJson(res, 200, { data: projects, globalLeafCount: this.db.countGlobalLeaves() })
        return
      }

      if (method === 'POST' && pathname === '/api/projects/rename') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        const key =
          (typeof body.projectKey === 'string' && body.projectKey.trim()) ||
          (typeof body.scope === 'string' && body.scope.trim()) ||
          ''
        const newName =
          (typeof body.newName === 'string' && body.newName.trim()) ||
          (typeof body.name === 'string' && body.name.trim()) ||
          ''
        if (!key || !newName) {
          this.sendJson(res, 400, { error: 'projectKey and newName are required' })
          return
        }
        const resolved = this.db.findProjectScope(key) ?? key
        if (this.db.findProjectNameOwner(newName, resolved) !== null) {
          this.sendJson(res, 409, { error: `Project name '${newName}' is already in use` })
          return
        }
        const success = this.db.renameProject(resolved, newName)
        if (!success) {
          this.sendJson(res, 409, { error: 'Project rename failed' })
          return
        }
        this.sendJson(res, 200, { success, data: this.db.listProjects() })
        return
      }

      if (method === 'GET' && pathname === '/api/partitions') {
        this.sendJson(res, 200, { data: this.db.partitionStats() })
        return
      }

      if (method === 'GET' && pathname === '/api/recall-usage') {
        const sessionId = url.searchParams.get('sessionId')?.trim() || ''
        const state = sessionId ? this.recallState.getSession(sessionId) : null
        this.sendJson(res, 200, {
          sessionId: sessionId || null,
          usage: state?.usage ?? {},
          recalledCount: state?.recalledCount ?? 0,
          lastRecalledAt: state?.lastRecalledAt ?? null,
        })
        return
      }

      if (method === 'GET' && pathname === '/api/session-recalled') {
        const sessionId = url.searchParams.get('sessionId')?.trim() || ''
        const state = sessionId ? this.recallState.getSession(sessionId) : null
        this.sendJson(res, 200, {
          sessionId: sessionId || null,
          recalledIds: state?.historyRecalledIds ?? [],
          sentIds: Object.keys(state?.sent ?? {}),
          pendingIds: Object.keys(state?.pending ?? {}),
          recalledCount: state?.recalledCount ?? 0,
          lastRecalledAt: state?.lastRecalledAt ?? null,
        })
        return
      }

      if (method === 'POST' && pathname === '/api/distill/layers') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        if (!this.llm) {
          this.sendJson(res, 503, { error: 'LLM distillation is not configured' })
          return
        }
        if (!this.markdownStore) {
          this.sendJson(res, 503, { error: 'MarkdownStore is not configured' })
          return
        }
        const scope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : ''
        if (scope === 'rp' || scope === 'lore') {
          this.sendJson(res, 400, { error: 'L2/L3 distillation excludes isolated rp/lore scopes' })
          return
        }
        const family: MemoryFamily = body.family === 'chat' || scope === 'core' ? 'chat' : 'work'
        const bankId =
          typeof body.bankId === 'string' && body.bankId.trim() ? body.bankId.trim() : 'global'
        const force = body.force === true
        const out = await this.queue.enqueue('layers', () =>
          this.runLayerCycle(family, bankId, { force }),
        )
        this.sendJson(res, 200, { ok: true, family, bankId, ...out })
        return
      }

      if (method === 'POST' && pathname === '/api/consolidate') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        if (body.compact === true) {
          const bankId = typeof body.bankId === 'string' && body.bankId.trim() ? body.bankId.trim() : 'global'
          const report = await this.queue.enqueue('compact', () =>
            runCompaction(
              { db: this.db, llm: this.llm, consolidator: this.consolidator },
              bankId,
              {
                excludeRpLore: body.excludeRpLore !== false,
                enableAutoEvolve: this.config?.enableAutoEvolve,
                enableAutoMerge: this.config?.enableAutoMerge,
                requireReview: this.config?.requireReview,
              },
            ),
          )
          if (report.movedNodes > 0 || report.consolidatedClusters > 0) this.notifyTreeChanged(bankId)
          this.sendJson(res, 200, { ok: true, ...report })
          return
        }
        const report = await this.queue.enqueue('consolidate', () =>
          this.consolidator.consolidate({
            dryRun: body.dryRun !== false,
            limit: typeof body.limit === 'number' ? body.limit : undefined,
            bankId: typeof body.bankId === 'string' ? body.bankId : undefined,
            excludeRpLore: body.excludeRpLore !== false,
          }),
        )
        if (report.applied.length > 0) {
          this.notifyTreeChanged(typeof body.bankId === 'string' ? body.bankId : 'global')
        }
        this.sendJson(res, 200, { ok: true, ...report })
        return
      }

      if (method === 'POST' && pathname === '/api/seed') {
        const body = await this.readBodyOr413(req, res)
        if (body === null) return
        const repoRoot = typeof body.repoRoot === 'string' ? body.repoRoot.trim() : ''
        if (!repoRoot) {
          this.sendJson(res, 400, { error: 'repoRoot is required' })
          return
        }
        const bankId = typeof body.bankId === 'string' && body.bankId.trim() ? body.bankId.trim() : 'global'
        const limit = typeof body.limit === 'number' && Number.isFinite(body.limit) ? body.limit : 300
        const result = await seedGitLog(this.db, repoRoot, bankId, limit)
        if (result.seeded) this.notifyTreeChanged(bankId)
        this.sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'POST' && pathname === '/api/admin/shutdown') {
        this.sendJson(res, 200, { ok: true, shuttingDown: true })
        setImmediate(() => {
          void this.stop().finally(() => {
            this.onShutdown?.()
          })
        })
        return
      }

      if (pathname === '/api' || pathname.startsWith('/api/')) {
        this.sendJson(res, 404, { error: `Unknown API endpoint: ${method} ${pathname}` })
        return
      }

      this.serveStatic(res, pathname)
    } catch (err) {
      this.sendJson(res, 500, { error: (err as Error).message })
    }
  }

  private serveStatic(res: http.ServerResponse, pathname: string): void {
    const distPath = this.distPath
    let safePath = path.normalize(path.join(distPath, pathname === '/' ? 'index.html' : pathname))
    if (!isWithinDir(safePath, distPath)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }
    if (!fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
      safePath = path.join(distPath, 'index.html')
    }
    if (!fs.existsSync(safePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Dashboard assets not found')
      return
    }
    try {
      const realDist = fs.realpathSync(distPath)
      const realFile = fs.realpathSync(safePath)
      if (!isWithinDir(realFile, realDist) || !fs.statSync(realFile).isFile()) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Forbidden')
        return
      }
      const ext = path.extname(realFile)
      res.writeHead(200, { 'Content-Type': MIME_MAP[ext] ?? 'application/octet-stream' })
      fs.createReadStream(realFile).pipe(res)
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Dashboard assets not found')
    }
  }
}
