// packages/tlcost/scripts/build-client.mjs
//
// 把浏览器半边打成宿主能加载的形态：一个 IIFE，包进
//   window.__ModuleLoader__.load({ id: '<包名>', factory: (require) => { … } })
// id 必须等于包名，否则宿主会报
//   bundle <url> loaded without registering "<id>" via __ModuleLoader__.load
//
// `react` 是唯一允许的裸说明符（package.json 的 dsh.client.external 里同名声明），
// 其余一律打进 bundle。

import { build } from 'esbuild'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const PACKAGE_NAME = pkg.name
const GLOBAL_NAME = '__tlcost_client_exports'
const outFile = join(root, 'web', 'client.js')

const result = await build({
  entryPoints: [join(root, 'src', 'client', 'entry.ts')],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: GLOBAL_NAME,
  platform: 'browser',
  target: ['es2022'],
  jsx: 'transform',
  external: ['react'],
  minify: false,
  sourcemap: false,
  legalComments: 'none',
})

const code = result.outputFiles[0].text
const wrapped = `// ${PACKAGE_NAME} client bundle — 由 scripts/build-client.mjs 生成，不要手改
window.__ModuleLoader__.load({
  id: ${JSON.stringify(PACKAGE_NAME)},
  factory: (require) => {
${code
  .split('\n')
  .map((line) => (line.length > 0 ? `    ${line}` : line))
  .join('\n')}
    return ${GLOBAL_NAME}
  },
});
`

// 三项自检：任一条不成立都说明「装到宿主里会坏」
const failures = []
if (!wrapped.includes('__ModuleLoader__.load')) failures.push('产物里没有 __ModuleLoader__.load')
if (!wrapped.includes(JSON.stringify(PACKAGE_NAME))) failures.push(`产物里没有 id=${PACKAGE_NAME}`)
if (/require\(["']node:/.test(wrapped)) failures.push('产物里出现 require("node:…")')
if (!wrapped.includes('return ' + GLOBAL_NAME)) failures.push(`产物里没有 return ${GLOBAL_NAME}`)
if (failures.length > 0) {
  console.error('[build-client] 自检失败：')
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}

mkdirSync(dirname(outFile), { recursive: true })
writeFileSync(outFile, wrapped, 'utf8')
console.log(`[build-client] 已生成 ${outFile} (${Buffer.byteLength(wrapped)} bytes, id=${PACKAGE_NAME})`)
