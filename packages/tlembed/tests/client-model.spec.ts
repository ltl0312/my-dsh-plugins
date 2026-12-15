// packages/tlembed/tests/client-model.spec.ts
//
// 设置面板的纯逻辑层（src/client/model.ts）。
// 这层不碰 React、不碰 DOM，所以能在 vitest 里直接跑 —— 面板的「格式化」
// 与「保存计划」是最容易写坏宿主配置的两处，必须逐条钉住。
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
  reindexOp,
  resetField,
  unwrap,
} from '../src/client/model.js'
import type { DescribeView, FieldSpec, NamespaceView } from '../src/client/model.js'

/** 仿 schemastery toJSON() 的 { uid, refs } 引用图：dict 的值是 refs 下标。 */
const schema = {
  uid: 0,
  refs: {
    '0': {
      type: 'object',
      dict: { mode: 1, enabled: 2, modelDir: 3, idleTimeoutSec: 4, reindexRequestAt: 5 },
    },
    '1': { type: 'union', meta: { default: 'hybrid' } },
    '2': { type: 'boolean', meta: { default: true } },
    '3': { type: 'string', meta: { default: 'C:\\Models\\bge-small-zh-v1.5', description: '模型目录' } },
    '4': { type: 'number', meta: { default: 600 } },
    '5': { type: 'number', meta: { default: 0 } },
  },
} as unknown

function view(overrides: Partial<NamespaceView> = {}): NamespaceView {
  return {
    ns: SETTINGS_NS,
    revision: 7,
    schema,
    value: { mode: 'hybrid', enabled: true, modelDir: '', idleTimeoutSec: 600 },
    ...overrides,
  }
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
  it('按 FIELD_ORDER 渲染 schema 声明过的字段，且跳过 reindexRequestAt', () => {
    const fields = fieldsFromView(view())
    expect(fields.map((field) => field.key)).toEqual(['mode', 'enabled', 'modelDir', 'idleTimeoutSec'])
  })

  it('运行时值优先于 schema 默认值，数字规范化为字符串', () => {
    const fields = fieldsFromView(view({ value: { mode: 'vec', enabled: false, modelDir: 'D:/m', idleTimeoutSec: 30 } }))
    const byKey = Object.fromEntries(fields.map((field) => [field.key, field]))
    expect(byKey.mode.value).toBe('vec')
    expect(byKey.enabled.value).toBe(false)
    expect(byKey.modelDir.value).toBe('D:/m')
    expect(byKey.idleTimeoutSec.value).toBe('30')
    expect(byKey.modelDir.hint).toBe('模型目录')
  })

  it('value 缺字段时回落 schema 默认值', () => {
    const fields = fieldsFromView(view({ value: {} }))
    const byKey = Object.fromEntries(fields.map((field) => [field.key, field]))
    expect(byKey.mode.value).toBe('hybrid')
    expect(byKey.enabled.value).toBe(true)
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
    expect(draft.mode).toBe('hybrid')
    expect(isDirty(fields, draft)).toBe(false)
  })

  it('改动任一字段即 dirty', () => {
    const draft = { ...draftOf(fields), idleTimeoutSec: '120' }
    expect(isDirty(fields, draft)).toBe(true)
  })

  it('resetField 回到 schema 默认值', () => {
    const draft = { ...draftOf(fields), idleTimeoutSec: '1', enabled: false }
    expect(resetField(fieldOf(fields, 'idleTimeoutSec'), draft).idleTimeoutSec).toBe('600')
    expect(resetField(fieldOf(fields, 'enabled'), draft).enabled).toBe(true)
  })
})

function fieldOf(fields: FieldSpec[], key: string): FieldSpec {
  const found = fields.find((field) => field.key === key)
  if (found === undefined) throw new Error(`字段缺失：${key}`)
  return found
}

describe('buildSavePlan', () => {
  const fields = fieldsFromView(view())

  it('未改动时计划为空', () => {
    expect(buildSavePlan(fields, draftOf(fields))).toEqual({ patch: {}, unset: [] })
  })

  it('字符串清空 → unset（回到 schema 默认，例如 modelDir 用 C:\\Models）', () => {
    const plan = buildSavePlan(fields, { ...draftOf(fields), modelDir: '   ' })
    expect(plan).toEqual({ patch: {}, unset: ['modelDir'] })
  })

  it('数字字段解析成 number，布尔保持布尔，mode 只收枚举', () => {
    const plan = buildSavePlan(fields, {
      ...draftOf(fields),
      mode: 'vec',
      enabled: false,
      idleTimeoutSec: ' 120 ',
    })
    expect(plan).toEqual({ patch: { mode: 'vec', enabled: false, idleTimeoutSec: 120 }, unset: [] })
  })

  it('数字非法直接报 invalid，绝不把 NaN 写进配置', () => {
    expect(buildSavePlan(fields, { ...draftOf(fields), idleTimeoutSec: 'abc' })).toEqual({
      patch: {},
      unset: [],
      invalid: 'idleTimeoutSec',
    })
    expect(buildSavePlan(fields, { ...draftOf(fields), idleTimeoutSec: '' })).toEqual({
      patch: {},
      unset: [],
      invalid: 'idleTimeoutSec',
    })
  })

  it('mode 非法枚举直接报 invalid', () => {
    expect(buildSavePlan(fields, { ...draftOf(fields), mode: 'turbo' })).toEqual({
      patch: {},
      unset: [],
      invalid: 'mode',
    })
  })
})

describe('命令 op', () => {
  it('reindexOp 写配置戳作为命令通道', () => {
    expect(reindexOp(1730000000000)).toEqual({ op: 'set', path: ['reindexRequestAt'], value: 1730000000000 })
    expect(reindexOp()).toEqual({ op: 'set', path: ['reindexRequestAt'], value: expect.any(Number) })
  })
})
