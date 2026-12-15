// packages/tleval/src/probe-boot.ts
//
// L1 装载探针：在一个一次性 DSH_HOME 里真的启动一次 headless 会话。
//
// 为什么 L0 不够：`--dump-config` 只合并配置、不做模块解析。一个 dist 缺失、
// 入口写错、或 apply() 抛异常的包，L0 一样绿。L1 才能回答「装上了没有」。
//
// 代价与纪律（计划书 §5、§9）：
//   - 一次 L1 = 一次真实模型请求 = 真花钱，所以**默认关闭**，只有 --live 才跑；
//   - 输出里的 OK 是模型回的，不是我们伪造的；退出码非 0 也不等于插件有问题
//     （断网、凭据失效都会这样），所以失败必须**分类**，分类结果要带 reason。

import { defaultRun, resolveDshCommand, type CommandSpec, type RunFn, type RunResult } from './run.js'
import type { Sandbox } from './sandbox.js'
import type { Violation } from './types.js'

export type BootFailureKind = 'network' | 'credential' | 'not-activated' | 'timeout' | 'boot-failed' | 'internal'

export interface BootProbeOptions {
  sandbox: Sandbox
  /**
   * 要装进这次会话的补丁文件。
   *
   * 必须传：L1 的存在意义是「插件能不能装上去」，不给 --patch 就只是又把
   * 空手套白狼的宿主启动了一遍——那样每次体检都会得到「L1 ok」的假绿。
   */
  patchPath?: string
  /** 发给会话的首条用户消息；越短越省钱 */
  prompt?: string
  timeoutMs?: number
  run?: RunFn
  dsh?: CommandSpec
}

export interface BootProbeResult {
  ok: boolean
  /**
   * 卡片 L1 行要显示的那个数字。
   *
   * 成功时是「spawn → 首字节」，那是「宿主多久起来的」；失败时必须是**总耗时**，
   * 否则超时会显示成首字节时间（实测 tlcost：首字节 8.7s、真实等待 126s，卡片却写
   * 5,384ms），一眼看去像「5 秒就崩了」，把最关键的「它一直没结束」这个事实抹掉。
   */
  ms: number | null
  /** spawn → 首字节毫秒；一次输出都没有时为 null */
  firstByteMs: number | null
  totalMs: number
  exitCode: number | null
  stdoutTail: string
  stderrTail: string
  failure: { kind: BootFailureKind; reason: string } | null
  violations: Violation[]
}

const DEFAULT_PROMPT = 'reply with the single word OK'

function tail(text: string, max = 800): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max)}`
}

/**
 * 从宿主的启动失败报告里抠出「谁没起来、为什么」。
 *
 * 宿主的真实文本长这样（实测 0.2.1-rc.2）：
 *
 *   dsh: startup failed: 1 required plugin did not activate
 *   Failed plugins (1):
 *     agent-loop (required)
 *       Package: @deepseek-ai/dsh-agent-loop
 *       Error: prompt variable "cwd" is already registered …
 *
 * 只报一句「装不上」等于没说：人要知道是哪个插件、因为什么。认不出来就返回
 * null，让调用方退回笼统说法，绝不编造。
 */
export function describeActivationFailure(text: string): string | null {
  interface Entry {
    name: string
    pkg?: string
    error?: string
  }

  const blocks: string[] = []
  let current: Entry | null = null

  const flush = (): void => {
    if (!current) return
    const who = current.pkg ? `${current.name} (${current.pkg})` : current.name
    blocks.push(current.error ? `${who} 未激活：${current.error}` : `${who} 未激活`)
    current = null
  }

  for (const line of text.split(/\r?\n/)) {
    const head = /^\s{2}(\S+) \((?:required|optional)\)\s*$/.exec(line)
    if (head) {
      flush()
      current = { name: head[1]! }
      continue
    }
    if (!current) continue
    const pkg = /^\s{2,}Package:\s*(\S+)\s*$/.exec(line)
    if (pkg) {
      current.pkg = pkg[1]!
      continue
    }
    const error = /^\s{2,}Error:\s*(.+?)\s*$/.exec(line)
    if (error) current.error = error[1]!
  }
  flush()

  const failedImport = /([^\s:]+): failed to import\b/.exec(text)
  if (failedImport) blocks.push(`${failedImport[1]} 无法 import（产物缺失或入口写错）`)

  if (blocks.length === 0) return null
  return blocks.slice(0, 2).join('；')
}

/**
 * 把一次失败的 L1 归到具体原因上。
 *
 * 分错的代价很高：把「断网」报成「插件坏了」会让人白白去改包。所以这里按
 * 宿主的真实报错文本匹配，匹配不上才落到 boot-failed。
 */
export function classifyBootFailure(result: RunResult): { kind: BootFailureKind; reason: string } {
  const text = `${result.stderr}\n${result.stdout}`

  if (result.timedOut) {
    return {
      kind: 'timeout',
      reason: `headless 会话超时未结束（已杀进程树）。可能是模型端点在等超时；先用 --timeout 放大或检查网络`,
    }
  }

  if (/MISSING_CREDENTIAL|no API key|invalid[_ ]?api[_ ]?key|incorrect api key|401|403|unauthori[sz]ed|authentication/i.test(text)) {
    return {
      kind: 'credential',
      reason: '沙箱里没有可用的模型凭据（或凭据被端点拒绝）——复制 settings.yaml / .credentials.yaml 失败，或该 provider 需要环境变量',
    }
  }

  const activation = describeActivationFailure(text)
  if (activation) {
    return {
      kind: 'not-activated',
      reason: `宿主启动时没能把插件栈装起来：${activation}（这正是只跑 L0 会漏掉的结论）`,
    }
  }

  if (/failed to import|did not activate|Cannot find module|ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED|SyntaxError/i.test(text)) {
    return {
      kind: 'not-activated',
      reason:
        '宿主报告有挂载项没能激活（stderr 里有 did not activate / failed to import），但认不出具体条目——详见卡片里 l1 的原始输出',
    }
  }

  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up|network error|TLS/i.test(text)) {
    return {
      kind: 'network',
      reason: '宿主起来了但连不上模型端点（DNS/连接/证书）——与本插件无关，换个网络或端点再测',
    }
  }

  if (result.spawnError) {
    return { kind: 'internal', reason: `无法启动 dsh：${result.spawnError}。检查 TLEVAL_DSH_BIN 或 PATH` }
  }

  return {
    kind: 'boot-failed',
    reason: `headless 会话以退出码 ${result.exitCode ?? 'null'} 结束，且不属于已知类别，详见 stderr`,
  }
}

/** 跑一次 L1 */
export async function probeBoot(options: BootProbeOptions): Promise<BootProbeResult> {
  const run = options.run ?? defaultRun
  const dsh = options.dsh ?? resolveDshCommand()
  const timeoutMs = options.timeoutMs ?? 120_000
  const prompt = options.prompt ?? DEFAULT_PROMPT

  const spec: CommandSpec = {
    ...dsh,
    args: [
      ...dsh.args,
      '--profile',
      options.sandbox.profileName,
      ...(options.patchPath ? ['--patch', options.patchPath] : []),
      'headless',
      prompt,
    ],
  }

  const result = await run(spec, {
    env: { ...process.env, DSH_HOME: options.sandbox.home },
    cwd: options.sandbox.root,
    timeoutMs,
  })

  const stdoutTail = tail(result.stdout)
  const stderrTail = tail(result.stderr)
  // 退出码 0 不等于装上了：宿主对「拿到挂载项但 import 不起来」只打一行
  // `1 entry did not activate / <pkg>: failed to import` 警告然后照常开会话。
  // 这类假绿必须当场判负，否则 L1 又退化成 L0。
  const activationBroken = /did not activate|failed to import|ERR_MODULE_NOT_FOUND|Cannot find module/i.test(
    `${result.stderr}\n${result.stdout}`,
  )
  const ok = !result.timedOut && !result.spawnError && result.exitCode === 0 && !activationBroken

  if (ok) {
    return {
      ok: true,
      ms: result.firstByteMs ?? result.ms,
      firstByteMs: result.firstByteMs,
      totalMs: result.ms,
      exitCode: result.exitCode,
      stdoutTail,
      stderrTail,
      failure: null,
      violations: [],
    }
  }

  const failure = classifyBootFailure(result)
  // 超时行必须带上「等了多久、首字节多久」：这两个数字决定下一步是放大 --timeout
  // 还是去查插件为什么让会话不结束。
  const reason =
    failure.kind === 'timeout' && result.timedOut
      ? `headless 会话 ${(timeoutMs / 1000).toFixed(0)}s 内没有结束（首字节 ${
          result.firstByteMs === null ? '无' : `${(result.firstByteMs / 1000).toFixed(1)}s`
        }，已杀进程树）。模型可能仍在推理，也可能是插件让会话退不出来；先用 --timeout 放大再判定`
      : failure.reason
  return {
    ok: false,
    ms: result.ms,
    firstByteMs: result.firstByteMs,
    totalMs: result.ms,
    exitCode: result.exitCode,
    stdoutTail,
    stderrTail,
    failure: { kind: failure.kind, reason },
    violations: [
      {
        kind: failure.kind === 'not-activated' ? 'boot-failed' : failure.kind,
        layer: 'l1',
        reason,
        detail: stderrTail.length > 0 ? stderrTail : stdoutTail,
        penalty: 0,
      },
    ],
  }
}
