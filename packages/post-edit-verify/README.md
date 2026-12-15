# dsh-plugin-post-edit-verify

写文件之后自动跑校验的 DSH 插件。挂在宿主官方 `tools/post-execute` waterfall 上（与 `@deepseek-ai/dsh-spill-policy`、`dsh-tool-fs-search` 同一扩展点），**只有校验失败时**才把结果回灌给模型——静默即通过。

## 为什么

模型的典型失效模式是「写完就走」：一次 `write` 落盘了一个语法坏掉的文件，直到下一轮跑构建才发现。把语法检查挪到 `write`/`edit` 返回的那一步，失败信息直接跟着 tool result 回到模型眼前，修复代价从「下一轮」降到「同一轮」。

## 内置校验（零配置）

| 扩展名 | 检查 | 代价 |
| --- | --- | --- |
| `.js` `.cjs` `.mjs` | `node --check <file>` | 一个子进程，~80ms |
| `.json` | 进程内 `JSON.parse` | 零 |
| `.py` | `python -c "ast.parse(...)"` | 一个子进程，~60ms，不写 `__pycache__` |

其它扩展名默认不检查：TypeScript / Rust / Go 的正确检查必然是整个工程的（`tsc --noEmit`、`cargo check`），单文件语法检查没有意义且往往比编辑本身还慢，所以交给下面的项目级配置显式开启。

## 项目级校验（`.dsh/verify.json`）

放在**工程根**（向上找最近的 `package.json` / `tsconfig.json` / `pyproject.toml` / `Cargo.toml` / `go.mod` / `.git`），按文件匹配执行命令：

```json
{
  "checks": [
    {
      "match": ["**/*.ts", "**/*.tsx"],
      "command": "pnpm",
      "args": ["-s", "exec", "tsc", "--noEmit"],
      "cwd": ".",
      "timeoutMs": 120000
    },
    {
      "match": ["**/*.py"],
      "command": "ruff",
      "args": ["check", "--output-format", "concise"],
      "timeoutMs": 30000
    }
  ]
}
```

- `match` 省略 = 对任何文件都跑（慎用，等于每次编辑都跑全量）。
- `match` 会同时匹配「相对工程根的路径」「绝对路径」「basename」，所以 `*.ts` 和 `src/**/*.ts` 都能写。
- `cwd` 相对工程根，默认工程根。
- 命令不存在（`ENOENT`）时静默跳过，不报错。

## 两种回灌模式

| `mode` | 行为 | 适用 |
| --- | --- | --- |
| `notice`（默认） | 在原 tool result 末尾追加一段文本，调用仍算成功 | 校验可能有误报（lint、类型检查） |
| `block` | 调用变成 `isError`，feedback 就是校正指令 | 硬错误（语法坏掉），必须当轮修 |

`block` 会让模型看到「写失败」，但文件**其实已经写入**——feedback 里的措辞已说明这一点。默认不选它，因为一次误报就会让模型重写整个文件。

## 配置

在 profile 的 `cordis.patch.yml` 里加同 id 覆盖块：

```yaml
- id: dsh-plugin-post-edit-verify
  config:
    mode: block
    timeoutMs: 30000
    maxOutputChars: 2000
    tools: [write, edit]
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关插件不必卸载，置 `false` 即可 |
| `mode` | `notice` | `notice` / `block` |
| `tools` | `write, edit, multi_edit, apply_patch, write_file, str_replace, str_replace_editor, notebook_edit` | 触发校验的工具名白名单 |
| `timeoutMs` | `20000` | 单条校验的超时 |
| `maxOutputChars` | `1500` | 回灌文本上限（超长取头 70% + 尾，中间折叠） |
| `builtin` | `true` | 是否启用内置扩展名校验 |
| `nodeCommand` | `null` | 跑 `node --check` 用的解释器；`null` 表示自动解析（见下） |
| `trace` | `null` | 排查用：填一个文件路径，则每次挂载/每次判定追加一行日志（默认不写任何文件） |
| `projectConfig` | `.dsh/verify.json` | 项目级配置的相对路径 |
| `ignoreSegments` | `node_modules, .git, dist, …` | 路径含这些片段时跳过 |
| `rootMarkers` | `package.json, tsconfig.json, …` | 向上找工程根的标记 |

### `nodeCommand` 为什么需要显式解析

DSH 跑在 Electron 上，此时 `process.execPath` 是 DSH 自己的可执行文件而不是 node —— 拿它去跑
`node --check` 只会再拉起一个 DSH。所以解析顺序是：

1. 配置里的 `nodeCommand`；
2. 环境变量 `DSH_VERIFY_NODE` / `DSH_NODE` / `NODE_BINARY`；
3. 非 Electron（普通 node 进程）直接用 `process.execPath`；
4. Electron 下探一次 PATH 上的 `node --version`，探得到就固定用 `node`。

4 条全部失败时**跳过**语法校验，并在日志里留一条 warn —— 不做成「校验未通过」，否则每次写文件都会误报。

### 坑：`exec.arguments` 是**已解析的冻结对象**，不是 JSON 字符串

`tool/call` 这个 session 事件里的 `arguments` 才是字符串；而 `tools/post-execute` 拿到的
`ToolExecution.arguments`，在 `@deepseek-ai/dsh-tools/lib/index.js:3263` 被
`arguments: deepFreeze(snapshotJsonValue(exec.arguments))` 处理过 —— 它是**对象**，且被深冻结。

只按 `typeof raw === 'string'` 解析，会让钩子在真实宿主里永远静默跳过（本地用字符串造的
测试却能全绿，因为测试喂的是 `JSON.stringify(args)`）。现在 `pathsFromArguments` 同时接受
字符串和对象，`test/smoke.mjs` 的默认夹具也换成了对象形态（外加一条字符串兼容用例）。

## 不做什么

- 不校验 `bash` / 任意命令产生的副作用（只看工具参数里的文件路径）。
- 不做跨文件依赖分析、不跑测试套件（那是 `pnpm test` 的事，不是编辑钩子的事）。
- 不重写 tool result 的语义：`notice` 模式只追加文本，`block` 模式只加 error。
- 不处理 subagent 内部的 sub-dispatch（`exec.parent !== undefined` 直接跳过，避免同一文件被校验两次）。
