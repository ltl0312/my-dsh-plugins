# dsh-plugin-tleval

> 面向 this client 的**装前体检**：给任意 DSH 插件包出一张卡，一次回答三件事——
> **能不能装、装完每轮吃多少、有没有在悄悄写你的目录。**

体检对象是「包」而不是「本仓库」：任何 DSH 插件包都能拿来量，包括还没发布的本地目录。
一句话就够：`tleval dsh-plugin-tlsearch`（免费、<1s），加上 `--live` 就真的把它装进一次
一次性会话里跑起来（1 次真实模型请求）。

---

## ✨ 它到底回答什么

| 问题 | 谁回答 | 代价 | 不做会怎样 |
|---|---|---|---|
| 组合树能不能合并这个 patch？ | **L0** `--dump-config` | 0 请求，<1s | 猜 |
| 装上去以后真的能起来吗？ | **L1** 一次性 headless 会话 | 1 次请求，10–60s | 假绿：dist 缺失也报「可以装」 |
| 装完每轮多花多少 token？占多少工具位？ | **L2** 会话日志 | 跟随 L1 | 不知道上下文成本，只能等账单 |

三层是**递进**的：L0 不过就不花 L1 的请求（先修组合树，再花钱）；L1 没跑，卡上
`l1=skipped`、分数封顶 60，**绝不冒充完整体检**。

---

## 🚀 用法

```powershell
# 只跑 L0：免费、无副作用，够回答「装得上吗」的一部分
tleval dsh-plugin-tlsearch

# 完整三层：真的装进一次性会话里跑一次（花 1 次真实请求）
tleval dsh-plugin-tlsearch --live

# 再花 1 次，量「同一套栈但不带这个插件」→ 之后每一轮都只算插件自身的净增
tleval dsh-plugin-tlsearch --live --baseline

# 机器可读（stdout 只有 JSON，进度全部走 stderr）
tleval dsh-plugin-tlsearch --live --json

# 读上次的卡 / 列出已体检的包
tleval --report dsh-plugin-tlsearch
tleval --list
```

包名解析顺序：`--pkg-dir` 显式指定 → 路径形态 → 逐级向上的 `node_modules/<包名>` →
当前仓库的 `packages/<目录名>` → 当前目录自身 → `<DSH_HOME>/profiles/*` 的 `file:`/`link:`
本地依赖（其次才是那些 profile 里已装的副本）。

最后那一步是给**宿主内调用**准备的：DSH 桌面端里工具跑在主进程，`process.cwd()`
不是会话工作目录，光靠前几条线索找不到仓库里的包。profile 的 `package.json` 里那行
`"dsh-plugin-x": "file:D:/Code/.../packages/x"` 才是可靠地址，所以它排在最后但不缺席。
在宿主里想省掉猜测，传 `--pkg-dir`（工具参数 `pkgDir`）最直接。

### 选项

| 选项 | 作用 |
|---|---|
| `--live` | 跑 L1 装载 + L2 会话观测（**默认关闭**：会消耗一次真实模型请求） |
| `--baseline` | 先量一遍不带被测插件的同一套栈，建立基线并缓存（再 1 次请求） |
| `--egress` | 静态提取包产物里的外联域名并做 DNS 解析（不扣分，只记录） |
| `--json` | 输出 `score.json`（stdout 纯 JSON） |
| `--pkg-dir <dir>` | 显式指定包目录 |
| `--timeout <秒>` | L1 超时，默认 120 |
| `--no-save` | 不落盘 |
| `--help` | 帮助 |

退出码只反映「装不装得上」：`0` 可以装、`1` L0 失败或有致命问题、`2` 用法错误。
**分数低但仍然可用是常态**，不要拿退出码当分数看。

---

## 🃏 卡片长什么样

```
dsh-plugin-tlsearch 1.0.0
──────────────────────────────────────────────────────────────────
  L0   ok    组合树已合并
  L1   ok    装载成功  4,503ms
  L2   ok    会话观测  2 个工具
──────────────────────────────────────────────────────────────────
  每轮固定成本  201 token
  工具          tlsearch(146t) tlsearch_usage(55t)
  写入          无
  外联          未探测
──────────────────────────────────────────────────────────────────
  备注
  · 组合树命中：id dsh-plugin-tlsearch（来源 …\cordis.patch.yml）
  · 沙箱内使用你的凭据副本：settings.yaml + .credentials.yaml（只读复制，未回写）
  · 基线已建立并缓存：24 工具 / 5404 token——之后体检不再多花请求
  · 已扣除基线 5404 token：下面的 tools[] 与 promptTokens 只算这个插件自己的增量
──────────────────────────────────────────────────────────────────
  100 / 100   可以装
```

`score.json` 的字段是固定的（`pkg` / `version` / `layers{l0,l1,l2}` / `boot{ok,ms}` /
`tools[]` / `promptTokens` / `writes[]` / `egress[]` / `violations[]` / `score` /
`checkedAt` / `notes`），落到 `$DSH_HOME/tleval/<包名>/score.json`。

### `tools[]` 与 `promptTokens` 的口径

- **默认（无基线）**：整栈口径 —— 会话里出现的全部工具、每轮系统提示的估算总量。
  诚实但会把宿主自带工具（`pwsh` 849t、`workflow` 835t…）算进来。
- **有基线后**：只算**插件自身** —— 基线里没有的工具 + 总量减基线的净增。
  基线只随 DSH 版本与 bundle 组合变，落盘缓存，**之后每次体检仍然只花 1 次请求**。
- 核算口径写在代码里：CJK 1 字 ≈ 1 token，ASCII 4 字符 ≈ 1 token（向上取整），
  全角标点按 CJK 计。

---

## 🧮 怎么算分

100 分起扣，**每一笔扣分都带一句 reason**（没有理由的扣分等于耍赖）：

| 情形 | 扣分 |
|---|---|
| L0 失败（patch 语法 / 缺 patch / 没挂上 / 包不存在） | −40，且总分封顶 60 |
| L1 装不上（import 失败、apply 抛异常） | −30 |
| L1 环境问题（没凭据、断网、超时） | −8（**不**算在插件头上） |
| 这次一个工具都没有，**且上次体检还有** | −20（有历史可比才扣：理由里写明上次有几个、什么时候。首次体检的 0 工具只记 0 分说明——面板型包本来就该是 0，靠产物结构分不开这两者，就不猜） |
| 每轮固定成本超档（>300 / >1000 / >3000 token） | −5 / −10 / −20 |
| 会话期间在沙箱里写了非宿主管理的文件 | 每个 −10，封顶 −20 |
| L1 没跑（只跑 L0） | 总分封顶 60，并补一条 `layer-skipped` |

`≥90` 可以装，`≥60` 能装但有代价，`<60` 先别装。

---

## 🔒 它怎么做到不碰你的东西

- **一次性 DSH_HOME**：每次体检在 `%TEMP%` 新建一个空目录，`DSH_HOME` 指过去，
  profile、bundle、会话日志全在里面，跑完 `cleanup()` 整个删掉。
- **凭据只读复制**：只把 `settings.yaml` 与 `.credentials.yaml` **复制进沙箱**，
  源目录只读不写；卡片里会写明「用了你的凭据副本」。
- **写入是快照 diff**：L1 前后各扫一次沙箱，差异里排除宿主自己维护的顶层名
  （`sessions` / `profiles` / `storages` / `cache` / `logs` / `settings.yaml.imported` …），
  剩下的才算「插件写出来的」。
- **不猜激活**：宿主对 import 失败的挂载项只打一行
  `1 entry did not activate / <pkg>: failed to import` 然后照常开会话——tleval 把
  这行当成判负，绝不让「退出码 0」冒充「装上了」。

---

## 🧩 作为插件提供的工具

装进 profile 后，模型侧可以直接调用：

| 工具 | 作用 |
|---|---|
| `tleval_run` | 给一个包出卡（`live` / `baseline` / `egress` 都是参数，默认只跑 L0） |
| `tleval_report` | 读上次落盘的卡 |
| `tleval_list` | 列出已体检的包与分数 |

工具永远不会抛错：任何内部异常都变成一条 `internal` 违规 + 一句 reason 返回。

---

## 🗂 源码结构

| 文件 | 职责 |
|---|---|
| `src/evaluator.ts` | 三层编排、写/外联归因、算分与落盘 |
| `src/sandbox.ts` | 一次性 DSH_HOME、profile 生成、junction 链接、快照 diff |
| `src/probe-dump.ts` | L0：合并组合树并确认插件在树里 |
| `src/probe-boot.ts` | L1：真启动 headless 会话 + 失败分类 |
| `src/session-log.ts` | L2：多帧 zstd 逐帧解压、记录解析、工具与 token 观测 |
| `src/baseline.ts` | 基线缓存与「整栈 → 插件净增」换算 |
| `src/score.ts` / `src/card.ts` | 扣分规则 / 终端卡片 |
| `src/store.ts` / `src/resolve-package.ts` / `src/egress.ts` | 落盘与读回 / 包解析 / 外联提取 |
| `src/cli.ts` / `src/index.ts` | 命令行 / Cordis 插件入口 |

## 🧪 测试

```powershell
pnpm --filter dsh-plugin-tleval test        # 79 个单测，不开网络、不 spawn dsh
pnpm --filter dsh-plugin-tleval typecheck
pnpm --filter dsh-plugin-tleval build
pnpm --filter dsh-plugin-tleval eval dsh-plugin-tlsearch --live
```

单测全部用注入的 `run` 假执行器与临时目录，**不会**真的调用模型、也不碰你的 `~/.dsh`。

## ⚠️ 已知限制

- L2 只读**最近一次**会话日志；一次 L1 只发一条消息，所以「多轮才暴露的问题」量不到。
- `writes[]` 只看沙箱内部；插件写到 `%TEMP%` 之外的地方（比如用户的真实 `~/.dsh`）只能靠
  L0 的 patch 审查与人工读码发现——tleval 不是沙箱逃逸检测器。
- `--egress` 是**静态提取**（扫 `dist` 里的主机名），不代表运行时真的会连；主机名可能来自
  依赖或注释。
- 基线按 bundle 组合缓存；换了 DSH 版本请 `--baseline` 重建，否则净增会偏。
- **卡片 = 这台机器上最近一次完整体检**：只跑 L0 的那次（`tleval_run` 默认、或没有 `--live`）
  不会覆盖磁盘上已经有 L1 结论的卡，本次结果只在返回值/终端里，卡片备注会写明「保留未覆盖」。
  想让 L0 结果也落盘就加 `--no-save` 看输出，或直接 `--live` 做完整那次。
- **「0 个工具」不猜类型**：`exports['./client']`、`web/`、`dist/client/` 三种结构
  tlsearch 和 tlcost 都有，静态分不开「工具包」和「面板包」；`dist` 里搜 `tools.register`
  也一样分不开（tlcost 会 inject `tools` 但只读 schema 不注册）。所以只有本机存在上一次
  体检记录、且那次记过工具时，才按回归扣分；否则 0 工具只作为观测事实写进卡片。

## 🔍 卡片上的时间怎么读

L1 那一行的毫秒数，成功与失败是**两种口径**，别混：

| 卡片显示 | 含义 | 下一步 |
|---|---|---|
| `装载成功  640ms` | spawn → 宿主吐出第一行输出的时间，衡量「起得快不快」 | 正常 |
| `装载失败  1,200ms` | 进程在 1.2s 内就结束了（崩了 / 没激活 / 缺凭据） | 看 `问题` 那行的真实原因 |
| `装载超时  126,000ms 仍未结束` | **等满上限**才杀掉进程树的总耗时 | 读作「它一直没退出」：先 `--timeout 300` 排除模型端慢，再怀疑插件把会话卡住 |

超时条目的 reason 里带首字节时间（`首字节 8.7s`），用来区分两种完全不同的故障：
**起得慢**（首字节晚、但最终结束）和**一直不退**（首字节很早、会话再也不结束）。
实测 `dsh-plugin-tlcost` 属于后者：用户消息 8.7s 就有回显，之后等满 120s 也没有 `turn/end`。
