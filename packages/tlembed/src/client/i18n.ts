// packages/tlembed/src/client/i18n.ts
//
// 面板文案。key 一旦发布就不要改名（locale 是按 key 取值的），新增只用新 key。

export const zh: Record<string, string> = {
  nav: '本地嵌入后端',
  title: '本地嵌入后端（tlembed）',
  subtitle:
    '把 bge 中文嵌入模型以 OpenAI 兼容接口暴露在本机回环地址上：POST /v1/embeddings。调用方 dsh-prime-memory 用它生成记忆向量，索引与重嵌由调用方自己管理。',
  loading: '正在读取设置…',
  load_failed: '读取设置失败：{reason}',
  namespace_missing: '没有找到本插件的设置命名空间（{ns}），宿主可能没有加载 tlembed。',
  readonly: '当前配置文档是只读的，面板改不了。',
  save: '保存',
  saving: '保存中…',
  reset: '恢复默认值',
  saved: '已保存。端口、模型或路径类改动会在宿主重新加载本插件后生效。',
  conflict: '设置已被别处修改，已重新读取，请再保存一次。',
  invalid: '「{field}」不是有效数字或超出允许范围，未保存。',
  unchanged: '没有改动。',
  status_title: '运行状态',
  status_hint:
    '这一页只改配置；端口是否真的在监听、侧车是否就绪、模型与维度是多少，用 tlembed_status 工具查询（restart=true 重启侧车并重试监听，probe=true 走一次真实 HTTP 嵌入自检）。',
  status_prime_hint:
    '调用方 dsh-prime-memory 的 embedding 配置：baseUrl=http://127.0.0.1:<端口>/v1（默认端口 17890），model 用 bge 模型身份（默认 bge-small-zh-v1.5），dimensions 与模型输出维度一致（默认 512），无需 apiKey。这些是调用方的配置键，不在本页修改。',
  field_enabled: '启用插件',
  field_enabled_hint: '关掉后不监听本地嵌入端口，也不启动侧车。',
  field_port: '监听端口',
  field_port_hint: '只绑定 127.0.0.1。默认 17890，范围 1–65535；端口被占用时状态会显示监听失败原因，宿主不会崩溃。',
  field_autoStart: '随宿主预热侧车',
  field_autoStart_hint: '打开时宿主启动后就在后台加载模型；关闭则延迟到第一个嵌入请求到达时再拉起。',
  field_modelDir: '模型目录',
  field_modelDir_hint: '留空使用默认的 bge-small-zh-v1.5 模型目录；目录里需要有 model.onnx、tokenizer.json 与 manifest.json。',
  field_pythonPath: 'Python 解释器',
  field_pythonPath_hint: '留空使用 PATH 里的 python；需要已安装 onnxruntime、numpy 与 tokenizers。',
  field_sidecarScript: '侧车脚本路径',
  field_sidecarScript_hint: '留空使用插件包内的 sidecar/server.py；一般不需要修改。',
  field_idleTimeoutSec: '空闲退出秒数',
  field_idleTimeoutSec_hint: '侧车闲置这么久后自己退出，把内存还回去；下一个嵌入请求到达时按需拉起。范围 30–86400，默认 600。',
  field_threads: 'ONNX 线程数',
  field_threads_hint: '越小越省 CPU，越大单条越快。范围 1–8，默认 2。',
  field_maxRestarts: '崩溃重启上限',
  field_maxRestarts_hint: '连续崩溃超过这个次数后停在失败状态，不再自动重试（可用 tlembed_status restart=true 显式重启）。范围 0–10，默认 2。',
  default_prefix: '默认',
}

export const en: Record<string, string> = {
  nav: 'Local embedding backend',
  title: 'Local embedding backend (tlembed)',
  subtitle:
    'Serves a Chinese bge embedding model over an OpenAI-compatible endpoint on the loopback interface: POST /v1/embeddings. dsh-prime-memory calls it to embed memories and owns its own index and re-embedding.',
  loading: 'Loading settings…',
  load_failed: 'Failed to load settings: {reason}',
  namespace_missing: 'Settings namespace {ns} not found; the host may not have loaded tlembed.',
  readonly: 'The config document is read-only; the panel cannot change it.',
  save: 'Save',
  saving: 'Saving…',
  reset: 'Restore defaults',
  saved: 'Saved. Port, model or path changes take effect when the host reloads this plugin.',
  conflict: 'Settings changed elsewhere; reloaded, please save again.',
  invalid: '"{field}" is not a valid number or is out of range; nothing was saved.',
  unchanged: 'Nothing changed.',
  status_title: 'Runtime',
  status_hint:
    'This page only edits config. Whether the port is actually listening, whether the sidecar is ready and which model and dimensions are served are reported by the tlembed_status tool (restart=true restarts the sidecar and retries the listener; probe=true runs one real HTTP embedding self-check).',
  status_prime_hint:
    'dsh-prime-memory embedding config: baseUrl=http://127.0.0.1:<port>/v1 (default port 17890), model uses the bge model identity (default bge-small-zh-v1.5), dimensions matches the model output size (default 512), no apiKey needed. Those keys belong to the caller and are not edited here.',
  field_enabled: 'Enable plugin',
  field_enabled_hint: 'Off means no local embedding port is opened and no sidecar is started.',
  field_port: 'Listen port',
  field_port_hint: 'Binds 127.0.0.1 only. Default 17890, range 1–65535. A busy port is reported in status as a listen failure; the host keeps running.',
  field_autoStart: 'Warm up sidecar with the host',
  field_autoStart_hint: 'On loads the model in the background after startup; off defers loading until the first embedding request.',
  field_modelDir: 'Model directory',
  field_modelDir_hint: 'Empty uses the default bge-small-zh-v1.5 model directory; it needs model.onnx, tokenizer.json and manifest.json.',
  field_pythonPath: 'Python interpreter',
  field_pythonPath_hint: 'Empty uses python from PATH; onnxruntime, numpy and tokenizers must be installed.',
  field_sidecarScript: 'Sidecar script path',
  field_sidecarScript_hint: 'Empty uses sidecar/server.py inside this package; normally no change is needed.',
  field_idleTimeoutSec: 'Idle exit seconds',
  field_idleTimeoutSec_hint: 'The sidecar exits after this much idle time to release memory and is respawned by the next embedding request. Range 30–86400, default 600.',
  field_threads: 'ONNX threads',
  field_threads_hint: 'Lower saves CPU, higher is faster per call. Range 1–8, default 2.',
  field_maxRestarts: 'Crash restart limit',
  field_maxRestarts_hint: 'After this many consecutive crashes the sidecar stays failed and stops retrying (use tlembed_status restart=true to restart explicitly). Range 0–10, default 2.',
  default_prefix: 'default',
}

export const DICTIONARIES: Record<string, Record<string, string>> = { zh, en }

/** 极简模板替换：{name} → vars.name。缺值时保留原样，方便一眼看出漏了哪个 key。 */
export function format(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => vars[key] ?? match)
}
