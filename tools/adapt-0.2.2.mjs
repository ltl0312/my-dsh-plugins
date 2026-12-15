// 一次性批量适配脚本：给 11 个插件包补 engines.dsh，并把 dsh.client.inject 从
// 「客户端服务名」改成「客户端包名」（0.2.2-rc.1 起 inject 的语义就是包名依赖）。
// 用法：node tools/adapt-0.2.2.mjs [--check]
import { readFileSync, writeFileSync } from 'node:fs'

const DSH_RANGE = '>=0.2.1-rc.2 <0.4.0'

// 服务名 → 提供该服务的客户端包（两版都存在，已在 v215/v221 双版本核对）
const SERVICE_PACKAGE = {
  slots: '@deepseek-ai/dsh-client-ui-renderer',
  locale: '@deepseek-ai/dsh-client-locale',
  remote: '@deepseek-ai/dsh-api-remotes',
  'remote.settings': '@deepseek-ai/dsh-api-remotes',
  layout: '@deepseek-ai/dsh-client-ui-layout',
  sidebarRight: '@deepseek-ai/dsh-client-ui-sidebar-right',
  sidebarRightTabs: '@deepseek-ai/dsh-client-ui-sidebar-right',
  'settings.section': '@deepseek-ai/dsh-client-ui-settings',
}

// 每个包实际声明的客户端服务（来自 src/client 的 export const inject + 注册的 slot key）
const CLIENT_SERVICES = {
  'dsh-plugin-tlcost': ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'settings.section'],
  'dsh-plugin-tlembed': ['slots', 'locale', 'remote', 'remote.settings', 'settings.section'],
  'dsh-plugin-tlmemory': ['slots', 'locale', 'remote', 'remote.settings', 'settings.section'],
  'dsh-plugin-tlsearch': ['slots', 'locale', 'remote', 'remote.settings', 'settings.section'],
  'dsh-plugin-tlnotify': ['slots', 'settings.section'],
  // tlrp 的 client.js：inject=["slots","locale"]，注册 settings.section 与 plugins.*.config slot
  'dsh-plugin-tlrp': ['slots', 'locale', 'settings.section'],
  'dsh-plugin-tlbreak': ['slots', 'layout'],
}

// tlrp 还消费 plugin-manager 提供的 plugins.bundle.config / plugins.row.config 两个 slot
const EXTRA_PACKAGES = {
  'dsh-plugin-tlrp': ['@deepseek-ai/dsh-client-ui-plugin-manager'],
}

const FILES = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const CHECK = process.argv.includes('--check')

const report = []
for (const file of FILES) {
  const raw = readFileSync(file, 'utf8')
  const pkg = JSON.parse(raw)
  const before = { engines: { ...(pkg.engines ?? {}) }, client: pkg.dsh?.client ? { ...pkg.dsh.client } : null }

  pkg.engines = { ...(pkg.engines ?? {}), dsh: DSH_RANGE }

  const services = CLIENT_SERVICES[pkg.name]
  if (pkg.dsh?.client) {
    if (services) {
      const pkgs = new Set(services.map((s) => SERVICE_PACKAGE[s]))
      for (const extra of EXTRA_PACKAGES[pkg.name] ?? []) pkgs.add(extra)
      pkg.dsh.client.inject = [...pkgs]
    }
  }

  const after = { engines: pkg.engines, client: pkg.dsh?.client ?? null }
  report.push({ file, name: pkg.name, before, after })

  if (!CHECK) {
    const next = JSON.stringify(pkg, null, 2) + '\n'
    if (next !== raw) writeFileSync(file, next)
  }
}

for (const r of report) {
  console.log(`\n${r.name}  (${r.file})`)
  console.log(`  engines : ${JSON.stringify(r.before.engines)} → ${JSON.stringify(r.after.engines)}`)
  if (r.after.client) {
    console.log(`  inject  : ${JSON.stringify(r.before.client?.inject ?? null)}`)
    console.log(`         →  ${JSON.stringify(r.after.client.inject)}`)
    console.log(`  external: ${JSON.stringify(r.after.client.external ?? null)}`)
  }
}
console.log(`\n${CHECK ? '[check only]' : '[written]'} ${report.length} files, dsh range = ${DSH_RANGE}`)
