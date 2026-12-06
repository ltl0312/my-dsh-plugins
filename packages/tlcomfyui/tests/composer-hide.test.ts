// 会话生图「工具条隐藏 + 透明下拉」的回归闸门。
//
// 起因（0.20.3 → 0.20.5，三轮返工）：
//   · 0.20.3 用「隐藏 node.parentElement 下所有非空兄弟」做结构性隐藏，把模型选择器和发送按钮一起干掉了；
//   · 0.20.4 换成 [data-slot="conversation.input.permission"] 定位 scope，但宿主的 composer 根类名是
//     GRgSLq_root（没有 InputBar），closest 命不中 → Enter 发送与隐藏 scope 全部失效。
// 因此这里钉死四件事：
//   1. scope 必须走 composerRoot()（找不到 InputBar 时按「含 textbox 的祖先」兜底）；
//   2. 隐藏只按文案白名单命中四类按钮，不碰结构性兄弟；
//   3. 下拉必须真的透明（.tlcx-bare 无背景无边框，旧 .tlcx-mini 全部下线）；
//   4. 比例必须可选且有「自定义」+ 自定义尺寸输入。

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const clientPath = resolve(pkgRoot, 'client.js')

const source = (): string => readFileSync(clientPath, 'utf8')

describe('工具条隐藏（文案白名单）', () => {
  it('隐藏目标只包含四类按钮，且不依赖 InputBar 类名', () => {
    const text = source()
    expect(text).toContain("const KEYS = ['完全权限', '自动继续', 'AI 控制电脑', '召唤专家', '专家团', '专家']")
    expect(text).toContain('const composerRoot =')
    // InputBar 只能是首选分支，必须有「含 textbox 的祖先」兜底
    expect(text).toMatch(/composerRoot[\s\S]{0,400}role="textbox"|composerRoot[\s\S]{0,400}contenteditable/)
    // 结构性兄弟隐藏已在 0.20.5 移除，不许回来
    expect(text).not.toContain('children.forEach')
    expect(text).not.toContain("data-slot=\"conversation.input.permission\"")
  })

  it('隐藏动作有输入框守卫，且首屏与后续都用 400ms 兜底', () => {
    const text = source()
    expect(text).toContain("querySelector('input,textarea,select')")
    expect(text).toContain('el.contains(node) || node.contains(el)')
    expect(text).toContain('setInterval(apply, 400)')
    expect(text).toContain('clearInterval(')
  })
})

describe('透明下拉与比例', () => {
  it('旧 .tlcx-mini 样式全部下线', () => {
    expect(source()).not.toContain('tlcx-mini')
  })

  it('.tlcx-bare 是透明无边框的原生 select', () => {
    const text = source()
    const line = text.split(/\r?\n/).find((item) => item.includes('.tlcx-bare{'))
    expect(line).toBeTruthy()
    expect(line).toContain('background:transparent')
    expect(line).toContain('border:0')
    expect(line).toContain('appearance:none')
  })

  it('比例可选且带「自定义」与自定义尺寸输入', () => {
    const text = source()
    expect(text).toContain("label: '自定义'")
    expect(text).toContain('tlcx-size-input')
    expect(text).toContain("placeholder: '1024x1024'")
  })
})
