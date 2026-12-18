// packages/tlembed/tests/client-model.spec.ts
//
// 设置面板的纯逻辑层（src/client/model.ts）。
// 这层不碰 React、不碰 DOM，所以能在 vitest 里直接跑 —— 面板的「格式化」
// 与「保存计划」是最容易写坏宿主配置的两处，必须逐条钉住。
// 面板只暴露本地嵌入服务的字段；旧版召回参数即使还在宿主存储与 schema 投影里，
// 也不渲染、不改写，更没有重建索引命令。
import { describe, expect, it } from 'vitest'
import {
  SETTINGS_NS,
  SETTINGS_NS_HINT,
  buildSavePlan,
  draftOf,
  fieldsFromView,
  isConflict,
  isDirty,
  pickNamespace,
  resetField,
  unsetOps,
  unwrap,
} from '../src/client/model.js'
import type { DescribeView, FieldSpec, NamespaceView } from '../src/client/model.js'

/** 仿 schemastery toJSON() 的 { uid, refs } 引用图：dict 的值是 refs 下标。 */
const schema = {
  uid: 0,
  refs: {
    '0': {
      type: 'object',
      dict: {
        mode: 1,
        enabled: 2,
        modelDir: 3,
        idleTimeoutSec: 4,
        reindexRequestAt: 5,
        port: 6,
        threads: 7,
        autoStart: 8,
        topK: 9,
      },
    },
    '1': { type: 'union', meta: { default: 'hybrid' } },
    '2': { type: 'boolean', meta: { default: true } },
    '3': { type: 'string', meta: { default: 'C:/Models/bge-small-zh-v1.5', description: '模型目录' } },
    '4': { type: 'number', meta: { default: 600 } },
    '5': { type: 'number', meta: { default: 0 } },
    '6': { type: 'number', meta: { default: 17890 } },
    '7': { type: 'number', meta: { default: 2 } },
    '8': { type: 'boolean', meta: { default: true } },
    '9': { type: 'number', meta: { default: 8 } },
  },
} as unknown

function view(overrides: Partial<NamespaceView> = {}): NamespaceView {
  return {
    ns: SETTINGS_NS,
    revision: 7,
    schema,
    value: { mode: 'hybrid', enabled: true, port: 17890, modelDir: '', idleTimeoutSec: 600, autoStart: true },
    ...overrides,
  }
}

function fieldOf(fields: FieldSpec[], key: string): FieldSpec {
  const found = fields.find((field) => field.key === key)
  if (found === undefined) throw new Error(`字段缺失：${key}`)
  return found
}

describe('unwrap / isConflict', () => {
  it('拆 {ok,value} 信封，裸返回值按成功处理', () => {
    expect(unwrap({ ok: true, value: 1 })).toEqual({ ok: true, value: 1 })
    expect(unwrap(42)).toEqual({ ok: true, value: 42 })
    expect(unwrap(undefined)).toEqual({ ok: true, value: undefined })
  })

  it('失败信封带上宿主消息，缺消息时给中文兜底', () => {
    expect(unwrap({ ok: false, error: { message: 'boom' } })).toMatchObject({ ok: false, message: 'boom' })
    expect(unwrap({ ok: false })).toMatchObject({ ok: false, message: '设置服务返回失败' })
  })

  it('两种冲突措辞都能识别', () => {
    expect(isConflict('config changed since it was read')).toBe(true)
    expect(isConflict('SETTINGS_CONFLICT: revision mismatch')).toBe(true)
    expect(isConflict('boom')).toBe(false)
  })
})

describe('pickNamespace', () => {
  it('精确匹配包名优先', () => {
    const other: NamespaceView = { ns: 'dsh-plugin-other' }
    const target = view()
    const decoy: NamespaceView = { ns: 'dsh-plugin-tlembed-legacy' }
    expect(pickNamespace({ namespaces: [other, decoy, target] })).toBe(target)
  })

  it('没有精确命中时按 hint 取唯一候选', () => {
    const only: NamespaceView = { ns: 'dsh-plugin-tlembed-dev' }
    expect(pickNamespace({ namespaces: [only, { ns: 'dsh-plugin-other' }] })).toBe(only)
  })

  it('多个 hint 候选视为不可判定（不猜）', () => {
    const a: NamespaceView = { ns: 'tlembed-one' }
    const b: NamespaceView = { ns: 'tlembed-two' }
    expect(pickNamespace({ namespaces: [a, b] })).toBeUndefined()
  })

  it('没有命名空间时返回 undefined', () => {
    expect(pickNamespace(undefined)).toBeUndefined()
    expect(pickNamespace({} as DescribeView)).toBeUndefined()
    expect(pickNamespace({ namespaces: [] })).toBeUndefined()
  })

  it('hint 与包名一致（tlembed 出现在 dsh-plugin-tlembed 里）', () => {
    expect(SETTINGS_NS.includes(SETTINGS_NS_HINT)).toBe(true)
  })
})

describe('fieldsFromView', () => {
  it('只渲染 FIELD_ORDER 里的服务端字段；旧召回参数与命令戳一律不渲染', () => {
    const fields = fieldsFromView(view())
    expect(fields.map((field) => field.key)).toEqual(['enabled', 'port', 'modelDir', 'idleTimeoutSec', 'threads', 'autoStart'])
    const keys = fields.map((field) => field.key)
    for (const legacy of ['mode', 'topK', 'reindexRequestAt']) expect(keys).not.toContain(legacy)
  })

  it('运行时值优先于 schema 默认值，数字规范化为字符串', () => {
    const fields = fieldsFromView(
      view({ value: { mode: 'vec', enabled: false, port: 18000, modelDir: 'D:/m', idleTimeoutSec: 30, autoStart: false } }),
    )
    const byKey = Object.fromEntries(fields.map((field) => [field.key, field]))
    expect(byKey.enabled.value).toBe(false)
    expect(byKey.port.value).toBe('18000')
    expect(byKey.modelDir.value).toBe('D:/m')
    expect(byKey.idleTimeoutSec.value).toBe('30')
    expect(byKey.threads.value).toBe('2')
    expect(byKey.autoStart.value).toBe(false)
    expect(byKey.modelDir.hint).toBe('模型目录')
  })

  it('value 缺字段时回落 schema 默认值', () => {
    const fields = fieldsFromView(view({ value: {} }))
    const byKey = Object.fromEntries(fields.map((field) => [field.key, field]))
    expect(byKey.enabled.value).toBe(true)
    expect(byKey.enabled.defaultText).toBe('true')
    expect(byKey.port.value).toBe('17890')
    expect(byKey.port.defaultText).toBe('17890')
    expect(byKey.idleTimeoutSec.value).toBe('600')
    expect(byKey.idleTimeoutSec.defaultText).toBe('600')
  })

  it('schema 不可解析时返回空数组（面板提示而不是崩）', () => {
    expect(fieldsFromView(undefined)).toEqual([])
    expect(fieldsFromView(view({ schema: undefined }))).toEqual([])
  })
})

describe('draftOf / isDirty / resetField', () => {
  const fields = fieldsFromView(view())

  it('draft 初始等于当前值，未改动时 isDirty 为 false', () => {
    const draft = draftOf(fields)
    expect(draft.port).toBe('17890')
    expect(draft.enabled).toBe(true)
    expect(isDirty(fields, draft)).toBe(false)
  })

  it('改动任一字段即 dirty', () => {
    const draft = { ...draftOf(fields), idleTimeoutSec: '120' }
    expect(isDirty(fields, draft)).toBe(true)
  })

  it('resetField 回到 schema 默认值', () => {
    const draft = { ...draftOf(fields), idleTimeoutSec: '1', enabled: false, autoStart: false }
    expect(resetField(fieldOf(fields, 'idleTimeoutSec'), draft).idleTimeoutSec).toBe('600')
    expect(resetField(fieldOf(fields, 'enabled'), draft).enabled).toBe(true)
    expect(resetField(fieldOf(fields, 'autoStart'), draft).autoStart).toBe(true)
  })
})

describe('buildSavePlan', () => {
  const fields = fieldsFromView(view())

  it('未改动时计划为空', () => {
    expect(buildSavePlan(fields, draftOf(fields))).toEqual({ patch: {}, unset: [] })
  })

  it('字符串清空 → unset（回到 schema 默认，例如 modelDir）', () => {
    const plan = buildSavePlan(fields, { ...draftOf(fields), modelDir: '   ' })
    expect(plan).toEqual({ patch: {}, unset: ['modelDir'] })
  })

  it('绝不发旧模式/重建键：draft 里即使被塞了旧字段也只会提交当前声明的字段', () => {
    const draft = { ...draftOf(fields), modelDir: 'D:/models/bge', mode: 'vec', reindexRequestAt: 123, topK: '99' }
    const plan = buildSavePlan(fields, draft)
    expect(plan).toEqual({ patch: { modelDir: 'D:/models/bge' }, unset: [] })
    expect(plan.patch).not.toHaveProperty('mode')
    expect(plan.patch).not.toHaveProperty('reindexRequestAt')
    expect(plan.patch).not.toHaveProperty('topK')
  })

  it('数字字段解析成 number，布尔保持布尔', () => {
    const plan = buildSavePlan(fields, {
      ...draftOf(fields),
      port: ' 18001 ',
      enabled: false,
      idleTimeoutSec: ' 120 ',
      threads: '4',
      autoStart: false,
    })
    expect(plan).toEqual({
      patch: { enabled: false, port: 18001, idleTimeoutSec: 120, threads: 4, autoStart: false },
      unset: [],
    })
  })

  it('非数字 / 空串直接报 invalid，绝不把 NaN 写进配置', () => {
    for (const bad of ['abc', '']) {
      expect(buildSavePlan(fields, { ...draftOf(fields), idleTimeoutSec: bad })).toEqual({
        patch: {},
        unset: [],
        invalid: 'idleTimeoutSec',
      })
    }
  })

  it('端口必须是 1–65535 的整数，否则报 invalid', () => {
    for (const bad of ['0', '65536', '1.5', 'NaN', 'Infinity']) {
      expect(buildSavePlan(fields, { ...draftOf(fields), port: bad })).toEqual({
        patch: {},
        unset: [],
        invalid: 'port',
      })
    }
    expect(buildSavePlan(fields, { ...draftOf(fields), port: '1' })).toEqual({ patch: { port: 1 }, unset: [] })
    expect(buildSavePlan(fields, { ...draftOf(fields), port: '65535' })).toEqual({ patch: { port: 65535 }, unset: [] })
  })

  it('线程数与空闲秒数受合法范围约束', () => {
    expect(buildSavePlan(fields, { ...draftOf(fields), threads: '0' })).toEqual({ patch: {}, unset: [], invalid: 'threads' })
    expect(buildSavePlan(fields, { ...draftOf(fields), threads: '9' })).toEqual({ patch: {}, unset: [], invalid: 'threads' })
    expect(buildSavePlan(fields, { ...draftOf(fields), idleTimeoutSec: '10' })).toEqual({
      patch: {},
      unset: [],
      invalid: 'idleTimeoutSec',
    })
  })
})

describe('配置操作', () => {
  it('unsetOps 生成逐字段 unset', () => {
    expect(unsetOps(['modelDir', 'pythonPath'])).toEqual([
      { op: 'unset', path: ['modelDir'] },
      { op: 'unset', path: ['pythonPath'] },
    ])
  })
})
