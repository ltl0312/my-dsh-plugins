// tools/sync-settings-tab.mjs
//
// 把「TL 设置页合流协议」的 canonical 源分发到每个消费插件。
//
//   canonical: packages/tlsettings/src/client/settings-tab.ts
//   TS 副本  : packages/{tlmemory,tlsearch,tlembed,tlnotify,tlcost}/src/client/settings-tab.ts
//   内联副本 : packages/tlrp/client.js  （marker 区间内，esbuild 转译后的 JS）
//
// 为什么要有副本而不是直接跨包 import：这六个插件的客户端 bundle 是彼此独立的
// IIFE，由宿主逐个加载，包之间没有运行时模块解析（`dsh.client.external` 只放行
// react）。跨包 import 会把同一个协议编进两份不同的模块实例里，反而更容易走岔。
// 所以做法是「一份权威源 + 生成副本 + 漂移校验」。
//
// 用法：
//   node tools/sync-settings-tab.mjs            # 写入全部副本
//   node tools/sync-settings-tab.mjs --check    # 只校验，漂移则非零退出（进 CI / test 脚本）

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const CANONICAL = join(repoRoot, 'packages', 'tlsettings', 'src', 'client', 'settings-tab.ts')
const BODY_MARKER = '/** 全局注册表键。所有副本必须一字不差。 */'

const TS_TARGETS = ['tlmemory', 'tlsearch', 'tlembed', 'tlnotify', 'tlcost'].map((pkg) =>
  join(repoRoot, 'packages', pkg, 'src', 'client', 'settings-tab.ts'),
)
const TLRP_CLIENT = join(repoRoot, 'packages', 'tlrp', 'client.js')
const TLRP_BEGIN = '// >> tl-settings-tab (GENERATED)'
const TLRP_END = '// << tl-settings-tab'

const checkOnly = process.argv.includes('--check')

const canonicalText = readFileSync(CANONICAL, 'utf8')
const bodyAt = canonicalText.indexOf(BODY_MARKER)
if (bodyAt < 0) {
  throw new Error(`[sync-settings-tab] canonical 里找不到 body marker: ${BODY_MARKER}`)
}
const body = canonicalText.slice(bodyAt)

/** TS 副本：生成头 + canonical 正文（正文逐字一致，便于 diff）。 */
function renderTsCopy(targetPath) {
  const rel = targetPath.slice(repoRoot.length + 1).replace(/\\/g, '/')
  return [
    `// ${rel}`,
    '//',
    '// ⚠ GENERATED COPY — 不要手改。权威源与改动方式见文件末尾注记。',
    '//   canonical: packages/tlsettings/src/client/settings-tab.ts',
    '//   重新生成: pnpm run sync:settings-tab',
    '',
    body,
    '',
    '// 注：本文件由 tools/sync-settings-tab.mjs 从 canonical 复制而来，逐字等同。',
    '',
  ].join('\n')
}

/** esbuild 解析（与各包 build-client.mjs 同一套回退策略）。 */
function resolveEsbuildPath() {
  try {
    return createRequire(import.meta.url).resolve('esbuild')
  } catch {
    const store = join(repoRoot, 'node_modules', '.pnpm')
    if (!existsSync(store)) throw new Error('esbuild 不可用：pnpm store 缺失')
    for (const dir of readdirSync(store)) {
      if (!dir.startsWith('esbuild@')) continue
      const candidate = join(store, dir, 'node_modules', 'esbuild')
      if (existsSync(join(candidate, 'package.json'))) {
        // 目录本身不能被 ESM import，必须指向它的入口文件。
        return join(candidate, 'lib', 'main.js')
      }
    }
    throw new Error('esbuild 不可用：请先在仓库根执行 pnpm install')
  }
}

const esbuildModule = await import(pathToFileURL(resolveEsbuildPath()).href)
const transform = esbuildModule.default?.transform ?? esbuildModule.transform
if (typeof transform !== 'function') throw new Error('esbuild transform 不可用')

const transformed = await transform(canonicalText, {
  loader: 'ts',
  format: 'esm',
  target: 'es2020',
})
// 去掉 ESM 导出语句：内联副本是一个 IIFE 体内的局部声明，由外层 return 交出去。
const inlineBody = transformed.code
  .replace(/^export\s*\{[^}]*\}\s*;?\s*$/gm, '')
  .replace(/^export\s+(const|function|interface|type|class)\s/gm, '$1 ')

function renderTlrpBlock() {
  return [
    TLRP_BEGIN,
    '// 由 tools/sync-settings-tab.mjs 从',
    '// packages/tlsettings/src/client/settings-tab.ts 转译内联；不要手改这一块。',
    'const tlSettingsTabApi = (() => {',
    inlineBody
      .split('\n')
      .map((line) => (line.length > 0 ? '  ' + line : line))
      .join('\n'),
    '  return tlSettingsTabs',
    '})()',
    TLRP_END,
  ].join('\n')
}

const problems = []

for (const targetPath of TS_TARGETS) {
  const expected = renderTsCopy(targetPath)
  const actual = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null
  if (actual === expected) continue
  if (checkOnly) {
    problems.push(`${targetPath.slice(repoRoot.length + 1)} 与 canonical 漂移`)
    continue
  }
  writeFileSync(targetPath, expected, 'utf8')
  console.log(`[sync-settings-tab] 写入 ${targetPath.slice(repoRoot.length + 1)}`)
}

// tlrp：替换 marker 区间。marker 不存在时明确失败，绝不「找不到就跳过」。
const tlrpText = existsSync(TLRP_CLIENT) ? readFileSync(TLRP_CLIENT, 'utf8') : null
if (tlrpText === null) {
  problems.push('packages/tlrp/client.js 不存在')
} else {
  const beginAt = tlrpText.indexOf(TLRP_BEGIN)
  const endAt = tlrpText.indexOf(TLRP_END)
  if (beginAt < 0 || endAt < beginAt) {
    problems.push(
      'packages/tlrp/client.js 缺少 tl-settings-tab marker 区间（先在文件里放一对空 marker 再跑本脚本）',
    )
  } else {
    const block = renderTlrpBlock()
    const next = tlrpText.slice(0, beginAt) + block + tlrpText.slice(endAt + TLRP_END.length)
    if (next !== tlrpText) {
      if (checkOnly) {
        problems.push('packages/tlrp/client.js 的 tl-settings-tab 区间与 canonical 漂移')
      } else {
        writeFileSync(TLRP_CLIENT, next, 'utf8')
        console.log('[sync-settings-tab] 写入 packages/tlrp/client.js')
      }
    }
  }
}

if (problems.length > 0) {
  console.error('[sync-settings-tab] 失败:\n  - ' + problems.join('\n  - '))
  process.exit(1)
}
console.log(checkOnly ? '[sync-settings-tab] 全部副本一致' : '[sync-settings-tab] 同步完成')
