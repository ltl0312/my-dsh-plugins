// packages/tlembed/src/client/host.ts
//
// 宿主客户端服务的最小结构视图（与 packages/tlsearch/src/client/host.ts 同源）。
//
// 只声明本插件真正用到的成员：客户端 ctx 是**白名单代理**，读没 inject 的服务名会
// 直接抛错（`?.` 挡不住），所以类型必须与实际 inject 声明一一对应，多写一个字段就
// 可能在运行时炸。
import type { ReactNode } from 'react'

export interface SlotRegisterOptions {
  name: string
  id: string
  order?: number
  label?: string | (() => string)
  locale?: string
  inject?: () => Record<string, unknown>
  priority?: number
}

export type SlotComponent = (props: Record<string, unknown>) => ReactNode

export interface SlotsService {
  inject(name: string, callback: () => () => void): () => void
  register(options: SlotRegisterOptions, component: SlotComponent): () => void
}

export interface LocaleService {
  register(ns: string, dictionaries: Record<string, Record<string, string>>): () => void
  bind(ns: string): (key: string) => string
}

/** 设置写入操作：路径必须完整（数组下标用字符串段）。 */
export interface ConfigOp {
  op: 'set' | 'unset'
  path: string[]
  value?: unknown
}

export interface RpcResponse<T> {
  ok: boolean
  value?: T
  error?: { code?: string; message?: string }
}

export interface RemoteSettingsLike {
  describe(): Promise<unknown>
  update(ns: string, patch: Record<string, unknown>, expectedRevision?: number): Promise<unknown>
  mutate(ns: string, ops: ConfigOp[], expectedRevision?: number): Promise<unknown>
}

export interface RemoteLike {
  settings?: RemoteSettingsLike
  $on?(event: string, listener: (payload?: unknown) => void): () => void
}

/**
 * 客户端上下文。`get(name)` 是白名单代理：未 inject 的名字会抛错，因此可选服务
 * 一律用 `ctx.get` 现取并 try/catch，不要写 `ctx.xxx?.`。
 */
export interface ClientContextLike {
  get(name: string): unknown
  slots?: SlotsService
  locale?: LocaleService
  remote?: RemoteLike
  effect(callback: () => void | (() => void), label?: string): () => void
}
