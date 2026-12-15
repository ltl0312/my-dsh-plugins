// packages/tlsettings/src/client/host.ts
//
// 浏览器半边用到的宿主服务的**最小结构视图**。
//
// 与其它 TL 插件同一套约定：不 import 任何宿主包的类型（客户端 bundle 里不能出现
// Node 内置模块，也不该把 DSH 的内部包版本钉死），只写「我用到的那几个成员长什么样」。
//
// 运行时能 require 到的裸说明符只有 `react`（`dsh.client.external` 里同名声明）。

import type { ReactNode } from 'react'

/** `ctx.slots.register` 的 list 槽选项（dsh-client-ui-slots）。 */
export interface SlotRegisterOptions {
  name: string
  /** list 槽的席位 id；同一个 id 重复注册会被宿主判重。 */
  id: string
  /** 导航里的排序位。 */
  order?: number
  /** 显示名。传 thunk 才能跟随语言变化。 */
  label?: string | (() => string)
  /** 文案命名空间：与 `ctx.locale.register(ns, …)` 的 ns 一致。 */
  locale?: string
  /** 注入面：组件拿到的额外 props。 */
  inject?: () => Record<string, unknown>
  priority?: number
}

/** 插槽组件：owner props 与 inject 面的合并。 */
export type SlotComponent = (props: Record<string, unknown>) => ReactNode

export interface SlotsService {
  inject(name: string, callback: () => unknown): unknown
  register(options: SlotRegisterOptions, component: SlotComponent): unknown
}

export interface LocaleService {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): unknown
  bind(namespace: string): unknown
}

/**
 * 客户端 apply 拿到的 ctx。
 *
 * 客户端 ctx 是**白名单服务代理**：读一个没写进 `inject` 的服务名会直接抛。
 * 本插件只声明 `['slots', 'locale']`，故这里只建模这两个；`logger` 走
 * `ctx.get('logger')` 免声明查询。
 */
export interface ClientContextLike {
  get: (name: string) => unknown
  slots?: SlotsService
  locale?: LocaleService
  /** 0.2.1 的客户端 ctx 无条件提供；不要写 `ctx.effect?.()`。 */
  effect: (callback: () => void | (() => void), label?: string) => unknown
}
