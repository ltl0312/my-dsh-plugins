// 画布面板 render 路径的「自由变量」闸门。
//
// 起因（0.18.0 → 0.18.1）：引擎行提示里引用了 apiTargetSize 内部的局部变量 tier，
// 渲染时抛 ReferenceError，React 直接把整块面板卸载 —— 用户看到的是「点开 API，界面消失」。
// 这个错误 node --check 查不出来（语法合法），只有作用域分析能查。所以每次跑测试都用
// tsc 的 checkJs 对 client.js 做一次作用域检查，只允许出现「宿主全局没声明」这类 TS2339。

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')

// 用 node 的解析器找 tsc（pnpm workspace 会把它提到根 node_modules）；
// 找不到就直接炸，绝不允许「空输出 = 通过」的假绿。
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
if (!existsSync(tsc)) throw new Error(`找不到 tsc：${tsc}`)

const runCheckJs = (target: string): string => {
  try {
    return execFileSync(
      process.execPath,
      [
        tsc,
        target,
        '--allowJs',
        '--checkJs',
        '--noEmit',
        '--target',
        'es2022',
        '--module',
        'esnext',
        '--moduleResolution',
        'bundler',
      ],
      { cwd: pkgRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string }
    return `${failure.stdout ?? ''}${failure.stderr ?? ''}`
  }
}

// 只挡「名字根本没声明」，不挡 DOM lib 缺项（__ModuleLoader__、showSaveFilePicker 之类宿主注入）
const SCOPE_CODES = ['TS2304', 'TS2552', 'TS2448', 'TS2454']

describe('client.js 作用域', () => {
  it('render 路径里没有未声明的标识符（TS2304/2552/2448/2454）', () => {
    const output = runCheckJs('client.js')
    const hits = output
      .split('\n')
      .filter((line) => SCOPE_CODES.some((code) => line.includes(code)))
    expect(hits, `client.js 出现未声明标识符：\n${hits.join('\n')}`).toEqual([])
  }, 60_000)
})
