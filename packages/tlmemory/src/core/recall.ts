// packages/tlmemory/src/core/recall.ts
// Budgeted cross-agent recall engine with code-point safe truncation, XML framing,
// two-phase pending/ack dedupe, read-only persona-chat.md summary, and RP/lore isolation.
// Hard constraint: zero cordis / dsh-* / schemastery imports.

import type { MemoryPartition } from '../partition.js'
import type { MemoryDB, StoredMemoryNode } from './db.js'
import { scrubPersonaArtifacts } from './lifecycle/persona-leak.js'
import type { RecallStateStore } from './lifecycle/recall-state.js'
import type { MarkdownStore } from './markdown-store.js'
import { defaultPolicyForHarness } from './scope.js'
import { classifyValidity, hybridSearch, type SearchOptionsV3, type SearchResultV3 } from './search.js'
import type { HarnessPolicy, MemoryFamily, MemoryVisibility, ValidityAxis } from './types.js'
import type { VectorChannel } from './vector-channel.js'

export const DEFAULT_MAX_RESULTS = 5
export const DEFAULT_MAX_CHARS_PER_MEMORY = 500
export const DEFAULT_MAX_TOTAL_RECALL_CHARS = 2000
export const DEFAULT_RECALL_TIMEOUT_MS = 3000
export const RECALL_TRUNCATION_SUFFIX = '…(已截断；可用 memory_search 查看详情)'

const DEFAULT_PERSONA_MAX_CHARS = 360
const ISOLATED_PARTITIONS = new Set<string>(['rp', 'lore'])
const VALID_PARTITIONS = new Set<MemoryPartition>(['core', 'work', 'rp', 'lore'])
const TIMEOUT_SENTINEL = Symbol('recall-timeout')

export type ScopedSearchFn = (
  db: MemoryDB,
  vector: VectorChannel | null,
  query: string,
  opts: SearchOptionsV3,
) => Promise<SearchResultV3[]>

export interface ResolvedScopePolicy {
  basePolicy: HarnessPolicy
  partitions: MemoryPartition[]
  allowRpLore: boolean
  includePersonaChatReadOnly: boolean
}

export interface RecallEngineDeps {
  db: MemoryDB
  vector?: VectorChannel | null
  recallState?: RecallStateStore | null
  markdownStore?: MarkdownStore | null
  searchFn?: ScopedSearchFn
}

export interface RecallRequest {
  query: string
  harness?: string
  sessionId?: string
  bankId?: string
  visibility?: MemoryVisibility
  charId?: string
  partitions?: MemoryPartition[]
  policy?: HarnessPolicy
  family?: MemoryFamily
  originHarness?: string
  includeRpLore?: boolean
  includePersonaChatReadOnly?: boolean
  includeKnowledgeGuide?: boolean
  includeHistorical?: boolean
  includeGlobal?: boolean
  ignoreSent?: boolean
  maxResults?: number
  maxCharsPerMemory?: number
  maxTotalRecallChars?: number
  timeoutMs?: number
  nowMs?: number
}

export interface RecallHit {
  id: string
  name: string
  path: string
  scope: MemoryPartition
  family?: MemoryFamily
  harness: string
  source: string
  validity: ValidityAxis
  score: number
  content: string
  truncated: boolean
  channel: SearchResultV3['channel']
}

export interface RecallResponse {
  text: string
  hits: RecallHit[]
  pageCount: number
  timedOut: boolean
  personaIncluded?: boolean
  pendingRegistered?: string[]
}

export function codePointLength(text: string): number {
  return Array.from(String(text ?? '')).length
}

/**
 * Truncates `text` strictly on Unicode code-point boundaries (`Array.from`) so UTF-16
 * surrogate pairs are never split. Appends `suffix` verbatim whenever truncated.
 */
export function truncateCodePoints(
  text: string,
  maxChars: number,
  suffix: string = RECALL_TRUNCATION_SUFFIX,
): string {
  const input = String(text ?? '')
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.trunc(maxChars)) : 0
  if (limit === 0) return ''
  const chars = Array.from(input)
  if (chars.length <= limit) return input
  const suffixChars = Array.from(suffix)
  if (suffixChars.length >= limit) {
    return suffixChars.slice(0, limit).join('')
  }
  return `${chars.slice(0, limit - suffixChars.length).join('')}${suffix}`
}

export function escapeXmlText(input: string): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function escapeXmlAttr(input: string): string {
  return escapeXmlText(input).replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

/**
 * Truncates raw text so both the raw content and its XML-escaped representation fit within
 * `maxChars` code points without splitting surrogate pairs or XML entities.
 */
function truncateForXml(
  rawText: string,
  maxChars: number,
  suffix: string = RECALL_TRUNCATION_SUFFIX,
): { raw: string; escaped: string; truncated: boolean } {
  const input = String(rawText ?? '')
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.trunc(maxChars)) : 0
  if (limit === 0) return { raw: '', escaped: '', truncated: input.length > 0 }

  const rawChars = Array.from(input)
  const fullEscaped = escapeXmlText(input)
  if (rawChars.length <= limit && codePointLength(fullEscaped) <= limit) {
    return { raw: input, escaped: fullEscaped, truncated: false }
  }

  const suffixChars = Array.from(suffix)
  if (suffixChars.length >= limit) {
    const clipped = suffixChars.slice(0, limit).join('')
    return { raw: clipped, escaped: escapeXmlText(clipped), truncated: true }
  }

  let keepLen = Math.min(rawChars.length, limit - suffixChars.length)
  while (keepLen > 0) {
    const candidateRaw = rawChars.slice(0, keepLen).join('')
    const candidateEscaped = `${escapeXmlText(candidateRaw)}${suffix}`
    if (codePointLength(candidateEscaped) <= limit) {
      return { raw: `${candidateRaw}${suffix}`, escaped: candidateEscaped, truncated: true }
    }
    keepLen -= 1
  }
  return { raw: suffix, escaped: escapeXmlText(suffix), truncated: true }
}

/**
 * Resolves effective partitions, RP/lore access, and read-only persona policy.
 * Excludes `rp`/`lore` unless explicitly allowed by `partitions` (or non-coding default policy / flag).
 */
export function resolveScopePolicy(input: {
  harness?: string
  policy?: HarnessPolicy
  partitions?: MemoryPartition[]
  includeRpLore?: boolean
  includePersonaChatReadOnly?: boolean
}): ResolvedScopePolicy {
  const basePolicy = input.policy ?? defaultPolicyForHarness(input.harness ?? '')
  const hasExplicitPartitions = Array.isArray(input.partitions)
  const sourcePartitions = (hasExplicitPartitions ? input.partitions! : basePolicy.partitions)
    .map((p) => String(p ?? '').trim().toLowerCase())
    .filter((p): p is MemoryPartition => VALID_PARTITIONS.has(p as MemoryPartition))
  const uniqueSource = Array.from(new Set(sourcePartitions))

  const explicitAllowsRpLore = hasExplicitPartitions
    ? uniqueSource.some((p) => ISOLATED_PARTITIONS.has(p))
    : !basePolicy.excludeRpLore && uniqueSource.some((p) => ISOLATED_PARTITIONS.has(p))

  const allowRpLore =
    input.includeRpLore === false ? false : input.includeRpLore === true || explicitAllowsRpLore

  const partitions = allowRpLore
    ? uniqueSource
    : uniqueSource.filter((p) => !ISOLATED_PARTITIONS.has(p))

  return {
    basePolicy,
    partitions,
    allowRpLore,
    includePersonaChatReadOnly:
      input.includePersonaChatReadOnly ?? basePolicy.includePersonaChatReadOnly,
  }
}

export async function runScopedHybridSearch(
  deps: { db: MemoryDB; vector?: VectorChannel | null; searchFn?: ScopedSearchFn },
  query: string,
  opts: {
    bankId?: string
    visibility?: MemoryVisibility
    charId?: string
    family?: MemoryFamily
    originHarness?: string
    includeHistorical?: boolean
    includeGlobal?: boolean
    limit: number
    nowMs: number
    scopePolicy: ResolvedScopePolicy
  },
): Promise<SearchResultV3[]> {
  if (opts.scopePolicy.partitions.length === 0) return []
  const searchFn = deps.searchFn ?? hybridSearch
  // Oversample before filtering out is_leaf === 0 directory rows and excluded partitions
  // so skeleton rows returned by memory_fts never starve real leaf hits in recall or reflect.
  const oversample = Math.max(opts.limit * 3, 20)

  const baseSearchOpts: SearchOptionsV3 = {
    partitions: opts.scopePolicy.partitions,
    includeRpLore: opts.scopePolicy.allowRpLore,
    includeHistorical: opts.includeHistorical,
    family: opts.family,
    visibility: opts.visibility,
    charId: opts.charId,
    harness: opts.originHarness,
    limit: oversample,
    nowMs: opts.nowMs,
  }

  const effectiveBankId = opts.visibility === 'global' ? 'global' : opts.bankId
  const shouldMergeGlobal =
    opts.visibility !== 'workspace' &&
    opts.visibility !== 'global' &&
    Boolean(effectiveBankId && effectiveBankId !== 'global' && opts.includeGlobal !== false)
  const [primaryHits, globalHits] = shouldMergeGlobal
    ? await Promise.all([
        searchFn(deps.db, deps.vector ?? null, query, { ...baseSearchOpts, bankId: effectiveBankId }),
        searchFn(deps.db, deps.vector ?? null, query, { ...baseSearchOpts, bankId: 'global' }),
      ])
    : [
        await searchFn(
          deps.db,
          deps.vector ?? null,
          query,
          effectiveBankId ? { ...baseSearchOpts, bankId: effectiveBankId } : baseSearchOpts,
        ),
        [] as SearchResultV3[],
      ]

  const merged = new Map<string, { hit: SearchResultV3; isPrimaryBank: boolean }>()
  for (const hit of primaryHits) {
    if (hit.is_leaf === 0) continue
    if (!opts.scopePolicy.allowRpLore && ISOLATED_PARTITIONS.has(String(hit.scope).toLowerCase())) {
      continue
    }
    merged.set(hit.id, { hit, isPrimaryBank: true })
  }
  for (const hit of globalHits) {
    if (hit.is_leaf === 0) continue
    if (!opts.scopePolicy.allowRpLore && ISOLATED_PARTITIONS.has(String(hit.scope).toLowerCase())) {
      continue
    }
    if (!merged.has(hit.id)) {
      merged.set(hit.id, { hit, isPrimaryBank: false })
    }
  }

  return Array.from(merged.values())
    .sort((a, b) => {
      if (b.hit.score !== a.hit.score) return b.hit.score - a.hit.score
      if (a.isPrimaryBank !== b.isPrimaryBank) return a.isPrimaryBank ? -1 : 1
      return Number(a.hit.id) - Number(b.hit.id)
    })
    .slice(0, opts.limit)
    .map((entry) => entry.hit)
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.trunc(value)
  }
  return fallback
}

function extractHitBody(node: StoredMemoryNode): string {
  const raw = (node.content ?? node.summary ?? '').trim()
  if (raw) return raw
  return String(node.name ?? '').trim()
}

function readPersonaChatReadOnly(
  markdownStore: MarkdownStore | null | undefined,
  allowRpLore: boolean,
): string {
  if (!markdownStore) return ''
  try {
    const doc = markdownStore.readPersona('chat')
    if (!doc) return ''
    const scope = typeof doc.frontmatter.scope === 'string' ? doc.frontmatter.scope.trim().toLowerCase() : ''
    if (!allowRpLore && ISOLATED_PARTITIONS.has(scope)) return ''
    return scrubPersonaArtifacts(doc.body)
  } catch {
    return ''
  }
}

function countAllowedPages(
  db: MemoryDB,
  scopePolicy: ResolvedScopePolicy,
  bankId?: string,
  charId?: string,
  visibility?: MemoryVisibility,
): number {
  if (scopePolicy.partitions.length === 0) return 0
  const effectiveBankId = visibility === 'global' ? 'global' : bankId
  return db.listPages({
    ...(effectiveBankId ? { bankId: effectiveBankId } : {}),
    ...(visibility ? { visibility } : {}),
    partitions: scopePolicy.partitions,
    ...(charId ? { charId } : {}),
  }).length
}

function buildBudgetedPrompt(params: {
  hits: SearchResultV3[]
  pageCount: number
  includeKnowledgeGuide: boolean
  personaBody: string
  maxCharsPerMemory: number
  maxTotalRecallChars: number
  nowMs: number
}): { text: string; includedHits: RecallHit[]; personaIncluded: boolean } {
  const {
    hits,
    pageCount,
    includeKnowledgeGuide,
    personaBody,
    maxCharsPerMemory,
    maxTotalRecallChars,
    nowMs,
  } = params

  const maxTotal = Math.max(0, maxTotalRecallChars)
  if (maxTotal === 0) return { text: '', includedHits: [], personaIncluded: false }

  const guideBlock =
    pageCount > 0 || includeKnowledgeGuide
      ? `<memory-knowledge-guide page-count="${pageCount}">Knowledge pages available: ${pageCount}. Use memory_search to inspect titles and contents.</memory-knowledge-guide>`
      : ''

  let usedChars = 0
  const sections: string[] = []
  let personaIncluded = false

  if (guideBlock && codePointLength(guideBlock) <= maxTotal) {
    sections.push(guideBlock)
    usedChars += codePointLength(guideBlock)
  }

  if (personaBody) {
    const sepLen = sections.length > 0 ? 1 : 0
    const personaOpen = '<user-persona source="persona-chat.md" readonly="true">'
    const personaClose = '</user-persona>'
    const wrapperLen = codePointLength(personaOpen) + codePointLength(personaClose)
    const remainingAfterGuide = maxTotal - usedChars - sepLen - wrapperLen
    if (remainingAfterGuide > 0) {
      const cap =
        hits.length > 0
          ? Math.min(DEFAULT_PERSONA_MAX_CHARS, Math.floor(remainingAfterGuide * 0.35))
          : Math.min(DEFAULT_PERSONA_MAX_CHARS, remainingAfterGuide)
      const effectivePersonaCap = cap > 0 ? cap : Math.min(DEFAULT_PERSONA_MAX_CHARS, remainingAfterGuide)
      const fittedPersona = truncateForXml(personaBody, effectivePersonaCap)
      if (fittedPersona.escaped) {
        const block = `${personaOpen}${fittedPersona.escaped}${personaClose}`
        if (usedChars + sepLen + codePointLength(block) <= maxTotal) {
          sections.push(block)
          usedChars += sepLen + codePointLength(block)
          personaIncluded = true
        }
      }
    }
  }

  const includedHits: RecallHit[] = []
  if (hits.length > 0) {
    const sepLen = sections.length > 0 ? 1 : 0
    const openTag = '<relevant-memories>\n'
    const closeTag = '\n</relevant-memories>'
    const wrapperCost = sepLen + codePointLength(openTag) + codePointLength(closeTag)
    let remainingForItems = maxTotal - usedChars - wrapperCost
    const lines: string[] = []
    const suffixLen = codePointLength(RECALL_TRUNCATION_SUFFIX)

    for (const hit of hits) {
      const harnessAttr = hit.origin_harness ?? 'unknown'
      const sourceAttr = hit.source || 'manual'
      const validity = hit.validity || classifyValidity(hit, nowMs)
      const itemOpen = `<memory id="${escapeXmlAttr(hit.id)}" harness="${escapeXmlAttr(harnessAttr)}" source="${escapeXmlAttr(sourceAttr)}" validity="${escapeXmlAttr(validity)}">`
      const itemClose = '</memory>'
      const newlineCost = lines.length > 0 ? 1 : 0
      const itemOverhead = newlineCost + codePointLength(itemOpen) + codePointLength(itemClose)
      const availableContentBudget = Math.min(maxCharsPerMemory, remainingForItems - itemOverhead)

      if (availableContentBudget <= 0) break
      if (lines.length > 0 && availableContentBudget <= suffixLen) break

      const rawBody = extractHitBody(hit)
      const fitted = truncateForXml(rawBody, availableContentBudget)
      const line = `${itemOpen}${fitted.escaped}${itemClose}`
      const lineCost = newlineCost + codePointLength(line)
      if (lineCost > remainingForItems) break

      lines.push(line)
      remainingForItems -= lineCost
      includedHits.push({
        id: hit.id,
        name: hit.name,
        path: hit.path,
        scope: hit.scope,
        family: hit.family,
        harness: harnessAttr,
        source: sourceAttr,
        validity,
        score: hit.score,
        content: fitted.raw,
        truncated: fitted.truncated,
        channel: hit.channel,
      })
    }

    if (lines.length > 0) {
      sections.push(`${openTag}${lines.join('\n')}${closeTag}`)
    }
  }

  return {
    text: sections.join('\n'),
    includedHits,
    personaIncluded,
  }
}

export class RecallEngine {
  private readonly db: MemoryDB
  private readonly vector: VectorChannel | null
  private readonly recallState: RecallStateStore | null
  private readonly markdownStore: MarkdownStore | null
  private readonly searchFn?: ScopedSearchFn

  constructor(deps: RecallEngineDeps) {
    this.db = deps.db
    this.vector = deps.vector ?? null
    this.recallState = deps.recallState ?? null
    this.markdownStore = deps.markdownStore ?? null
    this.searchFn = deps.searchFn
  }

  /** Promotes pending IDs to sent in `RecallStateStore` so subsequent recalls suppress them. */
  public ack(sessionId: string, nodeIds?: ReadonlyArray<string>, nowMs?: number): boolean {
    if (!this.recallState) return false
    return this.recallState.ack(sessionId, nodeIds, nowMs)
  }

  public async recall(req: RecallRequest): Promise<RecallResponse> {
    const cleanQuery = String(req.query ?? '').trim()
    if (!cleanQuery) {
      return { text: '', hits: [], pageCount: 0, timedOut: false }
    }

    const timeoutMs =
      req.timeoutMs !== undefined && Number.isFinite(req.timeoutMs)
        ? Math.trunc(req.timeoutMs)
        : DEFAULT_RECALL_TIMEOUT_MS
    if (timeoutMs <= 0) {
      return { text: '', hits: [], pageCount: 0, timedOut: true }
    }

    const maxResults = normalizePositiveInt(req.maxResults, DEFAULT_MAX_RESULTS)
    const maxCharsPerMemory = normalizePositiveInt(req.maxCharsPerMemory, DEFAULT_MAX_CHARS_PER_MEMORY)
    const maxTotalRecallChars = normalizePositiveInt(
      req.maxTotalRecallChars,
      DEFAULT_MAX_TOTAL_RECALL_CHARS,
    )
    const nowMs = req.nowMs ?? Date.now()
    const scopePolicy = resolveScopePolicy({
      harness: req.harness,
      policy: req.policy,
      partitions: req.partitions,
      includeRpLore: req.includeRpLore,
      includePersonaChatReadOnly: req.includePersonaChatReadOnly,
    })

    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const workPromise = (async (): Promise<RecallResponse> => {
      const oversample = Math.max(maxResults * 3, 20)
      const candidates = await runScopedHybridSearch(
        { db: this.db, vector: this.vector, searchFn: this.searchFn },
        cleanQuery,
        {
          bankId: req.bankId,
          visibility: req.visibility,
          charId: req.charId,
          family: req.family,
          originHarness: req.originHarness,
          includeHistorical: req.includeHistorical,
          includeGlobal: req.includeGlobal,
          limit: oversample,
          nowMs,
          scopePolicy,
        },
      )

      if (timedOut) {
        return { text: '', hits: [], pageCount: 0, timedOut: true }
      }

      const sessionId = String(req.sessionId ?? '').trim()
      const filtered = candidates.filter((hit) => {
        if (!sessionId || !this.recallState || req.ignoreSent) return true
        return !this.recallState.isSent(sessionId, hit.id, nowMs)
      })
      const selected = filtered.slice(0, maxResults)

      const pageCount = countAllowedPages(this.db, scopePolicy, req.bankId, req.charId, req.visibility)
      const personaBody = scopePolicy.includePersonaChatReadOnly
        ? readPersonaChatReadOnly(this.markdownStore, scopePolicy.allowRpLore)
        : ''

      const built = buildBudgetedPrompt({
        hits: selected,
        pageCount,
        includeKnowledgeGuide: req.includeKnowledgeGuide === true,
        personaBody,
        maxCharsPerMemory,
        maxTotalRecallChars,
        nowMs,
      })

      if (timedOut) {
        return { text: '', hits: [], pageCount: 0, timedOut: true }
      }

      let pendingRegistered: string[] | undefined
      if (sessionId && this.recallState && built.includedHits.length > 0) {
        const ids = built.includedHits.map((h) => h.id)
        if (this.recallState.registerPending(sessionId, ids, nowMs)) {
          pendingRegistered = ids
        }
      }

      return {
        text: built.text,
        hits: built.includedHits,
        pageCount,
        timedOut: false,
        ...(built.personaIncluded ? { personaIncluded: true } : {}),
        ...(pendingRegistered ? { pendingRegistered } : {}),
      }
    })()

    // Prevent unhandled rejections if the background work rejects after a timeout.
    const safeWorkPromise = workPromise.catch((): RecallResponse => ({
      text: '',
      hits: [],
      pageCount: 0,
      timedOut: false,
    }))

    const timeoutPromise = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        resolve(TIMEOUT_SENTINEL)
      }, timeoutMs)
    })

    try {
      const winner = await Promise.race([safeWorkPromise, timeoutPromise])
      if (winner === TIMEOUT_SENTINEL) {
        return { text: '', hits: [], pageCount: 0, timedOut: true }
      }
      return winner
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
