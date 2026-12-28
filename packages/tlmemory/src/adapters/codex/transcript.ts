// packages/tlmemory/src/adapters/codex/transcript.ts
// Codex rollout JSONL parser, noise filtering, continuation path tracking, and output formatter.
// Hard constraint: zero cordis / dsh-* / schemastery imports.

import {
  completeJsonlPrefix,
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
  completeContent: string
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

function stripCodexBoilerplateBlocks(text: string): string {
  return stripCodexInjectedTags(text)
    .replace(ENV_CONTEXT_BLOCK_RE, '')
    .replace(INSTRUCTIONS_BLOCK_RE, '')
    .trim()
}

/** Returns true when a Codex user item contains only host boilerplate, AGENTS.md instructions, unclosed tags, or compaction summaries. */
export function isCodexIgnoredNoise(text: string): boolean {
  const withoutBlocks = stripCodexBoilerplateBlocks(text)
  if (!withoutBlocks) return true
  return IGNORED_NOISE_PATTERNS.some((re) => re.test(withoutBlocks))
}

/** Strips injected memory tags and closed boilerplate blocks, returning empty string if only noise remains. */
export function cleanCodexUserText(raw: string): string {
  const withoutBlocks = stripCodexBoilerplateBlocks(raw)
  if (!withoutBlocks || IGNORED_NOISE_PATTERNS.some((re) => re.test(withoutBlocks))) return ''
  return withoutBlocks
}

/**
 * Parses a Codex rollout JSONL file:
 * - Strips UTF-8 BOM, ignores torn trailing lines, and returns byte-stable `completeContent`.
 * - Detects `session_meta.payload.originator` and marks `codex_exec` non-interactive.
 * - Reconciles `event_msg.item_completed.{UserMessage,AgentMessage}` per turn against fallback
 *   `response_item` / `event_msg.{user_message,agent_message}` entries without dropping earlier fallback-only turns.
 * - Strips closed `<environment_context>` / `<INSTRUCTIONS>` blocks before noise filtering.
 */
export function parseCodexRollout(content: string): ParsedCodexRollout {
  const completeContent = completeJsonlPrefix(content)
  const lines = parseJsonlLines(completeContent)
  let originator: string | null = null
  let cwd: string | null = null
  let sessionId: string | null = null

  const candidates: Array<{
    index: number
    role: 'user' | 'assistant'
    content: string
    source: 'preferred' | 'fallback'
  }> = []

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
          const text = cleanCodexUserText(extractTextContent(item.content ?? item.text ?? item.message))
          if (text) candidates.push({ index, role: 'user', content: text, source: 'preferred' })
        } else if (itemType === 'AgentMessage') {
          const text = extractTextContent(item.content ?? item.text ?? item.message).trim()
          if (text) candidates.push({ index, role: 'assistant', content: text, source: 'preferred' })
        }
        continue
      }
      if (pType === 'user_message') {
        const text = cleanCodexUserText(extractTextContent(payload.message ?? payload.content ?? payload.text))
        if (text) candidates.push({ index, role: 'user', content: text, source: 'fallback' })
        continue
      }
      if (pType === 'agent_message') {
        const text = extractTextContent(payload.message ?? payload.content ?? payload.text).trim()
        if (text) candidates.push({ index, role: 'assistant', content: text, source: 'fallback' })
        continue
      }
    }

    if (type === 'response_item' && payload) {
      const role = typeof payload.role === 'string' ? payload.role : ''
      if (role === 'user') {
        const text = cleanCodexUserText(extractTextContent(payload.content ?? payload.text))
        if (text) candidates.push({ index, role: 'user', content: text, source: 'fallback' })
      } else if (role === 'assistant') {
        const text = extractTextContent(payload.content ?? payload.text).trim()
        if (text) candidates.push({ index, role: 'assistant', content: text, source: 'fallback' })
      }
    }
  }

  const reconciled: typeof candidates = []
  for (const candidate of candidates) {
    const last = reconciled[reconciled.length - 1]
    if (candidate.source === 'preferred') {
      if (last && last.role === candidate.role && last.source === 'fallback') {
        reconciled.pop()
      }
      while (
        reconciled.length > 0 &&
        reconciled[reconciled.length - 1].role === candidate.role &&
        reconciled[reconciled.length - 1].source === 'fallback' &&
        reconciled[reconciled.length - 1].content === candidate.content
      ) {
        reconciled.pop()
      }
      reconciled.push(candidate)
    } else {
      if (last && last.role === candidate.role && last.source === 'preferred' && last.content === candidate.content) {
        continue
      }
      reconciled.push(candidate)
    }
  }

  const messages: CodexMessage[] = reconciled.map((m) => ({
    index: m.index,
    role: m.role,
    content: m.content,
  }))
  const userMessages = messages
    .filter((m) => m.role === 'user')
    .map((m) => ({ index: m.index, text: m.content }))

  return {
    originator,
    cwd,
    sessionId,
    isInteractive: !isCodexExecOriginator(originator),
    userMessages,
    messages,
    completeContent,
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
