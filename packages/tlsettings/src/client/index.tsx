// packages/tlsettings/src/client/index.tsx
//
// 浏览器半边：注册**唯一一个** `settings.section`（左栏叫「TL 工具箱」），
// 里面是页签栏 + 内容区。其余 TL 插件不再各自占一个栏目，而是把面板交给
// `settings-tab.ts` 里的全局注册表，由这里取来当页签渲染。
//
// 客户端 ctx 是**白名单服务代理**：`ctx.xxx` 只对 `inject` 里声明过的名字可读，
// 读未声明的会直接抛（`?.` 挡不住 throw）。本插件只声明 `['slots', 'locale']`。
//
// 客户端 `apply` 抛错会拖垮整个 web boot，所以每一步都自己兜住，失败只留一条警告。

import React from 'react'
import {
  DICTIONARIES,
  SETTINGS_LOCALE_NS,
  detectLang,
  translate,
} from './i18n.js'
import type { Lang } from './i18n.js'
import type { ClientContextLike, SlotComponent } from './host.js'
import { ensureClientStyles, removeClientStyles } from './styles.js'
import { tlSettingsTabs } from './settings-tab.js'
import type { TlSettingsTabProps, TlSettingsTabSnapshot } from './settings-tab.js'

/** 注入的宿主服务（硬依赖）：插槽 + 文案。 */
export const inject: string[] = ['slots', 'locale']

/** 左栏栏目的定位锚点：合并后全仓只剩这一个 TL 栏目。 */
export const SETTINGS_SECTION_ID = 'tlsettings'
/** 与合并前最低的那个 order 对齐（记忆 = 30），栏目位置不跳动。 */
export const SETTINGS_SECTION_ORDER = 30

/**
 * 上次停留的页签。设置面板切走再切回时 section 组件会重挂，
 * 用模块级变量记住，回来还是原来那一页。
 */
const remembered = { id: '' }

function warn(ctx: ClientContextLike, message: string, error?: unknown): void {
  try {
    const logger = ctx.get('logger') as { warn?: (message: string, error?: unknown) => void } | undefined
    logger?.warn?.(message, error)
  } catch {
    /* 连 logger 都取不到也不能再抛：这里只是打招呼。 */
  }
}

/** 跟随宿主语言。`<html lang>` / `class` 变了就重渲染。 */
function useLang(): Lang {
  const [lang, setLang] = React.useState<Lang>(() => detectLang())

  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined
    const observer = new MutationObserver(() => setLang(detectLang()))
    try {
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang', 'class'] })
    } catch {
      return undefined
    }
    return () => observer.disconnect()
  }, [])

  return lang
}

/** 订阅注册表：页签增删都即时反映，不轮询。 */
function useTabs(): TlSettingsTabSnapshot[] {
  const [tabs, setTabs] = React.useState<TlSettingsTabSnapshot[]>(() => tlSettingsTabs.getSnapshot())

  React.useEffect(() => {
    setTabs(tlSettingsTabs.getSnapshot())
    return tlSettingsTabs.subscribe(() => setTabs(tlSettingsTabs.getSnapshot()))
  }, [])

  return tabs
}

/** hub 面板：页签栏 + 当前页内容。 */
export function TlSettingsHub(props: TlSettingsTabProps): React.ReactElement {
  const tabs = useTabs()
  const lang = useLang()
  const t = (key: string): string => translate(lang, key)
  const [activeId, setActiveId] = React.useState<string>(() => remembered.id)

  // 当前页签失效（插件被卸载 / 还没发布）时退到第一页，并记住这个选择。
  const active = tabs.find((tab) => tab.id === activeId) ?? tabs[0]
  React.useEffect(() => {
    if (!active) return
    if (active.id !== remembered.id) remembered.id = active.id
    if (active.id !== activeId) setActiveId(active.id)
  }, [active, activeId])

  const tabbar = (
    <div className="tlsx-tabbar" role="tablist" aria-label={t('tablistLabel')}>
      {tabs.map((tab) => {
        const selected = active?.id === tab.id
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            className="tlsx-tab"
            aria-selected={selected}
            // 药丸式页签：只切内容，不接管键盘焦点顺序（Tab 仍按文档流走）。
            tabIndex={selected ? 0 : -1}
            onClick={() => {
              remembered.id = tab.id
              setActiveId(tab.id)
            }}
          >
            {tab.label()}
          </button>
        )
      })}
    </div>
  )

  if (!active) {
    return (
      <div className="tlsx-root">
        <div className="tlsx-empty">
          <div>{t('empty')}</div>
          <div className="tlsx-empty-hint">{t('emptyHint')}</div>
        </div>
      </div>
    )
  }

  let panel: React.ReactNode
  try {
    // 发布方的 render 是纯函数式渲染，失败只毁掉自己这一页，不能让整个设置面板白屏。
    panel = active.render({ close: props?.close }) as React.ReactNode
  } catch (error) {
    panel = (
      <div className="tlsx-empty">
        <div>{String((error as { message?: string })?.message ?? error)}</div>
      </div>
    )
  }

  return (
    <div className="tlsx-root">
      {tabbar}
      <div className="tlsx-panel" role="tabpanel">
        {panel}
      </div>
    </div>
  )
}

/** 注册时间点无关：apply 先摘掉别人的栏目，再挂自己的。 */
export function apply(ctx: ClientContextLike): void {
  const disposers: Array<() => void> = []
  const slots = ctx.slots

  try {
    ensureClientStyles()
    disposers.push(removeClientStyles)
  } catch (error) {
    warn(ctx, 'tlsettings: 注入样式失败，页签会失去外观但仍可用。', error)
  }

  // 文案：词表注册进宿主 locale（左栏名从这里来）；页面正文用本地 translator。
  let boundT: ((key: string) => string) | undefined
  try {
    const locale = ctx.locale
    if (locale && typeof locale.register === 'function') {
      const registered = locale.register(SETTINGS_LOCALE_NS, DICTIONARIES)
      if (typeof registered === 'function') disposers.push(registered as () => void)
    }
    if (locale && typeof locale.bind === 'function') {
      const bound = locale.bind(SETTINGS_LOCALE_NS)
      if (typeof bound === 'function') boundT = bound as (key: string) => string
    }
  } catch (error) {
    warn(ctx, 'tlsettings: 注册文案命名空间失败，栏目名退回内置词表。', error)
  }

  // claim：把已发布页签的插件从 settings.section 上摘下来。disposer 会在本插件
  // 卸载时把它们挂回去，因此卸载本插件不会让任何一个插件的设置页消失。
  try {
    const release = tlSettingsTabs.activateHub()
    disposers.push(release)
  } catch (error) {
    warn(ctx, 'tlsettings: 接管其它插件栏目失败，它们的栏目会继续留在左栏。', error)
  }

  try {
    const dispose = slots?.inject('settings.section', () =>
      slots.register(
        {
          name: 'settings.section',
          id: SETTINGS_SECTION_ID,
          order: SETTINGS_SECTION_ORDER,
          // `label` 传 thunk：语言变化时宿主重新取词。
          label: () => (boundT ? boundT('nav') : translate(detectLang(), 'nav')),
          locale: SETTINGS_LOCALE_NS,
        },
        TlSettingsHub as unknown as SlotComponent,
      ),
    )
    if (typeof dispose === 'function') disposers.push(dispose as () => void)
  } catch (error) {
    warn(ctx, 'tlsettings: 注册设置栏目失败。', error)
  }

  // 逆序回收：先摘自己的栏目，再 release，避免出现「别人的栏目回来了、hub 那条还在」的中间态。
  ctx.effect(
    () => () => {
      for (const dispose of [...disposers].reverse()) {
        try {
          dispose()
        } catch {
          /* 回收阶段不再抛 */
        }
      }
      disposers.length = 0
    },
    'tlsettings:settings-section',
  )
}
