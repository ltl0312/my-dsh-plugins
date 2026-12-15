import { describe, expect, it } from 'vitest'
import { CACHE_VERSION, cacheKey, pruneTo, readAnalysisCache, writeAnalysisCache, type AnalysisCache } from '../src/cache.js'
import type { SessionAnalysis } from '../src/types.js'

function analysis(id: string, mtimeMs: number): SessionAnalysis {
  return {
    meta: { id, slug: 's', file: `/tmp/${id}`, sizeBytes: 10, mtimeMs },
    requests: [],
    turns: 0,
    steps: 0,
    toolSizes: [],
    warnings: [],
  }
}

describe('会话解析缓存', () => {
  it('键包含 size 与 mtime（取整），任一变化就换键', () => {
    expect(cacheKey('/a.zstd', 100, 1000.4)).toBe('/a.zstd|100|1000')
    expect(cacheKey('/a.zstd', 101, 1000)).not.toBe(cacheKey('/a.zstd', 100, 1000))
    expect(cacheKey('/a.zstd', 100, 2000)).not.toBe(cacheKey('/a.zstd', 100, 1000))
  })

  it('写读往返', () => {
    const cache: AnalysisCache = new Map([['k1', analysis('session-a', 1)]])
    let written = ''
    const count = writeAnalysisCache('/tmp/c.json', cache, (_file, text) => {
      written = text
    })
    expect(count).toBe(1)
    const back = readAnalysisCache('/tmp/c.json', () => written)
    expect(back.get('k1')?.meta.id).toBe('session-a')
  })

  it('坏 JSON / 版本不符 / 读失败一律空表（坏缓存只能让报告变慢，不能让它失败）', () => {
    expect(readAnalysisCache('/tmp/c.json', () => '{oops').size).toBe(0)
    const wrongVersion = JSON.stringify({ version: CACHE_VERSION + 1, entries: { a: analysis('x', 1) } })
    expect(readAnalysisCache('/tmp/c.json', () => wrongVersion).size).toBe(0)
    expect(readAnalysisCache('/tmp/c.json', () => {
      throw new Error('ENOENT')
    }).size).toBe(0)
  })

  it('写失败返回 0 且不抛', () => {
    const cache: AnalysisCache = new Map([['k', analysis('session-a', 1)]])
    expect(
      writeAnalysisCache('/tmp/c.json', cache, () => {
        throw new Error('EPERM')
      }),
    ).toBe(0)
  })

  it('pruneTo 按 mtime 只留最新的 N 条', () => {
    const cache: AnalysisCache = new Map([
      ['old', analysis('a', 1)],
      ['mid', analysis('b', 2)],
      ['new', analysis('c', 3)],
    ])
    const pruned = pruneTo(cache, 2)
    expect([...pruned.keys()].sort()).toEqual(['mid', 'new'])
  })
})
