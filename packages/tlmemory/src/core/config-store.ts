// packages/tlmemory/src/core/config-store.ts
// Layered v3 config loader (defaults < env < config.json < harnesses.<name> < banks.<id>)
// and atomic 0600 writers for config.json and auth.token.
// Hard constraint: zero cordis / dsh-* / schemastery imports; never echo secrets in errors/logs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { defaultPolicyForHarness } from './scope.js'
import type {
  DistillRoute,
  EmbeddingConfigV3,
  HarnessPolicy,
  TLMemoryConfigLayer,
  TLMemoryConfigV3,
} from './types.js'

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const VALID_LOG_LEVELS = new Set(['silent', 'error', 'warn', 'info', 'debug'])

export interface LoadConfigOptions {
  harness?: string
  bankId?: string
  homeDir?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeKeyCopy(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (UNSAFE_KEYS.has(key)) continue
    out[key] = value
  }
  return out
}

function deepMergeObjects(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = sanitizeKeyCopy(base)
  for (const [key, value] of Object.entries(override)) {
    if (UNSAFE_KEYS.has(key) || value === undefined) continue
    const prev = out[key]
    if (isPlainObject(prev) && isPlainObject(value)) {
      out[key] = deepMergeObjects(prev, value)
    } else if (Array.isArray(value)) {
      out[key] = value.slice()
    } else if (isPlainObject(value)) {
      out[key] = deepMergeObjects({}, value)
    } else {
      out[key] = value
    }
  }
  return out
}

function atomicWriteFile0600(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  )
  try {
    const fd = fs.openSync(tmpPath, 'w', 0o600)
    try {
      fs.writeFileSync(fd, content, 'utf8')
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.chmodSync(tmpPath, 0o600)
    } catch {
      // Best-effort on filesystems without POSIX mode bits.
    }
    fs.renameSync(tmpPath, targetPath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup error.
    }
    const code = (err as NodeJS.ErrnoException | null)?.code
    throw new Error(`Failed to write private tlmemory file (${targetPath})${code ? `: ${code}` : ''}`)
  }
}

function readRawConfigFile(configPath: string): Record<string, unknown> | null {
  let rawText: string
  try {
    rawText = fs.readFileSync(configPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
    const code = (err as NodeJS.ErrnoException | null)?.code
    throw new Error(`Failed to read tlmemory config file (${configPath})${code ? `: ${code}` : ''}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    // Do NOT include SyntaxError.message or rawText — V8 may quote secret values.
    throw new Error(`Invalid JSON in tlmemory config file (${configPath})`)
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid tlmemory config root (expected JSON object): ${configPath}`)
  }
  return sanitizeKeyCopy(parsed)
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined
  const norm = raw.trim().toLowerCase()
  if (norm === 'true' || norm === '1' || norm === 'yes') return true
  if (norm === 'false' || norm === '0' || norm === 'no') return false
  return undefined
}

function parseIntEnv(raw: string | undefined, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!/^-?\d+$/.test(trimmed)) return undefined
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isFinite(num) || num < min || num > max) return undefined
  return num
}

function nonEmpty(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed === '' ? undefined : trimmed
}

function readEnvLayer(env: NodeJS.ProcessEnv = process.env): TLMemoryConfigLayer {
  const layer: TLMemoryConfigLayer = {}

  const dbPath = nonEmpty(env.TLMEMORY_DB_PATH)
  if (dbPath !== undefined) layer.dbPath = dbPath

  const serverHost = nonEmpty(env.TLMEMORY_SERVER_HOST ?? env.TLMEMORY_HOST)
  if (serverHost !== undefined) layer.serverHost = serverHost

  const serverPort = parseIntEnv(env.TLMEMORY_SERVER_PORT ?? env.TLMEMORY_PORT, 1, 65535)
  if (serverPort !== undefined) layer.serverPort = serverPort

  const authToken = nonEmpty(env.TLMEMORY_AUTH_TOKEN)
  if (authToken !== undefined) layer.authToken = authToken

  const maxRecallCount = parseIntEnv(env.TLMEMORY_MAX_RECALL_COUNT, 0, 1000)
  if (maxRecallCount !== undefined) layer.maxRecallCount = maxRecallCount

  const maxRecallTokens = parseIntEnv(env.TLMEMORY_MAX_RECALL_TOKENS, 1, 200000)
  if (maxRecallTokens !== undefined) layer.maxRecallTokens = maxRecallTokens

  const enableAutoReflection = parseBoolEnv(env.TLMEMORY_AUTO_REFLECTION)
  if (enableAutoReflection !== undefined) layer.enableAutoReflection = enableAutoReflection

  const compactionInterval = parseIntEnv(env.TLMEMORY_COMPACTION_INTERVAL, 0, 100000)
  if (compactionInterval !== undefined) layer.compactionInterval = compactionInterval

  const enableAutoMerge = parseBoolEnv(env.TLMEMORY_AUTO_MERGE)
  if (enableAutoMerge !== undefined) layer.enableAutoMerge = enableAutoMerge

  const enableAutoEvolve = parseBoolEnv(env.TLMEMORY_AUTO_EVOLVE)
  if (enableAutoEvolve !== undefined) layer.enableAutoEvolve = enableAutoEvolve

  const requireReview = parseBoolEnv(env.TLMEMORY_REQUIRE_REVIEW)
  if (requireReview !== undefined) layer.requireReview = requireReview

  const logLevel = nonEmpty(env.TLMEMORY_LOG_LEVEL)?.toLowerCase()
  if (logLevel && VALID_LOG_LEVELS.has(logLevel)) {
    layer.logLevel = logLevel as TLMemoryConfigV3['logLevel']
  }

  const distill: Partial<DistillRoute> = {}
  const dKind = nonEmpty(env.TLMEMORY_DISTILL_KIND)
  const dProvider = nonEmpty(env.TLMEMORY_DISTILL_PROVIDER)
  const dModel = nonEmpty(env.TLMEMORY_DISTILL_MODEL)
  const dBaseUrl = nonEmpty(env.TLMEMORY_DISTILL_BASE_URL)
  const dApiKey = nonEmpty(env.TLMEMORY_DISTILL_API_KEY)
  const dApiKeyEnv = nonEmpty(env.TLMEMORY_DISTILL_API_KEY_ENV)
  if (dKind !== undefined) distill.kind = dKind
  if (dProvider !== undefined) distill.provider = dProvider
  if (dModel !== undefined) distill.model = dModel
  if (dBaseUrl !== undefined) distill.baseUrl = dBaseUrl
  if (dApiKey !== undefined) distill.apiKey = dApiKey
  if (dApiKeyEnv !== undefined) distill.apiKeyEnv = dApiKeyEnv
  if (Object.keys(distill).length > 0) layer.distill = distill

  return layer
}

function normalizeLayer(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw) return {}
  const copy = sanitizeKeyCopy(raw)
  if ('dbPath' in copy) {
    const clean = nonEmpty(copy.dbPath)
    if (clean === undefined) delete copy.dbPath
    else copy.dbPath = clean
  }
  if ('authToken' in copy) {
    const clean = nonEmpty(copy.authToken)
    if (clean === undefined) delete copy.authToken
    else copy.authToken = clean
  }
  if ('logLevel' in copy) {
    const clean = nonEmpty(copy.logLevel)?.toLowerCase()
    if (clean && VALID_LOG_LEVELS.has(clean)) copy.logLevel = clean
    else delete copy.logLevel
  }
  if ('distillChain' in copy) {
    if (!Array.isArray(copy.distillChain)) {
      delete copy.distillChain
    } else {
      copy.distillChain = copy.distillChain
        .filter((item): item is Record<string, unknown> => isPlainObject(item))
        .map((item) => sanitizeKeyCopy(item))
    }
  }
  if ('layerRoutes' in copy) {
    if (!isPlainObject(copy.layerRoutes)) {
      delete copy.layerRoutes
    } else {
      const cleaned: Record<string, unknown> = {}
      for (const [layer, entry] of Object.entries(sanitizeKeyCopy(copy.layerRoutes))) {
        if (Array.isArray(entry)) {
          const valid = entry
            .filter((item): item is Record<string, unknown> => isPlainObject(item))
            .map((item) => sanitizeKeyCopy(item))
          if (valid.length > 0) cleaned[layer] = valid
        } else if (isPlainObject(entry)) {
          cleaned[layer] = sanitizeKeyCopy(entry)
        }
      }
      copy.layerRoutes = cleaned
    }
  }
  delete copy.harnesses
  delete copy.banks
  delete copy.homeDir
  return copy
}

function defaultConfig(homeDir: string, harness?: string): TLMemoryConfigV3 {
  return {
    homeDir,
    dbPath: path.join(os.homedir(), '.dsh', 'tlmemory.db'),
    serverHost: '127.0.0.1',
    serverPort: 4890,
    maxRecallCount: 5,
    maxRecallTokens: 1200,
    enableAutoReflection: true,
    compactionInterval: 20,
    enableAutoMerge: true,
    enableAutoEvolve: true,
    requireReview: false,
    bankMap: {},
    defaultPolicy: defaultPolicyForHarness(harness ?? 'default'),
    distill: { kind: 'dsh' },
    harnesses: {},
    banks: {},
    logLevel: 'info',
  }
}

/** Resolves tlmemory v3 home directory (`TLMEMORY_HOME` or `~/.tlmemory`). */
export function defaultHomeDir(homeDir?: string): string {
  const explicit = nonEmpty(homeDir)
  if (explicit !== undefined) return path.normalize(explicit)
  const fromEnv = nonEmpty(process.env.TLMEMORY_HOME)
  if (fromEnv !== undefined) return path.normalize(fromEnv)
  return path.join(os.homedir(), '.tlmemory')
}

/** Resolves default SQLite database path (`config.dbPath` or `~/.dsh/tlmemory.db`). */
export function defaultDbPath(homeDir?: string): string {
  const resolvedHome = defaultHomeDir(homeDir)
  const raw = readRawConfigFile(path.join(resolvedHome, 'config.json'))
  const configured = nonEmpty(raw?.dbPath)
  return configured ?? path.join(os.homedir(), '.dsh', 'tlmemory.db')
}

/**
 * Loads configuration by layering:
 * `defaults < env < config.json < harnesses.<name> < banks.<id>`.
 */
export function loadConfig(opts: LoadConfigOptions = {}): TLMemoryConfigV3 {
  const homeDir = defaultHomeDir(opts.homeDir)
  const configPath = path.join(homeDir, 'config.json')
  const fileRaw = readRawConfigFile(configPath) ?? {}

  const harnessesRaw = isPlainObject(fileRaw.harnesses) ? sanitizeKeyCopy(fileRaw.harnesses) : {}
  const banksRaw = isPlainObject(fileRaw.banks) ? sanitizeKeyCopy(fileRaw.banks) : {}

  const base = defaultConfig(homeDir, opts.harness) as unknown as Record<string, unknown>
  const envLayer = normalizeLayer(readEnvLayer() as Record<string, unknown>)
  const fileLayer = normalizeLayer(fileRaw)

  const harnessKey = nonEmpty(opts.harness)
  const harnessEntry =
    harnessKey && isPlainObject(harnessesRaw[harnessKey])
      ? normalizeLayer(harnessesRaw[harnessKey] as Record<string, unknown>)
      : {}

  const bankKey = nonEmpty(opts.bankId)
  const bankEntry =
    bankKey && isPlainObject(banksRaw[bankKey])
      ? normalizeLayer(banksRaw[bankKey] as Record<string, unknown>)
      : {}

  let merged = deepMergeObjects(base, envLayer)
  merged = deepMergeObjects(merged, fileLayer)
  merged = deepMergeObjects(merged, harnessEntry)
  merged = deepMergeObjects(merged, bankEntry)

  merged.homeDir = homeDir
  merged.harnesses = harnessesRaw as Record<string, TLMemoryConfigLayer>
  merged.banks = banksRaw as Record<string, TLMemoryConfigLayer>
  merged.bankMap = isPlainObject(merged.bankMap) ? sanitizeKeyCopy(merged.bankMap) : {}
  merged.defaultPolicy = merged.defaultPolicy as HarnessPolicy
  merged.distill = merged.distill as DistillRoute
  if (Array.isArray(merged.distillChain)) {
    merged.distillChain = merged.distillChain
      .filter((item): item is Record<string, unknown> => isPlainObject(item))
      .map((item) => sanitizeKeyCopy(item)) as unknown as DistillRoute[]
  } else {
    delete merged.distillChain
  }
  if (isPlainObject(merged.layerRoutes)) {
    merged.layerRoutes = sanitizeKeyCopy(merged.layerRoutes)
  } else {
    delete merged.layerRoutes
  }
  if (merged.embedding !== undefined && !isPlainObject(merged.embedding)) {
    delete merged.embedding
  } else if (merged.embedding !== undefined) {
    merged.embedding = sanitizeKeyCopy(merged.embedding) as EmbeddingConfigV3
  }

  return merged as unknown as TLMemoryConfigV3
}

/**
 * Ensures `<homeDir>/auth.token` exists with a 32-byte random hex token written atomically (mode 0600).
 * Returns the persisted token without logging it.
 */
export function ensureAuthToken(homeDir?: string): string {
  const resolvedHome = defaultHomeDir(homeDir)
  const tokenPath = path.join(resolvedHome, 'auth.token')
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim()
    if (existing.length > 0) return existing
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      const code = (err as NodeJS.ErrnoException | null)?.code
      throw new Error(`Failed to read tlmemory auth token (${tokenPath})${code ? `: ${code}` : ''}`)
    }
  }
  const token = crypto.randomBytes(32).toString('hex')
  atomicWriteFile0600(tokenPath, `${token}\n`)
  return token
}

/**
 * Merges `cfg` onto `<homeDir>/config.json` and writes atomically with mode 0600.
 */
export function savePrivateConfig(cfg: Partial<TLMemoryConfigV3>, homeDir?: string): void {
  const resolvedHome = defaultHomeDir(homeDir ?? cfg.homeDir)
  const configPath = path.join(resolvedHome, 'config.json')
  const existing = readRawConfigFile(configPath) ?? {}
  const incoming = sanitizeKeyCopy(cfg as Record<string, unknown>)
  delete incoming.homeDir
  const merged = deepMergeObjects(existing, incoming)
  atomicWriteFile0600(configPath, `${JSON.stringify(merged, null, 2)}\n`)
}
