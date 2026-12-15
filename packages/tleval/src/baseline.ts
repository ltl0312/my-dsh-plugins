// packages/tleval/src/baseline.ts
//
// 「插件到底吃多少」这个问题，光看会话总量答不了：总量里绝大部分是宿主自带的
// 工具（pwsh 849t、workflow 835t…），把它算到被测插件头上，任何插件都会被判
// 死刑——一张永远 80 分的卡等于没有卡。
//
// 所以这里记一份**基线**：同一套 bundle 不带被测补丁时的工具清单与每轮成本。
// 有了它，tools[] 与 promptTokens 就能给出净增量（「这个插件自己占多少」）。
//
// 为什么要落盘缓存：基线只随 DSH 版本与 bundle 组合变，跑一次就够。缓存之后
// 每次体检仍然只花 1 次请求（计划书 §5 的硬约束），不必每回都跑两遍。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ToolInfo } from './types.js'

export interface Baseline {
  /** 生成它时的 bundle 组合，用来防止串味 */
  bundles: string[]
  /** 基线栈里的全部工具名 */
  tools: string[]
  /** 基线栈每轮系统提示估算 */
  promptTokens: number
  createdAt: string
}

export interface Attribution {
  /** 只属于被测插件的工具 */
  tools: ToolInfo[]
  /** 插件净增的每轮成本（可以为 0，但不为负） */
  promptTokens: number
  /** 被扣掉的基线成本，便于在卡片里写清「总量 - 基线 = 净增」 */
  baselinePromptTokens: number
  totalPromptTokens: number
}

function key(bundles: readonly string[]): string {
  return createHash('sha1').update(bundles.join('|')).digest('hex').slice(0, 12)
}

export function baselinePath(home: string, bundles: readonly string[]): string {
  return join(home, 'tleval', 'baseline', `${key(bundles)}.json`)
}

export function loadBaseline(home: string, bundles: readonly string[]): Baseline | null {
  const path = baselinePath(home, bundles)
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Baseline
    if (!Array.isArray(parsed.tools) || typeof parsed.promptTokens !== 'number') return null
    // bundle 组合换过就不认（模型/工具都变了，旧基线没有可比性）
    if (parsed.bundles.join('|') !== bundles.join('|')) return null
    return parsed
  } catch {
    return null
  }
}

export function saveBaseline(home: string, baseline: Baseline): string {
  const path = baselinePath(home, baseline.bundles)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8')
  return path
}

/**
 * 用基线把「整栈」换算成「插件自身」。
 *
 * 基线里没有的工具 = 插件带来的工具。这条判据对「插件把自己的工具改名」
 * 免疫不了，但对「装上了没挂工具」「工具税多少」这两个真正会改变的决策
 * 已经足够，而且完全基于观测，不猜。
 */
export function attribute(
  baseline: Baseline | null,
  tools: readonly ToolInfo[],
  totalPromptTokens: number | null,
): Attribution | null {
  if (!baseline || totalPromptTokens === null) return null
  const known = new Set(baseline.tools)
  const own = tools.filter((tool) => !known.has(tool.name))
  return {
    tools: own,
    promptTokens: Math.max(0, totalPromptTokens - baseline.promptTokens),
    baselinePromptTokens: baseline.promptTokens,
    totalPromptTokens,
  }
}
