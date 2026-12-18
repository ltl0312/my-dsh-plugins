// packages/tlcost/src/tool-tax.ts
//
// 工具税：每个工具的 schema 每请求都要重复发一次，19 个工具就够把人设挤到第二页。
// 这里只做两件事：把 ToolSize 排成榜，并猜它归哪个插件（猜不到就写 unknown，不编）。

import type { ToolSize } from './types.js'

export interface ToolTaxRow {
  name: string
  tokens: number
  share: number
  owner: string
}

export interface ToolTaxReport {
  total: number
  count: number
  average: number
  rows: ToolTaxRow[]
  owners: Array<{ owner: string; tokens: number; count: number }>
}

const OWNER_RULES: Array<{ owner: string; pattern: RegExp }> = [
  { owner: 'mcp', pattern: /^mcp__([a-z0-9_]+?)__/i },
  // 旧 tlmemory_* 工具名只出现在历史会话的 request/header 里，保留归类。
  { owner: 'tlmemory', pattern: /^tlmemory[_:]/ },
  // dsh-prime-memory 注册的工具：memory_*（dist/tools/index.js）以及唯一的非前缀名
  // conversation_search（L0 原始对话检索，同文件注册）。
  { owner: 'prime-memory', pattern: /^(?:memory[_:]|conversation_search$)/ },
  { owner: 'tlsearch', pattern: /^tlsearch[_:]/ },
  { owner: 'harness-core', pattern: /^(ops_|read$|write$|edit$|glob$|grep$|bash$|pwsh$|apply_patch$|read_file$|write_file$)/ },
  { owner: 'browser', pattern: /^browser_/ },
  { owner: 'task-board', pattern: /^(task_board_|team_task_)/ },
  { owner: 'univer', pattern: /^(univer_|unlag_)/ },
  { owner: 'ssh', pattern: /^ssh_/ },
  { owner: 'remote', pattern: /^remote_/ },
  { owner: 'schedule', pattern: /^(schedule_|job_)/ },
  { owner: 'agent-team', pattern: /^(squad|squads_|team_|spawn_|send_message|list_agents|wait_agent|workflow)/ },
  { owner: 'vision', pattern: /^(read_image|modlens_|acp_read_original_image)/ },
  { owner: 'web', pattern: /^(web_|fetch$|read_page$|x_search$)/ },
  { owner: 'code-review', pattern: /^(dsh_code_review|tleval_|tlembed_)/ },
]

/** 工具名 → 插件归属。取第一条命中；都不中返回 unknown（报告里不猜）。 */
export function ownerForTool(name: string): string {
  for (const rule of OWNER_RULES) {
    const match = rule.pattern.exec(name)
    if (match === null) continue
    if (rule.owner === 'mcp' && match[1] !== undefined) return `mcp:${match[1].toLowerCase()}`
    return rule.owner
  }
  return 'unknown'
}

export function toolTax(sizes: ToolSize[]): ToolTaxReport {
  const total = sizes.reduce((sum, size) => sum + size.tokens, 0)
  const rows: ToolTaxRow[] = sizes
    .map((size) => ({
      name: size.name,
      tokens: size.tokens,
      share: total > 0 ? size.tokens / total : 0,
      owner: ownerForTool(size.name),
    }))
    .sort((a, b) => b.tokens - a.tokens)

  const byOwner = new Map<string, { tokens: number; count: number }>()
  for (const row of rows) {
    const entry = byOwner.get(row.owner)
    if (entry === undefined) byOwner.set(row.owner, { tokens: row.tokens, count: 1 })
    else {
      entry.tokens += row.tokens
      entry.count += 1
    }
  }

  return {
    total,
    count: sizes.length,
    average: sizes.length > 0 ? total / sizes.length : 0,
    rows,
    owners: [...byOwner.entries()]
      .map(([owner, value]) => ({ owner, tokens: value.tokens, count: value.count }))
      .sort((a, b) => b.tokens - a.tokens),
  }
}
