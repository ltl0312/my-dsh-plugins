/**
 * post-edit-verify 的冒烟测试：不经 DSH，直接用假 ctx 捕获 tools/post-execute
 * 监听器，逐条验证 decision 的形状。
 *
 *   node packages/post-edit-verify/test/smoke.mjs
 */

import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const root = mkdtempSync(join(tmpdir(), 'pev-'))
const results = []

function check(label, condition, extra) {
  results.push({ label, ok: Boolean(condition), extra })
  if (!condition) console.error(`FAIL ${label}${extra ? `: ${extra}` : ''}`)
}

function makeCtx(config) {
  let handler = null
  const ctx = {
    logger: { warn: () => {} },
    effect: () => {},
    on: (event, fn) => {
      if (event === 'tools/post-execute') handler = fn
    }
  }
  apply(ctx, config)
  if (!handler) throw new Error('tools/post-execute 监听器未注册')
  return handler
}

// 宿主真实形态：dsh-tools 的 createExecution 会把 exec.arguments 深冻结成**已解析的 JSON 值**，
// 不是字符串（见 @deepseek-ai/dsh-tools/lib/index.js:3263 `arguments: deepFreeze(detached)`）。
function exec(name, args) {
  return { name, arguments: Object.freeze(args), callId: 'call-1', parent: undefined, cwd: root }
}

// 兼容形态：万一上游传的是 JSON 字符串也不能挂。
function execString(name, args) {
  return { name, arguments: JSON.stringify(args), callId: 'call-1', parent: undefined, cwd: root }
}

const okResult = { isError: false, content: [{ type: 'text', text: 'Wrote 3 lines' }] }
const acceptNext = async () => ({ kind: 'accept' })

async function run(handler, name, args, config) {
  return handler(exec(name, args), okResult, acceptNext)
}

try {
  writeFileSync(join(root, 'package.json'), '{"name":"fixture","private":true}\n')
  writeFileSync(join(root, 'ok.js'), 'const a = 1\nmodule.exports = { a }\n')
  writeFileSync(join(root, 'bad.js'), 'export const a = {\n')
  writeFileSync(join(root, 'bad.mjs'), 'export const a = {\n')
  writeFileSync(join(root, 'cjs-bad.js'), 'const a = ;\n')
  mkdirSync(join(root, 'esm'), { recursive: true })
  writeFileSync(join(root, 'esm', 'package.json'), '{"name":"esm-fixture","type":"module"}\n')
  writeFileSync(join(root, 'esm', 'bad.js'), 'export const a = {\n')
  writeFileSync(join(root, 'data.json'), '{"a": 1,}\n')
  writeFileSync(join(root, 'good.json'), '{"a": 1}\n')
  writeFileSync(join(root, 'bad.py'), 'def f(:\n    pass\n')
  writeFileSync(join(root, 'notes.md'), '# hello\n')
  mkdirSync(join(root, 'node_modules', 'x'), { recursive: true })
  writeFileSync(join(root, 'node_modules', 'x', 'bad.js'), 'export const a = {\n')

  // 1. 语法坏掉的 js → notice
  let handler = makeCtx({})
  let decision = await run(handler, 'write', { file_path: join(root, 'bad.js'), content: 'x' })
  check('bad.js 触发 notice', decision.kind === 'accept' && decision.content.length === 2)
  check('notice 文本含 node --check', /node --check/.test(decision.content[1].text))
  check('保留原 content', decision.content[0].text === 'Wrote 3 lines')

  // 0. 字符串形态的参数也要认（旧宿主 / 上游改动兜底）
  decision = await handler(execString('write', { file_path: join(root, 'bad.js') }), okResult, acceptNext)
  check('字符串 arguments 也触发 notice', decision.kind === 'accept' && decision.content.length === 2)

  // 2. 合法 js → 原样放行
  decision = await run(handler, 'write', { file_path: join(root, 'ok.js'), content: 'x' })
  check('ok.js 静默放行', decision.kind === 'accept' && decision.content === undefined)

  // 2b. register-block：CJS 包里写 ESM 语法必须报错（node --check 直查文件时这里会漏）
  decision = await run(handler, 'write', { file_path: join(root, 'cjs-bad.js') })
  check('cjs-bad.js 被拦', decision.kind === 'accept' && decision.content.length === 2)

  // 2c. .mjs 与 type:module 包里的 .js 都按 ESM 解析
  decision = await run(handler, 'write', { file_path: join(root, 'bad.mjs') })
  check('bad.mjs 被拦且标 ESM', decision.kind === 'accept' && /node --check \(module\)/.test(decision.content[1].text))
  decision = await run(handler, 'write', { file_path: join(root, 'esm', 'bad.js') })
  check('type:module 包内 .js 按 ESM 拦下', decision.kind === 'accept' && /node --check \(module\)/.test(decision.content[1].text))

  // 3. 相对路径按 exec.cwd 解析
  decision = await run(handler, 'edit', { file_path: 'bad.js', old_string: 'a', new_string: 'b' })
  check('相对路径命中', decision.kind === 'accept' && decision.content.length === 2)

  // 4. 坏 JSON
  decision = await run(handler, 'write', { path: join(root, 'data.json') })
  check('坏 JSON 被拦', decision.kind === 'accept' && /JSON\.parse/.test(decision.content[1].text))
  decision = await run(handler, 'write', { path: join(root, 'good.json') })
  check('好 JSON 放行', decision.kind === 'accept' && decision.content === undefined)

  // 5. Python 语法错误（python 不在 PATH 时自动跳过，不算失败）
  decision = await run(handler, 'write', { file_path: join(root, 'bad.py') })
  check('bad.py 结果确定（拦或不拦都可）', decision.kind === 'accept')

  // 6. 非白名单工具不触发
  decision = await run(handler, 'read', { file_path: join(root, 'bad.js') })
  check('read 不触发', decision.kind === 'accept' && decision.content === undefined)

  // 7. 不支持扩展名不触发
  decision = await run(handler, 'write', { file_path: join(root, 'notes.md') })
  check('md 不触发', decision.kind === 'accept' && decision.content === undefined)

  // 8. node_modules 内跳过
  decision = await run(handler, 'write', { file_path: join(root, 'node_modules', 'x', 'bad.js') })
  check('node_modules 跳过', decision.kind === 'accept' && decision.content === undefined)

  // 9. 工具自身报错时不校验
  decision = await handler(exec('write', { file_path: join(root, 'bad.js') }), { isError: true, content: [] }, acceptNext)
  check('isError 不校验', decision.kind === 'accept' && decision.content === undefined)

  // 10. block 模式
  handler = makeCtx({ mode: 'block' })
  decision = await run(handler, 'write', { file_path: join(root, 'bad.js') })
  check('block 模式返回 block', decision.kind === 'block' && /校验未通过/.test(decision.feedback.at(-1).text))

  // 11. enabled:false 时完全不挂钩
  let hooked = false
  apply({ logger: { warn: () => {} }, effect: () => {}, on: () => { hooked = true } }, { enabled: false })
  check('enabled:false 不注册监听', hooked === false)

  // 12. 项目级 .dsh/verify.json
  mkdirSync(join(root, '.dsh'), { recursive: true })
  writeFileSync(
    join(root, '.dsh', 'verify.json'),
    JSON.stringify({
      checks: [
        {
          match: ['*.txt'],
          command: process.execPath,
          args: ['-e', 'console.error("项目级校验故意失败"); process.exit(1)']
        }
      ]
    })
  )
  writeFileSync(join(root, 'marker.txt'), 'hi\n')
  handler = makeCtx({})
  decision = await run(handler, 'write', { file_path: join(root, 'marker.txt') })
  check('项目级 check 被匹配并执行', decision.kind === 'accept' && decision.content.length === 2)
  decision = await run(handler, 'write', { file_path: join(root, 'ok.js') })
  check('项目级 check 不误伤无关文件', decision.kind === 'accept' && decision.content === undefined)

  // 13. 超时
  handler = makeCtx({ timeoutMs: 200, projectConfig: '.dsh/verify-timeout.json' })
  writeFileSync(
    join(root, '.dsh', 'verify-timeout.json'),
    JSON.stringify({ checks: [{ match: ['*.txt'], command: process.execPath, args: ['-e', 'setTimeout(()=>{},60000)'] }] })
  )
  const startedAt = Date.now()
  decision = await run(handler, 'write', { file_path: join(root, 'marker.txt') })
  const elapsed = Date.now() - startedAt
  check('超时被终止且回灌', decision.content.length === 2 && /未结束|超过/.test(decision.content[1].text), decision.content?.[1]?.text)
  check('超时没有拖长太久', elapsed < 20000, `${elapsed}ms`)
} finally {
  /* 超时用例的子进程被 SIGKILL 后，Windows 需要几毫秒才释放它的 cwd。 */
  await new Promise((done) => setTimeout(done, 200))
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length === 0 ? 0 : 1)
