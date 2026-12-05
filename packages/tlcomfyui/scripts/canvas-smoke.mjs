// packages/tlcomfyui/scripts/canvas-smoke.mjs
//
// 画布端点的离线自检：不起浏览器、不碰 ComfyUI，只验证路由装配与端点形状。
//
//   node scripts/canvas-smoke.mjs            # 只读端点 + 参数校验
//   node scripts/canvas-smoke.mjs --paint    # 额外真跑一次生图（需要 ComfyUI 在 8188）
//
// 用法前提：先 pnpm --filter dsh-plugin-tlcomfyui build。
//
// 注意路由分成两条，跟宿主真实规则一致：
//   prefix <CANVAS_ROUTE>        → 资源路由，只收 GET/HEAD（宿主 RESOURCE_METHODS）
//   exact  <CANVAS_ROUTE>/paint  → 处理器路由，收 POST（拿原生 req/res）

import { registerCanvasRoutes, resolveConfig, CANVAS_ROUTE } from '../dist/index.js'

const args = process.argv.slice(2)
const withPaint = args.includes('--paint')

const routes = new Map()
const fakeWebServer = {
  register(spec) {
    const key = spec.kind + ' ' + spec.path
    routes.set(key, spec)
    return () => {
      routes.delete(key)
    }
  },
}

/** 假的进程监护：不起真进程，只验证端点形状与状态透传 */
let fakeComfyPhase = 'stopped'
const fakeComfy = {
  snapshot: () => ({
    phase: fakeComfyPhase,
    progress: fakeComfyPhase === 'starting' ? 0.4 : fakeComfyPhase === 'ready' ? 1 : 0,
    detail: 'smoke 假状态',
    pid: null,
    since: null,
    error: null,
    logPath: null,
    installPath: 'Z:\\fake',
    managed: false,
  }),
  refresh: async () => fakeComfy.snapshot(),
  ensure: async () => {
    fakeComfyPhase = 'ready'
    return fakeComfy.snapshot()
  },
  start: async () => {
    fakeComfyPhase = 'ready'
    return fakeComfy.snapshot()
  },
  stop: async () => {
    fakeComfyPhase = 'stopped'
    return fakeComfy.snapshot()
  },
}

const dispose = registerCanvasRoutes(fakeWebServer, {
  config: () => resolveConfig({}),
  log: (message) => console.log('[log]', message),
  comfy: () => fakeComfy,
  autoStartComfy: () => true,
})

const route = routes.get('prefix ' + CANVAS_ROUTE)
const paintRoute = routes.get('exact ' + CANVAS_ROUTE + '/paint')
const deleteRoute = routes.get('exact ' + CANVAS_ROUTE + '/delete')
const optimizeRoute = routes.get('exact ' + CANVAS_ROUTE + '/optimize')
const comfyStartRoute = routes.get('exact ' + CANVAS_ROUTE + '/comfyui/start')
const comfyStopRoute = routes.get('exact ' + CANVAS_ROUTE + '/comfyui/stop')
const maskRoute = routes.get('exact ' + CANVAS_ROUTE + '/mask')

if (
  !route ||
  !paintRoute ||
  !deleteRoute ||
  !optimizeRoute ||
  !comfyStartRoute ||
  !comfyStopRoute ||
  !maskRoute
) {
  console.error('FAIL: 路由没注册齐', [...routes.keys()])
  process.exit(1)
}
console.log('route:', route.kind, route.path, '==', CANVAS_ROUTE)
console.log('route:', paintRoute.kind, paintRoute.path, '(POST paint)')
console.log('route:', deleteRoute.kind, deleteRoute.path, '(POST delete)')
console.log('route:', optimizeRoute.kind, optimizeRoute.path, '(POST optimize)')
console.log('route:', comfyStartRoute.kind, comfyStartRoute.path, '(POST comfyui/start)')
console.log('route:', comfyStopRoute.kind, comfyStopRoute.path, '(POST comfyui/stop)')

const call = (path, init) => route.resource(new Request('http://127.0.0.1:1' + CANVAS_ROUTE + path, init))

/** 用假的 IncomingMessage / ServerResponse 直接打处理器路由 */
function callPost(body, target, method) {
  const spec = target || paintRoute
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? '' : JSON.stringify(body)
    const listeners = {}
    const request = {
      method: method || 'POST',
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
          /* 非 JSON 回包在 /file 上合法，这里只记录 */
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

// 1) /config
const configResponse = await call('/config')
const config = await configResponse.json()
check('GET /config 200', configResponse.status === 200)
check('config.ratios 有 8 档', config.ratios && Object.keys(config.ratios).length === 8, Object.keys(config.ratios || {}).join(','))
check('config.defaultAspectRatio = 9:16', config.defaultAspectRatio === '9:16')
check(
  'config.qualities 有 3 档且带 megapixels/upscale',
  Array.isArray(config.qualities) &&
    config.qualities.length === 3 &&
    config.qualities.every((q) => typeof q.key === 'string' && typeof q.megapixels === 'number' && typeof q.upscale === 'boolean'),
  JSON.stringify(config.qualities),
)
check('config.defaultQuality = 2k', config.defaultQuality === '2k', String(config.defaultQuality))
check('config.comfy 带 phase（进程监护已接线）', Boolean(config.comfy) && typeof config.comfy.phase === 'string', JSON.stringify(config.comfy || null))
check('config.autoStartComfy = true', config.autoStartComfy === true)
console.log('  outputDir:', config.outputDir)

/* 进程监护端点：GET /comfyui 只读状态，POST /comfyui/start|stop 驱动假监护 */
const comfyGet = await call('/comfyui')
const comfyState = await comfyGet.json()
check('GET /comfyui 200', comfyGet.status === 200)
check('/comfyui 回 phase', comfyState.phase === 'stopped', comfyState.phase)
const startOutcome = await callPost(undefined, comfyStartRoute)
check('POST /comfyui/start 200', startOutcome.status === 200, startOutcome.text)
check('启动后 phase=ready', Boolean(startOutcome.json) && startOutcome.json.phase === 'ready', startOutcome.json && startOutcome.json.phase)
const startGet = await callPost(undefined, comfyStartRoute, 'GET')
check('GET /comfyui/start → 405', startGet.status === 405, String(startGet.status))
const stopOutcome = await callPost(undefined, comfyStopRoute)
check('POST /comfyui/stop 200', stopOutcome.status === 200, stopOutcome.text)
check('关闭后 phase=stopped', Boolean(stopOutcome.json) && stopOutcome.json.phase === 'stopped', stopOutcome.json && stopOutcome.json.phase)

// 2) /gallery
const galleryResponse = await call('/gallery')
const gallery = await galleryResponse.json()
check('GET /gallery 200', galleryResponse.status === 200)
check('gallery.images 是数组', Array.isArray(gallery.images), 'count=' + (gallery.images || []).length)
const sample = (gallery.images || [])[0]
if (sample) {
  check('样本有宽高或 meta', typeof sample.width === 'number' && typeof sample.height === 'number', sample.width + 'x' + sample.height)
  check('样本有同源 url', String(sample.url).startsWith(CANVAS_ROUTE + '/file/'), sample.url)

  // 3) /file/<name>
  const fileResponse = await call(sample.url.slice(CANVAS_ROUTE.length))
  const bytes = new Uint8Array(await fileResponse.arrayBuffer())
  check('GET /file 200', fileResponse.status === 200)
  check('content-type 是图片', String(fileResponse.headers.get('content-type')).startsWith('image/'), fileResponse.headers.get('content-type'))
  check('字节数 > 1000', bytes.length > 1000, bytes.length + ' bytes')

  const dlResponse = await call(sample.url.slice(CANVAS_ROUTE.length) + '?download=1')
  check(
    'GET /file?download=1 带 content-disposition: attachment',
    String(dlResponse.headers.get('content-disposition')).startsWith('attachment'),
    dlResponse.headers.get('content-disposition'),
  )
} else {
  console.log('  skip  /file（出图目录还是空的）')
}

// 4) 参数校验（走 POST 处理器路由）
const emptyPaint = await callPost({ prompt: '   ' })
check('POST /paint 空提示词 → 400', emptyPaint.status === 400, 'status=' + emptyPaint.status)

const badJson = await new Promise((resolve) => {
  const listeners = {}
  const request = {
    method: 'POST',
    on(event, handler) {
      listeners[event] = handler
      return request
    },
  }
  let status = 0
  const chunks = []
  const response = {
    writeHead(code) {
      status = code
    },
    end(payload) {
      if (payload) chunks.push(Buffer.from(String(payload)))
      resolve({ status })
    },
  }
  Promise.resolve(paintRoute.handler(request, response))
  setTimeout(() => {
    listeners.data?.(Buffer.from('{ not json'))
    listeners.end?.()
  }, 0)
})
check('POST /paint 坏 JSON → 400', badJson.status === 400, 'status=' + badJson.status)

// 资源路由不该再接受 POST（宿主对非 GET/HEAD 一律 405，这里直接验证处理器路由是唯一入口）
check('POST 只挂在 handler 路由上', typeof paintRoute.handler === 'function' && !paintRoute.resource)

const badFile = await call('/file/..%2F..%2Fetc%2Fpasswd')
check('GET /file 路径穿越 → 400/404', badFile.status === 400 || badFile.status === 404, 'status=' + badFile.status)

const missingJob = await call('/job?id=nope')
check('GET /job 未知 id → 404', missingJob.status === 404)

// 5) /delete：只认单张图片名，绝不越界；不存在的文件回 404 而不是炸掉
const badDelete = await callPost({ file: '../../etc/passwd' }, deleteRoute)
check('POST /delete 路径穿越 → 400', badDelete.status === 400, 'status=' + badDelete.status)

const missingDelete = await callPost({ file: 'no-such-00000000.png' }, deleteRoute)
check('POST /delete 不存在 → 404', missingDelete.status === 404, 'status=' + missingDelete.status)

const wrongMethod = await callPost(undefined, deleteRoute, 'GET')
check('GET /delete → 405', wrongMethod.status === 405, 'status=' + wrongMethod.status)

// 5b) /mask：只收 PNG（ComfyUI 的 LoadImageMask 只认真 PNG），且不许进画布列表
const emptyMask = await callPost({ data: '' }, maskRoute)
check('POST /mask 空数据 → 400', emptyMask.status === 400, 'status=' + emptyMask.status)

const notPng = await callPost({ data: 'data:image/png;base64,bm90LWEtcG5nLWZvci1zdXJl' }, maskRoute)
check('POST /mask 非 PNG 魔数 → 400', notPng.status === 400, notPng.text)

const tinyPng =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='
const maskOk = await callPost({ data: 'data:image/png;base64,' + tinyPng }, maskRoute)
check('POST /mask 合法 PNG → 200', maskOk.status === 200, maskOk.text)
check('POST /mask 文件名以 mask- 开头', Boolean(maskOk.json && /^mask-/.test(maskOk.json.file)), maskOk.json && maskOk.json.file)

const maskGet = await callPost(undefined, maskRoute, 'GET')
check('GET /mask → 405', maskGet.status === 405, 'status=' + maskGet.status)

// 遮罩不能出现在画布里
const galleryAfterMask = await call('/gallery')
const galleryAfterMaskJson = await galleryAfterMask.json()
check(
  'gallery 不含 mask- 文件',
  !(galleryAfterMaskJson.images || []).some((image) => String(image.file).startsWith('mask-')),
  (galleryAfterMaskJson.images || []).map((image) => image.file).join(','),
)

// 收掉这次写出来的遮罩，别把 output 目录越过越脏
if (maskOk.json && maskOk.json.file) {
  const cleanup = await callPost({ file: maskOk.json.file }, deleteRoute)
  check('清理测试遮罩 → 200', cleanup.status === 200, cleanup.text)
}


// 6) /optimize：假 webServer 没给 llm，必须回 503 而不是炸掉；空提示词先 400
const emptyOptimize = await callPost({ prompt: '   ' }, optimizeRoute)
check('POST /optimize 空提示词 → 400', emptyOptimize.status === 400, 'status=' + emptyOptimize.status)

const noLlmOptimize = await callPost({ prompt: '晚风中的少女' }, optimizeRoute)
check('POST /optimize 无 llm → 503', noLlmOptimize.status === 503, 'status=' + noLlmOptimize.status)

const optimizeWrongMethod = await callPost(undefined, optimizeRoute, 'GET')
check('GET /optimize → 405', optimizeWrongMethod.status === 405, 'status=' + optimizeWrongMethod.status)

// 5) 可选：真跑一次
if (withPaint) {
  const start = await callPost({ prompt: '测试画布端点', aspectRatio: '1:1', steps: 1, quality: '2k' })
  const started = start.json || {}
  check('POST /paint 受理', start.status === 200 && typeof started.id === 'string', started.id || start.text.slice(0, 120))
  if (started.id) {
    for (let i = 0; i < 240; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      const job = await (await call('/job?id=' + started.id)).json()
      process.stdout.write('.')
      if (job.state !== 'running') {
        console.log('')
        check('任务收敛（done/failed）', job.state === 'done' || job.state === 'failed', job.state + ' ' + JSON.stringify(job.error || {}))
        if (job.result) console.log('  result:', job.result.width + 'x' + job.result.height, job.result.file, Math.round(job.result.elapsedMs / 1000) + 's')
        break
      }
    }
  }
}

dispose()
check('dispose 摘除全部路由', routes.size === 0, '剩余=' + [...routes.keys()].join(','))

if (failures.length) {
  console.error('\n' + failures.length + ' 项失败：' + failures.join(', '))
  process.exit(1)
}
console.log('\n全部通过')
