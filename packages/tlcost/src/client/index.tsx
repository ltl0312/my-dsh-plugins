// packages/tlcost/src/client/index.tsx
//
// 面板：设置页一张卡 + 右栏一张驻留卡。
//
// 数据不走宿主 RPC（客户端只有 remote.settings 那三条），而是从 127.0.0.1:4893 取。
// 右栏卡必须在 `ctx.inject(['sidebarRightTabs'], …)` 里注册：那两个服务由右栏插件
// 在自己的作用域里提供，装配期读 ctx.get 拿到 undefined 就只剩一个空白标签页
// （2026-11-06 的空白标签页事故）。

import { createElement as h, useCallback, useEffect, useState, type ReactElement, type ReactNode } from 'react'
import type { ClientContext, SidebarRightService, SidebarRightTabsService, SlotComponent } from './host.js'
import { tlSettingsTabs } from './settings-tab.js'

export const inject: string[] = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight']

const ENDPOINT = 'http://127.0.0.1:4893'
const TAB_ID = 'dsh-plugin-tlcost'
const TAB_KIND = 'tlcost'
/** definition.id 是宿主取卡体的主键；kind 是旧宿主/深链的兼容格。 */
const PANE_KEYS: string[] = [TAB_ID, TAB_KIND]

interface Row {
  label: string
  tokensPerTurn: number
  occurrences: number
  share: number
  monthlyCost: number | null
}

interface Advice {
  label: string
  saving: number
  action: string
  cost: string
}

interface CalibrationDay {
  date: string
  coverage: number
  errorPct: number | null
  evaluated: boolean
}

interface Snapshot {
  window: { days: number; from: string; to: string; sessions: number; requests: number; turns: number }
  coefficient: number
  calibration: {
    estimatedTokens: number
    ledgerInputTokens: number
    errorPct: number | null
    withinTolerance: boolean
    days: CalibrationDay[]
    worstDate?: string
    ledgerFound: boolean
  }
  rows: Row[]
  context: Row[]
  totals: {
    tokensPerTurn: number
    systemTokensPerTurn: number
    historyTokensPerTurn: number
    toolsTokensPerTurn: number
    monthlyCost: number | null
    estimatedTokens: number
    toolCount: number
  }
  advice: Advice[]
  warnings: string[]
  toolTaxTotal: number
  toolTaxCount: number
}

interface BreakdownBlock {
  label: string
  tokensPerRequest: number
  share: number
}

interface BreakdownSession {
  id: string
  slug: string
  cwd?: string
  agentPreset?: string
  requests: number
  turns: number
  blocks: BreakdownBlock[]
  historyPerRequest: number
  toolsPerRequest: number
  toolCount: number
  warnings: string[]
}

interface Breakdown {
  window: { days: number; from: string; to: string }
  sessions: BreakdownSession[]
  warnings: string[]
}

/** 告警里的裸 36 字符 session id 会撑破一行：统一截成前 8 位。 */
export function shortenIds(text: string): string {
  return text.replace(/session-([0-9a-f]{8})[0-9a-f-]{4,}/gi, 'session-$1')
}

function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${(value / 1000).toFixed(1)}k`
  return Math.round(value).toLocaleString('en-US')
}

function pct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`
}

function money(value: number | null): string {
  return value === null ? '—' : `$${value.toFixed(3)}`
}

const tableStyle = { width: '100%', borderCollapse: 'collapse' as const, fontSize: 12, tableLayout: 'fixed' as const }
const thStyle = { textAlign: 'left' as const, padding: '4px 6px', opacity: 0.65, fontWeight: 500, whiteSpace: 'nowrap' as const }
const tdStyle = { padding: '3px 6px', whiteSpace: 'nowrap' as const, overflow: 'hidden', textOverflow: 'ellipsis' }
const numStyle = { ...tdStyle, textAlign: 'right' as const }
const sectionTitle = { fontSize: 12, opacity: 0.6, margin: '14px 0 4px' }
const buttonStyle = {
  fontSize: 11,
  padding: '2px 8px',
  borderRadius: 6,
  border: '1px solid rgba(127,127,127,.35)',
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
}

function rowsTable(rows: Row[], shareHeader: string): ReactElement {
  if (rows.length === 0) return h('div', { style: { opacity: 0.55, fontSize: 12 } }, '没有可归因的来源')
  return h(
    'table',
    { style: tableStyle },
    h(
      'thead',
      null,
      h(
        'tr',
        null,
        h('th', { style: thStyle }, '来源'),
        h('th', { style: { ...thStyle, textAlign: 'right' } }, '每轮 token'),
        h('th', { style: { ...thStyle, textAlign: 'right' } }, '出现轮次'),
        h('th', { style: { ...thStyle, textAlign: 'right' } }, shareHeader),
        h('th', { style: { ...thStyle, textAlign: 'right' } }, '月成本估算'),
      ),
    ),
    h(
      'tbody',
      null,
      ...rows.map((row) =>
        h(
          'tr',
          { key: row.label },
          h('td', { style: tdStyle, title: row.label }, row.label),
          h('td', { style: numStyle }, compact(row.tokensPerTurn)),
          h('td', { style: numStyle }, String(row.occurrences)),
          h('td', { style: numStyle }, pct(row.share)),
          h('td', { style: numStyle }, money(row.monthlyCost)),
        ),
      ),
    ),
  )
}

function useLoad<T>(url: string): { data: T | null; error: string | null; load: (fresh?: boolean) => void; loading: boolean } {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const load = useCallback(
    (fresh = false) => {
      setLoading(true)
      fetch(`${url}${fresh ? (url.includes('?') ? '&' : '?') + 'fresh=1' : ''}`, { cache: 'no-store' })
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          return response.json() as Promise<T>
        })
        .then((value) => {
          setData(value)
          setError(null)
        })
        .catch((reason: unknown) => setError((reason as Error).message))
        .finally(() => setLoading(false))
    },
    [url],
  )
  useEffect(() => load(false), [load])
  return { data, error, load, loading }
}

function Header(props: { title: string; onRefresh: () => void; loading: boolean; extra?: ReactNode }): ReactElement {
  return h(
    'div',
    { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 } },
    h('div', { style: { fontSize: 13, fontWeight: 600, flex: 1 } }, props.title),
    props.extra ?? null,
    h('button', { style: buttonStyle, onClick: props.onRefresh, disabled: props.loading }, props.loading ? '刷新中…' : '刷新'),
  )
}

function Card(props: { snap: Snapshot }): ReactElement {
  const snap = props.snap
  const top3 = snap.rows.slice(0, 3).map((row) => `${row.label} ${pct(row.share)}`).join(' · ')
  const advice = snap.advice[0]
  return h(
    'div',
    {
      style: {
        border: '1px solid rgba(127,127,127,.25)',
        borderRadius: 10,
        padding: '10px 12px',
        marginBottom: 14,
        lineHeight: 1.8,
        fontSize: 12,
        background: 'rgba(127,127,127,.06)',
      },
    },
    h('div', null, `系统提示总量 ${compact(snap.totals.systemTokensPerTurn)} tok/轮（估算，系数 ×${snap.coefficient.toFixed(3)}）`),
    h('div', null, `Top3：${top3.length > 0 ? top3 : '—'}`),
    h('div', { style: { opacity: 0.85 } }, advice === undefined ? '→ 没有可建议的收缩项' : `→ ${advice.action}，代价：${advice.cost}`),
  )
}

function Footer(props: { snap: Snapshot }): ReactElement {
  const snap = props.snap
  const calibration = snap.calibration
  const calibrationText =
    calibration.worstDate === undefined
      ? '无日可对拍（覆盖率不足或当天还没结算）'
      : `按天对拍最差 ${pct(Math.abs(calibration.errorPct ?? 0))} @${calibration.worstDate}${calibration.withinTolerance ? '' : '（超线）'}`
  return h(
    'div',
    { style: { fontSize: 11, opacity: 0.7, lineHeight: 1.7, marginTop: 10 } },
    h('div', null, `窗口 ${snap.window.from} → ${snap.window.to}（${snap.window.days} 天） · ${snap.window.sessions} 会话 / ${snap.window.requests} 请求 / ${snap.window.turns} 轮`),
    h(
      'div',
      null,
      `每请求固定输入 ${compact(snap.totals.tokensPerTurn)} tok（提示 ${compact(snap.totals.systemTokensPerTurn)} / 历史 ${compact(snap.totals.historyTokensPerTurn)} / 工具 ${compact(snap.totals.toolsTokensPerTurn)}）· 工具 ${snap.totals.toolCount} 个 ${compact(snap.toolTaxTotal)} tok`,
    ),
    h('div', null, `估算 ${compact(calibration.estimatedTokens)} · 账本 ${compact(calibration.ledgerInputTokens)} · ${calibrationText}`),
    h('div', null, `月成本估算合计 ${money(snap.totals.monthlyCost)}（按 ${snap.window.days} 天外推 30 天）`),
  )
}

export const TlcostSection: SlotComponent = (props) => {
  const open = props.openRightbar
  const { data, error, load, loading } = useLoad<Snapshot>(`${ENDPOINT}/api/report?days=7`)
  const children: ReactNode[] = [
    h(Header, {
      key: 'header',
      title: '按请求输入归因',
      onRefresh: () => load(true),
      loading,
      extra:
        typeof open === 'function'
          ? h('button', { key: 'open', style: buttonStyle, onClick: () => (open as () => void)() }, '在右栏打开')
          : null,
    }),
  ]
  if (error !== null) {
    children.push(h('div', { key: 'error', style: { fontSize: 12, opacity: 0.75, marginBottom: 8 } }, `端点不可用：${error}（tlcost 面板服务默认 127.0.0.1:4893）`))
  }
  if (data !== null) {
    children.push(h(Card, { key: 'card', snap: data }))
    children.push(h('div', { key: 'prompt-title', style: sectionTitle }, '提示词来源（分母 = 系统提示）'))
    children.push(h('div', { key: 'prompt-table' }, rowsTable(data.rows, '占系统提示')))
    children.push(h('div', { key: 'context-title', style: sectionTitle }, '上下文税（不参与上面的提示词占比，合计即每请求输入的大头）'))
    children.push(h('div', { key: 'context-table' }, rowsTable(data.context, '占整体输入')))
    children.push(h(Footer, { key: 'footer', snap: data }))
    if (data.warnings.length > 0) {
      children.push(
        h(
          'ul',
          { key: 'warnings', style: { margin: '10px 0 0', paddingLeft: 18, fontSize: 11, opacity: 0.7, lineHeight: 1.7 } },
          ...data.warnings.map((warning, index) => h('li', { key: index }, shortenIds(warning))),
        ),
      )
    }
  }
  return h('div', { style: { padding: '4px 2px' } }, ...children)
}

export const TlcostPane: SlotComponent = () => {
  const { data, error, load, loading } = useLoad<Breakdown>(`${ENDPOINT}/api/breakdown?days=7`)
  useEffect(() => {
    console.log('[tlcost] 右栏卡已渲染')
  }, [])
  const children: ReactNode[] = [
    h(Header, { key: 'header', title: '逐会话输入成本', onRefresh: () => load(true), loading }),
  ]
  if (error !== null) {
    children.push(h('div', { key: 'error', style: { fontSize: 12, opacity: 0.75 } }, `端点不可用：${error}`))
  }
  if (data !== null) {
    const head =
      data.sessions.length === 0
        ? '窗口里没有会话'
        : `${data.sessions.length} 个会话 · ${data.window.from} → ${data.window.to}`
    children.push(h('div', { key: 'head', style: { fontSize: 11, opacity: 0.6, marginBottom: 8 } }, head))
    for (const session of data.sessions) {
      const top = session.blocks[0]
      children.push(
        h(
          'div',
          {
            key: session.id,
            style: { border: '1px solid rgba(127,127,127,.22)', borderRadius: 8, padding: '8px 10px', marginBottom: 8, fontSize: 11 },
          },
          h('div', { style: { display: 'flex', gap: 8, marginBottom: 2 } },
            h('span', { style: { fontWeight: 600, flex: 1 } }, shortenIds(session.id)),
            h('span', { style: { opacity: 0.65 } }, `${session.requests} 请求 / ${session.turns} 轮`)),
          h('div', { style: { opacity: 0.55, marginBottom: 2 } }, `${session.slug}${session.agentPreset === undefined ? '' : ` · ${session.agentPreset}`}`),
          h('div', null, `提示 ${compact(session.blocks.reduce((sum, block) => sum + block.tokensPerRequest, 0))} tok/请求${top === undefined ? '' : ` · ${top.label} ${pct(top.share)}`}`),
          h('div', { style: { opacity: 0.75 } }, `历史 ${compact(session.historyPerRequest)} · 工具 ${compact(session.toolsPerRequest)}（${session.toolCount} 个）`),
        ),
      )
    }
  }
  return h('div', { style: { padding: '8px 10px' } }, ...children)
}

function pickService<T>(ctx: ClientContext, name: string): T | undefined {
  // 未 inject 的服务读 ctx.get 会抛（客户端 ctx 是白名单代理）：这不是错误，直接退回属性直读
  try {
    const value = ctx.get?.(name)
    if (value !== undefined && value !== null) return value as T
  } catch {
    /* 白名单外的服务：忽略 */
  }
  return (ctx as unknown as Record<string, unknown>)[name] as T | undefined
}

let openTabInRightbar: (() => void) | null = null

export function apply(ctx: ClientContext): () => void {
  const disposers: Array<() => void> = []
  const keep = (value: unknown): void => {
    if (typeof value === 'function') disposers.push(value as () => void)
  }

  try {
    const locale = ctx.locale
    if (locale !== undefined) {
      try {
        locale.register('tlcost', {
          zh: { title: '成本归因', section: '按请求输入归因', pane: '逐会话输入成本' },
          en: { title: 'Input cost', section: 'Input cost attribution', pane: 'Per-session input cost' },
        })
      } catch (error) {
        console.warn('[tlcost] locale 注册失败（已隔离）', error)
      }
    }
  } catch (error) {
    console.warn('[tlcost] locale 服务不可用（已隔离）', error)
  }

  const registerSection = (): void => {
    const slots = ctx.slots
    const component: SlotComponent = (props) => h(TlcostSection, { ...props, openRightbar: openTabInRightbar })
    // 合流中心（packages/tlsettings）在装时只贡献页签；不在装时 mountOwnSection
    // 才真正去 inject/register 独立栏目，单独安装不退化。
    try {
      keep(
        tlSettingsTabs.publish({
          id: 'tlcost',
          order: 32,
          label: () => '成本归因',
          render: () => h(TlcostSection, { openRightbar: openTabInRightbar }),
          mountOwnSection: () => {
            if (slots === undefined) {
              console.warn('[tlcost] 没有 slots 服务，设置页卡片无法注册')
              return undefined
            }
            const register = (): unknown =>
              slots.register(
                { name: 'settings.section', id: 'tlcost', order: 32, label: '成本归因', locale: 'tlcost' },
                component,
              )
            try {
              // 没声明就 register 会抛 `slot "settings.section" is not declared`
              if (typeof slots.inject === 'function') {
                return slots.inject('settings.section', register) as unknown as (() => void) | undefined
              }
              return register() as unknown as (() => void) | undefined
            } catch (error) {
              console.warn('[tlcost] 设置页卡片注册失败（已隔离）', error)
              return undefined
            }
          },
        }),
      )
    } catch (error) {
      console.warn('[tlcost] 页签发布失败（已隔离）', error)
    }
  }

  const registerRightbar = (scope: ClientContext): void => {
    const tabs = pickService<SidebarRightTabsService>(scope, 'sidebarRightTabs')
    const rightbar = pickService<SidebarRightService>(scope, 'sidebarRight')
    if (rightbar !== undefined && typeof rightbar.openTab === 'function') {
      openTabInRightbar = () => {
        console.log('[tlcost] openTab(tlcost)')
        try {
          rightbar.openTab(TAB_KIND)
        } catch (error) {
          console.warn('[tlcost] openTab 失败（已隔离）', error)
        }
      }
    }
    if (tabs === undefined || typeof tabs.register !== 'function') {
      console.warn('[tlcost] 没有 sidebarRightTabs 服务，右栏卡类型无法注册')
      return
    }
    try {
      keep(
        tabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: 'extension',
          keepMounted: true,
          title: () => '成本归因',
          guide: [
            {
              id: 'breakdown',
              kind: TAB_KIND,
              order: 40,
              title: () => '成本归因',
              description: () => '逐会话看提示词里谁最贵',
            },
          ],
        }),
      )
      console.log(`[tlcost] 右栏类型已注册 id=${TAB_ID} kind=${TAB_KIND}`)
    } catch (error) {
      console.warn('[tlcost] 右栏类型注册失败（已隔离）', error)
    }

    const slots = scope.slots ?? ctx.slots
    if (slots === undefined) {
      console.warn('[tlcost] 没有 slots 服务，右栏卡体无法注册')
      return
    }
    for (const key of PANE_KEYS) {
      const register = (): unknown => slots.register({ name: 'sidebar.right.pane.tab', key, locale: 'tlcost' }, TlcostPane)
      try {
        if (typeof slots.inject === 'function') keep(slots.inject('sidebar.right.pane.tab', register))
        else keep(register())
        console.log(`[tlcost] 右栏卡体已注册 key=${key}`)
      } catch (error) {
        console.warn(`[tlcost] 右栏卡体注册失败（已隔离） key=${key}`, error)
      }
    }
  }

  // 外层兜底：客户端 fiber 一抛，整个 web boot 会硬失败只剩崩溃框（2026-11-06 事故）
  try {
    registerSection()
    if (typeof ctx.inject === 'function') {
      try {
        keep(ctx.inject(['sidebarRightTabs'], (scoped) => registerRightbar(scoped ?? ctx)))
      } catch (error) {
        console.warn('[tlcost] 右栏服务注入失败（已隔离，退回直读）', error)
        registerRightbar(ctx)
      }
    } else {
      registerRightbar(ctx)
    }
  } catch (error) {
    console.warn('[tlcost] 面板注册整体失败（已隔离）', error)
  }

  return () => {
    openTabInRightbar = null
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* 卸载失败不影响其它清理 */
      }
    }
  }
}
