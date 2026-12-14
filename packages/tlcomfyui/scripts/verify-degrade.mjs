// packages/tlcomfyui/scripts/verify-degrade.mjs
//
// 尺寸对账的端到端验证（会真花一次 API 生图，约 60~90 秒）：
//   选中 gpt-image-2.5-flare（网关只认三档）+ 9:16 + 4K
//   → 期望后端自动换到 gpt-image-2.6-flare，真出 2160×3840，
//     并在 /paint 响应、job、meta.json 三处都带上 degraded 说明。
//
// 用法：pnpm --filter dsh-plugin-tlcomfyui build && node scripts/verify-degrade.mjs
//
// 不起浏览器、不碰 ComfyUI：只装配画布路由，用假的 IncomingMessage/ServerResponse 打处理器。

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { registerCanvasRoutes, resolveConfig, CANVAS_ROUTE } from '../dist/index.js'

const routes = new Map()
const fakeWebServer = {
  register(spec) {
    const key = spec.kind + ' ' + spec.path
    routes.set(key, spec)
    return () => routes.delete(key)
  },
}

const fakeComfy = {
  snapshot: () => ({ phase: 'stopped', progress: 0, detail: 'verify', pid: null, since: null, error: null, logPath: null, installPath: 'Z:\\fake', managed: false }),
  refresh: async () => fakeComfy.snapshot(),
  ensure: async () => fakeComfy.snapshot(),
  start: async () => fakeComfy.snapshot(),
  stop: async () => fakeComfy.snapshot(),
}

const config = resolveConfig({})
registerCanvasRoutes(fakeWebServer, {
  config: () => config,
  log: (message) => console.log('[log]', message),
  comfy: () => fakeComfy,
  autoStartComfy: () => false,
})

const resourceRoute = routes.get('prefix ' + CANVAS_ROUTE)
const paintRoute = routes.get('exact ' + CANVAS_ROUTE + '/paint')
if (!resourceRoute || !paintRoute) {
  console.error('FAIL: 路由没注册齐', [...routes.keys()])
  process.exit(1)
}

const call = (p, init) => resourceRoute.resource(new Request('http://127.0.0.1:1' + CANVAS_ROUTE + p, init))

function callPost(body, spec) {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? '' : JSON.stringify(body)
    const listeners = {}
    const request = {
      method: 'POST',
      on(event, handler) {
        listeners[event] = handler
        return request
      },
    }
    const chunks = []
    let status = 0
    const headers = {}
    const response = {
      writeHead(code, extra) {
        status = code
        Object.assign(headers, extra || {})
      },
      end(payload) {
        if (payload) chunks.push(Buffer.from(String(payload)))
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try {
          json = JSON.parse(text)
        } catch {
          /* 非 JSON 合法（/file） */
        }
        resolve({ status, headers, text, json })
      },
    }
    Promise.resolve(spec.handler(request, response)).catch(reject)
    setTimeout(() => {
      if (raw.length > 0) listeners.data?.(Buffer.from(raw))
      listeners.end?.()
    }, 0)
  })
}

const failures = []
const check = (name, ok, extra) => {
  console.log(ok ? '  ok  ' : ' FAIL ', name, extra === undefined ? '' : extra)
  if (!ok) failures.push(name)
}

// 0) /config：模型带 sizeMode
const cfg = await (await call('/config')).json()
const providers = (cfg.engines && cfg.engines.api && cfg.engines.api.providers) || []
const gpt = providers.find((p) => p.id === 'gpt-image') || { models: [] }
const byId = Object.fromEntries(gpt.models.map((m) => [m.id, m]))
check('config: 2.5-flare 标 trio', byId['gpt-image-2.5-flare']?.sizeMode === 'trio', byId['gpt-image-2.5-flare']?.capText)
check('config: 2.6-flare 标 free', byId['gpt-image-2.6-flare']?.sizeMode === 'free', byId['gpt-image-2.6-flare']?.capText)
check('config: defaultModel 不再是 trio 型号', String(gpt.defaultModel || '') !== 'gpt-image-2.5-flare', gpt.defaultModel)

// 1) 真的发一次：用户选 2.5-flare + 9:16 + 4K
const started = Date.now()
const res = await callPost({
  prompt: 'a small paper lantern floating at dusk, warm rim light, minimal composition',
  aspectRatio: '9:16',
  quality: '4k',
  engine: 'api',
  provider: 'gpt-image',
  model: 'gpt-image-2.5-flare',
}, paintRoute)
const body = res.json || {}
check('POST /paint 200', res.status === 200, res.text.slice(0, 300))
check('已自动换型到 2.6-flare', body.model === 'gpt-image-2.6-flare', body.model)
check('记录原选型号', body.requestedModel === 'gpt-image-2.5-flare', body.requestedModel)
check('请求尺寸 = 2160x3840', body.size === '2160x3840', body.size)
check('带 degraded 说明', Boolean(body.degraded && body.degraded.reason), body.degraded && body.degraded.reason)
if (!body.id) {
  console.error('没有 job id，后续无法验证')
  process.exit(1)
}

// 2) 轮询 /job 直到 done
let job = null
for (let i = 0; i < 120; i += 1) {
  await new Promise((r) => setTimeout(r, 2000))
  const next = await (await call('/job?id=' + encodeURIComponent(body.id))).json()
  if (next.state === 'done' || next.state === 'failed') {
    job = next
    break
  }
  if (i % 5 === 0) console.log('  wait', next.state, next.progress ? Math.round(next.progress) + '%' : '', Math.round((Date.now() - started) / 1000) + 's')
}
check('任务完成', Boolean(job) && job.state === 'done', job && (job.error ? JSON.stringify(job.error) : job.state))
const result = (job && job.result) || {}
check('实际尺寸 2160x3840', result.width === 2160 && result.height === 3840, result.width + 'x' + result.height)
check('结果带 requestedSize/sentSize', result.requestedSize === '2160x3840' && result.sentSize === '2160x3840', result.requestedSize + ' → ' + result.sentSize)

// 3) meta.json 落盘内容
if (result.file) {
  const metaPath = path.join(config.outputDir, String(result.file).replace(/\.[a-z]+$/i, '.meta.json'))
  let meta = null
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf8'))
  } catch {
    /* 下面 check 会报 */
  }
  check('meta.json 可读', Boolean(meta), metaPath)
  check('meta.model = 2.6-flare', Boolean(meta) && meta.model === 'gpt-image-2.6-flare', meta && meta.model)
  check('meta 记录 requestedSize 2160x3840', Boolean(meta) && meta.requestedSize === '2160x3840', meta && meta.requestedSize)
  check('meta.degraded 有原因', Boolean(meta && meta.degraded && meta.degraded.reason), meta && meta.degraded && meta.degraded.reason)
  console.log('  file:', result.file, metaPath)
}

console.log(failures.length === 0 ? '\nALL OK' : '\nFAILED: ' + failures.join(' | '))
process.exit(failures.length === 0 ? 0 : 1)
