// packages/tlmemory/src/core/pipeline/l2.ts
// L2 scene synthesis: runs when newMemoriesSinceL2 >= 5 (strictly excluding rp/lore),
// selects top-3 BM25 scenes, updates scenes/<family>/*.md + pages table, and emits persona update signal.
// Hard constraint: zero cordis / dsh-* / schemastery / extractor imports.

import fs from 'node:fs'
import path from 'node:path'
import type { MemoryPartition } from '../../partition.js'
import type { MemoryDB } from '../db.js'
import { scrubPersonaArtifacts } from '../lifecycle/persona-leak.js'
import { redactSecrets } from '../lifecycle/redact.js'
import type { MarkdownStore } from '../markdown-store.js'
import { getTokenizer, tokenizeToArray } from '../tokenizer.js'
import type { MemoryFamily, PageRecord } from '../types.js'
import { extractJsonPayload, sanitizeErrorMessage, type LlmClient, type PipelineLogger } from './llm-client.js'

export const L2_MIN_NEW_MEMORIES = 5
export const L2_TOP_SCENES = 3

const ISOLATED_SCOPES = new Set(['rp', 'lore'])
const SAFE_SLUG_RE = /^[A-Za-z0-9_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5.-]*$/

export function l2PendingKey(family: MemoryFamily, bankId: string): string {
  return `l2_pending_count:${family}:${bankId}`
}

export function l2PersonaSignalKey(family: MemoryFamily): string {
  return `l2_persona_update_requested:${family}`
}

export function getL2PendingCount(db: MemoryDB, family: MemoryFamily, bankId: string): number {
  const raw = db.getMeta(l2PendingKey(family, bankId))
  const n = raw ? Number.parseInt(raw, 10) : 0
  return Number.isFinite(n) && n > 0 ? n : 0
}

export interface L2Deps {
  db: MemoryDB
  llm: Pick<LlmClient, 'complete'>
  markdownStore: MarkdownStore
  logger?: PipelineLogger
}

export interface L2Options {
  force?: boolean
  newMemoriesSinceL2?: number
  scope?: string
  charId?: string
}

export interface L2Result {
  ran: boolean
  skippedReason?: 'isolated_scope' | 'threshold_not_met' | 'no_memories' | 'llm_failed' | 'invalid_output'
  updatedSlugs: string[]
  personaUpdateRequested: boolean
  pages: PageRecord[]
}

interface SceneCandidate {
  slug: string
  title: string
  body: string
  tags: string[]
  bm25: number
}

const L2_SYSTEM_PROMPT = `You synthesize durable L1 memories into concise L2 topic scene documents.
Rules:
1. Update or create up to 3 topic scenes strictly grounded in the provided memories and existing scenes.
2. Preserve verbatim ports, paths, versions, commands, and identifiers.
3. Only reference source_node_ids that appear in the input memories.
4. Output strictly a single JSON object with no markdown fences:
{"scenes":[{"slug":"safe-slug","title":"Scene Title","body":"concise markdown body","tags":["tag"],"source_node_ids":["1"]}]}`

function safeSlug(raw: string): string | null {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_\u4e00-\u9fa5.-]/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.-]+/, '')
  if (!cleaned || cleaned.includes('/') || cleaned.includes('\\') || cleaned.includes(':')) return null
  return SAFE_SLUG_RE.test(cleaned) ? cleaned.slice(0, 64) : null
}

function loadExistingScenes(markdownStore: MarkdownStore, family: MemoryFamily): SceneCandidate[] {
  const dir = path.join(markdownStore.rootDir, 'scenes', family)
  let entries: string[] = []
  try {
    entries = fs.readdirSync(dir).filter((name) => name.endsWith('.md'))
  } catch {
    return []
  }

  const out: SceneCandidate[] = []
  for (const file of entries) {
    const slug = file.slice(0, -3)
    if (!SAFE_SLUG_RE.test(slug)) continue
    try {
      const doc = markdownStore.readScene(family, slug)
      if (!doc) continue
      const scope = typeof doc.frontmatter.scope === 'string' ? doc.frontmatter.scope.trim().toLowerCase() : ''
      if (ISOLATED_SCOPES.has(scope)) continue
      out.push({
        slug,
        title: typeof doc.frontmatter.title === 'string' ? doc.frontmatter.title : slug,
        body: doc.body,
        tags: Array.isArray(doc.frontmatter.tags) ? doc.frontmatter.tags.map(String) : [],
        bm25: 0,
      })
    } catch {
      /* ignore corrupt or invalid scene file */
    }
  }
  return out
}

function rankTopScenesBm25(scenes: SceneCandidate[], queryText: string, topK = L2_TOP_SCENES): SceneCandidate[] {
  if (scenes.length === 0) return []
  const tokenizer = getTokenizer()
  const qTerms = [...new Set(tokenizeToArray(queryText, tokenizer))]
  if (qTerms.length === 0) return scenes.slice(0, topK)

  const docs = scenes.map((s) => {
    const tokens = tokenizeToArray(`${s.slug} ${s.title} ${s.tags.join(' ')} ${s.body}`, tokenizer)
    const tf = new Map<string, number>()
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
    return { scene: s, len: Math.max(1, tokens.length), tf }
  })
  const avgDl = docs.reduce((sum, d) => sum + d.len, 0) / docs.length
  const k1 = 1.2
  const b = 0.75

  for (const doc of docs) {
    let score = 0
    for (const term of qTerms) {
      const freq = doc.tf.get(term) ?? 0
      if (freq === 0) continue
      const df = docs.reduce((acc, d) => acc + (d.tf.has(term) ? 1 : 0), 0)
      const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))
      score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (doc.len / avgDl))))
    }
    doc.scene.bm25 = score
  }

  return docs
    .sort((a, bDoc) => bDoc.scene.bm25 - a.scene.bm25 || a.scene.slug.localeCompare(bDoc.scene.slug))
    .slice(0, topK)
    .map((d) => d.scene)
}

/**
 * Runs L2 scene synthesis for `(family, bankId)` once `newMemoriesSinceL2 >= 5`.
 * Strictly rejects and excludes `rp`/`lore` records.
 */
export async function runL2Scenes(
  deps: L2Deps,
  family: MemoryFamily,
  bankId: string,
  opts: L2Options = {},
): Promise<L2Result> {
  const empty: L2Result = { ran: false, updatedSlugs: [], personaUpdateRequested: false, pages: [] }
  if (opts.scope && ISOLATED_SCOPES.has(opts.scope.trim().toLowerCase())) {
    return { ...empty, skippedReason: 'isolated_scope' }
  }

  const pending = opts.newMemoriesSinceL2 ?? getL2PendingCount(deps.db, family, bankId)
  if (!opts.force && pending < L2_MIN_NEW_MEMORIES) {
    return { ...empty, skippedReason: 'threshold_not_met' }
  }

  const cleanBank = String(bankId ?? '').trim() || 'global'
  const allowedPartitions: MemoryPartition[] = family === 'work' ? ['work', 'core'] : ['core']
  const memories = deps.db
    .listNodesFiltered({
      family,
      bankId: cleanBank,
      partitions: allowedPartitions,
      leavesOnly: true,
      status: 'confirmed',
      limit: 40,
    })
    .filter((node) => !ISOLATED_SCOPES.has(String(node.scope).toLowerCase()))

  if (memories.length === 0) {
    return { ...empty, skippedReason: 'no_memories' }
  }

  const validIds = new Set(memories.map((m) => m.id))
  const queryText = memories.map((m) => `${m.name} ${m.keywords ?? ''} ${m.content ?? ''}`).join(' ')
  const existingScenes = rankTopScenesBm25(loadExistingScenes(deps.markdownStore, family), queryText, L2_TOP_SCENES)

  const promptPayload = {
    family,
    bankId,
    existing_scenes: existingScenes.map((s) => ({
      slug: s.slug,
      title: s.title,
      body: s.body,
      tags: s.tags,
    })),
    memories: memories.map((m) => ({
      id: m.id,
      name: m.name,
      scene: m.scene_name ?? 'general',
      content: redactSecrets(m.content ?? '').text,
      keywords: m.keywords ?? '',
    })),
  }

  let rawOutput: string
  try {
    const res = await deps.llm.complete({
      layer: 'l2',
      system: L2_SYSTEM_PROMPT,
      prompt: JSON.stringify(promptPayload),
      bankId,
    })
    rawOutput = res.text
  } catch (err) {
    deps.logger?.warn?.(`[tlmemory] L2 synthesis failed: ${sanitizeErrorMessage(err)}`)
    return { ...empty, skippedReason: 'llm_failed' }
  }

  let parsedScenes: unknown[]
  try {
    const parsed = JSON.parse(extractJsonPayload(rawOutput)) as { scenes?: unknown }
    if (!Array.isArray(parsed?.scenes)) return { ...empty, skippedReason: 'invalid_output' }
    parsedScenes = parsed.scenes
  } catch {
    return { ...empty, skippedReason: 'invalid_output' }
  }

  const pageScope: MemoryPartition = family === 'work' ? 'work' : 'core'
  const updatedSlugs: string[] = []
  const pages: PageRecord[] = []
  const nowMs = Date.now()

  for (const entry of parsedScenes.slice(0, L2_TOP_SCENES)) {
    const item = entry as {
      slug?: unknown
      title?: unknown
      body?: unknown
      tags?: unknown
      source_node_ids?: unknown
    }
    const slug = safeSlug(String(item.slug ?? ''))
    if (!slug) continue
    const cleanBody = scrubPersonaArtifacts(redactSecrets(String(item.body ?? '')).text)
    if (!cleanBody) continue
    const title = scrubPersonaArtifacts(redactSecrets(String(item.title ?? slug)).text) || slug
    const tags = Array.isArray(item.tags) ? item.tags.map((t) => String(t).trim()).filter(Boolean) : []
    const sourceNodeIds = Array.isArray(item.source_node_ids)
      ? item.source_node_ids.map(String).filter((id) => validIds.has(id))
      : []

    deps.markdownStore.writeScene(
      family,
      slug,
      { slug, title, family, bank_id: bankId, scope: pageScope, tags, source_node_ids: sourceNodeIds, updated_at: nowMs },
      cleanBody,
    )
    const page = deps.db.upsertPage({
      bank_id: bankId,
      scope: pageScope,
      family,
      char_id: opts.charId ?? '',
      slug,
      title,
      kind: 'topic',
      body: cleanBody,
      source_node_ids: sourceNodeIds,
      tags,
    })
    updatedSlugs.push(slug)
    pages.push(page)
  }

  if (updatedSlugs.length === 0) {
    return { ...empty, skippedReason: 'invalid_output' }
  }

  deps.db.setMeta(l2PendingKey(family, bankId), '0')
  deps.db.setMeta(l2PersonaSignalKey(family), String(nowMs))

  return {
    ran: true,
    updatedSlugs,
    personaUpdateRequested: true,
    pages,
  }
}
