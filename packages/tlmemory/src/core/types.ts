// packages/tlmemory/src/core/types.ts
// Unified v3 domain types, vocabulary constants, and metadata sanitization.
// Hard constraint: zero cordis / dsh-* / schemastery imports.

import type { MemoryPartition } from '../partition.js'

/** Content family: chat (personal/user persona) vs work (engineering/project). */
export type MemoryFamily = 'chat' | 'work'

/** Visibility scope orthogonal to MemoryFamily. */
export type MemoryVisibility = 'global' | 'workspace'

/** Epistemic classification of a memory record. */
export type FactKind = 'world' | 'experience' | 'observation'

/** Temporal validity axis independent of review status. */
export type ValidityAxis =
  | 'current'
  | 'historical'
  | 'expired'
  | 'expired_suspect'
  | 'superseded'
  | 'retired'

/** Lifecycle/review status in v3 (superset of v2 confirmed/pending/merged). */
export type MemoryStatusV3 = 'confirmed' | 'pending' | 'merged' | 'superseded' | 'retired'

/** Legacy 7 memory types retained permanently for existing libraries. */
export const LEGACY_MEMORY_TYPES = [
  'persona',
  'episodic',
  'instruction',
  'work_fact',
  'work_task',
  'work_method',
  'work_artifact',
] as const

/** Host 29 memory types aligned with dsh-prime-memory taxonomy. */
export const HOST_MEMORY_TYPES = [
  // chat family (4)
  'user_info',
  'user_hobby',
  'user_communication',
  'user_behavior',
  // project axis (9)
  'project_introduction',
  'project_tech_stack',
  'project_architecture',
  'project_build_configuration',
  'project_dependency_configuration',
  'project_ide_configuration',
  'project_scm_configuration',
  'project_environment_configuration',
  'project_rule',
  // development specification axis (4)
  'development_code_specification',
  'development_practice_specification',
  'development_test_specification',
  'development_comment_specification',
  // experience axis (12)
  'task_summary_experience',
  'task_breakdown_experience',
  'task_flow_experience',
  'task_experience',
  'tool_experience',
  'mcp_experience',
  'skill_experience',
  'learned_skill_experience',
  'expert_experience',
  'important_decision_experience',
  'common_pitfalls_experience',
  'history_task_reference_files',
] as const

/** External import-only memory types (written by code, excluded from LLM prompts). */
export const EXTERNAL_MEMORY_TYPES = ['external_fact'] as const

/** Unified assignable memory type vocabulary (legacy 7 + host 29 + external_fact = 37). */
export const MEMORY_TYPES = [
  ...LEGACY_MEMORY_TYPES,
  ...HOST_MEMORY_TYPES,
  ...EXTERNAL_MEMORY_TYPES,
] as const

export type MemoryType = (typeof MEMORY_TYPES)[number]

/** Fallback directory label (not an assignable memory type). */
export const UNCLASSIFIED_DIR = 'unclassified'

/** Default downgrade target when an unknown type enters the write path. */
export const DOWNGRADE_TARGET = 'episodic'

/** Types that code may write but LLM extraction/dedup prompts must never emit. */
export const NON_EXTRACT_TYPES: ReadonlySet<string> = new Set<string>(EXTERNAL_MEMORY_TYPES)

const MEMORY_TYPE_SET: ReadonlySet<string> = new Set<string>(MEMORY_TYPES)

/** Explicit type -> family mapping (avoids prefix misclassifying project_ or development_ types). */
export const TYPE_FAMILY_MAP: Readonly<Record<string, MemoryFamily>> = Object.freeze(
  (() => {
    const map: Record<string, MemoryFamily> = {}
    for (const t of LEGACY_MEMORY_TYPES) {
      map[t] = t.startsWith('work') ? 'work' : 'chat'
    }
    for (const t of HOST_MEMORY_TYPES) {
      map[t] = t.startsWith('user_') ? 'chat' : 'work'
    }
    for (const t of EXTERNAL_MEMORY_TYPES) {
      map[t] = 'work'
    }
    map[UNCLASSIFIED_DIR] = 'chat'
    return map
  })(),
)

/** Returns true when `type` belongs to the canonical 37-entry vocabulary. */
export function isKnownMemoryType(type: string): type is MemoryType {
  return MEMORY_TYPE_SET.has(type)
}

/** Resolves the MemoryFamily for a type, falling back to work-prefix rule if unknown. */
export function familyOfType(type: string): MemoryFamily {
  const mapped = TYPE_FAMILY_MAP[type]
  if (mapped !== undefined) return mapped
  return type.startsWith('work') ? 'work' : 'chat'
}

/** Prefix reserved exclusively for internal tlmemory metadata keys. */
export const RESERVED_META_PREFIX = 'tl_'

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Strips reserved `tl_*` keys (and prototype-pollution keys) from untrusted or LLM-supplied metadata.
 * Always returns a fresh plain object without mutating the input.
 */
export function stripReservedMeta(meta: unknown): Record<string, unknown> {
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(meta as Record<string, unknown>)) {
    if (key.startsWith(RESERVED_META_PREFIX)) continue
    if (UNSAFE_OBJECT_KEYS.has(key)) continue
    out[key] = value
  }
  return out
}

/**
 * Unified v3 memory node record (backward compatible with v2 `nodes` rows).
 * Node ID references (`id`, `parent_id`, `merged_into`, `superseded_by`) are normalized to
 * `string`; SQLite `INTEGER` rowids convert via `String(row.id)` at the DB boundary (matching v2 `MemoryNode`).
 */
export interface MemoryNodeV3 {
  id: string
  tree_type: string
  parent_id: string | null
  path: string
  name: string
  is_leaf: number
  content: string | null
  keywords: string | null
  /** Physical partition: `'core' | 'work' | 'rp' | 'lore'`. */
  scope: MemoryPartition
  char_id: string
  tags: string | null
  reinforce_count: number
  is_pinned: number
  source: string
  status: MemoryStatusV3
  last_injected_at: number
  merged_into?: string | null
  created_at: number
  updated_at: number
  // v3 cross-agent / validity / provenance extensions
  bank_id?: string
  family?: MemoryFamily
  visibility?: MemoryVisibility
  mem_type?: string
  fact_kind?: FactKind
  validity?: ValidityAxis
  valid_from?: number | null
  valid_until?: number | null
  occurred_at?: number | null
  superseded_by?: string | null
  origin_harness?: string | null
  origin_session?: string | null
  workspace_id?: string | null
  repo_key?: string | null
  title?: string | null
  summary?: string | null
  priority?: number
  confidence?: number | null
  metadata?: Record<string, unknown>
  content_hash?: string | null
  ext_key?: string | null
  version?: number
}

/** Synthesized knowledge page derived from one or more memory nodes. */
export interface PageRecord {
  id: string
  bank_id: string
  scope: MemoryPartition
  family: MemoryFamily
  char_id: string
  slug: string
  title: string
  kind: 'topic' | 'entity' | 'summary' | 'dossier' | 'overview' | (string & {})
  body: string
  source_node_ids: string[]
  tags: string[]
  version: number
  stale: boolean
  created_at: number
  updated_at: number
}

/** LLM distillation routing configuration. */
export interface DistillRoute {
  kind: 'dsh' | 'openai-compat' | 'disabled' | (string & {})
  provider?: string
  model?: string
  baseUrl?: string
  apiKey?: string
  apiKeyEnv?: string
  timeoutMs?: number
  maxTokens?: number
  temperature?: number
  reasoningEffort?: string
}

/** Per-harness read/write isolation policy. */
export interface HarnessPolicy {
  readFamilies: MemoryFamily[]
  writeFamily: MemoryFamily
  partitions: MemoryPartition[]
  includePersonaChatReadOnly: boolean
  excludeRpLore: boolean
}

/** Optional embedding endpoint config for semantic recall. */
export interface EmbeddingConfigV3 {
  enabled?: boolean
  baseUrl?: string
  model?: string
  dimensions?: number
  apiKey?: string
  apiKeyEnv?: string
}

/** Sparse override layer allowed in `harnesses.<name>` and `banks.<id>`. */
export interface TLMemoryConfigLayer {
  dbPath?: string
  serverHost?: string
  serverPort?: number
  authToken?: string
  maxRecallCount?: number
  maxRecallTokens?: number
  enableAutoReflection?: boolean
  compactionInterval?: number
  enableAutoMerge?: boolean
  enableAutoEvolve?: boolean
  requireReview?: boolean
  bankMap?: Record<string, string>
  defaultPolicy?: Partial<HarnessPolicy>
  distill?: Partial<DistillRoute>
  distillChain?: DistillRoute[]
  layerRoutes?: Record<string, DistillRoute | DistillRoute[]>
  embedding?: EmbeddingConfigV3
  logLevel?: 'silent' | 'error' | 'warn' | 'info' | 'debug'
}

/** Resolved v3 runtime configuration after layering defaults < env < config.json < harness < bank. */
export interface TLMemoryConfigV3 {
  homeDir: string
  dbPath: string
  serverHost: string
  serverPort: number
  authToken?: string
  maxRecallCount: number
  maxRecallTokens: number
  enableAutoReflection: boolean
  compactionInterval: number
  enableAutoMerge: boolean
  enableAutoEvolve: boolean
  requireReview: boolean
  bankMap: Record<string, string>
  defaultPolicy: HarnessPolicy
  distill: DistillRoute
  distillChain?: DistillRoute[]
  layerRoutes?: Record<string, DistillRoute | DistillRoute[]>
  harnesses: Record<string, TLMemoryConfigLayer>
  banks: Record<string, TLMemoryConfigLayer>
  embedding?: EmbeddingConfigV3
  importAllowDirs?: string[]
  logLevel: 'silent' | 'error' | 'warn' | 'info' | 'debug'
}
