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

function findSectionRange(lines: string[], headerPattern: RegExp): { start: number; end: number } | null {
  const start = lines.findIndex((line) => headerPattern.test(line.trim()))
  if (start === -1) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i])) {
      end = i
      break
    }
  }
  return { start, end }
}

/**
 * Idempotently updates Codex `config.toml`:
 * - Ensures `[features]` has `hooks = true` without clobbering existing `[features]` keys.
 * - Upserts `[mcp_servers.tlmemory]` with inline `env = { TLMEMORY_HARNESS = "codex" }`.
 */
export function mergeCodexConfigToml(existingToml: string, mcpEntryPath: string): string {
  const normalized = String(existingToml ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  let lines = normalized.length > 0 ? normalized.split('\n') : []
  // Drop single trailing empty split element so section appends stay clean.
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  const featuresRange = findSectionRange(lines, /^\[features\]$/)
  if (featuresRange) {
    let hooksLineIdx = -1
    for (let i = featuresRange.start + 1; i < featuresRange.end; i += 1) {
      if (/^\s*hooks\s*=/.test(lines[i])) {
        hooksLineIdx = i
        break
      }
    }
    if (hooksLineIdx !== -1) {
      lines[hooksLineIdx] = 'hooks = true'
    } else {
      let insertAt = featuresRange.end
      while (insertAt > featuresRange.start + 1 && lines[insertAt - 1].trim() === '') {
        insertAt -= 1
      }
      lines.splice(insertAt, 0, 'hooks = true')
    }
  } else {
    if (lines.length > 0) lines.push('')
    lines.push('[features]', 'hooks = true')
  }

  const mcpLines = buildMcpSection(mcpEntryPath).split('\n')
  const mcpRange = findSectionRange(lines, /^\[mcp_servers\.tlmemory\]$/)
  if (mcpRange) {
    const trailingBlank = mcpRange.end < lines.length && lines[mcpRange.end - 1].trim() === ''
    const replacement = trailingBlank ? [...mcpLines, ''] : mcpLines
    lines = [...lines.slice(0, mcpRange.start), ...replacement, ...lines.slice(mcpRange.end)]
  } else {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') {
      lines.push('')
    }
    lines.push(...mcpLines)
  }

  return `${lines.join('\n')}\n`
}
