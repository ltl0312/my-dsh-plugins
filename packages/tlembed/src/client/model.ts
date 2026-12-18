// packages/tlembed/src/client/model.ts
//
// 设置面板的**纯逻辑**：命名空间选择、字段归一化、保存计划。
//
// 这里刻意不碰 React、不碰 remote：宿主返回的形状会随版本变（老版本直接返回值、
// 新版本套 { ok, value } 信封），把这些差异收敛在纯函数里，面板组件只负责渲染。
// 配置只描述本地嵌入服务（监听端口、模型、侧车进程）；索引与重嵌由调用方
// dsh-prime-memory 自己管理。
import type { ConfigOp, RpcResponse } from './host.js'

/** 本插件在宿主 profile 里的条目 id，同时也是设置命名空间。 */
export const SETTINGS_NS = 'dsh-plugin-tlembed'
/** 命名空间兜底匹配片段（历史版本可能以别名挂载）。 */
export const SETTINGS_NS_HINT = 'tlembed'
export const SETTINGS_SECTION_ID = 'tlembed'
export const SETTINGS_SECTION_ORDER = 32
export const SETTINGS_LOCALE_NS = 'tlembed'

export interface SchemaNode {
  type?: string
  meta?: Record<string, unknown>
  dict?: Record<string, number | SchemaNode>
}

export interface NamespaceView {
  ns?: string
  revision?: number
  schema?: unknown
  value?: Record<string, unknown>
  secrets?: Array<{ path?: string; set?: boolean }>
}

export interface DescribeView {
  writable?: boolean
  hasDocument?: boolean
  namespaces?: NamespaceView[]
}

export type FieldType = 'string' | 'number' | 'boolean'

export interface FieldSpec {
  key: string
  type: FieldType
  /** 规范化后的当前值（number 转字符串；boolean 保持布尔） */
  value: string | boolean
  defaultText?: string
  hint?: string
}

export type FieldDraft = Record<string, string | boolean>

export interface SavePlan {
  patch: Record<string, unknown>
  unset: string[]
  invalid?: string
}

/** 面板上可编辑的字段顺序（不在这个列表里的 schema 字段一律不渲染）。 */
export const FIELD_ORDER: Array<{ key: string; type: FieldType }> = [
  { key: 'enabled', type: 'boolean' },
  { key: 'port', type: 'number' },
  { key: 'modelDir', type: 'string' },
  { key: 'pythonPath', type: 'string' },
  { key: 'sidecarScript', type: 'string' },
  { key: 'idleTimeoutSec', type: 'number' },
  { key: 'threads', type: 'number' },
  { key: 'maxRestarts', type: 'number' },
  { key: 'autoStart', type: 'boolean' },
]

const NUMERIC_RANGES: Record<string, { min: number; max: number; integer: boolean }> = {
  port: { min: 1, max: 65535, integer: true },
  idleTimeoutSec: { min: 30, max: 86_400, integer: true },
  threads: { min: 1, max: 8, integer: true },
  maxRestarts: { min: 0, max: 10, integer: true },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 拆 { ok, value } 信封；老宿主直接返回值时按成功处理。 */
export function unwrap<T>(
  response: RpcResponse<T> | T | undefined,
): { ok: true; value: T | undefined } | { ok: false; message: string; code?: string } {
  if (isRecord(response) && 'ok' in response) {
    const envelope = response as unknown as RpcResponse<T>
    if (envelope.ok === true) return { ok: true, value: envelope.value }
    const message = typeof envelope.error?.message === 'string' ? envelope.error.message : ''
    return { ok: false, message: message || '设置服务返回失败', code: envelope.error?.code }
  }
  return { ok: true, value: response as T | undefined }
}

/** 乐观并发冲突判定（宿主两种措辞都见过）。 */
export function isConflict(message: string): boolean {
  return message.includes('changed since it was read') || message.includes('SETTINGS_CONFLICT')
}

/**
 * 从 describe() 里挑出本插件的命名空间。
 *
 * 先精确匹配包名；落空才按「id 里含 tlembed」的唯一候选兜底。多个候选一律视为
 * 不可判定 —— 宁可提示「找不到」也不猜错命名空间写坏别人的配置。
 */
export function pickNamespace(view: DescribeView | undefined, preferred: string = SETTINGS_NS): NamespaceView | undefined {
  const namespaces = isRecord(view) && Array.isArray(view.namespaces) ? view.namespaces : []
  const exact = namespaces.find((ns) => ns?.ns === preferred)
  if (exact !== undefined) return exact
  const candidates = namespaces.filter(
    (ns) => typeof ns?.ns === 'string' && ns.ns.toLowerCase().includes(SETTINGS_NS_HINT),
  )
  return candidates.length === 1 ? candidates[0] : undefined
}

function rootNode(schema: unknown): SchemaNode | undefined {
  if (!isRecord(schema)) return undefined
  const refs = isRecord(schema.refs) ? schema.refs : undefined
  const uid = typeof schema.uid === 'number' ? schema.uid : undefined
  if (refs !== undefined && uid !== undefined) {
    const root = refs[String(uid)]
    if (isRecord(root)) return root as SchemaNode
  }
  return schema as SchemaNode
}

function resolveDictNode(schema: unknown, entry: number | SchemaNode | undefined): SchemaNode | undefined {
  if (isRecord(entry) && typeof entry.type === 'string') return entry as SchemaNode
  if (typeof entry !== 'number' || !isRecord(schema)) return undefined
  const refs = isRecord(schema.refs) ? schema.refs : undefined
  const node = refs?.[String(entry)]
  return isRecord(node) ? (node as SchemaNode) : undefined
}

function normalize(type: FieldType, raw: unknown): string | boolean {
  if (type === 'boolean') return raw === true
  if (raw === undefined || raw === null) return ''
  return String(raw)
}

/**
 * 把 schema + 运行时值转成表单字段。
 *
 * 只渲染 FIELD_ORDER 里列出的键，且**只渲染 schema 真的声明过的键**。
 * 旧配置里残留的未知键（例如早期版本的召回参数）不在这里展示，保存时也不会被改写或删除。
 */
export function fieldsFromView(view: NamespaceView | undefined): FieldSpec[] {
  const root = rootNode(view?.schema)
  const dict = isRecord(root) && isRecord(root.dict) ? root.dict : undefined
  if (dict === undefined) return []
  const values = isRecord(view?.value) ? (view?.value as Record<string, unknown>) : {}
  const fields: FieldSpec[] = []
  for (const spec of FIELD_ORDER) {
    if (!(spec.key in dict)) continue
    const node = resolveDictNode(view?.schema, dict[spec.key] as number | SchemaNode | undefined)
    const meta = isRecord(node) && isRecord(node.meta) ? node.meta : {}
    const declared = meta.default
    const raw = values[spec.key] !== undefined ? values[spec.key] : declared
    const defaultText =
      declared === undefined || declared === null || normalize(spec.type, declared) === ''
        ? undefined
        : String(normalize(spec.type, declared))
    fields.push({
      key: spec.key,
      type: spec.type,
      value: normalize(spec.type, raw),
      defaultText,
      hint: typeof meta.description === 'string' ? meta.description : undefined,
    })
  }
  return fields
}

export function draftOf(fields: FieldSpec[]): FieldDraft {
  const draft: FieldDraft = {}
  for (const field of fields) draft[field.key] = field.value
  return draft
}

export function isDirty(fields: FieldSpec[], draft: FieldDraft): boolean {
  for (const field of fields) {
    if ((draft[field.key] ?? field.value) !== field.value) return true
  }
  return false
}

/**
 * 生成保存计划。
 *
 * - string：去空白后为空 → unset（回到 schema 默认，比如 modelDir 清空即用默认模型目录）
 * - number：非有限数或越出该字段的合法范围直接返回 invalid，绝不把 NaN / 越界值写进宿主配置
 * - boolean：直接 true/false
 */
export function buildSavePlan(fields: FieldSpec[], draft: FieldDraft): SavePlan {
  const patch: Record<string, unknown> = {}
  const unset: string[] = []
  for (const field of fields) {
    const next = draft[field.key] ?? field.value
    if (next === field.value) continue
    if (field.type === 'boolean') {
      patch[field.key] = next === true
      continue
    }
    const text = String(next).trim()
    if (field.type === 'string') {
      if (text === '') unset.push(field.key)
      else patch[field.key] = text
      continue
    }
    const parsed = Number(text)
    if (text === '' || !Number.isFinite(parsed)) return { patch: {}, unset: [], invalid: field.key }
    const range = NUMERIC_RANGES[field.key]
    if (range !== undefined) {
      if (range.integer && !Number.isInteger(parsed)) return { patch: {}, unset: [], invalid: field.key }
      if (parsed < range.min || parsed > range.max) return { patch: {}, unset: [], invalid: field.key }
    }
    patch[field.key] = parsed
  }
  return { patch, unset }
}

export function resetField(field: FieldSpec, draft: FieldDraft): FieldDraft {
  const next: FieldDraft = { ...draft }
  if (field.defaultText !== undefined) {
    next[field.key] = field.type === 'boolean' ? field.defaultText === 'true' : field.defaultText
  } else {
    next[field.key] = field.type === 'boolean' ? false : ''
  }
  return next
}

/** 以当前时间戳生成 unset 计划里的路径操作。 */
export function unsetOps(paths: string[]): ConfigOp[] {
  return paths.map((key) => ({ op: 'unset' as const, path: [key] }))
}
