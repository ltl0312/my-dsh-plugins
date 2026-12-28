// packages/tlmemory/src/core/pipeline/l1.ts
// Resilient L1 distillation: redact secrets -> chunk by route-health budget -> per-chunk commit ->
// tombstone check -> dedup (forDedup: true) -> shared-scope provenance tags -> graph projection -> l1_receipts.
// Hard constraint: zero cordis / dsh-* / schemastery / extractor imports.

import crypto from 'node:crypto'
import type { MemoryPartition } from '../../partition.js'
import type { SqlDatabase } from '../../sqlite.js'
import { normalizedContentHash, type MemoryDB } from '../db.js'
import { projectRecordToGraph } from '../graph.js'
import { redactSecrets } from '../lifecycle/redact.js'
import type { RetireJournal } from '../lifecycle/retire-journal.js'
import { hybridSearch } from '../search.js'
import {
  DOWNGRADE_TARGET,
  MEMORY_TYPES,
  NON_EXTRACT_TYPES,
  familyOfType,
  isKnownMemoryType,
  type FactKind,
  type MemoryFamily,
  type MemoryVisibility,
} from '../types.js'
import type { VectorChannel } from '../vector-channel.js'
import { diceCoefficient } from './consolidator.js'
import { extractJsonPayload, sanitizeErrorMessage, type LlmClient, type PipelineLogger } from './llm-client.js'
import { DEFAULT_CHUNK_CHARS, MIN_CHUNK_CHARS, routeHealthKey, type RouteHealthStore } from './route-health.js'

const ISOLATED_SCOPES = new Set(['rp', 'lore'])
const DEDUP_DICE_THRESHOLD = 0.85
const DEFAULT_MAX_ITEMS_PER_CHUNK = 8
const VALID_FACT_KINDS = new Set<FactKind>(['world', 'experience', 'observation'])
const SHRINKABLE_ROUTE_ERROR_RE =
  /timeout|timed out|abort|context|token|length|truncat|too large|payload|413|502|503|504|overloaded|max_tokens/i

/** Extractable memory type enum excluding code-only `NON_EXTRACT_TYPES` (`external_fact`). */
export const EXTRACTABLE_MEMORY_TYPES = MEMORY_TYPES.filter((t) => !NON_EXTRACT_TYPES.has(t))

export interface L1Message {
  role: string
  content: string
  id?: string
  timestamp?: number
}

export interface L1Deps {
  db: MemoryDB
  llm: Pick<LlmClient, 'complete'>
  vector?: VectorChannel | null
  routeHealth?: RouteHealthStore | null
  retireJournal?: RetireJournal | null
  logger?: PipelineLogger
}

export interface L1Input {
  bankId: string
  harness: string
  source?: string
  sessionId?: string
  turnKey?: string
  branch?: string | null
  workspaceId?: string | null
  repoKey?: string | null
  scope?: MemoryPartition
  charId?: string
  visibility?: MemoryVisibility
  observationScopes?: 'shared' | 'harness'
  messages: L1Message[]
  defaultChunkChars?: number
  routeKey?: string
  maxItemsPerChunk?: number
  nowMs?: number
}

export interface L1Result {
  receiptId: string
  status: 'accepted' | 'partial' | 'failed'
  chunkCount: number
  committedChunks: number
  failedChunks: number
  insertedIds: string[]
  skippedTombstones: number
  skippedDuplicates: number
  redactedSecrets: number
  errors: string[]
}

interface RawExtractedItem {
  name?: unknown
  mem_type?: unknown
  type?: unknown
  scene?: unknown
  content?: unknown
  keywords?: unknown
  fact_kind?: unknown
  priority?: unknown
}

function rawDbOf(db: MemoryDB): SqlDatabase {
  return (db as unknown as { db: SqlDatabase }).db
}

function countRedactMatches(counts: Partial<Record<string, number>>): number {
  let total = 0
  for (const v of Object.values(counts)) {
    if (typeof v === 'number' && Number.isFinite(v)) total += v
  }
  return total
}

function incrementMetaCounter(db: MemoryDB, key: string, delta = 1): void {
  const prevRaw = db.getMeta(key)
  const prev = prevRaw ? Number.parseInt(prevRaw, 10) : 0
  const next = (Number.isFinite(prev) && prev > 0 ? prev : 0) + delta
  db.setMeta(key, String(next))
}

function upsertReceipt(
  db: MemoryDB,
  row: {
    receiptId: string
    harness: string
    sessionId: string | null
    bankId: string
    turnKey: string | null
    payloadHash: string
    status: string
    createdAt: number
  },
): void {
  rawDbOf(db)
    .prepare(`
      INSERT INTO l1_receipts (receipt_id, harness, session_id, bank_id, turn_key, payload_hash, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(receipt_id) DO UPDATE SET status = excluded.status, payload_hash = excluded.payload_hash
    `)
    .run(
      row.receiptId,
      row.harness,
      row.sessionId,
      row.bankId,
      row.turnKey,
      row.payloadHash,
      row.status,
      row.createdAt,
    )
}

/** Builds the L1 extraction system prompt with `NON_EXTRACT_TYPES` strictly excluded. */
export function buildL1SystemPrompt(): string {
  const typeEnum = EXTRACTABLE_MEMORY_TYPES.join(', ')
  return [
    'You extract durable, atomic long-term memories from conversation messages.',
    `Allowed mem_type values (choose exactly one): ${typeEnum}.`,
    'Preserve verbatim ports, paths, versions, commands, flags, and numbers.',
    'Do not extract secrets, placeholders, or transient chatter.',
    'Output strictly a single JSON object with no markdown fences:',
    '{"memories":[{"name":"short title","mem_type":"<allowed>","scene":"topic-slug","content":"fact","keywords":["kw"],"fact_kind":"observation|experience|world","priority":0}]}',
    'If nothing durable should be stored, return {"memories":[]}.',
  ].join('\n')
}

/** Splits formatted messages into bounded chunks without dropping oversized single messages. */
export function chunkMessages(messages: readonly L1Message[], maxChunkChars: number): string[] {
  const limit = Math.max(64, Math.trunc(Number.isFinite(maxChunkChars) ? maxChunkChars : DEFAULT_CHUNK_CHARS))
  const chunks: string[] = []
  let current = ''

  const pushPiece = (piece: string): void => {
    const clean = piece.trim()
    if (!clean) return
    if (!current) {
      current = clean
    } else if (current.length + 2 + clean.length <= limit) {
      current += `\n\n${clean}`
    } else {
      chunks.push(current)
      current = clean
    }
  }

  for (const msg of messages) {
    const line = `[${String(msg.role ?? 'user').trim() || 'user'}]: ${String(msg.content ?? '')}`
    if (line.length <= limit) {
      pushPiece(line)
      continue
    }
    if (current) {
      chunks.push(current)
      current = ''
    }
    for (let offset = 0; offset < line.length; offset += limit) {
      chunks.push(line.slice(offset, offset + limit))
    }
  }
  if (current) chunks.push(current)
  return chunks
}

function parseExtractedItems(raw: string): RawExtractedItem[] | null {
  try {
    const parsed: unknown = JSON.parse(extractJsonPayload(raw))
    if (Array.isArray(parsed)) return parsed as RawExtractedItem[]
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as { memories?: unknown; reflections?: unknown }
      if (Array.isArray(obj.memories)) return obj.memories as RawExtractedItem[]
      if (Array.isArray(obj.reflections)) return obj.reflections as RawExtractedItem[]
    }
    return null
  } catch {
    return null
  }
}

function normalizeTagSegment(value: string): string {
  return value.trim().replace(/[\\/]+/g, '-').replace(/[\s,，、;；"'`]+/g, '')
}

async function isDuplicateMemory(
  deps: L1Deps,
  bankId: string,
  content: string,
  contentHash: string,
  includeRpLore: boolean,
): Promise<boolean> {
  if (deps.db.findByContentHash(contentHash, { bankId, includeHistorical: false }).length > 0) {
    return true
  }
  const hits = await hybridSearch(deps.db, deps.vector ?? null, content, {
    bankId,
    forDedup: true,
    limit: 3,
    includeRpLore,
    includeHistorical: false,
  })
  for (const hit of hits) {
    const hitHash = hit.content_hash ?? normalizedContentHash(hit.content ?? '')
    if (hitHash === contentHash) return true
    if (hit.content && diceCoefficient(content, hit.content) >= DEDUP_DICE_THRESHOLD) return true
  }
  return false
}

/**
 * Distills conversation messages into durable L1 memory records with secret redaction,
 * route-health chunking, per-chunk commit, tombstone blocking, `forDedup: true` dedup,
 * shared-scope provenance tagging, graph projection, and `l1_receipts` tracking.
 */
export async function runL1Distill(deps: L1Deps, input: L1Input): Promise<L1Result> {
  const nowMs = input.nowMs ?? Date.now()
  const bankId = String(input.bankId ?? 'global').trim() || 'global'
  const harness = String(input.harness ?? 'default').trim() || 'default'
  const source = String(input.source ?? 'l1-distill').trim() || 'l1-distill'
  const branch = input.branch ? String(input.branch).trim() : null
  const obsScope = input.observationScopes ?? 'shared'
  const explicitRouteKey = input.routeKey?.trim() || undefined
  const defaultBudget = Math.max(
    MIN_CHUNK_CHARS,
    Math.trunc(Number.isFinite(input.defaultChunkChars) ? input.defaultChunkChars! : DEFAULT_CHUNK_CHARS),
  )
  const maxItemsPerChunk = Math.max(1, Math.trunc(input.maxItemsPerChunk ?? DEFAULT_MAX_ITEMS_PER_CHUNK))
  const explicitIsolated = input.scope === 'rp' || input.scope === 'lore'

  // 1. Redact secrets BEFORE chunking, hashing, or calling any LLM.
  let redactedSecrets = 0
  const redactedMessages: L1Message[] = input.messages.map((msg) => {
    const redacted = redactSecrets(String(msg.content ?? ''))
    redactedSecrets += countRedactMatches(redacted.counts)
    return { ...msg, content: redacted.text }
  })

  const payloadHash = normalizedContentHash(redactedMessages.map((m) => `${m.role}:${m.content}`).join('\n'))
  const receiptSeed = `${harness}|${input.sessionId ?? ''}|${bankId}|${input.turnKey ?? ''}|${payloadHash}`
  const receiptId = `l1_${crypto.createHash('sha256').update(receiptSeed).digest('hex').slice(0, 24)}`

  upsertReceipt(deps.db, {
    receiptId,
    harness,
    sessionId: input.sessionId ?? null,
    bankId,
    turnKey: input.turnKey ?? null,
    payloadHash,
    status: 'processing',
    createdAt: nowMs,
  })

  const chunkBudget =
    deps.routeHealth && explicitRouteKey
      ? deps.routeHealth.getLastGoodChunkChars(explicitRouteKey, defaultBudget)
      : defaultBudget
  const chunks = chunkMessages(redactedMessages, chunkBudget)
  const systemPrompt = buildL1SystemPrompt()

  const result: L1Result = {
    receiptId,
    status: 'accepted',
    chunkCount: chunks.length,
    committedChunks: 0,
    failedChunks: 0,
    insertedIds: [],
    skippedTombstones: 0,
    skippedDuplicates: 0,
    redactedSecrets,
    errors: [],
  }

  for (let i = 0; i < chunks.length; i++) {
    const chunkText = chunks[i]!
    let llmRes: Awaited<ReturnType<L1Deps['llm']['complete']>>
    try {
      llmRes = await deps.llm.complete({
        layer: 'l1',
        system: systemPrompt,
        prompt: chunkText,
        bankId,
        harness,
      })
    } catch (err) {
      const msg = sanitizeErrorMessage(err)
      // Shrink only on payload/timeout/truncation-like route failures with a known key and non-trivial chunk.
      if (
        deps.routeHealth &&
        explicitRouteKey &&
        chunkText.length > MIN_CHUNK_CHARS &&
        SHRINKABLE_ROUTE_ERROR_RE.test(msg)
      ) {
        deps.routeHealth.recordFailure(explicitRouteKey, chunkText.length, 0.5, msg)
      }
      result.failedChunks += 1
      result.errors.push(`chunk ${i + 1}: ${msg}`)
      deps.logger?.warn?.(`[tlmemory] L1 chunk ${i + 1}/${chunks.length} failed: ${msg}`)
      continue
    }

    const items = parseExtractedItems(llmRes.text)
    if (items === null) {
      // Unparseable JSON is NOT a chunk-size failure; never poison route-health budget.
      const msg = 'unparseable L1 extraction JSON'
      result.failedChunks += 1
      result.errors.push(`chunk ${i + 1}: ${msg}`)
      deps.logger?.warn?.(`[tlmemory] L1 chunk ${i + 1}/${chunks.length} failed: ${msg}`)
      continue
    }

    const recordKey =
      explicitRouteKey ??
      (llmRes.provider && llmRes.model ? routeHealthKey(llmRes.provider, llmRes.model) : undefined)
    // Skip short turns and trailing chunks so they cannot shrink lastGoodChunkChars.
    if (deps.routeHealth && recordKey) {
      const effectiveBudget = Math.min(
        deps.routeHealth.getLastGoodChunkChars(recordKey, defaultBudget),
        defaultBudget,
      )
      if (chunkText.length >= effectiveBudget) {
        deps.routeHealth.recordSuccess(recordKey, chunkText.length)
      }
    }

    // Per-chunk commit: persist each validated item immediately so later chunk failures never roll it back.
    for (const item of items.slice(0, maxItemsPerChunk)) {
      const rawContent = redactSecrets(String(item.content ?? '')).text.trim()
      if (!rawContent) continue

      const rawType = String(item.mem_type ?? item.type ?? '').trim()
      if (NON_EXTRACT_TYPES.has(rawType)) continue
      const memType = isKnownMemoryType(rawType) ? rawType : DOWNGRADE_TARGET

      const contentHash = normalizedContentHash(rawContent)
      if (deps.retireJournal?.has(contentHash)) {
        result.skippedTombstones += 1
        continue
      }

      if (await isDuplicateMemory(deps, bankId, rawContent, contentHash, explicitIsolated)) {
        result.skippedDuplicates += 1
        continue
      }

      const rawName = redactSecrets(String(item.name ?? rawContent.slice(0, 32))).text.trim()
      const sceneName = redactSecrets(String(item.scene ?? 'general')).text.trim() || 'general'
      const rawKeywords = Array.isArray(item.keywords)
        ? item.keywords.map((k) => String(k ?? '').trim()).filter(Boolean)
        : String(item.keywords ?? '')
            .split(/\s+/)
            .filter(Boolean)
      const factKindCandidate = String(item.fact_kind ?? 'observation').trim() as FactKind
      const factKind: FactKind = VALID_FACT_KINDS.has(factKindCandidate) ? factKindCandidate : 'observation'
      const priority = Number.isFinite(Number(item.priority)) ? Math.trunc(Number(item.priority)) : 0

      const family: MemoryFamily = explicitIsolated ? 'chat' : familyOfType(memType)
      const scope: MemoryPartition = input.scope ?? (family === 'work' ? 'work' : 'core')
      const visibility: MemoryVisibility =
        input.visibility ?? (bankId === 'global' ? 'global' : 'workspace')

      const tags = [
        `obs:${obsScope}`,
        `harness:${normalizeTagSegment(harness)}`,
        `source:${normalizeTagSegment(source)}`,
      ]
      if (branch) tags.push(`branch:${normalizeTagSegment(branch)}`)

      const saved = deps.db.upsertByExtKey({
        extKey: `l1:${bankId}:${contentHash.slice(0, 16)}`,
        bankId,
        treeType: bankId,
        visibility,
        family,
        scope,
        charId: input.charId,
        memType,
        factKind,
        priority,
        sceneName,
        name: rawName,
        content: rawContent,
        keywords: rawKeywords,
        tags,
        source: 'auto',
        status: 'confirmed',
        workspaceId: input.workspaceId ?? null,
        repoKey: input.repoKey ?? null,
        harness,
        branch,
        sessionId: input.sessionId ?? null,
        contentHash,
        metadata: {
          observationScopes: obsScope,
          harness,
          source,
          ...(branch ? { branch } : {}),
        },
      })

      // Graph projection skips rp/lore internally.
      try {
        projectRecordToGraph(deps.db, saved)
      } catch (err) {
        deps.logger?.warn?.(`[tlmemory] graph projection failed for node ${saved.id}: ${sanitizeErrorMessage(err)}`)
      }

      if (!ISOLATED_SCOPES.has(String(saved.scope).toLowerCase())) {
        incrementMetaCounter(deps.db, `l2_pending_count:${saved.family ?? family}:${bankId}`, 1)
        incrementMetaCounter(deps.db, `l3_pending_count:${saved.family ?? family}`, 1)
      }

      result.insertedIds.push(saved.id)
    }

    result.committedChunks += 1
  }

  result.status =
    result.failedChunks === 0
      ? 'accepted'
      : result.committedChunks > 0
        ? 'partial'
        : 'failed'

  upsertReceipt(deps.db, {
    receiptId,
    harness,
    sessionId: input.sessionId ?? null,
    bankId,
    turnKey: input.turnKey ?? null,
    payloadHash,
    status: result.status,
    createdAt: nowMs,
  })

  return result
}
