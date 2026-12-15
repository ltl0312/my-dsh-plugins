// packages/tlembed/tests/config.spec.ts
//
// 配置归一化的纯函数契约。全是「用户手改坏了也不至于让召回停摆」的兜底路径，
// 因此每条都要断言「坏值 → 默认值」，而不是只断言「好值 → 好值」。
import { describe, expect, it } from 'vitest'
import {
  CHANNEL_MODES,
  CONFIG_DEFAULTS,
  DEFAULT_DIM,
  DEFAULT_MODEL_DIR,
  defaultSidecarScript,
  liveConfig,
  resolveMode,
  resolveModelDir,
  resolveNumber,
  resolvePythonPath,
} from '../src/config.js'

describe('config 归一化', () => {
  it('空白 modelDir 回落到默认目录', () => {
    expect(resolveModelDir(undefined)).toBe(DEFAULT_MODEL_DIR)
    expect(resolveModelDir({})).toBe(DEFAULT_MODEL_DIR)
    expect(resolveModelDir({ modelDir: '   ' })).toBe(DEFAULT_MODEL_DIR)
    expect(resolveModelDir({ modelDir: '  D:/Models/bge  ' })).toBe('D:/Models/bge')
  })

  it('空白 pythonPath 回落到默认解释器', () => {
    expect(resolvePythonPath(undefined)).toBe(CONFIG_DEFAULTS.pythonPath)
    expect(resolvePythonPath({ pythonPath: '' })).toBe(CONFIG_DEFAULTS.pythonPath)
    expect(resolvePythonPath({ pythonPath: 'C:/py/python.exe' })).toBe('C:/py/python.exe')
  })

  it('非法 mode 静默回落 hybrid，四个枚举原样保留', () => {
    expect(resolveMode(undefined)).toBe('hybrid')
    expect(resolveMode({ mode: 'turbo' as never })).toBe('hybrid')
    expect(resolveMode({ mode: undefined })).toBe('hybrid')
    for (const mode of CHANNEL_MODES) expect(resolveMode({ mode })).toBe(mode)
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

  it('defaultSidecarScript 拼出 <pkgRoot>/sidecar/server.py', () => {
    expect(defaultSidecarScript('C:/pkg').replace(/\\/g, '/')).toBe('C:/pkg/sidecar/server.py')
  })

  it('liveConfig 每次回读 fiber.config，读不到才退回装配参数', () => {
    const initial = { ...CONFIG_DEFAULTS }
    const ctx: { fiber?: { config?: unknown } } = { fiber: { config: { mode: 'fts' } } }
    const read = liveConfig(ctx, initial)
    expect(read().mode).toBe('fts')
    ctx.fiber!.config = { mode: 'vec' }
    expect(read().mode).toBe('vec')
    expect(liveConfig({}, initial)()).toBe(initial)
    expect(liveConfig(null, initial)()).toBe(initial)
  })

  it('DEFAULT_DIM 与 bge-small-zh-v1.5 一致（512）', () => {
    expect(DEFAULT_DIM).toBe(512)
  })
})
