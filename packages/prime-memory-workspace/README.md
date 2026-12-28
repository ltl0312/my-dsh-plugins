# dsh-plugin-prime-memory-workspace

> **已由 `dsh-plugin-tlmemory` v3.0.0 接管**：自 2026-12-28 起，`dsh-prime-memory` 已切换为 `tlmemory v3`（统一守护进程 + MCP + Antigravity/Codex/DSH 跨 Agent 记忆），工作区/公共桶筛选与 CSV 导出视图已内置于 `tlmemory` 面板中；本包保留作为历史只读参考，不再默认启用。

`dsh-prime-memory` 的**只读**配套面板：按工作区隔离查看记忆记录，`global`（未归属工作区）记录单独成「公共」桶，并可按当前工作区范围导出 CSV。

不改 `dsh-prime-memory` 一行代码，不新增后端：只调用它已经对外提供的只读 RPC
`POST /dsh-memory/rpc/list-records`（`{ limit: 200, offset }` 翻页到 `hasMore === false`），分组在浏览器内存里完成。

## 界面

- 左侧栏新图标「工作区记忆」（自己的座位 `prime-memory-workspace`，`order: 8`，排在「记忆库」之后）；主区域自有 key `prime-memory-workspace`，不占用、不覆盖任何既有 key。
- 顶部统计：记录总数 / 活跃 / 已退场 / 工作区数 / 公共数。
- 工具栏：
  - **工作区下拉**：`全部工作区（N 条）` → 每个工作区路径（按条数降序）→ 末尾 `公共 · 未归属工作区（N 条）`。选择会写入 `localStorage` 的 `dsh-plugin-pmw:scope`，下次打开沿用上次选择；所选工作区不存在时回退「全部工作区」。
  - **关键词筛选**：正文 / 标题 / ID / 类型 / 场景 / 工作区路径 / 关键词，本地即时过滤。
  - **类型下拉**：按实际出现的记录类型过滤。
  - **含已退场**：默认只看活跃记录，勾选后显示 `retired` 记录并打「已退场」标记。
  - **刷新**：重新全量翻页。
  - **导出当前范围 CSV**：把「当前工作区 + 当前关键词/类型/退场筛选」的结果导出为 UTF-8 带 BOM 的 CSV（列：`id,工作区,作用域,类型,场景,标题,优先级,已退场,创建时间,更新时间,关键词,正文`）。文件名 `prime-memory_<all|global|ws-<目录名>-<hash>_<时间戳>.csv`。
- 卡片：工作区徽章（公共为灰色「公共」）、类型、场景、短 ID、更新时间、正文两行截断，单击展开全文与全部关键词；点击折叠。

## 分组口径

| 记录字段 | 归入 |
| --- | --- |
| `scope === "workspace"` 且 `workspaceId` 非空 | 该 `workspaceId` 的工作区桶（key `w:<workspaceId>`） |
| 其它（`scope === "global"`、或 `workspaceId` 为空） | 「公共」桶（key `global`） |

与 `dsh-prime-memory` 写入时记录归属的字段一致：`l1_records.scope` / `l1_records.workspace_id`。

## 安装（desktop profile）

包目前以 `link:` 依赖挂在 `C:\Users\LTL\.dsh\profiles\desktop\package.json`，并列入该文件的 `dsh.profile.bundles`。
新装/升级后需要**整进程重启** Electron 宿主（新增客户端 bundle 不走已开页面的 HMR）；重启后在左侧栏点「工作区记忆」。

## 自检

```
pnpm --filter dsh-plugin-prime-memory-workspace test
pnpm --filter dsh-plugin-prime-memory-workspace run check:client
```

纯函数测试覆盖：分组归属、公共桶、筛选（工作区隔离 / 关键词 / 类型 / 退场）、CSV 转义、文件名、RPC 路径与请求体、槽位注册只占自有 id/key。

## 边界

- 只读：只调 `list-records`；不做写入 / 合并 / 退场撤销 / 作用域修改（这些仍请用「记忆库」或 `memory_*` 工具）。
- 依赖 `dsh-prime-memory` 的 RPC 契约（`/dsh-memory/rpc/<method>`、返回 `{ ok, value | error }`、记录上的 `scope` / `workspaceId`）；上游若改契约需同步调整 `rpc()` 与 `scopeKeyOf()`。
