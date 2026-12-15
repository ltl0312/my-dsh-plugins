# dsh-plugin-tlsettings

把本仓各插件在 DSH 设置页里各占一栏的「TL 系列」收进**一页**，内部用横向页签切换。

```
设置 → TL 工具箱
       ┌──────────────────────────────────────────────┐
       │ 记忆 │ 联网搜索 │ 向量检索 │ 成本归因 │ 角色扮演 │ 通知 │
       └──────────────────────────────────────────────┘
```

安装前各插件各占一栏（记忆 / 联网搜索 / 向量检索 / 成本归因 / 角色扮演 / 通知，共 6 个栏目）；
装上本包之后左栏只剩「TL 工具箱」一条，6 个面板变成它内部的页签。

## 怎么做到的

宿主 `settings.section` 是**平铺 list 槽**：注册一条就多一个左栏栏目，没有分组、没有子项
（`packages/../../dsh-client-ui-settings-general/lib/client.js` 里 `rows.map` 直接渲染 nav）。
因此合并只能由**一个注册者**承载多个面板，于是有了本包 + 一份跨插件协议。

协议本体是 `src/client/settings-tab.ts`，挂在全局键 `__DSH_TL_SETTINGS_TABS__` 上，
不依赖模块实例同一性（各插件是独立的 IIFE bundle，共享不了模块作用域）。它提供：

| API | 作用 |
| --- | --- |
| `publish({ id, order, label, render, mountOwnSection })` | 插件交出自己的设置面板；返回幂等 dispose |
| `activateHub()` | hub 装载时调用：把所有已发布面板「收编」，并让之后 publish 的插件不再自挂栏目；返回幂等 release |
| `getSnapshot()` / `subscribe(cb)` | 给 React 用的一致快照（order 升序，同 order 按 id 字典序） |
| `isHubActive()` / `failures()` | 自检用 |

关键细节：

- **降级不退化**：`mountOwnSection` 是插件原来的 `slots.inject('settings.section', () => register(...))`
  表达式。单装某个插件（不装本包）时 hub 不激活，它照旧自挂栏目；装了本包，`publish` 就不再自挂，
  左栏只剩一条。
- **卸载即还原**：`activateHub()` 返回的 release 会重新执行各自的 `mountOwnSection`，
  6 条栏目原样回来（`tools/settings-hub-smoke.mjs` 的「hub 卸载后 6 条栏目自动恢复」用例覆盖）。
- **装载顺序无关**：hub 先装（收编后来的插件）与消费方先装（旧栏目被摘掉）两条路径都测过。
- **单页签崩不传染**：某个页签 render 抛错只在它自己那块显示错误文本，其他页签照常。

## 协议副本必须一字不差

`src/client/settings-tab.ts` 是 canonical，其余 5 份 TS 副本与 `tlrp` 的一份内联 JS 由脚本生成：

```bash
pnpm sync:settings-tab     # 重新生成全部副本
pnpm check:settings-tab    # 校验是否有漂移（CI 用，非零退出）
```

- TS 副本：`packages/{tlmemory,tlsearch,tlembed,tlnotify,tlcost}/src/client/settings-tab.ts`
  （同一份正文，只多一行生成头注释）
- 内联副本：`packages/tlrp/client.js` 里 `// >> tl-settings-tab (GENERATED)` 与
  `// << tl-settings-tab` 之间（tlrp 没有构建步骤，脚本用 esbuild `transform` 把 TS 转成 JS 后内联）

改协议只改 canonical，然后跑 `pnpm sync:settings-tab`；直接改副本会被 `check` 抓到。

## 页签顺序

沿用各插件原来在设置页的 `order`：记忆 30 / 联网搜索 31 / 向量检索 32 / 成本归因 32 /
角色扮演 45 / 通知 60。成本归因与向量检索 order 相同，按 id 字典序（tlcost 在前）。

## 验证

```bash
pnpm --filter ./packages/tlsettings run test      # 协议单测（claim / release / 排序 / 幂等）
pnpm --filter ./packages/tlsettings run typecheck
pnpm --filter ./packages/tlsettings run build      # dist（宿主空壳）+ web/client.js（客户端）
pnpm smoke:settings-hub                            # jsdom 真装 7 个 bundle，断言只剩 1 栏 / 6 页签
```

`smoke:settings-hub` 是跨包集成测试：加载 tlmemory / tlsearch / tlembed / tlcost / tlnotify /
tlrp 六个真实客户端 bundle，再加本包，断言
① 没有 hub 时 6 条 `settings.section`；② 有 hub 时只剩 `tlsettings` 一条、6 个 `role=tab`；
③ hub 卸载后 6 条栏目恢复；④ 反序装载同样收敛。

## 宿主侧说明

- 宿主空壳 `src/index.ts`（`name` / `inject: []` / 空 `apply`）只为让 cordis bundle 条目可装载，
  服务端零副作用——本包全部逻辑都在客户端。
- 客户端 `dsh.client.inject`：`@deepseek-ai/dsh-client-ui-renderer`、`@deepseek-ai/dsh-client-locale`、
  `@deepseek-ai/dsh-client-ui-settings`（0.2.2 起 inject 的语义是包名依赖声明）。
- 样式随 bundle 注入一次（`STYLE_ID = dsh-tlsettings-client-styles`），配色全部走宿主 token
  `var(--dsw-alias-*)` 并带回落值，跟随主题明暗。
