// packages/tlcost/src/fingerprints.ts
//
// 归因规则：**纯文本指纹**，不读 ACP 内部状态、不依赖事件顺序。
// 先看标题（`## ...` 这类 H2），再看内容里的哨兵标签；都不中就落到调用方给的
// 兜底标签（人设块里自带 H2 标题，不能因此碎成十几个 unlabeled）。

import type { SourceLabel } from './types.js'

export const UNLABELED_TITLE_LIMIT = 24

interface Rule {
  label: Exclude<SourceLabel, `unlabeled:${string}`>
  pattern: RegExp
}

export const HEADING_RULES: Rule[] = [
  { label: 'operator', pattern: /operator\s*authorization|操作员授权/i },
  { label: 'tlrp-state', pattern: /tlrp\s*(?:运行时状态|runtime\s*state)/i },
  // 旧 tlmemory 记忆桥已退役；规则只留给历史会话，新注入不再产生这个标题。
  { label: 'memory-bridge', pattern: /tlmemory\s*(?:记忆桥|memory\s*bridge)/i },
  { label: 'aegis', pattern: /aegis/i },
  { label: 'skill-catalog', pattern: /available[_\s-]*skills|技能(?:目录|清单)/i },
  { label: 'memory-context', pattern: /long[_\s-]*term[_\s-]*memory|长期记忆/i },
]

export const CONTENT_RULES: Rule[] = [
  { label: 'skill-catalog', pattern: /<available_skills>/i },
  { label: 'memory-context', pattern: /<long_term_memory_context>/i },
  // dsh-prime-memory 自动注入的块（v0.32.2 dist/hooks/recall.js 实际发出的开标签）：
  // <user-persona> 画像、<scene-navigation> 场景导航、<memory-tools-guide> 工具指南、
  // <relevant-memories> / <relevant-scenes> 按需召回。都是长期记忆载体，归到 memory-context。
  {
    label: 'memory-context',
    pattern: /<(?:user-persona|scene-navigation|memory-tools-guide|relevant-memories|relevant-scenes)>/i,
  },
  { label: 'aegis', pattern: /<AEGIS_DSH_ROUTING_BOOTSTRAP>/i },
]

export function unlabeled(title: string): SourceLabel {
  const cleaned = title.replace(/\s+/g, ' ').trim()
  const short = cleaned.length > UNLABELED_TITLE_LIMIT ? cleaned.slice(0, UNLABELED_TITLE_LIMIT) : cleaned
  return `unlabeled:${short}` as SourceLabel
}

/** user/message 的 data.source.kind → 标签；认不出返回 null。 */
export function labelForKind(kind: string | undefined): SourceLabel | null {
  if (!kind) return null
  switch (kind) {
    case 'skill-catalog':
      return 'skill-catalog'
    case 'plugin:aegis':
      return 'aegis'
    case 'time-context':
      return 'runtime-context'
    case 'user':
      return 'user-turn'
    default:
      return null
  }
}

/**
 * 给一段文本判标签：标题命中优先，其次内容哨兵；都不中返回 unlabeled。
 * `title` 是最近的 H2 标题（没有就传空串）。
 */
export function classifyText(text: string, title = ''): SourceLabel {
  for (const rule of HEADING_RULES) {
    if (title && rule.pattern.test(title)) return rule.label
  }
  for (const rule of CONTENT_RULES) {
    if (rule.pattern.test(text)) return rule.label
  }
  for (const rule of HEADING_RULES) {
    if (rule.pattern.test(text)) return rule.label
  }
  return title.length > 0 ? unlabeled(title) : unlabeled('未标注块')
}
