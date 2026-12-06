/**
 * 回归测试：apply 在「cordis 真宿主」下必须活下来。
 *
 * 为什么单独一个文件：这是唯一一类假 ctx 测不出来的事故。
 * cordis 的 Context 是 Proxy，读一个既不是自有属性、也没在插件 `inject` 里声明的服务名时
 * 它**抛异常**（`Error: cannot get property "webServer" without inject`），而不是返回 undefined。
 * apply 阶段一抛，整个 fiber 变 failed：
 *   - 工具表里没有 tlcomfyui_paint
 *   - /tlcomfyui-canvas/* 全部 404
 *   - 宿主日志里一行都没有
 * 之前的 tests/*.test.ts 用的是普通对象 ctx，所以永远测不出来（真机上连崩两次才定位到）。
 *
 * 这里用一个 mini Proxy 精确复刻那条规则：能读的只有「自有属性 ∪ 已 inject ∪ store 里有的」。
 */
import { describe, expect, it } from 'vitest'

import { apply, inject } from '../src/index.js'

/** cordis 的 inject 声明之外的服务名，直读必须抛 */
const INJECTED = new Set(inject as readonly string[])

/** 允许被随意读取的协议属性（序列化/调试时 Node 会摸这些） */
const PROTOCOL_PROPS = new Set<PropertyKey>([
  'then',
  'toJSON',
  'inspect',
  'constructor',
  'prototype',
  Symbol.toPrimitive,
  Symbol.toStringTag,
  Symbol.iterator,
  Symbol.for('nodejs.util.inspect.custom'),
])

interface FakeHost {
  ctx: unknown
  registeredTools: string[]
  routes: Array<{ kind: string; path: string }>
  pendingUsing: Array<{ deps: string[]; run: (scope: unknown) => unknown }>
  store: Record<string, unknown>
}

/**
 * 造一个行为接近 cordis 的 ctx。
 *
 * @param store          store 里的服务（tools / webServer / logger …）
 * @param ownExtra       额外自有属性（如 fiber）
 */
function makeHost(store: Record<string, unknown>, ownExtra: Record<string, unknown> = {}): FakeHost {
  const registeredTools: string[] = []
  const routes: Array<{ kind: string; path: string }> = []
  const pendingUsing: FakeHost['pendingUsing'] = []

  const tools = {
    // 必须保留接收者语义：宿主内部读 this.layers，摘下来调用会 TypeError
    register(definition: { name?: string }) {
      registeredTools.push(String(definition?.name))
      return () => {
        registeredTools.pop()
      }
    },
  }

  const webServer = {
    register(route: { kind: string; path: string }) {
      routes.push({ kind: route.kind, path: route.path })
      return () => {
        routes.pop()
      }
    },
  }

  const logger = { info: () => {}, warn: () => {}, error: () => {} }

  const resolved: Record<string, unknown> = {
    tools,
    webServer,
    logger,
    ...store,
  }

  const own: Record<PropertyKey, unknown> = {
    get: (name: string) => resolved[name],
    on: () => () => {},
    effect: (fn: () => unknown) => {
      const result = fn()
      return typeof result === 'function' ? result : () => {}
    },
    using: (deps: string[], run: (scope: unknown) => unknown) => {
      pendingUsing.push({ deps, run })
      return () => {}
    },
    ...ownExtra,
  }

  const target = Object.create(null) as Record<PropertyKey, unknown>

  const ctx = new Proxy(target, {
    get(_target, prop) {
      if (prop in own) return own[prop]
      if (PROTOCOL_PROPS.has(prop)) return undefined
      if (typeof prop === 'string') {
        if (prop in resolved) {
          if (INJECTED.has(prop) || Object.hasOwn(own, prop)) return resolved[prop]
          // ← cordis 在这里抛，不是返回 undefined
          throw new Error(`cannot get property "${prop}" without inject`)
        }
        return undefined
      }
      return undefined
    },
    has(_target, prop) {
      return prop in own || (typeof prop === 'string' && prop in resolved)
    },
  })

  return { ctx, registeredTools, routes, pendingUsing, store: resolved }
}

describe('apply 在 cordis 风格 ctx 下不崩', () => {
  it('直读 ctx.logger 会抛（先证明这个复刻是真的像宿主）', () => {
    const host = makeHost({})
    // logger 不在 inject 里 → 直读抛；这是 apply 里 resolveLogger 必须走反射的理由
    expect(() => (host.ctx as { logger?: unknown }).logger).toThrow(
      /cannot get property "logger" without inject/,
    )
    // webServer 已在 inject 里声明 → 直读合法（这正是 v0.3.0 的修法）
    expect(() => (host.ctx as { webServer?: unknown }).webServer).not.toThrow()
  })

  it('webServer 已声明：挂上画布端点并注册工具', () => {
    const host = makeHost({})
    expect(() => apply(host.ctx as never, {})).not.toThrow()

    expect(host.registeredTools).toEqual(['tlcomfyui_paint'])
    // 十二条路由：prefix 资源路由（GET/HEAD）+ 十一条 exact 处理器路由
    // （POST /paint、/delete、/restore、/trash/purge、/mask、/save-image、/api-edit、/img2img、/optimize、/comfyui/start、/comfyui/stop）
    expect(host.routes).toEqual([
      { kind: 'prefix', path: '/tlcomfyui-canvas' },
      { kind: 'exact', path: '/tlcomfyui-canvas/paint' },
      { kind: 'exact', path: '/tlcomfyui-canvas/delete' },
      { kind: 'exact', path: '/tlcomfyui-canvas/restore' },
      { kind: 'exact', path: '/tlcomfyui-canvas/trash/purge' },
      { kind: 'exact', path: '/tlcomfyui-canvas/mask' },
      { kind: 'exact', path: '/tlcomfyui-canvas/save-image' },
      { kind: 'exact', path: '/tlcomfyui-canvas/api-edit' },
      { kind: 'exact', path: '/tlcomfyui-canvas/img2img' },
      { kind: 'exact', path: '/tlcomfyui-canvas/optimize' },
      { kind: 'exact', path: '/tlcomfyui-canvas/comfyui/start' },
      { kind: 'exact', path: '/tlcomfyui-canvas/comfyui/stop' },
    ])
    // 依赖顺序交给 cordis 声明式解决，不该再留延迟挂载钩子
    expect(host.pendingUsing).toHaveLength(0)
  })

  it('webServer 缺席时：只注册工具，不抛、不留半个路由', () => {
    const host = makeHost({ webServer: undefined })
    expect(() => apply(host.ctx as never, {})).not.toThrow()

    expect(host.registeredTools).toEqual(['tlcomfyui_paint'])
    expect(host.routes).toHaveLength(0)
  })

  it('装配期抛错被兜住：apply 不抛，工具照常在、注销函数可调用', () => {
    // 让装配体最后一句 ctx.on('dispose', …) 抛：这一抛以前会让整条 fiber failed
    const host = makeHost({}, {
      on: () => {
        throw new Error('host on() exploded')
      },
    })
    let dispose: (() => void) | undefined
    expect(() => {
      dispose = apply(host.ctx as never, {})
    }).not.toThrow()

    expect(host.registeredTools).toEqual(['tlcomfyui_paint'])
    expect(typeof dispose).toBe('function')
    expect(() => dispose?.()).not.toThrow()
  })

  it('dispose 会把工具与路由都摘掉', () => {
    const host = makeHost({})
    const dispose = apply(host.ctx as never, {})
    expect(host.registeredTools).toHaveLength(1)
    expect(host.routes).toHaveLength(12)

    dispose()
    expect(host.registeredTools).toHaveLength(0)
    expect(host.routes).toHaveLength(0)
  })
})
