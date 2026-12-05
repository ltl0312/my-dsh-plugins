# dsh-plugin-tlcomfyui

把 **本地 ComfyUI** 与 **任意 OpenAI 兼容的生图 API** 一起接成 DSH 的生图能力，
并配一块可无限扩展的画布面板管理产物。

- 工具：`tlcomfyui_paint`（agent 侧调用，参数同画布派生的 `/paint`）
- 面板：`/tlcomfyui-canvas`（DSH 右栏 / 独立窗口的无限画布）
- 双引擎：`comfy`（本机 Qwen-Image 2.1 GGUF + 4x-UltraSharp）与 `api`（`/v1/images/generations`，实测对 `gpt-image-*` 系列可用）

## 安装

```powershell
dsh plugin --profile <profile> add dsh-plugin-tlcomfyui
```

包是 bundle 形态（`dsh.bundle.patch` 指向包内 `cordis.patch.yml`），装进 profile 即自动激活，
不需要手写挂载条目。桌面 profile（`desktop`）由 Electron 应用独占，请在应用内安装。

## 两个引擎

| | `comfy`（本机） | `api`（远端） |
|---|---|---|
| 出图 | 本机 ComfyUI + 你的工作流 | `POST {apiBaseUrl}/images/generations` |
| 需要 | ComfyUI 在跑（`autoStartComfy` 可自动拉起） | 密钥（`apiKeyEnv` 指向的环境变量，或 `~/.dsh/.credentials.yaml` 同名键，或明文 `apiKey`） |
| 并发 | 1（显存只能跑一张） | 3（`MAX_CONCURRENT_API_JOBS`） |
| 可控参数 | 步数 / CFG / 质量档 / 超分 / 负向词 | 模型 / 画质档 × 画幅换算尺寸（`1k` 短边 1024、`2k` 1440、`4k` 2160，再夹到网关面积上限） |
| 分辨率上限 | 真 4K（`2164×3848`） | **约 1.57MP**（`1254×1254` / `1671×941`），网关把每张图的总像素封顶，与请求尺寸无关 |
| 耗时 | 4K + 超分约 3–5 分钟 | 实测 15–25 秒，超时 `apiTimeoutMs` 默认 180s |

面板第一行是引擎分段控件（本地 / API）。切到 API 时：ComfyUI 状态胶囊降级为「不可用」，
步数滑杆与强度选择被一行「尺寸按画幅自动计算」替代，模型下拉出现；切回本地时原位恢复。

> 关于「API 没有 4K」：该网关（`media.a6api.net`）把单图总像素恒定在约 1.57MP —— 请求 `2160x2160` 回来 `1254x1254`，请求 `1024x1024` 反而被放大到 `1254x1254`，`1536x1024` 才原样返回。插件因此把请求尺寸夹到上限并在面板上标「网关限 W×H」，需要真 4K / 超分请切回本地 ComfyUI 引擎。

API 网关只用 OpenAI 兼容的图片接口，响应里的 `b64_json` 落盘成 PNG，随后照常写 `.meta.json` 侧车
（`engine` / `model` / `revisedPrompt` / `size` / `width` / `height` / `elapsedMs`）。

### 接别的网关

```yml
tlcomfyui:
  apiBaseUrl: https://your-gateway/v1
  apiKeyEnv: MY_IMAGE_KEY
  apiModels: gpt-image-2.5-flare,gpt-image-2
  defaultApiModel: gpt-image-2.5-flare
```

密钥解析顺序：`apiKey`（明文，不推荐）→ `apiKeyEnv` 指定的环境变量 → `~/.dsh/.credentials.yaml` 同名键。
解析不到时 `/config` 的 `engines.api.available` 为 `false`，面板给出「未检测到 …API_KEY」并禁用生成。

## 画布功能

- **无限画布**：拖拽平移、滚轮缩放、框选多选、网格排布、适配全部（`0`）、`1` 100%。
- **生成**：提示词（`Ctrl/⌘+Enter` 直接出图）、画幅、质量档、模型、强度；任务卡实时进度，失败给 `[code] message` 并把「重试」留给再点一次生成。
- **软删除 + 撤销**：卡片/详情/右键菜单的删除都是一次点击 → 文件移到 `output/.trash/<uuid>`，底部撤销条 6 秒倒计时（`Ctrl/⌘+Z` 或点「撤销」），30 天内可恢复（`/trash/purge` 清理）。`Delete` 只把图从画布上移开，文件仍在磁盘。
- **回收站**：`GET /trash` 列出侧车信息（`id` / `file` / `deletedAt`），`POST /restore` 按原坐标回填。
- **布局存档**：右键画布 →「导出布局 JSON」（`Ctrl/⌘+S`）写出 `canvas-layout-YYYYMMDD-HHmm.json`（`version:1`，只含节点坐标与视图），「导入布局 JSON…」按文件名回填，缺失的图跳过并报数量。
- **空态 / 可访问性**：空画布与筛选无结果各有引导文案；状态条 `role="status" aria-live="polite"`；画幅/质量/模型下拉带可见 label；全站 `:focus-visible` 焦点环。

### 快捷键

| 键 | 行为 |
|---|---|
| `Ctrl/⌘ + Enter` | 用当前提示词生成 |
| `Delete` / `Backspace` | 把选中的图从画布上移开（不删文件） |
| `Shift + Delete` | 软删除选中项（可撤销） |
| `Ctrl/⌘ + Z` | 撤销上一次软删除 |
| `Ctrl/⌘ + S` | 导出布局 JSON |
| `Ctrl/⌘ + A` | 全选 |
| `0` / `1` | 适配全部 / 100% |
| `Esc` | 取消选择 / 关掉菜单 |

## HTTP 端点

前缀 `/tlcomfyui-canvas`：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/config` | 画幅表、质量档、`engines.local` 与 `engines.api`（`available` / `models` / `sizes` / 并发 / `hint`） |
| GET | `/gallery` | 产物清单（跳过 `.trash`） |
| GET | `/file/<name>` | 原图，`?download=1` 走附件下载 |
| GET | `/trash` | 回收站条目 |
| GET | `/job?id=` | 任务状态（`queued` / `running` / `done` / `failed`，含 `engine` / `apiModel` / `size`） |
| GET | `/comfyui` | ComfyUI 进程状态 |
| POST | `/paint` | `{prompt, engine, aspectRatio, quality, negativePrompt, apiModel, size, seed, strength, source}` |
| POST | `/delete` | `{file}` 或 `{files}`，`soft:true` 进回收站 |
| POST | `/restore` | `{ids}` 从回收站还原 |
| POST | `/trash/purge` | `{olderThanDays}`（默认 30） |
| POST | `/mask` | 蒙版重绘的 dataURL（PNG） |
| POST | `/optimize` | 用宿主 LLM 优化提示词 |
| POST | `/comfyui/start` · `/comfyui/stop` | 手动拉起 / 关闭本机 ComfyUI |

## 配置项

ComfyUI 侧：`baseUrl` `outputDir` `defaultAspectRatio` `defaultQuality` `megapixels` `maxMegapixels`
`steps` `cfg` `samplerName` `scheduler` `upscale` `upscaleModel` `unetName` `clipName` `vaeName`
`filenamePrefix` `comfyInstallPath` `autoStartComfy` `stopComfyOnExit` `comfyExtraArgs` `timeoutMs` `pollMs`

API 侧：`apiBaseUrl` `apiKeyEnv` `apiKey` `apiModels` `defaultApiModel` `apiTimeoutMs`

通用：`defaultNegative` `optimizeProvider` `optimizeModel`

## 开发

```bash
pnpm --filter dsh-plugin-tlcomfyui typecheck   # tsc --noEmit
pnpm --filter dsh-plugin-tlcomfyui test        # vitest run
pnpm --filter dsh-plugin-tlcomfyui build       # tsup → dist/index.js + index.cjs + d.ts
```

`client.js` 是面板前端，手写、无构建步骤，字段随 `/config` 走；改完用 `node --check client.js` 先过语法。

## 已知边界

- ComfyUI 通道一次只能跑一张（显存），API 通道 3 张；两者计数独立，`/config` 分别给 `running` 与 `maxConcurrent`。
- 画布节点布局默认存 `localStorage`（`tlcomfyui-canvas.v1`），导出 JSON 是跨机器搬运的唯一途径。
- API 通道不支持 seed / 步数 / CFG / 蒙版强度：给了也会被忽略，面板上对应控件被替换而非隐藏成谜。
- 回收站按文件名还原；同名冲突会加 `-restored-<时间戳>` 后缀，不会覆盖已有文件。
