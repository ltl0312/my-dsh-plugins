// tools/settings-hub-smoke.mjs
//
// 跨包集成冒烟：**真的把 7 个客户端 bundle 装进一个假宿主里跑一遍**。
//
// 要证明的事（tsc 与单包 smoke 都看不出来）：
//   ① hub（dsh-plugin-tlsettings）不在装时，6 个插件各自照旧注册 settings.section
//      —— 单独安装不退化；
//   ② hub 一挂载，那 6 条栏目被逐个卸掉，左栏只剩 1 条 `tlsettings`；
//   ③ hub 里确实是 6 个页签，顺序沿用原 order；
//   ④ hub 卸载（卸载插件 / 热重载）后 6 条栏目自动回来。
//
// 用法：node tools/settings-hub-smoke.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
// jsdom / react 只装在各包自己的 node_modules 里，从最近的宿主包借解析根。
const hostRequire = createRequire(join(repoRoot, 'packages', 'tlnotify', 'package.json'))
const { JSDOM } = hostRequire('jsdom')
const React = hostRequire('react')
const ReactDOMClient = hostRequire('react-dom/client')
const act = typeof React.act === 'function' ? React.act : hostRequire('react-dom/test-utils').act

/** 参与合流的 7 个 client bundle（6 个消费方 + 1 个 hub）。 */
const BUNDLES = [
  { id: 'dsh-plugin-tlmemory', path: join(repoRoot, 'packages', 'tlmemory', 'web', 'client.js') },
  { id: 'dsh-plugin-tlsearch', path: join(repoRoot, 'packages', 'tlsearch', 'web', 'client.js') },
  { id: 'dsh-plugin-tlembed', path: join(repoRoot, 'packages', 'tlembed', 'web', 'client.js') },
  { id: 'dsh-plugin-tlnotify', path: join(repoRoot, 'packages', 'tlnotify', 'web', 'client.js') },
  { id: 'dsh-plugin-tlcost', path: join(repoRoot, 'packages', 'tlcost', 'web', 'client.js') },
  { id: 'dsh-plugin-tlrp', path: join(repoRoot, 'packages', 'tlrp', 'client.js') },
  { id: 'dsh-plugin-tlsettings', path: join(repoRoot, 'packages', 'tlsettings', 'web', 'client.js') },
]

// 顺序 = 原 order 升序；order 相同时按 id 字典序（tlcost 与 tlembed 都是 32）。
const EXPECTED_TABS = ['tlmemory', 'tlsearch', 'tlcost', 'tlembed', 'tlrp', 'tlnotify']

const failures = []
function check(name, fn) {
  try {
    fn()
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.error(`  FAIL ${name}\n       ${error?.message ?? error}`)
  }
}

// ── 假宿主环境 ───────────────────────────────────────────────────────────────
const dom = new JSDOM('<!doctype html><html lang="zh"><head></head><body></body></html>', {
  pretendToBeVisual: true,
  runScripts: 'outside-only',
})
const { window } = dom
for (const [name, value] of Object.entries({
  window,
  document: window.document,
  navigator: window.navigator,
  MutationObserver: window.MutationObserver,
  HTMLElement: window.HTMLElement,
  Node: window.Node,
  Event: window.Event,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  Object.defineProperty(globalThis, name, { value, writable: true, configurable: true })
}

/** 装一次 bundle，返回它导出的 `{ apply, inject }`。 */
function loadBundle(entry) {
  const code = readFileSync(entry.path, 'utf8')
  let exported = null
  const loader = {
    load(spec) {
      assert.equal(spec.id, entry.id, `${entry.path} 的 loader id 与包名不一致`)
      const factory = spec.factory
      exported = factory((name) => hostRequire(name))
    },
  }
  Object.defineProperty(globalThis, 'window', {
    value: Object.assign(window, { __ModuleLoader__: loader }),
    writable: true,
    configurable: true,
  })
  // 两个宿主入口都按 IIFE 执行，直接跑文本即可拿到 load() 调用。
  new Function('window', 'document', 'React', code)(window, window.document, React)
  assert.ok(exported, `${entry.id} 的 factory 没有返回导出对象`)
  return exported
}

/**
 * 一个只记录 `settings.section` 的假宿主。
 * `inject(name, cb)` 立刻执行 cb（等价宿主「槽位已声明」的路径），
 * `register` 记一条并把 off 交回去 —— off 被调用就等于栏目被卸载。
 */
function createHost() {
  const sections = []
  const offs = []
  const localeDict = new Map()
  /** ctx.effect 登记的回收函数（等价宿主卸载该插件时逐个调用）。 */
  const effects = []
  const slots = {
    inject(_name, callback) {
      return callback()
    },
    register(options, component) {
      const row = { options, component, alive: true }
      sections.push(row)
      const off = () => {
        row.alive = false
        const index = offs.indexOf(off)
        if (index >= 0) offs.splice(index, 1)
      }
      offs.push(off)
      return off
    },
  }
  const locale = {
    register(ns, dicts) {
      localeDict.set(ns, dicts)
      return () => localeDict.delete(ns)
    },
    bind(ns) {
      return (key) => {
        const dicts = localeDict.get(ns)
        const zh = dicts?.zh ?? dicts
        return typeof zh?.[key] === 'string' ? zh[key] : `${ns}.${key}`
      }
    },
  }
  const remote = {
    settings: {
      describe: () => ({ namespaces: {}, revision: 0, values: {} }),
      mutate: () => ({ ok: true, revision: 1 }),
      update: () => ({ ok: true, revision: 1 }),
    },
    $on: () => () => {},
  }
  const ctx = {
    slots,
    locale,
    remote,
    effect(fn) {
      const off = fn()
      if (typeof off === 'function') effects.push(off)
      return typeof off === 'function' ? off : () => {}
    },
    get() {
      return undefined
    },
    on() {
      return () => {}
    },
    emit() {},
    logger: { warn() {}, info() {}, debug() {} },
  }
  return {
    ctx,
    sections,
    liveSections: () => sections.filter((row) => row.alive),
    liveSectionIds: () => sections.filter((row) => row.alive).map((row) => row.options?.id),
    /** 取走已登记的 effect 回收器（等价宿主卸载对应的那个插件）。 */
    takeEffects() {
      return effects.splice(0)
    },
    disposeAll() {
      for (const off of [...offs]) off()
    },
  }
}

/** 每一轮都用一份干净的注册表：全局键是跨 bundle 的共享载体。 */
function resetRegistry() {
  delete globalThis.__DSH_TL_SETTINGS_TABS__
}

function applyBundle(exports, ctx) {
  return exports.apply?.(ctx)
}

// ── ① 单独安装：6 个插件各自注册自己的栏目 ───────────────────────────────────
resetRegistry()
{
  const host = createHost()
  const teardowns = []
  for (const entry of BUNDLES) {
    if (entry.id === 'dsh-plugin-tlsettings') continue
    const exports = loadBundle(entry)
    host.ctx.effect = host.ctx.effect
    teardowns.push(applyBundle(exports, host.ctx))
  }
  check('无 hub 时 6 个插件各自注册 settings.section', () => {
    const ids = host.liveSectionIds().sort()
    assert.deepEqual(ids, [...EXPECTED_TABS].sort(), `实际：${JSON.stringify(ids)}`)
  })
  host.disposeAll()
  for (const off of teardowns) if (typeof off === 'function') off()
}

// ── ② hub 先装：左栏只有 1 条，且 6 个页签齐全 ───────────────────────────────
resetRegistry()
{
  const host = createHost()
  const hubExports = loadBundle(BUNDLES.at(-1))
  applyBundle(hubExports, host.ctx)
  // hub 自己登记的 effect 回收器 = 「卸载 hub 插件」时宿主会调的那几个。
  const hubEffects = host.takeEffects()
  for (const entry of BUNDLES) {
    if (entry.id === 'dsh-plugin-tlsettings') continue
    applyBundle(loadBundle(entry), host.ctx)
  }

  check('hub 在装时左栏只剩 1 条 settings.section', () => {
    assert.deepEqual(host.liveSectionIds(), ['tlsettings'])
  })
  check('hub 收齐 6 个页签且顺序沿用原 order', () => {
    const tabs = globalThis.__DSH_TL_SETTINGS_TABS__.getSnapshot()
    assert.deepEqual(
      tabs.map((tab) => tab.id),
      EXPECTED_TABS,
      `实际：${JSON.stringify(tabs.map((tab) => tab.id))}`,
    )
  })
  check('hub 页签的 label 是可调用 thunk', () => {
    const tabs = globalThis.__DSH_TL_SETTINGS_TABS__.getSnapshot()
    for (const tab of tabs) assert.equal(typeof tab.label(), 'string')
  })

  // ── ③ 真的把 hub 渲染出来：tablist 里应有 6 个 tab ─────────────────────────
  const container = window.document.createElement('div')
  window.document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  check('hub 渲染出 6 个 role=tab 的页签', () => {
    act(() => {
      root.render(React.createElement(host.liveSections()[0].component, { close() {} }))
    })
    const tabs = container.querySelectorAll('[role="tab"]')
    assert.equal(tabs.length, 6, `实际 ${tabs.length} 个`)
    const selected = container.querySelectorAll('[role="tab"][aria-selected="true"]')
    assert.equal(selected.length, 1, '必须恰好一个页签处于选中态')
    assert.equal(container.querySelectorAll('[role="tabpanel"]').length, 1)
  })

  // ── ④ hub 卸载：6 条栏目自动回来 ───────────────────────────────────────────
  check('hub 卸载后 6 条栏目自动恢复', () => {
    for (const off of hubEffects) off()
    assert.deepEqual(host.liveSectionIds().sort(), [...EXPECTED_TABS].sort())
  })

  act(() => root.unmount())
  host.disposeAll()
}

// ── ⑤ 桌面宿主侧的真实形态：先跑消费方，再跑 hub（bundles 顺序不固定）───────
resetRegistry()
{
  const host = createHost()
  for (const entry of BUNDLES) {
    if (entry.id === 'dsh-plugin-tlsettings') continue
    applyBundle(loadBundle(entry), host.ctx)
  }
  const before = host.liveSectionIds().length
  applyBundle(loadBundle(BUNDLES.at(-1)), host.ctx)
  check('消费方先装、hub 后装：旧栏目被摘掉只剩 hub 一条', () => {
    assert.equal(before, 6, `先装了 ${before} 条`)
    assert.deepEqual(host.liveSectionIds(), ['tlsettings'])
  })
  check('后装的 hub 同样拿到 6 个页签', () => {
    const tabs = globalThis.__DSH_TL_SETTINGS_TABS__.getSnapshot()
    assert.deepEqual(tabs.map((tab) => tab.id), EXPECTED_TABS)
  })
  host.disposeAll()
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────
if (failures.length > 0) {
  console.error(`\n${failures.length} 项失败`)
  for (const item of failures) console.error(` - ${item.name}: ${item.error?.stack ?? item.error}`)
  process.exit(1)
}
// jsdom 的 window/timer 会让事件循环常驻，跑完必须显式收尾。
process.stdout.write('\nSETTINGS_HUB_OK\n', () => process.exit(0))
