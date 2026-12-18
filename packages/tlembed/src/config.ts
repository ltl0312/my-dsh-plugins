// packages/tlembed/src/config.ts
//
// 插件配置的唯一定义处（schema + 默认值 + 运行期读取）。
//
// 为什么这么写：
//   1. 宿主设置页 `SettingsForms.describe()` 取 `entry.fiber.runtime.Config` 渲染表单，
//      所以这里必须导出 `Config`；
//   2. 设置页**只显示** `meta.volatile === true` 的字段 —— 每个字段都套 `volatile()`，
//      漏标 = 用户在 GUI 里看不到、也存不进去；
//   3. 客户端浏览器半边不 import 本文件（含 node:path / node:fs），面板只从 schema 投影
//      里拿字段。
//
// 本插件只负责把一个本地 OpenAI 兼容嵌入服务跑起来；检索策略、索引与重嵌由调用方
// （dsh-prime-memory）自己管理，所以这里没有任何召回模式 / topK / 重建索引字段。
// Schemastery 对对象里的未知键是「透传保留」而不是拒绝：旧配置里残留的召回参数会原样
// 留在宿主存储里，但本文件不再声明也不再读取它们，设置页只渲染下面声明的字段。
import path from 'node:path'
import Schema from 'schemastery'

/**
 * 默认模型目录。
 *
 * 模型权重约 24MB，计划书明确要求放 `C:\Models`；路径写死在代码里而**不**写进
 * schema.default，避免「A 机器的绝对路径被存进配置带到 B 机器」。
 */
export const DEFAULT_MODEL_DIR = 'C:\\Models\\bge-small-zh-v1.5'

/** 兜底维度：模型目录里没有 manifest.json 时用它（bge-small-zh-v1.5 固定 512）。 */
export const DEFAULT_DIM = 512

/** HTTP 服务默认端口（仅监听 127.0.0.1）。 */
export const DEFAULT_PORT = 17890

/** 推荐的调用方模型身份：就是 bge 模型自身 id，与 resolveModelIdentity 的返回值一致。 */
export const RECOMMENDED_MODEL_ID = 'bge-small-zh-v1.5'

export interface Config {
  /** 总开关：关掉等于「没装本插件」，不监听端口、不拉起侧车。 */
  enabled?: boolean
  /** HTTP 监听端口（仅绑 127.0.0.1，默认 17890）。 */
  port?: number
  /** Python 解释器（可写绝对路径；默认走 PATH 上的 `python`）。 */
  pythonPath?: string
  /** 模型目录（含 model.onnx + tokenizer.json + manifest.json）。 */
  modelDir?: string
  /** 侧车脚本覆盖路径；留空使用包内 sidecar/server.py。 */
  sidecarScript?: string
  /** 空闲多少秒后侧车自行退出（默认 600s = 10 分钟；下次请求按需重启）。 */
  idleTimeoutSec?: number
  /** onnxruntime 的 intra-op 线程数（默认 2：本机内存紧张，别抢满核）。 */
  threads?: number
  /** 崩溃后最多自动重启几次（默认 2，超过就停在 degraded 并在状态里报出来）。 */
  maxRestarts?: number
  /** 插件激活时是否自动预热侧车（关掉后首个嵌入请求到达时按需拉起）。 */
  autoStart?: boolean
}

export const CONFIG_DEFAULTS = {
  enabled: true,
  port: DEFAULT_PORT,
  pythonPath: 'python',
  idleTimeoutSec: 600,
  threads: 2,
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
      .description('总开关。关闭后不监听端口、不拉起侧车'),
  ),
  port: volatile(
    Schema.number()
      .min(1)
      .max(65535)
      .default(CONFIG_DEFAULTS.port)
      .description('本地 OpenAI 兼容嵌入服务的监听端口，仅绑定 127.0.0.1（默认 17890）'),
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
      .description('侧车空闲多少秒后自行退出（默认 600 秒；退出后下次请求会按需重启）'),
  ),
  threads: volatile(
    Schema.number().default(CONFIG_DEFAULTS.threads).description('onnxruntime 线程数（默认 2）'),
  ),
  maxRestarts: volatile(
    Schema.number().default(CONFIG_DEFAULTS.maxRestarts).description('崩溃后最多自动重启次数（默认 2）'),
  ),
  autoStart: volatile(
    Schema.boolean()
      .default(CONFIG_DEFAULTS.autoStart)
      .description('插件激活时在后台预热侧车（关闭后首个嵌入请求到达时按需拉起）'),
  ),
})

/** 读取函数：每次调用都回读宿主当前配置，绝不返回装配期的冻结快照。 */
export type ConfigReader = () => Config

/**
 * 构造「运行期实时配置」读取器。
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

/** 数值字段的归一化：非有限数 / 越界一律回默认值。 */
export function resolveNumber(value: unknown, fallback: number, min: number, max: number): number {
  // null / undefined / 空白串 / 布尔 / 对象都不是「用户填的数字」：直接回默认值。
  // 若交给 Number() 处理，`null → 0` 会被夹到 min，等于悄悄把「没填」变成「填了最小值」。
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return fallback
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

/**
 * 归一化监听端口：非法或越界回默认端口；小数取整。
 * 端口是整数资源（也是 urlsafe），不能让 schema 之外的脏数据变成奇怪的值。
 */
export function resolvePort(config: Config | undefined): number {
  const value = resolveNumber(config?.port, DEFAULT_PORT, 1, 65535)
  return Math.trunc(value)
}

/** 侧车脚本默认位置：`<pkgRoot>/sidecar/server.py`（dist/index.js 的上一级）。 */
export function defaultSidecarScript(packageRoot: string): string {
  return path.join(packageRoot, 'sidecar', 'server.py')
}
