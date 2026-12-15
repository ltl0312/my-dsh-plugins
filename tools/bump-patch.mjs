// 适配 0.2.2-rc.1 的版本号推进：每个包 patch +1（不改依赖关系，file:/link: 安装无需同步）
import { readFileSync, writeFileSync } from 'node:fs'

const BUMP = process.argv.slice(2)
for (const file of BUMP) {
  if (file.startsWith('--')) continue
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  const [maj, min, pat] = pkg.version.split('.').map(Number)
  const next = `${maj}.${min}.${pat + 1}`
  console.log(`${pkg.name.padEnd(30)} ${pkg.version} → ${next}`)
  pkg.version = next
  writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n')
}
