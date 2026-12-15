// packages/tleval/src/cli.ts
//
// 命令行入口。三种用法：
//
//   tleval dsh-plugin-tlsearch                    # 只跑 L0（默认，免费，<1s）
//   tleval dsh-plugin-tlsearch --live             # L0 + L1 + L2（花一次真实请求）
//   tleval dsh-plugin-tlsearch --live --baseline  # 再花一次，建立基线 → 只算插件净增
//   tleval dsh-plugin-tlsearch --live --egress    # 再加外联域名探针
//   tleval --report dsh-plugin-tlsearch --json    # 读上次落盘的 score.json
//   tleval --list                                 # 已体检清单
//
// 退出码：0 = 可以装（L0 通过）；1 = L0 失败或有致命问题；2 = 用法错误。
// 退出码只反映「装不装得上」，不反映分数——分数低但仍然可用是常态。

import { evaluatePackage } from './evaluator.js'
import { renderCard, summarizeCard } from './card.js'
import { listScoreCards, loadScoreCard, scorePath } from './store.js'

interface ParsedArgs {
  pkg: string | null
  live: boolean
  baseline: boolean
  egress: boolean
  json: boolean
  list: boolean
  help: boolean
  save: boolean
  pkgDir: string | null
  report: string | null
  timeoutSec: number | null
}

const HELP = `tleval — 装前体检：给任意 DSH 插件包出一张卡

用法：
  tleval <包名|目录> [选项]
  tleval --report <包名>     读上次的 score.json
  tleval --list              列出已体检的包

选项：
  --live              跑 L1 装载 + L2 会话观测（会消耗一次真实模型请求）
  --baseline          先量一遍「不带这个插件」的同一套栈（再花 1 次请求，结果缓存；
                      之后 tools[]/promptTokens 就只算插件自身的净增）
  --egress            静态提取包产物里的外联域名并做 DNS 解析
  --json              输出机器可读的 score.json（stdout）
  --pkg-dir <dir>     显式指定包目录
  --timeout <秒>      L1 超时，默认 120
  --no-save           不落盘（默认写 $DSH_HOME/tleval/<pkg>/score.json）
  -h, --help          本帮助

分层语义：
  L0  合并 cordis.patch.yml 到组合树（免费、无副作用，但**不做模块解析**）
  L1  在一次性 DSH_HOME 里真的启动 headless 会话（证明「装得上」）
  L2  从会话日志读出工具清单与系统提示（回答「装完吃多少」）
  只跑 L0 时分数上限 60，卡片会显式标 l1=skipped。
`

function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    pkg: null,
    live: false,
    baseline: false,
    egress: false,
    json: false,
    list: false,
    help: false,
    save: true,
    pkgDir: null,
    report: null,
    timeoutSec: null,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    switch (arg) {
      case '--live':
        parsed.live = true
        break
      case '--baseline':
        parsed.baseline = true
        break
      case '--egress':
        parsed.egress = true
        break
      case '--json':
        parsed.json = true
        break
      case '--list':
        parsed.list = true
        break
      case '--help':
      case '-h':
        parsed.help = true
        break
      case '--no-save':
        parsed.save = false
        break
      case '--pkg-dir':
        parsed.pkgDir = argv[++index] ?? null
        break
      case '--report':
        parsed.report = argv[++index] ?? null
        break
      case '--timeout': {
        const raw = argv[++index]
        const value = raw ? Number.parseFloat(raw) : Number.NaN
        parsed.timeoutSec = Number.isFinite(value) && value > 0 ? value : null
        break
      }
      default:
        if (arg.startsWith('-')) {
          // 未知选项不吞掉：静默忽略会让人以为生效了
          throw new Error(`未知选项 ${arg}（用 --help 看用法）`)
        }
        if (parsed.pkg === null) parsed.pkg = arg
        break
    }
  }

  return parsed
}

export interface MainDeps {
  /** 注入体检实现（测试用：不 spawn dsh、不花请求） */
  evaluate?: typeof evaluatePackage
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  deps: MainDeps = {},
): Promise<number> {
  let args: ParsedArgs
  try {
    args = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`tleval: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }

  if (args.help) {
    process.stdout.write(HELP)
    return 0
  }

  if (args.list) {
    const cards = listScoreCards()
    if (cards.length === 0) {
      process.stdout.write('还没有体检记录。先跑 `tleval <包名>`。\n')
      return 0
    }
    for (const card of cards) {
      process.stdout.write(
        `${card.pkg.padEnd(32)} ${String(card.score).padStart(3)}/100  L0=${card.layers.l0} L1=${card.layers.l1} L2=${card.layers.l2}  ${card.checkedAt}\n`,
      )
    }
    return 0
  }

  if (args.report !== null) {
    const card = loadScoreCard(args.report)
    if (!card) {
      process.stderr.write(`tleval: 没有 ${args.report} 的体检记录（${scorePath(args.report)}）\n`)
      return 1
    }
    process.stdout.write(args.json ? `${JSON.stringify(card, null, 2)}\n` : `${renderCard(card)}\n`)
    return 0
  }

  if (args.pkg === null) {
    process.stderr.write(HELP)
    return 2
  }

  const card = await (deps.evaluate ?? evaluatePackage)({
    pkg: args.pkg,
    pkgDir: args.pkgDir ?? undefined,
    live: args.live,
    baseline: args.baseline,
    egress: args.egress,
    save: args.save,
    bootTimeoutMs: args.timeoutSec ? Math.round(args.timeoutSec * 1000) : undefined,
    onProgress: (message) => {
      // 进度永远走 stderr：--json 时 stdout 只留 JSON，但人还得看得见跑到哪了
      process.stderr.write(`· ${message}\n`)
    },
  })

  if (args.json) {
    process.stdout.write(`${JSON.stringify(card, null, 2)}\n`)
  } else {
    process.stdout.write(`${renderCard(card)}\n`)
    if (args.save) {
      // 不降级覆盖时磁盘上的卡不会变，这里别谎报「已落盘」
      const onDisk = loadScoreCard(card.pkg)
      if (onDisk?.checkedAt === card.checkedAt) {
        process.stdout.write(`\n卡已落盘：${scorePath(card.pkg)}\n`)
      } else if (onDisk) {
        process.stdout.write(
          `\n磁盘上的卡没动（仍是 ${onDisk.checkedAt} 的完整体检）：${scorePath(card.pkg)}\n`,
        )
      }
    }
  }

  const fatal = card.violations.some(
    (violation) =>
      violation.kind === 'patch-parse' ||
      violation.kind === 'patch-missing' ||
      violation.kind === 'not-mounted' ||
      violation.kind === 'package-missing',
  )
  return fatal ? 1 : 0
}

// 直接执行（bin / `node dist/cli.js`）时立刻跑；被 import 时不跑（测试用）
const invokedDirectly =
  typeof process.argv[1] === 'string' && /(?:^|[\\/])(cli|tleval)(\.js|\.cjs|\.mjs)?$/.test(process.argv[1])

if (invokedDirectly) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      process.stderr.write(`tleval: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
      process.exitCode = 1
    })
}

export { parseArgs, summarizeCard }
