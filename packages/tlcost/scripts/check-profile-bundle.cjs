// scripts/check-profile-bundle.cjs
//
// 宿主实际加载的那份副本是不是当前构建（`pnpm --filter dsh-plugin-tlcost run check:profile`）。
//
// 宿主在启动期把 web/client.js 与 dist 读进内存，之后改磁盘不生效 —— 所以「我改了插件但界面/数字没变」
// 只有三种可能：profile 里的副本没刷新、宿主没重启、或者 pnpm 复用了旧 tarball。
// 第三种最容易骗人：`pnpm add file:…tgz` 对同名同版本的 tarball 会命中 store 缓存，
// 命令报 Done 而 node_modules 里还是上一份代码。所以这里除了文案标记，还逐个比对
// dist 产物的 sha256 —— 不一致就是没换成功。

const { createHash } = require('node:crypto')
const { existsSync, readFileSync, readdirSync, statSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')

const pkgRoot = join(__dirname, '..')
const pkgName = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).name
const profileRoot = join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', pkgName)

const fail = (hint, lines) => {
  console.error(`[check-profile] ${hint}`)
  for (const line of lines) console.error(`[check-profile] ${line}`)
  process.exit(1)
}

if (!existsSync(profileRoot)) {
  fail(`找不到 ${profileRoot}`, ['插件没装进 profile：见 README「装进宿主」'])
}

// ---------------------------------------------------------------------------
// 1) 客户端 bundle：宿主启动期读一次，标记缺失就是「面板不更新」
// ---------------------------------------------------------------------------
const clientTarget = join(profileRoot, 'web', 'client.js')
if (!existsSync(clientTarget)) fail(`找不到 ${clientTarget}`, ['先跑 build，再装进 profile'])

const stat = statSync(clientTarget)
const code = readFileSync(clientTarget, 'utf8')
const BACKSLASH = String.fromCharCode(92)
const UNICODE_ESCAPE = new RegExp(BACKSLASH + BACKSLASH + 'u([0-9a-fA-F]{4})', 'g')
const decoded = code.replace(UNICODE_ESCAPE, (_match, hex) => String.fromCharCode(parseInt(hex, 16)))

console.log(`[check-profile] ${clientTarget}`)
console.log(`[check-profile] ${stat.size} bytes · ${stat.mtime.toISOString()}`)

const markers = ['按请求输入归因', '占整体输入', '逐会话输入成本', 'shortenIds', '__ModuleLoader__.load']
const missing = markers.filter((marker) => !decoded.includes(marker))
if (missing.length > 0) {
  fail(`副本落后：缺 ${missing.join(' / ')}`, [
    '依次执行：pnpm --filter dsh-plugin-tlcost run build',
    '          bump 一个 patch 版本号 → pnpm pack → pnpm add file:<新 tgz>',
    '          重启宿主（启动期读一次，之后不重读）',
  ])
}

// ---------------------------------------------------------------------------
// 2) 宿主侧产物：pnpm 复用旧 tarball 会让 dist 悄悄留在上一版
// ---------------------------------------------------------------------------
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const jsFiles = (dir) => readdirSync(dir).filter((name) => /\.(cjs|js)$/.test(name))
const distFiles = (root) => {
  const dir = join(root, 'dist')
  return existsSync(dir) ? jsFiles(dir).sort() : []
}

const localNames = distFiles(pkgRoot)
const profileNames = distFiles(profileRoot)
const stale = []
for (const name of localNames) {
  if (!profileNames.includes(name)) {
    stale.push(`${name}（profile 里没有）`)
    continue
  }
  if (hash(join(pkgRoot, 'dist', name)) !== hash(join(profileRoot, 'dist', name))) {
    stale.push(`${name}（内容不同）`)
  }
}
for (const name of profileNames) {
  if (!localNames.includes(name)) stale.push(`${name}（本地已没有）`)
}

if (stale.length > 0) {
  fail(`宿主侧产物不是当前构建：${stale.join(' / ')}`, [
    'pnpm add 对同名同版本 tarball 命中 store 缓存，命令成功但没换代码。',
    '依次执行：node -e 改 package.json 的 version（patch +1）',
    '          pnpm run build && pnpm pack',
    '          pnpm add file:<新版本 tgz>（在 profile 目录里）',
    '          重启宿主',
  ])
}

console.log(`[check-profile] dist 与本地构建一致（${localNames.length} 个产物 · sha256 相同）`)
console.log('[check-profile] 副本含当前构建的全部标记')
