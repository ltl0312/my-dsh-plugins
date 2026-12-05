/**
 * 回归测试：/save-image（画布「放大」产物落盘）。
 *
 * 这条链路的真实风险不在 HTTP，而在三件事：
 *   1. readJsonBody 的上限 —— 8K PNG 的 base64 远超默认 64KB，必须走 100MB 分支；
 *   2. 尺寸是从 PNG 的 IHDR 里读出来的，读错就会在画廊里显示成 0×0；
 *   3. 落盘文件名必须带 `_up_` 前缀、且 meta 里 engine 记成 `upscale`，否则「这张是放大的」这条事实就丢了。
 * 所以这里起一个真 http server，把 registerCanvasRoutes 注册的 handler 挂上去打真请求。
 */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { CANVAS_ROUTE, registerCanvasRoutes } from '../src/canvas.js'
import type { HandlerRoute } from '../src/canvas.js'
import { resolveConfig } from '../src/index.js'

/** 造一张「结构上够用」的 PNG：签名 + IHDR 宽高。解压/CRC 都不参与本用例 */
function fakePng(width: number, height: number): Buffer {
  const head = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0)
  head.writeUInt32BE(13, 8)
  head.write('IHDR', 12, 'ascii')
  head.writeUInt32BE(width, 16)
  head.writeUInt32BE(height, 20)
  head[24] = 8 // bit depth
  head[25] = 6 // RGBA
  return head
}

describe('/save-image（放大产物落盘）', () => {
  let dir = ''
  let server: http.Server
  let base = ''
  let dispose: (() => void) | undefined

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'tlcomfyui-save-'))
    const config = resolveConfig({ outputDir: dir, filenamePrefix: 'probe' })
    const handlers = new Map<string, HandlerRoute['handler']>()

    server = http.createServer((request, response) => {
      const route = String(request.url || '').split('?')[0]
      const handler = handlers.get(route)
      if (!handler) {
        response.statusCode = 404
        response.end('no route')
        return
      }
      void handler(request, response)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    dispose = registerCanvasRoutes(
      {
        register(route) {
          if ('handler' in route) handlers.set(route.path, route.handler)
          return () => handlers.delete(route.path)
        },
      },
      { config: () => config, log: () => {} },
    )
  })

  afterAll(async () => {
    dispose?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  })

  it('8K 尺寸的 PNG 能存下来，并回读真实宽高', async () => {
    const png = fakePng(7680, 4320)
    const response = await fetch(`${base}${CANVAS_ROUTE}/save-image`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        data: `data:image/png;base64,${png.toString('base64')}`,
        source: 'Qwen_image_2.1_api_20261205_110327_jddz.png',
        label: '8K（长边 7680）',
        scale: 6.125,
      }),
    })
    const body = (await response.json()) as { file: string; width: number; height: number; bytes: number }
    expect(response.status).toBe(200)
    expect(body.width).toBe(7680)
    expect(body.height).toBe(4320)
    expect(body.bytes).toBe(png.length)
    expect(body.file).toMatch(/^probe_up_\d{8}_\d{6}_[a-z0-9]{4}\.png$/)

    const written = await readFile(path.join(dir, body.file))
    expect(written.length).toBe(png.length)
    const meta = JSON.parse(await readFile(path.join(dir, `${body.file}.meta.json`), 'utf8')) as Record<string, unknown>
    expect(meta.engine).toBe('upscale')
    expect(meta.width).toBe(7680)
    expect(meta.scale).toBe(6.125)
    expect(meta.label).toBe('8K（长边 7680）')
    expect(meta.source).toBe('Qwen_image_2.1_api_20261205_110327_jddz.png')
    expect(await readdir(dir)).toHaveLength(2)
  })

  it('空图 / 非 PNG 被挡在写盘之前', async () => {
    const empty = await fetch(`${base}${CANVAS_ROUTE}/save-image`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(empty.status).toBe(400)

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])
    const notPng = await fetch(`${base}${CANVAS_ROUTE}/save-image`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: `data:image/jpeg;base64,${jpeg.toString('base64')}` }),
    })
    expect(notPng.status).toBe(400)
    expect(await readdir(dir)).toHaveLength(2) // 只有上一张成功的两张文件
  })

  it('GET 直接 405', async () => {
    const response = await fetch(`${base}${CANVAS_ROUTE}/save-image`)
    expect(response.status).toBe(405)
  })
})
