// packages/tlsettings/src/client/settings-tab.ts
//
// TL 设置页合流协议 —— canonical 源（唯一权威副本）。
//
// 本文件由 `tools/sync-settings-tab.mjs` 分发到各消费插件：
//   packages/tlmemory/src/client/settings-tab.ts   （原样复制）
//   packages/tlsearch/src/client/settings-tab.ts   （原样复制）
//   packages/tlembed/src/client/settings-tab.ts    （原样复制）
//   packages/tlnotify/src/client/settings-tab.ts   （原样复制）
//   packages/tlcost/src/client/settings-tab.ts     （原样复制）
//   packages/tlrp/client.js                        （esbuild 转译后按 marker 内联）
// 只改这一份，然后 `pnpm run sync:settings-tab`；`--check` 模式校验副本是否漂移。
//
// ── 为什么需要这个协议 ─────────────────────────────────────────────────────
// 宿主的 `settings.section` 是 list 槽（`{ kind: 'list', scope: 'root' }`），
// SettingsPanel 直接把 `ctx.slots.entries('settings.section')` 映射成左栏按钮，
// **每注册一条就长出一个栏目**，宿主没有分组、折叠或父子层级能力。
// 所以「把 N 个栏目并成一个」只有一条路：让其中一个注册者承载其余面板。
//
// ── 协议 ──────────────────────────────────────────────────────────────────
//   publishTlSettingsTab(entry)   插件交出自己的设置面板（含「单独安装时怎么自挂栏目」）
//   activateTlSettingsHub()       hub 挂载时调用：把所有已交出面板的插件从
//                                 settings.section 上摘下来（claim），只留 hub 自己那条
//   deactivateTlSettingsHub()     hub 卸载时调用：让它们把栏目挂回去（release）
//
// 关键性质：
//   1. **单独安装不退化**：hub 不在时，publish 立刻调用 entry.mountOwnSection()，
//      插件照旧自挂栏目，行为与合并前完全一致。
//   2. **顺序无关**：hub 先挂载 → 后到的 publish 不再自挂；插件先 publish → hub
//      挂载时把它摘掉。两种时序都收敛到「只剩一个栏目」。
//   3. **跨 bundle 单例**：每个插件的客户端 bundle 是独立的 IIFE，模块作用域不
//      共享，所以注册表挂 globalThis。六份副本必须共用同一个全局键。
//   4. **不吞异常**：mountOwnSection 的失败被隔离（一个插件挂栏目失败不能拖垮
//      hub 的其它页签），但会计数，便于排查。

/** 全局注册表键。所有副本必须一字不差。 */
const TL_SETTINGS_TABS_KEY = '__DSH_TL_SETTINGS_TABS__'

/** hub 传给页签组件的 props（宿主给 settings.section 的 props 原样转发）。 */
export interface TlSettingsTabProps {
  /** 关闭设置面板。宿主注入，页签组件可直接用来「保存并关闭」。 */
  close?: () => void
}

/** 插件交给 hub 的一个设置页签。 */
export interface TlSettingsTabEntry {
  /** 页签 id，同时是注册表键；重复 publish 同 id 会替换旧记录。 */
  id: string
  /** 页签排序，沿用各插件原来的 settings.section order。 */
  order?: number
  /** 页签标题（每次渲染取最新值，因此可以直接接 i18n 的响应式 t）。 */
  label: () => string
  /** 渲染面板。props 与宿主给 settings.section 的 props 相同。 */
  render: (props: TlSettingsTabProps) => unknown
  /**
   * hub 不在时，插件自己挂 `settings.section` 的入口。
   * 必须返回一个 disposer（通常是 `slots.inject(...)` 的返回值）。
   */
  mountOwnSection?: () => (() => void) | void
}

interface TlSettingsTabRecord {
  id: string
  order: number
  label: () => string
  render: (props: TlSettingsTabProps) => unknown
  mountOwnSection: () => (() => void) | void
  /** 当前已挂上去的栏目 disposer；null 表示没挂。 */
  off: (() => void) | null
}

export interface TlSettingsTabSnapshot {
  id: string
  order: number
  label: () => string
  render: (props: TlSettingsTabProps) => unknown
}

/** 对外暴露的注册表句柄（挂在 globalThis 上）。 */
export interface TlSettingsTabsApi {
  version: 1
  publish(entry: TlSettingsTabEntry): () => void
  activateHub(): () => void
  subscribe(listener: () => void): () => void
  getSnapshot(): TlSettingsTabSnapshot[]
  isHubActive(): boolean
  /** mountOwnSection 抛出过的次数（只用于诊断，不参与控制流）。 */
  failures(): number
}

function createTlSettingsTabs(): TlSettingsTabsApi {
  const globalObject = globalThis as unknown as Record<string, unknown>
  const existing = globalObject[TL_SETTINGS_TABS_KEY] as TlSettingsTabsApi | undefined
  if (existing && existing.version === 1) return existing

  const records = new Map<string, TlSettingsTabRecord>()
  const listeners = new Set<() => void>()
  const hub = { active: false }
  let failureCount = 0
  let snapshot: TlSettingsTabSnapshot[] = []

  function rebuild(): void {
    snapshot = [...records.values()]
      .map((record) => ({
        id: record.id,
        order: record.order,
        label: record.label,
        render: record.render,
      }))
      .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
  }

  function notify(): void {
    rebuild()
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        /* 单个订阅者出错不影响其它订阅者 */
      }
    }
  }

  function unmountOwn(record: TlSettingsTabRecord): void {
    const off = record.off
    record.off = null
    if (!off) return
    try {
      off()
    } catch {
      failureCount += 1
    }
  }

  function mountOwn(record: TlSettingsTabRecord): void {
    if (record.off || hub.active) return
    try {
      const off = record.mountOwnSection()
      record.off = typeof off === 'function' ? off : null
    } catch {
      record.off = null
      failureCount += 1
    }
  }

  const api: TlSettingsTabsApi = {
    version: 1,

    publish(entry) {
      if (!entry || typeof entry.id !== 'string' || entry.id.length === 0) {
        throw new Error('[tl-settings] publishTlSettingsTab: entry.id 必填')
      }
      if (typeof entry.render !== 'function') {
        throw new Error(`[tl-settings] publishTlSettingsTab(${entry.id}): entry.render 必须是函数`)
      }
      // 同 id 重发（HMR / 热重挂）：先把上一条的栏目摘掉，避免泄漏一个孤儿 section。
      const previous = records.get(entry.id)
      if (previous) unmountOwn(previous)

      const record: TlSettingsTabRecord = {
        id: entry.id,
        order: typeof entry.order === 'number' ? entry.order : 0,
        label: typeof entry.label === 'function' ? entry.label : () => entry.id,
        render: entry.render,
        mountOwnSection:
          typeof entry.mountOwnSection === 'function' ? entry.mountOwnSection : () => undefined,
        off: null,
      }
      records.set(record.id, record)
      mountOwn(record)
      notify()

      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        unmountOwn(record)
        if (records.get(record.id) === record) records.delete(record.id)
        notify()
      }
    },

    activateHub() {
      hub.active = true
      for (const record of records.values()) unmountOwn(record)
      notify()
      let released = false
      return () => {
        if (released) return
        released = true
        hub.active = false
        for (const record of records.values()) mountOwn(record)
        notify()
      }
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    getSnapshot() {
      return snapshot
    },

    isHubActive() {
      return hub.active
    },

    failures() {
      return failureCount
    },
  }

  rebuild()
  globalObject[TL_SETTINGS_TABS_KEY] = api
  return api
}

/** 全局单例注册表。同一个页面里所有插件拿到的都是这一个。 */
const tlSettingsTabs: TlSettingsTabsApi = createTlSettingsTabs()

export { tlSettingsTabs }
