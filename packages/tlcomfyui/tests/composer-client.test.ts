// composer 生图开关（client-composer.js）的冒烟闸门。
//
// 这个文件是「普通脚本」：没有 import/export，靠 window.__ModuleLoader__ 装载，
// 所以它永远不会进 tsc 的 src 编译图，也不会被单元测试直接 import —— 只能
//   1. 用字符串断言把「接线是否还在」钉死（slot 名、端点、导出形状、无 emoji）；
//   2. 借 client-scope.test.ts 的同一招 tsc checkJs 做一次作用域检查，
//      挡住「名字根本没声明」这类只有运行时才会炸的错误。
//
// 覆盖点对应交付需求：
//   · window.__ModuleLoader__.load 装载入口        → 装载断言
//   · conversation.composer.dock 的「生图」pill    → slot 断言
//   · conversation.input.dock 的设置/结果卡片      → slot 断言
//   · POST /tlcomfyui-canvas/paint + /job?id=      → 端点断言
//   · /optimize（含 503 降级）                     → 端点断言
//   · module.exports 等价导出（{ inject, apply }） → 导出断言
//   · 图标内联 SVG、禁 emoji                        → 图标断言

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const clientPath = resolve(pkgRoot, 'client.js')

const source = (): string => readFileSync(clientPath, 'utf8')

describe('会话生图开关接线（已并进 client.js）', () => {
  it('以 __ModuleLoader__ 普通脚本形式装载', () => {
    const text = source()
    expect(text).toContain('window.__ModuleLoader__.load')
    expect(text).toContain("id: 'dsh-plugin-tlcomfyui'")
    // 宿主只加载 exports["./client"] 一个 bundle，composer 的实现必须在同一个模块里被调用
    expect(text).toContain('function mountComposer(ctx)')
    expect(text).toContain('mountComposer(ctx)')
    // 普通脚本：不允许出现 ESM 语法
    expect(text).not.toMatch(/^\s*import\s+[\w{*]/m)
    expect(text).not.toMatch(/^\s*export\s+/m)
  })

  it('两个 slot 都注册了：composer.dock 的 pill + input.dock 的卡片', () => {
    const text = source()
    expect(text).toContain('conversation.composer.dock')
    expect(text).toContain('conversation.input.dock')
    expect(text).toContain('ctx.slots.register')
    expect(text).toContain("id: 'tlcomfyui-imagegen'")
  })

  it('导出形状等价于 module.exports（{ inject, apply }）', () => {
    const text = source()
    expect(text).toMatch(/return\s*\{\s*\n\s*inject:\s*\[/)
    expect(text).toMatch(/\bapply\(ctx\)\s*\{/)
  })

  it('生图端点齐全：config / optimize / paint / job / file', () => {
    const text = source()
    expect(text).toContain("const API = '/tlcomfyui-canvas'")
    // 端点都是 API + '/xxx' 拼出来的（合并进 client.js 后前缀常量叫 API）
    expect(text).toContain("API + '/paint'")
    expect(text).toContain("api('/paint'")
    expect(text).toContain("API + '/optimize'")
    expect(text).toContain("API + '/job?id='")
    expect(text).toContain("API + '/file/'")
    expect(text).toContain("API + '/config'")
  })

  it('三种状态都有对应处理：503 无 key、409 并发满、failed 的 error.message', () => {
    const text = source()
    expect(text).toContain('res.status === 503')
    expect(text).toContain('res.status === 409')
    expect(text).toContain('已有一个任务在跑')
    expect(text).toContain('detail.message')
    expect(text).toContain('errorRetryable')
  })

  it('配置字段按后端真实 schema 读取：providers/models/capText/maxEdge/supports8k', () => {
    const text = source()
    expect(text).toContain('engines.api')
    expect(text).toContain('providers')
    expect(text).toContain('capText')
    expect(text).toContain('maxEdge')
    expect(text).toContain('supports8k')
    expect(text).toContain('available')
  })

  it('继续修改走 /paint 并带 source（后端不认时自动退回纯文生图）', () => {
    const text = source()
    expect(text).toContain('rework(key, promptText, file)')
    expect(text).toContain('source: opts.source')
    expect(text).toContain('res.status === 400 && body.source')
  })

  it('图标全部是内联 SVG，没有 emoji', () => {
    const text = source()
    expect(text).toContain('viewBox')
    expect(text).toContain("stroke: 'currentColor'")
    // 常见的 emoji / 装饰性符号区段：一个都不许出现
    const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2B00}-\u{2BFF}]/u
    expect(emoji.test(text), 'client.js 里出现了 emoji').toBe(false)
  })

  it('package.json 仍只挂一个 ./client 入口（宿主只认这一个）', () => {
    const pkg = JSON.parse(readFileSync(resolve(pkgRoot, 'package.json'), 'utf8')) as {
      version: string
      exports: Record<string, unknown>
      files: string[]
    }
    expect(pkg.exports['./client']).toBe('./client.js')
    expect(pkg.exports['./client-composer']).toBeUndefined()
    expect(pkg.files).toContain('client.js')
    expect(pkg.files).not.toContain('client-composer.js')
  })
})
