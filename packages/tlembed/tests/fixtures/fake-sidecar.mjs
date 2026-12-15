// packages/tlembed/tests/fixtures/fake-sidecar.mjs
//
// 一个「假 python」：用 node 冒充 sidecar/server.py，好让 sidecar.ts 的生命周期
// 能在测试里被完整地跑一遍（握手 → 健康 → embed → 崩溃 → 空闲退出）。
//
// 它模仿的契约（与 sidecar/server.py 一致）：
//   - 参数：--model-dir / --host / --port / --idle-timeout / --threads
//   - stdout 第一行 = 握手 JSON
//   - 端口 0 = 让内核分配，实际端口写回握手
//   - token 写文件，请求必须带 x-token（缺 token → 401）
//   - GET /health → { ok, model, dim, pid, idle_seconds, idle_timeout }
//   - POST /embed { texts: [...] } → { model, dim, vectors: [[...]] }
//
// 行为由环境变量 FAKE_SIDECAR_MODE 控制：
//   ok（默认） | exit3 | exit4 | crash-once | idle-exit
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MODE = process.env.FAKE_SIDECAR_MODE ?? 'ok'
const DIM = Number(process.env.FAKE_SIDECAR_DIM ?? 8)
const MODEL = 'fake-model'

function argOf(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1]
  return fallback
}

const modelDir = argOf('model-dir', '')
const host = argOf('host', '127.0.0.1')
const requestedPort = Number(argOf('port', '0'))
const idleTimeout = Number(argOf('idle-timeout', '600'))

if (MODE === 'exit3') {
  // 模型缺失：与 server.py 的退出码约定一致
  console.error('[fake-sidecar] model missing')
  process.exit(3)
}
if (MODE === 'exit4') {
  console.error('[fake-sidecar] bind refused')
  process.exit(4)
}

/** 词向量：按字符码求和做成确定性的小向量，便于断言「同样的文本给同样的向量」。 */
function vectorOf(text) {
  const out = new Array(DIM).fill(0)
  for (let i = 0; i < text.length; i += 1) {
    out[i % DIM] += text.charCodeAt(i) % 97
  }
  const norm = Math.sqrt(out.reduce((sum, value) => sum + value * value, 0)) || 1
  return out.map((value) => Number((value / norm).toFixed(6)))
}

const server = createServer((request, response) => {
  const url = request.url ?? '/'
  if (url.startsWith('/health')) {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: true, model: MODEL, dim: DIM, pid: process.pid, idle_seconds: 0, idle_timeout: idleTimeout }))
    return
  }
  if (url === '/embed' && request.method === 'POST') {
    const token = request.headers['x-token']
    if (typeof token !== 'string' || token !== TOKEN) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'bad token' }))
      return
    }
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      let texts = []
      try {
        texts = JSON.parse(body).texts ?? []
      } catch {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'bad json' }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ model: MODEL, dim: DIM, vectors: texts.map((text) => vectorOf(String(text))) }))
    })
    return
  }
  response.writeHead(404, { 'content-type': 'application/json' })
  response.end('{"error":"not found"}')
})

const tokenDir = mkdtempSync(join(tmpdir(), 'fake-sidecar-'))
const tokenFile = join(tokenDir, 'token')
const TOKEN = 'fake-token-0123456789abcdef'
writeFileSync(tokenFile, TOKEN, 'utf8')

if (MODE === 'crash-once') {
  // 第一次启动就在握手后崩掉；用父进程给的 modelDir 旁边的标记文件记录次数
  const { existsSync, writeFileSync: write } = await import('node:fs')
  const marker = join(modelDir, '.fake-crashed')
  if (!existsSync(marker)) {
    write(marker, '1')
    server.listen(requestedPort, host, () => {
      announce()
      setTimeout(() => process.exit(1), 200)
    })
  } else {
    server.listen(requestedPort, host, () => announce())
  }
} else if (MODE === 'always-crash') {
  server.listen(requestedPort, host, () => {
    announce()
    setTimeout(() => process.exit(1), 100)
  })
} else {
  server.listen(requestedPort, host, () => {
    announce()
    if (MODE === 'idle-exit') setTimeout(() => process.exit(0), 300)
  })
}

function announce() {
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : requestedPort
  process.stdout.write(
    JSON.stringify({
      ready: true,
      host,
      port,
      pid: process.pid,
      model: MODEL,
      dim: DIM,
      model_dir: modelDir,
      token_path: tokenFile,
    }) + '\n',
  )
}

process.on('SIGTERM', () => {
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 200).unref()
})
