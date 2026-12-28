// packages/tlmemory/src/adapters/dsh/tools.ts
// Registers dual memory_* + tlmemory_* DSH tools backed by the single-instance daemon.
// Hard constraints:
//   - Tool parameter schemas come strictly from src/core/tool-defs.ts (zero `nullable`).
//   - output.render(args, value) always returns ContentBlock[] via toContentBlocks().

import type { Context } from 'cordis'
import { ALL_TOOL_DEFS, normalizeToolCall } from '../../core/tool-defs.js'
import type { DaemonClient } from '../../daemon/client.js'
import { isPartition } from '../../partition.js'
import { toContentBlocks, toToolResult, type ToolResultEnvelope, type ToolTextBlock } from '../../tools.js'

const TOOL_RESULT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    content: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', description: '内容块类型，恒为 text' },
          text: { type: 'string', description: '供模型读取的文本内容' },
        },
        required: ['type', 'text'],
      },
      description: 'MCP 规范内容块数组，至少含一个 text 块',
    },
  },
  required: ['content'],
}

export interface DshToolsOptions {
  getClient: () => Promise<DaemonClient | null>
  resolveBankId: (execCtx: unknown) => string | undefined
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

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function cloneSchema<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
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

function daemonError(tool: string, detail?: string): ToolResultEnvelope {
  return toToolResult({ ok: false, error: detail ?? 'tlmemory daemon unavailable', tool })
}

async function dispatchDshTool(
  rawName: string,
  rawArgs: unknown,
  execCtx: unknown,
  opts: DshToolsOptions,
): Promise<ToolResultEnvelope> {
  const normalized = normalizeToolCall(rawName, rawArgs)
  if (!normalized) return daemonError(rawName, `Unknown tool: ${rawName}`)

  const client = await opts.getClient().catch(() => null)
  if (!client) return daemonError(rawName, 'tlmemory daemon unavailable')

  const { name, args } = normalized
  const explicitBank = nonEmptyString(args.bankId)
  const visibility = nonEmptyString(args.visibility)
  const inferredBank =
    explicitBank ?? (visibility === 'global' ? 'global' : opts.resolveBankId(execCtx))

  switch (name) {
    case 'memory_search': {
      const query = nonEmptyString(args.query)
      if (!query) return daemonError(rawName, 'query is required')
      const body: Record<string, unknown> = { query, harness: 'dsh' }
      if (inferredBank) body.bankId = inferredBank
      if (visibility) body.visibility = visibility
      for (const key of [
        'family',
        'partitions',
        'charId',
        'originHarness',
        'includeRpLore',
        'includeHistorical',
        'includeGlobal',
        'maxResults',
        'maxCharsPerMemory',
        'maxTotalRecallChars',
        'sessionId',
      ] as const) {
        if (args[key] !== undefined) body[key] = args[key]
      }
      const res = await client.request<Record<string, unknown>>('POST', '/api/recall', body)
      return res.ok ? toToolResult(res.data) : daemonError(rawName, res.error)
    }

    case 'memory_reflect': {
      const query = nonEmptyString(args.query)
      if (!query) return daemonError(rawName, 'query is required')
      const body: Record<string, unknown> = { query, harness: 'dsh' }
      if (inferredBank) body.bankId = inferredBank
      if (visibility) body.visibility = visibility
      for (const key of [
        'family',
        'partitions',
        'charId',
        'originHarness',
        'includeRpLore',
        'includeHistorical',
        'includeGlobal',
        'maxResults',
        'maxPages',
        'maxCharsPerSource',
        'maxTokens',
      ] as const) {
        if (args[key] !== undefined) body[key] = args[key]
      }
      const res = await client.request<Record<string, unknown>>('POST', '/api/reflect', body)
      return res.ok ? toToolResult(res.data) : daemonError(rawName, res.error)
    }

    case 'memory_save': {
      const title = nonEmptyString(args.title)
      const content = nonEmptyString(args.content)
      if (!title || !content) return daemonError(rawName, 'title and content are required')
      const partition = isPartition(args.partition)
        ? args.partition
        : Array.isArray(args.partitions) && isPartition(args.partitions[0])
          ? args.partitions[0]
          : undefined
      const body: Record<string, unknown> = {
        title,
        content,
        harness: 'dsh',
        source: nonEmptyString(args.source) ?? 'manual',
      }
      if (inferredBank) body.bankId = inferredBank
      if (visibility) body.visibility = visibility
      if (partition) body.scope = partition
      for (const key of [
        'family',
        'charId',
        'memType',
        'factKind',
        'path',
        'keywords',
        'tags',
        'pinned',
        'status',
        'sessionId',
        'extKey',
        'metadata',
      ] as const) {
        if (args[key] !== undefined) body[key] = args[key]
      }
      const res = await client.request<{ data?: Record<string, unknown> }>('POST', '/api/nodes', body)
      return res.ok ? toToolResult(res.data?.data ?? res.data) : daemonError(rawName, res.error)
    }

    case 'memory_correct': {
      const id = nonEmptyString(args.id)
      if (!id) return daemonError(rawName, 'id is required')
      const patch: Record<string, unknown> = {}
      if (typeof args.title === 'string') patch.title = args.title
      if (typeof args.content === 'string') patch.content = args.content
      if (typeof args.path === 'string') patch.path = args.path
      const status = nonEmptyString(args.status)
      if (Object.keys(patch).length === 0 && !status) {
        return daemonError(rawName, 'Provide at least one of title, content, path, or status')
      }
      let latest: Record<string, unknown> | null = null
      if (Object.keys(patch).length > 0) {
        const res = await client.request<{ data?: Record<string, unknown> }>(
          'PUT',
          `/api/nodes/${encodeURIComponent(id)}`,
          patch,
        )
        if (!res.ok) return daemonError(rawName, res.error)
        latest = res.data?.data ?? res.data
      }
      if (status) {
        const res = await client.request<{ data?: Record<string, unknown> }>(
          'PATCH',
          `/api/nodes/${encodeURIComponent(id)}/status`,
          { status },
        )
        if (!res.ok) return daemonError(rawName, res.error)
        latest = res.data?.data ?? res.data
      }
      return toToolResult(latest)
    }

    case 'memory_delete': {
      if (args.confirm !== true) {
        return daemonError(rawName, 'Deletion refused: confirm must be explicitly true')
      }
      let id = nonEmptyString(args.id)
      if (!id) {
        const ruleName = nonEmptyString(args.ruleName)
        if (!ruleName) return daemonError(rawName, 'id (or legacy rule_name) is required')
        const allowCrossScope = args.allowCrossScope === true
        const workspaceBank = opts.resolveBankId(execCtx)
        const params = new URLSearchParams({ leavesOnly: 'true' })
        if (args.treeScope === 'global') {
          if (!allowCrossScope) {
            return daemonError(
              rawName,
              'Deletion refused: deleting global memory requires allowCrossScope: true',
            )
          }
          params.set('bankId', 'global')
        } else if (args.treeScope === 'project') {
          params.set('visibility', 'workspace')
          if (!allowCrossScope) {
            if (!workspaceBank || workspaceBank === 'global') {
              return daemonError(
                rawName,
                'Deletion refused: workspace bankId could not be resolved; specify id or allowCrossScope: true',
              )
            }
            params.set('bankId', workspaceBank)
          }
        }
        const listRes = await client.request<{
          data?: Array<{
            id: string
            name: string
            bank_id?: string
            tree_type?: string
            visibility?: string
          }>
        }>('GET', `/api/nodes?${params.toString()}`)
        if (!listRes.ok) return daemonError(rawName, listRes.error)
        const namedMatches = (listRes.data?.data ?? []).filter((n) => n.name === ruleName)
        const matches = namedMatches.filter((n) => {
          if (args.treeScope === 'project') {
            if (n.tree_type === 'global' || n.visibility === 'global' || n.bank_id === 'global') {
              return false
            }
            if (!allowCrossScope && workspaceBank) {
              const nodeBank = n.bank_id ?? n.tree_type
              if (nodeBank && nodeBank !== workspaceBank) return false
            }
          }
          if (args.treeScope === 'global' && !allowCrossScope) return false
          return true
        })
        if (matches.length === 0) {
          if (namedMatches.length > 0 && !allowCrossScope) {
            return daemonError(
              rawName,
              `Deletion refused: '${ruleName}' belongs to a different scope; pass allowCrossScope: true`,
            )
          }
          return daemonError(rawName, `Memory node '${ruleName}' not found`)
        }
        if (matches.length > 1) return daemonError(rawName, `Multiple memory nodes matched '${ruleName}'; specify id`)
        id = matches[0].id
      }
      const res = await client.request<{ success?: boolean }>(
        'DELETE',
        `/api/nodes/${encodeURIComponent(id)}`,
      )
      return res.ok ? toToolResult({ ok: true, id, success: res.data?.success === true }) : daemonError(rawName, res.error)
    }

    case 'memory_list_pages': {
      const qs = buildPageQueryString(args, true)
      const res = await client.request<{ data?: PageSummary[] }>('GET', `/api/pages${qs}`)
      if (!res.ok) return daemonError(rawName, res.error)
      const pages = res.data?.data ?? []
      return toToolResult({ ok: true, count: pages.length, pages })
    }

    case 'memory_search_pages': {
      const query = nonEmptyString(args.query)
      if (!query) return daemonError(rawName, 'query is required')
      const qs = buildPageQueryString(args, false)
      const res = await client.request<{ data?: PageSummary[] }>('GET', `/api/pages${qs}`)
      if (!res.ok) return daemonError(rawName, res.error)
      const lowerQuery = query.toLowerCase()
      const tokens = lowerQuery.split(/\s+/).filter(Boolean)
      const limit =
        typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0
          ? Math.trunc(args.limit)
          : 10
      const pages = (res.data?.data ?? [])
        .map((page) => ({ page, score: scorePageMatch(page, lowerQuery, tokens) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || (b.page.updated_at ?? 0) - (a.page.updated_at ?? 0))
        .slice(0, limit)
        .map((entry) => entry.page)
      return toToolResult({ ok: true, query, count: pages.length, pages })
    }

    case 'memory_read_page': {
      const id = nonEmptyString(args.id)
      if (!id) return daemonError(rawName, 'id is required')
      const suffix = explicitBank ? `?bankId=${encodeURIComponent(explicitBank)}` : ''
      const res = await client.request<{ data?: PageSummary }>(
        'GET',
        `/api/pages/${encodeURIComponent(id)}${suffix}`,
      )
      return res.ok ? toToolResult(res.data?.data ?? res.data) : daemonError(rawName, res.error)
    }

    case 'memory_capture_initiative': {
      const title = nonEmptyString(args.title)
      const summary = nonEmptyString(args.summary)
      if (!title || !summary) return daemonError(rawName, 'title and summary are required')
      const partition = isPartition(args.partition) ? args.partition : 'work'
      const metadata: Record<string, unknown> = {
        initiativeStatus: nonEmptyString(args.status) ?? 'active',
      }
      if (Array.isArray(args.nextSteps)) metadata.nextSteps = args.nextSteps
      const body: Record<string, unknown> = {
        title,
        content: summary,
        harness: 'dsh',
        family: 'work',
        scope: partition,
        memType: 'task_summary_experience',
        factKind: 'experience',
        source: 'initiative',
        path: `/${partition}/task_summary_experience/initiative/`,
        metadata,
      }
      if (inferredBank) body.bankId = inferredBank
      if (Array.isArray(args.keywords)) body.keywords = args.keywords
      if (Array.isArray(args.tags)) body.tags = args.tags
      if (nonEmptyString(args.sessionId)) body.sessionId = args.sessionId
      if (nonEmptyString(args.extKey)) body.extKey = args.extKey
      const res = await client.request<{ data?: Record<string, unknown> }>('POST', '/api/nodes', body)
      return res.ok ? toToolResult(res.data?.data ?? res.data) : daemonError(rawName, res.error)
    }

    case 'memory_consolidate': {
      if (args.revertMergeId !== undefined) {
        return daemonError(rawName, 'revertMergeId is not supported by the v3 daemon HTTP API yet')
      }
      if (args.compact === true && args.dryRun !== false) {
        return daemonError(
          rawName,
          'Compaction does not support dry-run preview yet; pass dryRun: false to run compaction',
        )
      }
      if (args.listPartitions === true) {
        const res = await client.request<{ data?: unknown[] }>('GET', '/api/partitions')
        return res.ok
          ? toToolResult({ ok: true, partitions: res.data?.data ?? [] })
          : daemonError(rawName, res.error)
      }
      const body: Record<string, unknown> = { dryRun: args.dryRun !== false }
      if (args.compact === true) body.compact = true
      if (typeof args.limit === 'number') body.limit = args.limit
      if (inferredBank) body.bankId = inferredBank
      if (typeof args.excludeRpLore === 'boolean') body.excludeRpLore = args.excludeRpLore
      const res = await client.request<Record<string, unknown>>('POST', '/api/consolidate', body)
      return res.ok ? toToolResult(res.data) : daemonError(rawName, res.error)
    }

    case 'memory_reindex': {
      const res = await client.request<Record<string, unknown>>('POST', '/api/reindex', {
        forceFts: args.forceFts === true,
        forceVectors: args.forceVectors === true,
      })
      return res.ok ? toToolResult(res.data) : daemonError(rawName, res.error)
    }

    case 'memory_status': {
      const res = await client.request<Record<string, unknown>>('GET', '/api/status')
      if (!res.ok) return daemonError(rawName, res.error)
      const payload: Record<string, unknown> = { ...(res.data ?? {}), harness: 'dsh' }
      if (args.includeVector === true) {
        const vecRes = await client.request<Record<string, unknown>>('GET', '/api/vector')
        if (vecRes.ok) payload.vector = vecRes.data
      }
      if (args.includePartitions === true) {
        const partRes = await client.request<{ data?: unknown[] }>('GET', '/api/partitions')
        if (partRes.ok) payload.partitions = partRes.data?.data ?? []
      }
      return toToolResult(payload)
    }
  }
}

export function registerDshMemoryTools(ctx: Context, opts: DshToolsOptions): () => void {
  if (typeof ctx.tools?.register !== 'function') {
    ctx.logger?.warn?.('[tlmemory] ctx.tools unavailable; skipping tool registration')
    return () => {}
  }

  const output = {
    schema: TOOL_RESULT_SCHEMA,
    render: (...params: unknown[]): ToolTextBlock[] =>
      toContentBlocks(params[1] === undefined ? params[0] : params[1]),
  }

  const disposers: Array<() => void> = []
  for (const def of ALL_TOOL_DEFS) {
    const dispose = ctx.tools.register({
      name: def.name,
      description: def.description,
      parameters: cloneSchema(def.inputSchema),
      output,
      execute: (args: Record<string, unknown>, execCtx?: unknown) =>
        dispatchDshTool(def.name, args, execCtx, opts),
    })
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* ignore cleanup errors */
      }
    }
  }
}
