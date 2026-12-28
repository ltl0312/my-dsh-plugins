// packages/tlmemory/src/core/markdown-store.ts
// Strict JSON frontmatter Markdown store with content-only hash and RP/lore persona isolation.
// Hard constraint: atomic temp-file writes, traversal guards, zero cordis / dsh-* imports.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { normalizedContentHash } from './db.js'
import type { MemoryFamily } from './types.js'

export type MarkdownFrontmatter = Record<string, unknown>

export interface MarkdownDoc {
  frontmatter: MarkdownFrontmatter
  body: string
  hash: string
}

export interface MarkdownWriteResult {
  path: string
  hash: string
}

const FRONTMATTER_RE = /^---(?:json)?\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ISOLATED_SCOPES = new Set(['rp', 'lore'])
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5.-]*$/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeKeys(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (UNSAFE_KEYS.has(key)) {
      throw new Error(`Forbidden frontmatter key: ${key}`)
    }
    out[key] = value
  }
  return out
}

function assertSafeSlug(value: string, label: string): string {
  const raw = String(value ?? '')
  if (!raw || raw !== raw.trim()) {
    throw new Error(`Invalid ${label}: must be a non-empty trimmed segment`)
  }
  if (raw === '.' || raw === '..' || raw.includes('..')) {
    throw new Error(`Invalid ${label}: path traversal rejected`)
  }
  if (raw.includes('/') || raw.includes('\\') || raw.includes(':') || raw.includes('\0')) {
    throw new Error(`Invalid ${label}: path separators rejected`)
  }
  if (!SAFE_SEGMENT_RE.test(raw)) {
    throw new Error(`Invalid ${label}: contains forbidden characters`)
  }
  return raw
}

function normalizeBankSegment(bank: string): string {
  const raw = String(bank ?? '')
  if (!raw || raw !== raw.trim()) {
    throw new Error('Invalid bank: must be a non-empty trimmed segment')
  }
  if (raw === '.' || raw === '..' || raw.includes('..')) {
    throw new Error('Invalid bank: path traversal rejected')
  }
  if (raw.includes('/') || raw.includes('\\') || raw.includes('\0')) {
    throw new Error('Invalid bank: path separators rejected')
  }
  // Map `:` (e.g. `repo:<hash>`) to `_` for Windows NTFS directory compatibility.
  const normalized = raw.replace(/:/g, '_')
  if (!SAFE_SEGMENT_RE.test(normalized)) {
    throw new Error('Invalid bank: contains forbidden characters')
  }
  return normalized
}

function assertFamily(family: string): MemoryFamily {
  if (family === 'chat' || family === 'work') return family
  throw new Error(`Invalid memory family for markdown store: ${String(family)}`)
}

function assertPersonaIsolation(frontmatter: MarkdownFrontmatter): void {
  const scope = typeof frontmatter.scope === 'string' ? frontmatter.scope.trim().toLowerCase() : ''
  if (ISOLATED_SCOPES.has(scope)) {
    throw new Error(`Refusing to mix '${scope}' memory into shared persona markdown file`)
  }
}

function atomicWriteText(filePath: string, content: string): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.writeFileSync(tmpPath, content, 'utf8')
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      /* ignore cleanup error */
    }
    throw err
  }
}

/**
 * Encodes a document with strict JSON frontmatter and a content-only SHA-256 `hash`
 * derived solely from `body` (invariant to `id` or metadata edits).
 */
export function encodeMarkdownDoc(frontmatter: MarkdownFrontmatter, body: string): string {
  if (!isPlainObject(frontmatter)) {
    throw new Error('Frontmatter must be a plain JSON object')
  }
  const normalizedBody = String(body ?? '').replace(/\r\n/g, '\n')
  const hash = normalizedContentHash(normalizedBody)
  const meta: MarkdownFrontmatter = { ...sanitizeKeys(frontmatter), hash }
  return `---\n${JSON.stringify(meta, null, 2)}\n---\n${normalizedBody}`
}

/**
 * Decodes a Markdown document requiring strict JSON object frontmatter (rejects YAML).
 */
export function decodeMarkdownDoc(raw: string): MarkdownDoc {
  const text = String(raw ?? '')
  const match = FRONTMATTER_RE.exec(text)
  if (!match) {
    throw new Error('Missing strict JSON frontmatter block')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(match[1]!)
  } catch {
    throw new Error('Invalid JSON in markdown frontmatter')
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Markdown frontmatter must be a JSON object')
  }
  const frontmatter = sanitizeKeys(parsed)
  const body = text.slice(match[0].length).replace(/\r\n/g, '\n')
  const hash = normalizedContentHash(body)
  return { frontmatter, body, hash }
}

export class MarkdownStore {
  public readonly rootDir: string

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir)
  }

  private resolveSafePath(...segments: string[]): string {
    const resolved = path.resolve(this.rootDir, ...segments)
    const rel = path.relative(this.rootDir, resolved)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Resolved markdown path escapes store rootDir')
    }
    return resolved
  }

  private readAt(filePath: string): MarkdownDoc | null {
    let raw: string
    try {
      raw = fs.readFileSync(filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
      throw err
    }
    return decodeMarkdownDoc(raw)
  }

  private writeAt(filePath: string, frontmatter: MarkdownFrontmatter, body: string): MarkdownWriteResult {
    const encoded = encodeMarkdownDoc(frontmatter, body)
    atomicWriteText(filePath, encoded)
    return { path: filePath, hash: normalizedContentHash(String(body ?? '')) }
  }

  public readScene(family: MemoryFamily, slug: string): MarkdownDoc | null {
    const safeFamily = assertFamily(family)
    const safeSlug = assertSafeSlug(slug, 'scene slug')
    return this.readAt(this.resolveSafePath('scenes', safeFamily, `${safeSlug}.md`))
  }

  public writeScene(
    family: MemoryFamily,
    slug: string,
    frontmatter: MarkdownFrontmatter,
    body: string,
  ): MarkdownWriteResult {
    const safeFamily = assertFamily(family)
    const safeSlug = assertSafeSlug(slug, 'scene slug')
    return this.writeAt(this.resolveSafePath('scenes', safeFamily, `${safeSlug}.md`), frontmatter, body)
  }

  public readPersona(kind: 'chat' | 'work'): MarkdownDoc | null {
    const safeKind = assertFamily(kind)
    const fileName = safeKind === 'chat' ? 'persona-chat.md' : 'persona-work.md'
    return this.readAt(this.resolveSafePath(fileName))
  }

  public writePersona(
    kind: 'chat' | 'work',
    frontmatter: MarkdownFrontmatter,
    body: string,
  ): MarkdownWriteResult {
    const safeKind = assertFamily(kind)
    assertPersonaIsolation(frontmatter)
    const fileName = safeKind === 'chat' ? 'persona-chat.md' : 'persona-work.md'
    return this.writeAt(this.resolveSafePath(fileName), frontmatter, body)
  }

  public readPage(bank: string, slug: string): MarkdownDoc | null {
    const safeBank = normalizeBankSegment(bank)
    const safeSlug = assertSafeSlug(slug, 'page slug')
    return this.readAt(this.resolveSafePath('pages', safeBank, `${safeSlug}.md`))
  }

  public writePage(
    bank: string,
    slug: string,
    frontmatter: MarkdownFrontmatter,
    body: string,
  ): MarkdownWriteResult {
    const safeBank = normalizeBankSegment(bank)
    const safeSlug = assertSafeSlug(slug, 'page slug')
    return this.writeAt(this.resolveSafePath('pages', safeBank, `${safeSlug}.md`), frontmatter, body)
  }
}
