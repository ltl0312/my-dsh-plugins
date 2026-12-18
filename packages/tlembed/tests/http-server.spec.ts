// packages/tlembed/tests/http-server.spec.ts
//
// 本地 OpenAI 兼容嵌入服务的 HTTP 契约测试。
// 用 fake EmbeddingBackend（vi.fn）观察批量、顺序与错误映射，不依赖 Python / 模型。
// 覆盖：路由与 Host 守卫、单条/批量协议形状、校验与错误码、体积限制（Content-Length 与 chunked）、
// 端口冲突不抛错且可重试、关闭（含在途请求）真正释放端口与连接。
import { request as httpRequest } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EmbeddingHttpServer } from '../src/http-server.js'
import type { EmbeddingBackend, HttpLogger, HttpServerOptions } from '../src/http-server.js'

const MODEL = 'bge-test'
const DIM = 4
const VEC = [1, 0, -0.5, 0.25]

const created: EmbeddingHttpServer[] = []

afterEach(async () => {
  for (const server of created.splice(0)) await server.stop()
})

function defaultEmbed(texts: string[]): Float32Array[] {
  return texts.map((_, i) => Float32Array.from([VEC[0]! + i, VEC[1]!, VEC[2]!, VEC[3]!]))
}

interface Harness {
  server: EmbeddingHttpServer
  embed: ReturnType<typeof vi.fn>
  logs: Array<{ level: string; message: string }>
  port: number
  origin: string
}

async function running(
  options: Partial<Pick<HttpServerOptions, 'maxBodyBytes' | 'maxInputs' | 'maxInputChars' | 'dim' | 'modelId'>> & {
    embed?: EmbeddingBackend['embed']
    log?: HttpLogger
  } = {},
): Promise<Harness> {
  const logs: Array<{ level: string; message: string }> = []
  const embed = vi.fn(options.embed ?? (defaultEmbed as unknown as (...args: never[]) => unknown))
  const server = new EmbeddingHttpServer({
    port: 0,
    modelId: options.modelId ?? MODEL,
    dim: options.dim ?? DIM,
    backend: { embed: embed as unknown as EmbeddingBackend['embed'] },
    maxBodyBytes: options.maxBodyBytes,
    maxInputs: options.maxInputs,
    maxInputChars: options.maxInputChars,
    log:
      options.log ??
      ((level, message) => {
        logs.push({ level, message })
      }),
  })
  created.push(server)
  expect(await server.start()).toBe(true)
  const port = server.status().port
  return { server, embed, logs, port, origin: `http://127.0.0.1:${port}` }
}

interface CallResult {
  status: number
  json: any
  text: string
  headers: Headers
}

async function call(
  harness: Harness,
  path: string,
  body?: unknown,
  init: { method?: string; headers?: Record<string, string>; raw?: string } = {},
): Promise<CallResult> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) }
  let payload: string | undefined
  if (init.raw !== undefined) {
    payload = init.raw
    if (headers['content-type'] === undefined) headers['content-type'] = 'application/json'
  } else if (body !== undefined) {
    payload = JSON.stringify(body)
    if (headers['content-type'] === undefined) headers['content-type'] = 'application/json'
  }
  const response = await fetch(`${harness.origin}${path}`, {
    method: init.method ?? 'POST',
    headers,
    body: payload,
  })
  const text = await response.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, json, text, headers: response.headers }
}

function expectError(result: CallResult, status: number, code: string): any {
  expect(result.status, result.text).toBe(status)
  expect(result.headers.get('content-type')).toContain('application/json')
  expect(result.json?.error).toMatchObject({ code, type: expect.stringMatching(/invalid_request_error|server_error/) })
  expect(typeof result.json.error.message).toBe('string')
  expect(result.json.error.message.length).toBeGreaterThan(0)
  return result.json.error
}

function requestWithHost(port: number, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/health', method: 'GET', headers: { host } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.setTimeout(5000, () => req.destroy(new Error('request timeout')))
    req.end()
  })
}

function chunkedPost(port: number, chunks: string[]): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/embeddings',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
      (res) => {
        const received: Buffer[] = []
        res.on('data', (chunk: Buffer) => received.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(received).toString('utf8') }))
      },
    )
    req.on('error', reject)
    req.setTimeout(5000, () => req.destroy(new Error('request timeout')))
    for (const chunk of chunks) req.write(chunk)
    req.end()
  })
}

describe('监听、健康检查与 OpenAI 嵌入协议', () => {
  it('只绑 127.0.0.1；GET /health 报模型与维度；start 幂等', async () => {
    const h = await running()
    const status = h.server.status()
    expect(status.state).toBe('listening')
    expect(status.host).toBe('127.0.0.1')
    expect(status.port).toBeGreaterThan(0)
    expect(status.url).toBe(`http://127.0.0.1:${h.port}/v1`)
    expect(status.healthUrl).toBe(`http://127.0.0.1:${h.port}/health`)
    expect(status.model).toBe(MODEL)
    expect(status.dim).toBe(DIM)
    expect(status.embedRequests).toBe(0)
    expect(status.embedFailures).toBe(0)
    expect(typeof status.startedAt).toBe('number')

    expect(await h.server.start()).toBe(true)
    expect(h.server.status().port).toBe(h.port)

    const health = await call(h, '/health', undefined, { method: 'GET' })
    expect(health.status).toBe(200)
    expect(health.headers.get('cache-control')).toBe('no-store')
    expect(health.json).toEqual({ status: 'ok', model: MODEL, dim: DIM, embeddings: '/v1/embeddings' })
    expect(h.embed).not.toHaveBeenCalled()
  })

  it('单条字符串 input 返回 OpenAI 形状，data[0] 为独立数值数组且原样不归一化', async () => {
    const h = await running()
    const res = await call(h, '/v1/embeddings', {
      model: MODEL,
      input: '你好，世界',
      encoding_format: 'float',
      dimensions: DIM,
    })
    expect(res.status, res.text).toBe(200)
    expect(h.embed).toHaveBeenCalledTimes(1)
    expect(h.embed).toHaveBeenCalledWith(['你好，世界'])
    expect(res.json).toEqual({
      object: 'list',
      model: MODEL,
      data: [{ object: 'embedding', index: 0, embedding: VEC }],
    })
    expect(Array.isArray(res.json.data[0].embedding)).toBe(true)
    expect(typeof res.json.data[0].embedding[0]).toBe('number')
    const status = h.server.status()
    expect(status.embedRequests).toBe(1)
    expect(status.embedFailures).toBe(0)
  })

  it('批量数组 input 一次交给后端、保持顺序、条数与维度一致；dimensions 可省略', async () => {
    const h = await running({
      embed: async (texts: string[]) => texts.map((_, i) => Float32Array.from([i + 1, i + 2, i + 3, i + 4])),
    })
    const inputs = ['alpha', '第二条', 'gamma', 'alpha']
    const res = await call(h, '/v1/embeddings', { model: MODEL, input: inputs })
    expect(res.status, res.text).toBe(200)
    expect(h.embed).toHaveBeenCalledTimes(1)
    expect(h.embed).toHaveBeenCalledWith(inputs)
    expect(res.json.object).toBe('list')
    expect(res.json.model).toBe(MODEL)
    expect(res.json.data).toEqual([
      { object: 'embedding', index: 0, embedding: [1, 2, 3, 4] },
      { object: 'embedding', index: 1, embedding: [2, 3, 4, 5] },
      { object: 'embedding', index: 2, embedding: [3, 4, 5, 6] },
      { object: 'embedding', index: 3, embedding: [4, 5, 6, 7] },
    ])
  })

  it('忽略 Authorization 与未知附加字段；无 Authorization 同样可用；Content-Type 带 charset 可用', async () => {
    const h = await running()
    const withAuth = await call(h, '/v1/embeddings', { model: MODEL, input: ['x'], user: 'abc' }, {
      headers: { authorization: 'Bearer whatever', 'content-type': 'application/json; charset=utf-8' },
    })
    expect(withAuth.status, withAuth.text).toBe(200)
    const withoutAuth = await call(h, '/v1/embeddings', { model: MODEL, input: 'x' })
    expect(withoutAuth.status, withoutAuth.text).toBe(200)
    expect(h.embed).toHaveBeenCalledTimes(2)
  })

  it('GET /v1/embeddings -> 405 并带 Allow: POST；POST /health -> 405 Allow: GET；未知路径 -> 404', async () => {
    const h = await running()
    const wrongMethod = await call(h, '/v1/embeddings', undefined, { method: 'GET' })
    const err = expectError(wrongMethod, 405, 'method_not_allowed')
    expect(err.type).toBe('invalid_request_error')
    expect(wrongMethod.headers.get('allow')).toBe('POST')
    expect(wrongMethod.json.error.message).toContain('POST /v1/embeddings')
    expect(h.embed).not.toHaveBeenCalled()

    const healthPost = await call(h, '/health', { a: 1 })
    expectError(healthPost, 405, 'method_not_allowed')
    expect(healthPost.headers.get('allow')).toBe('GET')

    const unknown = await call(h, '/v1/models', undefined, { method: 'GET' })
    const notFound = expectError(unknown, 404, 'not_found')
    expect(notFound.message).toContain('/v1/models')
    expect(h.server.status().embedFailures).toBe(1)
  })

  it('Host 头只接受回环主机名（防 DNS rebinding），localhost 允许', async () => {
    const h = await running()
    const evil = await requestWithHost(h.port, 'evil.example:17890')
    expect(evil.status).toBe(403)
    expect(JSON.parse(evil.body).error.code).toBe('forbidden_host')
    expect(h.server.status().embedRequests).toBe(0)
    expect(h.embed).not.toHaveBeenCalled()

    const local = await requestWithHost(h.port, `localhost:${h.port}`)
    expect(local.status).toBe(200)
    expect(JSON.parse(local.body).status).toBe('ok')
  })
})

describe('请求校验与错误码', () => {
  it('非法 JSON / 非对象请求体 -> 400 invalid_json / invalid_request，计入失败数', async () => {
    const h = await running()
    expectError(await call(h, '/v1/embeddings', undefined, { raw: '{not json' }), 400, 'invalid_json')
    expectError(await call(h, '/v1/embeddings', undefined, { raw: '' }), 400, 'invalid_json')
    expectError(await call(h, '/v1/embeddings', undefined, { raw: '[]' }), 400, 'invalid_request')
    expectError(await call(h, '/v1/embeddings', undefined, { raw: '"text"' }), 400, 'invalid_request')
    expectError(await call(h, '/v1/embeddings', undefined, { raw: 'null' }), 400, 'invalid_request')
    expect(h.embed).not.toHaveBeenCalled()
    const status = h.server.status()
    expect(status.embedRequests).toBe(5)
    expect(status.embedFailures).toBe(5)
  })

  it('Content-Type 只接受 application/json -> 415 unsupported_media_type', async () => {
    const h = await running()
    const res = await call(h, '/v1/embeddings', undefined, {
      raw: JSON.stringify({ model: MODEL, input: ['x'] }),
      headers: { 'content-type': 'text/plain' },
    })
    expectError(res, 415, 'unsupported_media_type')
    expect(h.embed).not.toHaveBeenCalled()
  })

  it('model 缺失/空白 -> 400 invalid_model；不匹配 -> 404 model_not_found 并列出可用模型', async () => {
    const h = await running()
    for (const body of [{ input: ['x'] }, { model: '', input: ['x'] }, { model: '   ', input: ['x'] }, { model: 7, input: ['x'] }]) {
      const err = expectError(await call(h, '/v1/embeddings', body), 400, 'invalid_model')
      expect(err.param).toBe('model')
    }
    const wrong = await call(h, '/v1/embeddings', { model: 'other-model', input: ['x'] })
    const err = expectError(wrong, 404, 'model_not_found')
    expect(err.param).toBe('model')
    expect(err.message).toContain('other-model')
    expect(err.message).toContain(MODEL)
    expect(h.embed).not.toHaveBeenCalled()
    expect(h.server.status().embedFailures).toBe(5)
  })

  it('encoding_format 只接受 float；dimensions 必须为正整数且等于模型实际维度', async () => {
    const h = await running()
    expectError(
      await call(h, '/v1/embeddings', { model: MODEL, input: ['x'], encoding_format: 'base64' }),
      400,
      'unsupported_encoding_format',
    )
    for (const dimensions of ['4', 0, -1, 1.5]) {
      const err = expectError(
        await call(h, '/v1/embeddings', { model: MODEL, input: ['x'], dimensions }),
        400,
        'invalid_dimensions',
      )
      expect(err.param).toBe('dimensions')
    }
    const mismatch = await call(h, '/v1/embeddings', { model: MODEL, input: ['x'], dimensions: 512 })
    const err = expectError(mismatch, 400, 'dimensions_mismatch')
    expect(err.param).toBe('dimensions')
    expect(err.message).toContain('4-dimensional')
    expect(err.message).toContain('dimensions=512')
    expect(h.embed).not.toHaveBeenCalled()

    const ok = await call(h, '/v1/embeddings', { model: MODEL, input: ['x'], encoding_format: 'float', dimensions: DIM })
    expect(ok.status, ok.text).toBe(200)
  })

  it('input 非法形状 / 空数组 / 非字符串项 / 空串都明确报 400 invalid_input 并带 param', async () => {
    const h = await running()
    expectError(await call(h, '/v1/embeddings', { model: MODEL }), 400, 'invalid_input')
    for (const input of [null, 42, { text: 'x' }, [], ['ok', 3], ['ok', null], ['']]) {
      const res = await call(h, '/v1/embeddings', { model: MODEL, input })
      const err = expectError(res, 400, 'invalid_input')
      expect(String(err.param)).toMatch(/^input(\[\d+\])?$/)
    }
    expect(h.embed).not.toHaveBeenCalled()
  })

  it('超出 maxInputs / maxInputChars -> 400 too_many_inputs / input_too_long', async () => {
    const h = await running({ maxInputs: 2, maxInputChars: 4 })
    const tooMany = await call(h, '/v1/embeddings', { model: MODEL, input: ['a', 'b', 'c'] })
    const errMany = expectError(tooMany, 400, 'too_many_inputs')
    expect(errMany.message).toContain('3 items')
    expect(errMany.message).toContain('at most 2')
    const tooLong = await call(h, '/v1/embeddings', { model: MODEL, input: ['ok', '12345'] })
    const errLong = expectError(tooLong, 400, 'input_too_long')
    expect(errLong.param).toBe('input[1]')
    expect(errLong.message).toContain('4 characters')
    expect(h.embed).not.toHaveBeenCalled()
    const ok = await call(h, '/v1/embeddings', { model: MODEL, input: ['ab', '1234'] })
    expect(ok.status, ok.text).toBe(200)
    expect(h.embed).toHaveBeenCalledWith(['ab', '1234'])
  })
})

describe('体积上限', () => {
  it('Content-Length 超过 maxBodyBytes -> 413 payload_too_large，后端不被调用', async () => {
    const h = await running({ maxBodyBytes: 64 })
    const body = { model: MODEL, input: ['x'.repeat(200)] }
    const res = await call(h, '/v1/embeddings', body)
    const err = expectError(res, 413, 'payload_too_large')
    expect(err.message).toContain('64 bytes')
    expect(h.embed).not.toHaveBeenCalled()
    expect(h.server.status().embedFailures).toBe(1)
  })

  it('无 Content-Length 的 chunked 大包同样被截停 -> 413 payload_too_large', async () => {
    const h = await running({ maxBodyBytes: 64 })
    const payload = JSON.stringify({ model: MODEL, input: ['x'.repeat(200)] })
    const res = await chunkedPost(h.port, [payload.slice(0, 20), payload.slice(20, 100), payload.slice(100)])
    expect(res.status).toBe(413)
    expect(JSON.parse(res.body).error.code).toBe('payload_too_large')
    expect(h.embed).not.toHaveBeenCalled()
    expect(h.server.status().embedFailures).toBe(1)
  })
})

describe('推理后端故障映射', () => {
  it('后端抛错（侧车未就绪/崩溃）-> 503 backend_unavailable，记录 warn 与失败数', async () => {
    const h = await running({
      embed: async () => {
        throw new Error('侧车未就绪：missing-model')
      },
    })
    const res = await call(h, '/v1/embeddings', { model: MODEL, input: ['a', 'b'] })
    const err = expectError(res, 503, 'backend_unavailable')
    expect(err.type).toBe('server_error')
    expect(err.message).toContain('侧车未就绪：missing-model')
    expect(h.logs.some((entry) => entry.level === 'warn' && entry.message.includes('侧车未就绪'))).toBe(true)
    const status = h.server.status()
    expect(status.embedRequests).toBe(1)
    expect(status.embedFailures).toBe(1)
  })

  it('后端返回条数不符 / 维度不符 / 非有限数 / 非数组 -> 502 backend_invalid_response', async () => {
    const h = await running()
    const cases: Array<{ value: unknown; message: string }> = [
      { value: [], message: 'expected 1 vectors, got 0' },
      { value: [new Float32Array([1, 2, 3])], message: 'vector[0] has dim 3, expected 4' },
      { value: [new Float32Array([1, Number.NaN, 3, 4])], message: 'vector[0][1] is not a finite number' },
      { value: [new Float32Array([1, 2, Number.POSITIVE_INFINITY, 4])], message: 'vector[0][2] is not a finite number' },
      { value: [null], message: 'vector[0] is not an array-like vector' },
      { value: null, message: 'vectors is not an array' },
    ]
    for (const item of cases) {
      h.embed.mockResolvedValueOnce(item.value)
      const res = await call(h, '/v1/embeddings', { model: MODEL, input: ['x'] })
      const err = expectError(res, 502, 'backend_invalid_response')
      expect(err.type).toBe('server_error')
      expect(err.message).toContain(item.message)
    }
    expect(h.server.status().embedRequests).toBe(cases.length)
    expect(h.server.status().embedFailures).toBe(cases.length)
    expect(h.logs.filter((entry) => entry.level === 'error').length).toBe(cases.length)
  })
})

describe('监听失败与关闭清理', () => {
  it('端口被占用：start 返回 false 不抛错，状态为 failed 且记录 EADDRINUSE；释放后可重试成功', async () => {
    const blocker = createNetServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const port = (blocker.address() as AddressInfo).port
    const logs: Array<{ level: string; message: string }> = []
    const embed = vi.fn(defaultEmbed)
    const server = new EmbeddingHttpServer({
      port,
      modelId: MODEL,
      dim: DIM,
      backend: { embed },
      log: (level, message) => logs.push({ level, message }),
    })
    created.push(server)
    try {
      await expect(server.start()).resolves.toBe(false)
      const failed = server.status()
      expect(failed.state).toBe('failed')
      expect(failed.port).toBe(port)
      expect(failed.url).toBeUndefined()
      expect(failed.healthUrl).toBeUndefined()
      expect(failed.lastError).toContain('EADDRINUSE')
      expect(failed.lastError).toContain(String(port))
      expect(failed.lastError).toContain('已被占用')
      expect(logs.some((entry) => entry.level === 'error' && entry.message.includes('HTTP 服务启动失败'))).toBe(true)
      expect(embed).not.toHaveBeenCalled()
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
    await expect(server.start()).resolves.toBe(true)
    const ok = server.status()
    expect(ok.state).toBe('listening')
    expect(ok.port).toBe(port)
    expect(ok.lastError).toBeUndefined()
    expect(await fetch(`${ok.url}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, input: 'retry' }),
    }).then((r) => r.status)).toBe(200)
  })

  it('stop 释放端口与空闲 keep-alive 连接，可重复调用并再次 start', async () => {
    const h = await running()
    const first = await call(h, '/v1/embeddings', { model: MODEL, input: 'x' })
    expect(first.status).toBe(200)
    const url = h.server.status().url as string
    const started = Date.now()
    await h.server.stop()
    expect(Date.now() - started).toBeLessThan(3000)
    const stopped = h.server.status()
    expect(stopped.state).toBe('stopped')
    expect(stopped.url).toBeUndefined()
    await expect(fetch(`${url}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, input: 'after-stop' }),
    })).rejects.toThrow()
    await expect(h.server.stop()).resolves.toBeUndefined()

    await expect(h.server.start()).resolves.toBe(true)
    const restarted = h.server.status()
    expect(restarted.state).toBe('listening')
    // port=0 时重启用的是新分配的临时端口，健康检查要走新 URL。
    const health = await fetch(restarted.healthUrl as string)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ status: 'ok', model: MODEL })
  })

  it('在途嵌入请求期间 stop：清理不被挂起，连接被断开，后端结果迟到也不会再写响应或抛错', async () => {
    let release!: (vectors: ArrayLike<number>[]) => void
    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve
    })
    const h = await running({
      embed: () =>
        new Promise<ArrayLike<number>[]>((resolve) => {
          release = resolve
          entered()
        }),
    })
    const pending = fetch(`${h.origin}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, input: 'in-flight' }),
    }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    await enteredPromise
    const started = Date.now()
    await h.server.stop()
    expect(Date.now() - started).toBeLessThan(3000)
    expect(h.server.status().state).toBe('stopped')
    const outcome = await pending
    expect(outcome.ok).toBe(false)
    release([new Float32Array([1, 2, 3, 4])])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.server.status().state).toBe('stopped')
  }, 10_000)
})
