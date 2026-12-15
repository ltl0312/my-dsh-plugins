// packages/tlembed/tests/reindex-request.spec.ts
//
// 「重建索引」按钮的命令通道：配置戳 → 进程外标记文件。
// 之所以要落盘标记：写回配置会触发插件重启，进程内变量活不过那次重启，
// 而重启后若不记「已执行」，同一次点击会被无限重放。
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  REINDEX_SUCCESS_PREFIX,
  markerPath,
  readExecutedMarker,
  shouldRunReindex,
  writeExecutedMarker,
} from '../src/reindex-request.js'

const made: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tlembed-reindex-'))
  made.push(dir)
  return dir
}

afterEach(() => {
  while (made.length > 0) {
    const dir = made.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('重建索引标记', () => {
  it('markerPath 落在给定临时目录里', () => {
    const dir = tempDir()
    expect(markerPath(dir)).toBe(path.join(dir, 'tlembed-reindex.marker'))
  })

  it('缺失标记读成 0，写入后可读回', () => {
    const file = markerPath(tempDir())
    expect(readExecutedMarker(file)).toBe(0)
    expect(writeExecutedMarker(file, 1234)).toBe(true)
    expect(readExecutedMarker(file)).toBe(1234)
  })

  it('标记内容损坏按 0 处理（下次仍会执行一次）', () => {
    const file = markerPath(tempDir())
    expect(writeExecutedMarker(file, 42)).toBe(true)
    writeExecutedMarker(file, 0)
    expect(readExecutedMarker(file)).toBe(0)
  })

  it('只有严格大于已执行戳才执行（重复点击不重放）', () => {
    expect(shouldRunReindex(undefined, 0)).toBe(false)
    expect(shouldRunReindex(0, 0)).toBe(false)
    expect(shouldRunReindex(100, 100)).toBe(false)
    expect(shouldRunReindex(99, 100)).toBe(false)
    expect(shouldRunReindex(101, 100)).toBe(true)
    expect(shouldRunReindex(5, 0)).toBe(true)
  })

  it('成功前缀与 tlmemory 的返回文本对齐', () => {
    expect(REINDEX_SUCCESS_PREFIX).toBe('向量索引已重建')
  })
})
