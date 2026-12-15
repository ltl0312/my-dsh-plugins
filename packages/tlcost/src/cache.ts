// packages/tlcost/src/cache.ts
//
// 会话解析缓存：一次 7 天报告要解压 66 个会话、共几百 MB，冷跑 18 秒。
// 第二次打开面板不该再等一遍，所以把「每个会话的解析结果」按
// `file|size|mtime` 落盘；文件一旦被追加，mtime/size 变了，键就换了，旧条目自然失效。
//
// 缓存只存**归因结果**（标签 + token 数），不存系统提示原文 —— 与报告的隐私边界一致。

import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import type { SessionAnalysis } from './types.js'

export const CACHE_VERSION = 1
export const MAX_ENTRIES = 2000
export const MAX_BYTES = 48 * 1024 * 1024

export type AnalysisCache = Map<string, SessionAnalysis>

export function defaultCachePath(): string {
  return join(homedir(), '.dsh', 'storages', 'tlcost-analysis-cache.json')
}

export function cacheKey(file: string, sizeBytes: number, mtimeMs: number): string {
  return `${file}|${sizeBytes}|${Math.round(mtimeMs)}`
}

interface CacheFile {
  version?: unknown
  entries?: unknown
}

/** 坏 JSON / 版本不符 / 读失败一律返回空表：缓存坏了只会慢，不能报错。 */
export function readAnalysisCache(
  path: string,
  readText: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): AnalysisCache {
  let parsed: unknown
  try {
    parsed = JSON.parse(readText(path))
  } catch {
    return new Map()
  }
  const file = (parsed ?? {}) as CacheFile
  if (file.version !== CACHE_VERSION) return new Map()
  if (typeof file.entries !== 'object' || file.entries === null) return new Map()
  const result: AnalysisCache = new Map()
  for (const [key, value] of Object.entries(file.entries as Record<string, unknown>)) {
    if (typeof value === 'object' && value !== null) result.set(key, value as SessionAnalysis)
  }
  return result
}

/** 按 mtime 倒序留最近 MAX_ENTRIES 条；总量超限就整份放弃（宁可慢，不写半份）。 */
export function pruneTo(cache: AnalysisCache, keep = MAX_ENTRIES): AnalysisCache {
  if (cache.size <= keep) return cache
  const sorted = [...cache.entries()].sort((a, b) => (b[1].meta?.mtimeMs ?? 0) - (a[1].meta?.mtimeMs ?? 0))
  return new Map(sorted.slice(0, keep))
}

export function writeAnalysisCache(
  path: string,
  cache: AnalysisCache,
  writeText: (file: string, text: string) => void = (file, text) => writeFileSync(file, text, 'utf8'),
): number {
  const pruned = pruneTo(cache)
  const payload = JSON.stringify({
    version: CACHE_VERSION,
    savedAt: new Date().toISOString(),
    entries: Object.fromEntries(pruned),
  })
  if (payload.length > MAX_BYTES) return 0
  try {
    writeText(path, payload)
  } catch {
    return 0
  }
  return pruned.size
}
