/* 单条 Electron 宿主用例，必须独立进程跑（解释器解析结果在模块里 memoize）。
   由 electron-host.mjs 派生。 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mode = process.env.PEV_CASE_MODE

/* 造出 Electron 宿主特征：插件据此不敢再用 process.execPath。 */
Object.defineProperty(process.versions, 'electron', { value: '40.0.0', configurable: true, enumerable: true })
if (mode === 'path-probe') {
  delete process.env.DSH_VERIFY_NODE
  delete process.env.DSH_NODE
  delete process.env.NODE_BINARY
} else {
  process.env.DSH_VERIFY_NODE = process.execPath
}

const { apply } = await import('../index.js')

const root = mkdtempSync(join(tmpdir(), 'pev-eh-'))
const fail = (msg) => {
  console.error(msg)
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    /* 清理失败不影响判定 */
  }
  process.exit(1)
}

writeFileSync(join(root, 'package.json'), '{"name":"fixture"}\n')
writeFileSync(join(root, 'bad.js'), 'const a = {\n')

let handler = null
apply(
  {
    logger: { warn: () => {} },
    effect: () => {},
    on: (event, fn) => {
      if (event === 'tools/post-execute') handler = fn
    }
  },
  {}
)
if (!handler) fail('tools/post-execute 监听器未注册')

const decision = await handler(
  { name: 'write', arguments: JSON.stringify({ file_path: join(root, 'bad.js'), content: 'x' }), callId: 'c1', parent: undefined, cwd: root },
  { isError: false, content: [{ type: 'text', text: 'Wrote 1 file' }] },
  async () => ({ kind: 'accept' })
)

const text = Array.isArray(decision.content) ? decision.content.map((part) => part.text ?? '').join('') : ''

if (decision.kind !== 'accept') fail(`期望 accept，实际 ${decision.kind}`)
if (!text.includes('node --check')) fail(`校验没走到 node --check：${text.slice(0, 400)}`)
if (/无法执行|ENOENT/.test(text)) fail(`node 解释器没解析出来：${text.slice(0, 400)}`)
if (!/已写入，但校验未通过/.test(text)) fail(`没有生成校验未通过提示：${text.slice(0, 400)}`)

try {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
} catch {
  /* ignore */
}
process.exit(0)
