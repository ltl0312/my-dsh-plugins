// packages/tleval/src/evaluator.ts
//
// 三层编排：L0 一定跑，L1/L2 只在 `live` 时跑，最后统一算分、落盘。
//
// 编排上有两个刻意的选择：
//   1. **一个沙箱**。L0 与 L1 共用同一个 DSH_HOME，L1 只是在同一个 profile 上
//      追加 headless 层与 node_modules 链接。这样 L1 失败时，L0 的结论仍然有效，
//      而不是「两个互不相干的失败」。
//   2. **L2 跟随 L1**。没有会话就没有日志，L2 只能是 skipped——绝不伪造
//      tools=[] 当成「装了但没工具」。

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { probeDump } from './probe-dump.js'
import { probeBoot } from './probe-boot.js'
import { findSessionLogs, readSessionLog } from './session-log.js'
import { attribute, loadBaseline, saveBaseline } from './baseline.js'
import { extractHostnames, probeEgress } from './egress.js'
import { resolvePackage } from './resolve-package.js'
import { computeScore } from './score.js'
import { saveScoreCard, loadScoreCard } from './store.js'
import { Sandbox, HOST_MANAGED_TOP_LEVEL } from './sandbox.js'
import { defaultRun, resolveDshCommand, type CommandSpec, type RunFn } from './run.js'
import type { EvalInput, ScoreCard, ToolInfo, Violation } from './types.js'

/** L0 只要 base 层；L1 还要 headless 层，否则没有 headless 子命令可用 */
const L0_BUNDLES = ['@deepseek-ai/dsh-base'] as const
const L1_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] as const

export interface EvaluatorOptions extends EvalInput {
  /** 注入执行器（测试用，避免真的 spawn dsh） */
  run?: RunFn
  /** 注入 dsh 启动方式（测试用） */
  dsh?: CommandSpec
  /** 是否落盘（默认 true） */
  save?: boolean
  /** 用户 DSH 目录（默认 DSH_HOME 或 ~/.dsh），只读复制用 */
  userHome?: string
  /** 先量一遍不带被测插件的同一套栈，建立基线（多花 1 次请求，结果会缓存） */
  baseline?: boolean
}

function isoNow(): string {
  return new Date().toISOString()
}

/** 读沙箱里最新一份会话观测：L2 与基线采集共用同一条路径 */
function observeLatest(home: string): { tools: ToolInfo[]; promptTokens: number | null } | null {
  const logs = findSessionLogs(home)
  if (logs.length === 0) return null
  const read = readSessionLog(logs[0]!)
  if (!read.observation) return null
  return { tools: read.observation.tools, promptTokens: read.observation.promptTokens }
}

function emptyCard(pkg: string, version: string | null): ScoreCard {
  return {
    pkg,
    version,
    layers: { l0: 'skipped', l1: 'skipped', l2: 'skipped' },
    boot: { ok: false, ms: null },
    tools: [],
    promptTokens: null,
    writes: [],
    egress: [],
    violations: [],
    score: 0,
    checkedAt: isoNow(),
    notes: [],
  }
}

/** 快照 diff：新出现的文件（内容变化也算） */
function diffSnapshots(before: Map<string, number>, after: Map<string, number>): string[] {
  const changed: string[] = []
  for (const [path, size] of after) {
    const previous = before.get(path)
    if (previous === undefined || previous !== size) changed.push(path)
  }
  changed.sort()
  return changed.slice(0, 50)
}

/**
 * 体检一个包。
 *
 * 任何一层抛异常都**不向调用方抛**：体检工具自己崩掉时，最有用的是「哪一层崩了」
 * 这张卡，而不是一段 stack trace。异常会变成 internal 违规。
 */
export async function evaluatePackage(input: EvaluatorOptions): Promise<ScoreCard> {
  const progress = input.onProgress ?? (() => undefined)
  const run = input.run ?? defaultRun
  const dsh = input.dsh ?? resolveDshCommand()
  const userHome = input.userHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')

  const info = resolvePackage(input.pkg, { cwd: input.cwd, pkgDir: input.pkgDir, home: userHome })
  if (!info) {
    const card = emptyCard(input.pkg, null)
    card.violations = [
      {
        kind: 'package-missing',
        layer: 'l0',
        reason: `解析不到包 ${input.pkg}：不在 cwd 及其上级的 node_modules、不在仓库的 packages/ 下，也不在 DSH profile 的 file: 本地依赖里。用 --pkg-dir 指目录，或用那个仓库当 cwd 再跑`,
        penalty: 40,
      },
    ]
    card.score = 0
    if (input.save !== false) saveScoreCard(card, userHome)
    return card
  }

  progress(`解析到 ${info.name} ${info.version ?? ''} → ${info.dir}`)

  const card = emptyCard(info.name, info.version)
  if (info.patchPath === null) {
    card.notes.push('包内没有 cordis.patch.yml——它不是 bundle，宿主不会装载它')
  }
  if (!info.hasTests) card.notes.push('该包无测试：体检只能证明「能装、吃多少」，不能证明「逻辑对」')
  if (info.mainEntry === null) card.notes.push('package.json 没有 main/module 字段——宿主 import 时会走目录解析，容易在打包后失效')
  if (info.mainEntry !== null && !existsSync(join(info.dir, info.mainEntry))) {
    // 入口文件缺失才是「L0 过、L1 挂」的真原因；发 dist 与否无关（有的包入口就在根目录）
    card.notes.push(`入口 ${info.mainEntry} 不存在：L0 能过，L1 会 failed to import`)
  }

  const sandbox = Sandbox.create({ label: info.name.replace(/[^A-Za-z0-9]/g, '-'), bundles: L0_BUNDLES })
  const extraViolations: Violation[] = []
  let bootRan = false
  let bootOk = false
  let bootKind: string | undefined

  try {
    // ── L0 ────────────────────────────────────────────────────────────
    progress('L0 组合树探针…')
    sandbox.linkPackage(info.name, info.dir)
    const dump = await probeDump({
      sandbox,
      pkgName: info.name,
      pkgDir: info.dir,
      timeoutMs: input.dumpTimeoutMs,
      run,
      dsh,
    })
    card.layers.l0 = 'ran'
    for (const violation of dump.violations) card.violations.push(violation)
    const l0Ok = dump.ok
    progress(l0Ok ? `L0 ok ${dump.ms}ms（${dump.entries.length} 项）` : `L0 失败：${dump.violations[0]?.reason ?? '未知'}`)

    if (l0Ok && dump.plugin) {
      const disabledNote = dump.plugin.disabled ? `id ${dump.plugin.id} 被 disabled` : `id ${dump.plugin.id}`
      card.notes.push(`组合树命中：${disabledNote}（来源 ${dump.plugin.source ?? '未知层'}）`)
    }

    // ── L1 + L2 ───────────────────────────────────────────────────────
    if (input.live === true && l0Ok) {
      sandbox.writeProfileBundles(L1_BUNDLES)
      const copied = sandbox.copyUserState(userHome)
      if (copied.length === 0) {
        extraViolations.push({
          kind: 'credential',
          layer: 'l1',
          reason: `没有从 ${userHome} 复制到 settings.yaml / .credentials.yaml——L1 会因缺凭据失败（沙箱不会写回你的目录）`,
          penalty: 8,
        })
      } else {
        card.notes.push(`沙箱内使用你的凭据副本：${copied.join(' + ')}（只读复制，未回写）`)
      }

      if (input.baseline === true) {
        progress('基线会话（1 次请求，量「同一套栈但不带这个插件」）…')
        const baseBoot = await probeBoot({ sandbox, timeoutMs: input.bootTimeoutMs, run, dsh })
        const baseObs = baseBoot.ok ? observeLatest(sandbox.home) : null
        if (baseObs && baseObs.promptTokens !== null) {
          const path = saveBaseline(userHome, {
            bundles: [...L1_BUNDLES],
            tools: baseObs.tools.map((tool) => tool.name),
            promptTokens: baseObs.promptTokens,
            createdAt: isoNow(),
          })
          card.notes.push(
            `基线已建立并缓存：${baseObs.tools.length} 工具 / ${baseObs.promptTokens} token（${path}）——之后体检不再多花请求`,
          )
        } else {
          card.notes.push(`基线会话没量到（${baseBoot.failure?.reason ?? '没有会话日志'}）；本次按整栈口径出卡`)
        }
      }

      progress('L1 装载探针（会消耗一次真实模型请求）…')
      const before = sandbox.snapshot(HOST_MANAGED_TOP_LEVEL)
      const boot = await probeBoot({ sandbox, patchPath: info.patchPath ?? undefined, timeoutMs: input.bootTimeoutMs, run, dsh })
      bootRan = true
      bootOk = boot.ok
      bootKind = boot.failure?.kind
      card.layers.l1 = 'ran'
      card.boot = { ok: boot.ok, ms: boot.ms }
      for (const violation of boot.violations) card.violations.push(violation)
      progress(boot.ok ? `L1 ok ${boot.ms ?? boot.totalMs}ms` : `L1 失败：${boot.failure?.reason ?? '未知'}`)

      if (boot.ok) {
        const after = sandbox.snapshot(HOST_MANAGED_TOP_LEVEL)
        card.writes = diffSnapshots(before, after)

        progress('L2 会话观测…')
        const logs = findSessionLogs(sandbox.home)
        if (logs.length === 0) {
          card.notes.push('会话日志没找到（sessions/**/session.v*.jsonl.zstd）——L2 无法观测')
        } else {
          const read = readSessionLog(logs[0]!)
          if (read.error) {
            card.notes.push(`会话日志读不出来：${read.error}`)
          }
          if (read.observation) {
            card.layers.l2 = 'ran'
            card.tools = read.observation.tools
            card.promptTokens = read.observation.promptTokens
            if (read.observation.model) card.notes.push(`会话模型 ${read.observation.model}`)
            if (read.failedFrames > 0) {
              card.notes.push(`zstd 帧 ${read.frames} 解出、${read.failedFrames} 帧失败（日志可能被截断）`)
            }
            progress(`L2 ok：${card.tools.length} 工具 / ${card.promptTokens} token / ${read.frames} 帧`)

            const attribution = attribute(loadBaseline(userHome, L1_BUNDLES), card.tools, card.promptTokens)
            if (attribution) {
              card.notes.push(
                `已扣除基线 ${attribution.baselinePromptTokens} token：下面的 tools[] 与 promptTokens 只算这个插件自己的增量`,
              )
              card.tools = attribution.tools
              card.promptTokens = attribution.promptTokens
            } else {
              card.notes.push(
                '未扣基线：tools[] / promptTokens 是整栈口径（宿主自带工具也算在里面）；加一次 --baseline 建立基线后即可给出净增',
              )
            }
          }
        }
      }
    } else if (input.live === true && !l0Ok) {
      card.notes.push('L0 未通过，L1/L2 跳过（先修组合树，再花请求）')
    }

    // ── egress ────────────────────────────────────────────────────────
    if (input.egress === true) {
      progress('外联域名探针…')
      const hosts = extractHostnames(info.dir)
      const probe = await probeEgress(hosts)
      card.egress = probe.hosts
      for (const host of probe.unresolved) {
        card.notes.push(`外联域名解析不到：${host}（可能是拼错的地址）`)
      }
      if (probe.hosts.length > 0) {
        extraViolations.push({
          kind: 'egress',
          layer: 'l2',
          reason: `包产物里出现 ${probe.hosts.length} 个外联主机名（仅静态提取，不代表运行时会连）；不扣分，只记录`,
          detail: probe.hosts.join(', '),
          penalty: 0,
        })
      }
    }
  } catch (error) {
    card.violations.push({
      kind: 'internal',
      layer: card.layers.l0 === 'ran' ? 'l1' : 'l0',
      reason: `体检自身异常：${error instanceof Error ? error.message : String(error)}`,
      penalty: 0,
    })
  } finally {
    sandbox.cleanup()
  }

  // 0 个工具要不要扣分，靠历史证据而不是猜包类型：
  // 上次这张卡记过工具（>0），这次一个都没有 = 回归，扣分；
  // 没有历史（首次体检/只跑 L0/--no-save）就只把「0 个工具」当事实摆出来。
  // --no-save 时故意不读历史：那个模式下不应该跟本机的旧卡片互相影响。
  const previous =
    card.layers.l1 === 'ran' && card.boot.ok && card.tools.length === 0 && input.save !== false
      ? loadScoreCard(info.name, userHome)
      : null
  const scored = computeScore({
    layers: card.layers,
    l0Ok: card.layers.l0 === 'ran' && !card.violations.some((v) =>
      v.kind === 'patch-parse' || v.kind === 'patch-missing' || v.kind === 'not-mounted',
    ),
    l0Reason: card.violations.find((v) => v.layer === 'l0')?.reason,
    boot: { ran: bootRan, ok: bootOk, kind: bootKind, reason: card.violations.find((v) => v.layer === 'l1')?.reason },
    tools: card.tools as ToolInfo[],
    promptTokens: card.promptTokens,
    writes: card.writes,
    noToolsRegression:
      previous !== null && previous.tools.length > 0
        ? { previousCount: previous.tools.length, checkedAt: previous.checkedAt }
        : undefined,
    extras: [...card.violations, ...extraViolations],
  })

  card.violations = scored.violations
  card.score = scored.score
  card.checkedAt = isoNow()

  // 不降级覆盖：这张卡要是只跑了 L0，而磁盘上已经有跑过 L1 的卡，就保留那张。
  // 否则一次随手 `tleval_run`（默认 L0）会把上一次花真钱换来的装载结论盖成 60 分，
  // 而卡片本来是「这台机器上最近一次**完整体检**」，不是「最近一次调用」。
  const existing = input.save !== false ? loadScoreCard(info.name, userHome) : null
  const keepsExisting =
    existing !== null && existing.layers.l1 === 'ran' && card.layers.l1 === 'skipped'
  if (input.save !== false && !keepsExisting) saveScoreCard(card, userHome)
  if (keepsExisting) {
    card.notes.push(
      `本次只跑了 L0（未跑 L1），磁盘上那张带装载结论的卡（${existing.checkedAt}）保留未覆盖；要看这次的静态结果用 --no-save 或 --json`,
    )
  }

  return card
}
