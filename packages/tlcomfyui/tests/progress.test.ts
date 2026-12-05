// packages/tlcomfyui/tests/progress.test.ts
//
// 进度通道的单元测试：ComfyUI 的 /ws 帧格式是外部契约，解析错一位就是
// 「界面永远停在 0/25」。这里用假 WebSocket 把帧灌进去，覆盖：
//   · socketUrl 的 http→ws / 尾斜杠 / clientId 编码
//   · progress 帧 → {phase:'running', value, max}
//   · 别的 prompt_id 的帧必须忽略（同机并行时最容易串）
//   · executing(node=null) → done 且自动断开
//   · execution_error → error 且自动断开
//   · 宿主没有全局 WebSocket → 返回空取消函数、不抛

import { afterEach, describe, expect, it } from 'vitest'

import { hasWebSocket, socketUrl, watchProgress, type ProgressSnapshot } from '../src/progress.js'

interface Frame {
  data: string
}

class FakeSocket {
  static last: FakeSocket | null = null
  static throwOnConstruct = false

  readonly url: string
  closed = false
  private listeners = new Map<string, Array<(event: unknown) => void>>()

  constructor(url: string) {
    if (FakeSocket.throwOnConstruct) throw new Error('boom')
    this.url = url
    FakeSocket.last = this
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  close(): void {
    this.closed = true
  }

  push(payload: unknown): void {
    const event: Frame = { data: typeof payload === 'string' ? payload : JSON.stringify(payload) }
    for (const listener of this.listeners.get('message') ?? []) listener(event)
  }

  fire(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener({})
  }
}

const original = (globalThis as { WebSocket?: unknown }).WebSocket

function installFake(): void {
  ;(globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket
  FakeSocket.last = null
  FakeSocket.throwOnConstruct = false
}

afterEach(() => {
  ;(globalThis as { WebSocket?: unknown }).WebSocket = original
})

describe('socketUrl', () => {
  it('http → ws，并带上编码后的 clientId', () => {
    expect(socketUrl('http://127.0.0.1:8188', 'a b')).toBe('ws://127.0.0.1:8188/ws?clientId=a%20b')
  })

  it('吃掉尾斜杠、https → wss', () => {
    expect(socketUrl('https://comfy.local///', 'x1')).toBe('wss://comfy.local/ws?clientId=x1')
  })
})

describe('watchProgress', () => {
  it('没有全局 WebSocket 时降级为空订阅', () => {
    ;(globalThis as { WebSocket?: unknown }).WebSocket = undefined
    expect(hasWebSocket()).toBe(false)
    const stop = watchProgress({
      baseUrl: 'http://127.0.0.1:8188',
      clientId: 'c1',
      promptId: 'p1',
      onUpdate: () => {
        throw new Error('不该被调用')
      },
    })
    expect(typeof stop).toBe('function')
    stop()
  })

  it('progress 帧转成 value/max，并按 prompt_id 过滤', () => {
    installFake()
    const seen: ProgressSnapshot[] = []
    watchProgress({
      baseUrl: 'http://127.0.0.1:8188',
      clientId: 'c1',
      promptId: 'p1',
      onUpdate: (snapshot) => seen.push(snapshot),
    })
    const socket = FakeSocket.last
    expect(socket?.url).toContain('clientId=c1')

    socket?.push({ type: 'progress', data: { value: 3, max: 25, prompt_id: 'p1', node: '459:458' } })
    socket?.push({ type: 'progress', data: { value: 9, max: 25, prompt_id: 'other' } })
    socket?.push({ type: 'progress', data: { value: 4.7, max: 25.2, prompt_id: 'p1' } })
    socket?.push('这不是 JSON')

    expect(seen).toEqual([
      { phase: 'running', value: 3, max: 25, node: '459:458' },
      { phase: 'running', value: 4, max: 25, node: null },
    ])
  })

  it('executing(node=null) → done 并自动断开', () => {
    installFake()
    const seen: ProgressSnapshot[] = []
    watchProgress({
      baseUrl: 'http://127.0.0.1:8188',
      clientId: 'c1',
      promptId: 'p1',
      onUpdate: (snapshot) => seen.push(snapshot),
    })
    const socket = FakeSocket.last
    socket?.push({ type: 'executing', data: { node: null, prompt_id: 'p1' } })
    expect(seen.at(-1)).toEqual({ phase: 'done', value: 0, max: 0, node: null })
    expect(socket?.closed).toBe(true)
  })

  it('execution_error → error，onError 只在连接失败时回调', () => {
    installFake()
    const seen: ProgressSnapshot[] = []
    const errors: string[] = []
    watchProgress({
      baseUrl: 'http://127.0.0.1:8188',
      clientId: 'c1',
      promptId: 'p1',
      onUpdate: (snapshot) => seen.push(snapshot),
      onError: (error) => errors.push(error.message),
    })
    const socket = FakeSocket.last
    socket?.push({ type: 'execution_error', data: { prompt_id: 'p1' } })
    expect(seen.at(-1)?.phase).toBe('error')
    expect(socket?.closed).toBe(true)
    expect(errors).toHaveLength(0)
  })

  it('构造失败只回调 onError，不抛', () => {
    installFake()
    FakeSocket.throwOnConstruct = true
    const errors: string[] = []
    const stop = watchProgress({
      baseUrl: 'http://127.0.0.1:8188',
      clientId: 'c1',
      promptId: 'p1',
      onUpdate: () => {},
      onError: (error) => errors.push(error.message),
    })
    expect(errors).toEqual(['boom'])
    stop()
  })
})
