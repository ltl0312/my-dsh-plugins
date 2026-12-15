// packages/tlembed/tests/provider.spec.ts
//
// 模型身份解析 + 状态词汇映射。
// 身份必须在 spawn 之前定下来（manifest 优先），否则 tlmemory 的 content_hash 会错位。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_DIM } from '../src/config.js'
import { readModelManifest, resolveModelIdentity, toProviderState } from '../src/provider.js'
import type { SidecarStatus } from '../src/sidecar.js'

const made: string[] = []

function tempDir(name: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `tlembed-${name}-`))
  made.push(dir)
  return dir
}

afterEach(() => {
  while (made.length > 0) {
    const dir = made.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('模型身份解析', () => {
  it('manifest 存在时以 model_id / dim 为准', () => {
    const dir = tempDir('manifest')
    writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ model_id: 'bge-small-zh-v1.5', dim: 512, pooling: 'cls' }),
      'utf8',
    )
    expect(readModelManifest(dir)).toMatchObject({ model_id: 'bge-small-zh-v1.5', dim: 512 })
    expect(resolveModelIdentity(dir)).toEqual({ modelId: 'bge-small-zh-v1.5', dim: 512 })
  })

  it('manifest 缺失时用目录名 + 默认维度（不抛异常）', () => {
    const dir = tempDir('nomanifest')
    expect(readModelManifest(dir)).toBeUndefined()
    expect(resolveModelIdentity(dir)).toEqual({ modelId: path.basename(dir), dim: DEFAULT_DIM })
  })

  it('manifest 坏 JSON 按缺失处理', () => {
    const dir = tempDir('badjson')
    writeFileSync(path.join(dir, 'manifest.json'), '{ not json', 'utf8')
    expect(readModelManifest(dir)).toBeUndefined()
    expect(resolveModelIdentity(dir).dim).toBe(DEFAULT_DIM)
  })

  it('manifest 里 dim 非法（0 / 负数）回落默认维度', () => {
    const dir = tempDir('baddim')
    writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ model_id: 'm', dim: 0 }), 'utf8')
    expect(resolveModelIdentity(dir)).toEqual({ modelId: 'm', dim: DEFAULT_DIM })
  })

  it('manifest 里 model_id 空白时用目录名兜底', () => {
    const dir = tempDir('blankid')
    writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ model_id: '   ' }), 'utf8')
    expect(resolveModelIdentity(dir).modelId).toBe(path.basename(dir))
  })
})

describe('侧车状态 → 提供方状态', () => {
  it('六态一一映射', () => {
    const table: Array<[SidecarStatus['state'], string]> = [
      ['ready', 'ready'],
      ['starting', 'starting'],
      ['missing-model', 'missing-model'],
      ['degraded', 'degraded'],
      ['failed', 'failed'],
      ['stopped', 'stopped'],
    ]
    for (const [from, to] of table) {
      expect(toProviderState({ state: from, restarts: 0 })).toBe(to)
    }
  })
})
