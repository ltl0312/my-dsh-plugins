/**
 * 冒烟台静态服务：把包根真实的 client.js + 宿主 react/react-dom UMD + harness 页面
 * 映射到同一个 origin 下，避免复制 client.js 造成验证的是旧副本。
 *   node test/harness/serve.mjs [port]
 * 环境变量：REACT_UMD / REACT_DOM_UMD 可覆盖 UMD 路径。
 */
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { join, dirname, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = join(here, '..', '..')
const wsRoot = join(pkgRoot, '..', '..')
const port = Number(process.argv[2] || process.env.PORT || 58777)

const DEFAULT_REACT = join(
  wsRoot, 'node_modules/.pnpm/react@18.3.1/node_modules/react/umd/react.development.js')
const DEFAULT_REACT_DOM = join(
  wsRoot, 'node_modules/.pnpm/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/umd/react-dom.development.js')

const ROUTES = new Map([
  ['/', { file: join(here, 'index.html'), type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: join(here, 'index.html'), type: 'text/html; charset=utf-8' }],
  ['/harness.js', { file: join(here, 'harness.js'), type: 'text/javascript; charset=utf-8' }],
  ['/client.js', { file: join(pkgRoot, 'client.js'), type: 'text/javascript; charset=utf-8' }],
  ['/vendor/react.js', { file: process.env.REACT_UMD || DEFAULT_REACT, type: 'text/javascript; charset=utf-8' }],
  ['/vendor/react-dom.js', { file: process.env.REACT_DOM_UMD || DEFAULT_REACT_DOM, type: 'text/javascript; charset=utf-8' }],
])

for (const [route, { file }] of ROUTES) {
  try { await stat(file) } catch {
    console.error('missing for ' + route + ': ' + file)
    if (route.startsWith('/vendor/')) {
      console.error('set REACT_UMD / REACT_DOM_UMD to the react-dom UMD dev build paths')
      process.exit(2)
    }
  }
}

createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0]
  const hit = ROUTES.get(path)
  if (!hit) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found: ' + path)
    return
  }
  try {
    const body = await readFile(hit.file)
    res.writeHead(200, {
      'content-type': hit.type,
      'cache-control': 'no-store',
      'content-length': body.length,
    })
    res.end(body)
  } catch (error) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('read failed: ' + error.message)
  }
}).listen(port, '127.0.0.1', () => {
  console.log('tlbetterdsh harness: http://127.0.0.1:' + port + '/')
  console.log('client.js  : ' + join(pkgRoot, 'client.js'))
  console.log('react      : ' + ROUTES.get('/vendor/react.js').file)
  console.log('react-dom  : ' + ROUTES.get('/vendor/react-dom.js').file)
})
