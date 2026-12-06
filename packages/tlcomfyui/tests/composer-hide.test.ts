// 会话生图「工具条隐藏 + 透明下拉」的回归闸门。
//
// 起因（0.20.3 → 0.20.7，四轮返工）：
//   · 0.20.3 用「隐藏 node.parentElement 下所有非空兄弟」做结构性隐藏，把模型选择器和发送按钮一起干掉了；
//   · 0.20.4 换成 [data-slot="conversation.input.permission"] 定位 scope，但宿主的 composer 根类名是
//     GRgSLq_root（没有 InputBar），closest 命不中 → Enter 发送与隐藏 scope 全部失效；
//   · 0.20.6 只给 select 写 background:transparent，被宿主 composer 的 select 规则盖掉，实测仍是灰底 + 原生箭头。
// 因此这里钉死四件事：
//   1. scope 必须走 composerRoot()（找不到 InputBar 时按「含 textbox 的祖先」兜底）；
//   2. 隐藏只按文案白名单命中四类按钮，不碰结构性兄弟；
//   3. 下拉视觉自绘（!important 压宿主底色），原生 select 只做 opacity:0 覆盖层；
//   4. 比例必须可选且有「自定义」+ 自定义尺寸输入。

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const clientPath = resolve(pkgRoot, 'client.js')

const source = (): string => readFileSync(clientPath, 'utf8')
const lines = (): string[] => source().split(/\r?\n/)
const rule = (selector: string): string | undefined =>
  lines().find((item) => item.includes(selector + '{'))

describe('工具条隐藏（文案白名单）', () => {
  it('隐藏目标只包含四类按钮，且不依赖 InputBar 类名', () => {
    const text = source()
    expect(text).toContain("const KEYS = ['完全权限', '自动继续', 'AI 控制电脑', '召唤专家', '专家团', '专家']")
    expect(text).toContain('composerRoot')
    // InputBar 只能是首选分支，必须有「含 textbox 的祖先」兜底
    expect(text).toMatch(/composerRoot[\s\S]{0,400}role="textbox"|composerRoot[\s\S]{0,400}contenteditable/)
    // 结构性兄弟隐藏已在 0.20.5 移除，不许回来
    expect(text).not.toContain('children.forEach')
    expect(text).not.toContain('data-slot="conversation.input.permission"')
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

  // 0.20.7 的教训：插件注入的 <style> 在会话上下文里可能整块不生效（实测 opacity:0 没落地，
  // 屏幕上同时出现自绘文字和原生 select 框）。所以 0.20.8 起控件视觉一律走行内 style，
  // 并且不再使用原生 select —— OS 控件的底色与箭头本来就压不住。
  it('下拉视觉走行内样式，原生 select 彻底下线', () => {
    const text = source()
    expect(text).toContain("className: 'tlcx-pick-btn'")
    expect(text).toContain("'aria-haspopup': 'listbox'")
    expect(text).toContain("className: 'tlcx-menu'")
    // 视觉属性必须写在 style 对象里，而不是等外部样式表落地
    expect(text).toMatch(/background: 'transparent'[\s\S]{0,400}?boxShadow: 'none'/)
    expect(text).toContain("appearance: 'none'")
    // 0.20.9 的教训：position:fixed 会被宿主带 transform/backdrop-filter 的祖先改写
    // 包含块，getBoundingClientRect 算出来的视口坐标落到菜单上就是错位的。菜单改为
    // 锚在 .tlcx-pick 内部的绝对定位，一次都不用视口坐标。
    expect(text).toContain("position: 'absolute',")
    expect(text).toContain("bottom: 'calc(100% + 6px)',")
    expect(text).not.toContain('pickPos')
    expect(text).not.toContain('event.currentTarget.getBoundingClientRect')
    // 原生 select 覆盖层与 0.20.7 那套 !important 兜底全部退役
    expect(text).not.toContain('tlcx-pick-input')
    expect(text).not.toContain("h('select'")
    expect(text).not.toContain('tlcx-bare')
  })

  it('比例档位可读，不再直接暴露 0..6 这种键名', () => {
    expect(source()).toContain('const ratioEntries = () =>')
    expect(source()).toContain('const token = raw.match(')
  })

  it('比例可选且带「自定义」与自定义尺寸输入', () => {
    const text = source()
    expect(text).toContain("label: '自定义'")
    expect(text).toContain('tlcx-size-input')
    expect(text).toContain("placeholder: '1024x1024'")
  })
})
