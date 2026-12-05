// packages/tlcomfyui/scripts/smoke.mjs
//
// 真机冒烟：不经过 DSH，直接用假 ctx 把插件装起来跑一次真实调用。
// 用途有两个：
//   1. ComfyUI 没开时，验证「注册 → 参数校验 → 分类错误」这条不下 GPU 的路径；
//   2. ComfyUI 开着时，跑一张真图，检查模板/模型名/落盘/尺寸回报。
//
// 用法：
//   node scripts/smoke.mjs                 # 用默认提示词跑一次
//   node scripts/smoke.mjs --offline       # 只跑离线路径（断言 offline）
//   node scripts/smoke.mjs --prompt "…" --ratio 16:9 --steps 8 --mp 0.25 --no-upscale

import process from 'node:process'

// 插件是 Cordis 形态的具名导出（name / inject / apply / Config），没有 default export
import * as plugin from '../dist/index.js'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const value = (name, fallback) => {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback
}

let captured = null
const fakeCtx = {
  logger: {
    info: (...args) => console.log('[ctx.info]', ...args),
    warn: (...args) => console.warn('[ctx.warn]', ...args),
    error: (...args) => console.error('[ctx.error]', ...args),
  },
  on: () => {},
  // 没有 webServer 的宿主形态：插件应走「延迟挂载钩子」而不是直接崩
  webServer: undefined,
  using: (deps, callback) => {
    console.log('[ctx.using] 等待依赖:', deps.join(','))
    return undefined
  },
  tools: {
    register: (definition) => {
      captured = definition
      return () => {
        captured = null
      }
    },
  },
}

// --offline 不是「断言会失败」，而是把 baseUrl 指向一个必然拒绝连接的端口，
// 让 offline 分类是被真实触发出来的，而不是依赖本机恰好没开 ComfyUI。
plugin.apply(fakeCtx, flag('offline') ? { baseUrl: 'http://127.0.0.1:9' } : {})

if (!captured) {
  console.error('注册失败：ctx.tools.register 没有被调用')
  process.exit(1)
}

console.log('tool name   :', captured.name)
console.log('parameters  :', JSON.stringify(Object.keys(captured.parameters.properties)))
console.log('timeoutMs   :', captured.timeoutMs)

// 质量档优先：给了 --quality 就只传档位，让 megapixels/upscale 由档位决定；
// 给了 --mp / --no-upscale 才当作手动覆盖（两者可以同时给，覆盖会赢）。
const quality = value('quality', '')
const args = {
  prompt: value('prompt', '银灰色长发的少女站在星海边缘，晚风拂过发梢，电影级逆光，超高清壁纸'),
  aspect_ratio: value('ratio', '9:16'),
  steps: Number(value('steps', '8')),
  ...(quality ? { quality } : {}),
  ...(value('mp', '') ? { megapixels: Number(value('mp')) } : quality ? {} : { megapixels: 0.25 }),
  ...(flag('no-upscale') ? { upscale: false } : {}),
  // 图生图：--source 指向 output 目录里已有的 PNG（只取文件名），--strength 决定改动幅度
  ...(value('source', '') ? { source_path: value('source', '') } : {}),
  ...(value('strength', '') ? { strength: Number(value('strength')) } : {}),
  ...(value('mask', '') ? { mask_path: value('mask', '') } : {}),
}

const started = Date.now()
const result = await captured.execute(args, {})
console.log('--- execute 用时', ((Date.now() - started) / 1000).toFixed(1), 's ---')
for (const block of result.content ?? []) console.log(block.text)
console.log('meta:', JSON.stringify(result.meta ?? {}))

// render 必须返回内容块数组（返回裸字符串会让宿主 .some() 崩）
const content = captured.output.render(args, result)
console.log('render blocks:', Array.isArray(content) ? content.length : 'NOT AN ARRAY')
if (!Array.isArray(content)) process.exit(1)

if (flag('offline')) {
  const ok = result.meta?.ok === false && result.meta?.code === 'offline'
  console.log(ok ? '✅ 离线分类正确（offline）' : '❌ 离线分类不对：' + JSON.stringify(result.meta))
  process.exit(ok ? 0 : 1)
}
