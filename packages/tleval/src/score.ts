// packages/tleval/src/score.ts
//
// 评分：100 起，逐条扣分。
//
// 三条纪律（计划书 §7、§10）：
//   1. **每条扣分都必须带 reason**：没有 reason 的扣分等于没说，人看完不知道该改
//      哪里。所以 penalty > 0 的 Violation 一定带一句话。
//   2. **没验证 ≠ 通过**：L1 没跑时不是「零违规满分」，而是「上限 60」。
//      这就是 `layer-skipped` 这条 cap 的语义——它扣的不是分，是可信度。
//   3. **别人的锅不重罚**：断网、凭据失效会让 L1 失败，但那是环境问题，
//      扣一点点并在 reason 里说清「与本包无关」，而不是让人去改包。
//
// 实现上 score.ts **不新建重复条目**：调用方已经把每条违规带着自己的 reason
// 传进来了，这里只负责把分数落在最该负责的那条上（找到就改 penalty，找不到才补一条）。

import type { LayerStatus, ToolInfo, Violation } from './types.js'

/** 扣分表（README 与测试都引用它，改这里就是改口径） */
export const PENALTIES = {
  /** L0 直接失败：patch 语法、缺 patch、没挂上、包不存在 */
  l0Fatal: 40,
  /** L0 相关的扣分总上限（避免一个问题被数成三个） */
  fatalCap: 60,
  /** L1 起来但插件没被激活 / 宿主崩了 */
  bootFatal: 30,
  /** 不是本包的责任（网络、凭据），只提醒不重罚 */
  environment: 8,
  /** 装上了但一个工具都没注册 */
  noTools: 20,
  /** 每一条插件写入 */
  perWrite: 10,
  /** 写入扣分上限 */
  writeCap: 20,
  /** 未跑 L1 时的分数上限 */
  skippedCap: 60,
} as const

/** 每轮固定成本的扣分档（token 越多扣越多，但只有超过 300 才开始肉痛） */
export function tokenPenalty(tokens: number): number {
  if (tokens <= 300) return 0
  if (tokens <= 1000) return 5
  if (tokens <= 3000) return 10
  return 20
}

export interface ScoreInput {
  layers: { l0: LayerStatus; l1: LayerStatus; l2: LayerStatus }
  /** L0 结论 */
  l0Ok: boolean
  /** L0 失败原因（l0Ok 为 false 时用；缺省则沿用已传入的 l0 违规条目） */
  l0Reason?: string
  /** L1 是否跑了、是否成功、失败类别 */
  boot: { ran: boolean; ok: boolean; kind?: string; reason?: string }
  tools: ToolInfo[]
  promptTokens: number | null
  writes: string[]
  /**
   * 「上次体检还有工具、这次一个都没有」的回归证据。
   *
   * 有值 → 按「装了等于没装」扣分，因为变了的东西有名字可指。
   * 没值 → 0 工具只当观测事实记录，不扣分：只做面板的包本来就该是 0 个工具，
   *   而「面板包」这个类型无法从产物结构可靠判断（见 resolve-package.ts 的注释）。
   *   把猜不出来的原因算成扣分，就是把误判包装成判决。
   */
  noToolsRegression?: { previousCount: number; checkedAt: string }
  /** 调用方已收集的全部违规（penalty 由本函数重新落） */
  extras?: Violation[]
}

export interface ScoreResult {
  score: number
  violations: Violation[]
}

const L0_KINDS = new Set(['patch-parse', 'patch-missing', 'not-mounted', 'package-missing'])

/** 找到第一条命中 kind 的条目；没有就补一条（保证扣分永远有 reason） */
function withPenalty(
  violations: Violation[],
  match: (violation: Violation) => boolean,
  fallback: Omit<Violation, 'penalty'>,
  penalty: number,
): void {
  const found = violations.find(match)
  if (found) {
    found.penalty = Math.max(found.penalty, penalty)
    return
  }
  violations.push({ ...fallback, penalty })
}

/** 同一条问题只留一份：kind + layer + reason 相同即视为重复，保留罚分高的那次 */
function dedupe(violations: readonly Violation[]): Violation[] {
  const seen = new Map<string, Violation>()
  for (const violation of violations) {
    const key = `${violation.kind}|${violation.layer}|${violation.reason}`
    const existing = seen.get(key)
    if (existing) {
      existing.penalty = Math.max(existing.penalty, violation.penalty)
      if (existing.detail === undefined) existing.detail = violation.detail
      continue
    }
    seen.set(key, { ...violation })
  }
  return [...seen.values()]
}

/** 计算分数，并把每笔扣分落到具体条目上 */
export function computeScore(input: ScoreInput): ScoreResult {
  const violations: Violation[] = dedupe(input.extras ?? [])
  let deductions = 0
  let fatal = 0

  // ── L0：装得上吗 ──────────────────────────────────────────────────────
  if (!input.l0Ok) {
    withPenalty(
      violations,
      (violation) => L0_KINDS.has(violation.kind),
      {
        kind: 'patch-parse',
        layer: 'l0',
        reason: input.l0Reason ?? 'L0 组合树探针失败：宿主没有把这个包装进组合树',
      },
      PENALTIES.l0Fatal,
    )
    fatal += PENALTIES.l0Fatal
  }

  // ── L1：真的能起来吗 ──────────────────────────────────────────────────
  if (input.boot.ran && !input.boot.ok) {
    const environment = input.boot.kind === 'network' || input.boot.kind === 'credential'
    const penalty = environment ? PENALTIES.environment : PENALTIES.bootFatal
    withPenalty(
      violations,
      // 探针带过来的那条 boot 违规 penalty 还是 0，必须由这里落分，否则会新补一条
      // 一模一样的条目，卡片上就会出现两行同样的话（一行有扣分、一行没有）
      (violation) => violation.layer === 'l1' && violation.kind !== 'layer-skipped',
      {
        kind: 'boot-failed',
        layer: 'l1',
        reason: input.boot.reason ?? 'L1 装载探针失败',
      },
      penalty,
    )
    fatal += penalty
  }

  deductions += Math.min(fatal, PENALTIES.fatalCap)

  // ── 工具税 ────────────────────────────────────────────────────────────
  if (input.boot.ran && input.boot.ok && input.tools.length === 0) {
    if (input.noToolsRegression !== undefined) {
      // 上次这张卡是有工具的，这次一个都没有：这是回归，不是设计。
      const { previousCount, checkedAt } = input.noToolsRegression
      violations.push({
        kind: 'no-tools',
        layer: 'l2',
        reason: `上次体检（${checkedAt}）还有 ${previousCount} 个工具，这次一个都没有——回归：查 patch 有没有少 insert，或 apply 里注册时抛了异常`,
        penalty: PENALTIES.noTools,
      })
      deductions += PENALTIES.noTools
    } else {
      // 没有历史证据：0 工具是观测事实，不是结论。
      // 面板型包本来就不该有工具（不占系统提示的工具槽），工具包却是「装了等于没装」，
      // 这两种在产物结构上分不开，所以只记 0 分条目把事实摊开给用户看。
      violations.push({
        kind: 'no-tools',
        layer: 'l2',
        reason: '装上后没有注册任何模型工具。只做界面（面板/客户端 bundle）的包本来就该是 0 个，属正常；若它是工具包，说明 patch 没 insert，或 apply 里注册时抛了异常——没有历史可对照，这里不算扣分',
        penalty: 0,
      })
    }
  }

  if (input.promptTokens !== null) {
    const penalty = tokenPenalty(input.promptTokens)
    if (penalty > 0) {
      violations.push({
        kind: 'tool-tax',
        layer: 'l2',
        reason: `每轮固定成本 ${input.promptTokens} token 偏高（≤300 不扣，≤1000 扣 5，≤3000 扣 10，更多扣 20）`,
        penalty,
      })
      deductions += penalty
    }
  }

  // ── 写入 ──────────────────────────────────────────────────────────────
  if (input.writes.length > 0) {
    const hasWrite = violations.some((violation) => violation.kind === 'write')
    if (!hasWrite) {
      const penalty = Math.min(input.writes.length * PENALTIES.perWrite, PENALTIES.writeCap)
      violations.push({
        kind: 'write',
        layer: 'l1',
        reason: `会话过程中在沙箱里写入了 ${input.writes.length} 个文件（插件运行期不应写用户主目录）`,
        detail: input.writes.slice(0, 10).join(', '),
        penalty,
      })
      deductions += penalty
    }
  }

  let score = 100 - deductions

  // ── 覆盖缺口：没验证不许算满分 ────────────────────────────────────────
  if (input.layers.l1 === 'skipped') {
    score = Math.min(score, PENALTIES.skippedCap)
    if (!violations.some((violation) => violation.kind === 'layer-skipped')) {
      violations.push({
        kind: 'layer-skipped',
        layer: 'l1',
        reason: `只跑了 L0 静态层，未验证「真的能装上去」；分数上限 ${PENALTIES.skippedCap}。用 --live 补 L1+L2（会消耗一次真实模型请求）`,
        penalty: 0,
      })
    }
  }

  return { score: Math.max(0, Math.min(100, Math.round(score))), violations }
}
