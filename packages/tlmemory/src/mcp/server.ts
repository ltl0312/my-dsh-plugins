// packages/tlmemory/src/mcp/server.ts
// Minimal zero-dependency newline-delimited JSON-RPC 2.0 stdio MCP server for tlmemory v3.
// Hard constraints:
//   - Zero cordis / dsh-* / schemastery / MCP SDK imports.
//   - Never writes logs to stdout (stderr only); stdout carries strictly JSON-RPC frames.
//   - Reads TLMEMORY_HARNESS explicitly (default 'mcp', never silently claiming 'dsh').
//   - Calls ensureDaemon() lazily on the first tools/call.

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  listToolDefs,
  normalizeToolCall,
  type CoreToolName,
} from '../core/tool-defs.js'
import {
  DaemonClient,
  ensureDaemon,
  type DaemonResponse,
  type EnsureDaemonOptions,
} from '../daemon/client.js'
import { isPartition } from '../partition.js'

const DEFAULT_PROTOCOL_VERSION = '2024-11-05'
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18'])
const SERVER_INFO = { name: 'tlmemory', version: '3.0.0' } as const

type JsonRpcId = string | number | null

interface JsonRpcRequest {
  jsonrpc?: unknown
  id?: JsonRpcId
  method?: unknown
  params?: unknown
}

interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

interface PageSummary {
  id: string
  bank_id: string
  slug: string
  title: string
  kind?: string
  body?: string
  tags?: string[]
  updated_at?: number
  [key: string]: unknown
}

export interface McpServerOptions {
  input?: NodeJS.ReadableStream
  output?: NodeJS.WritableStream
  err?: NodeJS.WritableStream
  harness?: string
  homeDir?: string
  client?: DaemonClient | null
  ensureDaemonFn?: (opts?: EnsureDaemonOptions) => Promise<{ baseUrl: string; token: string } | null>
  clientFactory?: (conn: { baseUrl: string; token: string }) => DaemonClient
  includeLegacyAliases?: boolean
  env?: NodeJS.ProcessEnv
}

/** Resolves the explicit harness stamp from argument or `TLMEMORY_HARNESS`, defaulting to `'mcp'`. */
export function resolveMcpHarness(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = (explicit ?? env.TLMEMORY_HARNESS ?? '').trim()
  return raw || 'mcp'
}

function asObject(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function okText(payload: unknown): McpToolResult {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
  return { content: [{ type: 'text', text }] }
}

function errorText(error: string, tool: string, detail?: string): McpToolResult {
  const body: Record<string, unknown> = { ok: false, error, tool }
  if (detail) body.detail = detail
  return {
    content: [{ type: 'text', text: JSON.stringify(body) }],
    isError: true,
  }
}

function buildPageQueryString(args: Record<string, unknown>, includeLimit: boolean): string {
  const params = new URLSearchParams()
  const bankId = nonEmptyString(args.bankId)
  if (bankId) params.set('bankId', bankId)
  const scope = nonEmptyString(args.scope)
  if (scope && isPartition(scope)) params.set('scope', scope)
  if (Array.isArray(args.partitions)) {
    const valid = args.partitions.filter((p): p is string => isPartition(p))
    if (valid.length > 0) params.set('partitions', valid.join(','))
  }
  const family = nonEmptyString(args.family)
  if (family) params.set('family', family)
  const charId = nonEmptyString(args.charId)
  if (charId) params.set('charId', charId)
  const kind = nonEmptyString(args.kind)
  if (kind) params.set('kind', kind)
  if (typeof args.stale === 'boolean') params.set('stale', String(args.stale))
  if (includeLimit && typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0) {
    params.set('limit', String(Math.trunc(args.limit)))
  }
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

function scorePageMatch(page: PageSummary, lowerQuery: string, tokens: string[]): number {
  const title = String(page.title ?? '').toLowerCase()
  const slug = String(page.slug ?? '').toLowerCase()
  const body = String(page.body ?? '').toLowerCase()
  const tags = Array.isArray(page.tags) ? page.tags.join(' ').toLowerCase() : ''

  let score = 0
  if (title.includes(lowerQuery)) score += 10
  if (slug.includes(lowerQuery)) score += 8
  if (tags.includes(lowerQuery)) score += 6
  if (body.includes(lowerQuery)) score += 4

  for (const token of tokens) {
    if (title.includes(token)) score += 4
    if (slug.includes(token)) score += 3
    if (tags.includes(token)) score += 2
    if (body.includes(token)) score += 1
  }
  return score
}

/** Minimal zero-dependency stdio JSON-RPC 2.0 MCP server proxying to the tlmemory daemon. */
export class McpServer {
  private readonly input: NodeJS.ReadableStream
  private readonly output: NodeJS.WritableStream
  private readonly err: NodeJS.WritableStream
  private readonly harness: string
  private readonly homeDir?: string
  private readonly injectedClient: DaemonClient | null
  private readonly ensureDaemonFn: (opts?: EnsureDaemonOptions) => Promise<{ baseUrl: string; token: string } | null>
  private readonly clientFactory: (conn: { baseUrl: string; token: string }) => DaemonClient
  private readonly includeLegacyAliases: boolean

  private cachedClient: DaemonClient | null = null
  private ensuringPromise: Promise<DaemonClient | null> | null = null

  constructor(options: McpServerOptions = {}) {
    this.input = options.input ?? process.stdin
    this.output = options.output ?? process.stdout
    this.err = options.err ?? process.stderr
    this.harness = resolveMcpHarness(options.harness, options.env ?? process.env)
    this.homeDir = options.homeDir
    this.injectedClient = options.client ?? null
    this.ensureDaemonFn = options.ensureDaemonFn ?? ensureDaemon
    this.clientFactory =
      options.clientFactory ?? ((conn) => new DaemonClient({ baseUrl: conn.baseUrl, token: conn.token }))
    this.includeLegacyAliases = options.includeLegacyAliases === true
  }

  private logErr(message: string): void {
    try {
      this.err.write(`[tlmemory-mcp] ${message}\n`)
    } catch {
      /* ignore closed stderr */
    }
  }

  private writeFrame(frame: Record<string, unknown>): void {
    try {
      this.output.write(`${JSON.stringify(frame)}\n`)
    } catch {
      /* ignore closed stdout */
    }
  }

  private writeResult(id: JsonRpcId, result: unknown): void {
    this.writeFrame({ jsonrpc: '2.0', id, result })
  }

  private writeError(id: JsonRpcId, code: number, message: string): void {
    this.writeFrame({ jsonrpc: '2.0', id, error: { code, message } })
  }

  private async resolveClient(): Promise<{ client: DaemonClient | null; reason?: string }> {
    if (this.injectedClient) return { client: this.injectedClient }
    if (this.cachedClient) return { client: this.cachedClient }

    if (!this.ensuringPromise) {
      this.ensuringPromise = (async () => {
        try {
          const conn = await this.ensureDaemonFn({ homeDir: this.homeDir })
          if (!conn) return null
          const client = this.clientFactory(conn)
          this.cachedClient = client
          return client
        } catch (err) {
          this.logErr(`ensureDaemon failed: ${err instanceof Error ? err.message : String(err)}`)
          return null
        } finally {
          this.ensuringPromise = null
        }
      })()
    }

    const client = await this.ensuringPromise
    if (!client) return { client: null, reason: 'Daemon discovery or autostart returned no healthy endpoint' }
    return { client }
  }

  private invalidateIfAutoConnectionFailed(res: DaemonResponse<unknown>): void {
    if (!this.injectedClient && res.status === 0) {
      this.cachedClient = null
    }
  }

  private daemonFailure(toolName: string, res: DaemonResponse<unknown>): McpToolResult {
    this.invalidateIfAutoConnectionFailed(res)
    if (res.status === 0) {
      return errorText('tlmemory daemon unreachable', toolName, res.error ?? 'Connection failed')
    }
    return errorText(res.error ?? `HTTP ${res.status}`, toolName)
  }

  private async dispatchCoreTool(
    client: DaemonClient,
    rawName: string,
    name: CoreToolName,
    args: Record<string, unknown>,
  ): Promise<McpToolResult> {
    switch (name) {
      case 'memory_search': {
        const query = nonEmptyString(args.query)
        if (!query) return errorText('query is required', rawName)
        const bankId = nonEmptyString(args.bankId)
        const visibility = nonEmptyString(args.visibility)
        const body: Record<string, unknown> = {
          query,
          harness: this.harness,
        }
        if (bankId) body.bankId = bankId
        // RecallEngine currently scopes by bankId rather than visibility; guard global requests.
        else if (visibility === 'global') body.bankId = 'global'
        if (visibility) body.visibility = visibility
        if (nonEmptyString(args.family)) body.family = args.family
        if (Array.isArray(args.partitions)) body.partitions = args.partitions
        if (nonEmptyString(args.charId)) body.charId = args.charId
        if (nonEmptyString(args.originHarness)) body.originHarness = args.originHarness
        if (typeof args.includeRpLore === 'boolean') body.includeRpLore = args.includeRpLore
        if (typeof args.includeHistorical === 'boolean') body.includeHistorical = args.includeHistorical
        if (typeof args.includeGlobal === 'boolean') body.includeGlobal = args.includeGlobal
        if (typeof args.maxResults === 'number') body.maxResults = args.maxResults
        if (typeof args.maxCharsPerMemory === 'number') body.maxCharsPerMemory = args.maxCharsPerMemory
        if (typeof args.maxTotalRecallChars === 'number') body.maxTotalRecallChars = args.maxTotalRecallChars
        if (nonEmptyString(args.sessionId)) body.sessionId = args.sessionId

        const res = await client.request<Record<string, unknown>>('POST', '/api/recall', body)
        if (!res.ok) return this.daemonFailure(rawName, res)
        return okText(res.data)
      }

      case 'memory_reflect': {
        const query = nonEmptyString(args.query)
        if (!query) return errorText('query is required', rawName)
        const bankId = nonEmptyString(args.bankId)
        const visibility = nonEmptyString(args.visibility)
        const body: Record<string, unknown> = {
          query,
          harness: this.harness,
        }
        if (bankId) body.bankId = bankId
        else if (visibility === 'global') body.bankId = 'global'
        if (visibility) body.visibility = visibility
        if (nonEmptyString(args.family)) body.family = args.family
        if (Array.isArray(args.partitions)) body.partitions = args.partitions
        if (nonEmptyString(args.charId)) body.charId = args.charId
        if (nonEmptyString(args.originHarness)) body.originHarness = args.originHarness
        if (typeof args.includeRpLore === 'boolean') body.includeRpLore = args.includeRpLore
        if (typeof args.includeHistorical === 'boolean') body.includeHistorical = args.includeHistorical
        if (typeof args.includeGlobal === 'boolean') body.includeGlobal = args.includeGlobal
        if (typeof args.maxResults === 'number') body.maxResults = args.maxResults
        if (typeof args.maxPages === 'number') body.maxPages = args.maxPages
        if (typeof args.maxCharsPerSource === 'number') body.maxCharsPerSource = args.maxCharsPerSource
        if (typeof args.maxTokens === 'number') body.maxTokens = args.maxTokens

        const res = await client.request<Record<string, unknown>>('POST', '/api/reflect', body)
        if (!res.ok) return this.daemonFailure(rawName, res)
        return okText(res.data)
      }

      case 'memory_save': {
        const title = nonEmptyString(args.title)
        const content = nonEmptyString(args.content)
        if (!title || !content) return errorText('title and content are required', rawName)
        const partition = isPartition(args.partition)
          ? args.partition
          : Array.isArray(args.partitions) && isPartition(args.partitions[0])
            ? args.partitions[0]
            : undefined
        const body: Record<string, unknown> = {
          title,
          content,
          harness: this.harness,
          source: nonEmptyString(args.source) ?? 'manual',
        }
        if (nonEmptyString(args.bankId)) body.bankId = args.bankId
        if (nonEmptyString(args.visibility)) body.visibility = args.visibility
        if (nonEmptyString(args.family)) body.family = args.family
        // DaemonServer POST /api/nodes reads physical partition from body.scope when in core|work|rp|lore.
        if (partition) body.scope = partition
        if (nonEmptyString(args.charId)) body.charId = args.charId
        if (nonEmptyString(args.memType)) body.memType = args.memType
        if (nonEmptyString(args.factKind)) body.factKind = args.factKind
        if (nonEmptyString(args.path)) body.path = args.path
        if (Array.isArray(args.keywords)) body.keywords = args.keywords
        if (Array.isArray(args.tags)) body.tags = args.tags
        if (typeof args.pinned === 'boolean') body.pinned = args.pinned
        if (nonEmptyString(args.status)) body.status = args.status
        if (nonEmptyString(args.sessionId)) body.sessionId = args.sessionId
        if (nonEmptyString(args.extKey)) body.extKey = args.extKey
        if (args.metadata && typeof args.metadata === 'object' && !Array.isArray(args.metadata)) {
          body.metadata = args.metadata
        }

        const res = await client.request<{ data?: Record<string, unknown> }>('POST', '/api/nodes', body)
        if (!res.ok) return this.daemonFailure(rawName, res)
        return okText(res.data?.data ?? res.data)
      }

      case 'memory_correct': {
        const id = nonEmptyString(args.id)
        if (!id) return errorText('id is required', rawName)
        const patch: Record<string, unknown> = {}
        if (typeof args.title === 'string') patch.title = args.title
        if (typeof args.content === 'string') patch.content = args.content
        if (typeof args.path === 'string') patch.path = args.path
        const status = nonEmptyString(args.status)
        if (Object.keys(patch).length === 0 && !status) {
          return errorText('Provide at least one of title, content, path, or status', rawName)
        }

        let latest: Record<string, unknown> | null = null
        if (Object.keys(patch).length > 0) {
          const res = await client.request<{ data?: Record<string, unknown> }>(
            'PUT',
            `/api/nodes/${encodeURIComponent(id)}`,
            patch,
          )
          if (!res.ok) return this.daemonFailure(rawName, res)
          latest = res.data?.data ?? res.data
        }
        if (status) {
          const res = await client.request<{ data?: Record<string, unknown> }>(
            'PATCH',
            `/api/nodes/${encodeURIComponent(id)}/status`,
            { status },
          )
          if (!res.ok) return this.daemonFailure(rawName, res)
          latest = res.data?.data ?? res.data
        }
        return okText(latest)
      }

      case 'memory_delete': {
        if (args.confirm !== true) {
          return errorText('Deletion refused: confirm must be explicitly true', rawName)
        }
        let id = nonEmptyString(args.id)
        if (!id) {
          const ruleName = nonEmptyString(args.ruleName)
          if (!ruleName) return errorText('id (or legacy rule_name) is required', rawName)
          const params = new URLSearchParams({ leavesOnly: 'true' })
          if (args.treeScope === 'global') params.set('bankId', 'global')
          if (args.treeScope === 'project') params.set('visibility', 'workspace')
          const listRes = await client.request<{
            data?: Array<{ id: string; name: string; tree_type?: string; visibility?: string }>
          }>(
            'GET',
            `/api/nodes?${params.toString()}`,
          )
          if (!listRes.ok) return this.daemonFailure(rawName, listRes)
          const matches = (listRes.data?.data ?? []).filter((n) => {
            if (n.name !== ruleName) return false
            if (
              args.treeScope === 'project' &&
              (n.tree_type === 'global' || n.visibility === 'global')
            ) {
              return false
            }
            return true
          })
          if (matches.length === 0) {
            return errorText(`Memory node '${ruleName}' not found`, rawName)
          }
          if (matches.length > 1) {
            return errorText(
              `Multiple memory nodes matched '${ruleName}'; specify id`,
              rawName,
              matches.map((m) => m.id).join(', '),
            )
          }
          id = matches[0].id
        }

        const res = await client.request<{ success?: boolean }>(
          'DELETE',
          `/api/nodes/${encodeURIComponent(id)}`,
        )
        if (!res.ok) return this.daemonFailure(rawName, res)
        return okText({ ok: true, id, success: res.data?.success === true })
      }

      case 'memory_list_pages': {
        const qs = buildPageQueryString(args, true)
        const res = await client.request<{ data?: PageSummary[] }>('GET', `/api/pages${qs}`)
        if (!res.ok) return this.daemonFailure(rawName, res)
        const pages = res.data?.data ?? []
        return okText({ ok: true, count: pages.length, pages })
      }

      case 'memory_search_pages': {
        const query = nonEmptyString(args.query)
        if (!query) return errorText('query is required', rawName)
        const qs = buildPageQueryString(args, false)
        const res = await client.request<{ data?: PageSummary[] }>('GET', `/api/pages${qs}`)
        if (!res.ok) return this.daemonFailure(rawName, res)
        const lowerQuery = query.toLowerCase()
        const tokens = lowerQuery.split(/\s+/).filter(Boolean)
        const limit =
          typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0
            ? Math.trunc(args.limit)
            : 10
        const scored = (res.data?.data ?? [])
          .map((page) => ({ page, score: scorePageMatch(page, lowerQuery, tokens) }))
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || (b.page.updated_at ?? 0) - (a.page.updated_at ?? 0))
          .slice(0, limit)
          .map((entry) => entry.page)
        return okText({ ok: true, query, count: scored.length, pages: scored })
      }

      case 'memory_read_page': {
        const id = nonEmptyString(args.id)
        if (!id) return errorText('id is required', rawName)
        const bankId = nonEmptyString(args.bankId)
        const suffix = bankId ? `?bankId=${encodeURIComponent(bankId)}` : ''
        const res = await client.request<{ data?: PageSummary }>(
          'GET',
          `/api/pages/${encodeURIComponent(id)}${suffix}`,
        )
        if (!res.ok) return this.daemonFailure(rawName, res)
        return okText(res.data?.data ?? res.data)
      }

      case 'memory_capture_initiative': {
        const title = nonEmptyString(args.title)
        const summary = nonEmptyString(args.summary)
        if (!title || !summary) return errorText('title and summary are required', rawName)
        const partition = isPartition(args.partition) ? args.partition : 'work'
        const metadata: Record<string, unknown> = {
          initiativeStatus: nonEmptyString(args.status) ?? 'active',
        }
        if (Array.isArray(args.nextSteps)) metadata.nextSteps = args.nextSteps
        const body: Record<string, unknown> = {
          title,
          content: summary,
          harness: this.harness,
          family: 'work',
          scope: partition,
          memType: 'task_summary_experience',
          factKind: 'experience',
          source: 'initiative',
          path: `/${partition}/task_summary_experience/initiative/`,
          metadata,
        }
        if (nonEmptyString(args.bankId)) body.bankId = args.bankId
        if (Array.isArray(args.keywords)) body.keywords = args.keywords
        if (Array.isArray(args.tags)) body.tags = args.tags
        if (nonEmptyString(args.sessionId)) body.sessionId = args.sessionId
        if (nonEmptyString(args.extKey)) body.extKey = args.extKey

        const res = await client.request<{ data?: Record<string, unknown> }>('POST', '/api/nodes', body)
        if (!res.ok) return this.daemonFailure(rawName, res)
        return okText(res.data?.data ?? res.data)
      }

      case 'memory_consolidate': {
        if (args.revertMergeId !== undefined) {
          return errorText('revertMergeId is not supported by the v3 daemon HTTP API yet', rawName)
        }
        if (args.compact === true && args.dryRun !== false) {
          return errorText(
            'Compaction does not support dry-run preview yet; pass dryRun: false to run compaction',
            rawName,
          )
        }
        if (args.listPartitions === true) {
          const res = await client.request<{ data?: unknown[] }>('GET', '/api/partitions')
          if (!res.ok) return this.daemonFailure(rawName, res)
          return okText({ ok: true, partitions: res.data?.data ?? [] })
        }
        const body: Record<string, unknown> = {
          dryRun: args.dryRun !== false,
        }
        if (args.compact === true) body.compact = true
        if (typeof args.limit === 'number') body.limit = args.limit
        if (nonEmptyString(args.bankId)) body.bankId = args.bankId
        if (typeof args.excludeRpLore === 'boolean') body.excludeRpLore = args.excludeRpLore

        const res = await client.request<Record<string, unknown>>('POST', '/api/consolidate', body)
        if (!res.ok) return this.daemonFailure(rawName, res)
        return okText(res.data)
      }

      case 'memory_reindex': {
        const body: Record<string, unknown> = {
          forceFts: args.forceFts === true,
          forceVectors: args.forceVectors === true,
        }
        const res = await client.request<Record<string, unknown>>('POST', '/api/reindex', body)
        if (!res.ok) return this.daemonFailure(rawName, res)
        return okText(res.data)
      }

      case 'memory_status': {
        const res = await client.request<Record<string, unknown>>('GET', '/api/status')
        if (!res.ok) return this.daemonFailure(rawName, res)
        const payload: Record<string, unknown> = { ...(res.data ?? {}), harness: this.harness }
        if (args.includeVector === true) {
          const vecRes = await client.request<Record<string, unknown>>('GET', '/api/vector')
          if (vecRes.ok) payload.vector = vecRes.data
        }
        if (args.includePartitions === true) {
          const partRes = await client.request<{ data?: unknown[] }>('GET', '/api/partitions')
          if (partRes.ok) payload.partitions = partRes.data?.data ?? []
        }
        return okText(payload)
      }
    }
  }

  public async handleLine(rawLine: string): Promise<void> {
    const trimmed = rawLine.trim()
    if (!trimmed) return

    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      this.writeError(null, -32700, 'Parse error')
      return
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.writeError(null, -32600, 'Invalid Request')
      return
    }

    const req = parsed as JsonRpcRequest
    const hasId = Object.hasOwn(req, 'id') && req.id !== undefined
    const id: JsonRpcId = hasId ? (req.id as JsonRpcId) : null

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      if (hasId) this.writeError(id, -32600, 'Invalid Request')
      return
    }

    // JSON-RPC notifications omit `id` and expect no reply.
    if (!hasId) return

    const method = req.method
    const params = asObject(req.params)

    try {
      if (method === 'initialize') {
        const clientProto = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(clientProto)
          ? clientProto
          : DEFAULT_PROTOCOL_VERSION
        this.writeResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        })
        return
      }

      if (method === 'ping') {
        this.writeResult(id, {})
        return
      }

      if (method === 'tools/list') {
        const tools = listToolDefs({ includeLegacyAliases: this.includeLegacyAliases }).map((def) => ({
          name: def.name,
          description: def.description,
          inputSchema: def.inputSchema,
        }))
        this.writeResult(id, { tools })
        return
      }

      if (method === 'tools/call') {
        const rawName = nonEmptyString(params.name)
        if (!rawName) {
          this.writeError(id, -32602, 'Invalid params: tool name is required')
          return
        }
        const normalized = normalizeToolCall(rawName, params.arguments)
        if (!normalized) {
          this.writeError(id, -32602, `Invalid params: unknown tool '${rawName}'`)
          return
        }

        const resolved = await this.resolveClient()
        if (!resolved.client) {
          this.writeResult(id, errorText('tlmemory daemon unreachable', rawName, resolved.reason))
          return
        }

        const toolResult = await this.dispatchCoreTool(resolved.client, rawName, normalized.name, normalized.args)
        this.writeResult(id, toolResult)
        return
      }

      this.writeError(id, -32601, `Method not found: ${method}`)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      this.logErr(`handler error for ${method}: ${detail}`)
      if (method === 'tools/call') {
        const rawName = nonEmptyString(params.name) ?? 'unknown'
        this.writeResult(id, errorText('tlmemory daemon unreachable', rawName, detail))
      } else {
        this.writeError(id, -32603, 'Internal error')
      }
    }
  }

  public start(): Promise<void> {
    return new Promise((resolve) => {
      let buffer = ''
      let chain: Promise<void> = Promise.resolve()

      const enqueueLine = (line: string): void => {
        chain = chain.then(() => this.handleLine(line)).catch((err) => {
          this.logErr(`unexpected loop error: ${err instanceof Error ? err.message : String(err)}`)
        })
      }

      this.input.setEncoding('utf8')
      this.input.on('data', (chunk: string | Buffer) => {
        buffer += String(chunk)
        let newlineIdx = buffer.indexOf('\n')
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).replace(/\r$/, '')
          buffer = buffer.slice(newlineIdx + 1)
          enqueueLine(line)
          newlineIdx = buffer.indexOf('\n')
        }
      })

      this.input.once('end', () => {
        if (buffer.trim().length > 0) {
          enqueueLine(buffer.replace(/\r$/, ''))
          buffer = ''
        }
        void chain.finally(() => resolve())
      })

      this.input.once('error', (err) => {
        this.logErr(`stdin error: ${err instanceof Error ? err.message : String(err)}`)
        void chain.finally(() => resolve())
      })
    })
  }
}

export function startMcpServer(options: McpServerOptions = {}): Promise<void> {
  return new McpServer(options).start()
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
  void startMcpServer().catch((err) => {
    process.stderr.write(`[tlmemory-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  })
}
