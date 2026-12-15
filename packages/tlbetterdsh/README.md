# dsh-plugin-tlbetterdsh

左侧导航的收纳抽屉（侧栏入口名「收纳」）：把 `sidebar.panellist` 的条目、以及插件自绘在侧栏顶部的原生按钮行，一起收进抽屉、按自己的顺序重排、状态存本地。

宿主把导航行按注册 `order` 渲染、pin 只是内存过滤（插件重载即复位），也没有任何公开 API 让第三方插件改序或隐藏别人的行。所以本插件**接管渲染**：把自己伪装成宿主那一列导航，接管它的位置与观感，同时保留宿主原有的图标组件与点击路由。

## 效果

| 区域 | 行为 |
| --- | --- |
| 常驻区（侧栏） | 只渲染 `isCollapsed === false` 的条目，按 `order` 升序；底部紧跟「收纳」入口按钮（抽屉图标 + 已收纳数量徽标 + 展开高亮） |
| 外部行认领 | 侧栏根直属、不属于 `sidebar.panellist` 的原生按钮行（如「记忆看板」）按 DOM 认领成 `ext:<label>` 条目：原节点打 `data-tlbd-adopted` 隐藏，图标 clone 一份进镜像行，点击时 `el.click()` 转发回原插件；首次认领回到队首（`mergeItems(..., frontIds)`），之后跟普通条目一样可拖可收 |
| 收纳浮层 | 点入口在侧栏右缘弹出毛玻璃面板（`backdrop-filter: blur(12px) saturate(140%)`，半透明 `--dsw-alias-bg-overlay`，`z-index:85`），列出所有 `isCollapsed === true` 的条目 |
| 编辑模式 | 面板顶部「编辑」按钮；开启后每行出现拖拽手柄 + 「常驻/收纳」开关，**列出全部条目**（否则已常驻的条目没法再收进来）；退出编辑自动落盘 |
| 拖拽 | Pointer Events，`pointerdown` 落在手柄上后在 **window** 注册 `pointermove/pointerup/pointercancel/blur`（不用元素级 `setPointerCapture`——行在拖拽中被就地换位，浏览器会隐式释放捕获，拖一步就断）；行高固定 36px，位移换算成行数后实时换位；被拖行只留残余 `transform`，其余行瞬间归位，无抖动、无布局塌陷 |
| 关闭 | 点击面板外（`pointerdown` 捕获）关闭；面板内 `Escape` 关闭并阻止冒泡；不注册任何全局快捷键 |
| 刷新 | 界面**右上角**会话头部工具区的一枚图标按钮（`[data-tlbd-refresh]`，28×28、内联 SVG 圆弧箭头，`currentColor`）：注册进宿主 `conversation.session.header.utilities` 插槽，和那一排既有图标并排。点一次等价于 `location.reload()`，用来替代桌面端被拦掉的 F5 / Ctrl+R。它不在侧栏里，不参与排序、不进配置（`tlbd:refresh` 是保留 id）。宿主没渲染会话头部（例如在欢迎页、还没开会话）时，同一位置会由插件在 `shell.overlay` 里补一枚兜底图标（`[data-tlbd-refresh-float]`），头部一出现兜底立刻撤掉 |

## 数据结构

```ts
interface NavItem {
  id: string           // 宿主 sidebar.panellist cell id，如 "plugins" / "ssh" / "tlcomfyui"
  label: string        // 显示名；label 是 thunk 时调用取值，取不到退回内置表
  icon: string         // 交付的 component 里不直接存图标：entry.component 或内置 SVG 注册表
  isCollapsed: boolean // true: 收进抽屉; false: 常驻侧栏
  order: number        // 恒等于数组下标
  onClick: () => void  // 由 layout.selectPanel(id) 承担
}
```

内部真实形态是 `items[{ id, label, entry, isCollapsed, order }]`——`entry` 是宿主注册的 cell（含原始图标组件），点击统一走 `ctx.get('layout').selectPanel(id)`，与宿主行点击等价（官方 entry 的埋点除外）。

条目发现：`ctx.slots.entriesOfSlot('sidebar.panellist')`，用 `useSyncExternalStore(ctx.slots.subscribe(key), ctx.slots.getVersion(key))` 驱动重读；任何插件注册/注销都会让导航自动增量同步（新增 id 追加到末尾，消失的 id 剪除）。

## 持久化

`localStorage['tl_better_dsh_nav_config']`：

```json
{ "version": 1, "at": 1762690000000, "items": [{ "id": "ssh", "isCollapsed": false, "order": 0 }] }
```

- 首载优先读本地；缺失或解析失败 → 用发现到的宿主顺序 + 默认折叠集合（`DEFAULT_COLLAPSED = []`，即全部常驻）初始化。
- `parseConfig` 会丢弃非对象项、重复 id、自身 id；`order` 会重新编号成下标。
- 顺序或归属每次变化就写一次（拖拽过程中幂等），退出编辑模式再写一次作为确认。

## 文件

| 文件 | 作用 |
| --- | --- |
| `client.js` | 全部客户端逻辑：纯函数（配置解析/合并/移动/回填）+ `Navigator`（状态、持久化、宿主接管、portal）+ CSS 注入 |
| `index.cjs` / `index.js` | 宿主侧插件壳：`name` / `inject: []` / 空 `apply`（无服务端行为） |
| `cordis.patch.yml` | bundle 层，`insert: dsh-plugin-tlbetterdsh` |
| `icon.svg` | 插件图标（24×24，stroke=currentColor） |
| `test/config.test.mjs` | 纯函数用例；`node --test`，无需宿主 |
| `test/harness/*` | 浏览器冒烟台：`index.html`（复刻宿主侧栏 DOM）、`harness.js`（假 ModuleLoader / slot / layout）、`serve.mjs`（静态服务） |

## 开发

```bash
cd packages/tlbetterdsh
pnpm test          # = node --test test/config.test.mjs（13 用例）
node --check client.js
```

测试用 `globalThis.window.__ModuleLoader__` 捕获 factory，再喂 react/react-dom 桩与 Map 版 `localStorage`，从 `factory(require).__internals` 直接跑纯函数，因此不需要浏览器。

### 浏览器冒烟台（真实 React，无需宿主）

```bash
cd packages/tlbetterdsh
node test/harness/serve.mjs 58777     # 起静态服务，页面 http://127.0.0.1:58777/
#   http://127.0.0.1:58777/?auto=1    自动跑 开面板 → 编辑 → 拖拽 → 切归属 → 完成
```

`test/harness/` 里是复刻的宿主侧栏 DOM（`wtg9ga_*` 类名与真实 CSS 一致）+ 5 个假 slot cell（其中一个图标故意抛错，验证 `GlyphBoundary` 回落）+ 假 `layout` 服务。服务把 `/client.js` 直接映射到包根的真实文件（`no-store`），react/react-dom 用工作区 `.pnpm` 里的 18.3 UMD 开发版，所以看到的就是要交付的那份代码，不是副本。
断言以 `tlbd-state <阶段> {…}` 打到 console：`dockPresent / dockInsideSidebar / navHidden / navMarked / dockRows / panelBlur / panelPos / panelItems / stored / glyphFallbacks`。

## 安装

```bash
# 在 DSH 里执行（等价于 plugin_manager install_bundle）
#   action: install_bundle, target: D:\Code\my-dsh-plugins\packages\tlbetterdsh
```

安装后 `application: restart-required`（客户端 bundle 无 HMR）——**必须重启 DSH 桌面端**才会加载 `client.js`。

## 自检清单（重启后）

1. 侧栏导航行由本插件渲染：`document.querySelectorAll('[data-tlbd-source]').length === 1`，且 `document.querySelectorAll('[data-tlbd-source] > button')` 每一个的计算样式都是 `display: none`（无重复行；`nav` 本身保留，只藏行按钮，宿主的「更多」菜单仍在）。
2. 点「收纳」入口（`[data-tlbd-trigger]`）：`[data-tlbd-panel]` 出现在 `body` 下，`getComputedStyle(panel).backdropFilter` 含 `blur(12px)`。
3. 编辑 → 关掉某项开关 → 该行从侧栏消失并出现在面板列表；`localStorage['tl_better_dsh_nav_config']` 同步更新。
4. 拖动 ≡ 手柄上下移动 → 松手后顺序保持；刷新页面仍保持（同顺序、同归属）。
5. 边栏收起成窄轨时只留图标（`.tlbd-rail`）；Windows 标题栏下宿主整块隐藏导航（侧栏根带 `collapsed` 类 + 文档里有 `[data-windows-titlebar]`）时，dock 同步隐藏（`[data-tlbd-host-hidden]`）。注意这里**不能**用 nav 的 rect 判断——nav 已被本插件 `display:none`，量出来恒为 0，会把自己一起藏掉。
6. 界面右上角有一枚刷新图标：有会话时它是头部工具区里的 `[data-tlbd-refresh]`；没有会话（欢迎页）时是兜底浮层里的 `[data-tlbd-refresh-float]`（`aria-label` 都含「刷新」，侧栏 `dockRows` 里**没有**「刷新」，两者不会同时出现）：点一下整页重新载入（等同宿主设置里「重新载入界面」的 `location.reload()`）；`localStorage['tl_better_dsh_nav_config']` 里**不出现** `tlbd:refresh`。
7. 工作区列表末尾有折叠栏 `[data-tlbd-ws]`，紧跟宿主 `role="tree"`；标题是「已折叠 N 个工作区」（N=0 时是「工作区折叠」）。5 天没动过的工作区及其会话行已从列表消失，且它的子工作区一并消失；展开折叠栏能看到被收走的名单与「取回」按钮。
8. 折叠栏 →「管理」：每行右侧开关能立刻把该工作区在「常驻/折叠」之间切换，行上标签显示「手动折叠 / 手动常驻 / 自动折叠 / 自动常驻」；改完刷新页面仍然保持（`localStorage['tl_better_dsh_ws_config']`）；「清除手动」后回到纯 5 天自动判定；「天未改动」输入框可改阈值（1–365）。

## 工作区折叠

侧栏「工作区」列表末尾多一条折叠栏（`[data-tlbd-ws]`，插在宿主 `role="tree"` 之后），把不常用的工作区收起来，不占列表高度。

- **自动**：每个工作区的「最后活跃时间」= `max(该工作区各会话的 updatedAt, 工作区自身的 createdAt)`；超过阈值（默认 **5 天**）自动折叠。时间解析不出来的工作区（`at === 0`）一律不折，避免误收新建的。
- **手动**：折叠栏 →「管理」(`[data-tlbd-ws-manage]`) 逐行开关，`data-tlbd-ws-toggle="<workspaceId>"`；开关打开 = 常驻、关闭 = 折叠。「清除手动」(`[data-tlbd-ws-reset]`) 清掉所有手动标记，回到纯自动判定。
- **优先级**：手动 `fold` / `keep` > 自动判定。手动常驻的工作区即使 100 天没动也不会被收走。
- **取回**：展开折叠栏，点某行的「取回」(`[data-tlbd-ws-take="<workspaceId>"]`) 即刻常驻。
- **父目录带动子目录**：折叠一个工作区会连带折叠路径在它下面的子工作区（`D:/a` 收走时 `D:/a/b` 一起收），判定用当前所有工作区的路径前缀，循环扩到不再变化。
- **实现方式**：不搬宿主 DOM、不改宿主状态，只生成 CSS —— 对被折叠的工作区注入
  `[data-row-key="workspace:<id>"]`、`[data-row-key="overflow:<id>"]`（宿主的「更多会话」行）和它的每条 `[data-row-key="session:<sid>"]` 一起 `display:none !important`，写进 `<style id="tlbetterdsh-ws-style">`。
- **存储**：`localStorage['tl_better_dsh_ws_config']` = `{version:1, at, auto:true, days:5, folds:{"<workspaceId>": "fold" | "keep"}}`，与导航配置 `tl_better_dsh_nav_config` 是两个独立键。
- **崩溃隔离**：折叠条整体包在 `FoldBoundary` 里，读快照/渲染出任何错都只让折叠条消失（控制台打 `[tlbetterdsh] workspace fold failed`），不会连累侧栏导航与刷新按钮。

## 边界

- 宿主改版把 `nav[class*="panelList"]` 结构换掉时：`findSourceNav()` 找不到 → 什么都不做，宿主导航原样可见（不会出现双份或空白）。
- 宿主「更多」菜单（渲染在同一个 `<nav>` 内）：只隐藏 `nav > button`，`更多` 的锚点是在 `span` 里的按钮，所以保留可用；它挂在行区下方紧跟着「收纳」。
- 外部行认领只认侧栏根直属的 `button`（排除 `newSession`、本插件节点）：嵌在别的容器里的自绘行无法认领；原节点被插件整体重渲染替换时，`rootObserver` 的 `childList` 会重新认领，id 不变、排布不丢。
- 刷新只能走 `location.reload()`：桌面端把 F5 / Ctrl+R 拦掉了，宿主自己的「重新载入界面」也是这么做的（`dsh-client-ui-settings-general/lib/client.js` 里的 `reloadPage`）。它等于整页重载，会丢掉还没发出去的输入和页面内的临时状态——这是刷新本身的行为，不是插件的额外动作。
- 刷新按钮的位置：宿主没有任何标题栏插槽（`[data-windows-titlebar]` 只是纯 CSS 拖拽区，`dsh-client-ui-layout` 里只有 `padding-top` 与 `-webkit-app-region:drag` 两处引用），窗口最小化/最大化/关闭也是桌面端原生 chrome、不在页面 DOM 里。所以按钮注册进最靠右的官方插槽 `conversation.session.header.utilities`——就是主栏头部右侧那一排图标所在的工具区，视觉上紧邻窗口右上角。该插槽是会话作用域：没有打开会话时不会出现这枚按钮，所以插件在旁边补了一枚同位置附近的兜底按钮（`[data-tlbd-refresh-float]`，`position:fixed; top:44px; right:18px`，毛玻璃底）：`top:44px` 是为了落在桌面端原生窗口按钮带（最小化/最大化/关闭，约占顶部 32–40px、横向一百多像素）**下方**，不跟它重叠；头部一挂上，兜底立刻卸载，任何时候只会看到一枚刷新图标。
- 工作区折叠依赖宿主的两件事：`[role="tree"]` 这个容器、以及行的 `data-row-key="workspace:<workspaceId>"` / `session:<id>` / `overflow:<key>` 命名。宿主改结构时 `findWorkspaceTree()` 找不到树 → 不注入任何隐藏规则，列表原样显示（不会把工作区藏没了）。
- 折叠只是隐藏行，不改变任何会话状态：直接开会话/搜索仍然能进，恢复时按宿主原有顺序显示。
- 宿主 `sidebar.panellist.actions` 里其它插件注册的行仍在，但随 nav 一起隐藏；本插件自己提供等价的 pin/排序入口。
- 官方 entry 的 `trackEntryClick` 埋点不在本插件链路上。
