# dsh-plugin-tlcost

把**一次请求的输入**拆开算账：谁在占上下文。

tlcost 读的是磁盘上已经发生的事实 —— 会话事件流（`session.v4.jsonl.zstd`）与用量账本（`usage-ledger.json`），
按来源归因、按轮次归一、用一个全校准系数折算成 token 与钱。它**不介入**运行时，也不改任何请求。

```
来源                         每轮token    出现轮次      占系统提示      月成本估算
─────────────────────────────────────────────────────────────────────────────
persona                           5288         480           92.6%          $0.08
skill-catalog                      216         449            3.8%          $0.00
tlrp-state                         170         211            3.0%          $0.00
operator                            35         288            0.6%          $0.00
memory-context                       5          25            0.1%          $0.00

上下文税（不参与上面的提示词占比，合计即每请求输入的大头）
history                          92.8k         480           52.8%           $1.33
tools                            77.1k         480           43.9%           $1.11

窗口 2026-10-30 → 2026-11-06（7 天） · 66 会话 / 2802 请求 / 480 轮
每请求固定输入 175.6k token（提示 5713 / 历史 92.8k / 工具 77.1k）· 工具 374 个
估算 1323.9M · 账本 491.9M · 校准 0.372×（无日可对拍 · 覆盖 25%）
月成本估算合计 $2.53（按 7 天外推 30 天）

→ 更早地压缩历史可省 52.8%/轮，代价：跨轮细节丢失，长任务容易重复劳动
```

## 三条硬边界（先读这个，再读别的）

1. **磁盘上没有 per-request token。** 会话事件流里没有任何一条记录写着「这次请求花了多少 token」，
   只有请求头里的模型名与工具 schema、以及各条消息的文本。tlcost 的每请求数字是**按字符估的**，
   再用账本校准，不是账单。
2. **账本是按天聚合的。** `~/.dsh/dsh-usage/usage-ledger.json` 只有 `days.<日期>.<provider>.<model>` 这一层，
   没有请求 id。所以校准只能是「这一天总量 ÷ 这一天估算总量」的**一元系数**，不能细化到单个请求。
3. **tlcost 是「占比归因 + 全局校准」，不是精确账单。** 它回答的是「哪一块最贵、关掉能省多少」，
   不回答「这一条消息花了多少钱」。要精确账单，看 `dsh-cost-meter` 之类的用量面板；两者不抢职责。

还有两条派生的诚实结论，报告里会直接印出来：

- 本机账本里的 `calls` 是磁盘会话请求数的 3~4 倍（子代理、其它 profile、已清理会话都算在账本里），
  所以**按天对拍覆盖率只有 20~25%**，`withinTolerance` 会一直是 `false`，报告写「无日可对拍」——
  这不是坏了，是这台机器的账本口径与磁盘会话对不齐。
- 账本里 `cost` 为 0 的日子（早期未计价），月成本列显示 `—`，不显示 `$0.00`（那会被当成免费）。

## 数据源

| 数据 | 位置 | 用途 |
| --- | --- | --- |
| 会话事件流 | `~/.dsh/sessions/<cwd-slug>/<session-id>/session.v4.jsonl.zstd` | 系统提示分块、注入块、历史、工具 schema |
| 用量账本 | `~/.dsh/dsh-usage/usage-ledger.json` | 校准系数、月成本单价、按天对拍 |
| 价格指纹 | `~/.dsh/storages/usage-stats-cache.json` | 跟随宿主的 `pricingFingerprint` |
| 解析缓存 | `~/.dsh/storages/tlcost-analysis-cache.json` | 会话解析结果（见下） |

## 为什么必须自己切 zstd 帧

会话文件是**多帧 zstd 拼接**（一次 append 一帧）。`zlib.zstdDecompressSync(整个文件)` **只解第一帧，且不报错**：

```js
// 实测：585 KB / 103 帧的文件，整文件解压只得到 226 字节、1 行
zlib.zstdDecompressSync(buf).toString('utf8').split('\n').length // → 1
```

真实会话是 324 行、上千条事件；只读第一帧等于「这个会话什么都没记」。所以 `src/decode.ts` 按 zstd
规范解析帧头（magic `0x28 B5 2F FD`、FHD 里的 singleSegment / dictId / frameContentSize 编码、3 字节块头、
可选 4 字节校验）逐帧切分再逐帧解压。`test/decode.test.ts` 把这个坑钉成用例：
同一个 buffer，整文件解压得到 2 行，逐帧解压得到 6 行。

另有一层上限：单会话解压后超过 **4 亿字符** 就停止（`MAX_TEXT_CHARS`），并在报告里写
「只分析了前 N 帧（报告偏小）」，不会静默给出半份数据。

## 归因规则（纯文本指纹，不依赖 ACP 内部状态）

| 标签 | 命中方式 |
| --- | --- |
| `persona` | 系统消息本体（`system/message`），以及它里面认不出的 H2 块 |
| `operator` | H2 标题匹配 `Operator authorization` / `操作员授权` |
| `tlrp-state` | H2 标题匹配 `tlrp 运行时状态` / `tlrp runtime state` |
| `skill-catalog` | 内容含 `<available_skills>`，或标题匹配 `available skills` / `技能目录` |
| `memory-context` | 内容含 `<long_term_memory_context>`，或含 dsh-prime-memory 注入的 `<user-persona>` / `<scene-navigation>` / `<memory-tools-guide>` / `<relevant-memories>` / `<relevant-scenes>`，或标题匹配 `long term memory` / `长期记忆` |
| `memory-bridge` | 历史会话兼容：标题匹配 `tlmemory 记忆桥` / `tlmemory memory bridge`（旧 tlmemory 桥已退役） |
| `aegis` | 内容含 `<AEGIS_DSH_ROUTING_BOOTSTRAP>`，或标题匹配 `aegis` |
| `runtime-context` | `user/message` 里 `source.kind = runtime-context` 的注入块（工作目录 / 沙箱 / 审批…） |
| `user-turn` | 用户自己说的话 |
| `unlabeled:<标题前 24 字>` | 认不出来的 H2 块，保留标题以便人工归类 |
| `history` | 历史（`assistant/message`、`tool/call`、`tool/result`） |
| `tools` | `request/header.data.header.tools` 的 JSON 体积 |

两条容易踩的规则：

1. **人设自带的 H2 不能被打碎。** 人设正文里有「一、核心元数据」「二、官方全文本考据库」这种标题，
   逐个 H2 判指纹会认不出来，于是人设被切成十几个 `unlabeled:`、persona 只剩 254 token（曾经的实测事故）。
   现在 `classifyHeading` 在 `fallback !== 'runtime-context'` 时回落到调用方标签。
2. **只有混合注入块才保留 `unlabeled:`。** 注入块里每个 H2 确实可能是不同来源，那里不能糊成一块。

## 校准：为什么误差必须在「天」这一级量

```
系数 = Σ 账本 inputTokens / Σ 估算 token
每轮 token = 块原始 token / 请求数 × 系数
```

一个恒等式：用这个系数回代，`估算×系数` **永远等于** `账本`，所以「整体误差 0.0%」是自欺欺人。
真正的检验是按天对拍：

- 每个请求按自己的时间戳归到某一天，只比较**今天之前**的日子（账本按天结算，当天还在写）；
- `coverage = min(1, 磁盘请求数 / 账本 calls)`，`coverage < 50%` 的日子不参与判定；
- 取所有可判定日子里 |误差| 最大的那天，`> 15%` 报警。

本机实测：覆盖率 25%，没有一天达标，因此报告写「无日可对拍 · 覆盖 25%」——
**这台机器上按天对拍不成立**，这是结论，不是待办。校准系数仍然可用（它衡量的是「字符估算 → 真实 token」的倍率），
只是不能声称「误差已验证」。

## 性能：三种口径，别简化

| 事件 | 口径 | 依据 |
| --- | --- | --- |
| `tool/result` | 只按行长估 | 行长/解析后 1.04× |
| `assistant/message`、`tool/call` | 必须 JSON.parse | 行长估算是解析值的 **11 倍**（含流式片段与 usage 字段） |
| `request/header` | 每个会话只解析第一次 | 每 step 一条、每次 130 KB tools JSON；2700 次解析 = 300 秒 |

`--days 7` 因此在 18 秒左右（冷）完成；错用「全部按行长」会让历史虚高 11 倍、系数掉到 0.139。

## 会话解析缓存

第二次打开面板之所以是秒开的，是因为解析结果按 `(文件, 大小, mtime)` 落盘：

- 路径 `~/.dsh/storages/tlcost-analysis-cache.json`，`CACHE_VERSION` 变了整份作废；
- 最多 2000 条、48 MB，超出按 mtime 淘汰；
- 命中缓存时**完全不解压**（`test/edge.test.ts` 用计数器钉住这条）；
- CLI 加 `--no-cache` 可绕过；`--cache <path>` 换位置。

实测 `--days 7`：冷 **18.1s** → 热 **2.2s**。面板端点另有 60 秒内存缓存（`?fresh=1` 强制重算）、
逐会话拆解 5 分钟（40 个会话上限）。

## CLI

```bash
pnpm --filter dsh-plugin-tlcost build
node packages/tlcost/dist/cli.js --days 7          # 最近 7 天
node packages/tlcost/dist/cli.js --days 2 --json   # 机器可读
node packages/tlcost/dist/cli.js --session 8b1a3304 # 前缀匹配，窗口按该会话请求时间算
node packages/tlcost/dist/cli.js --tools            # 工具税排行
node packages/tlcost/dist/cli.js --breakdown        # 逐会话拆解
```

| 选项 | 说明 |
| --- | --- |
| `--days N` | 最近 N 天（1~90，默认 7） |
| `--session <id>` | 只看一个会话（可给前缀，取 mtime 最新那个）；未给 `--days` 时窗口由该会话请求时间决定 |
| `--cwd <slug>` | 按目录 slug 过滤（如 `--D-Code-my-dsh-plugins--`） |
| `--max-sessions N` | 最多读几个会话（默认不限） |
| `--root <dir>` | 换会话根目录（默认 `~/.dsh/sessions`） |
| `--ledger <file>` | 换账本（默认 `~/.dsh/dsh-usage/usage-ledger.json`） |
| `--cache/--no-cache` | 指定或禁用解析缓存 |
| `--tools/--breakdown` | 追加工具税表 / 逐会话拆解 |
| `--top N` | 表里最多几行（默认 12） |
| `--json` | 输出 JSON（`{...report, breakdown?, toolTax?}`） |

没有 `--show-text`，将来也不会有：报告只出标签与 token，**永远不落系统提示原文**。

退出码：`0` 正常；`1` 参数错或没有可归因的请求；`2` 账本缺失（仍会打印结构，但校准退回 1×）。

## 工具

| 工具 | 作用 |
| --- | --- |
| `tlcost_report` | 聚合归因（默认 7 天，可换窗口/会话），返回文本报告 |
| `tlcost_breakdown` | 单会话逐块拆解（每请求的块构成、历史、工具） |
| `tlcost_tools` | 工具税排行（每个工具 schema 占多少 token、归到哪个插件） |

三个都是只读的（`isConcurrencySafe() === true`）。

## 面板

设置页 →「成本归因」，一张卡三行（系统提示总量 + 系数 / Top3 来源 / 一句建议）+ 两张表
（提示词来源、上下文税）+ 页脚 + 告警。右侧「在右栏打开」会在右栏驻留一张「逐会话输入成本」卡
（40 个会话，每张一句「提示 X tok/请求 · persona 93%」）。

数据不走宿主 RPC，而是插件自己起的一个**只读回环 HTTP 端点**（默认 `127.0.0.1:4893`，`serverPort: 0` 可关）：

| 端点 | 作用 |
| --- | --- |
| `/api/health` | `{"ok":true,"service":"tlcost"}` |
| `/api/report?days=7[&fresh=1]` | 归因快照 |
| `/api/breakdown?days=7[&fresh=1]` | 逐会话拆解（40 个会话） |

安全约束：只绑 `127.0.0.1`；`Host` 只认回环主机名（防 DNS rebinding）；`Origin` 用 `new URL()` 解析后
严格比较 hostname（子串匹配会被 `http://evil-127.0.0.1.attacker.com` 绕过），放行 `dsh-app:`；
非 GET 一律 405；`Cache-Control: no-store`。

### 右栏卡的注册必须发生在 `ctx.inject` 里

`sidebarRightTabs` / `sidebarRight` 是右栏插件在自己作用域里提供的服务，装配期可能还没就绪。
直接 `ctx.get('sidebarRightTabs')` 拿到 `undefined` 就跳过，结果就是**类型注册上了（标签页有标题）、
卡体从没注册（点开是空白）**。正确写法：

```ts
ctx.inject(['sidebarRightTabs'], (scoped) => registerRightbar(scoped ?? ctx))
```

卡体对 `['dsh-plugin-tlcost', 'tlcost']` 两个 key 各注册一次（主键是 `definition.id`，`kind` 是兼容格）。
宿主控制台会打印四条面包屑：`右栏类型已注册` / `右栏卡体已注册 key=…` / `openTab(tlcost)` / `右栏卡已渲染`。

### 改了面板之后

宿主**在启动期把 `web/client.js` 读进内存**，改磁盘不生效：

```bash
pnpm --filter dsh-plugin-tlcost run build          # 重建 dist + web/client.js
# bump 一个 patch 版本号（1.0.1 → 1.0.2），否则 pnpm 会复用 store 里同名同版本的旧 tgz
pnpm pack                                          # 出 dsh-plugin-tlcost-<version>.tgz
cd ~/.dsh/profiles/desktop && pnpm add "file:D:/Code/my-dsh-plugins/packages/tlcost/dsh-plugin-tlcost-<version>.tgz"
pnpm --filter dsh-plugin-tlcost run check:profile  # 比对 sha256，确认 profile 的 dist 就是这次构建
# 然后重启宿主
```

**版本号必须跟着改**：`pnpm add file:…tgz` 对「同名同版本」的 tarball 会命中 store 缓存，
命令照样打印 `Done`，`node_modules` 里却还是上一份代码 —— 2026-11-06 就是在这个假成功上
多花了一轮重启。`check:profile` 现在逐个比对 `dist/*.js` 的 sha256，能直接指出是哪个产物没换。

## 装进宿主

```bash
cd packages/tlcost && pnpm pack                     # 出 tgz，装的是副本不是软链
cd ~/.dsh/profiles/desktop
pnpm add "file:D:/Code/my-dsh-plugins/packages/tlcost/dsh-plugin-tlcost-<version>.tgz"
# 再把 "dsh-plugin-tlcost" 加进 package.json 的 dsh.profile.bundles（不写进去就不会装载）
```

**不要用 `file:…/packages/tlcost` 目录安装**：pnpm 会把它装成 junction，宿主启动期重链
`node_modules/dsh-plugin-tlcost` 时会顺着 junction 删掉**源码目录**（2026-11-06 就这么丢过一整包）。

## 自检

```bash
pnpm --filter dsh-plugin-tlcost test          # 52 个测试，7 个文件
pnpm --filter dsh-plugin-tlcost run probe:host    # 空目录 require、Config 默认值、三工具登记、dispose
pnpm --filter dsh-plugin-tlcost run probe:client  # bundle 契约、设置页/右栏注册、按钮接线、产物标记
pnpm --filter dsh-plugin-tlcost run check:profile # profile 里的副本是不是当前构建
pnpm --filter dsh-plugin-tlcost run verify        # 上面全部 + build
```

`probe:client` 里有两件事值得留意：esbuild 会把中文转成 `\uXXXX`（大小写不定），所以要先把转义还原再匹配；
组件用了 hooks，但自检里没有渲染器，于是把 `useState`/`useEffect` 换成同步空实现再展开元素树 ——
这不是在测 React，只是在测「我们的组件会不会抛、按钮点了调谁」。

## 配置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `days` | `7` | 默认窗口（1~90） |
| `maxSessions` | `0` | 最多读几个会话，0 = 不限 |
| `sessionsRoot` | `''` | 空 = `~/.dsh/sessions` |
| `ledgerPath` | `''` | 空 = `~/.dsh/dsh-usage/usage-ledger.json` |
| `serverPort` | `4893` | 面板端点端口，`0` = 不起端点（面板会显示「连不上」） |

## 不做的事

- 不写 `--show-text`，不落系统提示原文（隐私边界）。
- 不改请求、不做压缩建议的自动执行 —— 建议里每条都写明**代价**，做不做由人决定。
- 不引 SQLite、不引原生依赖（`node:zlib` 的 zstd 就够）。
- 不与 `dsh-cost-meter` 抢职责：那是账单，这里是归因。

## 验收（本机实测）

| 项 | 结果 |
| --- | --- |
| `pnpm --filter dsh-plugin-tlcost test` | **52 passed / 7 files** |
| `probe:host` / `probe:client` / `check:profile` | 全部通过 |
| 7 天归因 | 66 会话 / 2802 请求 / 480 轮；persona 92.6%、skill-catalog 3.8%、tlrp-state 3.0%、operator 0.6% |
| 上下文税 | history 92.8k（52.8%）、tools 77.1k（43.9%） |
| 校准 | 系数 0.372×；账本覆盖率 25%，无日可对拍（口径差，见上） |
| 性能 | `--days 7` 冷 18.1s → 热 2.2s |
| 建议 | ≥3 条，每条都带「代价」 |
