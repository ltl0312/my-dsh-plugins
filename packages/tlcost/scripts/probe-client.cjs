// scripts/probe-client.cjs
//
// 客户端产物自检（`pnpm --filter dsh-plugin-tlcost run probe:client`）。
//
// 宿主里「面板打不开」只有两种死法：bundle 没按 __ModuleLoader__ 契约注册，或者
// apply 在装配期抛错把整页带崩。这里用一个假 ctx 把它们逐个钉死，包括右栏那套
// 两段式注册（类型 + 卡体），以及「槽还没声明时 register 会抛」这种真实情况。
//
// 组件是函数组件，这里没有渲染器：把 hooks 换成同步空实现，再把元素树展开到
// 宿主组件为止，就够检查「标题是什么、按钮点了会调谁」。

const { readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')

const pkgRoot = resolve(__dirname, '..')
const pkgName = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).name
const code = readFileSync(join(pkgRoot, 'web', 'client.js'), 'utf8')

const failures = []
const pass = (line) => console.log(`  ok  ${line}`)
const fail = (line) => {
  failures.push(line)
  console.log(`  FAIL ${line}`)
}

// ── 1. bundle 契约 ─────────────────────────────────────────────────────────
if (!code.includes('__ModuleLoader__.load')) fail('bundle 没有走 __ModuleLoader__.load')
else pass('产物按 __ModuleLoader__.load 注册')

if (!code.includes(JSON.stringify(pkgName))) fail(`bundle 里没有包名 ${pkgName}，宿主会报 loaded without registering`)
else pass(`注册 id = ${pkgName}`)

if (/require\(["']node:/.test(code)) fail('bundle 里出现了 require("node:…")，浏览器里会炸')
else pass('没有 Node 内置模块')

// esbuild 会把非 ASCII 转成 unicode 转义（十六进制大小写不定）：先把产物还原成字符再匹配
const BACKSLASH = String.fromCharCode(92)
const UNICODE_ESCAPE = new RegExp(BACKSLASH + BACKSLASH + 'u([0-9a-fA-F]{4})', 'g')
const decodedCode = code.replace(UNICODE_ESCAPE, (_match, hex) => String.fromCharCode(parseInt(hex, 16)))
function bundleContains(marker) {
  return decodedCode.includes(marker)
}

// ── 2. 假宿主 ──────────────────────────────────────────────────────────────
const React = require('react')
React.useState = (init) => [typeof init === 'function' ? init() : init, () => {}]
React.useEffect = () => {}
React.useLayoutEffect = () => {}
React.useMemo = (factory) => factory()
React.useCallback = (callback) => callback
React.useRef = (value) => ({ current: value })
// 面板会去 127.0.0.1:4893 拉数据：这里不让它真的发请求，停在 loading 态
global.fetch = () => new Promise(() => {})

let exported = null
const factoryCalls = []
global.window = {
  __ModuleLoader__: {
    load(entry) {
      factoryCalls.push(entry.id)
      exported = entry.factory((name) => {
        if (name === 'react') return React
        throw new Error(`bundle 请求了未声明为 external 的模块：${name}`)
      })
    },
  },
}

// eslint-disable-next-line no-eval
eval(code)

if (exported === null) {
  console.error('[probe-client] bundle 没有调用 __ModuleLoader__.load')
  process.exit(1)
}
if (factoryCalls[0] !== pkgName) fail(`注册 id 应为 ${pkgName}，实际 ${factoryCalls[0]}`)
else pass('factory 返回了模块导出')

const { apply, inject } = exported
if (typeof apply !== 'function') fail('缺少 apply')
if (!Array.isArray(inject)) fail('缺少 inject 数组')
else pass(`inject = ${inject.join(',')}`)

function makeContext(options = {}) {
  const slots = []
  const tabs = []
  const opened = []
  const registeredKinds = new Set(options.declared ?? [])
  const ctx = {
    slots: {
      inject(name, callback) {
        if (registeredKinds.has(name)) callback()
        return () => {}
      },
      register(opts, component) {
        if (!registeredKinds.has(opts.name)) throw new Error(`slot "${opts.name}" is not declared`)
        slots.push({ ...opts, component })
        return () => {}
      },
    },
    locale: { register: () => () => {}, bind: () => (key) => key },
    get: (name) => (name === 'logger' ? { info() {}, warn() {}, error() {} } : undefined),
    effect: (factory) => {
      factory()
      return () => {}
    },
  }
  if (options.withRightbar !== false) {
    ctx.sidebarRightTabs = {
      register(definition) {
        tabs.push(definition)
        return () => {}
      },
    }
    ctx.sidebarRight = {
      openTab(kind) {
        opened.push(kind)
        return () => {}
      },
    }
  }
  return { ctx, slots, tabs, opened }
}

// ── 元素树展开（只展开我们自己的函数组件，宿主组件当叶子） ──────────────────
const HOST_TAGS = new Set(['div', 'span', 'button', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'ul', 'li', 'b', 'code'])

function expand(node, depth = 0) {
  if (node === null || node === undefined || depth > 60) return null
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((child) => expand(child, depth + 1)).filter((child) => child !== null)
  if (typeof node !== 'object') return null
  const type = node.type
  const props = node.props ?? {}
  if (typeof type === 'function') {
    if (HOST_TAGS.has(type)) return { props, children: expand(props.children, depth + 1) }
    try {
      return expand(type(props), depth + 1)
    } catch (error) {
      throw new Error(`组件渲染抛错：${error.message}`)
    }
  }
  return { props, children: expand(props.children, depth + 1) }
}

function textOf(tree) {
  if (tree === null) return ''
  if (typeof tree === 'string') return tree
  if (Array.isArray(tree)) return tree.map(textOf).join('')
  return textOf(tree.children)
}

function findClickable(tree, label) {
  if (tree === null || typeof tree === 'string') return null
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const found = findClickable(child, label)
      if (found !== null) return found
    }
    return null
  }
  if (typeof tree.props.onClick === 'function' && textOf(tree).includes(label)) return tree.props.onClick
  return findClickable(tree.children, label)
}

// ── 3. 正常装配：设置页 + 右栏类型 + 右栏卡体 ───────────────────────────────
{
  const { ctx, slots, tabs, opened } = makeContext({
    declared: ['settings.section', 'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'],
  })
  let dispose = null
  try {
    dispose = apply(ctx)
    pass('apply 正常返回 dispose')
  } catch (error) {
    fail(`apply 抛错：${error.message}`)
  }

  const section = slots.find((slot) => slot.name === 'settings.section')
  if (section === undefined) fail('没有注册 settings.section')
  else if (section.id !== 'tlcost') fail(`settings.section 的席位 id 应为 tlcost，实际 ${section.id}`)
  else pass(`注册 settings.section#${section.id}（${typeof section.label === 'function' ? section.label() : section.label}）`)

  if (section !== undefined) {
    let tree = null
    try {
      tree = expand(section.component({}))
      pass('设置页组件渲染不抛错（loading 态）')
    } catch (error) {
      fail(String(error.message))
    }
    if (tree !== null) {
      const text = textOf(tree)
      if (!text.includes('按请求输入归因')) fail(`设置页标题不是「按请求输入归因」，实际前 60 字：${text.slice(0, 60)}`)
      else pass('卡片标题 = 按请求输入归因')
      const click = findClickable(tree, '在右栏打开')
      if (click === null) fail('设置页缺少可点击的「在右栏打开」')
      else {
        pass('设置页有「在右栏打开」入口')
        click()
        if (opened.includes('tlcost')) pass(`「在右栏打开」调用 openTab(${opened[0]})`)
        else fail(`「在右栏打开」没有调用 openTab，实际 ${JSON.stringify(opened)}`)
      }
    }
  }

  const tab = tabs[0]
  if (tab === undefined) fail('右栏没有注册标签类型')
  else {
    if (tab.id !== pkgName) fail(`右栏类型 id 应为包名，实际 ${tab.id}`)
    else pass(`右栏类型 id = ${tab.id}（kind=${tab.kind}）`)
    if (tab.keepMounted !== true) fail('右栏卡应 keepMounted，切换标签不能丢状态')
    else pass('keepMounted = true')
    const title = typeof tab.title === 'function' ? tab.title() : tab.title
    if (title !== '成本归因') fail(`右栏标题应为「成本归因」，实际 ${title}`)
    else pass('右栏标题 = 成本归因')
    const guide = Array.isArray(tab.guide) ? tab.guide[0] : undefined
    if (guide === undefined) fail('右栏类型缺少 guide 入口（侧栏首页看不到它）')
    else if (guide.kind !== tab.kind) fail('guide 指向了别的 kind')
    else pass('guide 入口指向本 kind')
  }

  const panes = slots.filter((slot) => slot.name === 'sidebar.right.pane.tab')
  const pane = panes.find((slot) => slot.key === pkgName)
  if (pane === undefined) fail('右栏卡体没有注册（标签页会是空白）')
  else pass(`注册右栏卡体 key=${pane.key}`)
  if (panes.some((slot) => slot.key === 'tlcost')) pass('兼容 key=tlcost 也注册了')

  if (pane !== undefined) {
    try {
      const tree = expand(pane.component({}))
      const text = textOf(tree)
      if (!text.includes('逐会话输入成本')) fail(`右栏卡体不是逐会话拆解，实际前 60 字：${text.slice(0, 60)}`)
      else pass('右栏卡体 = 逐会话输入成本')
    } catch (error) {
      fail(String(error.message))
    }
  }

  if (typeof dispose === 'function') {
    try {
      dispose()
      pass('dispose 可调用')
    } catch (error) {
      fail(`dispose 抛错：${error.message}`)
    }
  }
}

// ── 4. 宿主没声明槽 / 没有右栏服务：apply 仍不能抛 ─────────────────────────
{
  const { ctx } = makeContext({ declared: [], withRightbar: false })
  try {
    const dispose = apply(ctx)
    if (typeof dispose === 'function') pass('槽与右栏服务都不存在时 apply 不抛错，仍返回 dispose')
    else fail('槽不存在时 apply 没有返回 dispose')
  } catch (error) {
    fail(`槽不存在时 apply 抛错（会让整页崩）：${error.message}`)
  }
}

// ── 5. 三处 UI 修补必须真的进产物 ──────────────────────────────────────────
for (const marker of ['按请求输入归因', '占整体输入', 'shortenIds']) {
  if (bundleContains(marker)) pass(`产物含 ${marker}`)
  else fail(`产物缺 ${marker}（改了源码但没重建 bundle？）`)
}

if (failures.length > 0) {
  console.error(`\n[probe-client] ${failures.length} 项失败`)
  process.exit(1)
}
console.log('\n[probe-client] 全部通过')
