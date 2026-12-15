# dsh-plugin-prompt-clock

给 DSH 的 `system-prompt` 注册两个**会走**的模板变量，让人设里能直接写当前时间，而不必依赖定时插件。

## 为什么需要它

DSH 0.2.1-rc.5 的 prompt 变量表只有两个键：

```
@deepseek-ai/dsh-agent-loop/lib/index.js:1593  ctx.systemPrompt.variable("provider", …)
@deepseek-ai/dsh-agent-loop/lib/index.js:1594  ctx.systemPrompt.variable("model", …)
```

而 `@deepseek-ai/dsh-system-prompt` 的 `interpolate()` 对未注册变量是**抛错**而不是原样保留：

```
unknown prompt variable "{{now}}" in section "…"; registered variables: provider, model
```

所以人设里写死时间会过期，写 `{{now}}` 会让整轮 prompt 组装失败。本插件补上这两个变量。

## 提供的变量

| 变量 | 取值示例 |
| --- | --- |
| `{{now}}` | `2026-11-01 星期日 13:05（Asia/Shanghai）` |
| `{{cwd}}` | 当前工作目录（顺带修好历史遗留的 `{{cwd}}` 地雷） |

值在**每次组装提示词时重新计算**，不是启动时快照。

## 配置

```yaml
- id: dsh-plugin-prompt-clock
  config:
    timeZone: Asia/Shanghai   # 默认值就是 Asia/Shanghai
```

## 安装

```bash
# 1) 作为依赖装进 profile（本地 tgz 或 npm 包名）
dsh plugin --profile web add file:/root/dsh-local-pkgs/dsh-plugin-prompt-clock-0.1.0.tgz
# 2) 把包名加进 profile 的 dsh.profile.bundles（cordis.patch.yml 由包自带，列进去即激活）
```

宿主重启后 `dsh --profile web --dump-config | grep prompt-clock` 能看到该 id，人设里的 `{{now}}` 才会解析成功。

## 接口

- `inject: ['systemPrompt']` —— 宿主没有 system-prompt 服务时不激活，不会连带其它插件失败。
- `apply(ctx, config)` —— 只注册变量，无副作用、无网络、无文件写入。
- 另导出 `stamp(timeZone, at?)` 便于测试固定时刻。

## 许可

MIT
