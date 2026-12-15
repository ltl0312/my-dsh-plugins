// packages/tlembed/src/slot.ts
//
// 「向量提供方槽位」的**消费侧**契约。
//
// 槽位是 dsh-plugin-tlmemory 定义的（packages/tlmemory/src/vector-provider.ts 是唯一
// 事实来源），本包只负责往里注册。为什么两边不靠 import 共享单例：
//   - 宿主把插件当独立模块图加载，同一份源码可能被解析成两个模块实例；
//   - 但 `Symbol.for('dsh.tlembed.vector-provider.v1')` 挂在 globalThis 上，
//     跨模块实例仍是同一个键。
// 所以这里抄的是**结构**而不是实现：字段名与 tlmemory 的 `EmbeddingProvider` /
// `ProviderRegistration` 逐字对齐，运行时靠 `registerProvider()` 真正落库。
//
// 优先用 tlmemory 自己导出的 `registerProvider`（它会做类型/幂等处理）；宿主里没有
// 这个包时退回「直接写槽位」——语义完全一样，只是少了 tlmemory 侧的封装。
export const VECTOR_PROVIDER_SLOT = Symbol.for('dsh.tlembed.vector-provider.v1')

export type ChannelMode = 'off' | 'fts' | 'vec' | 'hybrid'

export type ProviderState = 'ready' | 'starting' | 'degraded' | 'missing-model' | 'stopped' | 'failed'

export interface ProviderStatus {
  state: ProviderState
  detail?: string
  modelId?: string
  dim?: number
  pid?: number
  restarts?: number
  lastOkAt?: number
}

export interface EmbeddingProvider {
  readonly id: string
  readonly modelId: string
  readonly dim: number
  status(): ProviderStatus
  embed(texts: string[]): Promise<Float32Array[]>
}

export interface ProviderRegistration {
  provider: EmbeddingProvider
  mode: ChannelMode
  topK: number
  minScore: number
}

export interface ProviderSlotApi {
  registerProvider(registration: ProviderRegistration): () => void
  /**
   * 让 tlmemory 用自己的库重建向量索引（可选：老版本 tlmemory 没有这条出口）。
   *
   * 索引口径只能有一份实现（embeddingText 拼法 / content_hash / 孤儿行清理都在
   * tlmemory 里），所以重建不搬到这里；本包只负责「触发」。
   */
  requestReindex?(force?: boolean): Promise<string>
}

/**
 * 取 tlmemory 的注册函数。
 *
 * 用**动态** import 而不是静态：静态 import 会让 tsup 把 tlmemory 打进本包产物
 * （两份工具、两份召回），而 `external` 只对 package.json 里声明的依赖生效；动态
 * import + 变量说明符既保住 external，也不让「tlmemory 不在」变成模块加载期崩溃。
 */
export async function loadProviderSlotApi(): Promise<ProviderSlotApi | null> {
  const specifier = 'dsh-plugin-tlmemory'
  try {
    const mod = (await import(specifier)) as { registerProvider?: unknown; requestReindex?: unknown }
    if (typeof mod.registerProvider === 'function') {
      return {
        registerProvider: mod.registerProvider as ProviderSlotApi['registerProvider'],
        requestReindex:
          typeof mod.requestReindex === 'function'
            ? (mod.requestReindex as ProviderSlotApi['requestReindex'])
            : undefined,
      }
    }
  } catch {
    // tlmemory 没装/没导出：退回直接写槽位
  }
  return directSlotApi()
}

/**
 * 槽位单元的真实形状（与 tlmemory `vector-provider.ts` 的 `Slot` 逐字对齐）。
 *
 * **不能**把 registration 直接写到 `globalThis[SLOT_KEY]` 上：tlmemory 读的是
 * `cell.registration`，形状差一层时它拿到 undefined，于是「tlembed 装好了、索引
 * 也建了、召回却一点没变」—— 静默失效是最难查的一类 bug，所以这里按字段名硬对齐。
 */
interface SlotCell {
  registration: ProviderRegistration | null
  reindex?: (force?: boolean) => Promise<string>
}

function slotCell(create: boolean): SlotCell | null {
  const store = globalThis as unknown as Record<symbol, SlotCell | undefined>
  let cell = store[VECTOR_PROVIDER_SLOT]
  if (cell === undefined && create) {
    cell = { registration: null }
    store[VECTOR_PROVIDER_SLOT] = cell
  }
  return cell ?? null
}

/** 兜底实现：与 tlmemory 的 registerProvider 语义一致（只认第一个注册者）。 */
export function directSlotApi(): ProviderSlotApi {
  return {
    registerProvider(registration: ProviderRegistration): () => void {
      const cell = slotCell(true) as SlotCell
      if (cell.registration !== null) return () => {}
      cell.registration = registration
      return () => {
        if (cell.registration === registration) cell.registration = null
      }
    },
    requestReindex(force = false): Promise<string> {
      // 只读取，不创建：没有 tlmemory 时不该凭空造一个空槽位出来
      const handler = slotCell(false)?.reindex
      if (handler === undefined) {
        return Promise.resolve('tlmemory 未提供重建入口，向量索引未重建（FTS 检索不受影响）')
      }
      return handler(force)
    },
  }
}
