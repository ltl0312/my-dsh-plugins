/**
 * tlbetterdsh 的浏览器级冒烟台：用真实 React 18 + 复刻的宿主侧栏 DOM，
 * 跑 client.js 的接管逻辑（找 nav → 隐藏 → 插 dock → portal → 浮层 → 拖拽 → 落盘）。
 * 只用相对路径 /client.js 与 /vendor/*，由 test/harness/serve.mjs 提供静态服务。
 */
(() => {
  const React = window.React
  const ReactDOM = window.ReactDOM
  const h = React.createElement
  const log = (msg) => {
    const line = typeof msg === 'string' ? msg : JSON.stringify(msg)
    console.info('tlbd-log ' + line)
    const pre = document.getElementById('log')
    pre.textContent += line + '\n'
    pre.scrollTop = pre.scrollHeight
  }

  /* ---------------- 假 slot cell：图标组件（含一个必抛错的用例） ---------------- */
  const stroke = (d) => function HarnessIcon(props) {
    return h('svg', {
      className: 'harness-icon', width: props.size || 18, height: props.size || 18,
      viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6,
      strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
    }, h('path', { d }))
  }
  const boom = function BoomIcon() { throw new Error('harness: icon exploded') }

  const entries = [
    { options: { id: 'plugins', order: 0, label: '插件' }, component: stroke('M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z') },
    { options: { id: 'task-board', order: 20, label: '任务看板' }, component: stroke('M4 6h16M4 12h16M4 18h9') },
    { options: { id: 'ssh', order: 40, label: 'SSH' }, component: stroke('M5 6l5 6-5 6M13 18h6') },
    { options: { id: 'tlcomfyui', order: 60, label: '画布' }, component: boom },
    { options: { id: 'remote-x', order: 70, label: () => '动态标签' }, component: stroke('M12 4v16M4 12h16') },
  ]

  /* ---------------- 假 layout 服务 ---------------- */
  const layoutState = { activePanelId: null }
  const layoutListeners = new Set()
  const layout = {
    selectPanel(id) {
      layoutState.activePanelId = id
      layoutListeners.forEach((fn) => fn())
      console.info('tlbd-select ' + id)
      log('layout.selectPanel("' + id + '")')
    },
    panelInfo: {
      getSnapshot: () => ({ activePanelId: layoutState.activePanelId }),
      subscribe: (fn) => { layoutListeners.add(fn); return () => layoutListeners.delete(fn) },
    },
  }

  /* ---------------- 假 workspaces / sessions（工作区折叠要用） ---------------- */
  const DAY_MS = 86400000
  const wsNow = Date.now()
  const wsIso = (msAgo) => new Date(wsNow - msAgo).toISOString()
  const wsItems = [
    { workspaceId: 'wsA', label: '常用仓库', path: 'D:/Code/fresh', createdAt: wsIso(20 * DAY_MS), sessionIds: ['sA1'] },
    { workspaceId: 'wsB', label: '十天没动', path: 'D:/Code/old', createdAt: wsIso(60 * DAY_MS), sessionIds: ['sB1'] },
    { workspaceId: 'wsC', label: '四十天没动', path: 'D:/Code/mono', createdAt: wsIso(90 * DAY_MS), sessionIds: ['sC1'] },
    { workspaceId: 'wsD', label: '子目录', path: 'D:/Code/mono/sub', createdAt: wsIso(90 * DAY_MS), sessionIds: ['sD1'] },
  ]
  const observableOf = (read) => {
    const listeners = new Set()
    let cached = null
    // 宿主返回的是稳定引用，这里也缓存一次，才和真实语义一致
    const snapshot = () => {
      if (!cached) cached = read()
      return cached
    }
    return {
      getSnapshot: snapshot,
      subscribe: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    }
  }
  const workspacesService = { list: observableOf(() => ({ items: wsItems, archivedSessionIds: [] })) }
  const sessionsService = {
    list: observableOf(() => ({
      ids: ['sA1', 'sB1', 'sC1', 'sD1'],
      byId: {
        sA1: { id: 'sA1', updatedAt: wsIso(2 * 60 * 60 * 1000) },
        sB1: { id: 'sB1', updatedAt: wsIso(10 * DAY_MS) },
        sC1: { id: 'sC1', updatedAt: wsIso(40 * DAY_MS) },
        sD1: { id: 'sD1', updatedAt: wsIso(41 * DAY_MS) },
      },
    })),
  }

  /* ---------------- 假 ctx（slots / get / effect） ---------------- */
  const registered = []
  const ctx = {
    slots: {
      entriesOfSlot: () => entries,
      getVersion: () => 1,
      subscribe: () => () => {},
      inject(_name, factory) { return factory() },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
    get: (key) => {
      if (key === 'layout') return layout
      if (key === 'workspaces') return workspacesService
      if (key === 'sessions') return sessionsService
      return undefined
    },
    effect(factory) { const dispose = factory(); return typeof dispose === 'function' ? dispose : () => {} },
  }

  /* ---------------- 加载并启动插件 ---------------- */
  const captured = window.__ModuleLoader__.captured
  if (!captured) { log('FATAL: client.js 没有调用 __ModuleLoader__.load'); return }
  const mod = captured.factory(window.__require)
  log('module: ' + mod.name + ' inject=' + JSON.stringify(mod.inject))

  /* 刷新行：把真实的 location.reload 换成计数器。
     否则点一下整页重载，断言还没打印就没了；这里要验证的正是「点了会不会触发 reload」。 */
  const api = (mod && mod.__internals) || {}
  let reloadCount = 0
  if (typeof api.setReloadImpl === 'function') {
    api.setReloadImpl(() => {
      reloadCount += 1
      log('reload 被调用（第 ' + reloadCount + ' 次，已拦截真实重载）')
    })
    log('reload 桩已安装: id=' + api.REFRESH_ID + ' label=' + api.REFRESH_LABEL)
  } else {
    log('WARN: __internals 里没有 setReloadImpl，刷新行会用真实 location.reload')
  }

  mod.apply(ctx)
  const findSlot = (name) => registered.find((entry) => entry.options && entry.options.name === name)
  const overlayCells = registered.filter(
    (entry) => entry.options && entry.options.name === 'shell.overlay',
  )
  if (!overlayCells.length) { log('FATAL: apply() 没有注册 shell.overlay'); return }
  overlayCells.forEach((cell) => log('shell.overlay 注册: id=' + cell.options.id + ' order=' + cell.options.order))

  // shell.overlay 是 list 槽：宿主会把每个 cell 都渲染一遍，模板这边也一起挂上
  ReactDOM.createRoot(document.getElementById('overlay-root'))
    .render(h(React.Fragment, null, overlayCells.map((cell, index) => h(cell.component, { key: index }))))

  /* 刷新按钮现在注册在界面右上角的 header 工具区，不在侧栏里：
     把它渲染进模拟的 #header-utils 容器，才能断言「点它会不会触发 reload」。 */
  const headerSlot = findSlot(api.HEADER_SLOT || 'conversation.session.header.utilities')
  let headerRoot = null
  if (headerSlot) {
    const headerHost = document.getElementById('header-utils')
    if (headerHost) {
      headerRoot = ReactDOM.createRoot(headerHost)
      headerRoot.render(h(headerSlot.component, {}))
    }
    log('header 槽注册: name=' + headerSlot.options.name + ' id=' + headerSlot.options.id + ' order=' + headerSlot.options.order)
  } else {
    log('WARN: 没有注册 header 工具区插槽')
  }

  /* ---------------- 状态打印与断言 ---------------- */
  const q = (sel) => document.querySelector(sel)
  const qa = (sel) => Array.from(document.querySelectorAll(sel))

  function snapshot() {
    const nav = q('nav')
    const dock = q('[data-tlbd-dock]')
    const panel = q('[data-tlbd-panel]')
    const rows = qa('.tlbd-dock .tlbd-row').map((el) => (el.textContent || '').trim())
    const items = qa('.tlbd-item').map((el) => (el.textContent || '').trim())
    return {
      dockPresent: !!dock,
      dockInsideSidebar: !!(dock && dock.closest('.wtg9ga_root')),
      navHidden: !!nav && getComputedStyle(nav).display === 'none',
      hostRowsHidden: !!nav && qa('nav > button').every((el) => getComputedStyle(el).display === 'none'),
      navMarked: !!nav && nav.hasAttribute('data-tlbd-source'),
      duplicateRows: qa('[data-tlbd-dock]').length,
      dockRows: rows,
      panelOpen: !!panel,
      panelBlur: panel ? getComputedStyle(panel).backdropFilter || getComputedStyle(panel).webkitBackdropFilter : null,
      panelPos: panel ? { left: panel.style.left, top: panel.style.top, width: panel.style.width } : null,
      panelItems: items,
      stored: localStorage.getItem('tl_better_dsh_nav_config'),
      activeId: layoutState.activePanelId,
      glyphFallbacks: qa('.tlbd-dock .tlbd-svg').length,
      // 外部行（不在 nav 里、也不是 slot cell）是否被认领并镜像进 dock
      foreignAdopted: !!q('#foreign-memory') && getComputedStyle(q('#foreign-memory')).display === 'none',
      foreignRowInDock: rows.some((text) => text.indexOf('记忆看板') >= 0),
      entryLabel: (q('[data-tlbd-trigger] .tlbd-label') || {}).textContent || null,
      // 刷新按钮：注册进界面右上角的 header 工具区，不再占侧栏的行
      refreshInHeader: !!q('#header-utils [data-tlbd-refresh]'),
      refreshInDock: rows.some((text) => text === '刷新'),
      // 没有会话头部时的兜底按钮（右上角 fixed）
      refreshFloat: !!q('[data-tlbd-refresh-float]'),
      refreshLabel: q('#header-utils [data-tlbd-refresh]')
        ? q('#header-utils [data-tlbd-refresh]').getAttribute('aria-label')
        : null,
      reloadCount,
      // 刷新行不能出现在配置里
      storedHasRefresh: (localStorage.getItem('tl_better_dsh_nav_config') || '').indexOf('tlbd:refresh') >= 0,
      // ---- 工作区折叠 ----
      wsBarPresent: !!q('[data-tlbd-ws]'),
      wsBarAfterTree: !!(q('[data-tlbd-ws]') && q('[data-tlbd-ws]').previousElementSibling &&
        q('[data-tlbd-ws]').previousElementSibling.id === 'ws-tree'),
      wsHeadLabel: (q('[data-tlbd-ws-head] .tlbd-ws-label') || {}).textContent || null,
      // 宿主的初始布局说明：wsA(常用) 该常驻，wsB/wsC(含子目录 wsD) 超过 5 天该被收起
      wsHiddenKeys: qa('#ws-tree [role="treeitem"]')
        .filter((el) => getComputedStyle(el).display === 'none')
        .map((el) => el.getAttribute('data-row-key')),
      wsVisibleKeys: qa('#ws-tree [role="treeitem"]')
        .filter((el) => getComputedStyle(el).display !== 'none')
        .map((el) => el.getAttribute('data-row-key')),
      wsListOpen: !!q('[data-tlbd-ws-list]'),
      wsListNames: qa('[data-tlbd-ws-list] .tlbd-ws-name').map((el) => el.textContent),
      wsListAges: qa('[data-tlbd-ws-list] .tlbd-ws-age').map((el) => el.textContent),
      wsPanelOpen: !!q('[data-tlbd-ws-panel]'),
      wsPanelTags: qa('[data-tlbd-ws-panel] .tlbd-ws-tag').map((el) => (el.textContent || '').trim()),
      wsStored: localStorage.getItem('tl_better_dsh_ws_config'),
    }
  }

  function reset() {
    localStorage.removeItem('tl_better_dsh_nav_config')
    localStorage.removeItem('tl_better_dsh_ws_config')
    location.reload()
  }

  /* 外部行的 click 转发验证：镜像行被点时，这里的原生监听应被打到 */
  const foreignBtn = document.getElementById('foreign-memory')
  if (foreignBtn) foreignBtn.addEventListener('click', () => log('foreign-click 记忆看板 被触发'))

  /* 合成一次真实序列的 pointer 拖拽：pointerdown 落在第 index 个手柄上，下移 delta 行 */
  function simulateDrag(index, delta) {
    const grips = qa('.tlbd-grip')
    if (!grips[index]) { log('drag: 没有第 ' + (index + 1) + ' 个手柄（先点「进入编辑」）'); return }
    const grip = grips[index]
    const rect = grip.getBoundingClientRect()
    const rowH = 36
    const opts = (y) => ({
      bubbles: true, cancelable: true, composed: true,
      clientX: rect.left + rect.width / 2, clientY: y,
      pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, isPrimary: true,
    })
    const startY = rect.top + rect.height / 2
    grip.dispatchEvent(new PointerEvent('pointerdown', opts(startY)))
    const steps = [0.34, 0.67, 1]
    steps.forEach((k) => {
      window.dispatchEvent(new PointerEvent('pointermove', opts(startY + delta * rowH * k)))
    })
    window.dispatchEvent(new PointerEvent('pointerup', opts(startY + delta * rowH)))
    log('drag: 第 ' + (index + 1) + ' 项位移 ' + delta + ' 行')
  }

  document.addEventListener('click', (event) => {
    const btn = event.target.closest && event.target.closest('.bar button')
    if (!btn) return
    const act = btn.getAttribute('data-act')
    if (act === 'state') report('manual')
    if (act === 'edit') {
      const editBtn = qa('[data-tlbd-panel] button').find((el) => /编辑|完成/.test(el.textContent || ''))
      if (editBtn) editBtn.click()
      else log('edit: 浮层没打开，先点侧栏的 tlbetterdsh 入口')
    }
    if (act === 'drag') simulateDrag(0, 2)
    if (act === 'toggle') {
      const sw = q('[data-tlbd-panel] .tlbd-switch')
      if (sw) sw.click()
      else log('toggle: 先进入编辑模式')
    }
    if (act === 'store') log('stored: ' + localStorage.getItem('tl_better_dsh_nav_config'))
    if (act === 'refresh') {
      const btn = q('#header-utils [data-tlbd-refresh]') || q('[data-tlbd-refresh-float]')
      if (!btn) { log('refresh: 界面右上角没有刷新按钮'); return }
      btn.click()
      log('refresh: 已点击右上角刷新按钮，reloadCount=' + reloadCount)
      report('after-refresh')
    }
    /* 模拟「没有打开会话」：头部工具区整排不渲染，兜底按钮应当出现在同一个右上角 */
    if (act === 'noheader') {
      if (headerRoot) headerRoot.unmount()
      log('noheader: 已卸载头部工具区（模拟未打开会话）')
      setTimeout(() => report('after-noheader'), 60)
    }
    if (act === 'rail') {
      const root = q('.wtg9ga_root')
      const narrow = root.style.width !== '56px'
      root.style.width = narrow ? '56px' : '280px'
      log('rail: 侧栏宽度 → ' + root.style.width)
    }
    /* ---- 工作区折叠 ---- */
    if (act === 'ws-head') {
      const head = q('[data-tlbd-ws-head]')
      if (!head) { log('ws: 折叠条没有挂到工作区树下方'); return }
      head.click()
      log('ws: 点了一下折叠条（展开/收起已折叠列表）')
      setTimeout(() => report('ws-list'), 80)
    }
    if (act === 'ws-manage') {
      const btn = q('[data-tlbd-ws-manage]')
      if (!btn) { log('ws: 没有「管理」按钮'); return }
      btn.click()
      log('ws: 打开/关闭管理面板')
      setTimeout(() => report('ws-manage'), 80)
    }
    if (act === 'ws-take') {
      const btn = q('[data-tlbd-ws-take]')
      if (!btn) { log('ws: 折叠列表里没有可取回的条目（先点「折叠条」展开列表）'); return }
      btn.click()
      log('ws: 取回第一个折叠的工作区')
      setTimeout(() => report('ws-take'), 80)
    }
    if (act === 'ws-fold-parent') {
      const sw = q('[data-tlbd-ws-toggle="wsC"]')
      if (!sw) { log('ws: 管理面板里没有 wsC 的开关（先点「管理」）'); return }
      sw.click()
      log('ws: 切换 wsC（父目录）的折叠开关')
      setTimeout(() => report('ws-fold-parent'), 80)
    }
    if (act === 'reset') reset()
  })

  /** 同时写日志与 console，方便用规范工具读取断言结果（不必从截图里认字） */
  function report(tag) {
    const state = snapshot()
    console.info('tlbd-state ' + tag + ' ' + JSON.stringify(state))
    log('state(' + tag + '): ' + JSON.stringify(state, null, 1))
    return state
  }

  window.__tlbdHarness = { snapshot, report, simulateDrag, reset, log }

  // 首次挂载后自动打一遍断言，方便直接截图/读日志
  setTimeout(() => report('initial'), 400)

  /* ---------- 可选自动脚本：/?auto=1 依次跑 开面板 → 编辑 → 拖拽 → 切换归属 → 完成 ---------- */
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const clickText = (root, pattern) => {
    const target = Array.from(root.querySelectorAll('button'))
      .find((el) => pattern.test((el.textContent || '').trim()))
    if (target) target.click()
    return !!target
  }

  async function runAuto() {
    const trigger = q('[data-tlbd-trigger]')
    if (!trigger) { console.info('tlbd-auto trigger-missing'); return }
    trigger.click()
    await sleep(250)
    report('panel-open')
    clickText(q('[data-tlbd-panel]').querySelector('.tlbd-panel-head'), /编辑/)
    await sleep(250)
    report('edit-on')
    simulateDrag(0, 2)
    await sleep(250)
    report('after-drag')
    const switches = qa('[data-tlbd-panel] .tlbd-switch')
    if (switches[1]) switches[1].click()
    await sleep(250)
    report('after-toggle')
    clickText(q('[data-tlbd-panel]').querySelector('.tlbd-panel-head'), /完成/)
    await sleep(250)
    report('after-done')

    /* 工作区折叠：初始自动折叠 → 展开列表 → 取回一个 → 管理面板 → 手动折叠父目录 */
    const wsHead = q('[data-tlbd-ws-head]')
    if (wsHead) {
      wsHead.click()
      await sleep(200)
      report('ws-list')
      const take = q('[data-tlbd-ws-take]')
      if (take) { take.click(); await sleep(200); report('ws-take') }
      const manage = q('[data-tlbd-ws-manage]')
      if (manage) {
        manage.click()
        await sleep(200)
        report('ws-manage')
        const parentSwitch = q('[data-tlbd-ws-toggle="wsC"]')
        if (parentSwitch) { parentSwitch.click(); await sleep(200); report('ws-fold-parent') }
      }
    } else {
      console.info('tlbd-auto ws-bar-missing')
    }
  }

  if (/[?&]auto\b/.test(location.search)) setTimeout(runAuto, 700)
})()
