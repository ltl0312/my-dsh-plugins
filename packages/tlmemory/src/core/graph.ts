// packages/tlmemory/src/core/graph.ts
// Deterministic L1-only derived graph projection and graph lane search.
// Strictly skips `rp` and `lore` records in both projection and default search.
// Hard constraint: zero cordis / dsh-* / schemastery imports; node:sqlite via MemoryDB only.

import crypto from 'node:crypto'
import { derivePartition } from '../partition.js'
import type { SqlDatabase } from '../sqlite.js'
import type { MemoryDB } from './db.js'
import { tokenizeToArray } from './tokenizer.js'
import type { MemoryFamily, MemoryNodeV3, MemoryVisibility } from './types.js'

const MAX_ENTITIES_PER_RECORD = 24
const MAX_CONCEPTS_PER_RECORD = 16
const MAX_EDGE_ENTITIES = 8

const EXCLUDED_SCOPES = new Set(['rp', 'lore'])
const HISTORICAL_STATUSES = new Set(['retired', 'superseded', 'merged'])
const GENERIC_PATH_SEGMENTS = new Set(['core', 'work', 'rp', 'lore', 'unclassified', 'general'])
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'were',
  'not', 'but', 'use', 'using', 'used', 'have', 'has', 'had', 'will', 'can',
  'into', 'about', 'after', 'before', 'when', 'where', 'which', 'what', 'how',
  'then', 'than', 'also', 'only', 'more', 'most', 'some', 'such', 'over', 'out',
  'true', 'false', 'null', 'undefined', 'void', 'const', 'let', 'var', 'return',
])

const IDENTIFIER_RE = /[A-Za-z][A-Za-z0-9_.-]{1,48}/g

export interface GraphSearchOptions {
  bankId?: string
  partitions?: string[]
  allowPartitions?: string[]
  includeRpLore?: boolean
  includeHistorical?: boolean
  family?: MemoryFamily
  visibility?: MemoryVisibility
  harness?: string
  charId?: string
  limit?: number
}

export interface GraphHit {
  nodeId: string
  score: number
}

function resolveRawDb(db: MemoryDB): SqlDatabase {
  return (db as unknown as { db: SqlDatabase }).db
}

function effectiveScope(node: Pick<MemoryNodeV3, 'scope' | 'tree_type' | 'path' | 'name'>): string {
  const explicit = String(node.scope ?? '').trim().toLowerCase()
  if (EXCLUDED_SCOPES.has(explicit)) return explicit
  const derived = derivePartition({
    treeType: String(node.tree_type ?? ''),
    dirPath: String(node.path ?? ''),
    name: String(node.name ?? ''),
  })
  if (EXCLUDED_SCOPES.has(derived.scope)) return derived.scope
  return explicit || derived.scope
}

/** Returns true when a node is permitted to enter the derived knowledge graph. */
export function isGraphEligibleNode(node: MemoryNodeV3): boolean {
  const scope = effectiveScope(node)
  if (EXCLUDED_SCOPES.has(scope)) return false
  if (HISTORICAL_STATUSES.has(String(node.status ?? ''))) return false
  return true
}

function normKey(value: string): string {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase()
}

function stableId(prefix: string, bankId: string, normName: string): string {
  const digest = crypto.createHash('sha256').update(`${prefix}\u0000${bankId}\u0000${normName}`).digest('hex')
  return `${prefix}_${digest.slice(0, 16)}`
}

function splitFieldTerms(raw: string | null | undefined): string[] {
  if (!raw) return []
  return String(raw)
    .split(/[\s,，。;；、:：|()（）[\]{}"'`]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed.map((v) => String(v))
  } catch {
    /* ignore malformed json */
  }
  return []
}

function parseSourceNodeIds(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as { sourceNodeIds?: unknown }
    if (Array.isArray(parsed?.sourceNodeIds)) {
      return parsed.sourceNodeIds.map((v) => String(v))
    }
  } catch {
    /* ignore malformed json */
  }
  return []
}

function extractL1Terms(node: MemoryNodeV3): {
  entities: Array<{ name: string; norm: string }>
  concepts: Array<{ name: string; norm: string }>
  hash: string
} {
  const titleText = String(node.title ?? node.name ?? '').trim()
  const contentText = [node.summary, node.content].filter(Boolean).join('\n').trim()
  const keywords = splitFieldTerms(node.keywords)
  const tags = splitFieldTerms(node.tags)
  const pathSegments = String(node.path ?? '')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && !GENERIC_PATH_SEGMENTS.has(s.toLowerCase()))

  const entityMap = new Map<string, string>()
  const addEntity = (raw: string): void => {
    if (entityMap.size >= MAX_ENTITIES_PER_RECORD) return
    const display = raw.trim().slice(0, 64)
    const norm = normKey(display)
    if (norm.length < 2 || STOPWORDS.has(norm)) return
    if (!entityMap.has(norm)) entityMap.set(norm, display)
  }

  for (const term of keywords) addEntity(term)
  for (const term of tags) addEntity(term)
  if (titleText.length >= 2 && titleText.length <= 32) addEntity(titleText)

  for (const tok of tokenizeToArray(`${titleText} ${keywords.join(' ')} ${tags.join(' ')}`)) {
    addEntity(tok)
  }

  IDENTIFIER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = IDENTIFIER_RE.exec(contentText)) !== null) {
    addEntity(match[0])
    if (entityMap.size >= MAX_ENTITIES_PER_RECORD) break
  }

  const conceptMap = new Map<string, string>()
  const addConcept = (raw: string): void => {
    if (conceptMap.size >= MAX_CONCEPTS_PER_RECORD) return
    const display = raw.trim().slice(0, 64)
    const norm = normKey(display)
    if (norm.length < 2 || STOPWORDS.has(norm)) return
    if (!conceptMap.has(norm)) conceptMap.set(norm, display)
  }
  for (const seg of pathSegments) addConcept(seg)
  for (const term of keywords) addConcept(term)
  for (const term of tags) addConcept(term)

  const l1Signature = JSON.stringify({
    name: titleText,
    path: node.path ?? '',
    keywords: node.keywords ?? '',
    tags: node.tags ?? '',
    content: contentText,
    scope: effectiveScope(node),
  })
  const hash =
    node.content_hash && node.content_hash.trim()
      ? crypto.createHash('sha256').update(`${node.content_hash}\u0000${l1Signature}`).digest('hex')
      : crypto.createHash('sha256').update(l1Signature).digest('hex')

  return {
    entities: [...entityMap.entries()].map(([norm, name]) => ({ norm, name })),
    concepts: [...conceptMap.entries()].map(([norm, name]) => ({ norm, name })),
    hash,
  }
}

function computeEdgeWeight(ownerCount: number): number {
  return 1.0 + Math.max(0, ownerCount - 1) * 0.1
}

function removeNodeProjection(raw: SqlDatabase, nodeIdNum: number, nodeIdStr: string): void {
  const now = Date.now()
  const edges = raw.prepare('SELECT id, source_node_id, props_json FROM graph_edges').all()
  const deleteEdge = raw.prepare('DELETE FROM graph_edges WHERE id = ?')
  const updateEdge = raw.prepare(
    'UPDATE graph_edges SET source_node_id = ?, weight = ?, props_json = ?, updated_at = ? WHERE id = ?',
  )
  for (const row of edges) {
    const parsedIds = parseSourceNodeIds(row.props_json)
    const fallbackOwner = row.source_node_id != null ? String(row.source_node_id) : null
    const ids = parsedIds.length > 0 ? parsedIds : fallbackOwner ? [fallbackOwner] : []
    if (!ids.includes(nodeIdStr) && fallbackOwner !== nodeIdStr) continue
    const next = ids.filter((id) => id !== nodeIdStr)
    if (next.length === 0) {
      deleteEdge.run(String(row.id))
    } else {
      const nextOwnerNum = Number(next[0])
      const nextOwner = Number.isInteger(nextOwnerNum) && nextOwnerNum > 0 ? nextOwnerNum : null
      updateEdge.run(nextOwner, computeEdgeWeight(next.length), JSON.stringify({ sourceNodeIds: next }), now, String(row.id))
    }
  }
  raw.prepare('DELETE FROM graph_projected_records WHERE node_id = ?').run(nodeIdNum)

  const concepts = raw.prepare('SELECT id, node_ids_json FROM graph_concepts').all()
  const updateConcept = raw.prepare('UPDATE graph_concepts SET node_ids_json = ? WHERE id = ?')
  for (const row of concepts) {
    const ids = parseJsonStringArray(row.node_ids_json)
    if (!ids.includes(nodeIdStr)) continue
    const next = ids.filter((id) => id !== nodeIdStr)
    updateConcept.run(JSON.stringify(next), String(row.id))
  }

  const gnodes = raw.prepare('SELECT id, props_json FROM graph_nodes').all()
  const updateGnode = raw.prepare('UPDATE graph_nodes SET props_json = ? WHERE id = ?')
  for (const row of gnodes) {
    const ids = parseSourceNodeIds(row.props_json)
    if (!ids.includes(nodeIdStr)) continue
    const next = ids.filter((id) => id !== nodeIdStr)
    updateGnode.run(JSON.stringify({ sourceNodeIds: next }), String(row.id))
  }
}

/**
 * Deterministically projects a single L1 memory node into the derived knowledge graph.
 * Strictly skips `rp` and `lore` records and cleans up any stale projection if a node transitions there.
 * Idempotent on unchanged content.
 */
export function projectRecordToGraph(db: MemoryDB, node: MemoryNodeV3): void {
  const scope = effectiveScope(node)
  const nodeIdNum = Number(node.id)
  const hasValidId = Number.isInteger(nodeIdNum) && nodeIdNum > 0
  const nodeIdStr = String(nodeIdNum)
  const raw = resolveRawDb(db)

  // Hard isolation invariant: rp and lore records never remain in the derived graph.
  if (EXCLUDED_SCOPES.has(scope)) {
    if (hasValidId) {
      raw.transaction(() => removeNodeProjection(raw, nodeIdNum, nodeIdStr))()
    }
    return
  }

  if (!hasValidId) return

  if (HISTORICAL_STATUSES.has(String(node.status ?? ''))) {
    raw.transaction(() => removeNodeProjection(raw, nodeIdNum, nodeIdStr))()
    return
  }

  const exists = raw.prepare('SELECT id FROM nodes WHERE id = ?').get(nodeIdNum)
  if (!exists) return

  const bankId = String(node.bank_id ?? node.tree_type ?? 'global').trim() || 'global'
  const family: MemoryFamily = node.family ?? (scope === 'work' ? 'work' : 'chat')
  const { entities, concepts, hash } = extractL1Terms(node)

  const existingProj = raw
    .prepare('SELECT bank_id, content_hash FROM graph_projected_records WHERE node_id = ?')
    .get(nodeIdNum)
  if (existingProj && String(existingProj.bank_id) === bankId && String(existingProj.content_hash) === hash) {
    return
  }

  const now = Date.now()

  raw.transaction(() => {
    removeNodeProjection(raw, nodeIdNum, nodeIdStr)

    const entityIds: string[] = []
    const getGnode = raw.prepare('SELECT id, props_json FROM graph_nodes WHERE bank_id = ? AND kind = ? AND norm_name = ?')
    const insertGnode = raw.prepare(
      `INSERT INTO graph_nodes (id, bank_id, scope, family, char_id, kind, name, norm_name, summary, props_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', 'entity', ?, ?, ?, ?, ?, ?)`,
    )
    const updateGnode = raw.prepare(
      'UPDATE graph_nodes SET props_json = ?, updated_at = ? WHERE id = ?',
    )

    for (const entity of entities) {
      const existing = getGnode.get(bankId, 'entity', entity.norm)
      let gid: string
      if (existing) {
        gid = String(existing.id)
        const ids = new Set(parseSourceNodeIds(existing.props_json))
        ids.add(nodeIdStr)
        updateGnode.run(JSON.stringify({ sourceNodeIds: [...ids].sort() }), now, gid)
      } else {
        gid = stableId('gn', bankId, `entity:${entity.norm}`)
        insertGnode.run(
          gid,
          bankId,
          scope,
          family,
          entity.name,
          entity.norm,
          null,
          JSON.stringify({ sourceNodeIds: [nodeIdStr] }),
          now,
          now,
        )
      }
      entityIds.push(gid)
    }

    const edgeEntities = entityIds.slice(0, MAX_EDGE_ENTITIES)
    const getEdge = raw.prepare(
      'SELECT id, source_node_id, props_json FROM graph_edges WHERE bank_id = ? AND src_id = ? AND dst_id = ? AND relation = ?',
    )
    const insertEdge = raw.prepare(
      `INSERT INTO graph_edges (id, bank_id, src_id, dst_id, relation, weight, source_node_id, props_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'co_occurs', ?, ?, ?, ?, ?)`,
    )
    const updateEdge = raw.prepare(
      'UPDATE graph_edges SET weight = ?, source_node_id = ?, props_json = ?, updated_at = ? WHERE id = ?',
    )
    for (let i = 0; i < edgeEntities.length; i += 1) {
      for (let j = i + 1; j < edgeEntities.length; j += 1) {
        const [srcId, dstId] = edgeEntities[i] < edgeEntities[j]
          ? [edgeEntities[i], edgeEntities[j]]
          : [edgeEntities[j], edgeEntities[i]]
        const existingEdge = getEdge.get(bankId, srcId, dstId, 'co_occurs')
        if (existingEdge) {
          const parsedIds = parseSourceNodeIds(existingEdge.props_json)
          const fallbackOwner = existingEdge.source_node_id != null ? String(existingEdge.source_node_id) : null
          const ids = new Set(parsedIds.length > 0 ? parsedIds : fallbackOwner ? [fallbackOwner] : [])
          ids.add(nodeIdStr)
          const nextIds = [...ids].sort()
          const ownerNum = existingEdge.source_node_id != null ? Number(existingEdge.source_node_id) : nodeIdNum
          updateEdge.run(
            computeEdgeWeight(nextIds.length),
            ownerNum,
            JSON.stringify({ sourceNodeIds: nextIds }),
            now,
            String(existingEdge.id),
          )
        } else {
          const eid = stableId('ge', bankId, `${srcId}|${dstId}|co_occurs`)
          insertEdge.run(
            eid,
            bankId,
            srcId,
            dstId,
            computeEdgeWeight(1),
            nodeIdNum,
            JSON.stringify({ sourceNodeIds: [nodeIdStr] }),
            now,
            now,
          )
        }
      }
    }

    const getConcept = raw.prepare('SELECT id, node_ids_json FROM graph_concepts WHERE bank_id = ? AND norm_name = ?')
    const insertConcept = raw.prepare(
      `INSERT INTO graph_concepts (id, bank_id, name, norm_name, description, node_ids_json, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    )
    const updateConcept = raw.prepare(
      'UPDATE graph_concepts SET node_ids_json = ?, updated_at = ? WHERE id = ?',
    )
    for (const concept of concepts) {
      const existing = getConcept.get(bankId, concept.norm)
      if (existing) {
        const ids = new Set(parseJsonStringArray(existing.node_ids_json))
        ids.add(nodeIdStr)
        updateConcept.run(JSON.stringify([...ids].sort()), now, String(existing.id))
      } else {
        const cid = stableId('gc', bankId, concept.norm)
        insertConcept.run(cid, bankId, concept.name, concept.norm, JSON.stringify([nodeIdStr]), now)
      }
    }

    raw
      .prepare(
        `INSERT INTO graph_projected_records (node_id, bank_id, content_hash, projected_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(node_id) DO UPDATE SET
           bank_id = excluded.bank_id,
           content_hash = excluded.content_hash,
           projected_at = excluded.projected_at`,
      )
      .run(nodeIdNum, bankId, hash, now)
  })()
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (m) => `\\${m}`)
}

function resolveAllowedPartitions(opts: GraphSearchOptions): string[] | null {
  const requested = opts.partitions ?? opts.allowPartitions
  if (!requested || requested.length === 0) return null
  if (opts.includeRpLore === true) return requested
  return requested.filter((p) => !EXCLUDED_SCOPES.has(String(p).trim().toLowerCase()))
}

/**
 * Searches the derived knowledge graph by normalized tokens (direct entity + 1-hop edges + concepts).
 * Always excludes `rp` and `lore` records unless `opts.includeRpLore === true`.
 */
export function searchGraph(
  db: MemoryDB,
  queryTokens: string[],
  opts: GraphSearchOptions = {},
): GraphHit[] {
  const allowedPartitions = resolveAllowedPartitions(opts)
  if (allowedPartitions !== null && allowedPartitions.length === 0) return []

  const tokens = [
    ...new Set(
      queryTokens
        .map((t) => normKey(t))
        .filter((t) => t.length >= 2),
    ),
  ]
  if (tokens.length === 0) return []

  const raw = resolveRawDb(db)
  const limit = opts.limit && opts.limit > 0 ? Math.trunc(opts.limit) : 30
  const candidateScores = new Map<string, number>()
  const addScore = (nodeId: string, delta: number): void => {
    const clean = String(nodeId ?? '').trim()
    if (!clean || delta <= 0) return
    candidateScores.set(clean, (candidateScores.get(clean) ?? 0) + delta)
  }

  // 1. Direct entity matches in graph_nodes (do NOT filter by entity scope/family because shared entities merge sourceNodeIds across families; Step 4 enforces node-level filters).
  const nodeWhere: string[] = []
  const nodeParams: unknown[] = []
  if (opts.bankId) {
    nodeWhere.push('bank_id = ?')
    nodeParams.push(opts.bankId)
  }

  const tokenClauses = tokens.map(() => `(norm_name = ? OR norm_name LIKE ? ESCAPE '\\')`)
  const tokenParams: unknown[] = []
  for (const tok of tokens) {
    tokenParams.push(tok, `%${escapeLike(tok)}%`)
  }
  nodeWhere.push(`(${tokenClauses.join(' OR ')})`)

  const matchedEntities = raw
    .prepare(
      `SELECT id, norm_name, props_json
       FROM graph_nodes
       WHERE ${nodeWhere.join(' AND ')}`,
    )
    .all(...nodeParams, ...tokenParams)

  const seedEntityScores = new Map<string, number>()
  for (const row of matchedEntities) {
    const gid = String(row.id)
    const norm = String(row.norm_name)
    let weight = 0
    for (const tok of tokens) {
      if (norm === tok) weight = Math.max(weight, 1.0)
      else if (norm.includes(tok)) weight = Math.max(weight, 0.6)
    }
    seedEntityScores.set(gid, Math.max(seedEntityScores.get(gid) ?? 0, weight))
    for (const nodeId of parseSourceNodeIds(row.props_json)) {
      addScore(nodeId, weight)
    }
  }

  // 2. 1-hop edge expansion from matched entity nodes
  const seedIds = [...seedEntityScores.keys()]
  if (seedIds.length > 0) {
    const placeholders = seedIds.map(() => '?').join(', ')
    const edges = raw
      .prepare(
        `SELECT src_id, dst_id, weight, source_node_id, props_json
         FROM graph_edges
         WHERE (src_id IN (${placeholders}) OR dst_id IN (${placeholders}))`,
      )
      .all(...seedIds, ...seedIds)

    const neighborWeights = new Map<string, number>()
    for (const edge of edges) {
      const srcId = String(edge.src_id)
      const dstId = String(edge.dst_id)
      const edgeWeight = Math.min(2.0, Math.max(0.1, Number(edge.weight ?? 1.0)))
      const seedWeight = Math.max(seedEntityScores.get(srcId) ?? 0, seedEntityScores.get(dstId) ?? 0)
      const owners = parseSourceNodeIds(edge.props_json)
      if (owners.length > 0) {
        for (const ownerId of owners) addScore(ownerId, seedWeight * 0.5 * edgeWeight)
      } else if (edge.source_node_id != null) {
        addScore(String(edge.source_node_id), seedWeight * 0.5 * edgeWeight)
      }
      if (!seedEntityScores.has(srcId)) {
        neighborWeights.set(srcId, Math.max(neighborWeights.get(srcId) ?? 0, seedWeight * 0.35 * edgeWeight))
      }
      if (!seedEntityScores.has(dstId)) {
        neighborWeights.set(dstId, Math.max(neighborWeights.get(dstId) ?? 0, seedWeight * 0.35 * edgeWeight))
      }
    }

    if (neighborWeights.size > 0) {
      const nIds = [...neighborWeights.keys()]
      const nPlaceholders = nIds.map(() => '?').join(', ')
      const nWhere = [`id IN (${nPlaceholders})`]
      const nParams: unknown[] = [...nIds]
      if (opts.bankId) {
        nWhere.push('bank_id = ?')
        nParams.push(opts.bankId)
      }
      const neighbors = raw
        .prepare(`SELECT id, props_json FROM graph_nodes WHERE ${nWhere.join(' AND ')}`)
        .all(...nParams)
      for (const row of neighbors) {
        const w = neighborWeights.get(String(row.id)) ?? 0
        for (const nodeId of parseSourceNodeIds(row.props_json)) {
          addScore(nodeId, w)
        }
      }
    }
  }

  // 3. Direct concept matches in graph_concepts
  const conceptWhere: string[] = []
  const conceptParams: unknown[] = []
  if (opts.bankId) {
    conceptWhere.push('bank_id = ?')
    conceptParams.push(opts.bankId)
  }
  conceptWhere.push(`(${tokenClauses.join(' OR ')})`)
  conceptParams.push(...tokenParams)
  const concepts = raw
    .prepare(`SELECT norm_name, node_ids_json FROM graph_concepts WHERE ${conceptWhere.join(' AND ')}`)
    .all(...conceptParams)
  for (const row of concepts) {
    const norm = String(row.norm_name)
    let weight = 0
    for (const tok of tokens) {
      if (norm === tok) weight = Math.max(weight, 1.2)
      else if (norm.includes(tok)) weight = Math.max(weight, 0.7)
    }
    for (const nodeId of parseJsonStringArray(row.node_ids_json)) {
      addScore(nodeId, weight)
    }
  }

  if (candidateScores.size === 0) return []

  // 4. Filter candidate record IDs against real active nodes & scope invariants
  const numericIds = [...candidateScores.keys()]
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)
  if (numericIds.length === 0) return []

  const idPlaceholders = numericIds.map(() => '?').join(', ')
  const filterWhere = [`id IN (${idPlaceholders})`]
  const filterParams: unknown[] = [...numericIds]
  if (opts.includeRpLore !== true) filterWhere.push("scope NOT IN ('rp', 'lore')")
  if (!opts.includeHistorical) filterWhere.push("status NOT IN ('pending', 'merged', 'superseded', 'retired')")
  if (allowedPartitions) {
    filterWhere.push(`scope IN (${allowedPartitions.map(() => '?').join(', ')})`)
    filterParams.push(...allowedPartitions)
  }
  if (opts.bankId) {
    filterWhere.push('tree_type = ?')
    filterParams.push(opts.bankId)
  }
  if (opts.family) {
    filterWhere.push('family = ?')
    filterParams.push(opts.family)
  }
  if (opts.visibility) {
    filterWhere.push('visibility = ?')
    filterParams.push(opts.visibility)
  }
  if (opts.harness) {
    filterWhere.push('harness = ?')
    filterParams.push(opts.harness)
  }
  if (opts.charId) {
    filterWhere.push("(char_id = ? OR char_id = '')")
    filterParams.push(opts.charId)
  }

  const validRows = raw
    .prepare(`SELECT id FROM nodes WHERE ${filterWhere.join(' AND ')}`)
    .all(...filterParams)

  const hits: GraphHit[] = validRows
    .map((row) => {
      const nodeId = String(row.id)
      return { nodeId, score: candidateScores.get(nodeId) ?? 0 }
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || Number(a.nodeId) - Number(b.nodeId))

  return hits.slice(0, limit)
}
