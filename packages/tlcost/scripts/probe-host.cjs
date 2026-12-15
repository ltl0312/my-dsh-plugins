// scripts/probe-host.cjs
//
// 宿主侧装载自检（`pnpm --filter dsh-plugin-tlcost run probe:host`）。
//
// 三件事，任何一条不成立都说明「装到宿主里会坏」：
//  1. dist 在**没有任何 node_modules** 的临时目录里也能 require（零运行时外部依赖）；
//  2. Config 的默认值就是 README 里写的那几个（days=7 / maxSessions=0 / serverPort=4893）；
//  3. apply 真的把三个工具登记进 ctx.tools，dispose 之后全部撤回。

const { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

const pkgRoot = resolve(__dirname, '..')
const failures = []
const pass = (line) => console.log(`  ok  ${line}`)
const fail = (line) => {
  failures.push(line)
  console.log(`  FAIL ${line}`)
}

function copyDir(from, to) {
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from)) {
    const source = join(from, name)
    const target = join(to, name)
    if (statSync(source).isDirectory()) copyDir(source, target)
    else copyFileSync(source, target)
  }
}

const sandbox = mkdtempSync(join(tmpdir(), 'tlcost-probe-'))
try {
  mkdirSync(join(sandbox, 'dist'), { recursive: true })
  copyDir(join(pkgRoot, 'dist'), join(sandbox, 'dist'))
  copyFileSync(join(pkgRoot, 'package.json'), join(sandbox, 'package.json'))

  const loaded = require(join(sandbox, 'dist', 'index.cjs'))
  const plugin = loaded.default ?? loaded
  pass('dist 在空目录里 require 成功（无运行时外部依赖）')

  if (plugin.name !== 'tlcost') fail(`name 应为 tlcost，实际 ${plugin.name}`)
  else pass('name = tlcost')

  if (!Array.isArray(plugin.inject) || !plugin.inject.includes('tools')) fail('inject 必须声明 tools')
  else pass(`inject = ${plugin.inject.join(',')}`)

  const config = plugin.Config({})
  const expectDefaults = { days: 7, maxSessions: 0, serverPort: 4893 }
  for (const [key, value] of Object.entries(expectDefaults)) {
    if (config[key] !== value) fail(`Config 默认 ${key} 应为 ${value}，实际 ${config[key]}`)
  }
  if (config.days === 7) pass('Config 默认 days=7 / maxSessions=0 / serverPort=4893')

  const registered = new Map()
  let disposed = null
  const logs = []
  const fakeContext = {
    tools: {
      register(tool) {
        registered.set(tool.name, tool)
        return () => registered.delete(tool.name)
      },
    },
    get(name) {
      if (name === 'logger') return { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]), error: (m) => logs.push(['error', m]) }
      return undefined
    },
    effect(factory) {
      disposed = factory()
      return () => {}
    },
  }

  const dispose = plugin.apply(fakeContext, { ...config, serverPort: 0 })
  const expected = ['tlcost_report', 'tlcost_breakdown', 'tlcost_tools']
  for (const name of expected) {
    if (!registered.has(name)) fail(`工具没登记：${name}`)
  }
  if (expected.every((name) => registered.has(name))) pass(`三个工具都登记了：${expected.join(' / ')}`)

  const reportTool = registered.get('tlcost_report')
  if (reportTool === undefined) fail('缺少 tlcost_report，无法继续检查 schema')
  else {
    const parameters = reportTool.parameters
    if (parameters?.type !== 'object') fail('工具参数必须是 object schema')
    else pass('工具参数是 object schema')
    if (typeof reportTool.execute !== 'function') fail('工具缺少 execute')
    else pass('工具带 execute')
    if (reportTool.isConcurrencySafe?.() !== true) fail('只读工具应声明 isConcurrencySafe() === true')
    else pass('声明只读：isConcurrencySafe() = true')
    // DSH 0.2.2 起工具必须声明 output（schema + render）；0.3.0 把缺 output 变成注册期硬错误
    const output = reportTool.output
    if (!output || typeof output !== 'object') fail('工具缺少 output 声明（DSH 0.3.0 注册期硬要求）')
    else {
      if (output.schema?.type !== 'object') fail('output.schema 必须是 object schema')
      else pass('output.schema 是 object schema')
      if (typeof output.render !== 'function') fail('output.render 必须是函数')
      else {
        const value = { content: [{ type: 'text', text: 'hello' }] }
        const two = output.render({}, value)
        const one = output.render(value)
        const okTwo = Array.isArray(two) && two[0]?.type === 'text' && two[0]?.text === 'hello'
        const okOne = Array.isArray(one) && one[0]?.type === 'text' && one[0]?.text === 'hello'
        if (okTwo && okOne) pass('output.render 双参 (args, value) 与单参 (value) 都返回 text 块数组')
        else fail(`output.render 返回异常：two=${JSON.stringify(two)} one=${JSON.stringify(one)}`)
      }
    }
  }
  for (const name of ['tlcost_breakdown', 'tlcost_tools']) {
    const tool = registered.get(name)
    if (tool === undefined) continue
    const output = tool.output
    if (!output || typeof output.render !== 'function' || output.schema?.type !== 'object') {
      fail(`${name} 缺少合法 output 声明`)
    }
  }
  if (expected.every((name) => registered.get(name)?.output?.render !== undefined)) pass('三个工具都带 output 声明')

  if (typeof dispose !== 'function') fail('apply 必须返回 dispose')
  else {
    dispose()
    if (registered.size === 0) pass('dispose 之后工具全部撤回')
    else fail(`dispose 之后还有 ${registered.size} 个工具没撤回`)
  }

  if (logs.some(([level]) => level === 'error')) {
    fail(`注册过程报了 error：${JSON.stringify(logs.filter(([level]) => level === 'error'))}`)
  } else pass('注册过程没有 error 级日志')
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`\n[probe-host] ${failures.length} 项失败`)
  process.exit(1)
}
console.log('\n[probe-host] 全部通过')
