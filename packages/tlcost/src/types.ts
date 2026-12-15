// packages/tlcost/src/types.ts
//
// 全插件的公共形状。刻意不引用宿主类型：CLI、工具、面板端点、测试都用这一套，
// 宿主升级不会连带改这里。

/** 归因标签。`unlabeled:<标题>` 表示按 H2 切出来但认不出指纹的块。 */
export type SourceLabel =
  | 'persona'
  | 'operator'
  | 'skill-catalog'
  | 'tlrp-state'
  | 'memory-bridge'
  | 'memory-context'
  | 'aegis'
  | 'runtime-context'
  | 'user-turn'
  | 'history'
  | 'tools'
  | `unlabeled:${string}`

/** 一个请求里某来源的 token 量（未校准的原始估算）。 */
export interface Segment {
  label: SourceLabel
  tokens: number
}

/**
 * 一个 request/header 事件对应的「一次请求的输入」。
 *
 * prompt 是 system/message 与注入块的合计（每 step 重发一次，因此同一轮里
 * 第二次、第三次请求要把同样的提示词再算一遍——现实就是这样贵）。
 */
export interface RequestProfile {
  seq: number
  turn: number
  step: number
  /** request/header 事件自己的时间戳（毫秒）；缺省时归日退回会话 mtime。 */
  time?: number
  prompt: Segment[]
  historyTokens: number
  toolTokens: number
  toolNames: string[]
}

export interface ToolSize {
  name: string
  tokens: number
}

export interface SessionMeta {
  id: string
  slug: string
  file: string
  sizeBytes: number
  mtimeMs: number
  cwd?: string
  agentPreset?: string
  createdAt?: number
  version?: number
}

export interface SessionAnalysis {
  meta: SessionMeta
  requests: RequestProfile[]
  turns: number
  steps: number
  toolSizes: ToolSize[]
  warnings: string[]
}

/** 账本里一天的聚合。 */
export interface LedgerDay {
  date: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  calls: number
  cost: number
}

export interface LedgerSummary {
  path: string
  found: boolean
  version?: number
  days: LedgerDay[]
  inputTokens: number
  outputTokens: number
  calls: number
  cost: number
  /** 由 cost / (input + cacheRead) 反推的输入单价（信用点/token）。 */
  pricePerInputToken?: number
  pricingFingerprint?: string
}

export interface SourceStat {
  label: SourceLabel
  rawTokens: number
  occurrences: number
}

export interface Attribution {
  sessions: number
  requests: number
  turns: number
  promptTokens: number
  historyTokens: number
  toolTokens: number
  totalTokens: number
  sources: SourceStat[]
  toolSizes: ToolSize[]
  warnings: string[]
}

export interface ReportRow {
  label: SourceLabel
  tokensPerTurn: number
  occurrences: number
  /** 0..1 的比例；单位由所在的表决定（提示词占比 / 整体输入占比）。 */
  share: number
  /** 该来源按当前用量外推的月成本；账本没有单价时为 null。 */
  monthlyCost: number | null
}

export interface Advice {
  label: SourceLabel
  /** 省下的比例（0..1，按整个输入量算）。 */
  saving: number
  action: string
  /** 必须写明代价——没有代价的建议就是误导。 */
  cost: string
}

export interface CalibrationDay {
  date: string
  estimated: number
  ledger: number
  requests: number
  calls: number
  /** 账本调用里有多少能在磁盘上认领到会话（0..1）。 */
  coverage: number
  evaluated: boolean
  errorPct: number | null
}

export interface Calibration {
  estimatedTokens: number
  ledgerInputTokens: number
  /** 一元校准系数：账本总量 / 估算总量。 */
  coefficient: number
  errorPct: number | null
  withinTolerance: boolean
  days: CalibrationDay[]
  worstDate?: string
  pricingFingerprint?: string
  ledgerPath: string
  ledgerFound: boolean
}

export interface Report {
  window: { days: number; from: string; to: string; sessions: number; requests: number; turns: number }
  coefficient: number
  calibration: Calibration
  /** 提示词来源（分母 = 提示词总量）。 */
  rows: ReportRow[]
  /** 上下文税（分母 = 整体输入）。 */
  context: ReportRow[]
  totals: {
    tokensPerTurn: number
    systemTokensPerTurn: number
    historyTokensPerTurn: number
    toolsTokensPerTurn: number
    monthlyCost: number | null
    estimatedTokens: number
    toolCount: number
  }
  advice: Advice[]
  warnings: string[]
}
