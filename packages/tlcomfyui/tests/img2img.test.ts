/**
 * 回归测试：/img2img（拿一张已有的图 + 一句话要求，让模型重画一遍）。
 *
 * 这条链路的真风险不在网络，而在「别把用户的钱花在测试上」和「别让脏输入碰到磁盘」：
 *   1. 没有提示词就发出去 → 模型会瞎画，白花钱，必须 400 拦在发请求之前；
 *   2. source 只认输出目录里的文件名 —— 传 `../` 或绝对路径必须拒绝，否则就是任意文件读；
 *   3. 找不到源图要 404 而不是 500，客户端才知道该提示用户「这张图已经被删了」；
 *   4. 成功路径必须落盘成画廊正片（文件名带 `_i2i_`、meta.engine = 'img2img'），
 *      这样会话侧和画布侧都能把它当成一张新图继续用。
 *
 * 用假上游：本机起一个 /v1/images/edits 的桩，回一张 2×2 的 PNG，
 * 全程不碰真实网关（账单为 0）。
 */
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { CANVAS_ROUTE, registerCanvasRoutes } from '../src/canvas.js'
import type { HandlerRoute } from '../src/canvas.js'
import { resolveConfig } from '../src/index.js'

/** 结构上够用的 PNG：签名 + IHDR 宽高（解码/CRC 不参与本用例） */
function fakePng(width: number, height: number, tail = 0): Buffer {
  const head = Buffer.alloc(33 + tail)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0)
  head.writeUInt32BE(13, 8)
  head.write('IHDR', 12, 'ascii')
  head.writeUInt32BE(width, 16)
  head.writeUInt32BE(height, 20)
  head[24] = 8
  head[25] = 6
  return head
}

describe('/img2img（图生图落盘）', () => {
  let dir = ''
  let server: http.Server
  let upstream: http.Server
  let base = ''
  let upstreamBase = ''
  let upstreamHits = 0

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'tlcomfyui-i2i-'))
    // 假的 /v1/images/edits：只认 multipart，回一张 2048×1536
    upstream = http.createServer((request, response) => {
      upstreamHits += 1
      if (!String(request.url || '').split('?')[0].endsWith('/images/edits')) {
        response.statusCode = 404
        response.end('{}')
        return
      }
      request.resume()
      request.on('end', () => {
        const png = fakePng(2048, 1536, 64)
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ created: 1, data: [{ b64_json: png.toString('base64') }] }))
      })
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`

    const config = resolveConfig({
      outputDir: dir,
      filenamePrefix: 'probe',
      apiBaseUrl: upstreamBase,
      apiKey: 'sk-test-not-real',
      apiModels: 'gpt-image-2.5-sunburst,gpt-image-2',
      defaultApiModel: 'gpt-image-2.5-sunburst',
      apiTimeoutMs: 10_000,
      // 密钥解析必须被钉死在这里：resolveApiKey 在 explicit 为空时会回落读真实凭据文件，
      // 让测试带上真 key 打到桩上、再被桩以外的 401 搅乱结果。指到一个不存在的路径 = 只用 apiKey。
      credentialsFile: path.join(dir, 'no-credentials.yaml'),
    })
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

    registerCanvasRoutes(
      {
        register(route) {
          if ('handler' in route) handlers.set(route.path, route.handler)
          return () => handlers.delete(route.path)
        },
      },
      {
        config: () => config,
        log: () => {},
        // 提供商清单必须被钉死：真注册表里 gpt-image 指向公网网关，config.apiBaseUrl 会被它盖掉。
        providers: () => [
          {
            id: 'gpt-image',
            label: 'gpt-image（测试桩）',
            baseUrl: upstreamBase,
            keyEnv: 'GPT_IMAGE_API_KEY',
            declaredModels: ['gpt-image-2.5-sunburst', 'gpt-image-2'],
            source: 'test',
          },
        ],
      },
    )

    // 源图先放进输出目录（模拟画廊里早已存在的一张）
    await writeFile(path.join(dir, 'source.png'), fakePng(1254, 1254))
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  })

  it('没有提示词直接 400，且一个字节都不发给上游', async () => {
    const before = upstreamHits
    const response = await fetch(`${base}${CANVAS_ROUTE}/img2img`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'source.png', prompt: '   ' }),
    })
    expect(response.status).toBe(400)
    expect(upstreamHits).toBe(before)
  })

  it('source 只认输出目录里的文件名，路径穿越被拒', async () => {
    const before = upstreamHits
    for (const bad of ['../secret.png', 'C:\\Windows\\win.ini', 'sub/source.png']) {
      const response = await fetch(`${base}${CANVAS_ROUTE}/img2img`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: bad, prompt: '加一点雾' }),
      })
      expect(response.status).toBe(400)
    }
    expect(upstreamHits).toBe(before)
  })

  it('源图不存在 → 404', async () => {
    const response = await fetch(`${base}${CANVAS_ROUTE}/img2img`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'not-there.png', prompt: '加一点雾' }),
    })
    expect(response.status).toBe(404)
  })

  it('正常路径：调上游 → 落盘成画廊正片 → meta 记清来龙去脉', async () => {
    const response = await fetch(`${base}${CANVAS_ROUTE}/img2img`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        source: 'source.png',
        prompt: '天空换成黄昏，人物姿势保持不动',
        model: 'gpt-image-2.5-sunburst',
        aspectRatio: '4:3',
        quality: '1k',
      }),
    })
    const raw = await response.text()
    expect(response.status, raw.slice(0, 300)).toBe(200)
    const body = JSON.parse(raw) as { file: string; width: number; height: number; model: string }
    expect(body.width).toBe(2048)
    expect(body.height).toBe(1536)
    expect(body.model).toBe('gpt-image-2.5-sunburst')
    expect(body.file).toMatch(/^probe_i2i_\d{8}_\d{6}_[a-z0-9]{4}\.png$/)

    const written = await readFile(path.join(dir, body.file))
    expect(written.length).toBe(33 + 64)
    const meta = JSON.parse(await readFile(path.join(dir, `${body.file}.meta.json`), 'utf8')) as Record<string, unknown>
    expect(meta.engine).toBe('img2img')
    expect(meta.source).toBe('source.png')
    expect(meta.width).toBe(2048)
    expect(meta.height).toBe(1536)
    expect(meta.prompt).toBe('天空换成黄昏，人物姿势保持不动')
    // 可见文件三张：源图 + 成品 + meta；另有 .model-caps.json（尺寸能力表回填）
    const listing = await readdir(dir)
    expect(listing.filter((name) => !name.startsWith('.')).length).toBe(3)
    const caps = JSON.parse(await readFile(path.join(dir, '.model-caps.json'), 'utf8')) as {
      models: Record<string, { maxWidth: number; maxHeight: number }>
    }
    expect(caps.models['gpt-image-2.5-sunburst'].maxWidth).toBe(2048)
  })

  it('GET 直接 405', async () => {
    const response = await fetch(`${base}${CANVAS_ROUTE}/img2img`)
    expect(response.status).toBe(405)
  })
})
