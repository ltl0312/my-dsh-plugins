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
| 可控参数 | 步数 / CFG / 质量档 / 超分 / 负向词 | 模型 / 画质档 × 画幅换算尺寸（长边 `1k` 1024、`2k` 2048、`4k` 3840、`8k` 7680） |
| 分辨率上限 | 真 4K（`2164×3848`） | 按型号：`2.6-*` 长边 3840（实测 9:16 · 4K → `2160×3840` 原样）、`2.5-*` 只认三档（超了被改成 `1254×1254`）、`8192` 长边 600s 超时 |
| 耗时 | 4K + 超分约 3–5 分钟 | 实测 1K 15–25s、4K 40–75s；超时 `apiTimeoutMs` 默认 180s |

面板第一行是引擎分段控件（本地 / API）。切到 API 时：ComfyUI 状态胶囊降级为「不可用」，
步数滑杆与强度选择被一行「尺寸按画幅自动计算」替代，模型下拉出现；切回本地时原位恢复。


**耗时与超时**：8K 方形（7680×7680）实测 123 秒，单张 PNG 51 MB、b64 后约 68 MB，下载本身就要一两分钟。
插件默认超时 600 秒（`apiTimeoutMs`），可在配置里调 10~900 秒。超时报「生图请求超时（N 秒）：图已开始回传但没下完」，
这类失败直接再点一次「生成」通常就能成功——耗时逼近超时线的档位建议先降到 4K。
### API 引擎怎么拿 4K / 8K

**先看型号，再看档位。** `gpt-image` 系列不是一个尺寸规格：`-2.5` 那一代（`gpt-image-2.5` / `gpt-image-2.5-flare` / `gpt-image-2.5-sunburst`）网关**只认三档** `1024x1024` / `1024x1536` / `1536x1024`，
给别的尺寸会被静默改成 `1254x1254`；`-2.6` 那一代原样接收任意尺寸（长边到 3840）。
插件按「长边取档 × 画幅比例，16 对齐」算请求尺寸（`1k` 1024 / `2k` 2048 / `4k` 3840 / `8k` 7680，超 `8192` 才截断），
然后按型号能力决定「原样发」还是「换型 / 降档」。

实测（读回 PNG 头里的真实宽高，2026-12-14 在路由内复测）：

| 模型 | 请求 | 实回 | 结论 |
|---|---|---|---|
| `gpt-image-2.6-flare` | `2160x3840`（9:16 · 4K） | `2160x3840` | 40 s，10.9 MB，**原样兑现** |
| `gpt-image-2.6-sunburst` | `3840x3840` | `3840x3840` | 58.5 s，17.53 MB |
| `gpt-image-2.6-sunburst` | `2048x2048` | `2048x2048` | 32.0 s，4.03 MB |
| `gpt-image-2` | `3840x2160` | `3840x2160` | 73.4 s，11.07 MB |
| `gpt-image-2.5-flare` | `2160x3840` | `1254x1254` | **比例被吃掉**，长边只有 1536 档 |
| `gpt-image-2.5-flare` | `1024x1536` | `1024x1536` | 三档内，正常 |
| `gpt-image-2.5-sunburst` | `8192x4608` | — | 600 s 超时（三档之外，先改尺寸也没用） |
| 任意 `gpt-image` | `1024x1024` | `1254x1254` | 上游把 1K 方图超分了 |

**所以插件默认做两件事，出图后再对一次账：**

1. **自动换型**（`apiAutoModelUpgrade`，默认 `true`）。选中的是 `-2.5` 那代、而请求尺寸超出三档时，
   后端自动换到同族 `-2.6`（`gpt-image-2.5-flare → gpt-image-2.6-flare`，`-sunburst` 同理），尺寸原样发。
   `/paint` 回包、job、`.meta.json` 三处都会写 `degraded.reason`，面板出一张提示卡并给「换 xxx」一键切模型。
2. **降档兜底**。没有同族可换、型号又是三档制时，才把尺寸压到合法档（比例尽量保住），同样记 `degraded`。

出图后还会用真实宽高算一次 `sizeFidelity`：完全一致 → 记 `matched`（该型号标 `free`）；
尺寸不同但比例对 → `ratio-kept`；比例偏差 >4% → `aspect-lost`，并把该型号锁成 `trio`（以后不再尝试大尺寸）。

两个坑（仍然成立）：

- **`1024x1024` 会被改写成 `1254x1254`**：要正方 1K 就选 2K（`2048x2048`）。
- **8K 只有 API 引擎给得起，而且只有愿意接的型号**：本机 6 GB 显存跑不动 7680 长边，本地引擎收到 8K 档直接 400。
  `gpt-image-2.5-*` 一律拒绝 8K；`2.6` 实测长边到 3840。

尺寸给到位之后，剩下的只有「细节」问题 —— 需要更高的清晰度时还有三条路：

1. **画布「放大」（已内置，秒级）**：卡片右键菜单或详情面板 →「放大 4K」/「放大 8K」/「放大 2×」。走浏览器 Canvas 渐进式 2× 重采样（`imageSmoothingQuality: 'high'`），末尾叠一道反锐化掩蔽（`out = 原图 + 0.55 × (原图 − 高斯模糊)`，超过 16.8MP 自动跳过），**不经过 ComfyUI、不调 API、不烧额度**，单张 2–6 秒，产物落盘为 `<prefix>_up_<时间戳>_<随机>.png` 并挂回画布右侧。这是插值：尺寸真实、边缘被锐化回来，但不产生新纹理。
2. **重绘放大（已内置，慢且花额度）**：右键菜单「重绘放大 4K（API 4 次）」/「重绘放大 8K（API 9 次）」，详情面板也有「重绘 4K / 重绘 8K」。把原图切成 2×2 或 3×3 瓦片，逐片经 `POST /api-edit` 转给 `/v1/images/edits` 让模型在原图上补细节，再在前端 canvas 拼接，接缝按 8% 羽化。实测单片 `1254x1254` 输入 → 31.6s、2.49MB 输出。代价：4 次 / 9 次调用、相邻瓦片可能有轻微风格差。
3. **本地 ComfyUI 超分（质量上限最高）**：把 API 出的 4K 图丢给本机 `4x-UltraSharp` 走 `ImageUpscaleWithModel`，是真 ESRGAN 推理。代价是显存与启动时间。

API 网关只用 OpenAI 兼容的图片接口，响应里的 `b64_json` 落盘成 PNG，随后照常写 `.meta.json` 侧车
（`engine` / `model` / `revisedPrompt` / `size` / `width` / `height` / `elapsedMs`）。

### 切换生图提供商 / 模型自动识别

面板的「提供商」下拉列的是 **DSH 自己的模型商配置**（`~/.dsh/profiles/*/cordis.patch.yml` 与 `~/.dsh/cordis.patch.yml` 的 `providers` 段），不是插件里另抄一份。

- 选中某个 provider 后，插件用它的 `baseURL` + `apiKeyEnv` 直连网关，模型白名单也换成该 provider 声明的清单。
- 点「提供商」下拉的瞬间会打一次 `GET {baseURL}/models`，按 `supported_endpoint_types` 里有没有 `image-generation` 自动筛出生图模型；网关不给这个字段时退回按 id 正则（`gpt-image|imagine|flux|dall-e|seedream|qwen-image|…`）匹配。
- 缺密钥的 provider 在下拉里显示「（缺 KEY）」且不可选；切换成功状态条会报「已从 X 发现 N 个生图模型（共 M 个模型）」。
- 模型项后缀「· 可 8K」/「· ≤2816」来自尺寸能力表；选中的模型撑不住 8K 档时，质量下拉的 8K 会置灰并显示「· 该模型不给 8K」。

### 尺寸能力表：为什么不调生成也能知道上限

网关**没有**尺寸元数据可用：`GET /v1/models` 只回 `id / object / created / owned_by / supported_endpoint_types`，`GET /v1/models/<id>` 直接 `model_not_found`。所以能力表是三层叠加：

1. **内置实测表**（`src/providers.ts` 的 `MODEL_CAP_SEEDS`，每条带 `sizeMode`）：`2.6-flare` / `2.6-sunburst` → 3840 长边、`free`（任意尺寸）；`gpt-image-2.5` / `2.5-flare` / `2.5-sunburst` → `trio`（只认 1024x1024 / 1024x1536 / 1536x1024）；`gpt-image-1` → `trio`；`gpt-image-2` / `grok-imagine-image` / `flux-3-image` → 未知，靠运行期学习。曾经记过的「2.5-sunburst 7680×4320 成功」是早批网关的行为，现已复测否掉，别再引用。
2. **运行期学习**：每次 API 出图成功，把「请求尺寸 → 实回尺寸」写进 `<outputDir>/.model-caps.json`（`{version:1, models:{<model>:{maxWidth,maxHeight,sizeMode,seen[≤8],updatedAt}}}`），相同模型取历史最大值；但 `sizeMode: 'trio'` 一旦学到就锁死，不会因为网关某次宽松就退回 `free`。
3. **未知模型**：显示「未知（未实测）」，允许请求但不承诺 8K。

要精确拿到某个陌生模型的上限，只有一条路：真跑一张并读回 PNG 头。最小成本做法是让提示词极短、尺寸取 256 长边（约 ¥0.0x/张），插件会在出图后自动记进上面的能力表。


### 接别的网关

```yml
tlcomfyui:
  apiBaseUrl: https://your-gateway/v1
  apiKeyEnv: MY_IMAGE_KEY
  apiModels: gpt-image-2.6-flare,gpt-image-2
  defaultApiModel: gpt-image-2.6-flare
```

密钥解析顺序：`apiKey`（明文，不推荐）→ `apiKeyEnv` 指定的环境变量 → `~/.dsh/.credentials.yaml` 同名键。
解析不到时 `/config` 的 `engines.api.available` 为 `false`，面板给出「未检测到 …API_KEY」并禁用生成。

### 实测：为什么「放大」看不出差别

同一张 1254×1254 的 API 出图做两种放大后逐像素对比（`docs/compare-upscale-100.png` 是中心 560px 的 100% 并排裁切）：

| 产物 | 平均梯度 | 拉普拉斯方差 | 与插值放大的像素差 |
|---|---|---|---|
| 纯插值 3840² | 3.65 | 7.6 | — |
| 重绘放大 4K（4 片 `/images/edits`） | 5.74 | 82.2 | 3.61 / 255 |

锐化生效了（梯度 +57%、高频 ×11），但内容没变：`/images/edits` 在这个供应商上接近恒等变换（整图差异 1.4%），细节没有被重新生成。继续加锐化只会加噪点。

所以「清晰度」和「尺寸」是两件事：

- **尺寸**由请求决定：API 4K / 8K 档直出，画布放大只用来补尺寸。
- **细节**由模型决定：1254² 的原图放到 3840² 不会长出新的毛发与文字。想要细节真的多出来，就用 4K / 8K 档重画（8K 每次约 70 s），或走本地 ESRGAN。
- 重绘放大（`/images/edits`）在这个供应商上接近恒等变换（整图差异 1.4%），只能提锐，不补细节。
- `grok-imagine-image` 单图封顶 4.46MP（`2816×1584` / `2048×2048`），**不是 8K 路线**；`grok-imagine-image-pro` 实测不可用（`fetch failed`），`flux-3-image` / `flux-3-image-klein` 一律 400。

## 画布功能

- **无限画布**：拖拽平移、滚轮缩放、框选多选、网格排布、适配全部（`0`）、`1` 100%。
- **生成**：提示词（`Ctrl/⌘+Enter` 直接出图）、画幅、质量档、模型、强度；任务卡实时进度，失败给 `[code] message` 并把「重试」留给再点一次生成。
- **软删除 + 撤销**：卡片/详情/右键菜单的删除都是一次点击 → 文件移到 `output/.trash/<uuid>`，底部撤销条 6 秒倒计时（`Ctrl/⌘+Z` 或点「撤销」），30 天内可恢复（`/trash/purge` 清理）。`Delete` 只把图从画布上移开，文件仍在磁盘。
- **回收站**：`GET /trash` 列出侧车信息（`id` / `file` / `deletedAt`），`POST /restore` 按原坐标回填。
- **放大**：卡片菜单/详情面板一键「放大 4K / 8K / 2×」，本地 Canvas 重采样 + 反锐化后落盘并挂回画布（`POST /save-image`），不占用 GPU 也不调 API。
- **重绘放大**：同一菜单里的「重绘 4K / 重绘 8K」，瓦片走 `/images/edits` 真补细节后拼接（`POST /api-edit` + `POST /save-image`），慢但细节是真的。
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

## 会话内生图（输入框里的「生图」开关）

同一个 client.js 还往宿主的两个 slot 里挂了东西，所以画布和会话共用一套后端：

| slot | 内容 | 行为 |
| --- | --- | --- |
| `conversation.composer.dock` | `生图` pill（开关） | 打开后自动取输入框里的提示词，调 `/optimize` 生成正向+反向提示词并回填；再点关闭则收起设置 |
| `conversation.input.dock` | 结果卡片（全宽） | 比例 / 质量 / 模型 / 正向 / 反向 / 生成进度 / 成图，成图后可直接「按这句继续改」 |

- 比例下拉：`1:1 4:3 3:4 16:9 9:16 3:2 2:3 21:9`，外加「自定义 W:H」；质量档 `1k 2k 4k 8k`（8K 仅 API，且模型要支持）。
- 模型下拉直接列 `/config` 里的 `engines.api.providers[].models`（宿主里配好的生图模型），右边标 `可 8K` / `≤2816`。
- 「继续改」= `POST /img2img`，把上一张成图当底图、只带新提示词重画，新图落到画布并接在结果卡里，可以一直迭代。
- 结果展示位置：卡片在**输入框上方**（composer 区域），不在对话气泡里 —— 对话节点由服务端投影生成，客户端插件无法凭空插入一条 chat 节点。

## 图生图 / 在原图上改（画布侧）

- 卡片右键 → 「按提示词改图…」，或右侧详情面板底部的输入框 + 「按提示词改图」按钮（Ctrl/⌘+Enter 直接提交）。
- 走的是 `POST /tlcomfyui-canvas/img2img`：`source` 只接受输出目录里的文件名（做了 `basename` 全等校验，防路径穿越），或 `image` 传 dataURL（≤ 40 MB）。
- 8K 大图会超过请求体上限，此时用 `source` 而不是 dataURL。


## HTTP 端点

前缀 `/tlcomfyui-canvas`：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/config` | 画幅表、质量档、`engines.local` 与 `engines.api`（`available` / `models` / `sizes` / `modelCaps` / 并发 / `hint`） |
| GET | `/gallery` | 产物清单（跳过 `.trash`） |
| GET | `/file/<name>` | 原图，`?download=1` 走附件下载 |
| GET | `/trash` | 回收站条目 |
| GET | `/job?id=` | 任务状态（`queued` / `running` / `done` / `failed`，含 `engine` / `apiModel` / `size`） |
| GET | `/comfyui` | ComfyUI 进程状态 |
| POST | `/paint` | `{prompt, engine, aspectRatio, quality, negativePrompt, apiModel, size, seed, strength, source}` |
| POST | `/delete` | `{file}` 或 `{files}`，`soft:true` 进回收站 |
| POST | `/restore` | `{ids}` 从回收站还原 |
| POST | `/trash/purge` | `{olderThanDays}`（默认 30） |
| POST | `/save-image` | `{data: dataURL, source?, label?, scale?}`，放大/重绘产物落盘（PNG，上限 96MB） |
| POST | `/api-edit` | `{image: dataURL, prompt, size?, model?}`，单张瓦片转 `/images/edits` 重绘，只回 `data` 不落盘（一次一片，串行） |
| POST | `/mask` | 蒙版重绘的 dataURL（PNG） |
| POST | `/optimize` | 用宿主 LLM 优化提示词 |
| POST | `/comfyui/start` · `/comfyui/stop` | 手动拉起 / 关闭本机 ComfyUI |

## 配置项

ComfyUI 侧：`baseUrl` `outputDir` `defaultAspectRatio` `defaultQuality` `megapixels` `maxMegapixels`
`steps` `cfg` `samplerName` `scheduler` `upscale` `upscaleModel` `unetName` `clipName` `vaeName`
`filenamePrefix` `comfyInstallPath` `autoStartComfy` `stopComfyOnExit` `comfyExtraArgs` `timeoutMs` `pollMs`

API 侧：`apiBaseUrl` `apiKeyEnv` `apiKey` `apiModels` `defaultApiModel` `apiTimeoutMs` `apiAutoModelUpgrade`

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
