import { describe, expect, it } from 'vitest'
import {
  TOOL_RESULT_SCHEMA,
  createBreakdownTool,
  createReportTool,
  createToolsTool,
  type ToolDefinition,
} from '../src/tools.js'

// 宿主契约回归：DSH 0.2.2 起工具必须声明 output { schema, render }，
// 0.3.0 把它变成注册期硬前提（缺 output.render 直接抛错，三个工具全丢）。
// 这里锁死三件事：三个工具都带 output、render 双参/单参同解、execute 信封满足 schema。
const tools: ToolDefinition[] = [
  createReportTool({ days: 7 }),
  createBreakdownTool({ days: 7 }),
  createToolsTool({ days: 7 }),
]

describe('工具 output 契约（0.2.2 兼容 + 0.3.0 硬要求）', () => {
  it('三个工具都声明 output.schema 与 output.render', () => {
    for (const tool of tools) {
      expect(tool.output).toBeDefined()
      expect(tool.output.schema).toEqual(TOOL_RESULT_SCHEMA)
      expect(typeof tool.output.render).toBe('function')
    }
  })

  it('render 双参 (args, value) 与单参 (value) 都返回 text 块数组', () => {
    const value = { content: [{ type: 'text', text: '报告正文' }] }
    for (const tool of tools) {
      const two = tool.output.render({}, value)
      const one = tool.output.render(value)
      expect(two).toEqual([{ type: 'text', text: '报告正文' }])
      expect(one).toEqual([{ type: 'text', text: '报告正文' }])
    }
  })

  it('render 对畸形输入也恒返回至少一个 text 块（不抛错）', () => {
    for (const tool of tools) {
      for (const bad of [undefined, null, 42, '', { content: [] }, { text: 'x' }]) {
        const blocks = tool.output.render({}, bad)
        expect(Array.isArray(blocks)).toBe(true)
        expect(blocks.length).toBeGreaterThan(0)
        expect(blocks[0].type).toBe('text')
        expect(typeof blocks[0].text).toBe('string')
      }
    }
  })

  it('execute 返回值带 content 文本块数组（满足 TOOL_RESULT_SCHEMA）', async () => {
    const tool = createToolsTool({ days: 7, sessionsRoot: '/nonexistent-tlcost-test' })
    const result = await tool.execute({ top: 3 })
    expect(Array.isArray(result.content)).toBe(true)
    expect(result.content.length).toBeGreaterThan(0)
    expect(result.content[0].type).toBe('text')
    expect(typeof result.content[0].text).toBe('string')
    const rendered = tool.output.render({}, result)
    expect(rendered[0].text).toBe(result.content[0].text)
  })
})
