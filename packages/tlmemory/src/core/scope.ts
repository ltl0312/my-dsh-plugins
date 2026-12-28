// packages/tlmemory/src/core/scope.ts
// Bank/repo identity resolver, harness isolation policy defaults, and synthetic path helpers.
// Hard constraint: zero cordis / dsh-* / schemastery imports; all git calls set windowsHide: true.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { MemoryPartition } from '../partition.js'
import { normalizeRoot, projectScopeOf } from '../workspaces.js'
import type { HarnessPolicy, MemoryFamily, TLMemoryConfigV3 } from './types.js'

/** Path segment whitelist matching src/db.ts (ASCII word chars, CJK, hyphen). */
export const SEGMENT_WHITELIST = /[^a-zA-Z0-9_\u4e00-\u9fa5\-]/g

const GIT_PROBE_TIMEOUT_MS = 3000
const MAX_SEGMENT_LEN = 64

export type GitProbeResult = string | null | 'probe_error'

export interface ResolvedBank {
  bankId: string
  repoKey: string
  workspaceId: string | null
  isGit: boolean
  /** Set to `true` only when the git probe suffered an unexpected failure/timeout (`'probe_error'`). */
  probeFailed?: boolean
}

function sanitizeSegment(seg: unknown): string {
  return String(seg ?? '').replace(SEGMENT_WHITELIST, '').trim()
}

/**
 * Matches `cwd` against `bankMap` using the longest normalized boundary-safe prefix.
 * Returns null if no prefix matches.
 */
export function mapPathToBank(cwd: string, bankMap: Record<string, string> | undefined): string | null {
  if (!bankMap || typeof bankMap !== 'object') return null
  const normCwd = normalizeRoot(cwd)
  if (!normCwd) return null

  let bestLen = -1
  let bestBank: string | null = null
  for (const [prefix, bankId] of Object.entries(bankMap)) {
    if (typeof bankId !== 'string') continue
    const cleanBank = bankId.trim()
    if (!cleanBank) continue
    const normPrefix = normalizeRoot(prefix)
    if (!normPrefix) continue
    if (normCwd === normPrefix || normCwd.startsWith(`${normPrefix}/`)) {
      if (normPrefix.length > bestLen) {
        bestLen = normPrefix.length
        bestBank = cleanBank
      }
    }
  }
  return bestBank
}

/**
 * Resolves the canonical git root shared by a main checkout and its linked worktrees.
 * Returns:
 * - absolute root directory string for a git repo / worktree (or common dir for bare/submodule repos)
 * - `null` when `cwd` is empty, missing, non-directory, non-git (exit 128), or `git` is unavailable (`ENOENT`)
 * - `'probe_error'` only on unexpected spawn/exit/timeout failures
 */
export function resolveGitCommonRoot(cwd: string): GitProbeResult {
  const rawCwd = String(cwd ?? '').trim()
  if (!rawCwd) return null

  try {
    const stat = fs.statSync(rawCwd)
    if (!stat.isDirectory()) return null
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    return 'probe_error'
  }

  try {
    const out = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: rawCwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: GIT_PROBE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    if (!out) return 'probe_error'
    const absCommonDir = path.resolve(rawCwd, out)
    if (path.basename(absCommonDir).toLowerCase() === '.git') {
      return path.dirname(absCommonDir)
    }
    return absCommonDir
  } catch (err) {
    const info = err as { code?: string; status?: number | null } | null
    if (info?.code === 'ENOENT') return null
    if (info?.status === 128) return null
    return 'probe_error'
  }
}

/**
 * Resolves the canonical bank identity for `cwd`:
 * - empty cwd -> `'global'`
 * - linked git worktrees collapse to the main checkout's `repo:<12-hex>`
 * - deleted/non-existent/non-git directories fall back deterministically to `projectScopeOf(cwd)`
 * - explicit `cfg.bankMap` longest prefix overrides `bankId` while preserving `repoKey`
 */
export function resolveBank(cwd: string, cfg: Pick<TLMemoryConfigV3, 'bankMap'>): ResolvedBank {
  const rawCwd = String(cwd ?? '').trim()
  if (!rawCwd) {
    return { bankId: 'global', repoKey: 'global', workspaceId: null, isGit: false }
  }

  const normCwd = normalizeRoot(rawCwd)
  const gitRoot = resolveGitCommonRoot(rawCwd)
  const probeFailed = gitRoot === 'probe_error'
  const isGit = typeof gitRoot === 'string' && !probeFailed
  const canonicalRoot = isGit ? gitRoot : rawCwd
  const repoKey = projectScopeOf(canonicalRoot)
  const workspaceId = normalizeRoot(canonicalRoot) || normCwd || null
  const mapped = mapPathToBank(rawCwd, cfg.bankMap) ?? (isGit ? mapPathToBank(gitRoot, cfg.bankMap) : null)

  return {
    bankId: mapped ?? repoKey,
    repoKey,
    workspaceId,
    isGit,
    ...(probeFailed ? { probeFailed: true } : {}),
  }
}

/**
 * Returns default read/write isolation policy for a harness.
 * Always returns fresh arrays so callers cannot mutate shared defaults.
 */
export function defaultPolicyForHarness(harness: string): HarnessPolicy {
  const key = String(harness ?? '').trim().toLowerCase()
  if (key === 'tlrp' || key === 'rp') {
    return {
      readFamilies: ['chat'],
      writeFamily: 'chat',
      partitions: ['rp', 'lore', 'core'] as MemoryPartition[],
      includePersonaChatReadOnly: false,
      excludeRpLore: false,
    }
  }
  return {
    readFamilies: ['work'],
    writeFamily: 'work',
    partitions: ['work', 'core'] as MemoryPartition[],
    includePersonaChatReadOnly: true,
    excludeRpLore: true,
  }
}

/**
 * Builds a sanitized materialized directory path aligned with `partition.ts`.
 * `work` maps to `/work/<memType>/<scene>/`; `chat` maps to `/core/<memType>/<scene>/`.
 */
export function buildSyntheticPath(family: MemoryFamily, sceneName: string, memType: string): string {
  const root: MemoryPartition = family === 'work' ? 'work' : 'core'
  const safeType = sanitizeSegment(memType).slice(0, MAX_SEGMENT_LEN) || 'unclassified'
  const safeScene = sanitizeSegment(sceneName).slice(0, MAX_SEGMENT_LEN) || 'general'
  return `/${root}/${safeType}/${safeScene}/`
}

/** Appends a sanitized short identifier to avoid `UNIQUE(tree_type, path, name)` collisions. */
export function disambiguateName(baseName: string, shortId: string): string {
  const cleanBase = sanitizeSegment(baseName) || 'memory'
  const cleanId = sanitizeSegment(shortId).slice(0, 8)
  return cleanId ? `${cleanBase}-${cleanId}` : cleanBase
}
