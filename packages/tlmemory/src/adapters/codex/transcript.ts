// packages/tlmemory/src/adapters/codex/transcript.ts
// Codex rollout JSONL parser, noise filtering, continuation path tracking, and output formatter.
// Hard constraint: zero cordis / dsh-* / schemastery imports.

import {
  extractTextContent,
  parseJsonlLines,
} from '../antigravity/transcript.js'

export interface CodexMessage {
  index: number
  role: 'user' | 'assistant'
  content: string
}

export interface ParsedCodexRollout {
  originator: string | null
  cwd: string | null
  sessionId: string | null
  isInteractive: boolean
  userMessages: Array<{ index: number; text: string }>
  messages: CodexMessage[]
}

export interface CodexHookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SessionStart' | 'UserPromptSubmit'
    additionalContext: string
  }
}

const RELEVANT_MEMORIES_RE = /<relevant-memories\b[^>]*>[\s\S]*?<\/relevant-memories>/gi
const TLMEMORY_TAG_RE = /<tlmemory\b[^>]*>[\s\S]*?<\/tlmemory>/gi
const ENV_CONTEXT_BLOCK_RE = /<environment_context\b[^>]*>[\s\S]*?<\/environment_context>/gi
const INSTRUCTIONS_BLOCK_RE = /<(?:INSTRUCTIONS|user_instructions|agents_md|compaction_summary)\b[^>]*>[\s\S]*?<\/(?:INSTRUCTIONS|user_instructions|agents_md|compaction_summary)>/gi

const IGNORED_NOISE_PATTERNS = [
  /^\s*<environment_context\b/i,
  /^\s*#?\s*AGENTS\.md\b/i,
  /^\s*<(?:INSTRUCTIONS|user_instructions|agents_md|compaction_summary)\b/i,
  /^\s*Another language model started to solve this problem/i,
  /^\s*This session is being continued from a previous conversation/i,
  /^\s*\[compaction summary\]/i,
]

export function isCodexExecOriginator(originator: unknown): boolean {
  if (typeof originator !== 'string') return false
  return originator.trim().toLowerCase().startsWith('codex_exec')
}

export function stripCodexInjectedTags(text: string): string {
  return String(text ?? '')
    .replace(RELEVANT_MEMORIES_RE, '')
    .replace(TLMEMORY_TAG_RE, '')
    .trim()
}

/** Returns true when a Codex user item is host boilerplate, AGENTS.md instructions, or a compaction summary. */
export function isCodexIgnoredNoise(text: string): boolean {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return true
  if (IGNORED_NOISE_PATTERNS.some((re) => re.test(trimmed))) return true
  const withoutBlocks = trimmed
    .replace(ENV_CONTEXT_BLOCK_RE, '')
    .replace(INSTRUCTIONS_BLOCK_RE, '')
    .replace(RELEVANT_MEMORIES_RE, '')
    .replace(TLMEMORY_TAG_RE, '')
    .trim()
  return withoutBlocks.length === 0
}

function cleanUserText(raw: string): string {
  const stripped = stripCodexInjectedTags(raw)
  if (!stripped || isCodexIgnoredNoise(stripped)) return ''
  return stripped
}

/**
 * Parses a Codex rollout JSONL file:
 * - Strips UTF-8 BOM and ignores torn trailing lines.
 * - Detects `session_meta.payload.originator` and marks `codex_exec` non-interactive.
 * - Prefers `event_msg.item_completed.UserMessage` (and `AgentMessage`) over fallback `response_item` entries.
 * - Drops `<environment_context>`, `AGENTS.md` instruction wrappers, and compaction summaries.
 */
export function parseCodexRollout(content: string): ParsedCodexRollout {
  const lines = parseJsonlLines(content)
  let originator: string | null = null
  let cwd: string | null = null
  let sessionId: string | null = null

  const preferredUsers: Array<{ index: number; text: string }> = []
  const fallbackUsers: Array<{ index: number; text: string }> = []
  const preferredAssistants: Array<{ index: number; text: string }> = []
  const fallbackAssistants: Array<{ index: number; text: string }> = []

  for (const { index, entry } of lines) {
    const type = typeof entry.type === 'string' ? entry.type : ''
    const payload =
      entry.payload && typeof entry.payload === 'object' && !Array.isArray(entry.payload)
        ? (entry.payload as Record<string, unknown>)
        : null

    if (type === 'session_meta' && payload) {
      if (originator === null && typeof payload.originator === 'string' && payload.originator.trim()) {
        originator = payload.originator.trim()
      }
      if (cwd === null && typeof payload.cwd === 'string' && payload.cwd.trim()) {
        cwd = payload.cwd.trim()
      }
      if (sessionId === null && typeof payload.id === 'string' && payload.id.trim()) {
        sessionId = payload.id.trim()
      }
      continue
    }

    if (type === 'event_msg' && payload) {
      const pType = typeof payload.type === 'string' ? payload.type : ''
      if (pType === 'context_compacted') continue
      if (pType === 'item_completed' && payload.item && typeof payload.item === 'object') {
        const item = payload.item as Record<string, unknown>
        const itemType = typeof item.type === 'string' ? item.type : ''
        if (itemType === 'UserMessage') {
          const text = cleanUserText(extractTextContent(item.content ?? item.text ?? item.message))
          if (text) preferredUsers.push({ index, text })
        } else if (itemType === 'AgentMessage') {
          const text = extractTextContent(item.content ?? item.text ?? item.message).trim()
          if (text) preferredAssistants.push({ index, text })
        }
        continue
      }
      if (pType === 'user_message') {
        const text = cleanUserText(extractTextContent(payload.message ?? payload.content ?? payload.text))
        if (text) fallbackUsers.push({ index, text })
        continue
      }
      if (pType === 'agent_message') {
        const text = extractTextContent(payload.message ?? payload.content ?? payload.text).trim()
        if (text) fallbackAssistants.push({ index, text })
        continue
      }
    }

    if (type === 'response_item' && payload) {
      const role = typeof payload.role === 'string' ? payload.role : ''
      if (role === 'user') {
        const text = cleanUserText(extractTextContent(payload.content ?? payload.text))
        if (text) fallbackUsers.push({ index, text })
      } else if (role === 'assistant') {
        const text = extractTextContent(payload.content ?? payload.text).trim()
        if (text) fallbackAssistants.push({ index, text })
      }
    }
  }

  const userMessages = preferredUsers.length > 0 ? preferredUsers : fallbackUsers
  const assistantMessages = preferredAssistants.length > 0 ? preferredAssistants : fallbackAssistants
  const messages: CodexMessage[] = [
    ...userMessages.map((m) => ({ index: m.index, role: 'user' as const, content: m.text })),
    ...assistantMessages.map((m) => ({ index: m.index, role: 'assistant' as const, content: m.text })),
  ].sort((a, b) => a.index - b.index)

  return {
    originator,
    cwd,
    sessionId,
    isInteractive: !isCodexExecOriginator(originator),
    userMessages,
    messages,
  }
}

/** Deduplicates and appends `currentPath` onto prior continuation rollout paths. */
export function buildContinuationPaths(existingPaths: ReadonlyArray<string>, currentPath: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of [...existingPaths, currentPath]) {
    const cleaned = String(raw ?? '').trim()
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
  }
  return out
}

export function formatCodexOutput(
  hookEventName: 'SessionStart' | 'UserPromptSubmit',
  additionalContext: string,
): CodexHookOutput {
  const trimmed = String(additionalContext ?? '').trim()
  if (!trimmed) return {}
  return {
    hookSpecificOutput: {
      hookEventName,
      additionalContext: trimmed,
    },
  }
}
