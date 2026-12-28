// packages/tlmemory/src/adapters/codex/templates.ts
// Pure generators and idempotent mergers for Codex hooks.json (nested matcher groups) and config.toml.

import path from 'node:path'
import { formatNodeCommand, type MatcherHookGroup } from '../antigravity/templates.js'

export interface CodexHooksFile {
  hooks: Record<string, MatcherHookGroup[]>
  [key: string]: unknown
}

const TLMEMORY_HOOK_MARKERS = [
  'codex-session-start',
  'codex-prompt',
  'codex-stop',
  'codex-post-tool-use',
  'tlmemory',
]

function isTlmemoryHookGroup(group: unknown): boolean {
  if (!group || typeof group !== 'object') return false
  const hooks = (group as { hooks?: unknown }).hooks
  if (!Array.isArray(hooks)) return false
  return hooks.some((entry) => {
    const cmd = typeof (entry as { command?: unknown })?.command === 'string'
      ? (entry as { command: string }).command.toLowerCase()
      : ''
    return TLMEMORY_HOOK_MARKERS.some((marker) => cmd.includes(marker))
  })
}

export function buildCodexHooksJson(
  scripts: {
    sessionStart: string
    prompt: string
    stop: string
    postToolUse?: string
  },
  opts: { enablePostToolUse?: boolean } = {},
): CodexHooksFile {
  const hooks: Record<string, MatcherHookGroup[]> = {
    SessionStart: [
      { hooks: [{ type: 'command', command: formatNodeCommand(path.resolve(scripts.sessionStart)), timeout: 10 }] },
    ],
    UserPromptSubmit: [
      { hooks: [{ type: 'command', command: formatNodeCommand(path.resolve(scripts.prompt)), timeout: 10 }] },
    ],
    Stop: [
      { hooks: [{ type: 'command', command: formatNodeCommand(path.resolve(scripts.stop)), timeout: 10 }] },
    ],
  }
  if (opts.enablePostToolUse && scripts.postToolUse) {
    hooks.PostToolUse = [
      { hooks: [{ type: 'command', command: formatNodeCommand(path.resolve(scripts.postToolUse)), timeout: 10 }] },
    ]
  }
  return { hooks }
}

/** Idempotently merges tlmemory matcher groups into an existing Codex hooks.json object. */
export function mergeCodexHooksJson(
  existing: Record<string, unknown> | null,
  incoming: CodexHooksFile,
): CodexHooksFile {
  const base: Record<string, unknown> = existing && typeof existing === 'object' ? { ...existing } : {}
  const prevHooks =
    base.hooks && typeof base.hooks === 'object' && !Array.isArray(base.hooks)
      ? (base.hooks as Record<string, unknown>)
      : {}
  const nextHooks: Record<string, MatcherHookGroup[]> = {}

  for (const [eventName, entries] of Object.entries(prevHooks)) {
    nextHooks[eventName] = Array.isArray(entries) ? (entries.slice() as MatcherHookGroup[]) : []
  }

  for (const [eventName, newGroups] of Object.entries(incoming.hooks)) {
    const preserved = (nextHooks[eventName] ?? []).filter((group) => !isTlmemoryHookGroup(group))
    nextHooks[eventName] = [...preserved, ...newGroups]
  }

  return { ...base, hooks: nextHooks }
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function buildMcpSection(mcpEntryPath: string): string {
  return [
    '[mcp_servers.tlmemory]',
    'command = "node"',
    `args = ["${escapeTomlString(path.resolve(mcpEntryPath))}"]`,
    'env = { TLMEMORY_HARNESS = "codex" }',
  ].join('\n')
}

const TABLE_HEADER_RE = /^\s*\[\[?[^\]\r\n]+\]\]?\s*(?:#.*)?$/
const FEATURES_HEADER_RE = /^\s*\[\s*features\s*\]\s*(?:#.*)?$/
const TLMEMORY_MCP_SECTION_RE = /^\s*\[\s*mcp_servers\.tlmemory(?:\.[^\]]+)?\s*\]\s*(?:#.*)?$/

type TomlStringMode = null | '"' | "'" | '"""' | "'''"
interface TomlScanState {
  bracketDepth: number
  stringMode: TomlStringMode
}

function advanceTomlScanState(line: string, state: TomlScanState): void {
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    const triple = line.slice(i, i + 3)
    if (state.stringMode === '"""') {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (triple === '"""') {
        state.stringMode = null
        i += 3
        continue
      }
      i += 1
      continue
    }
    if (state.stringMode === "'''") {
      if (triple === "'''") {
        state.stringMode = null
        i += 3
        continue
      }
      i += 1
      continue
    }
    if (state.stringMode === '"') {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '"') state.stringMode = null
      i += 1
      continue
    }
    if (state.stringMode === "'") {
      if (ch === "'") state.stringMode = null
      i += 1
      continue
    }
    if (ch === '#') break
    if (triple === '"""') {
      state.stringMode = '"""'
      i += 3
      continue
    }
    if (triple === "'''") {
      state.stringMode = "'''"
      i += 3
      continue
    }
    if (ch === '"') {
      state.stringMode = '"'
      i += 1
      continue
    }
    if (ch === "'") {
      state.stringMode = "'"
      i += 1
      continue
    }
    if (ch === '[') state.bracketDepth += 1
    else if (ch === ']' && state.bracketDepth > 0) state.bracketDepth -= 1
    i += 1
  }
}

interface TomlSection {
  header: string
  start: number
  end: number
}

function parseTomlSections(lines: string[]): TomlSection[] {
  const sections: TomlSection[] = []
  const state: TomlScanState = { bracketDepth: 0, stringMode: null }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (state.bracketDepth === 0 && state.stringMode === null && TABLE_HEADER_RE.test(line)) {
      if (sections.length > 0) sections[sections.length - 1].end = i
      sections.push({ header: line, start: i, end: lines.length })
      continue
    }
    advanceTomlScanState(line, state)
  }
  return sections
}

/**
 * Idempotently updates Codex `config.toml`:
 * - Matches `[features]` with optional whitespace/trailing `# comment` and ignores `["..."]` inside multiline arrays.
 * - Sets `hooks = true` without clobbering sibling `[features]` keys.
 * - Replaces `[mcp_servers.tlmemory]` and removes any `[mcp_servers.tlmemory.*]` sub-tables (e.g. `.env`),
 *   writing inline `env = { TLMEMORY_HARNESS = "codex" }`.
 */
export function mergeCodexConfigToml(existingToml: string, mcpEntryPath: string): string {
  const normalized = String(existingToml ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  let lines = normalized.length > 0 ? normalized.split('\n') : []
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  const featuresSection = parseTomlSections(lines).find((s) => FEATURES_HEADER_RE.test(s.header))
  if (featuresSection) {
    let hooksLineIdx = -1
    const state: TomlScanState = { bracketDepth: 0, stringMode: null }
    for (let i = featuresSection.start + 1; i < featuresSection.end; i += 1) {
      if (state.bracketDepth === 0 && state.stringMode === null && /^\s*hooks\s*=/.test(lines[i])) {
        hooksLineIdx = i
        break
      }
      advanceTomlScanState(lines[i], state)
    }
    if (hooksLineIdx !== -1) {
      lines[hooksLineIdx] = 'hooks = true'
    } else {
      let insertAt = featuresSection.end
      while (insertAt > featuresSection.start + 1 && lines[insertAt - 1].trim() === '') {
        insertAt -= 1
      }
      lines.splice(insertAt, 0, 'hooks = true')
    }
  } else {
    if (lines.length > 0) lines.push('')
    lines.push('[features]', 'hooks = true')
  }

  const mcpLines = buildMcpSection(mcpEntryPath).split('\n')
  const mcpSections = parseTomlSections(lines).filter((s) => TLMEMORY_MCP_SECTION_RE.test(s.header))
  if (mcpSections.length > 0) {
    const first = mcpSections[0]
    const trailingBlank = first.end < lines.length && lines[first.end - 1].trim() === ''
    // Rebuild line list keeping non-tlmemory sections intact and emitting a single canonical section at first match.
    const nextLines: string[] = []
    let cursor = 0
    for (let idx = 0; idx < mcpSections.length; idx += 1) {
      const sec = mcpSections[idx]
      nextLines.push(...lines.slice(cursor, sec.start))
      if (idx === 0) {
        nextLines.push(...(trailingBlank ? [...mcpLines, ''] : mcpLines))
      }
      cursor = sec.end
    }
    if (
      cursor < lines.length &&
      lines[cursor].trim() !== '' &&
      nextLines.length > 0 &&
      nextLines[nextLines.length - 1].trim() !== ''
    ) {
      nextLines.push('')
    }
    nextLines.push(...lines.slice(cursor))
    while (nextLines.length > 0 && nextLines[nextLines.length - 1] === '') {
      nextLines.pop()
    }
    lines = nextLines
  } else {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') {
      lines.push('')
    }
    lines.push(...mcpLines)
  }

  return `${lines.join('\n')}\n`
}
