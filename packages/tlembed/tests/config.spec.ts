// packages/tlembed/tests/config.spec.ts
//
// 配置归一化的纯函数契约。全是「用户手改坏了也不至于让嵌入服务绑错端口」的兜底路径，
// 因此每条都要断言「坏值 → 默认值」，而不是只断言「好值 → 好值」。
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CONFIG_DEFAULTS,
  Config as ConfigSchema,
  DEFAULT_DIM,
  DEFAULT_MODEL_DIR,
  DEFAULT_PORT,
  RECOMMENDED_MODEL_ID,
  defaultSidecarScript,
  liveConfig,
  resolveModelDir,
  resolveNumber,
  resolvePort,
  resolvePythonPath,
} from '../src/config.js'

describe('config 归一化', () => {
  it('空白 modelDir 回落到默认目录', () => {
    expect(resolveModelDir(undefined)).toBe(DEFAULT_MODEL_DIR)
    expect(resolveModelDir({})).toBe(DEFAULT_MODEL_DIR)
    expect(resolveModelDir({ modelDir: '   ' })).toBe(DEFAULT_MODEL_DIR)
    expect(resolveModelDir({ modelDir: '  D:/Models/bge  ' })).toBe('D:/Models/bge')
    expect(path.basename(DEFAULT_MODEL_DIR)).toBe('bge-small-zh-v1.5')
  })

  it('空白 pythonPath 回落到默认解释器', () => {
    expect(resolvePythonPath(undefined)).toBe(CONFIG_DEFAULTS.pythonPath)
    expect(resolvePythonPath({ pythonPath: '' })).toBe(CONFIG_DEFAULTS.pythonPath)
    expect(resolvePythonPath({ pythonPath: 'C:/py/python.exe' })).toBe('C:/py/python.exe')
  })

  it('resolveNumber 夹紧越界并兜底非数值', () => {
    expect(resolveNumber(undefined, 30, 5, 200)).toBe(30)
    expect(resolveNumber(null, 30, 5, 200)).toBe(30)
    expect(resolveNumber(Number.NaN, 30, 5, 200)).toBe(30)
    expect(resolveNumber('', 30, 5, 200)).toBe(30)
    expect(resolveNumber(true, 30, 5, 200)).toBe(30)
    expect(resolveNumber({}, 30, 5, 200)).toBe(30)
    expect(resolveNumber('60', 30, 5, 200)).toBe(60)
    expect(resolveNumber(1, 30, 5, 200)).toBe(5)
    expect(resolveNumber(999, 30, 5, 200)).toBe(200)
  })

  it('resolvePort 默认 17890，接受数字字符串，小数取整，越界夹到合法端口', () => {
    expect(DEFAULT_PORT).toBe(17890)
    expect(resolvePort(undefined)).toBe(17890)
    expect(resolvePort({})).toBe(17890)
    expect(resolvePort({ port: 18000 })).toBe(18000)
    expect(resolvePort({ port: '18001' as unknown as number })).toBe(18001)
    expect(resolvePort({ port: 18002.9 })).toBe(18002)
    expect(resolvePort({ port: Number.NaN })).toBe(17890)
    expect(resolvePort({ port: 1 })).toBe(1)
    expect(resolvePort({ port: 70000 })).toBe(65535)
    expect(resolvePort({ port: 0 })).toBe(1)
  })

  it('defaultSidecarScript 拼出 <pkgRoot>/sidecar/server.py', () => {
    expect(defaultSidecarScript('C:/pkg').replace(/\\/g, '/')).toBe('C:/pkg/sidecar/server.py')
  })

  it('liveConfig 每次回读 fiber.config，读不到才退回装配参数', () => {
    const initial = { ...CONFIG_DEFAULTS }
    const ctx: { fiber?: { config?: unknown } } = { fiber: { config: { port: 18000 } } }
    const read = liveConfig(ctx, initial)
    expect(read().port).toBe(18000)
    ctx.fiber!.config = { port: 18001 }
    expect(read().port).toBe(18001)
    expect(liveConfig({}, initial)()).toBe(initial)
    expect(liveConfig(null, initial)()).toBe(initial)
  })

  it('schema 声明服务器所需字段并给默认值', () => {
    const parsed = ConfigSchema({} as never) as Record<string, unknown>
    expect(parsed).toMatchObject({
      enabled: true,
      port: DEFAULT_PORT,
      pythonPath: 'python',
      idleTimeoutSec: 600,
      threads: 2,
      maxRestarts: 2,
      autoStart: true,
    })
  })

  it('Schemastery 对未知键是透传保留：旧配置里的召回/重建键不会被拒绝，也不再被本包读取', () => {
    const legacy = { mode: 'hybrid', topK: 8, minScore: 0.2, reindexRequestAt: 1730000000000, enabled: false }
    const parsed = ConfigSchema(legacy as never) as Record<string, unknown>
    expect(parsed.enabled).toBe(false)
    expect(parsed.mode).toBe('hybrid')
    expect(parsed.topK).toBe(8)
    expect(parsed.minScore).toBe(0.2)
    expect(parsed.reindexRequestAt).toBe(1730000000000)
  })

  it('DEFAULT_DIM 与 bge-small-zh-v1.5 一致（512），推荐模型身份就是 bge 模型名', () => {
    expect(DEFAULT_DIM).toBe(512)
    expect(RECOMMENDED_MODEL_ID).toBe('bge-small-zh-v1.5')
  })
})
