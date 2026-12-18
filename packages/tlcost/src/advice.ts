// packages/tlcost/src/advice.ts
//
// 建议：按「块大小 × 每轮次数」排序，每条必须写清**代价**。
// 没有代价的建议是骗人的 —— 关掉技能目录确实省钱，但技能匹配会退化，这句必须一起给。
//
// 两个百分比不是冗余：saving 按**整体输入**算（历史+工具占 96%，所以关掉技能目录只省
// 0.1%/轮）；括号里的「占系统提示 3.8%」回答的是另一个问题（人设之外谁最贵）。
// 只给一个数，读者一定会问另一个。

import type { Advice, ReportRow } from './types.js'
import { formatPct } from './tokens.js'

export interface AdviceRow extends ReportRow {
  /** 省下的整体输入比例，预格式化。 */
  shareText: string
  /** 该块在系统提示里的占比，预格式化（没有就不写括号）。 */
  promptShareText?: string
}

interface Template {
  match: (label: string) => boolean
  action: (row: AdviceRow) => string
  cost: string
}

const TEMPLATES: Template[] = [
  {
    match: (label) => label === 'skill-catalog',
    action: (row) => `关掉技能目录可省 ${row.shareText}/轮${bracket(row)}`,
    cost: '技能匹配退化，需要手动点名技能',
  },
  {
    match: (label) => label === 'tlrp-state',
    action: (row) => `把 tlrp 状态块压到 3 行可省 ${row.shareText}/轮${bracket(row)}`,
    cost: '角色进入新场景时需要你口述情景',
  },
  {
    match: (label) => label === 'memory-bridge',
    action: (row) => `减少每轮注入的记忆条数可省 ${row.shareText}/轮${bracket(row)}`,
    cost: '旧结论要靠检索重新取回，可能重复问同一件事',
  },
  {
    match: (label) => label === 'memory-context',
    action: (row) => `把长期记忆注入改成按需检索可省 ${row.shareText}/轮${bracket(row)}`,
    cost: '跨会话的画像、工程约定与场景导航不再自动出现，需要手动 memory_search',
  },
  {
    match: (label) => label === 'operator',
    action: (row) => `操作员授权块可外置成文件、按需读取，省 ${row.shareText}/轮${bracket(row)}`,
    cost: '每轮少一层授权约束，越权操作需要人工把关',
  },
  {
    match: (label) => label === 'aegis',
    action: (row) => `AEGIS 引导块只在复杂任务前注入，可省 ${row.shareText}/轮${bracket(row)}`,
    cost: '简单任务的技能路由退化',
  },
  {
    match: (label) => label === 'tools',
    action: (row) => `关掉不用的工具包可省 ${row.shareText}/轮（工具 schema 每请求重发一次）`,
    cost: '对应能力当轮不可用，需要重新装载',
  },
  {
    match: (label) => label === 'history',
    action: (row) => `更早地压缩历史可省 ${row.shareText}/轮`,
    cost: '跨轮细节丢失，长任务容易重复劳动',
  },
  {
    match: (label) => label === 'persona',
    action: (row) => `人设本体省不了多少（${row.shareText}），但它决定了技能目录该不该留`,
    cost: '删人设会丢掉角色一致性，不建议',
  },
  {
    match: (label) => label === 'runtime-context',
    action: (row) => `运行时上下文可以合并成一行可省 ${row.shareText}/轮${bracket(row)}`,
    cost: '工作目录/沙箱策略要你自己记',
  },
  {
    match: (label) => label === 'user-turn',
    action: (row) => `长指令改成引用文件可省 ${row.shareText}/轮${bracket(row)}`,
    cost: '需要多一次读文件调用',
  },
  {
    match: (label) => label.startsWith('unlabeled:'),
    action: (row) => `给 ${row.label.slice('unlabeled:'.length)} 这段加上来源指纹，先看清再决定（${row.shareText}）`,
    cost: '暂无可省的确定动作，先补归因',
  },
]

function bracket(row: AdviceRow): string {
  return row.promptShareText === undefined ? '' : `（占系统提示 ${row.promptShareText}）`
}

const FALLBACK: Advice[] = [
  {
    label: 'history',
    saving: 0,
    action: '更早地压缩历史',
    cost: '跨轮细节丢失，长任务容易重复劳动',
  },
  {
    label: 'tools',
    saving: 0,
    action: '关掉本轮用不到的工具包',
    cost: '对应能力当轮不可用，需要重新装载',
  },
  {
    label: 'persona',
    saving: 0,
    action: '人设无法再压缩，接受它作为固定成本',
    cost: '删人设会丢掉角色一致性，不建议',
  },
]

/**
 * 按整齐输入占比倒序取前 N 条；每条都带代价。
 * `minimum` 不足时用固定三条补齐 —— 报告结尾「→ …」行永远有话说，不说「暂无建议」。
 */
export function buildAdvice(
  rows: AdviceRow[],
  minimum = 3,
  promptShares?: ReadonlyMap<string, number>,
): Advice[] {
  const matched: Advice[] = []
  for (const row of rows) {
    if (row.share <= 0) continue
    const template = TEMPLATES.find((candidate) => candidate.match(row.label))
    if (template === undefined) continue
    const promptShare = promptShares?.get(row.label)
    matched.push({
      label: row.label,
      saving: row.share,
      action: template.action({
        ...row,
        shareText: formatPct(row.share),
        promptShareText: promptShare === undefined ? row.promptShareText : formatPct(promptShare),
      }),
      cost: template.cost,
    })
  }

  matched.sort((a, b) => b.saving - a.saving)
  const withSaving = matched.filter((advice) => advice.saving > 0)
  const result = withSaving.length > 0 ? withSaving : [...matched]
  for (const fallback of FALLBACK) {
    if (result.length >= minimum) break
    if (result.some((advice) => advice.label === fallback.label)) continue
    result.push({ ...fallback })
  }
  return result.slice(0, Math.max(minimum, 3))
}
