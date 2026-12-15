# dsh-plugin-tlembed

给 tlmemory 加一条**语义召回通道**：FTS5 照旧是唯一权威，向量只在它能赢的地方补位。
关掉这个插件，tlmemory 的召回逐字节回到原来的纯 FTS 行为。

## 它到底改了什么

tlmemory 原来只有一条召回通道：SQLite FTS5 的 `trigram` 索引（`src/db.ts`）。
trigram 的硬边界写在索引里 ——

- 查询短于 3 个字符时，MATCH 无从匹配，只能退化成 `LIKE '%字%'`；
- 查询词与记忆正文**没有字面重合**时（「机甲驾驶员拿不定主意时听谁的」vs「卡夫卡…撑着伞走到萨姆面前」），
  一条都召不回来。

这个插件补的就是后者。它不改 FTS、不改排序口径、不动 `nodes` 表的任何一个字段，
只多做两件事：

1. 把每条叶子记忆编码成一个 512 维 int8 向量，存进新表 `node_vec`；
2. 召回时同时问 FTS 和向量，用 RRF（k=60）把两边的**名次**融合，再套回原来的
   `reinforce_count` / `is_pinned` / 工程作用域偏置。

融合只在排名层面发生：向量余弦分与 bm25 分不可比，绝不相加减。

## gold set 实测（30 条中文查询，1,458 条真实叶子记忆）

数字来自 `tests/recall-goldset.spec.ts`（`pnpm --filter dsh-plugin-tlembed test` 的一部分）：

```
[goldset] 同义 25%→50% (+100.0%) | 字面 75%→92% (+22.2%) | 短词 100%→100% (+0.0%)
```

| 组 | 条数 | 纯 FTS recall@5 | 混合 recall@5 | 变化 |
| --- | --- | --- | --- | --- |
| 同义改写（与正文几乎无字面重合） | 12 | 25% | 50% | **+100%** |
| 字面重合（考「不许比 FTS 更差」） | 12 | 75% | 92% | +22.2% |
| 短词（1~2 字，trigram 全瞎） | 6 | 100% | 100% | ±0 |

计划书的通过线是「同义组提升 ≥30%，字面组下降 ≤5%」——两组都以明显余量通过。
同义组那 6 条仍然没召回的，全部是**工具名/路径型**记忆（`pnpm install` 覆盖补丁、
cordis.yml 被重写、会话目录膨胀），这类查询的语义信息几乎全在专有名词上，
bge-small-zh-v1.5 的短查询向量分辨不出来；补它需要多向量或 rerank 模型，那是另一件事。

查询文件是 `doc/plans/tlembed-goldset.json`，每条都带一个 `expect` 片段；评测脚本会先校验
这个片段在库里真实存在，否则算「题目失效」而不是「召回失败」——避免用编造的题目刷分。

## 三条关键决策

### 为什么不是 sqlite-vec

`sqlite-vec` 是一个需要编译的 SQLite 扩展。这个仓库的硬约束是：**SQLite 一律走 Node 内置的
`node:sqlite`**（`packages/tlmemory/src/sqlite.ts` 是唯一边界），并且踩过 `better-sqlite3`
按 `NODE_MODULE_VERSION` 编译、装上却加载不了的坑（桌面宿主跑在 Electron 的 Node 上）。
再引一个原生扩展等于把同一个坑挖第二遍。

而且用不上：1,458 条 × 512 维 = 746K 次乘加，int8 量化后纯 JS 暴力余弦在 2ms 量级。
`sqlite-vec` 解决的是百万级向量；这里连它的零头都不到。

### 为什么是 Python 侧车，而不是内嵌

DSH 的 Node 侧没有 onnxruntime，也不该有（同上：原生绑定 + Electron ABI）。
所以推理放进一个独立进程：`sidecar/server.py`，只用标准库 `http.server` + `onnxruntime`，
模型是 `bge-small-zh-v1.5` 的 int8 量化图（24MB，512 维，CLS pooling + L2 归一化）。

侧车的生存规则都在 `src/sidecar.ts` 里：

- 只绑 `127.0.0.1`，端口用 `--port 0` 让内核分配，每次启动生成一次性 token 写进
  `%TEMP%\tlembed-<pid>.token`，请求必须带 `x-token`（`secrets.compare_digest` 比对）；
- 空闲 10 分钟自己 exit 0（内存只剩几个 G 的机器上这条是硬需求）；
- 崩溃后自动重启，**最多 2 次**，超了就把状态钉在 `degraded` 并且不再重试 ——
  否则每轮召回都会 spawn 一次 python 再死，那是 spawn 风暴；
- 启动失败的原因必须能看见（`tlembed_status`），不允许静默 fallback。

### 为什么 FTS 仍然是 canonical

向量召回会带来「语义上像、事实上无关」的命中。系统提示词里混进一条错误记忆，
比少召回十条更糟。所以这里的顺序是：

1. FTS 结果永远是第一来源，向量只提供候选；
2. RRF 融合时，**同时命中两条通道**的节点分数翻倍（`both`），单通道独苗很难挤掉另一条的头名；
3. 短查询（<3 字）给 FTS 通道权重 2.0 —— LIKE 兜底在短词上其实相当准，
   向量在那里的语义近似反而是噪声（实测就是这么丢过一条）；
4. 侧车不可用时，`recallHybrid()` 返回 `channel: 'fts'` + `degraded: true`，
   结果与 `rankFts()` 完全一致（`tests/degrade.spec.ts` 逐 id 比对）。

## 状态与降级

| 状态 | 含义 | 召回行为 |
| --- | --- | --- |
| `ready` | 侧车就绪，索引存在 | FTS + 向量 RRF 融合 |
| `starting` | 正在 spawn / 握手 | 本次走纯 FTS，下次再试 |
| `missing-model` | 模型目录不存在 | 纯 FTS，`tlembed_status` 提示放模型后 `restart=true` |
| `degraded` | 连续失败，已停止重启 | 纯 FTS，且不再触发 spawn |
| `stopped` | 空闲退出 | 纯 FTS，下次召回按需拉起 |
| `failed` | 启动期硬失败（脚本缺失/python 不可用） | 纯 FTS |

任何状态下 tlmemory 的召回结果形状都不变，只多一个 `channel: 'fts' | 'vec' | 'both'`。

## 配置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关；关掉等于没装 |
| `mode` | `hybrid` | `hybrid` / `vec` / `fts` / `off` |
| `pythonPath` | `python` | 侧车解释器 |
| `modelDir` | `C:\Models\bge-small-zh-v1.5` | 模型目录（int8 + tokenizer） |
| `sidecarScript` | 包内 `sidecar/server.py` | 覆盖脚本路径 |
| `idleTimeoutSec` | `600` | 空闲退出阈值 |
| `threads` | `2` | onnxruntime 线程数（内存约束） |
| `topK` | `30` | 向量通道进融合的名次数 |
| `minScore` | `0.35` | 向量余弦下限 |
| `maxRestarts` | `2` | 崩溃后自动重启上限 |
| `autoStart` | `true` | 装配时预热 |
| `reindexRequestAt` | `0` | 设置面板「重建索引」按下的时间戳（命令通道，见下） |

「重建索引」按钮为什么要绕一圈：客户端插件没有任何通用宿主调用通道，
写配置是唯一能触达宿主的动作。按下按钮 → 面板写 `reindexRequestAt=Date.now()` →
宿主重启 tlembed → 启动时比对 `%TEMP%\tlembed-reindex.marker` 里记录的已执行戳 →
调 tlmemory 的 `requestReindex(true)` → 成功后写回标记（所以重启不会重放同一次点击）。
重建逻辑留在 tlmemory，因为 `embeddingText` / `content_hash` / 孤儿行清理只有一份实现。

## 安装

```bash
# 1. 模型（约 24MB，走镜像；上游 huggingface.co 在国内常常不通）
curl -L -o model.onnx \
  https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/onnx/model_quantized.onnx
# 还需要 tokenizer.json / config.json / tokenizer_config.json / special_tokens_map.json
# 放到 C:\Models\bge-small-zh-v1.5\ 下

# 2. python 依赖
python -m pip install onnxruntime numpy tokenizers

# 3. 构建
pnpm --filter dsh-plugin-tlembed build

# 4. 启用：profile 的 package.json 里要改两处，然后整进程重启 DSH
#    a) dependencies 加一行（workspace 包统一用 file: 指向源码目录）
#         "dsh-plugin-tlembed": "file:D:/Code/my-dsh-plugins/packages/tlembed"
#    b) dsh.profile.bundles 数组追加包名（只装依赖不写这里不会被挂载）
#         "dsh-plugin-tlembed"
#    重启后 设置 →「向量检索（tlembed）」；点「重建索引」建首次全量索引。
```

`bundles` 那一步是硬要求：DSH 按 `dsh.profile.bundles` 的顺序挂载插件，
只把它写进 `dependencies` 装是装上了，但没有任何一层会去 require 它。

## 故障排查

按「症状 → 唯一可信证据 → 修法」排，不要凭猜。

| 症状 | 证据 | 修法 |
| --- | --- | --- |
| 插件列表里根本没有 tlembed | `profile/package.json` 里没有 `dsh.profile.bundles` 的那一项 | 补 `bundles` 数组，整进程重启 |
| 列表里有，但状态是失败 | `plugin_manager list_plugins` → `fiberPhase: "failed"`；`%TEMP%\tlembed-apply.log` 末行有堆栈 | 最常见的是漏了 `export const inject = ['tools']`，宿主会报 `cannot get property "tools" without inject` |
| 装好、索引也建了，召回没变 | `curl 127.0.0.1:4890/api/vector` → `installed:false` | 槽位形状没对齐：必须写 `cell.registration`，不是裸 registration |
| 索引覆盖率不是 100% | 同一个 `/api/vector` 的 `index.rows / index.expected` | 跑 `tlmemory_reindex`（强制重算传 `force`） |
| 侧车一直在重启 | `tlembed_status` 的 `restarts` 与 `state` | 连挂超过 `maxRestarts` 会停在 `degraded` 不再重试，确认模型与 python 后 `tlembed_status({restart:true})` |

`%TEMP%\tlembed-apply.log` 是插件自己写的（宿主不落盘插件错误）：每次 `apply` 先写 `start pid=…`，
成功写 `ok pid=…`，抛错写 `error pid=…` 加完整堆栈。**这是判断「有没有加载起来」的唯一根据**，
不要去 `~/.dsh/logs` 里找，那里没有插件层日志。

两条容易误判的边界：

- **看板搜索框走的是纯 FTS**。`/api/search` 一直是 `db.search()`（`packages/tlmemory/src/server.ts`），
  本插件没有改它；混合召回只发生在模型提示注入那条路（`packages/tlmemory/src/index.ts` 的 `recallHybrid`）。
  看板里那条胶囊显示的是「通道当前配置 + 侧车状态 + 索引覆盖」，不是「搜索框已经接上向量」。
- **profile 里的 tlmemory 是真实目录副本**（不是 junction），改完源码要重新构建并把
  `dist/` 与 `web/dist` 覆写进去；tlembed 自己是 `link:`，重启就能读到新 `dist`。

## 验证

```bash
pnpm --filter dsh-plugin-tlembed typecheck   # 宿主侧 + 客户端侧
pnpm --filter dsh-plugin-tlembed test        # 65 个用例（11 个文件），含 gold set 与增量重建
```

客户端产物那条单独说明：`tests/client-bundle.spec.ts` 在没有 DSH 运行时的情况下执行
`web/client.js`，断言它能被 `window.__ModuleLoader__.load({ id: 'dsh-plugin-tlembed' })`
接住、factory 导出的 `apply` 是函数、`inject` 是那四个服务名。这是「GUI 里看得见」
能被自动化覆盖的那一半；另一半（设置页真的渲染出来）需要装进 profile 并重启，
见上面第 4 步。

单独跑 gold set（会复制一份 `~/.dsh/tlmemory.db` 到临时目录，绝不写你的库）：

```bash
cd packages/tlembed && node_modules/.bin/vitest run tests/recall-goldset.spec.ts
```

离线探针（只测向量通道、对比不同的文档文本拼法，用来解释为什么 `embeddingText`
只拼 `name + content`）：

```bash
cd packages/tlembed && python scripts/goldset_probe.py
```

## 文件地图

```
sidecar/embedder.py        模型装载 + CLS pooling + L2 归一化
sidecar/server.py          stdlib http.server；/health、/embed、token 校验、空闲退出
src/sidecar.ts             进程生命周期：spawn / 握手 / 健康探测 / 崩溃计数 / 重启上限
src/provider.ts            模型身份（manifest → modelId/dim）+ EmbeddingProvider 适配
src/slot.ts                globalThis 上的提供方槽位（Symbol.for('dsh.tlembed.vector-provider.v1')）
src/reindex-request.ts     「重建索引」命令通道的标记文件
src/tools.ts               tlembed_status 工具（含 restart / probe）
src/client/*               设置面板（slots.section + locale + remote.settings）
tests/*.spec.ts            装配（assembly）、生命周期（sidecar）、provider、config、工具信封、
                           gold set、降级（degrade）、增量重建、客户端产物、客户端纯逻辑
scripts/goldset_probe.py   离线对照实验
```

tlmemory 侧的对应实现（本插件依赖它们，但都属于 tlmemory 自己的代码）：

```
src/vector.ts            node_vec 表、embeddingText、content_hash、VectorStore
src/vector-score.ts      int8 量化、余弦、RRF
src/vector-channel.ts    向量通道（行缓存 60s，失败冷却 5s，不可用返回 null）
src/vector-provider.ts   提供方槽位与注册
src/reindex.ts           rebuildVectorIndex 增量重建 + vectorIndexStats
src/recall.ts            rankFts / recall / recallHybrid（RRF 融合 + 通道标记）
```
