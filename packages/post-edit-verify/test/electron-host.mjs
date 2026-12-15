/* Electron 宿主下的解释器解析测试。
   真机上 process.execPath 是 DSH 自己的可执行文件，拿它跑 --check 会再拉起一个 DSH，
   所以插件必须另找 node。这里把 process.versions.electron 造出来，再分两条路径验证：
   1) DSH_VERIFY_NODE 指定了 node → 用它，坏 JS 照样被抓到；
   2) 没指定 → 探 PATH 上的 node，探得到就正常校验。
   每条路径都要独立进程，因为解析结果在模块里 memoize。 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

const child = (mode) =>
  spawnSync(process.execPath, [join(here, 'electron-host-case.mjs'), mode], {
    encoding: 'utf8',
    env: { ...process.env, PEV_CASE_MODE: mode }
  })

let failed = 0
for (const mode of ['env-override', 'path-probe']) {
  const out = child(mode)
  const ok = out.status === 0
  console.log(`${ok ? 'PASS' : 'FAIL'} electron 宿主 / ${mode}`)
  if (!ok) {
    failed += 1
    console.log(String(out.stdout || '').trim())
    console.log(String(out.stderr || '').trim())
  }
}
console.log(failed === 0 ? '2/2 passed' : `${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
