/**
 * dsh-plugin-tlbetterdsh —— 左侧导航的模块化收纳与自定义排序
 *
 * 为什么这样实现（而不是调宿主的某个 API）：
 * 宿主的 `sidebar.panellist` 只是一个 list 槽，行由 dsh-client-ui-sidebar 自己按
 * 注册时的 `order` 排序渲染；官方「固定/取消固定」是内存过滤，插件重载即复位，
 * 也没有暴露任何「改序 / 隐藏别人行 / 持久化」的服务。因此本插件改用**接管渲染**：
 *
 *   1. 把宿主渲染出来的 `<nav class="…panelList">` 打上 data-tlbd-source 并用 CSS 隐藏；
 *   2. 在它原来的位置上插入自己的 `div[data-tlbd-dock]`，用 createPortal 把
 *      「常驻导航 + tlbetterdsh 入口」渲染进宿主的 flex 列（保留宿主的布局流与折叠动画）；
 *   3. 点击入口在侧栏右侧弹出毛玻璃浮层（portal 到 body，fixed 定位），
 *      收纳项、编辑模式、拖拽排序、归属开关都在浮层里完成；
 *   4. 排布状态写 localStorage['tl_better_dsh_nav_config']，首载读回，缺失则用默认值。
 *
 * 降级：找不到宿主 nav（宿主改版）时本插件什么都不做，宿主导航原样可用。
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-tlbetterdsh',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement

    let ReactDOM = null
    try {
      ReactDOM = require('react-dom')
    } catch (err) {
      ReactDOM = null
    }

    const useSyncExternalStore = React.useSyncExternalStore
    const { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } = React

    /* ==================================================================
     * 常量
     * ================================================================== */

    const SELF_ID = 'tlbetterdsh'
    const SLOT_KEY = 'sidebar.panellist'
    const STORAGE_KEY = 'tl_better_dsh_nav_config'
    const CONFIG_VERSION = 1
    const ATTR_SOURCE = 'data-tlbd-source'
    const ATTR_DOCK = 'data-tlbd-dock'
    /** 宿主自己把 panelList 藏起来时（win 标题栏下的收窄模式），跟着一起藏。 */
    const ATTR_HOST_HIDDEN = 'data-tlbd-host-hidden'
    /** 被认领进来的「外部行」标记：别的插件直接塞进侧栏根节点的按钮。 */
    const ATTR_ADOPTED = 'data-tlbd-adopted'
    const EXT_PREFIX = 'ext:'
    /** 入口在侧栏里的显示名：不露包名，读起来像宿主自带的一个功能区。 */
    const ENTRY_LABEL = '收纳'
    const REFRESH_ID = 'tlbd:refresh'
    const REFRESH_LABEL = '刷新'
    /** 界面右上角那排图标所在的插槽（主栏头部右对齐工具区），刷新按钮挂这里。 */
    const HEADER_SLOT = 'conversation.session.header.utilities'

    /** 浮层行的固定高度（34px 行 + 2px 间距），拖拽位移换算成行数全靠它。 */
    const ROW_H = 36
    const PANEL_WIDTH = 308
    const PANEL_MAX_HEIGHT = 560
    const GUTTER = 6
    /** 侧栏收成窄轨（rail）时隐藏文字：宽度小于该值即视为 rail。 */
    const RAIL_BREAKPOINT = 110

    /** 首次加载时的折叠集合；默认全部常驻，符合「先在侧栏看到全部条目」的直觉。 */
    const DEFAULT_COLLAPSED = []

    const FALLBACK_LABELS = {
      plugins: '插件',
      ssh: 'SSH',
      'task-board': '任务看板',
      agents: '智能体',
      'skill-explorer': '技能',
      schedules: '定时任务',
      'dsh-context': '上下文',
      tlbreak: '破甲',
      tlcomfyui: '画布',
      tlmemory: '记忆',
      'memory_board': '记忆看板',
      canvas: '画布',
    }

    /* ==================================================================
     * 纯函数（不碰 DOM / React，供 test/config.test.mjs 直接跑）
     * ================================================================== */

    function isPlainObject(value) {
      return !!value && typeof value === 'object' && !Array.isArray(value)
    }

    /** 保留 id：本插件自用的节点（收纳入口 / 刷新按钮），永远不进条目列表与配置。 */
    function isReservedId(id) {
      return id === SELF_ID || id === REFRESH_ID
    }

    /** 把任意来源的条目数组清洗成 {id, isCollapsed, order}，丢弃自身与重复 id。 */
    function sanitizeConfigItems(list) {
      const out = []
      const seen = new Set()
      ;(Array.isArray(list) ? list : []).forEach((raw, index) => {
        if (!isPlainObject(raw)) return
        const id = typeof raw.id === 'string' ? raw.id.trim() : ''
        if (!id || isReservedId(id) || seen.has(id)) return
        seen.add(id)
        out.push({
          id,
          isCollapsed: raw.isCollapsed === true,
          order: Number.isFinite(raw.order) ? raw.order : index,
        })
      })
      return out.sort((a, b) => a.order - b.order)
    }

    /** 解析持久化载荷：接受 JSON 字符串或已解析对象；不合法一律返回 null（走默认值）。 */
    function parseConfig(raw) {
      if (raw === null || raw === undefined || raw === '') return null
      let data = raw
      if (typeof raw === 'string') {
        try {
          data = JSON.parse(raw)
        } catch (err) {
          return null
        }
      }
      if (!isPlainObject(data)) return null
      const list = Array.isArray(data.items) ? data.items : Array.isArray(data.nav) ? data.nav : null
      if (!list) return null
      const items = sanitizeConfigItems(list)
      if (!items.length) return null
      return {
        version: Number.isFinite(data.version) ? data.version : CONFIG_VERSION,
        items,
      }
    }

    /** 序列化：order 恒等于数组下标，保证「数组顺序 = 展示顺序」。 */
    function serializeConfig(items) {
      return JSON.stringify({
        version: CONFIG_VERSION,
        at: new Date().toISOString(),
        items: (Array.isArray(items) ? items : []).map((item, index) => ({
          id: item.id,
          isCollapsed: item.isCollapsed === true,
          order: index,
        })),
      })
    }

    /**
     * 合并「宿主当前注册的条目」与「用户保存的排布」：
     *   - 保存过顺序的 id 按保存顺序在前；
     *   - 新出现的 id 追加在末尾（按宿主 order）；
     *   - 宿主已消失的 id 直接剪掉（插件的增删不会污染配置）。
     */
    function mergeItems(discovered, stored, defaults, frontIds) {
      const fallback = Array.isArray(defaults) ? defaults : DEFAULT_COLLAPSED
      const source = Array.isArray(discovered) ? discovered : []
      const front = Array.isArray(frontIds) ? frontIds : []
      const byId = new Map()
      source.forEach((entry) => {
        if (!entry || typeof entry.id !== 'string' || isReservedId(entry.id)) return
        if (!byId.has(entry.id)) byId.set(entry.id, entry)
      })

      const result = []
      const used = new Set()
      const known = new Set()
      ;(Array.isArray(stored) ? stored : []).forEach((saved) => {
        if (!saved || typeof saved.id !== 'string') return
        known.add(saved.id)
        const found = byId.get(saved.id)
        if (!found || used.has(saved.id)) return
        used.add(saved.id)
        result.push(Object.assign({}, found, {
          isCollapsed: saved.isCollapsed === true,
          order: result.length,
        }))
      })

      source
        .filter((entry) => entry && byId.has(entry.id) && !used.has(entry.id))
        .sort((a, b) => (Number.isFinite(a.order) ? a.order : 0) - (Number.isFinite(b.order) ? b.order : 0))
        .forEach((entry) => {
          if (used.has(entry.id)) return
          used.add(entry.id)
          result.push(Object.assign({}, entry, {
            isCollapsed: fallback.indexOf(entry.id) >= 0,
            order: result.length,
          }))
        })

      if (!front.length) return result

      // 外部行（不是 slot cell 的原生按钮）原本就排在宿主导航区上方，
      // 首次被认领时要回到队首，而不是像新插件那样落到尽头。
      const head = []
      const rest = []
      result.forEach((item) => {
        if (front.indexOf(item.id) >= 0 && !known.has(item.id)) head.push(item)
        else rest.push(item)
      })
      if (!head.length) return result
      return renumber(head.concat(rest))
    }

    /** 重排 order 使其等于数组下标。 */
    function renumber(items) {
      return (Array.isArray(items) ? items : []).map((item, index) => (
        item.order === index ? item : Object.assign({}, item, { order: index })
      ))
    }

    /** 在 id 列表里把 id 移到 toIndex；越界自动收敛。 */
    function moveWithin(list, id, toIndex) {
      const source = Array.isArray(list) ? list.slice() : []
      const from = source.indexOf(id)
      if (from < 0) return source
      const to = Math.max(0, Math.min(source.length - 1, toIndex))
      if (to === from) return source
      source.splice(from, 1)
      source.splice(to, 0, id)
      return source
    }

    /**
     * 把「可见子集」的新顺序写回完整数组：
     * 子集占据原数组里的那些槽位，按子集新顺序重新填回去，
     * 这样常驻项与收纳项之间的穿插关系不会因为拖拽被搅乱。
     */
    function reorderVisible(full, visibleIds, nextVisibleIds) {
      const source = Array.isArray(full) ? full : []
      const visible = Array.isArray(visibleIds) ? visibleIds : []
      const nextIds = Array.isArray(nextVisibleIds) ? nextVisibleIds : []

      const slots = []
      source.forEach((item, index) => {
        if (visible.indexOf(item.id) >= 0) slots.push(index)
      })
      if (!slots.length) return source.slice()

      const byId = new Map(source.map((item) => [item.id, item]))
      const ordered = nextIds.filter((id) => byId.has(id) && visible.indexOf(id) >= 0)
      visible.forEach((id) => {
        if (byId.has(id) && ordered.indexOf(id) < 0) ordered.push(id)
      })

      const merged = source.slice()
      slots.forEach((slot, position) => {
        const id = ordered[position] !== undefined ? ordered[position] : visible[position]
        const item = byId.get(id)
        if (item) merged[slot] = item
      })
      return renumber(merged)
    }

    /* ==================================================================
     * 持久化
     * ================================================================== */

    function readStoredConfig() {
      try {
        if (typeof localStorage === 'undefined') return null
        return parseConfig(localStorage.getItem(STORAGE_KEY))
      } catch (err) {
        return null
      }
    }

    function writeStoredConfig(items) {
      try {
        if (typeof localStorage === 'undefined') return false
        localStorage.setItem(STORAGE_KEY, serializeConfig(items))
        return true
      } catch (err) {
        return false
      }
    }

    /* ==================================================================
     * 图标（全部内联 SVG，stroke=currentColor；宿主未注册 component 时兜底）
     * ================================================================== */

    /* ==================================================================
     * 刷新
     * 桌面端没有键盘刷新通道（F5 / Ctrl+R 被宿主拦掉），但 JS 触发的
     * location.reload() 仍然有效 —— 宿主自己的设置面板「重新载入」就是一
     * 模一样的 `globalThis.location.reload()`。reload 后客户端 boot 包会被
     * 重新组装，因此插件更新不必重启整个桌面应用。
     * reloadImpl 是可替换的接缝，冒烟台与单测用它验证「点一下只 reload 一次」。
     * ================================================================== */

    function defaultReload() {
      const loc = typeof window !== 'undefined' ? window.location : null
      if (!loc) return
      try {
        loc.reload()
      } catch (err) {
        loc.href = loc.href
      }
    }

    let reloadImpl = defaultReload

    function setReloadImpl(next) {
      reloadImpl = typeof next === 'function' ? next : defaultReload
    }

    function requestReload() {
      try {
        reloadImpl()
      } catch (err) {
        console.warn('[tlbetterdsh] reload failed', err)
      }
    }

    const ICONS = {
      drawer: ['M3.5 6.5h17', 'M3.5 11.5h11.5', 'M3.5 16.5h7', 'M18 13.5v6', 'M15.6 17.1 18 19.5l2.4-2.4'],
      refresh: ['M19.5 11.5a7.5 7.5 0 1 1-2.2-5.3', 'M19.5 4.2V9.6H14.1'],
      grip: ['M9 7h.01', 'M15 7h.01', 'M9 12h.01', 'M15 12h.01', 'M9 17h.01', 'M15 17h.01'],
      edit: ['M4 20h4L18.5 9.5l-4-4L4 16v4z', 'M13.5 6.5l4 4'],
      check: ['M4.5 12.5l5 5 10-11'],
      close: ['M6 6l12 12', 'M18 6 6 18'],
      grid: ['M4 4.5h6.5V11H4z', 'M13.5 4.5H20V11h-6.5z', 'M4 13.5h6.5V20H4z', 'M13.5 13.5H20V20h-6.5z'],
      terminal: ['M5 6.5 9.5 12 5 17.5', 'M12.5 17.5H19'],
      image: ['M4 5.5h16v13H4z', 'M4 15l4.5-4.5L13 15l3-3 4 4', 'M15 9.5h.01'],
      checklist: ['M4 6.5 5.6 8.1 8.5 5', 'M4 13l1.6 1.6L8.5 11.5', 'M11.5 7h9', 'M11.5 13.5h9', 'M11.5 19h6'],
      brain: ['M12 4.5v15', 'M12 8.5C10.5 6 7 6.5 7 9.5c0 2 2 3 3.5 3', 'M12 8.5C13.5 6 17 6.5 17 9.5c0 2-2 3-3.5 3', 'M8 15c0 1.7 1.8 3 4 3s4-1.3 4-3'],
      person: ['M12 12.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M5 20c0-3.3 3.1-5.5 7-5.5s7 2.2 7 5.5'],
      book: ['M5 5.5A2 2 0 0 1 7 3.5h12V18H7a2 2 0 0 0-2 2z', 'M9 8h6', 'M9 11.5h4'],
      layers: ['M12 4.5 20 8.5 12 12.5 4 8.5z', 'M4 12.5 12 16.5 20 12.5', 'M4 16.5 12 20.5 20 16.5'],
      shield: ['M12 4.5l7 2.5v5.5c0 3.6-2.8 6.4-7 7.5-4.2-1.1-7-3.9-7-7.5V7z'],
      clock: ['M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M12 8v4.5l3 1.8'],
      dot: ['M12 12h.01'],
      folder: ['M4 7.5a2 2 0 0 1 2-2h3.2l1.8 2H18a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z'],
      chevron: ['M9.5 6.5 15 12l-5.5 5.5'],
      sliders: ['M4.5 8h8', 'M16.5 8h3', 'M4.5 16h3', 'M11.5 16h8', 'M14.5 5.6v4.8', 'M9.5 13.6v4.8'],
    }

    const ICON_BY_ID = [
      [/^(plugins?)$/i, 'grid'],
      [/ssh|terminal|shell/i, 'terminal'],
      [/canvas|comfy|image|draw/i, 'image'],
      [/task|board|schedule|todo/i, 'checklist'],
      [/memory|remember|brain/i, 'brain'],
      [/agent|person|team/i, 'person'],
      [/skill|doc|book|guide/i, 'book'],
      [/context|layer|stack/i, 'layers'],
      [/break|redteam|security|shield/i, 'shield'],
      [/timer|clock|time/i, 'clock'],
    ]

    function iconNameFor(id) {
      const key = String(id || '')
      for (let i = 0; i < ICON_BY_ID.length; i += 1) {
        if (ICON_BY_ID[i][0].test(key)) return ICON_BY_ID[i][1]
      }
      return 'dot'
    }

    function icon(name, size) {
      const paths = ICONS[name] || ICONS.dot
      return h('svg', {
        className: 'tlbd-svg',
        width: size || 16,
        height: size || 16,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, paths.map((d, index) => h('path', { key: index, d })))
    }

    /* ==================================================================
     * 宿主 nav 定位 / 接管
     * ================================================================== */

    function findSourceNav() {
      if (typeof document === 'undefined') return null
      const navs = document.querySelectorAll('nav')
      for (let i = 0; i < navs.length; i += 1) {
        const nav = navs[i]
        const className = typeof nav.className === 'string' ? nav.className : ''
        if (className.indexOf('panelList') >= 0) return nav
        // 兜底：宿主改了类名，但行结构还在（button.panelRow > span.panelGlyph）
        if (nav.querySelector('button[class*="panelRow"]')) return nav
      }
      return null
    }

    /**
     * 侧栏里除了 sidebar.panellist 之外，还有插件直接往侧栏根节点塞按钮的行
     * （例如「记忆看板」）。它们不是 slot cell，拿不到 entry，只能按 DOM 认领：
     * 隐藏原按钮、在 dock 里画一个同款镜像行、点击时把 click 转发回去。
     */
    function readForeignRows(root) {
      if (!root || !root.children) return []
      const rows = []
      for (let i = 0; i < root.children.length; i += 1) {
        const node = root.children[i]
        if (!node || node.tagName !== 'BUTTON') continue
        const className = typeof node.className === 'string' ? node.className : ''
        if (className.indexOf('newSession') >= 0) continue // 宿主的「新会话」不是导航行
        if (node.hasAttribute(ATTR_DOCK) || node.hasAttribute('data-tlbd-trigger')) continue
        const label = (node.getAttribute('aria-label') || node.textContent || '').trim()
        if (!label) continue
        const id = EXT_PREFIX + label
        if (rows.some((row) => row.id === id)) continue
        rows.push({ id, label, el: node, iconNode: node.querySelector('svg') })
      }
      return rows
    }

    function ensureStyle() {
      const STYLE_ID = 'tlbetterdsh-style'
      let el = document.getElementById(STYLE_ID)
      let created = false
      if (!el) {
        el = document.createElement('style')
        el.id = STYLE_ID
        document.head.appendChild(el)
        created = true
      }
      el.textContent = CSS_TEXT
      return { el, created }
    }

    function teardownDom() {
      try {
        document.querySelectorAll('[' + ATTR_DOCK + ']').forEach((node) => {
          if (node.parentNode) node.parentNode.removeChild(node)
        })
        document.querySelectorAll('[' + ATTR_SOURCE + ']').forEach((node) => {
          node.removeAttribute(ATTR_SOURCE)
        })
        document.querySelectorAll('[' + ATTR_ADOPTED + ']').forEach((node) => {
          node.removeAttribute(ATTR_ADOPTED)
        })
      } catch (err) {
        /* 卸载阶段尽力而为，不抛 */
      }
    }

    /* ==================================================================
     * slots / layout 接入
     * ================================================================== */

    function readDiscovered(ctx) {
      let entries = []
      try {
        entries = Array.from(ctx.slots.entriesOfSlot(SLOT_KEY) || [])
      } catch (err) {
        return []
      }
      const out = []
      const seen = new Set()
      entries.forEach((entry) => {
        const options = entry && entry.options ? entry.options : null
        const id = options && typeof options.id === 'string' ? options.id : ''
        if (!id || id === SELF_ID || seen.has(id)) return
        seen.add(id)
        out.push({
          id,
          label: resolveLabel(id, options.label),
          order: Number.isFinite(options.order) ? options.order : 0,
          entry,
        })
      })
      return out.sort((a, b) => a.order - b.order)
    }

    function resolveLabel(id, raw) {
      if (typeof raw === 'function') {
        try {
          const value = raw()
          if (typeof value === 'string' && value.trim()) return value
        } catch (err) {
          /* thunk 抛错就退回静态表 */
        }
      }
      if (typeof raw === 'string' && raw.trim()) return raw
      return FALLBACK_LABELS[id] || id
    }

    /** 订阅槽版本：任何插件 register/unregister 都会让导航重读。 */
    function useSlotRevision(ctx) {
      const subscribe = useCallback((notify) => {
        try {
          const off = ctx.slots.subscribe(SLOT_KEY, notify)
          return typeof off === 'function' ? off : () => {}
        } catch (err) {
          return () => {}
        }
      }, [ctx])

      const getSnapshot = useCallback(() => {
        try {
          return ctx.slots.getVersion(SLOT_KEY) || 0
        } catch (err) {
          return 0
        }
      }, [ctx])

      if (typeof useSyncExternalStore === 'function') {
        return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      }
      const [version, setVersion] = useState(getSnapshot)
      useEffect(() => subscribe(() => setVersion(getSnapshot())), [subscribe, getSnapshot])
      return version
    }

    function getLayout(ctx) {
      try {
        return typeof ctx.get === 'function' ? ctx.get('layout') : undefined
      } catch (err) {
        return undefined
      }
    }

    /** 当前激活的面板 id：拿不到就不高亮，不影响其它功能。 */
    function useActivePanelId(ctx) {
      const layout = getLayout(ctx)
      const info = layout && layout.panelInfo ? layout.panelInfo : null

      const subscribe = useCallback((notify) => {
        try {
          const off = info && typeof info.subscribe === 'function' ? info.subscribe(notify) : null
          return typeof off === 'function' ? off : () => {}
        } catch (err) {
          return () => {}
        }
      }, [info])

      const getSnapshot = useCallback(() => {
        try {
          const snap = info && typeof info.getSnapshot === 'function' ? info.getSnapshot() : null
          if (!snap || typeof snap !== 'object') return typeof snap === 'string' ? snap : null
          return snap.activePanelId || snap.active || snap.panelId || snap.current || null
        } catch (err) {
          return null
        }
      }, [info])

      const empty = useCallback(() => null, [])
      if (typeof useSyncExternalStore === 'function' && info) {
        return useSyncExternalStore(subscribe, getSnapshot, empty)
      }
      return null
    }

    /* ==================================================================
     * 图标渲染：优先复用宿主 entry 自己的组件，抛错就退回内置 SVG
     * ================================================================== */

    class GlyphBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch() {
        /* 宿主图标组件不兼容就直接用兜底图标，不打扰用户 */
      }

      render() {
        return this.state.failed ? this.props.fallback : this.props.children
      }
    }

    function Glyph(props) {
      const { entry, id, size, active } = props
      const fallback = icon(iconNameFor(id), size || 18)
      if (!entry || typeof entry.component !== 'function') return fallback
      let element = null
      try {
        element = h(entry.component, { size: size || 18, active: active === true })
      } catch (err) {
        return fallback
      }
      return h(GlyphBoundary, { key: id, fallback }, element)
    }

    /**
     * 外部行的图标不是 React 组件，只能把宿主行里的 <svg> clone 一份塞进我们的容器。
     * 直接搬 DOM 会让对方的 React 找不到自己的子节点（removeChild 报错），所以一律 clone。
     */
    function ForeignGlyph(props) {
      const box = props.size || 18
      return h('span', {
        className: 'tlbd-glyph',
        style: { width: box + 'px', height: box + 'px' },
        ref: (el) => {
          if (!el) return
          el.textContent = ''
          const node = props.node
          if (!node || typeof node.cloneNode !== 'function') return
          const copy = node.cloneNode(true)
          copy.setAttribute('width', '100%')
          copy.setAttribute('height', '100%')
          el.appendChild(copy)
        },
      })
    }

    /** 统一取图标：slot 条目用宿主组件，外部行用 clone 出来的 svg。 */
    function itemGlyph(item, size, active) {
      if (item.foreign && item.iconNode) {
        return h(ForeignGlyph, { key: item.id, node: item.iconNode, size })
      }
      return h(Glyph, { key: item.id, entry: item.entry, id: item.id, size, active })
    }

    /* ==================================================================
     * 常驻区（portal 进宿主侧栏）
     * ================================================================== */

    /* ==================================================================
     * 界面右上角的刷新按钮（注册进宿主主栏头部右侧的工具区）
     *
     * 桌面端拦掉了 F5 / Ctrl+R；宿主设置面板里的「重新载入」也是直接调
     * globalThis.location.reload()，所以这里同样只发一次 reload 调用，
     * 不接管任何键盘事件，也不和宿主的快捷键抢通道。
     * ================================================================== */

    /* 会话头部工具区是「会话作用域」：没打开会话时整排不会渲染。
     * 用一个模块级开关记住这枚按钮现在有没有真的挂上去，
     * 没挂上时由 Navigator 在同一个位置画一枚兜底按钮，避免用户找不到刷新。 */
    let headerCellMounted = false
    const headerMountWatchers = new Set()

    function setHeaderCellMounted(next) {
      if (headerCellMounted === next) return
      headerCellMounted = next
      headerMountWatchers.forEach((fn) => {
        try { fn(next) } catch (err) { /* ignore */ }
      })
    }

    function useHeaderCellMounted() {
      const [mounted, setMounted] = React.useState(headerCellMounted)
      React.useEffect(() => {
        headerMountWatchers.add(setMounted)
        setMounted(headerCellMounted)
        return () => { headerMountWatchers.delete(setMounted) }
      }, [])
      return mounted
    }

    function refreshButton(extraClassName, dataAttr) {
      return h('button', {
        type: 'button',
        className: 'tlbd-hbtn' + (extraClassName ? ' ' + extraClassName : ''),
        title: REFRESH_LABEL + '（重新载入界面，等同于刷新页面）',
        'aria-label': REFRESH_LABEL + '（重新载入界面，等同于刷新页面）',
        [dataAttr]: '',
        onPointerDown: (event) => event.stopPropagation(),
        onClick: (event) => {
          event.stopPropagation()
          requestReload()
        },
      }, icon('refresh', 16))
    }

    function HeaderRefresh() {
      React.useEffect(() => {
        setHeaderCellMounted(true)
        return () => setHeaderCellMounted(false)
      }, [])
      return refreshButton('', 'data-tlbd-refresh')
    }

    function Dock(props) {
      const { items, activeId, rail, isOpen, onSelect, onToggle, buttonRef } = props
      const pinned = items.filter((item) => !item.isCollapsed)
      const foldedCount = items.length - pinned.length

      const rows = pinned.map((item) => h('button', {
        key: item.id,
        type: 'button',
        className: 'tlbd-row' + (item.id === activeId ? ' tlbd-active' : ''),
        title: item.label,
        'aria-label': item.label,
        'aria-current': item.id === activeId ? 'page' : undefined,
        onPointerDown: (event) => event.stopPropagation(),
        onClick: (event) => {
          event.stopPropagation()
          onSelect(item.id)
        },
      },
        itemGlyph(item, 18, item.id === activeId),
        h('span', { className: 'tlbd-label' }, item.label)
      ))

      const entry = h('button', {
        type: 'button',
        className: 'tlbd-row tlbd-entry' + (isOpen ? ' tlbd-entry-open' : ''),
        title: ENTRY_LABEL + '（展开/收起导航）',
        'aria-label': ENTRY_LABEL + '（展开或收起已收纳的导航）',
        'aria-expanded': isOpen ? 'true' : 'false',
        'aria-haspopup': 'dialog',
        'data-tlbd-trigger': '',
        ref: buttonRef,
        onPointerDown: (event) => event.stopPropagation(),
        onClick: (event) => {
          event.stopPropagation()
          onToggle()
        },
      },
        h('span', { className: 'tlbd-glyph' }, icon('drawer', 18)),
        h('span', { className: 'tlbd-label' }, ENTRY_LABEL),
        foldedCount > 0 ? h('span', { className: 'tlbd-entry-count' }, String(foldedCount)) : null
      )

      return h('div', { className: 'tlbd-dock' + (rail ? ' tlbd-rail' : '') }, rows, entry)
    }

    /* ==================================================================
     * 收纳浮层（portal 到 body，fixed 定位）
     * ================================================================== */

    function Flyout(props) {
      const {
        items, activeId, editing, anchor, panelRef,
        onSelect, onToggleItem, onToggleEditing, onReorder, onClose, onDraggingChange,
      } = props

      const dragRef = useRef(null)
      const [drag, setDrag] = useState(null)

      const visible = editing ? items : items.filter((item) => item.isCollapsed)

      const handlePointerDown = useCallback((event, id) => {
        if (!editing) return
        if (event.pointerType === 'mouse' && event.button !== 0) return
        const ids = items.map((item) => item.id)
        const originIndex = ids.indexOf(id)
        if (originIndex < 0) return
        event.preventDefault()
        event.stopPropagation()
        dragRef.current = {
          id,
          pointerId: event.pointerId,
          startY: event.clientY,
          origin: ids,
          originIndex,
          last: originIndex,
        }
        setDrag({ id, residual: 0 })
        onDraggingChange(true)
      }, [editing, items, onDraggingChange])

      /*
       * 拖拽过程里行会被 React 就地换位（DOM 节点被 insertBefore 搬走），
       * 元素级 pointer capture 在这种搬动下会被浏览器隐式释放，手一抖就断。
       * 所以 move/up 一律挂在 window 上，靠 dragRef 里的 pointerId 认人。
       */
      useEffect(() => {
        const onMove = (event) => {
          const state = dragRef.current
          if (!state || event.pointerId !== state.pointerId) return
          if (event.cancelable) event.preventDefault()
          const dy = event.clientY - state.startY
          const span = state.origin.length
          if (span < 2) {
            setDrag({ id: state.id, residual: dy })
            return
          }
          const next = Math.max(0, Math.min(span - 1, state.originIndex + Math.round(dy / ROW_H)))
          if (next !== state.last) {
            state.last = next
            onReorder(state.origin, moveWithin(state.origin, state.id, next))
          }
          setDrag({ id: state.id, residual: dy - (next - state.originIndex) * ROW_H })
        }

        const onEnd = (event) => {
          const state = dragRef.current
          if (!state) return
          if (event && typeof event.pointerId === 'number' && event.pointerId !== state.pointerId) return
          dragRef.current = null
          setDrag(null)
          onDraggingChange(false)
        }

        window.addEventListener('pointermove', onMove, true)
        window.addEventListener('pointerup', onEnd, true)
        window.addEventListener('pointercancel', onEnd, true)
        window.addEventListener('blur', onEnd, true)
        return () => {
          window.removeEventListener('pointermove', onMove, true)
          window.removeEventListener('pointerup', onEnd, true)
          window.removeEventListener('pointercancel', onEnd, true)
          window.removeEventListener('blur', onEnd, true)
        }
      }, [onReorder, onDraggingChange])

      const handleKeyDown = useCallback((event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
      }, [onClose])

      const rows = visible.map((item) => {
        const dragging = !!drag && drag.id === item.id
        const rowClass = 'tlbd-item'
          + (item.id === activeId ? ' tlbd-active' : '')
          + (dragging ? ' tlbd-dragging' : '')

        if (!editing) {
          return h('button', {
            key: item.id,
            type: 'button',
            className: rowClass,
            title: item.label,
            onPointerDown: (event) => event.stopPropagation(),
            onClick: () => onSelect(item.id),
          },
            itemGlyph(item, 16, item.id === activeId),
            h('span', { className: 'tlbd-item-label' }, item.label)
          )
        }

        return h('div', {
          key: item.id,
          className: rowClass,
          style: dragging ? { transform: 'translateY(' + Math.round(drag.residual) + 'px)' } : undefined,
          onPointerDown: (event) => event.stopPropagation(),
        },
          h('button', {
            type: 'button',
            className: 'tlbd-grip',
            'aria-label': '拖动排序：' + item.label,
            title: '按住拖动可调整顺序',
            onPointerDown: (event) => handlePointerDown(event, item.id),
            onClick: (event) => event.stopPropagation(),
          }, icon('grip', 15)),
          itemGlyph(item, 16, item.id === activeId),
          h('span', { className: 'tlbd-item-label', title: item.label }, item.label),
          h('span', { className: 'tlbd-item-tag' }, item.isCollapsed ? '收纳' : '常驻'),
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': item.isCollapsed ? 'false' : 'true',
            'aria-label': '把 ' + item.label + (item.isCollapsed ? ' 固定到侧栏' : ' 收进收纳抽屉'),
            className: 'tlbd-switch' + (item.isCollapsed ? '' : ' tlbd-switch-on'),
            title: item.isCollapsed ? '收纳中 — 点击固定到侧栏' : '常驻侧栏 — 点击收进抽屉',
            onPointerDown: (event) => event.stopPropagation(),
            onClick: (event) => {
              event.stopPropagation()
              onToggleItem(item.id)
            },
          })
        )
      })

      const emptyHint = editing
        ? '没有可管理的条目：宿主还没有注册任何侧栏导航行。'
        : '所有条目都在侧栏常驻。点「编辑」可以把它们收进来。'

      return h('div', {
        className: 'tlbd-panel' + (drag ? ' tlbd-panel-dragging' : ''),
        role: 'dialog',
        'aria-modal': 'false',
        'aria-label': '导航收纳面板',
        'data-tlbd-panel': '',
        ref: panelRef,
        tabIndex: -1,
        style: {
          left: anchor.left + 'px',
          top: anchor.top + 'px',
          width: anchor.width + 'px',
          maxHeight: anchor.maxHeight + 'px',
        },
        onKeyDown: handleKeyDown,
      },
        h('div', { className: 'tlbd-panel-head' },
          h('span', { className: 'tlbd-panel-title' },
            h('span', { className: 'tlbd-panel-name' }, '导航收纳'),
            h('span', { className: 'tlbd-panel-hint' }, editing
              ? '拖动 ≡ 排序 · 开关决定常驻或收纳'
              : (visible.length > 0 ? visible.length + ' 项已收纳 · 固定后回到侧栏' : '侧栏已收纳全部条目')
            )
          ),
          h('button', {
            type: 'button',
            className: 'tlbd-icon-btn' + (editing ? ' tlbd-on' : ''),
            'aria-pressed': editing ? 'true' : 'false',
            title: editing ? '完成编辑并保存' : '编辑与排序',
            onClick: () => onToggleEditing(!editing),
          }, icon(editing ? 'check' : 'edit', 15), h('span', { className: 'tlbd-btn-text' }, editing ? '完成' : '编辑')),
          h('button', {
            type: 'button',
            className: 'tlbd-icon-btn',
            'aria-label': '关闭收纳面板',
            title: '关闭',
            onClick: () => onClose(),
          }, icon('close', 15))
        ),
        h('div', { className: 'tlbd-panel-body' },
          visible.length ? rows : h('div', { className: 'tlbd-empty' }, emptyHint)
        ),
        h('div', { className: 'tlbd-panel-foot' },
          h('span', { className: 'tlbd-foot-hint' }, '配置保存在本地 · 键 tl_better_dsh_nav_config')
        )
      )
    }

    /* ==================================================================
     * 主组件：状态、持久化、宿主接管
     * ================================================================== */

    function Navigator(props) {
      const { ctx } = props

      const revision = useSlotRevision(ctx)
      const activeId = useActivePanelId(ctx)
      /** 会话头部有没有真的把这枚刷新按钮挂出来（没挂上就在右上角补兜底）。 */
      const headerMounted = useHeaderCellMounted()
      const discovered = useMemo(() => readDiscovered(ctx), [ctx, revision])
      /** 认领来的外部行：不在 sidebar.panellist 里，只能按 DOM 认领（如「记忆看板」）。 */
      const [extras, setExtras] = useState([])
      /** 外部行 id → 原按钮节点，点镜像行时把 click 转发过去。 */
      const foreignRef = useRef(new Map())
      /** 外部行排在前面：它们在宿主 DOM 里原本就在导航区上方。 */
      const available = useMemo(() => extras.concat(discovered), [extras, discovered])
      /** 首次被认领的外部行要回到队首（见 mergeItems 的 frontIds）。 */
      const frontIds = useMemo(() => extras.map((item) => item.id), [extras])

      const [items, setItems] = useState(null)
      const [dockHost, setDockHost] = useState(null)
      const [rail, setRail] = useState(false)
      const [open, setOpen] = useState(false)
      const [editing, setEditing] = useState(false)
      const [anchor, setAnchor] = useState(null)

      const triggerRef = useRef(null)
      const panelRef = useRef(null)
      const persistedRef = useRef(null)

      /* ---- 条目状态：首载读本地，之后随宿主注册变化增量同步 ---- */
      useEffect(() => {
        setItems((prev) => {
          if (prev === null) {
            const stored = readStoredConfig()
            return mergeItems(available, stored ? stored.items : [], DEFAULT_COLLAPSED, frontIds)
          }
          const saved = prev.map((item) => ({ id: item.id, isCollapsed: item.isCollapsed }))
          const merged = mergeItems(available, saved, DEFAULT_COLLAPSED, frontIds)
          const sameShape = merged.length === prev.length
            && merged.every((item, index) => item.id === prev[index].id && item.isCollapsed === prev[index].isCollapsed)
          if (!sameShape) return merged
          // 形状没变：只把新拿到的 entry/label 引用换进来，保持数组引用稳定
          let changed = false
          const next = prev.map((item, index) => {
            const fresh = merged[index]
            if (fresh && (fresh.entry !== item.entry || fresh.label !== item.label)) {
              changed = true
              return Object.assign({}, item, { entry: fresh.entry, label: fresh.label })
            }
            return item
          })
          return changed ? next : prev
        })
      }, [available, frontIds])

      /* ---- 持久化：任何顺序/归属变化都落盘（拖拽过程中也是幂等的） ---- */
      useEffect(() => {
        if (!items || persistedRef.current === items) return
        persistedRef.current = items
        writeStoredConfig(items)
      }, [items])

      /* ---- 接管宿主 nav：打隐藏标记 + 在原位置插一个自己的容器 ---- */
      useEffect(() => {
        let timer = 0
        let disposed = false
        let watchedNav = null
        let rootObserver = null
        let sizeObserver = null
        /** 当前 dock 宿主节点；关闭面板/重挂载时用来判断是否还挂在文档里。 */
        let dockEl = null

        /**
         * 宿主自己会整块隐藏导航（`[data-windows-titlebar] .collapsed .panelList{display:none}`）。
         * 不能量 nav 的 rect：nav 已被我们 display:none，量出来恒为 0，会把自己也一起藏掉。
         * 所以改为复现宿主的判定条件：侧栏根上有 collapsed 类 + 文档里存在 windows titlebar 标记。
         */
        const hostHidesNav = () => {
          const root = dockEl && dockEl.parentNode
          if (!root || !root.classList) return false
          // 0.3.0 起 dock 的父级是 scrollArea，collapsed 类在更外层的 sidebar root 上；
          // 向上探几层（同时兼容旧版 root 自带 collapsed 的结构）。
          let collapsed = false
          let node = root
          for (let i = 0; i < 4 && node && node.classList; i += 1) {
            if (Array.from(node.classList).some((name) => name.indexOf('collapsed') >= 0)) {
              collapsed = true
              break
            }
            node = node.parentElement
          }
          if (!collapsed) return false
          return !!document.querySelector('[data-windows-titlebar]')
        }

        /** 跟着宿主走：宿主整块隐藏导航，或侧栏列本身被收起（0 尺寸）时，dock 一起隐藏。 */
        const syncHostVisibility = () => {
          const host = dockEl
          if (!host) return
          let hidden = hostHidesNav()
          if (!hidden && host.parentNode) {
            try {
              const rect = host.parentNode.getBoundingClientRect()
              hidden = rect.width === 0 || rect.height === 0
            } catch (err) {
              hidden = false
            }
          }
          if (hidden) {
            if (!host.hasAttribute(ATTR_HOST_HIDDEN)) host.setAttribute(ATTR_HOST_HIDDEN, '')
          } else if (host.hasAttribute(ATTR_HOST_HIDDEN)) {
            host.removeAttribute(ATTR_HOST_HIDDEN)
          }
        }

        /**
         * 认领/释放外部行。外部插件直接塞进侧栏根节点的按钮（例如「记忆看板」）不是 slot cell，
         * 拿不到 entry，只能按 DOM 认领：打标记隐藏原按钮，在 dock 里画一个镜像行。
         * 不做「搬 DOM」——对方的 React 仍然持有原父节点，搬走之后它再动子节点就会抛 removeChild。
         */
        const scanExtras = () => {
          if (disposed) return
          const root = dockEl && dockEl.parentNode
          if (!root) return
          // 宿主偶尔给 nav 套一层 div：认领范围再往上探一层，避免把外部行漏在容器外
          let rows = readForeignRows(root)
          let owner = root
          if (!rows.length && root.parentElement && root.parentElement.classList && root.parentElement.classList.length) {
            const outer = readForeignRows(root.parentElement)
            if (outer.length) {
              rows = outer
              owner = root.parentElement
            }
          }
          const claimed = new Set()
          rows.forEach((row) => {
            claimed.add(row.el)
            if (!row.el.hasAttribute(ATTR_ADOPTED)) row.el.setAttribute(ATTR_ADOPTED, '')
          })
          for (let i = 0; i < owner.children.length; i += 1) {
            const node = owner.children[i]
            if (node.hasAttribute && node.hasAttribute(ATTR_ADOPTED) && !claimed.has(node)) {
              node.removeAttribute(ATTR_ADOPTED)
            }
          }
          const map = new Map()
          rows.forEach((row) => map.set(row.id, row.el))
          foreignRef.current = map
          setExtras((prev) => {
            const same = prev.length === rows.length && prev.every((item, index) => (
              item.id === rows[index].id
              && item.label === rows[index].label
              && item.iconNode === rows[index].iconNode
            ))
            if (same) return prev
            return rows.map((row) => ({
              id: row.id,
              label: row.label,
              order: 0,
              entry: null,
              foreign: true,
              iconNode: row.iconNode,
            }))
          })
        }

        const watchRoot = (nav) => {
          const root = nav && nav.parentNode
          if (rootObserver) {
            rootObserver.disconnect()
            rootObserver = null
          }
          if (sizeObserver) {
            sizeObserver.disconnect()
            sizeObserver = null
          }
          if (!root) return
          if (typeof MutationObserver !== 'undefined') {
            rootObserver = new MutationObserver(() => {
              syncHostVisibility()
              scanExtras()
            })
            rootObserver.observe(root, { attributes: true, attributeFilter: ['class', 'style'], childList: true })
          }
          if (typeof ResizeObserver !== 'undefined') {
            sizeObserver = new ResizeObserver(syncHostVisibility)
            sizeObserver.observe(root)
          }
          syncHostVisibility()
        }

        const attach = () => {
          if (disposed) return
          // 已经接管且节点仍然有效：只复核可见性，别做无谓的 DOM 扫描
          if (
            watchedNav && watchedNav.isConnected
            && dockEl && dockEl.isConnected
            && dockEl.parentNode === watchedNav.parentNode
          ) {
            syncHostVisibility()
            return
          }
          const nav = findSourceNav()
          if (!nav || !nav.parentNode) return
          nav.setAttribute(ATTR_SOURCE, '')
          // 清掉遗留的 dock（侧栏重挂载/热重载时会残留空壳）
          document.querySelectorAll('[' + ATTR_DOCK + ']').forEach((node) => {
            if (node !== dockEl && node.parentNode) node.parentNode.removeChild(node)
          })
          let host = dockEl && dockEl.isConnected && dockEl.parentNode === nav.parentNode ? dockEl : null
          if (!host) {
            host = document.createElement('div')
            host.setAttribute(ATTR_DOCK, '')
            nav.parentNode.insertBefore(host, nav)
          }
          // 0.3.0 起 nav 的父级是 CSS Grid（scrollArea 三列布局），新插入的 dock 没有
          // grid-area 会被自动排进 4px 宽的第一列 → 触发 rail 模式并与原生行图标重叠。
          // 复制源 nav 的计算 grid-area，让 dock 落在同一单元格并撑满列宽。
          try {
            const parentStyle = window.getComputedStyle(nav.parentNode)
            if (parentStyle.display && parentStyle.display.indexOf('grid') >= 0) {
              const navStyle = window.getComputedStyle(nav)
              host.style.gridArea = navStyle.gridArea
              host.style.minWidth = '0'
              host.style.width = 'auto'
            } else {
              host.style.gridArea = ''
            }
          } catch (err) {
            /* 样式不可读时保持旧布局 */
          }
          dockEl = host
          watchRoot(nav)
          scanExtras()
          setDockHost((prev) => (prev === host ? prev : host))
        }

        const schedule = () => {
          if (timer || disposed) return
          timer = window.setTimeout(() => {
            timer = 0
            attach()
          }, 120)
        }

        attach()
        const observer = new MutationObserver(schedule)
        observer.observe(document.body, { childList: true, subtree: true })
        return () => {
          disposed = true
          observer.disconnect()
          if (rootObserver) rootObserver.disconnect()
          rootObserver = null
          if (sizeObserver) sizeObserver.disconnect()
          sizeObserver = null
          watchedNav = null
          dockEl = null
          if (foreignRef.current) foreignRef.current.clear()
          if (timer) window.clearTimeout(timer)
        }
      }, [])

      /* ---- 窄轨检测：侧栏收起成 rail 时只留图标 ---- */
      useEffect(() => {
        if (!dockHost || typeof ResizeObserver === 'undefined') return
        const measure = () => {
          const width = dockHost.getBoundingClientRect().width
          setRail(width > 0 && width < RAIL_BREAKPOINT)
          if (width === 0) setOpen(false)
        }
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(dockHost)
        return () => observer.disconnect()
      }, [dockHost])

      /* ---- 浮层定位：贴着侧栏右缘、与 tlbetterdsh 按钮对齐 ---- */
      const measureAnchor = useCallback(() => {
        const host = dockHost
        const trigger = triggerRef.current
        if (!host || !trigger) return
        const triggerRect = trigger.getBoundingClientRect()
        const dockRect = host.getBoundingClientRect()
        const viewportW = window.innerWidth || 1280
        const viewportH = window.innerHeight || 800
        const width = Math.max(240, Math.min(PANEL_WIDTH, viewportW - 24))
        const maxHeight = Math.max(200, Math.min(PANEL_MAX_HEIGHT, viewportH - 24))
        const left = Math.min(
          Math.max(8, dockRect.right + GUTTER),
          Math.max(8, viewportW - width - 8)
        )
        const top = Math.max(12, Math.min(triggerRect.top - 8, viewportH - maxHeight - 12))
        setAnchor({
          left: Math.round(left),
          top: Math.round(top),
          width: Math.round(width),
          maxHeight: Math.round(maxHeight),
        })
      }, [dockHost])

      useLayoutEffect(() => {
        if (open) measureAnchor()
      }, [open, measureAnchor])

      useEffect(() => {
        if (!open) return
        const onMove = () => measureAnchor()
        window.addEventListener('resize', onMove)
        window.addEventListener('scroll', onMove, true)
        return () => {
          window.removeEventListener('resize', onMove)
          window.removeEventListener('scroll', onMove, true)
        }
      }, [open, measureAnchor])

      /* ---- 点击面板外关闭：pointerdown 捕获，不抢宿主的 click ---- */
      useEffect(() => {
        if (!open) return
        const onPointerDown = (event) => {
          const target = event.target
          if (!target || typeof target.nodeType !== 'number') return
          if (panelRef.current && panelRef.current.contains(target)) return
          if (triggerRef.current && triggerRef.current.contains(target)) return
          if (dockHost && dockHost.contains(target)) return
          setOpen(false)
          setEditing(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => document.removeEventListener('pointerdown', onPointerDown, true)
      }, [open, dockHost])

      /* ---- 交互 ---- */
      const handleSelect = useCallback((id) => {
        // 外部行没有 main 面板可切，触发它自己的按钮点击即可（对方原有逻辑全部保留）
        if (typeof id === 'string' && id.indexOf(EXT_PREFIX) === 0) {
          const el = foreignRef.current.get(id)
          if (el && typeof el.click === 'function') {
            try {
              el.click()
            } catch (err) {
              /* 外部行已经被对方卸载，忽略 */
            }
          }
          setOpen(false)
          setEditing(false)
          return
        }
        const layout = getLayout(ctx)
        if (layout && typeof layout.selectPanel === 'function') {
          try {
            layout.selectPanel(id)
          } catch (err) {
            /* 该条目没有注册 main 面板时宿主会抛错，忽略即可 */
          }
        }
        setOpen(false)
        setEditing(false)
      }, [ctx])

      const handleToggle = useCallback(() => {
        if (open) {
          setOpen(false)
          setEditing(false)
          return
        }
        measureAnchor()
        setOpen(true)
      }, [open, measureAnchor])

      const handleClose = useCallback(() => {
        setOpen(false)
        setEditing(false)
      }, [])

      const handleToggleItem = useCallback((id) => {
        setItems((prev) => {
          if (!prev) return prev
          return prev.map((item) => (
            item.id === id ? Object.assign({}, item, { isCollapsed: !item.isCollapsed }) : item
          ))
        })
      }, [])

      const handleReorder = useCallback((visibleIds, nextVisible) => {
        if (!visibleIds || !nextVisible) return
        setItems((prev) => (prev ? reorderVisible(prev, visibleIds, nextVisible) : prev))
      }, [])

      const handleToggleEditing = useCallback((next) => {
        setEditing(next)
        if (!next && items) writeStoredConfig(items)
      }, [items])

      const handleDraggingChange = useCallback((dragging) => {
        if (dragging) setEditing(true)
      }, [])

      /* ---- 渲染：两个 portal，本体不占宿主 overlay 的任何像素 ---- */
      const dock = dockHost && items && ReactDOM ? ReactDOM.createPortal(
        h(Dock, {
          items,
          activeId,
          rail,
          isOpen: open,
          onSelect: handleSelect,
          onToggle: handleToggle,
          buttonRef: triggerRef,
        }),
        dockHost
      ) : null

      const panel = open && anchor && items && ReactDOM ? ReactDOM.createPortal(
        h(Flyout, {
          items,
          activeId,
          editing,
          anchor,
          panelRef,
          onSelect: handleSelect,
          onToggleItem: handleToggleItem,
          onToggleEditing: handleToggleEditing,
          onReorder: handleReorder,
          onClose: handleClose,
          onDraggingChange: handleDraggingChange,
        }),
        document.body
      ) : null

      /* 会话头部工具区只在打开会话后才渲染；没渲染时在同一个右上角补一枚兜底按钮，
       * 头部一挂上（headerMounted === true）兜底立即消失，不会出现两枚。 */
      const floating = headerMounted ? null : ReactDOM.createPortal(
        h('div', { className: 'tlbd-float' }, refreshButton('tlbd-hbtn-float', 'data-tlbd-refresh-float')),
        document.body
      )

      return h(React.Fragment, null, dock, panel, floating)
    }

    /* ==================================================================
     * 工作区折叠
     *
     * 宿主只做了「会话水位线」折叠（overflow:<key> 行），没有工作区级折叠。
     * 做法与侧栏接管一致：不改宿主 DOM 结构，只按 data-row-key 生成一条
     * 隐藏规则，宿主 React 完全不知道我们在藏行，不会与它的 diff 打架。
     *
     *   · 自动：工作区「最后活动」超过 N 天（默认 5）即折叠
     *     最后活动 = max(工作区 updatedAt, createdAt, 其下所有会话 updatedAt)
     *   · 手动：fold = 强制折叠，keep = 强制常驻；手动永远优先于自动
     *   · 折叠集合渲染成
     *     [data-row-key="workspace:<id>"],[data-row-key="session:<sid>"],…{
     *       display:none!important }
     *     写进 #tlbetterdsh-ws-style
     * ================================================================== */

    const WS_STORAGE_KEY = 'tl_better_dsh_ws_config'
    const WS_CFG_VERSION = 1
    const WS_DEFAULT_DAYS = 5
    const WS_DAY_MS = 86400000
    const ATTR_WS = 'data-tlbd-ws'
    const WS_STYLE_ID = 'tlbetterdsh-ws-style'

    /** 任意时间表示 → 毫秒；认不出返回 0（当作「未知」而不是「很旧」）。 */
    function toMs(value) {
      if (typeof value === 'number' && isFinite(value)) return value > 1e11 ? value : value * 1000
      if (typeof value === 'string' && value) {
        const parsed = Date.parse(value)
        return isNaN(parsed) ? 0 : parsed
      }
      return 0
    }

    function normalizePath(value) {
      return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    }

    /** 配置解析：坏数据一律回落「自动 / 5 天 / 无手动标记」。 */
    function parseWsConfig(raw) {
      let data = raw
      if (typeof raw === 'string') {
        try {
          data = JSON.parse(raw)
        } catch (err) {
          data = null
        }
      }
      const fallback = { version: WS_CFG_VERSION, auto: true, days: WS_DEFAULT_DAYS, folds: {} }
      if (!data || typeof data !== 'object') return fallback
      const folds = {}
      if (data.folds && typeof data.folds === 'object') {
        Object.keys(data.folds).forEach((key) => {
          const value = data.folds[key]
          if (value === 'fold' || value === 'keep') folds[key] = value
        })
      }
      const days = Number(data.days)
      return {
        version: WS_CFG_VERSION,
        auto: data.auto !== false,
        days: isFinite(days) && days > 0 ? Math.min(365, Math.floor(days)) : WS_DEFAULT_DAYS,
        folds,
      }
    }

    function serializeWsConfig(cfg) {
      const safe = parseWsConfig(cfg)
      return JSON.stringify({
        version: WS_CFG_VERSION,
        at: new Date().toISOString(),
        auto: safe.auto,
        days: safe.days,
        folds: safe.folds,
      })
    }

    /** localStorage 取用：浏览器里是 window.localStorage，测试/无 window 环境退到全局同名对象。 */
    function wsStorage() {
      try {
        if (typeof window !== 'undefined' && window && window.localStorage) return window.localStorage
      } catch (err) {
        /* ignore */
      }
      try {
        if (typeof localStorage !== 'undefined' && localStorage) return localStorage
      } catch (err) {
        /* ignore */
      }
      return null
    }

    function readStoredWsConfig() {
      try {
        const store = wsStorage()
        return parseWsConfig(store ? store.getItem(WS_STORAGE_KEY) : null)
      } catch (err) {
        return parseWsConfig(null)
      }
    }

    function writeStoredWsConfig(cfg) {
      try {
        const store = wsStorage()
        if (store) store.setItem(WS_STORAGE_KEY, serializeWsConfig(cfg))
      } catch (err) {
        /* 隐私模式 / 配额满：忽略，退化成「本次会话内有效」 */
      }
    }

    /** 每个工作区的最后活动时间（毫秒）。 */
    function wsFreshness(items, byId) {
      const map = new Map()
      ;(Array.isArray(items) ? items : []).forEach((item) => {
        let newest = Math.max(toMs(item.updatedAt), toMs(item.createdAt))
        ;(item.sessionIds || []).forEach((sid) => {
          const summary = byId ? byId[sid] : null
          if (!summary) return
          const at = toMs(summary.updatedAt)
          if (at > newest) newest = at
        })
        map.set(item.id, newest)
      })
      return map
    }

    /** 折叠父目录时把子工作区一起收走（宿主支持按路径嵌套工作区）。 */
    function wsWithDescendants(ids, items) {
      const out = new Set(ids || [])
      if (!out.size) return out
      const pathById = new Map()
      ;(Array.isArray(items) ? items : []).forEach((item) => {
        const path = normalizePath(item.path)
        if (path) pathById.set(item.id, path)
      })
      let grew = true
      while (grew) {
        grew = false
        ;(Array.isArray(items) ? items : []).forEach((item) => {
          if (out.has(item.id)) return
          const childPath = pathById.get(item.id)
          if (!childPath) return
          const parents = Array.from(out)
          for (let i = 0; i < parents.length; i += 1) {
            const parentPath = pathById.get(parents[i])
            if (!parentPath) continue
            if (childPath.length > parentPath.length && childPath.indexOf(parentPath + '/') === 0) {
              out.add(item.id)
              grew = true
              return
            }
          }
        })
      }
      return out
    }

    /** 当前该折叠的工作区集合：手动 fold > 手动 keep > 自动判定。 */
    function wsFoldSet(items, byId, cfg, nowMs) {
      const safe = parseWsConfig(cfg)
      const freshness = wsFreshness(items, byId)
      const limit = safe.days * WS_DAY_MS
      const set = new Set()
      ;(Array.isArray(items) ? items : []).forEach((item) => {
        const manual = safe.folds[item.id]
        if (manual === 'fold') {
          set.add(item.id)
          return
        }
        if (manual === 'keep') return
        if (!safe.auto) return
        const at = freshness.get(item.id) || 0
        // 时间未知的工作区一律留在常驻区，宁可不折也不误折
        if (at > 0 && nowMs - at > limit) set.add(item.id)
      })
      return wsWithDescendants(set, items)
    }

    function cssAttr(value) {
      return String(value == null ? '' : value).replace(/["\\]/g, '\\$&')
    }

    /** 折叠集合 → 一条隐藏规则（空集合返回空串）。 */
    function wsHideCss(foldedIds, items) {
      if (!foldedIds || !foldedIds.size) return ''
      const selectors = []
      ;(Array.isArray(items) ? items : []).forEach((item) => {
        if (!foldedIds.has(item.id)) return
        selectors.push('[data-row-key="workspace:' + cssAttr(item.id) + '"]')
        selectors.push('[data-row-key="overflow:' + cssAttr(item.id) + '"]')
        ;(item.sessionIds || []).forEach((sid) => {
          selectors.push('[data-row-key="session:' + cssAttr(sid) + '"]')
        })
      })
      if (!selectors.length) return ''
      return selectors.join(',') + '{display:none!important}'
    }

    function wsAgeLabel(ms, nowMs) {
      if (!ms) return '未知'
      const days = Math.floor(Math.max(0, nowMs - ms) / WS_DAY_MS)
      if (days <= 0) return '今天'
      if (days === 1) return '1 天前'
      if (days < 30) return days + ' 天前'
      const months = Math.floor(days / 30)
      return months + ' 个月前'
    }

    function getService(ctx, key) {
      if (!ctx || typeof ctx.get !== 'function') return null
      try {
        return ctx.get(key) || null
      } catch (err) {
        return null
      }
    }

    /** ObservableSnapshot（getSnapshot/subscribe）→ React 当前值。 */
    function readSnapshot(observable) {
      if (!observable || typeof observable.getSnapshot !== 'function') return null
      try {
        return observable.getSnapshot()
      } catch (err) {
        return null
      }
    }

    /**
     * ObservableSnapshot → React 状态。
     * 这里刻意用 useState + subscribe 而不是 useSyncExternalStore：宿主的快照是
     * 稳定引用，但同类第三方快照（以及显式 map 出来的派生快照）不保证稳定，
     * useSyncExternalStore 遇到不稳定 getSnapshot 会直接把整棵子树炸掉 ——
     * 折叠条崩掉不该连累侧栏导航，因此宁多一次渲染也不冒这个险。
     */
    function useObservable(observable) {
      const [state, setState] = React.useState(() => readSnapshot(observable))
      React.useEffect(() => {
        if (!observable || typeof observable.subscribe !== 'function') return () => {}
        let alive = true
        const apply = () => {
          if (alive) setState(readSnapshot(observable))
        }
        let off = null
        try {
          off = observable.subscribe(apply)
        } catch (err) {
          off = null
        }
        apply()
        return () => {
          alive = false
          try {
            if (typeof off === 'function') off()
          } catch (err) {
            /* ignore */
          }
        }
      }, [observable])
      return state
    }

    /** 折叠条自己的错误边界：任何异常都只让这一块消失，不影响导航与刷新。 */
    class FoldBoundary extends React.Component {
      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch(error) {
        console.warn('[tlbetterdsh] workspace fold failed', error)
      }

      render() {
        return this.state && this.state.failed ? null : this.props.children
      }
    }

    /** 工作区树容器（宿主在 sidebar 里渲染的 role=tree）。 */
    function findWorkspaceTree() {
      const trees = document.querySelectorAll('[role="tree"]')
      for (let i = 0; i < trees.length; i += 1) {
        const tree = trees[i]
        if (!tree.parentNode) continue
        if (tree.closest('[' + ATTR_WS + ']')) continue
        return tree
      }
      return null
    }

    /** 把折叠条挂到工作区列表正下方（同一个滚动容器内，跟随滚动）。 */
    function ensureFoldHost() {
      const tree = findWorkspaceTree()
      if (!tree) return null
      let node = document.querySelector('[' + ATTR_WS + ']')
      if (node && node.parentNode === tree.parentNode && node.previousSibling === tree) return node
      if (!node) node = document.createElement('div')
      node.setAttribute(ATTR_WS, '')
      if (node.parentNode) node.parentNode.removeChild(node)
      tree.parentNode.insertBefore(node, tree.nextSibling)
      return node
    }

    function removeFoldHost() {
      const nodes = document.querySelectorAll('[' + ATTR_WS + ']')
      for (let i = 0; i < nodes.length; i += 1) {
        if (nodes[i].parentNode) nodes[i].parentNode.removeChild(nodes[i])
      }
      const style = document.getElementById(WS_STYLE_ID)
      if (style && style.parentNode) style.parentNode.removeChild(style)
    }

    function applyHideCss(css) {
      let el = document.getElementById(WS_STYLE_ID)
      if (!css) {
        if (el) el.textContent = ''
        return
      }
      if (!el) {
        el = document.createElement('style')
        el.id = WS_STYLE_ID
        document.head.appendChild(el)
      }
      if (el.textContent !== css) el.textContent = css
    }

    function WorkspaceFold(props) {
      const ctx = props.ctx
      const wsService = getService(ctx, 'workspaces')
      const sessionService = getService(ctx, 'sessions')
      const wsSnapshot = useObservable(wsService && wsService.list ? wsService.list : null)
      const sessionSnapshot = useObservable(sessionService && sessionService.list ? sessionService.list : null)

      const [cfg, setCfg] = React.useState(readStoredWsConfig)
      const [host, setHost] = React.useState(null)
      const [open, setOpen] = React.useState(false)
      const [managing, setManaging] = React.useState(false)
      const firstCfgRun = React.useRef(true)

      const items = React.useMemo(() => {
        const raw = wsSnapshot && Array.isArray(wsSnapshot.items) ? wsSnapshot.items : []
        const out = []
        raw.forEach((entry) => {
          const id = entry && entry.workspaceId != null ? String(entry.workspaceId) : ''
          if (!id) return
          out.push({
            id,
            title: String(entry.title || entry.path || id),
            path: typeof entry.path === 'string' ? entry.path : '',
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt,
            sessionIds: Array.isArray(entry.sessionIds) ? entry.sessionIds.map(String) : [],
          })
        })
        return out
      }, [wsSnapshot])

      const byId = sessionSnapshot && sessionSnapshot.byId ? sessionSnapshot.byId : null
      const freshness = React.useMemo(() => wsFreshness(items, byId), [items, byId])
      const foldedIds = React.useMemo(() => wsFoldSet(items, byId, cfg, Date.now()), [items, byId, cfg])
      const hideCss = React.useMemo(() => wsHideCss(foldedIds, items), [foldedIds, items])

      /* 找宿主工作区树，把折叠条挂在它下面 */
      React.useEffect(() => {
        let cancelled = false
        let retry = 0
        let pending = 0
        const attach = () => {
          if (cancelled) return
          const node = ensureFoldHost()
          if (node) {
            setHost(node)
            return
          }
          retry = window.setTimeout(attach, 400)
        }
        attach()
        const observer = new MutationObserver(() => {
          window.clearTimeout(pending)
          pending = window.setTimeout(attach, 120)
        })
        observer.observe(document.body, { childList: true, subtree: true })
        return () => {
          cancelled = true
          window.clearTimeout(retry)
          window.clearTimeout(pending)
          observer.disconnect()
        }
      }, [])

      /* 折叠状态 → 一条隐藏规则（不碰宿主 DOM） */
      React.useEffect(() => {
        applyHideCss(hideCss)
      }, [hideCss])

      /* 配置落盘（首帧不写，避免没折过也留一份默认配置） */
      React.useEffect(() => {
        if (firstCfgRun.current) {
          firstCfgRun.current = false
          return
        }
        writeStoredWsConfig(cfg)
      }, [cfg])

      const setFold = React.useCallback((id, mode) => {
        setCfg((prev) => {
          const folds = Object.assign({}, prev.folds)
          if (mode === 'auto') delete folds[id]
          else folds[id] = mode
          return Object.assign({}, prev, { folds })
        })
      }, [])

      if (!host || !items.length) return null

      const nowMs = Date.now()
      const folded = items.filter((item) => foldedIds.has(item.id))

      const head = h('div', {
        className: 'tlbd-ws-head' + (folded.length ? '' : ' tlbd-ws-head-idle'),
        'data-tlbd-ws-head': '',
        role: 'button',
        tabIndex: 0,
        title: folded.length ? '展开/收起已折叠的工作区列表' : '还没有折叠的工作区',
        onClick: () => setOpen((value) => !value),
        onKeyDown: (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          event.stopPropagation()
          setOpen((value) => !value)
        },
      },
        h('span', { className: 'tlbd-ws-chev' + (open ? ' tlbd-ws-chev-open' : '') }, icon('chevron', 14)),
        h('span', { className: 'tlbd-ws-label' },
          folded.length ? '已折叠 ' + folded.length + ' 个工作区' : '工作区折叠'),
        h('span', { className: 'tlbd-ws-spacer' }),
        h('button', {
          type: 'button',
          className: 'tlbd-ws-manage' + (managing ? ' tlbd-ws-manage-on' : ''),
          'data-tlbd-ws-manage': '',
          title: '管理每个工作区的折叠状态',
          onClick: (event) => {
            event.stopPropagation()
            setManaging((value) => !value)
          },
        }, icon('sliders', 12), h('span', null, '管理'))
      )

      const list = open && folded.length ? h('div', { className: 'tlbd-ws-list', 'data-tlbd-ws-list': '' },
        folded.map((item) => h('div', { className: 'tlbd-ws-item', key: item.id },
          h('span', { className: 'tlbd-ws-glyph' }, icon('folder', 14)),
          h('span', { className: 'tlbd-ws-name', title: item.path || item.title }, item.title),
          h('span', { className: 'tlbd-ws-age' }, wsAgeLabel(freshness.get(item.id), nowMs)),
          h('button', {
            type: 'button',
            className: 'tlbd-ws-take',
            'data-tlbd-ws-take': item.id,
            title: '把这个工作区取回常驻区',
            onClick: () => setFold(item.id, 'keep'),
          }, '取回')
        ))
      ) : null

      const panel = managing ? h('div', { className: 'tlbd-ws-panel', 'data-tlbd-ws-panel': '' },
        h('div', { className: 'tlbd-ws-panel-head' },
          h('span', null, '工作区（' + items.length + '）'),
          h('button', {
            type: 'button',
            className: 'tlbd-ws-reset',
            'data-tlbd-ws-reset': '',
            title: '清掉所有手动标记，完全交给自动判定',
            onClick: () => setCfg((prev) => Object.assign({}, prev, { folds: {} })),
          }, '清除手动')
        ),
        h('div', { className: 'tlbd-ws-panel-list' },
          items.map((item) => {
            const isFolded = foldedIds.has(item.id)
            const manual = cfg.folds[item.id]
            const source = manual === 'fold'
              ? '手动折叠'
              : manual === 'keep'
                ? '手动常驻'
                : isFolded ? '自动折叠' : '自动常驻'
            return h('div', { className: 'tlbd-ws-row', key: item.id },
              h('span', { className: 'tlbd-ws-glyph' }, icon('folder', 14)),
              h('span', { className: 'tlbd-ws-name', title: item.path || item.title }, item.title),
              h('span', { className: 'tlbd-ws-age' }, wsAgeLabel(freshness.get(item.id), nowMs)),
              h('span', { className: 'tlbd-ws-tag' }, source),
              h('button', {
                type: 'button',
                role: 'switch',
                'aria-checked': isFolded ? 'true' : 'false',
                className: 'tlbd-switch tlbd-switch-sm' + (isFolded ? ' tlbd-switch-on' : ''),
                'data-tlbd-ws-toggle': item.id,
                title: isFolded ? '取回常驻区' : '收进折叠栏',
                onClick: () => setFold(item.id, isFolded ? 'keep' : 'fold'),
              }, h('span', { className: 'tlbd-switch-knob' }))
            )
          })
        ),
        h('div', { className: 'tlbd-ws-panel-foot' },
          h('label', { className: 'tlbd-ws-auto' },
            h('input', {
              type: 'checkbox',
              checked: cfg.auto !== false,
              'data-tlbd-ws-auto': '',
              onChange: () => setCfg((prev) => Object.assign({}, prev, { auto: prev.auto === false })),
            }),
            h('span', null, '自动折叠')
          ),
          h('input', {
            type: 'number',
            min: '1',
            max: '365',
            value: String(cfg.days || WS_DEFAULT_DAYS),
            className: 'tlbd-ws-days',
            'data-tlbd-ws-days': '',
            'aria-label': '自动折叠的天数',
            onChange: (event) => {
              const next = parseInt(event.target.value, 10)
              if (!isFinite(next)) return
              setCfg((prev) => Object.assign({}, prev, { days: Math.min(365, Math.max(1, next)) }))
            },
          }),
          h('span', null, '天未改动')
        )
      ) : null

      return ReactDOM.createPortal(
        h('div', { className: 'tlbd-ws' }, head, list, panel),
        host
      )
    }

    /* ==================================================================
     * 插件入口
     * ================================================================== */

    function apply(ctx) {
      if (typeof document === 'undefined' || !ReactDOM) {
        // 没有 DOM 或没有 react-dom：宿主导航保持原样，本插件不生效
        return () => {}
      }

      const style = ensureStyle()
      const off = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: SELF_ID,
        order: 1000,
      }, function TlbetterdshOverlay() {
        return h(Navigator, { ctx })
      }))

      /* 工作区折叠：独立 overlay cell，自己找宿主的工作区树挂折叠条 */
      let offWorkspaces = null
      try {
        offWorkspaces = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: SELF_ID + ':workspaces',
          order: 1001,
        }, function TlbetterdshWorkspaceFold() {
          return h(FoldBoundary, null, h(WorkspaceFold, { ctx }))
        }))
      } catch (err) {
        console.warn('[tlbetterdsh] workspace fold slot unavailable', err)
      }

      /* 刷新按钮：挂到界面右上角那排图标所在的工具区（会话作用域，每个会话一份）。 */
      let offHeader = null
      try {
        offHeader = ctx.slots.inject(HEADER_SLOT, () => ctx.slots.register({
          name: HEADER_SLOT,
          id: REFRESH_ID,
          order: 80,
          label: () => REFRESH_LABEL,
        }, HeaderRefresh))
      } catch (err) {
        console.warn('[tlbetterdsh] header utilities slot unavailable', err)
      }

      const dispose = typeof ctx.effect === 'function' ? ctx.effect(() => () => {
        try {
          if (typeof off === 'function') off()
        } catch (err) {
          /* ignore */
        }
        try {
          if (typeof offHeader === 'function') offHeader()
        } catch (err) {
          /* ignore */
        }
        try {
          if (typeof offWorkspaces === 'function') offWorkspaces()
        } catch (err) {
          /* ignore */
        }
        removeFoldHost()
        teardownDom()
        if (style.created && style.el && style.el.parentNode) style.el.parentNode.removeChild(style.el)
      }) : () => {}

      return dispose
    }

    /* ==================================================================
     * 样式：只用宿主主题 token，圆角/毛玻璃与暗色主题同源
     * ================================================================== */

    const CSS_TEXT = [
      // 只藏宿主自己的行按钮，保留 nav 里的「更多」锚点（浏览更多插件等入口仍在）
      // 0.3.0 起宿主把每行包进 div.panelEntry（并新增 pin 控件）；直接隐藏整个源 nav，
      // 与旧版隐藏全部行按钮的效果一致，并避免新版 wrapper 让 `>button` 规则失效。
      '[' + ATTR_SOURCE + ']{display:none!important;margin-top:0}',
      '[' + ATTR_DOCK + ']{flex:0 0 auto;display:block;min-width:0}',
      '[' + ATTR_DOCK + '][' + ATTR_HOST_HIDDEN + ']{display:none!important}',
      '[' + ATTR_ADOPTED + ']{display:none!important}',
      '.tlbd-dock{display:flex;flex-direction:column;gap:2px;min-width:0;margin-bottom:8px}',
      '.tlbd-row{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-primary,currentColor);',
      'font:inherit;text-align:left;display:flex;align-items:center;gap:var(--dsh-sidebar-label-gap,6px);',
      'min-height:36px;padding:7px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));',
      'border-inline:var(--dsh-sidebar-paint-inset,3px) solid transparent;background-clip:padding-box;',
      'box-sizing:border-box;border-radius:var(--dsw-radius-md,8px);width:100%;min-width:0;cursor:pointer;line-height:22px;',
      'transition:background-color .14s ease,color .14s ease}',
      '.tlbd-row:hover{background-color:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,inherit)}',
      '.tlbd-row:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4f8cff);outline-offset:1px}',
      '.tlbd-row.tlbd-active{background-color:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}',
      '.tlbd-glyph{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;flex:none}',
      // 外部行是 clone 来的 svg：让它撑满图标位，和宿主组件图标同尺度
      '.tlbd-glyph>svg{display:block;width:100%;height:100%}',
      '.tlbd-svg{display:block}',
      // 字号/行高完全继承宿主侧栏，保持与原生行同一套排版
      '.tlbd-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.tlbd-entry{position:relative}',
      '.tlbd-entry-open{background-color:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}',
      '.tlbd-entry-count{flex:none;min-width:18px;height:18px;padding:0 5px;border-radius:9px;font-size:11px;line-height:18px;',
      'text-align:center;font-variant-numeric:tabular-nums;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4f8cff) 18%,transparent);',
      'color:var(--dsw-alias-brand-primary,#6ea8ff)}',
      // 窄轨：完全复刻宿主的 collapsed 规则（36×36、12px 间距、无内边距）
      '.tlbd-rail{gap:12px;margin-bottom:12px}',
      '.tlbd-rail .tlbd-row{width:36px;min-height:36px;height:36px;padding:0;justify-content:center;',
      'border-inline:0;background-clip:border-box}',
      /* 界面右上角的刷新按钮：跟宿主那排图标同尺寸（28×28）、同圆角、同 hover 底色。 */
      '.tlbd-hbtn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;',
      'border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.tlbd-hbtn:hover{background-color:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.tlbd-hbtn:active{transform:scale(.94)}',
      '.tlbd-hbtn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
      '.tlbd-hbtn .tlbd-svg{width:16px;height:16px}',
      /* 兜底：没有打开会话、头部工具区整排不渲染时，同一个位置（右上角）自己画一枚 */
      /* 兜底位：桌面端的原生窗口按钮（最小化/最大化/关闭）画在页面最右上角，
         高度约 32–40px、横向一百多像素，任何 DOM 元素叠上去都会跟它重叠。
         所以这一枚固定落在原生按钮带**下方**，与主栏右缘对齐。 */
      '.tlbd-float{position:fixed;top:44px;right:18px;z-index:60;display:flex;align-items:center;pointer-events:auto}',
      '.tlbd-hbtn-float{background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#1b1d22) 74%,transparent);',
      'border-color:var(--dsw-alias-border-l1,transparent);backdrop-filter:blur(10px) saturate(140%)}',
      '.tlbd-rail .tlbd-label,.tlbd-rail .tlbd-entry-count{display:none}',

      /* ---- 工作区折叠条（挂在宿主工作区树下方，跟随列表滚动） ---- */
      '[' + ATTR_WS + ']{display:block;min-width:0;margin:2px 4px 10px}',
      '.tlbd-ws{display:flex;flex-direction:column;min-width:0}',
      '.tlbd-ws-head{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;',
      'min-height:28px;padding:3px 8px;border-radius:8px;color:var(--dsw-alias-label-secondary,#9aa1ad);',
      'font:inherit;font-size:12px;line-height:18px;cursor:pointer;user-select:none}',
      '.tlbd-ws-head:hover{background-color:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));',
      'color:var(--dsw-alias-label-primary,#e8eaf0)}',
      '.tlbd-ws-head:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-alias-brand-primary,#4c8dff);outline-offset:-2px}',
      '.tlbd-ws-head-idle{opacity:.72}',
      '.tlbd-ws-chev{display:inline-flex;flex:none;transition:transform .14s ease}',
      '.tlbd-ws-chev-open{transform:rotate(90deg)}',
      '.tlbd-ws-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.tlbd-ws-spacer{flex:1 1 auto}',
      '.tlbd-ws-manage{display:inline-flex;align-items:center;gap:3px;flex:none;padding:1px 7px;',
      'border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:999px;background:transparent;',
      'color:inherit;font:inherit;font-size:11px;line-height:16px;cursor:pointer}',
      '.tlbd-ws-manage:hover,.tlbd-ws-manage-on{background-color:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));',
      'color:var(--dsw-alias-label-primary,#e8eaf0)}',
      '.tlbd-ws-list,.tlbd-ws-panel{margin-top:4px;padding:4px;border-radius:10px;box-sizing:border-box;',
      'border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));',
      'background:color-mix(in srgb,var(--dsw-alias-bg-layer-2,#1d2026) 62%,transparent)}',
      '.tlbd-ws-list{max-height:220px;overflow:auto}',
      '.tlbd-ws-panel-list{max-height:208px;overflow:auto}',
      '.tlbd-ws-item,.tlbd-ws-row{display:flex;align-items:center;gap:6px;min-height:26px;padding:1px 4px;border-radius:7px}',
      '.tlbd-ws-item:hover,.tlbd-ws-row:hover{background-color:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}',
      '.tlbd-ws-glyph{display:inline-flex;flex:none;color:var(--dsw-alias-label-secondary,#9aa1ad)}',
      '.tlbd-ws-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}',
      '.tlbd-ws-age{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary,#9aa1ad);opacity:.85}',
      '.tlbd-ws-tag{flex:none;padding:0 5px;border-radius:999px;font-size:10px;line-height:15px;',
      'border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));color:var(--dsw-alias-label-secondary,#9aa1ad)}',
      '.tlbd-ws-take{flex:none;padding:0 7px;border-radius:999px;font:inherit;font-size:11px;line-height:17px;cursor:pointer;',
      'border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));background:transparent;color:var(--dsw-alias-label-primary,#e8eaf0)}',
      '.tlbd-ws-take:hover{background-color:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}',
      '.tlbd-ws-panel-head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:2px 4px 4px;',
      'font-size:11px;color:var(--dsw-alias-label-secondary,#9aa1ad)}',
      '.tlbd-ws-reset{padding:0;border:0;background:transparent;color:var(--dsw-alias-brand-primary,#4c8dff);',
      'font:inherit;font-size:11px;cursor:pointer}',
      '.tlbd-ws-panel-foot{display:flex;align-items:center;gap:6px;padding:6px 4px 2px;font-size:11px;',
      'color:var(--dsw-alias-label-secondary,#9aa1ad)}',
      '.tlbd-ws-auto{display:inline-flex;align-items:center;gap:4px;cursor:pointer}',
      '.tlbd-ws-auto input{margin:0;accent-color:var(--dsw-alias-brand-primary,#4c8dff)}',
      '.tlbd-ws-days{width:44px;padding:1px 4px;border-radius:6px;font:inherit;font-size:11px;',
      'border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));background:transparent;color:inherit}',
      '.tlbd-switch-sm{width:26px;height:15px;flex:none}',
      '.tlbd-switch-sm .tlbd-switch-knob{width:11px;height:11px}',
      '.tlbd-switch-sm.tlbd-switch-on .tlbd-switch-knob{transform:translateX(11px)}',

      '.tlbd-panel{position:fixed;z-index:85;box-sizing:border-box;display:flex;flex-direction:column;overflow:hidden;',
      'border-radius:14px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));',
      'background:color-mix(in srgb,var(--dsw-alias-bg-overlay,#14161c) 82%,transparent);',
      '-webkit-backdrop-filter:blur(12px) saturate(140%);backdrop-filter:blur(12px) saturate(140%);',
      'box-shadow:0 18px 48px rgba(0,0,0,.34),0 2px 8px rgba(0,0,0,.22);',
      'color:var(--dsw-alias-label-primary,#e8eaf0);animation:tlbd-pop .13s ease-out;outline:none}',
      '@keyframes tlbd-pop{from{opacity:0;transform:translateX(-4px)}to{opacity:1;transform:translateX(0)}}',
      '@media (prefers-reduced-motion: reduce){.tlbd-panel{animation:none}}',
      '.tlbd-panel-head{display:flex;align-items:center;gap:6px;padding:10px 10px 8px 12px;',
      'border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16));flex:none}',
      '.tlbd-panel-title{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:1px}',
      '.tlbd-panel-name{font-size:12.5px;font-weight:600;letter-spacing:.02em}',
      '.tlbd-panel-hint{font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary,rgba(232,234,240,.62));',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.tlbd-icon-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;',
      'height:26px;min-width:26px;padding:0 7px;border-radius:8px;border:1px solid transparent;background:transparent;',
      'color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:11.5px;cursor:pointer}',
      '.tlbd-icon-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,inherit)}',
      '.tlbd-icon-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4f8cff);outline-offset:1px}',
      '.tlbd-icon-btn.tlbd-on{color:var(--dsw-alias-brand-primary,#6ea8ff);',
      'border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#6ea8ff) 42%,transparent);',
      'background:color-mix(in srgb,var(--dsw-alias-brand-primary,#6ea8ff) 14%,transparent)}',
      '.tlbd-panel-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:6px;overscroll-behavior:contain}',
      '.tlbd-item{display:flex;align-items:center;gap:8px;height:34px;padding:0 8px;border-radius:9px;',
      'appearance:none;border:0;background:transparent;text-align:left;width:100%;box-sizing:border-box;',
      'color:var(--dsw-alias-label-primary,#e8eaf0);font:inherit;cursor:pointer;min-width:0}',
      '.tlbd-item + .tlbd-item{margin-top:2px}',
      '.tlbd-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.tlbd-item:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4f8cff);outline-offset:1px}',
      '.tlbd-item.tlbd-active{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}',
      '.tlbd-item-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px}',
      '.tlbd-item-tag{flex:none;font-size:10.5px;line-height:16px;padding:0 6px;border-radius:5px;',
      'color:var(--dsw-alias-label-secondary,rgba(232,234,240,.62));',
      'background:color-mix(in srgb,var(--dsw-alias-label-secondary,#8b90a0) 14%,transparent)}',
      '.tlbd-grip{appearance:none;flex:none;display:inline-flex;align-items:center;justify-content:center;',
      'width:20px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;cursor:grab;',
      'color:var(--dsw-alias-label-secondary,rgba(232,234,240,.58));touch-action:none}',
      '.tlbd-grip:hover{color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}',
      '.tlbd-grip:active{cursor:grabbing}',
      '.tlbd-item.tlbd-dragging{background:color-mix(in srgb,var(--dsw-alias-bg-layer-2,#20232b) 94%,transparent);',
      'box-shadow:0 10px 24px rgba(0,0,0,.38);z-index:2;position:relative;will-change:transform;cursor:grabbing}',
      '.tlbd-panel-dragging{user-select:none}',
      '.tlbd-switch{appearance:none;position:relative;flex:none;width:30px;height:17px;padding:0;border-radius:9px;',
      'border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.34));cursor:pointer;',
      'background:color-mix(in srgb,var(--dsw-alias-label-secondary,#8b90a0) 26%,transparent);',
      'transition:background-color .16s ease,border-color .16s ease}',
      '.tlbd-switch::after{content:"";position:absolute;top:1.5px;left:1.5px;width:12px;height:12px;border-radius:50%;',
      'background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 1px 2px rgba(0,0,0,.35);transition:transform .16s ease}',
      '.tlbd-switch.tlbd-switch-on{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4f8cff) 64%,transparent);',
      'border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4f8cff) 74%,transparent)}',
      '.tlbd-switch.tlbd-switch-on::after{transform:translateX(13px)}',
      '.tlbd-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4f8cff);outline-offset:2px}',
      '.tlbd-empty{padding:14px 12px;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary,rgba(232,234,240,.62))}',
      '.tlbd-panel-foot{flex:none;padding:7px 12px 9px;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16))}',
      '.tlbd-foot-hint{font-size:10.5px;color:var(--dsw-alias-label-secondary,rgba(232,234,240,.5));',
      'font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}',
    ].join('\n')

    return {
      name: 'dsh-plugin-tlbetterdsh',
      inject: ['slots'],
      apply,
      __internals: {
        SELF_ID,
        REFRESH_ID,
        REFRESH_LABEL,
        HEADER_SLOT,
        requestReload,
        setReloadImpl,
        defaultReload,
        SLOT_KEY,
        STORAGE_KEY,
        CONFIG_VERSION,
        ROW_H,
        DEFAULT_COLLAPSED,
        FALLBACK_LABELS,
        isPlainObject,
        sanitizeConfigItems,
        parseConfig,
        serializeConfig,
        mergeItems,
        renumber,
        moveWithin,
        reorderVisible,
        readStoredConfig,
        writeStoredConfig,
        resolveLabel,
        iconNameFor,
        WS_STORAGE_KEY,
        WS_CFG_VERSION,
        WS_DEFAULT_DAYS,
        WS_DAY_MS,
        WS_STYLE_ID,
        toMs,
        normalizePath,
        parseWsConfig,
        serializeWsConfig,
        readStoredWsConfig,
        writeStoredWsConfig,
        wsFreshness,
        wsWithDescendants,
        wsFoldSet,
        wsHideCss,
        wsAgeLabel,
      },
    }
  },
})
