// packages/tleval/src/card.ts
//
// 终端评分卡：一个人看它 5 秒就该知道「装不装」。
//
// 三条渲染纪律（计划书 §7、§8、§10）：
//   1. 未跑的分层显示 `skipped`，**不显示 ✓**。L0-only 的结果不能长得像完整体检。
//   2. 每条扣分后面必须跟 reason 的一句话，不能只有 kind。
//   3. notes 单独一节：像「该包无测试」这种事实不是扣分项，但必须说出来。

import { formatNumber } from './tokens.js'
import type { ScoreCard, Violation } from './types.js'

const RULE = '─'.repeat(66)

function statusMark(status: 'ran' | 'skipped', ok: boolean | null): string {
  if (status === 'skipped') return 'skipped'
  if (ok === true) return 'ran'
  return 'failed'
}

function layerLine(name: string, status: 'ran' | 'skipped', detail: string, ok: boolean | null): string {
  const mark = statusMark(status, ok)
  const symbol = mark === 'ran' ? 'ok  ' : mark === 'skipped' ? 'skip' : 'FAIL'
  return `  ${name.padEnd(4)} ${symbol}  ${detail}`
}

function violationLine(violation: Violation): string {
  const penalty = violation.penalty > 0 ? ` -${violation.penalty}` : ''
  return `  [${violation.layer}] ${violation.kind}${penalty}: ${violation.reason}`
}

export interface RenderOptions {
  /** promptTokens 是否为「相对空栈的增量」（--baseline） */
  incremental?: boolean
  /** 上下文窗口，用于算占比 */
  contextWindow?: number | null
}

/** 渲染终端评分卡 */
export function renderCard(card: ScoreCard, options: RenderOptions = {}): string {
  const lines: string[] = []
  const title = card.version ? `${card.pkg} ${card.version}` : card.pkg
  lines.push(title)
  lines.push(RULE)

  const l0FatalKinds = new Set(['patch-parse', 'patch-missing', 'not-mounted', 'package-missing'])
  const l0Ok = card.layers.l0 !== 'skipped' && !card.violations.some((v) => l0FatalKinds.has(v.kind))
  const l0Detail = card.layers.l0 === 'skipped' ? '未跑' : l0Ok ? '组合树已合并' : '组合树未通过'
  lines.push(layerLine('L0', card.layers.l0, l0Detail, l0Ok))

  // 超时和「启动就崩」在卡片上必须长得不一样：前者是「一直没结束」，
  // 后者是「瞬间死了」，两者的下一步动作完全不同。
  const l1TimedOut = card.violations.some((v) => v.layer === 'l1' && v.kind === 'timeout')
  const bootDetail =
    card.layers.l1 === 'skipped'
      ? `未跑（默认关闭；--live 打开，会花 1 次真实请求）`
      : card.boot.ok
        ? `装载成功  ${formatNumber(card.boot.ms ?? 0)}ms`
        : l1TimedOut
          ? `装载超时  ${formatNumber(card.boot.ms ?? 0)}ms 仍未结束`
          : `装载失败  ${card.boot.ms === null ? '未起步' : `${formatNumber(card.boot.ms)}ms`}`
  lines.push(layerLine('L1', card.layers.l1, bootDetail, card.boot.ok))

  const l2Detail =
    card.layers.l2 === 'skipped'
      ? '未跑（跟随 L1）'
      : `会话观测  ${card.tools.length} 个工具`
  lines.push(layerLine('L2', card.layers.l2, l2Detail, card.layers.l2 === 'ran' ? card.tools.length >= 0 : null))
  lines.push(RULE)

  if (card.promptTokens === null) {
    lines.push('  每轮固定成本  n/a（未观测会话）')
  } else {
    const sign = options.incremental ? '+' : ''
    const window = options.contextWindow
    const share = window && window > 0 ? `（约占 ${((card.promptTokens / window) * 100).toFixed(1)}% 上下文）` : ''
    lines.push(`  每轮固定成本  ${sign}${formatNumber(card.promptTokens)} token${share}`)
  }
  lines.push(`  工具          ${card.tools.length === 0 ? '无' : card.tools.map((tool) => `${tool.name}(${tool.tokens}t)`).join(' ')}`)
  lines.push(`  写入          ${card.writes.length === 0 ? '无' : `${card.writes.length} 个：${card.writes.slice(0, 5).join(', ')}`}`)
  lines.push(`  外联          ${card.egress.length === 0 ? '未探测' : card.egress.join(', ')}`)

  if (card.violations.length > 0) {
    lines.push(RULE)
    lines.push('  问题')
    for (const violation of card.violations) lines.push(violationLine(violation))
  }

  if (card.notes.length > 0) {
    lines.push(RULE)
    lines.push('  备注')
    for (const note of card.notes) lines.push(`  · ${note}`)
  }

  lines.push(RULE)
  const verdict = card.score >= 90 ? '可以装' : card.score >= 60 ? '能装，但有代价' : '先别装'
  lines.push(`  ${card.score} / 100   ${verdict}`)
  lines.push(`  checked ${card.checkedAt}`)
  return lines.join('\n')
}

/** 评分卡的一行摘要（tleval_list 用） */
export function summarizeCard(card: ScoreCard): string {
  const layers = `L0=${card.layers.l0} L1=${card.layers.l1} L2=${card.layers.l2}`
  return `${card.pkg}  ${card.score}/100  ${layers}  ${card.checkedAt}`
}
