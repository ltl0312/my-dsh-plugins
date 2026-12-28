// packages/tlmemory/src/core/tool-defs.ts
// Single source of truth for tlmemory v3 tool JSON Schemas and legacy alias normalization.
// Hard constraints:
//   - Zero cordis / dsh-* / schemastery imports.
//   - Zero `nullable` keys (and no `oneOf` / `anyOf` / array `type`) in any JSON Schema — DSH tool DSL safe.

import { isPartition, type MemoryPartition } from '../partition.js'

export interface JsonSchemaObject {
  type: 'object'
  properties: Record<string, Record<string, unknown>>
  required?: readonly string[]
  additionalProperties?: boolean
}

export interface ToolDefinitionSpec {
  name: string
  description: string
  inputSchema: JsonSchemaObject
  legacy?: boolean
  aliasOf?: string
}

export interface NormalizedToolCall {
  name: CoreToolName
  args: Record<string, unknown>
  legacy: boolean
}

export const CORE_TOOL_NAMES = [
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

export type CoreToolName = (typeof CORE_TOOL_NAMES)[number]

export const LEGACY_TOOL_ALIAS_NAMES = [
  'tlmemory_query',
  'tlmemory_save',
  'tlmemory_delete',
  'tlmemory_consolidate',
  'tlmemory_reindex',
] as const

export type LegacyToolAliasName = (typeof LEGACY_TOOL_ALIAS_NAMES)[number]

const PARTITION_ENUM = ['core', 'work', 'rp', 'lore'] as const
const VISIBILITY_ENUM = ['global', 'workspace'] as const
const FAMILY_ENUM = ['chat', 'work'] as const
const FACT_KIND_ENUM = ['world', 'experience', 'observation'] as const
const SAVE_STATUS_ENUM = ['confirmed', 'pending'] as const
const INITIATIVE_STATUS_ENUM = ['active', 'planned', 'blocked', 'completed'] as const

const PARTITIONS_ARRAY_SCHEMA: Record<string, unknown> = {
  type: 'array',
  items: { type: 'string', enum: [...PARTITION_ENUM] },
  description: 'Physical partition filter (core, work, rp, lore). RP/lore stay isolated unless explicitly included.',
}

const STRING_ARRAY_SCHEMA = (description: string): Record<string, unknown> => ({
  type: 'array',
  items: { type: 'string' },
  description,
})

export const CORE_TOOL_DEFS: readonly ToolDefinitionSpec[] = [
  {
    name: 'memory_search',
    description: 'Search long-term memories with hybrid BM25/trigram/vector/graph recall and budget control.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query text or keywords.' },
        bankId: { type: 'string', description: 'Target memory bank ID (e.g. global or repo:<hash>).' },
        visibility: { type: 'string', enum: [...VISIBILITY_ENUM], description: 'Visibility filter: global or workspace.' },
        family: { type: 'string', enum: [...FAMILY_ENUM], description: 'Content family filter: chat or work.' },
        partitions: PARTITIONS_ARRAY_SCHEMA,
        charId: { type: 'string', description: 'Character ID filter for rp/lore isolation.' },
        originHarness: { type: 'string', description: 'Optional filter matching the harness that created the memory.' },
        includeRpLore: { type: 'boolean', description: 'Explicitly allow rp/lore partitions in search results.' },
        includeHistorical: { type: 'boolean', description: 'Include superseded/historical memories.' },
        includeGlobal: { type: 'boolean', description: 'Merge global bank results alongside bankId.' },
        maxResults: { type: 'integer', description: 'Maximum number of recalled memories to return.' },
        maxCharsPerMemory: { type: 'integer', description: 'Maximum character budget per recalled memory.' },
        maxTotalRecallChars: { type: 'integer', description: 'Maximum total recalled character budget.' },
        sessionId: { type: 'string', description: 'Optional session ID for recall deduplication.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_reflect',
    description: 'Synthesize verified long-term memories and knowledge pages into a declarative past-tense answer.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Question or topic to synthesize from stored memories.' },
        bankId: { type: 'string', description: 'Target memory bank ID.' },
        visibility: { type: 'string', enum: [...VISIBILITY_ENUM], description: 'Visibility scope filter: global or workspace.' },
        family: { type: 'string', enum: [...FAMILY_ENUM], description: 'Content family filter: chat or work.' },
        partitions: PARTITIONS_ARRAY_SCHEMA,
        charId: { type: 'string', description: 'Character ID filter for rp/lore isolation.' },
        originHarness: { type: 'string', description: 'Optional filter matching the origin harness.' },
        includeRpLore: { type: 'boolean', description: 'Explicitly allow rp/lore partitions.' },
        includeHistorical: { type: 'boolean', description: 'Include historical/superseded memories.' },
        includeGlobal: { type: 'boolean', description: 'Merge global bank facts into synthesis.' },
        maxResults: { type: 'integer', description: 'Maximum memory hits to ground reflection.' },
        maxPages: { type: 'integer', description: 'Maximum knowledge pages to ground reflection.' },
        maxCharsPerSource: { type: 'integer', description: 'Maximum character excerpt per source.' },
        maxTokens: { type: 'integer', description: 'Maximum LLM synthesis tokens.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_save',
    description: 'Persist a durable fact, rule, preference, or project constraint into long-term memory.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Concise memory title or rule name.' },
        content: { type: 'string', description: 'Atomic factual assertion or rule content.' },
        bankId: { type: 'string', description: 'Target memory bank ID (defaults to global when omitted).' },
        visibility: { type: 'string', enum: [...VISIBILITY_ENUM], description: 'Visibility scope: global or workspace.' },
        family: { type: 'string', enum: [...FAMILY_ENUM], description: 'Content family: chat or work.' },
        partition: { type: 'string', enum: [...PARTITION_ENUM], description: 'Physical partition: core, work, rp, or lore.' },
        charId: { type: 'string', description: 'Character ID for rp/lore memories.' },
        memType: { type: 'string', description: 'Memory taxonomy type (e.g. persona, project_rule, important_decision_experience).' },
        factKind: { type: 'string', enum: [...FACT_KIND_ENUM], description: 'Epistemic classification: world, experience, or observation.' },
        path: { type: 'string', description: 'Materialized folder path such as /work/project_rule/build/ or manual.' },
        keywords: STRING_ARRAY_SCHEMA('Search keywords (short 2-char CJK terms supported).'),
        tags: STRING_ARRAY_SCHEMA('Optional trigram tags or synonym phrases.'),
        pinned: { type: 'boolean', description: 'Pin memory for always-on inclusion when applicable.' },
        source: { type: 'string', description: 'Origin source label (defaults to manual).' },
        status: { type: 'string', enum: [...SAVE_STATUS_ENUM], description: 'Review status: confirmed or pending.' },
        sessionId: { type: 'string', description: 'Optional originating session ID.' },
        extKey: { type: 'string', description: 'Optional idempotency key for upsert.' },
        metadata: { type: 'object', additionalProperties: true, description: 'Optional structured non-reserved metadata.' },
      },
      required: ['title', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_correct',
    description: 'Update an existing memory node title, content, path, or review status.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory node ID to update.' },
        title: { type: 'string', description: 'Replacement title.' },
        content: { type: 'string', description: 'Replacement content.' },
        path: { type: 'string', description: 'Replacement directory path.' },
        status: { type: 'string', enum: [...SAVE_STATUS_ENUM], description: 'Updated review status: confirmed or pending.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_delete',
    description: 'Permanently delete a memory node by ID. Requires confirm: true.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory node ID to delete.' },
        confirm: { type: 'boolean', description: 'Must be explicitly true to execute deletion.' },
        allowCrossScope: { type: 'boolean', description: 'Explicit flag when deleting across scopes.' },
        ruleName: { type: 'string', description: 'Legacy lookup fallback when id is omitted.' },
        treeScope: { type: 'string', enum: ['global', 'project'], description: 'Legacy scope hint for ruleName lookup.' },
      },
      required: ['confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_search_pages',
    description: 'Search synthesized knowledge pages by title, slug, tags, or body content.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query text for matching pages.' },
        bankId: { type: 'string', description: 'Optional bank ID filter.' },
        scope: { type: 'string', enum: [...PARTITION_ENUM], description: 'Optional partition scope filter.' },
        partitions: PARTITIONS_ARRAY_SCHEMA,
        family: { type: 'string', enum: [...FAMILY_ENUM], description: 'Optional content family filter.' },
        charId: { type: 'string', description: 'Optional character ID filter.' },
        kind: { type: 'string', description: 'Optional page kind filter (topic, entity, summary, dossier, overview).' },
        stale: { type: 'boolean', description: 'Filter pages by stale flag.' },
        limit: { type: 'integer', description: 'Maximum pages to return (default 10).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_read_page',
    description: 'Read a single synthesized knowledge page by ID or slug.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Page ID or slug.' },
        bankId: { type: 'string', description: 'Optional bank ID to disambiguate slugs.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_list_pages',
    description: 'List synthesized knowledge pages with optional bank, partition, family, or kind filters.',
    inputSchema: {
      type: 'object',
      properties: {
        bankId: { type: 'string', description: 'Optional bank ID filter.' },
        scope: { type: 'string', enum: [...PARTITION_ENUM], description: 'Optional partition scope filter.' },
        partitions: PARTITIONS_ARRAY_SCHEMA,
        family: { type: 'string', enum: [...FAMILY_ENUM], description: 'Optional content family filter.' },
        charId: { type: 'string', description: 'Optional character ID filter.' },
        kind: { type: 'string', description: 'Optional page kind filter.' },
        stale: { type: 'boolean', description: 'Filter pages by stale flag.' },
        limit: { type: 'integer', description: 'Maximum pages to return.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_capture_initiative',
    description: 'Record a structured initiative, task milestone, or active plan snapshot in long-term memory.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short initiative or milestone title.' },
        summary: { type: 'string', description: 'Summary of the initiative goal, decisions, or current state.' },
        bankId: { type: 'string', description: 'Target memory bank ID.' },
        partition: { type: 'string', enum: [...PARTITION_ENUM], description: 'Physical partition (defaults to work).' },
        status: { type: 'string', enum: [...INITIATIVE_STATUS_ENUM], description: 'Initiative lifecycle status.' },
        nextSteps: STRING_ARRAY_SCHEMA('Follow-up actions or remaining steps.'),
        keywords: STRING_ARRAY_SCHEMA('Keywords for future recall.'),
        tags: STRING_ARRAY_SCHEMA('Optional tags.'),
        sessionId: { type: 'string', description: 'Optional originating session ID.' },
        extKey: { type: 'string', description: 'Optional idempotency key for updates.' },
      },
      required: ['title', 'summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_consolidate',
    description: 'Consolidate related memories (dryRun defaults to true) or inspect physical partition statistics.',
    inputSchema: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'Preview candidate clusters without modifying data (default true).' },
        compact: { type: 'boolean', description: 'Run full compaction instead of consolidation only.' },
        limit: { type: 'integer', description: 'Maximum clusters to process.' },
        bankId: { type: 'string', description: 'Target memory bank ID.' },
        excludeRpLore: { type: 'boolean', description: 'Exclude rp/lore partitions (default true).' },
        listPartitions: { type: 'boolean', description: 'Return partition statistics without running consolidation.' },
        revertMergeId: { type: 'integer', description: 'Legacy revert merge ID (unsupported in daemon v3).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_reindex',
    description: 'Rebuild FTS5 and/or vector indexes for long-term memories.',
    inputSchema: {
      type: 'object',
      properties: {
        forceFts: { type: 'boolean', description: 'Rebuild full-text search index from scratch.' },
        forceVectors: { type: 'boolean', description: 'Recompute all vector embeddings regardless of content hash.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_status',
    description: 'Report tlmemory daemon health, database counts, queue state, vector readiness, and active harness.',
    inputSchema: {
      type: 'object',
      properties: {
        includeVector: { type: 'boolean', description: 'Include detailed vector provider and coverage status.' },
        includePartitions: { type: 'boolean', description: 'Include physical partition counts.' },
      },
      additionalProperties: false,
    },
  },
] as const

export const LEGACY_TOOL_ALIAS_DEFS: readonly ToolDefinitionSpec[] = [
  {
    name: 'tlmemory_query',
    description: 'Legacy alias for memory_search. Maps scope (global|project) to visibility.',
    legacy: true,
    aliasOf: 'memory_search',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query text or keywords.' },
        scope: { type: 'string', enum: ['all', 'global', 'project'], description: 'Query scope: all, global, or project.' },
        partitions: PARTITIONS_ARRAY_SCHEMA,
        char_id: { type: 'string', description: 'Character ID filter.' },
        limit: { type: 'integer', description: 'Maximum search results (default 5).' },
        bankId: { type: 'string', description: 'Optional bank ID override.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'tlmemory_save',
    description: 'Legacy alias for memory_save. Maps scope (core|work|rp|lore) to partition and rule_name to title.',
    legacy: true,
    aliasOf: 'memory_save',
    inputSchema: {
      type: 'object',
      properties: {
        tree_scope: { type: 'string', enum: ['global', 'project'], description: 'Legacy tree scope: global or project.' },
        path_segments: STRING_ARRAY_SCHEMA('Hierarchical path segments such as ["eng", "build"].'),
        rule_name: { type: 'string', description: 'Memory title or rule name.' },
        content: { type: 'string', description: 'Memory assertion content.' },
        keywords: STRING_ARRAY_SCHEMA('Search keywords.'),
        tags: STRING_ARRAY_SCHEMA('Optional trigram tags.'),
        char_id: { type: 'string', description: 'Character ID for rp/lore memories.' },
        scope: { type: 'string', enum: [...PARTITION_ENUM], description: 'Physical partition: core, work, rp, or lore.' },
        pinned: { type: 'boolean', description: 'Pin memory for always-on inclusion.' },
      },
      required: ['tree_scope', 'path_segments', 'rule_name', 'content', 'keywords'],
      additionalProperties: false,
    },
  },
  {
    name: 'tlmemory_delete',
    description: 'Legacy alias for memory_delete.',
    legacy: true,
    aliasOf: 'memory_delete',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory node ID.' },
        rule_name: { type: 'string', description: 'Memory name fallback when id is omitted.' },
        tree_scope: { type: 'string', enum: ['global', 'project'], description: 'Scope hint when looking up by rule_name.' },
        confirm: { type: 'boolean', description: 'Must be explicitly true to execute deletion.' },
        allow_cross_scope: { type: 'boolean', description: 'Allow deleting across scopes.' },
      },
      required: ['confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'tlmemory_consolidate',
    description: 'Legacy alias for memory_consolidate.',
    legacy: true,
    aliasOf: 'memory_consolidate',
    inputSchema: {
      type: 'object',
      properties: {
        dry_run: { type: 'boolean', description: 'Preview without modifying data (default true).' },
        limit: { type: 'integer', description: 'Maximum clusters to process.' },
        revert_merge_id: { type: 'integer', description: 'Merge ID to revert.' },
        list_partitions: { type: 'boolean', description: 'List physical partition statistics.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tlmemory_reindex',
    description: 'Legacy alias for memory_reindex.',
    legacy: true,
    aliasOf: 'memory_reindex',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean', description: 'Force full vector recomputation.' },
        batch_size: { type: 'integer', description: 'Legacy batch size hint.' },
      },
      additionalProperties: false,
    },
  },
] as const

export const ALL_TOOL_DEFS: readonly ToolDefinitionSpec[] = [
  ...CORE_TOOL_DEFS,
  ...LEGACY_TOOL_ALIAS_DEFS,
]

const CORE_NAME_SET: ReadonlySet<string> = new Set<string>(CORE_TOOL_NAMES)

export const TOOL_DEF_MAP: ReadonlyMap<string, ToolDefinitionSpec> = new Map(
  ALL_TOOL_DEFS.map((def) => [def.name, def]),
)

export function listToolDefs(opts: { includeLegacyAliases?: boolean } = {}): readonly ToolDefinitionSpec[] {
  return opts.includeLegacyAliases ? ALL_TOOL_DEFS : CORE_TOOL_DEFS
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function assignIfDefined(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined) target[key] = value
}

function normalizePartitionsArray(raw: unknown): MemoryPartition[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const filtered = raw.filter((p): p is MemoryPartition => isPartition(p))
  return filtered.length > 0 ? filtered : undefined
}

function formatLegacyPath(segments: unknown): string | undefined {
  if (typeof segments === 'string') {
    const trimmed = segments.trim()
    return trimmed || undefined
  }
  if (!Array.isArray(segments)) return undefined
  const clean = segments
    .map((s) => String(s ?? '').trim().replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
  return clean.length > 0 ? `/${clean.join('/')}/` : undefined
}

/**
 * Normalizes a core or legacy tool call into its canonical core tool name and argument object.
 * Returns `null` if `name` is not a recognized core tool or legacy alias.
 */
export function normalizeToolCall(name: string, rawArgs: unknown = {}): NormalizedToolCall | null {
  const args = asRecord(rawArgs)

  if (CORE_NAME_SET.has(name)) {
    return {
      name: name as CoreToolName,
      args: { ...args },
      legacy: false,
    }
  }

  switch (name as LegacyToolAliasName) {
    case 'tlmemory_query': {
      const out: Record<string, unknown> = {}
      assignIfDefined(out, 'query', args.query)
      if (args.scope === 'global') out.visibility = 'global'
      else if (args.scope === 'project') out.visibility = 'workspace'
      assignIfDefined(out, 'partitions', normalizePartitionsArray(args.partitions))
      assignIfDefined(out, 'charId', args.char_id ?? args.charId)
      assignIfDefined(out, 'maxResults', args.limit ?? args.maxResults)
      assignIfDefined(out, 'bankId', args.bankId ?? args.bank_id)
      assignIfDefined(out, 'includeRpLore', args.includeRpLore)
      assignIfDefined(out, 'includeHistorical', args.includeHistorical)
      assignIfDefined(out, 'includeGlobal', args.includeGlobal)
      return { name: 'memory_search', args: out, legacy: true }
    }

    case 'tlmemory_save': {
      const out: Record<string, unknown> = {}
      assignIfDefined(out, 'title', args.rule_name ?? args.title ?? args.name)
      assignIfDefined(out, 'content', args.content)
      const pathStr = formatLegacyPath(args.path_segments ?? args.path)
      assignIfDefined(out, 'path', pathStr)
      assignIfDefined(out, 'keywords', args.keywords)
      assignIfDefined(out, 'tags', args.tags)
      assignIfDefined(out, 'charId', args.char_id ?? args.charId)
      assignIfDefined(out, 'pinned', args.pinned)
      assignIfDefined(out, 'bankId', args.bankId ?? args.bank_id)

      const partition = isPartition(args.scope) ? args.scope : undefined
      if (partition) out.partition = partition

      const headSegment = Array.isArray(args.path_segments)
        ? String(args.path_segments[0] ?? '').trim().toLowerCase()
        : ''
      const isRolePartition =
        partition === 'rp' || partition === 'lore' || headSegment === 'rp' || headSegment === 'lore'

      if (isRolePartition || args.tree_scope === 'global') {
        out.visibility = 'global'
      } else if (args.tree_scope === 'project') {
        out.visibility = 'workspace'
      }

      return { name: 'memory_save', args: out, legacy: true }
    }

    case 'tlmemory_delete': {
      const out: Record<string, unknown> = {}
      assignIfDefined(out, 'id', args.id)
      assignIfDefined(out, 'ruleName', args.rule_name ?? args.ruleName)
      assignIfDefined(out, 'treeScope', args.tree_scope ?? args.treeScope)
      assignIfDefined(out, 'confirm', args.confirm)
      assignIfDefined(out, 'allowCrossScope', args.allow_cross_scope ?? args.allowCrossScope)
      return { name: 'memory_delete', args: out, legacy: true }
    }

    case 'tlmemory_consolidate': {
      const out: Record<string, unknown> = {}
      assignIfDefined(out, 'dryRun', args.dry_run ?? args.dryRun)
      assignIfDefined(out, 'limit', args.limit)
      assignIfDefined(out, 'listPartitions', args.list_partitions ?? args.listPartitions)
      assignIfDefined(out, 'revertMergeId', args.revert_merge_id ?? args.revertMergeId)
      assignIfDefined(out, 'compact', args.compact)
      assignIfDefined(out, 'bankId', args.bankId ?? args.bank_id)
      assignIfDefined(out, 'excludeRpLore', args.excludeRpLore)
      return { name: 'memory_consolidate', args: out, legacy: true }
    }

    case 'tlmemory_reindex': {
      const out: Record<string, unknown> = {}
      if (args.force !== undefined) out.forceVectors = args.force === true
      assignIfDefined(out, 'forceVectors', args.forceVectors)
      assignIfDefined(out, 'forceFts', args.forceFts)
      return { name: 'memory_reindex', args: out, legacy: true }
    }

    default:
      return null
  }
}
