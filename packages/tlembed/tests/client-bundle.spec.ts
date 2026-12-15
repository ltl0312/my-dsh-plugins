// packages/tlembed/tests/client-bundle.spec.ts
//
// T6 的一半验收：`web/client.js` 必须在**没有任何 DSH 运行时**的情况下也能被
// `window.__ModuleLoader__.load({ id, factory })` 接住，并且 factory 返回的导出里
// 有 `apply` 和 `inject`。
//
// 为什么这条能替代「打开设置页看一眼」的一半：宿主加载客户端插件的唯一协议就是
// 这个 load 调用，id 写错、factory 返回空、产物里混进 node: 内置模块，都会在这里红。
// 真正「GUI 里能看见这一栏」还需要把包装进 profile 并整进程重启 DSH，
// 那一步不属于自动化测试能覆盖的范围（见 README）。
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BUNDLE = path.resolve(HERE, '../web/client.js')
const PACKAGE_NAME = 'dsh-plugin-tlembed'

// react 是 external：宿主通过 ModuleLoader 的 require 注入。这里给一个「什么都能调」的
// 壳，够 factory 完成模块初始化（它不会在模块作用域调用 hook）。
const reactStub: unknown = new Proxy(
  {},
  {
    get: (_target, key) => {
      if (key === 'default') return reactStub
      if (key === 'createElement') return () => ({})
      if (key === 'Fragment') return 'fragment'
      return (..._args: unknown[]) => undefined
    },
  },
)

describe.skipIf(!existsSync(BUNDLE))('客户端产物契约', () => {
  it('用 __ModuleLoader__.load 注册自己的包名，并导出 apply / inject', () => {
    const code = readFileSync(BUNDLE, 'utf8')
    const loaded: Array<{ id: string; factory: (require: (name: string) => unknown) => Record<string, unknown> }> = []
    const fakeWindow = {
      __ModuleLoader__: {
        load: (mod: (typeof loaded)[number]) => {
          loaded.push(mod)
        },
      },
      document: { documentElement: { classList: { contains: () => false } } },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      MutationObserver: class {
        observe(): void {}
        disconnect(): void {}
      },
    }

    // 产物是 iife + 一层 window.__ModuleLoader__.load 包装，必须用 window 作为作用域执行
    new Function('window', 'document', 'MutationObserver', code)(fakeWindow, fakeWindow.document, fakeWindow.MutationObserver)

    expect(loaded).toHaveLength(1)
    expect(loaded[0].id).toBe(PACKAGE_NAME)

    const exported = loaded[0].factory(() => reactStub)
    expect(typeof exported.apply).toBe('function')
    expect(exported.inject).toEqual(['slots', 'locale', 'remote', 'remote.settings'])
  })

  it('产物里不许出现 node: 内置模块的 require', () => {
    const code = readFileSync(BUNDLE, 'utf8')
    for (const builtin of ['node:fs', 'node:path', 'node:module', 'node:process', 'node:os']) {
      expect(code.includes(`require("${builtin}")`)).toBe(false)
      expect(code.includes(`require('${builtin}')`)).toBe(false)
    }
  })
})
