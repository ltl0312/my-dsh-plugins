// packages/tlmemory/src/core/lifecycle/persona-leak.ts
// Read-only persona artifact scrubber and RP/spirit-term leak auditor (zero LLM).
// Hard constraint: zero cordis / dsh-* / schemastery imports.

import { redactSecrets } from './redact.js'

export interface LeakAuditNode {
  id: string
  scope?: string
  family?: string
  path?: string
  name?: string
  title?: string | null
  summary?: string | null
  content?: string | null
  keywords?: string | null
  tags?: string | null
}

export type LeakField = 'name' | 'title' | 'summary' | 'content' | 'keywords' | 'tags'

export interface LeakFinding {
  nodeId: string
  scope: string
  family: string
  term: string
  field: LeakField
  excerpt: string
}

const CONTEXT_BLOCK_RES: RegExp[] = [
  /<tlmemory_context\b[^>]*>[\s\S]*?<\/tlmemory_context>/gi,
  /<memory_context\b[^>]*>[\s\S]*?<\/memory_context>/gi,
  /<recalled_memory\b[^>]*>[\s\S]*?<\/recalled_memory>/gi,
  /<system[-_]reminder\b[^>]*>[\s\S]*?<\/system[-_]reminder>/gi,
  /<!--\s*tlmemory:[\s\S]*?-->/gi,
  /BEGIN_MEMORY_CONTEXT[\s\S]*?END_MEMORY_CONTEXT/gi,
]

const SCAFFOLD_LINE_RE = /^\s*\[(?:tlmemory|Memory System)\][^\r\n]*$/gim
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const AUDIT_FIELDS: readonly LeakField[] = ['name', 'title', 'summary', 'content', 'keywords', 'tags']
const ISOLATED_RP_SCOPES = new Set(['rp', 'lore'])

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildTermMatcher(term: string): RegExp {
  const escaped = escapeRegExp(term)
  const isAsciiWord = /^[A-Za-z0-9_]+$/.test(term)
  return isAsciiWord ? new RegExp(`\\b${escaped}\\b`, 'i') : new RegExp(escaped, 'i')
}

function makeExcerpt(redactedText: string, index: number, length: number): string {
  let start = Math.max(0, index - 24)
  let end = Math.min(redactedText.length, index + length + 24)
  for (const token of redactedText.matchAll(/\[REDACTED:[A-Z_]+\]/g)) {
    const tStart = token.index ?? 0
    const tEnd = tStart + token[0].length
    if (start > tStart && start < tEnd) start = tStart
    if (end > tStart && end < tEnd) end = tEnd
  }
  return redactedText.slice(start, end).replace(/\s+/g, ' ').trim()
}

/**
 * Strips injected memory-context blocks, HTML metadata comments, scaffold markers,
 * and stray control characters from persona text before persistence or export.
 */
export function scrubPersonaArtifacts(text: string): string {
  let cleaned = String(text ?? '').replace(/\r\n/g, '\n')
  for (const pattern of CONTEXT_BLOCK_RES) {
    cleaned = cleaned.replace(pattern, '')
  }
  cleaned = cleaned
    .replace(SCAFFOLD_LINE_RE, '')
    .replace(CONTROL_CHAR_RE, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return cleaned
}

/**
 * Read-only audit that detects RP/spirit terms leaking into non-isolated (`work`/`core`) nodes.
 * Never mutates input nodes and never invokes an LLM.
 */
export function auditPersonaLeaks(
  nodes: ReadonlyArray<LeakAuditNode>,
  spiritTerms: ReadonlyArray<string>,
): LeakFinding[] {
  const normalizedTerms: Array<{ term: string; matcher: RegExp }> = []
  const seen = new Set<string>()

  for (const raw of spiritTerms) {
    const term = String(raw ?? '').trim()
    if (!term) continue
    const key = term.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    normalizedTerms.push({ term, matcher: buildTermMatcher(term) })
  }
  if (normalizedTerms.length === 0) return []

  const findings: LeakFinding[] = []
  for (const node of nodes) {
    const scope = String(node.scope ?? '').trim().toLowerCase()
    if (ISOLATED_RP_SCOPES.has(scope)) continue
    const family = String(node.family ?? '').trim().toLowerCase()

    for (const field of AUDIT_FIELDS) {
      const value = node[field]
      if (typeof value !== 'string' || value.trim() === '') continue
      const redactedValue = redactSecrets(value).text
      for (const entry of normalizedTerms) {
        const match = entry.matcher.exec(value)
        if (!match) continue
        const redactedMatch = entry.matcher.exec(redactedValue)
        const excerpt = redactedMatch
          ? makeExcerpt(redactedValue, redactedMatch.index, redactedMatch[0].length)
          : '[REDACTED]'
        findings.push({
          nodeId: String(node.id),
          scope,
          family,
          term: entry.term,
          field,
          excerpt,
        })
      }
    }
  }
  return findings
}
