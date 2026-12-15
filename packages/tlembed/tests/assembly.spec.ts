// packages/tlembed/tests/assembly.spec.ts
//
// 装配层（src/index.ts 的 apply）的契约测试：不启动真 python、不碰真模型，
// 只验证「配置 → 槽位注册 → 卸载 → 回到 FTS」这条链的形状。
//
// 覆盖的四条：
//   1. enabled:false 时不注册任何提供方（等于插件没装）
//   2. mode:'off' 时不注册任何提供方（用户显式关掉通道）
//   3. 正常装配会把提供方写进共享槽位，dispose 之后槽位被清空
//   4. 模型目录不存在时 apply 不抛错，状态落在 missing-model（失败必须可见）
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { apply } from '../src/index.js'
import { VECTOR_PROVIDER_SLOT } from '../src/slot.js'
import type { ProviderRegistration } from '../src/slot.js'

type Disposer = () => void | Promise<void>

function fakeCtx(): { ctx: unknown; toolNames: string[] } {
  const toolNames: string[] = []
  const ctx = {
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    tools: {
      register: (definition: { name: string }) => {
        toolNames.push(definition.name)
        return () => undefined
      },
    },
    effect: (callback: () => unknown) => {
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => undefined
    },
  }
  return { ctx, toolNames }
}

/**
 * 槽位单元的真实形状：`{ registration, reindex? }`（与 tlmemory 的 `Slot` 逐字对齐）。
 *
 * 这里刻意不把「裸 registration」当成槽位内容来读 —— 那正是曾经写错的地方：
 * tlembed 往 globalThis 上写了一个 registration 对象，而 tlmemory 读的是
 * `cell.registration`，结果「装好了、索引也建了、召回一点没变」，静默失效。
 * 断言形状就是断言这条通道真的通。
 */
interface SlotCell {
  registration?: ProviderRegistration | null
  reindex?: (force?: boolean) => Promise<string>
}

function slotCell(): SlotCell | undefined {
  return (globalThis as unknown as Record<symbol, SlotCell | undefined>)[VECTOR_PROVIDER_SLOT]
}

function slotRegistration(): ProviderRegistration | undefined {
  return slotCell()?.registration ?? undefined
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return predicate()
}

const tempDirs: string[] = []
function emptyDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tlembed-assembly-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  // 保证槽位不会污染后面的用例
  delete (globalThis as unknown as Record<symbol, unknown>)[VECTOR_PROVIDER_SLOT]
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('apply 装配契约', () => {
  it('enabled:false 时不注册提供方，但仍注册状态工具', async () => {
    const { ctx, toolNames } = fakeCtx()
    const dispose = (await apply(ctx, { enabled: false })) as Disposer
    expect(slotRegistration()).toBeUndefined()
    expect(toolNames).toEqual(['tlembed_status'])
    await dispose()
  })

  it("mode:'off' 时不注册提供方（用户显式关掉通道）", async () => {
    const { ctx } = fakeCtx()
    const dispose = (await apply(ctx, { mode: 'off', autoStart: false })) as Disposer
    expect(slotRegistration()).toBeUndefined()
    await dispose()
  })

  it('正常装配注册提供方，dispose 之后槽位被清空', async () => {
    const { ctx } = fakeCtx()
    const modelDir = emptyDir()
    // autoStart:false —— 这条只验证注册形状，不拉起 python
    const dispose = (await apply(ctx, { modelDir, autoStart: false, mode: 'hybrid', topK: 30 })) as Disposer

    const registration = slotRegistration()
    expect(registration).toBeDefined()
    expect(registration?.mode).toBe('hybrid')
    expect(registration?.topK).toBe(30)
    // 没有 manifest.json 时，身份退回目录名；维度退回默认 512
    expect(registration?.provider.modelId).toBe(path.basename(modelDir))
    expect(registration?.provider.dim).toBe(512)
    expect(typeof registration?.provider.embed).toBe('function')
    // 未 warmup，所以状态不可能是 ready
    expect(registration?.provider.status().state).not.toBe('ready')

    await dispose()
    expect(slotRegistration()).toBeUndefined()
  })

  it('槽位形状与 tlmemory 对齐：cell.registration，而不是裸 registration', async () => {
    const { ctx } = fakeCtx()
    const modelDir = emptyDir()
    const dispose = (await apply(ctx, { modelDir, autoStart: false, mode: 'vec' })) as Disposer

    const cell = slotCell()
    expect(cell).toBeDefined()
    // 关键断言：注册项在 cell.registration 上；裸写在键上会让 tlmemory 读到 undefined
    expect(cell?.registration).toBeDefined()
    expect((cell as Record<string, unknown>).provider).toBeUndefined()
    expect(cell?.registration?.mode).toBe('vec')

    await dispose()
    expect(slotCell()?.registration ?? null).toBeNull()
  })

  it('模型目录不存在时 apply 不抛错，状态落到 missing-model', async () => {
    const { ctx } = fakeCtx()
    const missing = path.join(os.tmpdir(), 'tlembed-no-such-model-dir')
    const dispose = (await apply(ctx, { modelDir: missing, mode: 'hybrid' })) as Disposer

    const registration = slotRegistration()
    expect(registration).toBeDefined()
    const settled = await waitFor(() => registration?.provider.status().state === 'missing-model')
    expect(settled).toBe(true)
    expect(registration?.provider.status().detail ?? '').toContain('模型目录不存在')

    await dispose()
    expect(slotRegistration()).toBeUndefined()
  })
})
