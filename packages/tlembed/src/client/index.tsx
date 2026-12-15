// packages/tlembed/src/client/index.tsx
//
// 客户端入口：把「向量检索」分区挂进设置页。
//
// 宿主契约（与 packages/tlmemory/src/client/settings.tsx 同源）：
//   - ctx.slots.inject('settings.section', cb) / ctx.slots.register(spec, Component)
//   - ctx.locale.register(ns, { zh, en }) / ctx.locale.bind(ns)
//   - ctx.remote.settings.describe() / mutate(ns, ops, revision)
// 客户端 ctx 是白名单代理：不在 inject 里的服务名一读就抛，所以这里每个服务都
// 单独 try/catch，缺一个就少挂一块，绝不让整个客户端加载失败。
import React from 'react'
import type { ReactNode } from 'react'
import type { ClientContextLike, RemoteSettingsLike } from './host.js'
import { SETTINGS_LOCALE_NS, SETTINGS_SECTION_ID, SETTINGS_SECTION_ORDER, SETTINGS_NS } from './model.js'
import { DICTIONARIES } from './i18n.js'
import { TlembedSettingsSection } from './SettingsPage.js'
import { tlSettingsTabs } from './settings-tab.js'

export const inject = ['slots', 'locale', 'remote', 'remote.settings']

function warn(ctx: ClientContextLike, message: string): void {
  try {
    const logger = ctx.get('logger') as { warn?: (text: string) => void } | undefined
    logger?.warn?.(`[tlembed] ${message}`)
  } catch {
    // logger 也不可用时静默：客户端日志不是功能的一部分
  }
}

export function apply(ctx: ClientContextLike): () => void {
  const disposers: Array<() => void> = []
  let disposed = false

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const entry of disposers.splice(0)) {
      try {
        entry()
      } catch {
        // 单个 disposer 失败不影响其余
      }
    }
  }

  let t: (key: string) => string = (key) => key
  try {
    if (ctx.locale !== undefined) {
      disposers.push(ctx.locale.register(SETTINGS_LOCALE_NS, DICTIONARIES))
      t = ctx.locale.bind(SETTINGS_LOCALE_NS)
    }
  } catch (error) {
    warn(ctx, `locale 注册失败：${error instanceof Error ? error.message : String(error)}`)
  }

  let remoteSettings: RemoteSettingsLike | undefined
  try {
    remoteSettings = ctx.remote?.settings
  } catch (error) {
    warn(ctx, `remote.settings 不可用：${error instanceof Error ? error.message : String(error)}`)
  }
  if (remoteSettings === undefined) warn(ctx, 'remote.settings 缺失，面板将显示「命名空间未找到」')

  try {
    if (ctx.slots === undefined) {
      warn(ctx, 'slots 服务缺失，设置分区不会注册')
    } else {
      const slots = ctx.slots
      const ownComponent = (raw: unknown): ReactNode => {
        const props = (raw ?? {}) as Record<string, unknown>
        const settings = props['settings'] as RemoteSettingsLike | undefined
        const translate = props['t'] as ((key: string) => string) | undefined
        return <TlembedSettingsSection settings={settings ?? remoteSettings} t={translate ?? t} />
      }
      // 合流中心在装时只贡献页签；不在装时 mountOwnSection 挂回独立栏目。
      disposers.push(
        tlSettingsTabs.publish({
          id: SETTINGS_SECTION_ID,
          order: SETTINGS_SECTION_ORDER,
          label: () => t('nav'),
          render: ownComponent,
          mountOwnSection: () =>
            slots.inject('settings.section', () =>
              slots.register(
                {
                  name: 'settings.section',
                  id: SETTINGS_SECTION_ID,
                  order: SETTINGS_SECTION_ORDER,
                  label: () => t('nav'),
                  locale: SETTINGS_LOCALE_NS,
                  inject: () => ({ settings: remoteSettings, t }),
                },
                ownComponent,
              ),
            ),
        }),
      )
    }
  } catch (error) {
    warn(ctx, `settings.section 注册失败：${error instanceof Error ? error.message : String(error)}`)
  }

  try {
    ctx.effect(() => dispose, `tlembed: settings section (${SETTINGS_NS})`)
  } catch (error) {
    warn(ctx, `effect 托管失败：${error instanceof Error ? error.message : String(error)}`)
  }

  return dispose
}
