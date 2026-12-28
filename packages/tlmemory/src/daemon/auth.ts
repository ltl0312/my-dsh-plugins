// packages/tlmemory/src/daemon/auth.ts
// Strict loopback Host/Origin validation, constant-time bearer auth, import path allowlist, and CSV escaping.

import crypto from 'node:crypto'
import fs from 'node:fs'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { defaultHomeDir } from '../core/config-store.js'

const IPV4_OR_NAME_HOST_RE = /^([a-zA-Z0-9.-]+)(?::(\d{1,5}))?$/
const IPV6_HOST_RE = /^\[([^\]]+)\](?::(\d{1,5}))?$/
const ALLOWED_HTTP_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]'])
const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/

export interface HostOriginCheckResult {
  ok: boolean
  reason?: string
}

export class ImportPathError extends Error {
  public readonly statusCode: 403 | 404

  constructor(message: string, statusCode: 403 | 404 = 403) {
    super(message)
    this.name = 'ImportPathError'
    this.statusCode = statusCode
  }
}

function isValidPort(rawPort: string | undefined): boolean {
  if (rawPort === undefined) return true
  const num = Number.parseInt(rawPort, 10)
  return Number.isInteger(num) && num >= 1 && num <= 65535 && String(num) === rawPort
}

/** Strict Host header allowlist: `127.0.0.1`, `localhost`, or `[::1]` with optional numeric port. */
export function isAllowedHost(hostHeader: string | string[] | undefined): boolean {
  if (typeof hostHeader !== 'string') return false
  const trimmed = hostHeader.trim()
  if (!trimmed || /\s|,|@|\/|\\/.test(trimmed)) return false

  if (trimmed.startsWith('[')) {
    const match = IPV6_HOST_RE.exec(trimmed)
    if (!match) return false
    return match[1] === '::1' && isValidPort(match[2])
  }

  const match = IPV4_OR_NAME_HOST_RE.exec(trimmed)
  if (!match) return false
  const hostname = match[1].toLowerCase()
  return (hostname === '127.0.0.1' || hostname === 'localhost') && isValidPort(match[2])
}

/**
 * Strict Origin header allowlist (blocks CSWSH / DNS-rebinding):
 * - Absent Origin (undefined): allowed for non-browser local clients (Host + bearer token still apply).
 * - Empty, `'null'`, or malformed Origin: rejected.
 * - `http:` / `https:` with hostname strictly `127.0.0.1`, `localhost`, or `[::1]`.
 * - `dsh-app://app` (DSH desktop renderer origin).
 */
export function isAllowedOrigin(originHeader: string | string[] | undefined): boolean {
  if (originHeader === undefined) return true
  if (typeof originHeader !== 'string') return false
  const trimmed = originHeader.trim()
  if (!trimmed || trimmed.toLowerCase() === 'null') return false

  try {
    const parsed = new URL(trimmed)
    if (parsed.username !== '' || parsed.password !== '') return false
    const protocol = parsed.protocol.toLowerCase()
    const hostname = parsed.hostname.toLowerCase()

    if (protocol === 'http:' || protocol === 'https:') {
      return ALLOWED_HTTP_HOSTNAMES.has(hostname)
    }
    if (protocol === 'dsh-app:') {
      return hostname === 'app'
    }
    return false
  } catch {
    return false
  }
}

/** Validates both `Host` and `Origin` headers on an incoming HTTP request or WS upgrade. */
export function validateHostOrigin(req: Pick<http.IncomingMessage, 'headers'>): HostOriginCheckResult {
  if (!isAllowedHost(req.headers.host)) {
    return { ok: false, reason: 'Invalid Host header' }
  }
  if (!isAllowedOrigin(req.headers.origin)) {
    return { ok: false, reason: 'Invalid Origin header' }
  }
  return { ok: true }
}

/**
 * Extracts a bearer token from:
 * - `Authorization: Bearer <token>`
 * - `X-TLMemory-Token: <token>`
 * - `?token=<token>` (ONLY when `opts.allowQueryToken === true`, used strictly for WebSocket upgrades).
 */
export function extractBearerToken(
  req: Pick<http.IncomingMessage, 'headers' | 'url'>,
  opts: { allowQueryToken?: boolean } = {},
): string | null {
  const authHeader = req.headers.authorization
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
    if (match) {
      const candidate = match[1].trim()
      if (candidate.length > 0 && !/\s/.test(candidate)) return candidate
    }
  }

  const headerToken = req.headers['x-tlmemory-token']
  if (typeof headerToken === 'string') {
    const candidate = headerToken.trim()
    if (candidate.length > 0 && !/\s/.test(candidate)) return candidate
  }

  if (opts.allowQueryToken) {
    try {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
      const candidate = parsed.searchParams.get('token')?.trim() ?? ''
      if (candidate.length > 0 && !/\s/.test(candidate)) return candidate
    } catch {
      return null
    }
  }

  return null
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest()
}

/**
 * Constant-time token verification using SHA-256 digests + `crypto.timingSafeEqual`
 * so neither token bytes nor token length leak through timing.
 */
export function verifyBearerToken(
  req: Pick<http.IncomingMessage, 'headers' | 'url'>,
  expectedToken: string,
  opts: { allowQueryToken?: boolean } = {},
): boolean {
  if (!expectedToken || typeof expectedToken !== 'string') return false
  const candidate = extractBearerToken(req, opts)
  if (!candidate) return false
  return crypto.timingSafeEqual(sha256Digest(candidate), sha256Digest(expectedToken))
}

function normalizeForPrefixCompare(p: string): string {
  const normalized = path.normalize(p)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function isWithinDir(targetPath: string, allowedDir: string): boolean {
  const normTarget = normalizeForPrefixCompare(targetPath)
  const normDir = normalizeForPrefixCompare(allowedDir)
  if (normTarget === normDir) return true
  const prefix = normDir.endsWith(path.sep) ? normDir : `${normDir}${path.sep}`
  return normTarget.startsWith(prefix)
}

/** Default allowlist roots for `POST /api/import`: `~/.tlmemory/`, `~/.dsh/`, plus configured extra dirs. */
export function defaultImportAllowDirs(homeDir?: string, extraDirs: readonly string[] = []): string[] {
  const roots = [defaultHomeDir(homeDir), path.join(os.homedir(), '.dsh'), ...extraDirs]
  return [...new Set(roots.filter((dir) => typeof dir === 'string' && dir.trim().length > 0).map((dir) => path.resolve(dir)))]
}

/**
 * Verifies that `filePath` resolves via `fs.realpathSync` to a regular file strictly inside
 * one of `allowDirs`. Throws `ImportPathError` (403 on disallowed/traversal/non-file, 404 when
 * missing inside an allowed directory).
 */
export function assertImportPathAllowed(filePath: string, allowDirs: readonly string[]): string {
  if (typeof filePath !== 'string' || filePath.trim().length === 0 || filePath.includes('\0')) {
    throw new ImportPathError('Import path is invalid', 403)
  }
  const resolvedCandidate = path.resolve(filePath)
  const resolvedAllowDirs = allowDirs
    .filter((d) => typeof d === 'string' && d.trim().length > 0)
    .map((d) => path.resolve(d))

  let realFile: string
  try {
    realFile = fs.realpathSync(resolvedCandidate)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') {
      const lexicallyAllowed = resolvedAllowDirs.some((dir) => isWithinDir(resolvedCandidate, dir))
      if (!lexicallyAllowed) {
        throw new ImportPathError('Import path is outside the allowlist', 403)
      }
      throw new ImportPathError('Import file not found', 404)
    }
    throw new ImportPathError('Import path cannot be resolved', 403)
  }

  let allowed = false
  for (const dir of resolvedAllowDirs) {
    let realDir: string
    try {
      realDir = fs.realpathSync(dir)
    } catch {
      continue
    }
    if (isWithinDir(realFile, realDir)) {
      allowed = true
      break
    }
  }

  if (!allowed) {
    throw new ImportPathError('Import path is outside the allowlist', 403)
  }

  let stat: fs.Stats
  try {
    stat = fs.statSync(realFile)
  } catch {
    throw new ImportPathError('Import path cannot be read', 403)
  }
  if (!stat.isFile()) {
    throw new ImportPathError('Import path must be a regular file', 403)
  }

  return realFile
}

/** Escapes a CSV cell value, prefixing formula characters (`=`, `+`, `-`, `@`, `\t`, `\r`) with `'`. */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  let text = String(value)
  if (CSV_FORMULA_PREFIX_RE.test(text)) {
    text = `'${text}`
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}
