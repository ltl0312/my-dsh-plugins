// packages/tlmemory/src/adapters/dsh/config.ts
// DSH adapter configuration bridge: preserves the volatile Cordis schema from src/config.ts
// while reading layered v3 runtime settings from ~/.tlmemory/config.json and auth.token.

import fs from 'node:fs'
import path from 'node:path'
import {
  CONFIG_DEFAULTS,
  Config,
  defaultDbPath,
  liveConfig,
  resolveDbPath,
  volatile,
  type ConfigReader,
} from '../../config.js'
import { defaultHomeDir, loadConfig } from '../../core/config-store.js'
import { resolveBank, type ResolvedBank } from '../../core/scope.js'
import type { TLMemoryConfigV3 } from '../../core/types.js'

export {
  CONFIG_DEFAULTS,
  Config,
  defaultDbPath,
  liveConfig,
  resolveDbPath,
  volatile,
  type ConfigReader,
}

export function resolveDshHomeDir(homeDir?: string): string {
  return defaultHomeDir(homeDir)
}

/**
 * Safely loads the layered v3 config for harness `'dsh'`.
 * Never throws on malformed user files so DSH boot remains isolated.
 */
export function loadDshV3Config(homeDir?: string): TLMemoryConfigV3 {
  const resolvedHome = resolveDshHomeDir(homeDir)
  try {
    return loadConfig({ harness: 'dsh', homeDir: resolvedHome })
  } catch {
    return {
      homeDir: resolvedHome,
      dbPath: defaultDbPath(),
      serverHost: '127.0.0.1',
      serverPort: CONFIG_DEFAULTS.serverPort,
      maxRecallCount: CONFIG_DEFAULTS.maxRecallCount,
      maxRecallTokens: 1200,
      enableAutoReflection: CONFIG_DEFAULTS.enableAutoReflection,
      compactionInterval: CONFIG_DEFAULTS.compactionInterval,
      enableAutoMerge: CONFIG_DEFAULTS.enableAutoMerge,
      enableAutoEvolve: CONFIG_DEFAULTS.enableAutoEvolve,
      requireReview: CONFIG_DEFAULTS.requireReview,
      bankMap: {},
      defaultPolicy: {
        readFamilies: ['work'],
        writeFamily: 'work',
        partitions: ['work', 'core'],
        includePersonaChatReadOnly: true,
        excludeRpLore: true,
      },
      distill: { kind: 'dsh' },
      harnesses: {},
      banks: {},
      logLevel: 'info',
    }
  }
}

/** Reads `<homeDir>/auth.token` server-side without logging or throwing. */
export function readHostAuthToken(homeDir?: string): string | null {
  const tokenPath = path.join(resolveDshHomeDir(homeDir), 'auth.token')
  try {
    const token = fs.readFileSync(tokenPath, 'utf8').trim()
    return token.length > 0 ? token : null
  } catch {
    return null
  }
}

/** True when a non-DSH direct API key is configured for distillation. */
export function hasDirectApiKey(cfg: Pick<TLMemoryConfigV3, 'distill'>): boolean {
  const route = cfg.distill
  if (!route || route.kind !== 'openai-compat') return false
  if (typeof route.apiKey === 'string' && route.apiKey.trim().length > 0) return true
  if (typeof route.apiKeyEnv === 'string' && route.apiKeyEnv.trim().length > 0) {
    const envVal = process.env[route.apiKeyEnv.trim()]
    return typeof envVal === 'string' && envVal.trim().length > 0
  }
  return false
}

/** Extracts working directory across known DSH session / execContext shapes. */
export function extractSessionCwd(source: unknown): string {
  if (!source || typeof source !== 'object') return ''
  const rec = source as Record<string, unknown>
  const direct = rec.cwd
  if (typeof direct === 'string' && direct.trim()) return direct.trim()

  const header = rec.header as Record<string, unknown> | undefined
  if (typeof header?.cwd === 'string' && header.cwd.trim()) return header.cwd.trim()

  const session = rec.session as Record<string, unknown> | undefined
  if (session) {
    const nested = extractSessionCwd(session)
    if (nested) return nested
  }

  const agent = rec.agent as Record<string, unknown> | undefined
  if (agent?.session) {
    const nested = extractSessionCwd(agent.session)
    if (nested) return nested
  }

  return ''
}

/** Extracts session identifier across known DSH session / hook payload shapes. */
export function extractSessionId(source: unknown): string | undefined {
  if (!source || typeof source !== 'object') return undefined
  const rec = source as Record<string, unknown>
  for (const key of ['sessionId', 'id']) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  const header = rec.header as Record<string, unknown> | undefined
  if (typeof header?.id === 'string' && header.id.trim()) return header.id.trim()
  const session = rec.session as Record<string, unknown> | undefined
  if (session) return extractSessionId(session)
  return undefined
}

/** Resolves the canonical bank metadata for a DSH cwd. */
export function resolveDshBank(
  cwd: string,
  cfg: Pick<TLMemoryConfigV3, 'bankMap'>,
): ResolvedBank {
  return resolveBank(cwd, cfg)
}
