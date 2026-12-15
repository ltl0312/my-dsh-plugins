// packages/tlcost/src/discover.ts
//
// 找出「最近 N 天动过的会话文件」。只做目录遍历 + stat，不解压：--days 1 必须
// 在一秒内返回，真正贵的解析交给 report.analyzeWithCache。
//
// 目录布局：~/.dsh/sessions/<cwd-slug>/<session-id>/session.v4.jsonl.zstd
// slug 只用于过滤（--cwd），会话的**主键始终是 session-id**：同一个 cwd 会被
// 不同时间的不同 slug 命中（转义规则变过），拿 slug 当身份会漏会话。

import { homedir } from 'node:os'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionMeta } from './types.js'

export const SESSION_FILE = 'session.v4.jsonl.zstd'

export function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

export function defaultSessionsRoot(): string {
  return join(homedir(), '.dsh', 'sessions')
}

export interface DiscoverOptions {
  root?: string
  days?: number
  sessionId?: string
  slug?: string
  now?: number
}

export interface DiscoverResult {
  sessions: SessionMeta[]
  warnings: string[]
}

function listDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

export function discoverSessions(options: DiscoverOptions = {}): DiscoverResult {
  const root = expandHome(options.root ?? defaultSessionsRoot())
  const days = options.days ?? 7
  const now = options.now ?? Date.now()
  const cutoff = now - days * 86_400_000
  const wanted = options.sessionId
    ? options.sessionId.startsWith('session-')
      ? options.sessionId
      : `session-${options.sessionId}`
    : undefined

  const sessions: SessionMeta[] = []
  const warnings: string[] = []
  let matchedSession: SessionMeta | null = null

  for (const slug of listDirs(root)) {
    if (options.slug !== undefined && slug !== options.slug) continue
    for (const id of listDirs(join(root, slug))) {
      const file = join(root, slug, id, SESSION_FILE)
      let stat
      try {
        stat = statSync(file)
      } catch {
        continue // 目录还在写、文件缺失、权限不足：都不是错误，跳过
      }
      if (!stat.isFile()) continue
      const meta: SessionMeta = {
        id,
        slug,
        file,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      }
      if (wanted !== undefined) {
        // 前缀匹配：--session session-8e7 不要把手抄一半的 id 当成「没有这个会话」
        if (!id.startsWith(wanted)) continue
        if (matchedSession === null || meta.mtimeMs > matchedSession.mtimeMs) matchedSession = meta
        continue
      }
      if (stat.mtimeMs < cutoff) continue
      sessions.push(meta)
    }
  }

  if (wanted !== undefined) {
    if (matchedSession === null) {
      warnings.push(`没有找到前缀为 ${wanted} 的会话（检查 --root / --cwd）`)
      return { sessions: [], warnings }
    }
    return { sessions: [matchedSession], warnings }
  }

  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs)
  if (sessions.length === 0) {
    warnings.push(`最近 ${days} 天没有会话：检查 --days / --root / --cwd`)
  }
  return { sessions, warnings }
}
