// packages/tleval/src/types.ts
//
// 体检卡的**唯一数据结构**。score.json 的字段名在此定死：
//   pkg / version / layers{l0,l1,l2} / boot{ok,ms} / tools[] / promptTokens /
//   writes[] / egress[] / violations[] / score / checkedAt
// 外加 `notes[]`（计划书 §8 要求能标注「该包无测试」这类非扣分事实）。
//
// 一条硬约束（计划书 §10）：L0-only 的结果**不得**被展示成完整体检。
// 因此 `layers.l1` 的取值是 'ran' | 'skipped'，卡片渲染与评分都必须读它，
// 不允许用「没有违规」冒充「已验证」。

export type LayerStatus = 'ran' | 'skipped'

/** 一个注册进模型的工具（来自 L2 观测的 request/header） */
export interface ToolInfo {
  name: string
  /** 描述文本字符数（工具税的固定部分） */
  descriptionChars: number
  /** JSON Schema 字符数（工具税随参数复杂度增长的部分） */
  schemaChars: number
  /** 两者按 estimateTokens() 估算的每轮 token */
  tokens: number
}

export type ViolationKind =
  /** 包名解析不到本地目录 */
  | 'package-missing'
  /** cordis.patch.yml 语法错 / dsh 拒绝合并 */
  | 'patch-parse'
  /** 包里根本没有 cordis.patch.yml（不是 bundle，装不上） */
  | 'patch-missing'
  /** patch 合并成功但组合树里没有这个插件 */
  | 'not-mounted'
  /** L1 进程非 0 退出且无法细分 */
  | 'boot-failed'
  /** 网络不可达（断网 / 端点不通） */
  | 'network'
  /** 缺凭据 / 凭据被拒 */
  | 'credential'
  /** 超时被杀 */
  | 'timeout'
  /** 装载成功但没有注册任何工具 */
  | 'no-tools'
  /** L1 未运行（不是错误，是**覆盖缺口**，必须显式扣分） */
  | 'layer-skipped'
  /** 沙箱里出现插件写入的文件 */
  | 'write'
  /** 外联域名（仅记录，默认不扣分） */
  | 'egress'
  /** 每轮固定成本（系统提示 + 工具 schema）偏高 */
  | 'tool-tax'
  /** 体检自身异常 */
  | 'internal'

export interface Violation {
  kind: ViolationKind
  layer: 'l0' | 'l1' | 'l2'
  /** 人可读、可据以行动的一句话（禁止裸数字） */
  reason: string
  /** 原始证据（stderr 尾、解析失败的那一行等），可为空 */
  detail?: string
  /** 该条在评分里扣掉的分数；0 表示只记录不扣分 */
  penalty: number
}

export interface BootInfo {
  ok: boolean
  /** spawn → 首字节毫秒；L1 未跑为 null */
  ms: number | null
}

/** score.json 的形状（机器可读面） */
export interface ScoreCard {
  pkg: string
  version: string | null
  layers: { l0: LayerStatus; l1: LayerStatus; l2: LayerStatus }
  boot: BootInfo
  tools: ToolInfo[]
  /** 每轮系统提示 + 工具清单的估算 token；L2 未跑为 null */
  promptTokens: number | null
  writes: string[]
  egress: string[]
  violations: Violation[]
  score: number
  checkedAt: string
  notes: string[]
}

/** 体检输入 */
export interface EvalInput {
  /** 包名，例如 dsh-plugin-tlsearch */
  pkg: string
  /** 显式指定包目录（缺省按包名解析） */
  pkgDir?: string
  /** 是否跑 L1 + L2 */
  live?: boolean
  /** 是否做外联域名探针（默认关闭） */
  egress?: boolean
  /** 解析起点，默认 process.cwd() */
  cwd?: string
  /** L1 超时（毫秒） */
  bootTimeoutMs?: number
  /** L0 超时（毫秒） */
  dumpTimeoutMs?: number
  /** 进度回调（CLI 打点用；不得影响结果） */
  onProgress?: (message: string) => void
}

/** 包元信息（只读解析 package.json 得到） */
export interface PackageInfo {
  name: string
  version: string | null
  dir: string
  patchPath: string | null
  /**
   * 入口文件（main/module）相对于包目录的路径；null 表示没写。
   * 只用来判断「L0 能过、L1 会 failed to import」这类物理缺口。
   */
  mainEntry: string | null
  hasTests: boolean
  private: boolean
}
