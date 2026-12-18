import { describe, expect, it } from 'vitest'
import { classifyText, labelForKind, unlabeled } from '../src/fingerprints.js'
import { segmentText } from '../src/segmentation.js'
import { MEMORY, OPERATOR, PERSONA, SKILLS, TLRP } from './fixture.js'

describe('归因指纹', () => {
  it('按 H2 标题认出操作员授权块', () => {
    expect(classifyText(OPERATOR, 'Operator authorization')).toBe('operator')
  })

  it('按 H2 标题认出 tlrp 运行时状态块', () => {
    expect(classifyText(TLRP, 'tlrp 运行时状态')).toBe('tlrp-state')
  })

  it('按内容哨兵认出技能目录（标题认不出也要认内容）', () => {
    expect(classifyText(SKILLS, '')).toBe('skill-catalog')
  })

  it('按内容哨兵认出长期记忆', () => {
    expect(classifyText(MEMORY, '')).toBe('memory-context')
  })

  it('认出 dsh-prime-memory 自动注入的块（实测标签）', () => {
    expect(classifyText('<user-persona>\n# Team Operating Doctrine\n</user-persona>', '')).toBe('memory-context')
    expect(classifyText('<scene-navigation>\n- 场景\n</scene-navigation>', '')).toBe('memory-context')
    expect(classifyText('<memory-tools-guide>\n- memory_search\n</memory-tools-guide>', '')).toBe('memory-context')
    expect(classifyText('<relevant-memories>\n- 事实\n</relevant-memories>', '')).toBe('memory-context')
    expect(classifyText('<relevant-scenes>\n- 场景\n</relevant-scenes>', '')).toBe('memory-context')
  })

  it('旧 tlmemory 记忆桥标题仍兼容归到 memory-bridge', () => {
    expect(classifyText('## tlmemory 记忆桥（本轮实时读取）\n- 旧记忆', 'tlmemory 记忆桥（本轮实时读取）')).toBe('memory-bridge')
  })

  it('AEGIS 引导块', () => {
    expect(classifyText('<AEGIS_DSH_ROUTING_BOOTSTRAP>\n…', '')).toBe('aegis')
  })

  it('认不出就落 unlabeled，并截到 24 字', () => {
    const label = classifyText('完全认不出来的东西', '这是一个非常非常长的标题用来测试截断逻辑是否真的生效')
    expect(label.startsWith('unlabeled:')).toBe(true)
    expect(label).toBe(unlabeled('这是一个非常非常长的标题用来测试截断逻辑是否真的生效'))
    expect(label.length).toBeLessThanOrEqual('unlabeled:'.length + 24)
  })

  it('labelForKind 认宿主给的 source.kind', () => {
    expect(labelForKind('skill-catalog')).toBe('skill-catalog')
    expect(labelForKind('plugin:aegis')).toBe('aegis')
    expect(labelForKind('time-context')).toBe('runtime-context')
    expect(labelForKind('user')).toBe('user-turn')
    expect(labelForKind(undefined)).toBeNull()
  })
})

describe('按 H2 切块', () => {
  it('人设自带 H2 时不能被打碎成 unlabeled（否则 persona 掉到 0.1%）', () => {
    const segments = segmentText(PERSONA, 'persona')
    expect(segments.length).toBeGreaterThan(1)
    expect(segments.every((segment) => segment.label === 'persona')).toBe(true)
    expect(segments.reduce((sum, segment) => sum + segment.tokens, 0)).toBeGreaterThan(50)
  })

  it('混合注入块里认不出的 H2 保留 unlabeled（不能伪装成已知来源）', () => {
    const mixed = ['## Operator authorization', '授权内容', '## 某个未知的东西', '内容'].join('\n')
    const segments = segmentText(mixed, 'runtime-context')
    const labels = segments.map((segment) => segment.label)
    expect(labels).toContain('operator')
    expect(labels.some((label) => label.startsWith('unlabeled:'))).toBe(true)
  })

  it('### 不算二级标题', () => {
    const text = ['## 一、标题', '### 子标题', '正文'].join('\n')
    const segments = segmentText(text, 'runtime-context')
    expect(segments).toHaveLength(1)
  })
})
