# dsh-plugin-tlembed

`dsh-prime-memory` 的本地 OpenAI 兼容嵌入后端：一个只监听回环地址的 Node HTTP 服务，背后是运行 `bge-small-zh-v1.5`（ONNX int8，512 维）的 Python 侧车进程。

本包只做嵌入推理；文档切分、向量索引、重嵌、召回与分数排序全部由调用方 `dsh-prime-memory` 自己负责。

## 架构

```
dsh-prime-memory
      │  POST http://127.0.0.1:17890/v1/embeddings
      │  { model, input: string[], dimensions?: 512 }
      ▼
src/http-server.ts   EmbeddingHttpServer（协议校验 / 限流限额 / 错误码 / keep-alive 清理）
      │  backend.embed(texts): Promise<Float32Array[]>
      ▼
src/provider.ts      SidecarProvider（模型身份 / 维度核对 / 状态映射）
      │  HTTP + x-token（随机回环端口，仅进程内可见）
      ▼
src/sidecar.ts       Sidecar（spawn / 握手 / 健康检查 / 空闲退出 / 崩溃重启上限）
      │  sidecar/server.py（Python，onnxruntime + tokenizers）
      ▼
sidecar/embedder.py  模型加载与批量推理，输出归一化向量
```

- Node 侧零第三方运行时依赖（只用 `node:http` / `node:child_process` 等内置模块）。
- Python 侧车只绑 `127.0.0.1` 的随机端口，并在 token 文件里放一次性随机口令；该内部协议不对外暴露。
- 本包不写任何其他插件的全局状态，也不读取其他插件的数据文件。

## 对外 HTTP 协议

基础地址：`http://127.0.0.1:<port>/v1`（`port` 默认 `17890`）。

### `POST /v1/embeddings`

请求头：`Content-Type: application/json`。不需要 `Authorization`；即使带了也不会校验。

请求体：

```json
{
  "model": "bge-small-zh-v1.5",
  "input": ["第一段文本", "第二段文本"],
  "dimensions": 512,
  "encoding_format": "float"
}
```

| 字段 | 要求 |
| --- | --- |
| `model` | 必填字符串。必须等于本机模型身份（`manifest.json` 的 `model_id`，缺失时回落目录名；默认模型为 `bge-small-zh-v1.5`），否则返回 `404 model_not_found`。 |
| `input` | 必填。字符串或非空字符串数组（数组不能含空串或非字符串）；单条也建议传数组。上限 2048 条、单条 100000 字符。 |
| `dimensions` | 可省略。若给出必须是正整数且等于本机模型实际维度（默认 `512`），不支持服务端截断/降维。 |
| `encoding_format` | 可省略；只支持 `float`（`base64` 返回 `400 unsupported_encoding_format`）。 |

其他未列出的字段被忽略。请求体上限 16 MiB；`Content-Type` 不是 JSON 返回 `415`。

成功响应 `200`：

```json
{
  "object": "list",
  "model": "bge-small-zh-v1.5",
  "data": [
    { "object": "embedding", "index": 0, "embedding": [0.0123, -0.0456, "... 共 512 个数 ..."] },
    { "object": "embedding", "index": 1, "embedding": ["..."] }
  ]
}
```

- `data.length` 等于输入条数，`index` 与输入顺序一致，每条向量长度等于模型维度。
- 向量由侧车做 L2 归一化后原样转为 JSON 浮点数组；调用方仍可按自身约定再归一化。

错误响应（OpenAI 风格）：

```json
{ "error": { "message": "…", "type": "invalid_request_error", "param": "input", "code": "invalid_type" } }
```

| 状态码 | 典型 `code` | 场景 |
| --- | --- | --- |
| `400` | `invalid_json` / `invalid_request` / `invalid_type` / `model_required` / `invalid_input` / `too_many_inputs` / `input_too_long` / `invalid_dimensions` / `dimensions_mismatch` / `unsupported_encoding_format` | 请求格式、取值或维度不符 |
| `403` | `forbidden_host` | `Host` 头不是回环主机名（防 DNS rebinding） |
| `404` | `not_found` / `model_not_found` | 路径不存在，或 `model` 与本机模型身份不一致 |
| `405` | `method_not_allowed` | 方法不符（响应带 `Allow`） |
| `413` | `payload_too_large` | 请求体超过 16 MiB（含 chunked 传输） |
| `415` | `unsupported_media_type` | `Content-Type` 不是 `application/json` |
| `503` | `backend_unavailable` | 侧车未就绪、已降级/失败或推理进程不可用；细节在 `tlembed_status` |
| `502` | `backend_invalid_response` | 侧车返回了维度不符或非有限数值 |

### `GET /health`

```json
{ "status": "ok", "model": "bge-small-zh-v1.5", "dim": 512, "embeddings": "/v1/embeddings" }
```

只表示 HTTP 服务在监听，不代替侧车状态；侧车、重启次数、监听失败原因请看 `tlembed_status` 工具或 `/api/plugins/tlembed/status`。

## 配置

配置由插件的 `Config`（Schemastery）声明，全部字段 `volatile: true`，在宿主设置页可热改；端口、模型目录等需要重启插件条目才完全生效。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。关闭后不监听端口、不拉起侧车，状态工具明确提示未启用。 |
| `port` | `17890` | HTTP 监听端口，1–65535；只绑 `127.0.0.1`，不可配置成 `0.0.0.0`。 |
| `pythonPath` | `python` | Python 解释器，可填绝对路径指定虚拟环境。 |
| `modelDir` | 空（回落 `C:\Models\bge-small-zh-v1.5`） | 模型目录，需含 `model.onnx`、`tokenizer.json`，可选 `manifest.json`。 |
| `sidecarScript` | 空（使用包内 `sidecar/server.py`） | 侧车脚本覆盖路径。 |
| `idleTimeoutSec` | `600` | 侧车空闲自动退出秒数；下次嵌入请求到达时按需拉起。 |
| `threads` | `2` | onnxruntime intra-op 线程数。 |
| `maxRestarts` | `2` | 侧车连续崩溃后的最大自动重启次数，超过后停在 `degraded` 并在状态里报错，不拖垮宿主。 |
| `autoStart` | `true` | 插件激活时后台预热侧车；关闭后首个嵌入请求到达时懒启动。 |

旧版配置里残留的召回参数（模式、topK、阈值、重建请求等）不会再被声明、读取或展示。Schemastery 对对象未知键是透传保留而不是拒绝，因此它们会原样留在宿主配置存储里，不影响启动；从设置页保存时客户端只提交当前字段。

监听失败（如端口被占用 `EADDRINUSE`、权限 `EACCES`）不会抛到宿主：HTTP 状态记为 `failed` 并保留 `lastError`，`tlembed_status` 可见；修复冲突后调用状态工具 `restart=true` 或重启插件条目即可重新监听。

## 接入 dsh-prime-memory

`dsh-prime-memory` 0.32.x 只支持远程 OpenAI 兼容嵌入端点（`POST {baseUrl}/embeddings`，请求体 `{model, input: string[]}`，无 `Authorization` 也可），没有第三方 provider 注册点。把它的嵌入来源指向本服务即可，索引和重嵌由它自己管理。

部署配置（`dsh-memory` / `dsh-prime-memory` 的静态 config）示例：

```yaml
embedding:
  enabled: true
  baseUrl: http://127.0.0.1:17890/v1
  apiKey: ""
  model: bge-small-zh-v1.5
  dimensions: 512
```

运行时覆盖（设置 UI 编辑的 `live` 字段，非空时替代上面的部署值；通常只填前四项，维度用 `embedRemoteDimensions`）：

```yaml
live:
  embedRemoteBaseURL: http://127.0.0.1:17890/v1
  embedRemoteApiKey: ""
  embedRemoteModel: bge-small-zh-v1.5
  embedRemoteDimensions: 512
```

注意事项：

- `model` 必须与 `tlembed_status` 显示的模型身份一致（默认 `bge-small-zh-v1.5`，以模型目录 `manifest.json` 的 `model_id` 为准）。
- `dimensions` 必须与模型实际维度一致（默认 `512`）；改了模型或维度后由 prime-memory 自己触发重嵌，本包不保存索引也不接受重建请求。
- 本机调用无需 `apiKey`；它留空即可。
- 先确认 `tlembed_status` 显示 HTTP 正在监听、侧车 `ready`，再让 prime-memory 发请求；`probe=true` 会真实发一次嵌入自检。

## 工具

| 工具 | 作用 |
| --- | --- |
| `tlembed_status` | 查看开关、HTTP 状态（监听中/失败及原因）、OpenAI `baseUrl`、健康检查 URL、模型与维度、侧车状态/pid/重启次数/最近嵌入耗时/累计请求与失败数，以及 prime-memory 应填的 `embedding.baseUrl`、`embedding.model`、`embedding.dimensions`（或 `live.embedRemote*`）提示。 |
| `tlembed_status { restart: true }` | 强制重启侧车并重试 HTTP 监听（例如端口冲突解除后）；返回重启前后状态。 |
| `tlembed_status { probe: true }` | 对本地 `/v1/embeddings` 真发一条小请求，验证 HTTP → provider → 侧车全链路与向量维度；失败时报出实际原因。 |

## 生命周期

1. 插件启用时解析配置、读取模型 manifest 得到 `modelId` / `dim`，创建 `Sidecar`、`SidecarProvider` 与 `EmbeddingHttpServer`，并启动 HTTP 监听（失败只记录状态）。
2. `autoStart: true` 时后台预热侧车；未预热或侧车空闲退出后，首个嵌入请求由 provider 自动拉起侧车。侧车启动失败（模型缺失等）时嵌入返回 `503`，状态保留 `missing-model` / `failed` / `degraded`。
3. 侧车异常退出按 `maxRestarts` 自动重启；空闲退出（exit 0）记为 `stopped`，下次请求重新拉起。
4. 插件停止/销毁时先关闭 HTTP 服务（停止接收、销毁 keep-alive 连接、等待在途请求收尾），再停止侧车子进程；重复 dispose 幂等。

## 开发与验证

仓库只用 pnpm：

```bash
pnpm --filter dsh-plugin-tlembed test
pnpm --filter dsh-plugin-tlembed typecheck
pnpm --filter dsh-plugin-tlembed build
```

`build` 同时产出 `dist/`（tsup：ESM + CJS + d.ts）与 `web/client.js`（宿主设置页客户端 bundle）；改 `src/` 或 `src/client/` 后必须重新 build。

测试不依赖本机 onnxruntime/模型权重：`tests/fixtures/fake-sidecar.mjs` 用 Node 冒充 Python 侧车，覆盖握手、崩溃重启、空闲退出、token 校验。`tests/http-server.spec.ts` 覆盖协议/校验/限额/错误码/端口冲突/关闭清理；`tests/provider-http.spec.ts` 走通 HTTP → SidecarProvider → 真实侧车子进程的批量嵌入；`tests/tools.spec.ts`、`tests/config.spec.ts`、`tests/client-model.spec.ts`、`tests/client-bundle.spec.ts` 覆盖状态工具、配置兼容与客户端，`tests/sidecar.spec.ts` 与 `tests/provider.spec.ts` 覆盖进程生命周期与模型身份解析。

## 目录

```
src/index.ts            插件入口：配置解析、组件装配、生命周期、工具注册
src/http-server.ts      OpenAI 兼容 HTTP 服务（仅回环）
src/provider.ts         模型 manifest 身份解析 + Sidecar 到 EmbeddingProvider 的适配
src/sidecar.ts          Python 侧车进程管理
src/tools.ts            tlembed_status 工具与 /api/plugins/tlembed/status 投影
src/config.ts           Schemastery 配置 schema、默认值与运行期读取
src/client/             宿主设置页（React，构建为 web/client.js）
sidecar/server.py       侧车 HTTP 入口（/health、/embed，x-token）
sidecar/embedder.py     ONNX 推理与中文分词
tests/                  Vitest 测试与 fake-sidecar fixture
```
