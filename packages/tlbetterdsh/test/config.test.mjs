/**
 * tlbetterdsh 纯函数测试
 *
 * client.js 是浏览器侧模块（靠 window.__ModuleLoader__ 自注册），所以这里造一个
 * 最小的加载器 + react/react-dom 桩，把 factory 跑起来，直接测 __internals 里的
 * 配置解析、合并、重排逻辑。跑法：`pnpm --filter dsh-plugin-tlbetterdsh test`
 * （等价于 `node --test test/config.test.mjs`）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

/* ---------- 宿主桩 ---------- */

const reactStub = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  Component: class Component {
    constructor(props) {
      this.props = props || {}
    }
  },
  Fragment: Symbol('react.fragment'),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useLayoutEffect: () => {},
  useMemo: (factory) => factory(),
  useRef: (value) => ({ current: value }),
  useCallback: (fn) => fn,
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
}

const reactDomStub = { createPortal: (node) => node }

const store = new Map()
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
}

let captured = null
globalThis.window = {
  __ModuleLoader__: {
    load: (definition) => {
      captured = definition
    },
  },
}

const clientPath = path.resolve(import.meta.dirname, '..', 'client.js')
await import(pathToFileURL(clientPath).href)

assert.ok(captured, 'client.js 应当通过 __ModuleLoader__.load 自注册')
assert.equal(captured.id, 'dsh-plugin-tlbetterdsh')

const plugin = captured.factory((name) => {
  if (name === 'react') return reactStub
  if (name === 'react-dom') return reactDomStub
  throw new Error('unexpected require: ' + name)
})

const api = plugin.__internals
assert.ok(api, 'factory 应当导出 __internals')
assert.deepEqual(plugin.inject, ['slots'])

/* ---------- parseConfig / serializeConfig ---------- */

test('parseConfig：坏数据一律返回 null（走默认值）', () => {
  assert.equal(api.parseConfig(null), null)
  assert.equal(api.parseConfig(''), null)
  assert.equal(api.parseConfig('{'), null)
  assert.equal(api.parseConfig('[]'), null)
  assert.equal(api.parseConfig('{"items":[]}'), null)
  assert.equal(api.parseConfig({ items: [{ noId: true }] }), null)
})

test('parseConfig：按 order 升序、丢自身 id 与重复 id', () => {
  const parsed = api.parseConfig(JSON.stringify({
    version: 1,
    items: [
      { id: 'ssh', isCollapsed: true, order: 20 },
      { id: 'plugins', isCollapsed: false, order: 0 },
      { id: 'plugins', isCollapsed: true, order: 5 },
      { id: 'tlbetterdsh', isCollapsed: true, order: 1 },
    ],
  }))
  assert.deepEqual(parsed.items.map((item) => item.id), ['plugins', 'ssh'])
  assert.equal(parsed.items[0].isCollapsed, false)
  assert.equal(parsed.items[1].isCollapsed, true)
})

test('serializeConfig：order 等于下标，且能被 parseConfig 读回', () => {
  const items = [
    { id: 'plugins', isCollapsed: false },
    { id: 'ssh', isCollapsed: true },
  ]
  const payload = api.serializeConfig(items)
  const raw = JSON.parse(payload)
  assert.equal(raw.version, api.CONFIG_VERSION)
  assert.deepEqual(raw.items.map((item) => item.order), [0, 1])
  assert.deepEqual(api.parseConfig(payload).items.map((item) => item.id), ['plugins', 'ssh'])
})

/* ---------- mergeItems ---------- */

const discovered = [
  { id: 'plugins', label: '插件', order: 0 },
  { id: 'ssh', label: 'SSH', order: 40 },
  { id: 'task-board', label: '任务看板', order: 20 },
]

test('mergeItems：无保存配置时按宿主 order 排，并套用默认折叠集合', () => {
  const merged = api.mergeItems(discovered, [], ['ssh'])
  assert.deepEqual(merged.map((item) => item.id), ['plugins', 'task-board', 'ssh'])
  assert.deepEqual(merged.map((item) => item.isCollapsed), [false, false, true])
  assert.deepEqual(merged.map((item) => item.order), [0, 1, 2])
})

test('mergeItems：保存顺序优先，新条目追加，已消失条目剪掉', () => {
  const stored = [
    { id: 'ssh', isCollapsed: true, order: 0 },
    { id: 'gone', isCollapsed: true, order: 1 },
    { id: 'plugins', isCollapsed: false, order: 2 },
  ]
  const merged = api.mergeItems(discovered, stored, [])
  assert.deepEqual(merged.map((item) => item.id), ['ssh', 'plugins', 'task-board'])
  assert.deepEqual(merged.map((item) => item.isCollapsed), [true, false, false])
})

test('mergeItems：保留 label/entry，且默认全部常驻', () => {
  const merged = api.mergeItems(discovered, [], [])
  assert.deepEqual(merged.map((item) => item.label), ['插件', '任务看板', 'SSH'])
  assert.equal(merged.every((item) => item.isCollapsed === false), true)
})

test('mergeItems：frontIds 只把「首次被认领」的条目提到队首', () => {
  const withExt = api.mergeItems(
    [{ id: 'ext:记忆看板', label: '记忆看板', order: 0, foreign: true }].concat(discovered),
    [],
    [],
    ['ext:记忆看板'],
  )
  assert.deepEqual(withExt.map((item) => item.id), ['ext:记忆看板', 'plugins', 'task-board', 'ssh'])

  // 已经被用户排过的条目即便在 frontIds 里也留在原位
  const kept = api.mergeItems(discovered, [
    { id: 'task-board', isCollapsed: false, order: 0 },
    { id: 'ssh', isCollapsed: true, order: 1 },
  ], [], ['ssh'])
  assert.deepEqual(kept.map((item) => item.id), ['task-board', 'ssh', 'plugins'])
  assert.deepEqual(kept.map((item) => item.isCollapsed), [false, true, false])
})

/* ---------- moveWithin / reorderVisible ---------- */

test('moveWithin：越界收敛、缺失 id 原样返回', () => {
  assert.deepEqual(api.moveWithin(['a', 'b', 'c'], 'a', 2), ['b', 'c', 'a'])
  assert.deepEqual(api.moveWithin(['a', 'b', 'c'], 'c', -5), ['c', 'a', 'b'])
  assert.deepEqual(api.moveWithin(['a', 'b', 'c'], 'c', 99), ['a', 'b', 'c'])
  assert.deepEqual(api.moveWithin(['a', 'b'], 'zz', 0), ['a', 'b'])
})

test('reorderVisible：抽屉内拖动不会打乱常驻项的穿插位置', () => {
  const full = [
    { id: 'a', isCollapsed: false },
    { id: 'b', isCollapsed: true },
    { id: 'c', isCollapsed: false },
    { id: 'd', isCollapsed: true },
  ]
  const visible = ['b', 'd']
  const next = api.moveWithin(visible, 'd', 0)
  const merged = api.reorderVisible(full, visible, next)
  assert.deepEqual(merged.map((item) => item.id), ['a', 'd', 'c', 'b'])
  assert.deepEqual(merged.map((item) => item.order), [0, 1, 2, 3])
  // 常驻项仍在原位（槽位 0 与 2）
  assert.equal(merged[0].id, 'a')
  assert.equal(merged[2].id, 'c')
})

test('reorderVisible：空子集不改变原数组', () => {
  const full = [{ id: 'a' }, { id: 'b' }]
  assert.deepEqual(api.reorderVisible(full, [], []).map((item) => item.id), ['a', 'b'])
})

test('renumber：order 归一为下标', () => {
  const out = api.renumber([{ id: 'a', order: 9 }, { id: 'b', order: 3 }])
  assert.deepEqual(out.map((item) => item.order), [0, 1])
})

/* ---------- 持久化 ---------- */

test('writeStoredConfig / readStoredConfig：走 localStorage 并幂等读回', () => {
  store.clear()
  const items = [
    { id: 'plugins', isCollapsed: false },
    { id: 'ssh', isCollapsed: true },
  ]
  assert.equal(api.writeStoredConfig(items), true)
  const read = api.readStoredConfig()
  assert.deepEqual(read.items.map((item) => [item.id, item.isCollapsed]), [['plugins', false], ['ssh', true]])
  assert.equal(store.get(api.STORAGE_KEY).startsWith('{'), true)
})

/* ---------- 杂项 ---------- */

test('resolveLabel：thunk/字符串/兜底表三种来源', () => {
  assert.equal(api.resolveLabel('ssh', () => 'SSH 终端'), 'SSH 终端')
  assert.equal(api.resolveLabel('ssh', '   '), 'SSH')
  assert.equal(api.resolveLabel('memory_board', undefined), '记忆看板')
  assert.equal(api.resolveLabel('unknown-thing', () => { throw new Error('boom') }), 'unknown-thing')
})

test('iconNameFor：已知 id 映射到内置图标，未知 id 用圆点兜底', () => {
  assert.equal(api.iconNameFor('ssh'), 'terminal')
  assert.equal(api.iconNameFor('canvas'), 'image')
  assert.equal(api.iconNameFor('whatever'), 'dot')
})

/* ---------- 刷新按钮 ---------- */

test('刷新按钮是保留 id：不进配置，也就不参与排序与持久化', () => {
  assert.equal(api.REFRESH_ID, 'tlbd:refresh')
  assert.equal(api.REFRESH_LABEL, '刷新')
  const parsed = api.parseConfig({
    items: [
      { id: api.REFRESH_ID, order: 0, isCollapsed: true },
      { id: api.SELF_ID, order: 1 },
      { id: 'plugins', order: 2 },
    ],
  })
  assert.deepEqual(parsed.items.map((item) => item.id), ['plugins'])
  // 合并时即便宿主把保留 id 塞进发现列表，也会被剔除
  const merged = api.mergeItems(
    [{ id: api.REFRESH_ID, label: '刷新', order: 0 }, { id: 'ssh', label: 'SSH', order: 1 }],
    [],
    [],
  )
  assert.deepEqual(merged.map((item) => item.id), ['ssh'])
})

test('requestReload：每次调用触发一次，异常不外抛，可复位实现', () => {
  let calls = 0
  api.setReloadImpl(() => {
    calls += 1
  })
  api.requestReload()
  api.requestReload()
  assert.equal(calls, 2)

  api.setReloadImpl(() => {
    throw new Error('boom')
  })
  assert.doesNotThrow(() => api.requestReload())

  // 传非法值应回落到默认实现（不执行任何自定义动作）
  api.setReloadImpl(null)
  assert.equal(typeof api.defaultReload, 'function')
})

/* ---------------------------------------------------------------- *
 * 工作区折叠：时间归一 / 配置解析 / 折叠集合 / 隐藏规则
 * ---------------------------------------------------------------- */

const DAY = 86400000
const NOW = Date.parse('2026-11-12T08:00:00.000Z')
const wsItems = [
  // 今天动过
  { id: 'ws-fresh', path: 'D:/Code/fresh', createdAt: '2026-11-11T02:00:00.000Z', updatedAt: '2026-11-12T06:00:00.000Z', sessionIds: ['s-fresh'] },
  // 10 天前动过（该自动折叠）
  { id: 'ws-old', path: 'D:/Code/old', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-11-02T06:00:00.000Z', sessionIds: ['s-old'] },
  // 父目录 + 子目录
  { id: 'ws-parent', path: 'D:/Code/mono', createdAt: '2026-11-12T00:00:00.000Z', updatedAt: '2026-11-12T05:00:00.000Z', sessionIds: ['s-parent'] },
  { id: 'ws-child', path: 'D:/Code/mono/pkg', createdAt: '2026-11-12T00:00:00.000Z', updatedAt: '2026-11-12T05:00:00.000Z', sessionIds: ['s-child'] },
  // 时间完全未知
  { id: 'ws-unknown', path: 'D:/Code/unknown', createdAt: null, updatedAt: null, sessionIds: [] },
]
const wsById = {
  's-fresh': { updatedAt: '2026-11-12T06:00:00.000Z' },
  's-old': { updatedAt: '2026-11-01T06:00:00.000Z' },
  's-parent': { updatedAt: '2026-11-12T05:00:00.000Z' },
  's-child': { updatedAt: '2026-11-12T05:00:00.000Z' },
}

test('toMs：秒 / 毫秒 / ISO 串 / 认不出的一律归一', () => {
  assert.equal(api.toMs(1700000000), 1700000000000) // 秒 → 毫秒
  assert.equal(api.toMs(1700000000000), 1700000000000) // 已是毫秒
  assert.equal(api.toMs('2026-11-12T08:00:00.000Z'), NOW)
  assert.equal(api.toMs(null), 0)
  assert.equal(api.toMs('not-a-date'), 0)
})

test('parseWsConfig / serializeWsConfig：坏数据回落默认，值域收口，可回读', () => {
  const fallback = api.parseWsConfig(null)
  assert.deepEqual(fallback, { version: 1, auto: true, days: 5, folds: {} })

  const parsed = api.parseWsConfig('{"auto":false,"days":999,"folds":{"a":"fold","b":"keep","c":"oops"}}')
  assert.equal(parsed.auto, false)
  assert.equal(parsed.days, 365) // 上限
  assert.deepEqual(parsed.folds, { a: 'fold', b: 'keep' }) // 非法值被丢掉

  assert.equal(api.parseWsConfig({ days: 0 }).days, 5) // 下限回落默认
  assert.equal(api.parseWsConfig('{ broken json').days, 5)

  const round = api.parseWsConfig(api.serializeWsConfig({ auto: false, days: 7, folds: { 'ws-old': 'keep' } }))
  assert.equal(round.auto, false)
  assert.equal(round.days, 7)
  assert.deepEqual(round.folds, { 'ws-old': 'keep' })
})

test('wsFreshness：取工作区字段与会话 updatedAt 的最大值', () => {
  const map = api.wsFreshness(wsItems, wsById)
  assert.equal(map.get('ws-fresh'), Date.parse('2026-11-12T06:00:00.000Z'))
  assert.equal(map.get('ws-old'), Date.parse('2026-11-02T06:00:00.000Z')) // 工作区比会话新
  assert.equal(map.get('ws-unknown'), 0)
})

test('wsWithDescendants：折叠父目录带走子工作区，不误伤兄弟', () => {
  const set = api.wsWithDescendants(['ws-parent'], wsItems)
  assert.ok(set.has('ws-parent'))
  assert.ok(set.has('ws-child'))
  assert.ok(!set.has('ws-old'))
  assert.equal(api.wsWithDescendants([], wsItems).size, 0)
})

test('wsFoldSet：手动 fold > 手动 keep > 自动 5 天', () => {
  const cfg = { version: 1, auto: true, days: 5, folds: { 'ws-fresh': 'fold', 'ws-old': 'keep' } }
  const set = api.wsFoldSet(wsItems, wsById, cfg, NOW)
  assert.ok(set.has('ws-fresh'), '手动折叠即使今天动过也要折')
  assert.ok(!set.has('ws-old'), '手动常驻要压过自动判定')
  assert.ok(!set.has('ws-unknown'), '时间未知不折，宁可不折也不误折')

  const autoOnly = api.wsFoldSet(wsItems, wsById, { version: 1, auto: true, days: 5, folds: {} }, NOW)
  assert.ok(autoOnly.has('ws-old'), '超过 5 天没动 → 自动折叠')
  assert.ok(!autoOnly.has('ws-fresh'), '今天动过的不折')

  const off = api.wsFoldSet(wsItems, wsById, { version: 1, auto: false, days: 5, folds: {} }, NOW)
  assert.equal(off.size, 0, '关掉自动就只剩手动标记')
})

test('wsHideCss：一个折叠项连带隐藏工作区行、更多行与它名下所有会话行', () => {
  const css = api.wsHideCss(new Set(['ws-old']), wsItems)
  assert.ok(css.includes('[data-row-key="workspace:ws-old"]'))
  assert.ok(css.includes('[data-row-key="overflow:ws-old"]'))
  assert.ok(css.includes('[data-row-key="session:s-old"]'))
  assert.ok(css.endsWith('{display:none!important}'))
  assert.equal(api.wsHideCss(new Set(), wsItems), '')
})

test('wsAgeLabel：今天 / N 天前 / N 个月前 / 未知', () => {
  assert.equal(api.wsAgeLabel(0, NOW), '未知')
  assert.equal(api.wsAgeLabel(NOW - 3600 * 1000, NOW), '今天')
  assert.equal(api.wsAgeLabel(NOW - DAY, NOW), '1 天前')
  assert.equal(api.wsAgeLabel(NOW - 3 * DAY, NOW), '3 天前')
  assert.equal(api.wsAgeLabel(NOW - 40 * DAY, NOW), '1 个月前')
})

test('工作区折叠配置走独立的 localStorage 键，不污染导航配置', () => {
  assert.equal(api.WS_STORAGE_KEY, 'tl_better_dsh_ws_config')
  assert.notEqual(api.WS_STORAGE_KEY, api.STORAGE_KEY)
  api.writeStoredWsConfig({ auto: false, days: 9, folds: { 'ws-old': 'keep' } })
  const back = api.readStoredWsConfig()
  assert.equal(back.auto, false)
  assert.equal(back.days, 9)
  assert.deepEqual(back.folds, { 'ws-old': 'keep' })
})
