// packages/tlcost/src/index.ts
//
// 宿主侧入口。挂三件事：三个模型侧工具、面板端点（回环 HTTP）。
//
// 两个踩过的坑：
//  - `ctx.tools.register` 必须**带接收者**调用。dsh-tools 的 register 读 `this.layers`，
//    摘下来单独调用会抛 `TypeError: Cannot read properties of undefined (reading 'layers')`，
//    并让整条 profile 装载失败（不是只少了这个工具）。
//  - `ctx.logger` 不存在，日志从 `ctx.get('logger')` 取；`logger.warn` 只接受一个参数。

import Schema from 'schemastery'
import { DEFAULT_PORT, startServer, type TlcostServer } from './server.js'
import { createBreakdownTool, createReportTool, createToolsTool, type ToolDefinition } from './tools.js'
import type { ReportOptions } from './report.js'

export const name = 'tlcost'
export const inject = ['tools']

export interface TlcostConfig {
  days?: number
  maxSessions?: number
  sessionsRoot?: string
  ledgerPath?: string
  serverPort?: number
}

// 刻意不用 volatile：这些是报告口径（窗口天数、根目录），改了就按新口径重算，
// 不存在「同一份数据要热保持」的状态，标成 volatile 反而会在热更新时留下旧对象。
export const Config: Schema<TlcostConfig> = Schema.object({
  days: Schema.number().min(1).max(90).default(7).description('默认统计窗口（天）'),
  maxSessions: Schema.number().min(0).max(500).default(0).description('最多分析多少个会话，0 = 不限'),
  sessionsRoot: Schema.string().default('').description('会话目录，留空用 ~/.dsh/sessions'),
  ledgerPath: Schema.string().default('').description('用量账本，留空用 ~/.dsh/dsh-usage/usage-ledger.json'),
  serverPort: Schema.number().min(0).max(65535).default(DEFAULT_PORT).description('面板数据端点端口，0 = 关闭'),
})

interface LoggerLike {
  info?: (message: string) => void
  warn?: (message: string) => void
  error?: (message: string) => void
}

interface ToolsServiceLike {
  register?: (tool: ToolDefinition) => unknown
}

interface CtxLike {
  tools?: ToolsServiceLike
  get?: (name: string) => unknown
  on?: (event: string, callback: () => void) => unknown
}

function resolveOptions(config: TlcostConfig): ReportOptions {
  // 宿主传进来的可能是 Schema 实例（有 get()），也可能是普通对象
  const value = (config as unknown as { get?: () => TlcostConfig }).get
  const resolved = typeof value === 'function' ? (config as unknown as { get: () => TlcostConfig }).get() : config
  return {
    days: resolved.days ?? 7,
    maxSessions: resolved.maxSessions ?? 0,
    sessionsRoot: resolved.sessionsRoot !== undefined && resolved.sessionsRoot.length > 0 ? resolved.sessionsRoot : undefined,
    ledgerPath: resolved.ledgerPath !== undefined && resolved.ledgerPath.length > 0 ? resolved.ledgerPath : undefined,
  }
}

export function apply(ctx: CtxLike, config: TlcostConfig = {}): () => void {
  const logger = (ctx.get?.('logger') ?? undefined) as LoggerLike | undefined
  const options = resolveOptions(config)
  const tools = ctx.tools
  const disposers: Array<() => void> = []

  for (const create of [createReportTool, createBreakdownTool, createToolsTool]) {
    const tool = create(options)
    try {
      if (tools?.register === undefined) {
        logger?.warn?.(`[tlcost] 没有 tools 服务，跳过 ${tool.name}`)
        continue
      }
      // 必须带接收者：register 内部读 this.layers
      const dispose = tools.register(tool)
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
    } catch (error) {
      // 一个工具注册失败不该拖垮整个插件装载
      logger?.error?.(`[tlcost] 注册 ${tool.name} 失败（已隔离）：${(error as Error).message}`)
    }
  }

  let server: TlcostServer | null = null
  let alive = true
  const port = (config as TlcostConfig).serverPort ?? DEFAULT_PORT
  void startServer({ port, defaults: options })
    .then((started) => {
      if (started === null) {
        logger?.info?.(`[tlcost] 面板端点未启动（端口 ${port} 被占用或 serverPort=0）`)
        return
      }
      // 装配期就被卸载的情况：这里补一次 close，别留下孤儿服务器
      if (!alive) {
        void started.close()
        return
      }
      server = started
      logger?.info?.(`[tlcost] 面板端点 http://127.0.0.1:${started.port}`)
    })
    .catch((error: unknown) => {
      logger?.warn?.(`[tlcost] 面板端点启动失败（已隔离）：${(error as Error).message}`)
    })

  return () => {
    alive = false
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* 卸载失败不影响其它清理 */
      }
    }
    if (server !== null) {
      void server.close()
      server = null
    }
  }
}

export { DEFAULT_PORT, snapshot, startServer, isAllowedHost, isAllowedOrigin } from './server.js'
export type { ReportSnapshot, BreakdownSnapshot, TlcostServer } from './server.js'
export { buildReport, analyzeWithCache, breakDownSessions, formatReport, formatBreakdown } from './report.js'
export type { ReportOptions, SessionBreakdown, BuildResult } from './report.js'
export { REPORT_TOOL_NAME, BREAKDOWN_TOOL_NAME, TOOLS_TOOL_NAME } from './tools.js'

export default { name, inject, Config, apply }
