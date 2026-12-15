// packages/tlcost/src/ledger.ts
//
// 读 usage-ledger.json —— **只读**，永远不写。
//
// 账本口径（version 1）：days.<YYYY-MM-DD>.<provider>.<model> = { inputTokens,
// outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, calls, cost }。
// 有的宿主版本少一层 model，两种叶子都要认，否则整天的数据会被静默丢掉。
//
// 它按**天**聚合：磁盘上没有 per-request token，这是 tlcost 做「全局一元系数校准」
// 而不是「精确账单」的根本原因。

import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import type { LedgerDay, LedgerSummary } from './types.js'

export function defaultLedgerPath(): string {
  return join(homedir(), '.dsh', 'dsh-usage', 'usage-ledger.json')
}

export function defaultUsageCachePath(): string {
  return join(homedir(), '.dsh', 'storages', 'usage-stats-cache.json')
}

type ReadFile = (path: string) => string

const defaultReadFile: ReadFile = (path) => readFileSync(path, 'utf8')

interface UsageLeaf {
  inputTokens?: unknown
  outputTokens?: unknown
  cacheReadTokens?: unknown
  cacheWriteTokens?: unknown
  reasoningTokens?: unknown
  calls?: unknown
  cost?: unknown
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function isLeaf(value: unknown): value is UsageLeaf {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return 'inputTokens' in record || 'calls' in record || 'outputTokens' in record
}

/**
 * 把一天里所有 provider/model（或 provider）叶子加总。
 * cost 可能是 0（宿主拿不到定价），那时单价为 undefined —— 报告显示 `—`，不编造。
 */
export function sumDay(day: unknown): Omit<LedgerDay, 'date'> {
  const result: Omit<LedgerDay, 'date'> = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    calls: 0,
    cost: 0,
  }
  if (typeof day !== 'object' || day === null) return result
  for (const value of Object.values(day as Record<string, unknown>)) {
    const leaves: UsageLeaf[] = []
    if (isLeaf(value)) leaves.push(value)
    else if (typeof value === 'object' && value !== null) {
      for (const inner of Object.values(value as Record<string, unknown>)) {
        if (isLeaf(inner)) leaves.push(inner)
      }
    }
    for (const leaf of leaves) {
      result.inputTokens += num(leaf.inputTokens)
      result.outputTokens += num(leaf.outputTokens)
      result.cacheReadTokens += num(leaf.cacheReadTokens)
      result.cacheWriteTokens += num(leaf.cacheWriteTokens)
      result.reasoningTokens += num(leaf.reasoningTokens)
      result.calls += num(leaf.calls)
      result.cost += num(leaf.cost)
    }
  }
  return result
}

export interface ReadLedgerOptions {
  fromDate?: string
}

/**
 * 汇总 fromDate（含）之后的账本数据。
 * 文件缺失/坏 JSON 返回 `found: false` 且不抛：报告要能照常出，只是把系数退回 1×。
 */
export function readLedger(path: string, fromDate?: string, readFile: ReadFile = defaultReadFile): LedgerSummary {
  const summary: LedgerSummary = {
    path,
    found: false,
    days: [],
    inputTokens: 0,
    outputTokens: 0,
    calls: 0,
    cost: 0,
  }

  let raw: string
  try {
    raw = readFile(path)
  } catch {
    return summary
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    summary.found = true // 存在但读不懂：区别于「没这个文件」
    return summary
  }

  summary.found = true
  const record = (parsed ?? {}) as { version?: unknown; days?: unknown; pricingFingerprint?: unknown }
  if (typeof record.version === 'number') summary.version = record.version
  if (typeof record.pricingFingerprint === 'string') summary.pricingFingerprint = record.pricingFingerprint

  const days = (record.days ?? {}) as Record<string, unknown>
  const kept: LedgerDay[] = []
  for (const [date, day] of Object.entries(days)) {
    if (fromDate !== undefined && date < fromDate) continue
    const summed: LedgerDay = { ...sumDay(day), date }
    kept.push(summed)
    summary.inputTokens += summed.inputTokens
    summary.outputTokens += summed.outputTokens
    summary.calls += summed.calls
    summary.cost += summed.cost
  }
  kept.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  summary.days = kept

  // 单价只在有真实花销时可信：宿主拿不到定价会写 cost: 0，那不是「免费」
  const billedInput = summary.inputTokens
  if (summary.cost > 0 && billedInput > 0) {
    summary.pricePerInputToken = summary.cost / billedInput
  }
  return summary
}

/** 在 usage-stats-cache.json 里递归找 pricingFingerprint（深度 ≤ 4）。 */
export function readPricingFingerprint(path: string, readFile: ReadFile = defaultReadFile): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFile(path))
  } catch {
    return undefined
  }
  const walk = (value: unknown, depth: number): string | undefined => {
    if (depth > 4 || typeof value !== 'object' || value === null) return undefined
    const record = value as Record<string, unknown>
    if (typeof record.pricingFingerprint === 'string') return record.pricingFingerprint
    for (const inner of Object.values(record)) {
      const found = walk(inner, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  return walk(parsed, 0)
}
