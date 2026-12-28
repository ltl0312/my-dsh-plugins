// packages/tlmemory/src/core/pipeline/l3.ts
// L3 persona synthesis: updates persona-chat.md / persona-work.md (strictly excluding rp/lore)
// on missing file, L2 persona update signal, or memoriesSinceL3 >= 20.
// Hard constraint: zero cordis / dsh-* / schemastery / extractor imports.

import type { MemoryPartition } from '../../partition.js'
import type { MemoryDB } from '../db.js'
import { scrubPersonaArtifacts } from '../lifecycle/persona-leak.js'
import { redactSecrets } from '../lifecycle/redact.js'
import type { MarkdownStore } from '../markdown-store.js'
import type { MemoryFamily } from '../types.js'
import { l2PersonaSignalKey } from './l2.js'
import { extractJsonPayload, sanitizeErrorMessage, type LlmClient, type PipelineLogger } from './llm-client.js'

export const L3_MIN_NEW_MEMORIES = 20
const ISOLATED_SCOPES = new Set(['rp', 'lore'])

export function l3PendingKey(family: MemoryFamily): string {
  return `l3_pending_count:${family}`
}

export function getL3PendingCount(db: MemoryDB, family: MemoryFamily): number {
  const raw = db.getMeta(l3PendingKey(family))
  const n = raw ? Number.parseInt(raw, 10) : 0
  return Number.isFinite(n) && n > 0 ? n : 0
}

export type L3TriggerReason = 'missing_file' | 'l2_request' | 'threshold' | 'forced'

export interface L3Deps {
  db: MemoryDB
  llm: Pick<LlmClient, 'complete'>
  markdownStore: MarkdownStore
  logger?: PipelineLogger
}

export interface L3Options {
  force?: boolean
  memoriesSinceL3?: number
  l2Requested?: boolean
  scope?: string
  bankId?: string
}

export interface L3Result {
  ran: boolean
  reason?: L3TriggerReason
  skippedReason?: 'isolated_scope' | 'not_due' | 'no_memories' | 'llm_failed' | 'invalid_output'
  path?: string
  hash?: string
}

const L3_SYSTEM_PROMPT = `You maintain a concise, declarative user/engineering persona profile in Markdown.
Rules:
1. Synthesize only verified non-RP facts, preferences, conventions, and workflows from the provided memories and scenes.
2. Preserve verbatim tool names, conventions, and technical preferences.
3. Exclude any roleplay, fictional lore, or secrets.
4. Output plain Markdown prose or bullet points (no memory-context tags).`

function extractPersonaBody(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('```')) {
    try {
      const parsed = JSON.parse(extractJsonPayload(trimmed)) as { body?: unknown; persona?: unknown }
      if (typeof parsed?.body === 'string') return parsed.body
      if (typeof parsed?.persona === 'string') return parsed.persona
    } catch {
      /* fall through to plain markdown */
    }
  }
  return trimmed
}

/**
 * Updates `persona-chat.md` or `persona-work.md` when missing, requested by L2, or >= 20 memories accumulated.
 * Strictly rejects and excludes `rp`/`lore` records.
 */
export async function runL3Persona(
  deps: L3Deps,
  family: MemoryFamily,
  opts: L3Options = {},
): Promise<L3Result> {
  if (opts.scope && ISOLATED_SCOPES.has(opts.scope.trim().toLowerCase())) {
    return { ran: false, skippedReason: 'isolated_scope' }
  }

  const existing = deps.markdownStore.readPersona(family)
  const signalSet = opts.l2Requested === true || Boolean(deps.db.getMeta(l2PersonaSignalKey(family)))
  const pendingCount = opts.memoriesSinceL3 ?? getL3PendingCount(deps.db, family)

  let reason: L3TriggerReason | null = null
  if (existing === null) reason = 'missing_file'
  else if (signalSet) reason = 'l2_request'
  else if (pendingCount >= L3_MIN_NEW_MEMORIES) reason = 'threshold'
  else if (opts.force === true) reason = 'forced'

  if (reason === null) {
    return { ran: false, skippedReason: 'not_due' }
  }

  const allowedPartitions: MemoryPartition[] = family === 'work' ? ['work', 'core'] : ['core']
  const memories = deps.db
    .listNodesFiltered({
      family,
      partitions: allowedPartitions,
      leavesOnly: true,
      status: 'confirmed',
      limit: 60,
    })
    .filter((node) => !ISOLATED_SCOPES.has(String(node.scope).toLowerCase()))

  const pages = deps.db
    .listPages({
      family,
      partitions: allowedPartitions,
      limit: 6,
    })
    .filter((p) => !ISOLATED_SCOPES.has(String(p.scope).toLowerCase()))

  if (memories.length === 0 && pages.length === 0 && existing === null) {
    return { ran: false, skippedReason: 'no_memories' }
  }

  const promptPayload = {
    family,
    trigger: reason,
    previous_persona: existing ? scrubPersonaArtifacts(existing.body) : '',
    scenes: pages.map((p) => ({ slug: p.slug, title: p.title, body: p.body.slice(0, 1200) })),
    memories: memories.map((m) => ({
      name: m.name,
      mem_type: m.mem_type ?? null,
      content: redactSecrets(m.content ?? '').text,
    })),
  }

  let rawOutput: string
  try {
    const res = await deps.llm.complete({
      layer: 'l3',
      system: L3_SYSTEM_PROMPT,
      prompt: JSON.stringify(promptPayload),
      bankId: opts.bankId,
    })
    rawOutput = res.text
  } catch (err) {
    deps.logger?.warn?.(`[tlmemory] L3 persona synthesis failed: ${sanitizeErrorMessage(err)}`)
    return { ran: false, skippedReason: 'llm_failed' }
  }

  const cleanedBody = scrubPersonaArtifacts(redactSecrets(extractPersonaBody(rawOutput)).text)
  if (!cleanedBody) {
    return { ran: false, skippedReason: 'invalid_output' }
  }

  const scope: MemoryPartition = family === 'work' ? 'work' : 'core'
  const written = deps.markdownStore.writePersona(
    family,
    { family, scope, trigger: reason, updated_at: Date.now() },
    cleanedBody,
  )

  deps.db.setMeta(l2PersonaSignalKey(family), '')
  deps.db.setMeta(l3PendingKey(family), '0')

  return {
    ran: true,
    reason,
    path: written.path,
    hash: written.hash,
  }
}
