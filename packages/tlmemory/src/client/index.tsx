// packages/tlmemory/src/client/index.tsx
// DSH 客户端插件（浏览器半边）：把 tlmemory 看板做成与「任务看板 / SSH /
// 技能中心」同规格的全局一级主视图。
//
// 形态（对照宿主内既有家族实现 @linxin666/dsh-ssh 与
// @linxin666/dsh-client-ui-task-board）：
//   1. 入口：左侧边栏顶部（New Session 行之后的家族块），与任务看板 / SSH /
//      技能中心并列常驻，不随会话变化；折叠轨（rail）退化为圆形图标按钮；
//   2. 视图：点击后在中心主视口整幅内嵌 http://127.0.0.1:4890，顶部带标准
//      「‹ 返回会话 | 记忆看板」回退头，左右外壳与会话子树保持挂载；
//   3. 绝不弹出外部窗口：所有降级都发生在中心视口内的遮罩层里（离线提示 +
//      重试），入口本身永不静默失败。
//
// 为什么不注册插槽：宿主 sidebar shell 没有「顶部导航入口」插槽，中心列
// （conversation 单占席位，ui-conversation 持有）也不允许外部插件声明插槽 ——
// 家族插件统一采用 DOM 级接管（详见 sidebar-entry.ts / panel-mount.ts）。
//
// 安全：看板仅回环地址 127.0.0.1:4890，宿主未启动管线时显示离线遮罩，
//      绝不影响会话主流程；插件卸载时入口、容器、样式随纤程全部回收。

import type { Context } from 'cordis'
import React from 'react'
import type { ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ACTIVE_ATTRIBUTE,
  BACK_TO_CONVERSATION_LABEL,
  DASHBOARD_LABEL,
  DASHBOARD_ORIGIN,
  ENTRY_ATTRIBUTE,
  ENTRY_SELECTOR,
  PANEL_NAME,
  PLUGIN_ID,
  PROBE_INTERVAL_MS,
  SIDEBAR_FAMILY_SELECTORS,
  VIEW_ATTRIBUTE,
  VIEW_SELECTOR,
  createPanelState,
  extractLiveDashboardUrl,
  probePanelHealth,
  HOST_HEALTH_PATH,
  HOST_PROXY_PREFIX,
  buildCsvExportUrl,
  buildProxyApiUrl,
  type BucketFilter,
  type PanelState,
  type PanelTab,
  type ThemeMode,
} from './logic.js'
import { ENTRY_ICON, mountSidebarEntry } from './sidebar-entry.js'
import { mountCenterPanel } from './panel-mount.js'
import { detectThemeMode, watchThemeMode } from './theme.js'
import { ensureClientStyles, removeClientStyles } from './styles.js'
import { registerSettingsSection } from './settings.js'

// 客户端模块的公开面：cordis 加载所需（apply / inject）+ 供自检与单测使用的
// 逻辑、挂载与样式入口（与家族插件不同，本插件把纯逻辑一并导出以便单测）。
export * from './logic.js'
export { registerSettingsSection, TlmemorySettingsSection, SETTINGS_LOCALE_NS, SETTINGS_SECTION_ID } from './settings.js'
export {
  SettingsPanelController,
  buildSavePlan,
  fieldsFromView,
  pickNamespace,
  SETTINGS_NS,
} from './settings-logic.js'
export { ENTRY_ICON, mountSidebarEntry, sidebarRoot, newSessionButton } from './sidebar-entry.js'
export { mountCenterPanel, conversationColumn } from './panel-mount.js'
export { ensureClientStyles, removeClientStyles, CLIENT_CSS, STYLE_SELECTOR } from './styles.js'
export { detectThemeMode, watchThemeMode } from './theme.js'
export { applyFrameTransparency, TRANSPARENT_BACKGROUND } from './frame.js'
export { ACTIVE_ATTRIBUTE, VIEW_ATTRIBUTE }

/**
 * 客户端插件的服务依赖。
 *
 * 看板的 DOM 级接管本身不需要任何服务，但设置页分区（settings.section）
 * 必须等 shell 把这三个核心服务就绪后再注册：
 *   - slots  ：插槽注册表（settings.section 由 dsh-client-ui-settings-general 消费）
 *   - locale ：词典（导航项标签随语言切换）
 *   - remote ：远程传输（其上的 settings 命名空间负责读写本插件配置）
 *
 * 三者都是 shell 自带的核心服务（宿主内所有设置页插件都声明它们），声明后
 * apply 只会在服务就绪时执行一次，DOM 挂载不再需要 MutationObserver 之外的等待。
 *
 * ⚠️ `remote.settings` 必须单独声明（0.2.1-rc.2 实测）：客户端 ctx 是服务代理，
 * 未声明的属性一读就抛 `cannot get property "remote.settings" without inject`，
 * `?.` 也挡不住。宿主自己的设置页（dsh-client-ui-settings-general）同样把
 * `remote` 与 `remote.settings` 并列声明，这里照抄同一契约。
 */
export const inject: string[] = ['slots', 'locale', 'remote', 'remote.settings']

/** 健康探测的三态 */
type Health = 'probing' | 'online' | 'offline'

/** 面板容器的 dataset 键（→ data-dsh-tlmemory-view） */
const VIEW_DATASET_KEY = 'dshTlmemoryView'

/** 三个状态点颜色（令牌优先，带中性回落） */
const DOT_COLOR: Record<Health, string> = {
  probing: 'var(--dsw-alias-state-warn-primary, #eab308)',
  online: 'var(--dsw-alias-state-success-primary, #22c55e)',
  offline: 'var(--dsw-alias-state-error-primary, #ef4444)',
}

/**
 * 订阅宿主配色模式：面板内容只由宿主主题驱动，不做任何本地假想。
 * 宿主在切换 light / dark 时改动 <html> / body 上的主题标记，本 hook 据此重渲染。
 */
function useThemeMode(): ThemeMode {
  const [mode, setMode] = React.useState<ThemeMode>(() =>
    typeof document === 'undefined' ? 'light' : detectThemeMode(document),
  )

  React.useEffect(() => {
    if (typeof document === 'undefined') return undefined
    // 挂载瞬间宿主可能尚未结算主题标记，先校正一次再进入观察。
    setMode(detectThemeMode(document))
    return watchThemeMode(document, (next) => {
      setMode(next)
    })
  }, [])

  return mode
}

/**
 * 中心主视口面板：标准回退头 + 健康状态点 + 全幅透明 iframe。
 *
 * 高度自适应由宿主结构保证：容器是中心列内的 `position:absolute; inset:0`，
 * 面板 `height:100%`、iframe `flex:1; min-height:0`，无需任何 vh 估算。
 * 加载态与离线态都以视口内遮罩呈现，不弹窗、不开新窗口。
 *
 * 主题链路（看板是跨源 iframe，CSS 无法继承）：
 *   1. 宿主侧读出当前配色（theme.ts，data-* 标记 / 内联 color-scheme / class 令牌三类来源），
 *      iframe 就绪与主题变更时 postMessage 推送（规范协议 dsh-theme-change + 旧协议兼容双发）；
 *   2. iframe 主动发就绪握手，宿主收到即补推一次，覆盖「推送早于监听注册」的时序；
 *   3. iframe 元素的 color-scheme 保持 normal（styles.ts 声明），绝不设 light/dark ——
 *      任何非 normal 值都会让 Chromium 涂白 iframe 画布，破坏透明透传。
 */
function MemoryDashboardPanel(props: { state: PanelState }): ReactElement {
  const { state } = props
  const [health, setHealth] = React.useState<Health>('probing')
  const [reloadNonce, setReloadNonce] = React.useState(0)
  const [activeTab, setActiveTab] = React.useState<PanelTab>('nodes')
  const [bucket, setBucket] = React.useState<BucketFilter>('all')
  const [nodesData, setNodesData] = React.useState<Array<Record<string, unknown>>>([])
  const [pagesData, setPagesData] = React.useState<Array<Record<string, unknown>>>([])
  const [costData, setCostData] = React.useState<Record<string, unknown> | null>(null)
  const [statusData, setStatusData] = React.useState<Record<string, unknown> | null>(null)
  const [liveDashboardUrl, setLiveDashboardUrl] = React.useState<string | null>(null)
  const [subviewError, setSubviewError] = React.useState<string | null>(null)
  const [subviewLoading, setSubviewLoading] = React.useState(false)
  /**
   * 用户收起了离线提示卡。
   * 探针只反映宿主与本地守护进程的连通性，不拦截面板内容。
   */
  const [forceOpen, setForceOpen] = React.useState(false)
  const healthRef = React.useRef<Health>('probing')
  const theme = useThemeMode()

  React.useEffect(() => {
    healthRef.current = health
  }, [health])

  /** 把一次探测结果落到 UI */
  const applyHealth = React.useCallback((ok: boolean) => {
    const next: Health = ok ? 'online' : 'offline'
    healthRef.current = next
    setHealth(next)
    if (ok) setForceOpen(false)
  }, [])

  const probe = React.useCallback(() => {
    void probePanelHealth(DASHBOARD_ORIGIN).then((ok) => {
      applyHealth(ok)
    })
    if (typeof fetch === 'function') {
      void fetch(HOST_HEALTH_PATH)
        .then(async (res) => (res.ok ? ((await res.json()) as unknown) : null))
        .then((json) => {
          const url = extractLiveDashboardUrl(json)
          if (url) setLiveDashboardUrl(url)
        })
        .catch(() => {
          /* ignore */
        })
    }
  }, [applyHealth])

  // 初次探测 + 周期探测（服务随宿主启停，面板打开期间持续跟踪）。
  React.useEffect(() => {
    probe()
    const timer = setInterval(probe, PROBE_INTERVAL_MS)
    return () => {
      clearInterval(timer)
    }
  }, [probe])

  // 每次打开面板时重新探测，避免显示上一次的陈旧状态。
  React.useEffect(
    () =>
      state.subscribe(() => {
        if (state.isOpen()) probe()
      }),
    [probe, state],
  )

  const retry = (): void => {
    setReloadNonce((value) => value + 1)
    probe()
  }

  // 加载 v3 视图数据：全部经宿主同源代理 /api/tlmemory/proxy/*，浏览器端永不持有 token。
  React.useEffect(() => {
    if (activeTab === 'board' || typeof fetch !== 'function') return undefined
    let cancelled = false
    setSubviewLoading(true)
    setSubviewError(null)
    const visibility = bucket === 'all' ? undefined : bucket
    const targetUrl =
      activeTab === 'nodes'
        ? buildProxyApiUrl('/api/nodes', { visibility, leavesOnly: true })
        : activeTab === 'pages'
          ? buildProxyApiUrl('/api/pages', { visibility })
          : activeTab === 'cost'
            ? buildProxyApiUrl('/api/cost')
            : buildProxyApiUrl('/api/status')

    void fetch(targetUrl)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return (await res.json()) as Record<string, unknown>
      })
      .then((json) => {
        if (cancelled) return
        if (activeTab === 'nodes') {
          setNodesData(Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [])
        } else if (activeTab === 'pages') {
          setPagesData(Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [])
        } else if (activeTab === 'cost') {
          setCostData(json)
        } else {
          setStatusData(json)
        }
      })
      .catch((err) => {
        if (!cancelled) setSubviewError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setSubviewLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeTab, bucket, reloadNonce])

  const exportCsv = (): void => {
    if (typeof document === 'undefined') return
    const link = document.createElement('a')
    link.href = buildCsvExportUrl(bucket)
    link.download = `tlmemory-${bucket}.csv`
    link.click()
  }

  /**
   * 收起离线提示卡（`forceOpen` 为真）。
   *
   * 提示卡只是**状态说明**，不是看板的入口：iframe 始终挂载、始终可见，探针失败
   * 只影响标题栏那颗红点与这张卡。曾经把它做成全屏遮罩并要求用户「仍然打开看板」
   * 才放行，等于把「探针被拦」放大成「看板打不开」—— 桌面端宿主页面不在 http
   * origin 时探针必失败，用户每次都要多点一次，还会被加载遮罩挡在真正的看板外面。
   */
  const dismissCard = (): void => {
    setForceOpen(true)
  }

  const statusText = health === 'probing' ? '连接中' : health === 'online' ? '服务在线' : '服务未启动'
  const showOfflineCard = health === 'offline' && !forceOpen

  const overlay = !showOfflineCard
    ? null
    : React.createElement(
          'div',
          { className: 'tlmemory-overlay' },
          React.createElement(
            'div',
            { className: 'tlmemory-overlay-card' },
            React.createElement('span', { className: 'tlmemory-overlay-title' }, '记忆看板服务未启动'),
            React.createElement(
              'span',
              { className: 'tlmemory-overlay-hint' },
              `未能连接 ${DASHBOARD_ORIGIN}（同源探针 ${HOST_HEALTH_PATH} 与直连探测均失败）。看板服务可能确实没起来；也可能只是宿主页面不在 http origin（桌面端 dsh-app://app）导致探针被拦，此时看板本身仍然可以打开。`,
            ),
            React.createElement(
              'div',
              { className: 'tlmemory-overlay-actions' },
              React.createElement('button', { type: 'button', className: 'tlmemory-retry', onClick: retry }, '重试'),
              React.createElement(
                'button',
                { type: 'button', className: 'tlmemory-retry', onClick: dismissCard },
                '收起提示',
              ),
            ),
          ),
        )

  return React.createElement(
    'div',
    { className: 'tlmemory-panel', 'data-dsh-plugin': PLUGIN_ID, 'data-theme': theme },
    // 标题栏布局（右上角安全区）：
    //   [‹ 返回会话] [记忆看板] [● 服务在线] [重试?] ………右侧整段留空………
    // 状态指示器与标题同基准线紧邻成一个左对齐标题组，**不再推到最右端** ——
    // 中心列整幅接管时，面板右上角与宿主右上角的抽屉折叠按钮是同一块区域，
    // 任何贴右的控件都会盖住宿主自己的图标。安全区由 .tlmemory-header 的
    // padding-right 保证（见 styles.ts）。
    React.createElement(
      'header',
      { className: 'tlmemory-header' },
      React.createElement(
        'button',
        {
          type: 'button',
          className: 'tlmemory-back',
          // 家族协议：中心视图回退控件的共享钩子（skin / 移动端适配据此定位）。
          'data-dsh-center-view-back': '',
          'aria-label': BACK_TO_CONVERSATION_LABEL,
          title: BACK_TO_CONVERSATION_LABEL,
          onClick: () => {
            state.setOpen(false)
          },
        },
        React.createElement('span', { 'aria-hidden': 'true' }, '‹'),
        React.createElement('span', null, BACK_TO_CONVERSATION_LABEL),
      ),
      React.createElement(
        'div',
        { className: 'tlmemory-heading' },
        React.createElement('h2', { className: 'tlmemory-title' }, DASHBOARD_LABEL),
        React.createElement(
          'span',
          {
            className: 'tlmemory-status',
            'data-dsh-part': 'panel-status',
            title: statusText,
            role: 'status',
            'aria-live': 'polite',
          },
          React.createElement('span', { className: 'tlmemory-dot', style: { color: DOT_COLOR[health] } }, '●'),
          React.createElement('span', { className: 'tlmemory-status-text' }, statusText),
        ),
        health === 'offline'
          ? React.createElement('button', { type: 'button', className: 'tlmemory-retry', onClick: retry }, '重试')
          : null,
      ),
    ),
    React.createElement(
      'div',
      { className: 'tlmemory-toolbar', 'data-dsh-part': 'panel-toolbar' },
      (['nodes', 'pages', 'cost', 'status', 'board'] as const).map((tab) => {
        const label =
          tab === 'nodes'
            ? '记忆库'
            : tab === 'pages'
              ? '知识页'
              : tab === 'cost'
                ? '成本'
                : tab === 'status'
                  ? '状态'
                  : '独立看板'
        return React.createElement(
          'button',
          {
            key: tab,
            type: 'button',
            className: 'tlmemory-tab',
            'data-active': activeTab === tab ? 'true' : 'false',
            onClick: () => {
              setActiveTab(tab)
            },
          },
          label,
        )
      }),
      (['all', 'workspace', 'global'] as const).map((item) => {
        const label = item === 'all' ? '全部' : item === 'workspace' ? '工作区' : '全局共享'
        return React.createElement(
          'button',
          {
            key: item,
            type: 'button',
            className: 'tlmemory-filter-btn',
            'data-active': bucket === item ? 'true' : 'false',
            onClick: () => {
              setBucket(item)
            },
          },
          label,
        )
      }),
      React.createElement(
        'button',
        {
          type: 'button',
          className: 'tlmemory-export-btn',
          'data-dsh-part': 'csv-export',
          title: `通过同源代理 ${HOST_PROXY_PREFIX} 导出 CSV`,
          onClick: exportCsv,
        },
        '导出 CSV',
      ),
    ),
    React.createElement(
      'div',
      { className: 'tlmemory-body' },
      activeTab === 'board'
        ? React.createElement(
            'div',
            { className: 'tlmemory-subview', 'data-tab': 'board' },
            React.createElement(
              'div',
              { className: 'tlmemory-subview-card' },
              React.createElement('strong', null, '独立看板需要本地 Bearer Token 握手'),
              React.createElement(
                'p',
                null,
                `守护进程地址：${liveDashboardUrl ?? '未检测到在线守护进程（由 ' + HOST_HEALTH_PATH + ' 动态发现）'}`,
              ),
              React.createElement(
                'p',
                null,
                '为防止令牌泄露，DSH 宿主页面不再直接内嵌未鉴权的回环 iframe。日常浏览与筛选请使用上方「记忆库 / 知识页 / 成本 / 状态」页签（均经宿主同源代理自动注入令牌）。',
              ),
              React.createElement(
                'p',
                null,
                '如需访问完整独立看板，请从本机 ~/.tlmemory/auth.token 读取令牌后，通过浏览器扩展或本地代理携带 Authorization: Bearer <token> 打开上述地址。',
              ),
              React.createElement(
                'div',
                { className: 'tlmemory-overlay-actions' },
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'tlmemory-retry',
                    onClick: () => {
                      setActiveTab('nodes')
                    },
                  },
                  '返回记忆库',
                ),
                React.createElement(
                  'button',
                  { type: 'button', className: 'tlmemory-retry', onClick: retry },
                  '重新探测端口',
                ),
              ),
            ),
          )
        : React.createElement(
            'div',
            { className: 'tlmemory-subview', 'data-tab': activeTab },
            subviewLoading
              ? React.createElement('span', null, '加载中…')
              : subviewError
                ? React.createElement('span', null, `加载失败：${subviewError}`)
                : activeTab === 'nodes'
                  ? React.createElement(
                      'div',
                      { className: 'tlmemory-subview-list' },
                      nodesData.length === 0
                        ? React.createElement('span', null, '暂无记忆条目')
                        : nodesData.map((node, idx) =>
                            React.createElement(
                              'div',
                              { key: String(node.id ?? idx), className: 'tlmemory-subview-card' },
                              React.createElement('strong', null, String(node.name ?? node.title ?? '未命名')),
                              React.createElement('div', null, String(node.content ?? '')),
                              React.createElement(
                                'div',
                                null,
                                `${String(node.bank_id ?? node.tree_type ?? '')} · ${String(node.scope ?? '')} · ${String(node.status ?? '')}`,
                              ),
                            ),
                          ),
                    )
                  : activeTab === 'pages'
                    ? React.createElement(
                        'div',
                        { className: 'tlmemory-subview-list' },
                        pagesData.length === 0
                          ? React.createElement('span', null, '暂无知识页')
                          : pagesData.map((page, idx) =>
                              React.createElement(
                                'div',
                                { key: String(page.id ?? idx), className: 'tlmemory-subview-card' },
                                React.createElement('strong', null, String(page.title ?? page.slug ?? '未命名')),
                                React.createElement('div', null, `${String(page.bank_id ?? '')} · ${String(page.scope ?? '')}`),
                              ),
                            ),
                      )
                    : activeTab === 'cost'
                      ? React.createElement('pre', null, JSON.stringify(costData ?? {}, null, 2))
                      : React.createElement('pre', null, JSON.stringify(statusData ?? {}, null, 2)),
          ),
      overlay,
    ),
  )
}

/**
 * 装配客户端半边：注入样式表 + 挂载侧栏入口行与中心面板。
 *
 * 失败策略与家族插件一致：DOM 挂载问题只记日志、绝不抛出 ——
 * 客户端插件 apply 抛错会把整个 web boot 拖垮，外部插件不允许造成这种后果。
 * @param ctx - 客户端根上下文
 */
export function apply(ctx: Context): void {
  // 设置页分区与服务端看板互不依赖，先注册：它不需要 document，也不受下面
  // DOM 幂等短路的影响（重复 apply 时旧纤程的插槽注册已被 cordis 回收）。
  try {
    registerSettingsSection(ctx)
  } catch (error) {
    console.warn('[tlmemory] 设置面板注册失败：', error)
  }

  if (typeof document === 'undefined') return

  // DOM 级幂等：入口行或面板容器已存在（重复 apply / HMR 重注入 / 残留的旧
  // 模块）即直接返回，绝不挂第二份。整页刷新是唯一的终极重置手段。
  if (document.querySelector(ENTRY_SELECTOR) !== null) return
  if (document.querySelector(VIEW_SELECTOR) !== null) return

  const stylesCreated = ensureClientStyles()
  const state = createPanelState(false)
  const disposers: Array<() => void> = []

  try {
    disposers.push(
      mountSidebarEntry({
        rowAttribute: ENTRY_ATTRIBUTE,
        rowSelector: ENTRY_SELECTOR,
        plugin: PLUGIN_ID,
        icon: ENTRY_ICON,
        label: () => DASHBOARD_LABEL,
        tooltip: () => DASHBOARD_LABEL,
        position: 'after',
        familySelectors: SIDEBAR_FAMILY_SELECTORS,
        state,
        onToggle: () => {
          state.toggle()
        },
      }),
    )
    disposers.push(
      mountCenterPanel({
        state,
        plugin: PANEL_NAME,
        viewDatasetKey: VIEW_DATASET_KEY,
        mount: (container) => {
          const root = createRoot(container)
          root.render(React.createElement(MemoryDashboardPanel, { state }))
          return () => {
            root.unmount()
          }
        },
      }),
    )
  } catch (error) {
    // DOM 失败只降级本插件的界面，绝不牵连 GUI。
    console.warn('[tlmemory] 客户端界面挂载失败：', error)
  }

  ctx.effect(
    () => () => {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          // 单个卸载失败不阻断其余回收。
        }
      }
      // 仅当本纤程是样式表的创建者时才移除（重复 apply 时后到者不拥有它）。
      if (stylesCreated) removeClientStyles()
    },
    'tlmemory: client mounts',
  )
}
