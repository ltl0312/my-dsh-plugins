/**
 * ComfyUI 采样进度订阅。
 *
 * ComfyUI 的 `/ws?clientId=<id>` 会在执行期间推 JSON 帧：
 *   {type:'execution_start', data:{prompt_id}}
 *   {type:'execution_cached', data:{nodes, prompt_id}}
 *   {type:'executing', data:{node, prompt_id}}    node 为 null 表示整单结束
 *   {type:'progress', data:{value, max, prompt_id, node}}
 *   {type:'execution_error', data:{prompt_id, exception_message}}
 *
 * 依赖：全局 `WebSocket`（Node ≥ 22 / Electron 内置）。宿主跑在旧 Node 上时
 * `typeof WebSocket !== 'function'`，这里降级为空订阅——`/job` 仍会用
 * ComfyUI 的 `/queue` 报告排位，只是没有步数。
 */

export interface ProgressSnapshot {
  /** queued=已提交未开采样，running=采样中，cached=整单命中缓存，done=已结束 */
  phase: 'queued' | 'running' | 'cached' | 'done' | 'error'
  /** 已完成的采样步数 */
  value: number
  /** 本次采样的总步数（ComfyUI 在第一步之前不报，故可能为 0） */
  max: number
  /** 当前执行的节点 id */
  node: string | null
}

export interface WatchOptions {
  baseUrl: string
  clientId: string
  promptId: string
  onUpdate: (snapshot: ProgressSnapshot) => void
  /** 连接建立/失败时回调（只用于日志，不参与状态机） */
  onError?: (error: Error) => void
}

export function hasWebSocket(): boolean {
  return typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'function'
}

/** `http://host:8188` → `ws://host:8188/ws?clientId=…` */
export function socketUrl(baseUrl: string, clientId: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  const ws = trimmed.replace(/^http/i, 'ws')
  return `${ws}/ws?clientId=${encodeURIComponent(clientId)}`
}

/**
 * 订阅一次任务的进度，返回取消函数。
 * 只关心属于 `promptId` 的帧；整单结束或出错后自动断开。
 */
export function watchProgress(options: WatchOptions): () => void {
  const socketCtor = (globalThis as { WebSocket?: new (url: string) => unknown }).WebSocket
  if (typeof socketCtor !== 'function') return () => {}

  let socket: {
    close?: () => void
    addEventListener?: (type: string, listener: (event: unknown) => void) => void
  }
  try {
    socket = new socketCtor(socketUrl(options.baseUrl, options.clientId)) as typeof socket
  } catch (error) {
    options.onError?.(error instanceof Error ? error : new Error(String(error)))
    return () => {}
  }

  let closed = false
  const stop = (): void => {
    if (closed) return
    closed = true
    try {
      socket.close?.()
    } catch {
      /* 关闭失败无所谓，宿主会自己回收 */
    }
  }

  socket.addEventListener?.('message', (event: unknown) => {
    const raw = (event as { data?: unknown } | undefined)?.data
    if (typeof raw !== 'string') return
    let frame: { type?: unknown; data?: { value?: unknown; max?: unknown; node?: unknown; prompt_id?: unknown } }
    try {
      frame = JSON.parse(raw) as typeof frame
    } catch {
      return
    }
    const type = typeof frame.type === 'string' ? frame.type : ''
    const data = frame.data ?? {}
    // ComfyUI 偶尔不带 prompt_id（早期版本）；带了就必须对得上，否则是别人的任务
    if (typeof data.prompt_id === 'string' && data.prompt_id !== options.promptId) return

    if (type === 'execution_start') {
      options.onUpdate({ phase: 'running', value: 0, max: 0, node: null })
      return
    }
    if (type === 'execution_cached') {
      options.onUpdate({ phase: 'cached', value: 0, max: 0, node: null })
      return
    }
    if (type === 'progress') {
      const value = typeof data.value === 'number' ? data.value : 0
      const max = typeof data.max === 'number' ? data.max : 0
      options.onUpdate({
        phase: 'running',
        value: Math.max(0, Math.trunc(value)),
        max: Math.max(0, Math.trunc(max)),
        node: typeof data.node === 'string' ? data.node : null,
      })
      return
    }
    if (type === 'execution_error') {
      options.onUpdate({ phase: 'error', value: 0, max: 0, node: null })
      stop()
      return
    }
    if (type === 'executing' && (data.node === null || data.node === undefined)) {
      options.onUpdate({ phase: 'done', value: 0, max: 0, node: null })
      stop()
    }
  })

  socket.addEventListener?.('error', () => {
    options.onError?.(new Error('ComfyUI 进度通道(WebSocket)连接失败'))
    stop()
  })

  return stop
}
