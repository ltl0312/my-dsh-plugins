// packages/tleval/src/index.ts
//
// 宿主侧插件入口：注册 tleval_run / tleval_report / tleval_list 三个工具。
//
// 设计取舍（与 tlsearch 一致的一条宿主事实）：
//   - `tools.register` 必须**带接收者**调用。摘下来单独调用会丢 `this.layers`，
//     在 apply 阶段抛 TypeError，进而让整条 profile 装载失败；
//   - 工具定义里的 `execute` 永远不抛：体检失败要变成一张卡（带 reason），
//     而不是一段 stack trace——这是本插件存在的意义；
//   - 装配期只做注册，不做任何 IO；真正的沙箱只在工具调用时创建并在 finally 里删。

import type { Context } from 'cordis'
import { evaluatePackage } from './evaluator.js'
import { renderCard, summarizeCard } from './card.js'
import { listScoreCards, loadScoreCard, scorePath } from './store.js'
import type { ScoreCard } from './types.js'

export const RUN_TOOL_NAME = 'tleval_run'
export const REPORT_TOOL_NAME = 'tleval_report'
export const LIST_TOOL_NAME = 'tleval_list'

export const RUN_TOOL_DESCRIPTION =
  'Preflight a DSH plugin package before installing it: does it mount, does it actually load, and how many tokens does it cost every turn. L0 is free and offline; set live=true to also boot a throwaway headless session (costs one real model request) and observe its tool list and prompt size.'

export const REPORT_TOOL_DESCRIPTION =
  'Read the last stored score card for a package (score, layers, tools, promptTokens, writes, violations).'

export const LIST_TOOL_DESCRIPTION = 'List packages that already have a stored score card, newest first.'

/**
 * 可空数字：`null` 表示「没跑 L1，没有会话可观测」——不是 0。
 *
 * 宿主强制的是 JSON Schema 子集，`type` 只接受**单个字符串**（类型数组会被
 * 拒绝为 unsupported schema），所以可空必须写成 `oneOf`。
 */
const NULLABLE_NUMBER = {
  oneOf: [{ type: 'number' }, { type: 'null' }],
  description: '每轮固定成本（token）。null = 没跑 L1 / 没读到会话日志，不是 0',
}

/** 工具返回值统一形状（模型侧只读这几个字段，不读整张卡） */
export const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    pkg: { type: 'string' },
    score: { type: 'number' },
    layers: { type: 'object' },
    promptTokens: NULLABLE_NUMBER,
    toolCount: { type: 'number' },
    writes: { type: 'array', items: { type: 'string' } },
    violations: { type: 'array', items: { type: 'string' } },
    card: { type: 'string' },
    error: { type: 'string' },
  },
  required: ['pkg', 'score'],
}

type ToolBlock = { type: 'text'; text: string }

/** 双参渲染：宿主以 (args, value) 调用，历史宿主以 (value) 单参调用 */
function pickResult(params: readonly unknown[]): unknown {
  if (params.length >= 2) return params[1]
  return params[0]
}

function renderResult(...params: unknown[]): ToolBlock[] {
  const value = pickResult(params)
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

/** 把卡压成模型最爱读的紧凑结构：细节留在 card 文本里 */
export function summarizeForModel(card: ScoreCard): Record<string, unknown> {
  return {
    pkg: card.pkg,
    score: card.score,
    layers: card.layers,
    promptTokens: card.promptTokens,
    toolCount: card.tools.length,
    tools: card.tools.map((tool) => tool.name),
    writes: card.writes,
    violations: card.violations.map((violation) => `[${violation.layer}] ${violation.kind}: ${violation.reason}`),
    notes: card.notes,
    card: renderCard(card),
  }
}

function createRunTool(): Record<string, unknown> {
  return {
    name: RUN_TOOL_NAME,
    description: RUN_TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        pkg: {
          type: 'string',
          description: 'Package name (e.g. dsh-plugin-tlsearch) or a directory path.',
        },
        live: {
          type: 'boolean',
          description:
            'Also run L1 (real headless boot) and L2 (session observation). Costs one real model request. Default false: L0 only, capped at 60/100.',
        },
        egress: {
          type: 'boolean',
          description: 'Statically extract http(s) hostnames from the package artifacts and resolve them via DNS.',
        },
        pkgDir: { type: 'string', description: 'Explicit package directory, when it is not on the resolution path.' },
      },
      required: ['pkg'],
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    // 体检会拉起子进程（--live 时还会启动一个真会话）：不声明并发安全
    isConcurrencySafe: () => false,
    async execute(args: { pkg?: unknown; live?: unknown; egress?: unknown; pkgDir?: unknown }) {
      const pkg = typeof args?.pkg === 'string' ? args.pkg.trim() : ''
      if (pkg.length === 0) {
        return { pkg: '', score: 0, error: 'pkg is required' }
      }
      const card = await evaluatePackage({
        pkg,
        pkgDir: typeof args.pkgDir === 'string' && args.pkgDir.length > 0 ? args.pkgDir : undefined,
        live: args.live === true,
        egress: args.egress === true,
      })
      return summarizeForModel(card)
    },
  }
}

function createReportTool(): Record<string, unknown> {
  return {
    name: REPORT_TOOL_NAME,
    description: REPORT_TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        pkg: { type: 'string', description: 'Package name.' },
        json: { type: 'boolean', description: 'Return the raw score.json instead of the rendered card.' },
      },
      required: ['pkg'],
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => true,
    async execute(args: { pkg?: unknown; json?: unknown }) {
      const pkg = typeof args?.pkg === 'string' ? args.pkg.trim() : ''
      const card = loadScoreCard(pkg)
      if (!card) {
        return {
          pkg,
          score: 0,
          error: `no stored card for ${pkg} at ${scorePath(pkg)} — run ${RUN_TOOL_NAME} first`,
        }
      }
      return args.json === true ? card : summarizeForModel(card)
    },
  }
}

function createListTool(): Record<string, unknown> {
  return {
    name: LIST_TOOL_NAME,
    description: LIST_TOOL_DESCRIPTION,
    parameters: { type: 'object', properties: {} },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => true,
    async execute() {
      const cards = listScoreCards()
      return {
        pkg: '*',
        score: 0,
        count: cards.length,
        cards: cards.map((card) => ({
          pkg: card.pkg,
          score: card.score,
          layers: card.layers,
          checkedAt: card.checkedAt,
        })),
        card:
          cards.length === 0
            ? '还没有体检记录。先跑 tleval_run。'
            : cards
                .map(
                  (card) =>
                    `${card.pkg.padEnd(32)} ${String(card.score).padStart(3)}/100  L0=${card.layers.l0} L1=${card.layers.l1} L2=${card.layers.l2}  ${card.checkedAt}`,
                )
                .join('\n'),
      }
    },
  }
}

export interface TlevalConfig {}

/**
 * Cordis 插件入口。
 *
 * `inject: ['tools']` 让宿主在 tools 服务就绪后才 apply；若宿主版本没有该服务，
 * 降级为「告警 + 不注册」，绝不抛错拖垮整条 profile。
 */
export function apply(ctx: Context, _config: TlevalConfig = {}): () => void {
  // cordis 的 Context 类型里没有 tools / logger，二者都是宿主注入的可选服务：
  // 用一个本地形状承接，既不 `as any` 也不假设宿主一定有。
  const host = ctx as unknown as {
    tools?: { register: (definition: Record<string, unknown>) => () => void }
    logger?: {
      info?: (message: string) => void
      warn?: (message: string) => void
      error?: (message: string) => void
    }
  }
  const tools = host.tools
  if (!tools || typeof tools.register !== 'function') {
    host.logger?.warn?.('[tleval] 宿主没有 tools 服务，跳过注册')
    return () => undefined
  }

  // 保持接收者：`tools.register(...)` 内部读 this.layers
  const register = (definition: Record<string, unknown>): (() => void) => tools.register(definition)

  const disposers: Array<() => void> = []
  for (const factory of [createRunTool, createReportTool, createListTool]) {
    try {
      disposers.push(register(factory()))
    } catch (error) {
      host.logger?.error?.(`[tleval] 工具注册失败（已隔离）: ${String(error)}`)
    }
  }

  host.logger?.info?.(`[tleval] 已注册 ${disposers.length} 个工具：${RUN_TOOL_NAME} / ${REPORT_TOOL_NAME} / ${LIST_TOOL_NAME}`)

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* 宿主已在卸载，忽略 */
      }
    }
  }
}

export const name = 'tleval'
export const inject = ['tools'] as const

export { evaluatePackage } from './evaluator.js'
export { renderCard, summarizeCard } from './card.js'
export { listScoreCards, loadScoreCard, saveScoreCard, scorePath, dshHome } from './store.js'
export type { ScoreCard, Violation, ToolInfo, EvalInput, PackageInfo } from './types.js'
