// packages/tlmemory/src/adapters/antigravity/transcript.ts
// Antigravity transcript JSONL parser, tag stripper, dedup cursor helpers, and shared fail-open hook I/O.
// Hard constraint: zero cordis / dsh-* / schemastery imports.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultHomeDir, loadConfig } from '../../core/config-store.js'
import { prefixHash, type RetainCursorStore } from '../../core/lifecycle/retain-cursor.js'
import { resolveBank, type ResolvedBank } from '../../core/scope.js'

export interface ParsedJsonlLine {
  index: number
  raw: string
  entry: Record<string, unknown>
}

export interface ExtractedUserPrompt {
  lineIndex: number
  text: string
  lineHash: string
}

export interface ExtractedConversationMessage {
  role: 'user' | 'assistant'
  content: string
  id: string
  index: number
}

export interface AntigravityInjectOutput {
  injectSteps?: Array<{ systemMessage: { systemMessage: string } }>
}

const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi
const ADDITIONAL_METADATA_RE = /<ADDITIONAL_METADATA\b[^>]*>[\s\S]*?<\/ADDITIONAL_METADATA>/gi
const RELEVANT_MEMORIES_RE = /<relevant-memories\b[^>]*>[\s\S]*?<\/relevant-memories>/gi
const TLMEMORY_TAG_RE = /<tlmemory\b[^>]*>[\s\S]*?<\/tlmemory>/gi
const SYSTEM_MESSAGE_TAG_RE = /<SYSTEM_MESSAGE\b[^>]*>[\s\S]*?<\/SYSTEM_MESSAGE>/gi

export function hooksDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TLMEMORY_DISABLE_HOOKS === '1'
}

export function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

/** Parses UTF-8 JSONL content, stripping leading BOM and skipping blank or torn/corrupt lines. */
export function parseJsonlLines(content: string): ParsedJsonlLine[] {
  const cleaned = stripBom(String(content ?? ''))
  if (!cleaned) return []
  const rawLines = cleaned.split(/\r?\n/)
  const out: ParsedJsonlLine[] = []
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i].trim()
    if (!raw) continue
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push({ index: i, raw, entry: parsed as Record<string, unknown> })
      }
    } catch {
      // Silently ignore torn trailing lines or corrupt entries.
    }
  }
  return out
}

/**
 * Returns the exact byte-stable prefix of `content` up to and including the last valid JSON object line,
 * excluding any torn/incomplete trailing line(s) while preserving original line endings before it.
 */
export function completeJsonlPrefix(content: string): string {
  const cleaned = stripBom(String(content ?? ''))
  if (!cleaned) return ''
  const parts = cleaned.split(/(\r?\n)/)
  let lastValidEnd = -1
  let offset = 0
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]
    const trimmed = line.trim()
    offset += line.length
    if (trimmed) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          lastValidEnd = offset
        }
      } catch {
        // Ignore torn/corrupt lines; only advance end offset on valid JSON objects.
      }
    }
    if (i + 1 < parts.length) offset += parts[i + 1].length
  }
  return lastValidEnd === -1 ? '' : cleaned.slice(0, lastValidEnd)
}

/** Extracts text from a string, `{ text }` object, or content-block array. */
export function extractTextContent(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const block of value) {
      if (typeof block === 'string') {
        parts.push(block)
      } else if (block && typeof block === 'object') {
        const rec = block as Record<string, unknown>
        if (typeof rec.text === 'string') parts.push(rec.text)
      }
    }
    return parts.join('\n')
  }
  if (value && typeof value === 'object' && typeof (value as { text?: unknown }).text === 'string') {
    return (value as { text: string }).text
  }
  return ''
}

/**
 * Unwraps `<USER_REQUEST>...</USER_REQUEST>` when present and strips `<ADDITIONAL_METADATA>`,
 * `<relevant-memories>`, `<tlmemory>`, and `<SYSTEM_MESSAGE>` blocks.
 */
export function stripInjectedTags(text: string): string {
  let working = String(text ?? '')
  const unwrapped: string[] = []
  for (const match of working.matchAll(USER_REQUEST_RE)) {
    if (match[1] !== undefined) unwrapped.push(match[1])
  }
  if (unwrapped.length > 0) {
    working = unwrapped.join('\n\n')
  }
  working = working
    .replace(SYSTEM_MESSAGE_TAG_RE, '')
    .replace(ADDITIONAL_METADATA_RE, '')
    .replace(RELEVANT_MEMORIES_RE, '')
    .replace(TLMEMORY_TAG_RE, '')
  return working.trim()
}

function isUserEntry(entry: Record<string, unknown>): boolean {
  return entry.type === 'USER_INPUT' || entry.role === 'user'
}

function isAssistantEntry(entry: Record<string, unknown>): boolean {
  return entry.type === 'PLANNER_RESPONSE' || entry.role === 'assistant'
}

/** Returns the latest non-empty cleaned user prompt and its JSONL line index for dedup tracking. */
export function extractLatestUserPrompt(content: string): ExtractedUserPrompt | null {
  const lines = parseJsonlLines(content)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const { index, entry } = lines[i]
    if (!isUserEntry(entry)) continue
    const rawText = extractTextContent(entry.content ?? entry.text)
    const cleaned = stripInjectedTags(rawText)
    if (!cleaned) continue
    return {
      lineIndex: index,
      text: cleaned,
      lineHash: prefixHash(`${index}:${cleaned}`),
    }
  }
  return null
}

/** Extracts user and assistant turns starting at JSONL line index `fromIndex`. */
export function extractAntigravityMessages(
  content: string,
  fromIndex = 0,
): { messages: ExtractedConversationMessage[]; nextIndex: number } {
  const lines = parseJsonlLines(content)
  const messages: ExtractedConversationMessage[] = []
  let nextIndex = Math.max(0, fromIndex)

  for (const { index, entry } of lines) {
    if (index < fromIndex) continue
    if (entry.type === 'SYSTEM_MESSAGE') continue
    if (isUserEntry(entry)) {
      const cleaned = stripInjectedTags(extractTextContent(entry.content ?? entry.text))
      if (cleaned) {
        messages.push({ role: 'user', content: cleaned, id: `ag-${index}`, index })
      }
      if (index + 1 > nextIndex) nextIndex = index + 1
    } else if (isAssistantEntry(entry)) {
      const text = extractTextContent(entry.content ?? entry.text).trim()
      if (text) {
        messages.push({ role: 'assistant', content: text, id: `ag-${index}`, index })
      }
      if (index + 1 > nextIndex) nextIndex = index + 1
    }
  }

  return { messages, nextIndex }
}

function injectCursorKey(conversationId: string): string {
  return `antigravity:inject:${conversationId.trim()}`
}

/** Returns false if this exact user JSONL line index + hash was already injected for `conversationId`. */
export function shouldInjectForUserLine(
  store: RetainCursorStore,
  conversationId: string,
  prompt: Pick<ExtractedUserPrompt, 'lineIndex' | 'lineHash'>,
): boolean {
  const id = String(conversationId ?? '').trim()
  if (!id) return true
  const prev = store.get(injectCursorKey(id))
  if (!prev) return true
  return !(prev.itemCount === prompt.lineIndex + 1 && prev.prefixHash === prompt.lineHash)
}

/** Persists the last injected user line index and hash to suppress duplicate tool-callback injections. */
export function markInjectedForUserLine(
  store: RetainCursorStore,
  conversationId: string,
  prompt: { lineIndex: number; lineHash: string; transcriptPath?: string },
): void {
  const id = String(conversationId ?? '').trim()
  if (!id || store.isReadOnly()) return
  store.commit(injectCursorKey(id), {
    prefixHash: prompt.lineHash,
    byteLength: 0,
    itemCount: prompt.lineIndex + 1,
    paths: prompt.transcriptPath ? [prompt.transcriptPath] : [],
    mode: 'append',
  })
}

export function readTranscriptFileSafe(transcriptPath: string): string | null {
  const cleaned = String(transcriptPath ?? '').trim()
  if (!cleaned) return null
  try {
    const stat = fs.statSync(cleaned)
    if (!stat.isFile()) return null
    return stripBom(fs.readFileSync(cleaned, 'utf8'))
  } catch {
    return null
  }
}

export function readStdinSafe(timeoutMs = 1500): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('')
      return
    }
    const chunks: Buffer[] = []
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.stdin.removeAllListeners('data')
      process.stdin.removeAllListeners('end')
      process.stdin.removeAllListeners('error')
      try {
        process.stdin.pause()
      } catch {
        /* ignore */
      }
      resolve(stripBom(Buffer.concat(chunks).toString('utf8')))
    }
    const timer = setTimeout(finish, timeoutMs)
    timer.unref?.()
    process.stdin.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    process.stdin.on('end', finish)
    process.stdin.on('error', finish)
    try {
      process.stdin.resume()
    } catch {
      finish()
    }
  })
}

export function parseHookPayload(raw: string): Record<string, unknown> | null {
  const cleaned = stripBom(String(raw ?? '')).trim()
  if (!cleaned) return null
  try {
    const parsed: unknown = JSON.parse(cleaned)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

export function formatAntigravityInject(context: string): AntigravityInjectOutput {
  const trimmed = String(context ?? '').trim()
  if (!trimmed) return {}
  return {
    injectSteps: [{ systemMessage: { systemMessage: trimmed } }],
  }
}

export function resolveBundledDaemonScript(metaUrl: string): string | undefined {
  const currentDir = path.dirname(fileURLToPath(metaUrl))
  const candidates = [
    path.resolve(currentDir, '..', 'daemon.js'),
    path.resolve(currentDir, '..', 'daemon.cjs'),
    path.resolve(currentDir, '..', '..', 'daemon', 'main.js'),
    path.join(currentDir, 'daemon.js'),
  ]
  return candidates.find((candidate) => fs.existsSync(candidate))
}

export function resolveSafeBank(cwd: string, harness: string, homeDir?: string): ResolvedBank {
  let bankMap: Record<string, string> = {}
  try {
    const cfg = loadConfig({ harness, homeDir: defaultHomeDir(homeDir) })
    bankMap = cfg.bankMap ?? {}
  } catch {
    bankMap = {}
  }
  return resolveBank(cwd, { bankMap })
}

export function extractWorkspaceCwd(payload: Record<string, unknown>): string {
  const paths = payload.workspacePaths
  if (Array.isArray(paths)) {
    const first = paths.find((p): p is string => typeof p === 'string' && p.trim().length > 0)
    if (first) return first.trim()
  }
  if (typeof payload.cwd === 'string' && payload.cwd.trim()) return payload.cwd.trim()
  return ''
}

export function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(metaUrl))
  } catch {
    return false
  }
}

export function writeJsonStdout(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

/** Persists a Stop hook payload into a private (0600) temp file under `<homeDir>/tmp/`. */
export function persistStopPayload(
  homeDir: string,
  payload: Record<string, unknown>,
  prefix = 'ag-stop',
): string {
  const tmpDir = path.join(defaultHomeDir(homeDir), 'tmp')
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
  const filePath = path.join(tmpDir, `${prefix}-${process.pid}-${crypto.randomUUID()}.json`)
  const fd = fs.openSync(filePath, 'w', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(payload), 'utf8')
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.chmodSync(filePath, 0o600)
  } catch {
    /* best effort on Windows */
  }
  return filePath
}
