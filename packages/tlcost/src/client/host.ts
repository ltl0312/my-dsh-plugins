// packages/tlcost/src/client/host.ts
//
// 浏览器半边用到的宿主服务的**最小结构视图**。
//
// 刻意不 import 任何宿主包的类型：客户端 bundle 里不能出现 Node 内置模块，也不该
// 把 DSH 的内部包版本钉死。这里只写「我用到的那几个成员长什么样」——宿主多几个
// 字段不影响我们，少一个就编译不过，这正是想要的耦合粒度。
//
// 运行时能 require 到的裸说明符只有 `react`（`dsh.client.external` 里同名声明）。

import type { ReactElement } from 'react'

/** `ctx.slots.register` 的选项：list 槽用 `id`，keyed 槽用 `key`。 */
export interface SlotRegisterOptions {
  name: string
  /** list 槽的席位 id；同一个 id 重复注册会被宿主判重。 */
  id?: string
  /** keyed 槽的 key（`sidebar.right.pane.tab` 这类）。 */
  key?: string
  order?: number
  label?: string | (() => string)
  locale?: string
  inject?: () => Record<string, unknown>
  priority?: number
}

export type SlotComponent = (props: Record<string, unknown>) => ReactElement

export interface SlotsService {
  inject(name: string, callback: () => unknown): unknown
  register(options: SlotRegisterOptions, component: SlotComponent): unknown
}

export interface LocaleService {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): unknown
  bind(namespace: string): unknown
}

/**
 * 右栏驻留卡：类型声明与卡体是两步。
 * 权威说明见 `@deepseek-ai/dsh-client-ui-sidebar-right/README.md`「Extension seats」：
 * `id` 同时是卡体与标题注册的 key，卡体缺失就是一个空 cell。
 */
export interface SidebarRightGuideEntry {
  id: string
  kind?: string
  commandId?: string
  order?: number
  title?: () => string
  description?: () => string
  icon?: unknown
}

export interface SidebarRightTabDefinition {
  id: string
  kind: string
  patterns?: string[]
  priority?: 'builtin' | 'extension' | string
  canOpen?: (resource: unknown) => boolean
  title?: (resource: unknown) => string
  guide?: SidebarRightGuideEntry[]
  keepMounted?: boolean
}

export interface SidebarRightTabsService {
  register(definition: SidebarRightTabDefinition): unknown
}

export interface SidebarRightService {
  openTab(kind: string, options?: Record<string, unknown>): unknown
  openResource?(kind: string, resource: unknown): unknown
  close?(kind?: string): unknown
  isExpanded?(): boolean
  toggleExpanded?(): unknown
}

export interface ClientContext {
  slots?: SlotsService
  locale?: LocaleService
  get?: (name: string) => unknown
  /** 等依赖就绪再回调；右栏服务由右栏插件在自己的作用域里提供，装配期可能还没就绪。 */
  inject?: (deps: string[], callback: (ctx: ClientContext) => void) => unknown
  effect?: (callback: () => unknown, label?: string) => unknown
  on?: (event: string, callback: (...args: unknown[]) => void) => unknown
  sidebarRightTabs?: SidebarRightTabsService
  sidebarRight?: SidebarRightService
}
