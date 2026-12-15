// packages/tlembed/src/config.ts
//
// 插件配置的唯一定义处（schema + 默认值 + 运行期读取）。
//
// 为什么这么写（与 tlmemory / tlsearch 同一套理由，见 packages/tlmemory/src/config.ts 顶部）：
//   1. 宿主设置页 `SettingsForms.describe()` 取 `entry.fiber.runtime.Config` 渲染表单，
//      所以这里必须导出 `Config`；
//   2. 设置页**只显示** `meta.volatile === true` 的字段 —— 每个字段都套 `volatile()`，
//      漏标 = 用户在 GUI 里看不到、也存不进去；
//   3. 客户端浏览器半边不 import 本文件（含 node:path / node:fs），面板只从 schema 投影
//      里拿字段。
import path from 'node:path'
import Schema from 'schemastery'

/** 侧车只允许这四个通道模式（对应 tlmemory 的 `ChannelMode`）。 */
export const CHANNEL_MODES = ['hybrid', 'vec', 'fts', 'off'] as const
export type ChannelModeConfig = (typeof CHANNEL_MODES)[number]

/**
 * 默认模型目录。
 *
 * 为什么不是 `~/.dsh/...`：T0 spike 量过——模型权重 24MB，而 D: 盘只剩 19G、
 * 内存只剩 3.3GiB。计划书明确要求模型放 `C:\Models`，这里照办；路径写死在代码里
 * 而**不**写进 schema.default，避免「A 机器的绝对路径被存进配置带到 B 机器」。
 */
export const DEFAULT_MODEL_DIR = 'C:\\Models\\bge-small-zh-v1.5'

/** 兜底维度：模型目录里没有 manifest.json 时用它（bge-small-zh-v1.5 固定 512）。 */
export const DEFAULT_DIM = 512

export interface Config {
  /** 总开关：关掉等于「没装本插件」，tlmemory 回到纯 FTS。 */
  enabled?: boolean
  /**
   * 通道模式：hybrid（默认，FTS+向量融合）/ vec（只走向量）/ fts（只走 FTS，
   * 但侧车照常启动，用来先建索引再切换）/ off（不启动侧车）。
   */
  mode?: ChannelModeConfig
  /** Python 解释器（可写绝对路径；默认走 PATH 上的 `python`）。 */
  pythonPath?: string
  /** 模型目录（含 model.onnx + tokenizer.json + manifest.json）。 */
  modelDir?: string
  /** 侧车脚本覆盖路径；留空使用包内 sidecar/server.py。 */
  sidecarScript?: string
  /** 空闲多少秒后侧车自行退出（默认 600s = 10 分钟，见计划书 §7 T2）。 */
  idleTimeoutSec?: number
  /** onnxruntime 的 intra-op 线程数（默认 2：本机内存紧张，别抢满核）。 */
  threads?: number
  /** 向量通道召回候选数（RRF 的输入长度，默认 30）。 */
  topK?: number
  /** 余弦相似度下限：低于它的候选直接丢弃（默认 0.35，噪声闸门）。 */
  minScore?: number
  /** 崩溃后最多自动重启几次（默认 2，超过就停在 degraded 并在状态里报出来）。 */
  maxRestarts?: number
  /** 插件激活时是否自动拉起侧车（关掉后要用 tlembed_status 的 restart 手动拉起）。 */
  autoStart?: boolean
  /**
   * 「重建索引」按钮的请求戳（毫秒时间戳，0 表示没有待处理请求）。
   *
   * 为什么用配置当命令通道：浏览器侧只有 `remote.settings` 一条 RPC，插件没有自己的
   * API 控制器；改配置会触发宿主重启本插件，于是「写时间戳 → 重启 → 执行一次」就是
   * 一条真实可用的单向命令通道。已执行过的时间戳记在 %TEMP% 的标记文件里，
   * 所以重启不会重复重建。
   */
  reindexRequestAt?: number
}

export const CONFIG_DEFAULTS = {
  enabled: true,
  mode: 'hybrid' as ChannelModeConfig,
  pythonPath: 'python',
  idleTimeoutSec: 600,
  threads: 2,
  topK: 30,
  minScore: 0.35,
  maxRestarts: 2,
  autoStart: true,
} as const

/** 标记字段为 volatile：宿主设置页据此渲染「改完即生效」的表单。 */
export function volatile<T extends Schema>(field: T): T {
  ;(field.meta as Record<string, unknown>).volatile = true
  return field
}

export const Config: Schema<Config> = Schema.object({
  enabled: volatile(
    Schema.boolean()
      .default(CONFIG_DEFAULTS.enabled)
      .description('总开关。关闭后不启动侧车，tlmemory 的召回与装本插件之前完全一致'),
  ),
  mode: volatile(
    Schema.union(
      CHANNEL_MODES.map((value) =>
        Schema.const(value).description(
          value === 'hybrid'
            ? '混合：FTS 与向量各出候选，按 RRF 融合后再叠加原有排序权重'
            : value === 'vec'
              ? '只走向量通道（短词查询本来就只有它可用）'
              : value === 'fts'
                ? '只走 FTS（侧车仍启动，可先建索引再切换）'
                : '不启动侧车（等价于卸载本插件）',
        ),
      ),
    )
      .default(CONFIG_DEFAULTS.mode)
      .description('召回通道模式'),
  ),
  pythonPath: volatile(
    Schema.string()
      .default(CONFIG_DEFAULTS.pythonPath)
      .description('Python 解释器。默认走 PATH 上的 python；可用绝对路径指定某个虚拟环境'),
  ),
  modelDir: volatile(
    Schema.string().description(
      `模型目录（含 model.onnx / tokenizer.json / manifest.json）。留空使用 ${DEFAULT_MODEL_DIR}`,
    ),
  ),
  sidecarScript: volatile(
    Schema.string().description('侧车脚本路径覆盖；留空使用本包自带的 sidecar/server.py'),
  ),
  idleTimeoutSec: volatile(
    Schema.number()
      .default(CONFIG_DEFAULTS.idleTimeoutSec)
      .description('侧车空闲多少秒后自行退出（默认 600 秒；退出后下次召回会按需重启）'),
  ),
  threads: volatile(
    Schema.number().default(CONFIG_DEFAULTS.threads).description('onnxruntime 线程数（默认 2）'),
  ),
  topK: volatile(
    Schema.number().default(CONFIG_DEFAULTS.topK).description('向量通道候选数（默认 30）'),
  ),
  minScore: volatile(
    Schema.number()
      .default(CONFIG_DEFAULTS.minScore)
      .description('余弦相似度下限，低于它的候选直接丢弃（默认 0.35）'),
  ),
  maxRestarts: volatile(
    Schema.number().default(CONFIG_DEFAULTS.maxRestarts).description('崩溃后最多自动重启次数（默认 2）'),
  ),
  autoStart: volatile(
    Schema.boolean()
      .default(CONFIG_DEFAULTS.autoStart)
      .description('插件激活时自动拉起侧车（关闭后可用 tlembed_status 的 restart 手动拉起）'),
  ),
  reindexRequestAt: volatile(
    Schema.number()
      .default(0)
      .description('重建索引请求戳（设置面板的按钮写入；执行过一次后不会被重复执行）'),
  ),
})

/** 读取函数：每次调用都回读宿主当前配置，绝不返回装配期的冻结快照。 */
export type ConfigReader = () => Config

/**
 * 构造「运行期实时配置」读取器（与 tlmemory 同款）。
 *
 * cordis 在配置变更时会把新 config 写回 fiber 并重启插件，所以装配期拿到的对象在下次
 * apply 前是旧的；优先回读 `ctx.fiber.config`，读不到才退回装配参数（单测传纯对象同样适用）。
 */
export function liveConfig(ctx: unknown, initial: Config): ConfigReader {
  const fiber = ctx !== null && typeof ctx === 'object' ? (ctx as { fiber?: { config?: unknown } }).fiber : undefined
  return () => {
    const current = fiber?.config
    return current !== null && typeof current === 'object' ? (current as Config) : initial
  }
}

/** 空白字符串视为「未配置」，回落到默认模型目录。 */
export function resolveModelDir(config: Config | undefined): string {
  const raw = typeof config?.modelDir === 'string' ? config.modelDir.trim() : ''
  return raw === '' ? DEFAULT_MODEL_DIR : raw
}

/** 空白视为默认解释器。 */
export function resolvePythonPath(config: Config | undefined): string {
  const raw = typeof config?.pythonPath === 'string' ? config.pythonPath.trim() : ''
  return raw === '' ? CONFIG_DEFAULTS.pythonPath : raw
}

/** 归一化通道模式：非法值静默回落 hybrid（设置页里手改坏了也不至于让召回停摆）。 */
export function resolveMode(config: Config | undefined): ChannelModeConfig {
  const raw = config?.mode
  return (CHANNEL_MODES as readonly string[]).includes(raw as string)
    ? (raw as ChannelModeConfig)
    : CONFIG_DEFAULTS.mode
}

/** 数值字段的归一化：非有限数 / 越界一律回默认值。 */
export function resolveNumber(value: unknown, fallback: number, min: number, max: number): number {
  // null / undefined / 空白串 / 布尔 / 对象都不是「用户填的数字」：直接回默认值。
  // 若交给 Number() 处理，`null → 0` 会被夹到 min，等于悄悄把「没填」变成「填了最小值」。
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return fallback
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

/** 侧车脚本默认位置：`<pkgRoot>/sidecar/server.py`（dist/index.js 的上一级）。 */
export function defaultSidecarScript(packageRoot: string): string {
  return path.join(packageRoot, 'sidecar', 'server.py')
}
