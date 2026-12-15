import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { decodeZstd, splitFrames } from '../src/decode.js'
import { breakDownSessions, buildReport, formatBreakdown } from '../src/report.js'
import { frameLines, requestHeader, sessionLines, systemMessage, injectedMessage, tempRoot, writeSession } from './fixture.js'

const cleanups: string[] = []
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = tempRoot()
  cleanups.push(dir)
  return dir
}

describe('极端输入', () => {
  it('解压后的字符数超过上限时截断并标记 capped（不是静默少读）', () => {
    const lines = ['a'.repeat(200), 'b'.repeat(200), 'c'.repeat(200), 'd'.repeat(200), 'e'.repeat(200), 'f'.repeat(200)]
    const buffer = frameLines(lines, 3)
    expect(splitFrames(buffer).truncated).toBe(false)
    const capped = decodeZstd(buffer, { maxChars: 300 })
    expect(capped.capped).toBe(true)
    expect(capped.truncated).toBe(true)
    expect(capped.text.length).toBeLessThan(600)
    expect(capped.frames).toBeLessThan(3)
    const full = decodeZstd(buffer)
    expect(full.capped).toBe(false)
    expect(full.text.split('\n').filter((line) => line.length > 0)).toHaveLength(6)
  })

  it('点名一个会话时，窗口由请求时间决定（不是「最近 N 天」）', () => {
    const root = scratch()
    const work = scratch()
    const day = 86_400_000
    const tenDaysAgo = Date.now() - 10 * day
    const nineDaysAgo = Date.now() - 9 * day
    const lines = [
      JSON.stringify({ type: 'session', version: 4, id: 'session-window', createdAt: tenDaysAgo }),
      systemMessage({ turn: 1, step: 1, time: tenDaysAgo }),
      injectedMessage({ turn: 1, step: 1, time: tenDaysAgo }),
      requestHeader({ turn: 1, step: 1, time: tenDaysAgo }),
      systemMessage({ turn: 2, step: 1, time: nineDaysAgo }),
      requestHeader({ turn: 2, step: 1, time: nineDaysAgo }),
    ]
    writeSession(root, { id: 'session-window', lines, mtimeMs: nineDaysAgo })
    const report = buildReport({
      days: 7,
      sessionId: 'session-window',
      sessionsRoot: root,
      ledgerPath: join(work, 'missing.json'),
      cachePath: join(work, 'cache.json'),
    })
    expect(report.window.days).toBe(2)
    expect(report.window.sessions).toBe(1)
    expect(report.window.requests).toBe(2)
    expect(report.warnings.some((warning) => warning.includes('账本有花销但磁盘上没有对应会话'))).toBe(false)
  })

  it('逐会话拆解给出每请求的块构成，且不泄露原文', () => {
    const root = scratch()
    const work = scratch()
    writeSession(root, { id: 'session-split', lines: sessionLines('session-split', { turns: 2 }) })
    const report = buildReport({
      days: 7,
      sessionsRoot: root,
      ledgerPath: join(work, 'missing.json'),
      cachePath: join(work, 'cache.json'),
    })
    const sections = breakDownSessions(report.analyses)
    expect(sections).toHaveLength(1)
    const section = sections[0]
    expect(section.blocks.length).toBeGreaterThan(0)
    expect(section.blocks.reduce((sum, block) => sum + block.share, 0)).toBeCloseTo(1, 6)
    expect(section.toolCount).toBeGreaterThan(0)
    const text = formatBreakdown(sections)
    expect(text).toContain('session-split')
    expect(text).not.toContain('available_skills')
  })

  it('第二次分析命中了缓存就不再解压（18s → 2s 的来源）', () => {
    const root = scratch()
    const work = scratch()
    writeSession(root, { id: 'session-cached', lines: sessionLines('session-cached', { turns: 2 }) })
    const cachePath = join(work, 'cache.json')
    let decodes = 0
    const options = {
      days: 7,
      sessionsRoot: root,
      ledgerPath: join(work, 'missing.json'),
      cachePath,
      readSession: (file: string) => {
        decodes += 1
        return readFileSync(file)
      },
    }
    const first = buildReport(options)
    expect(decodes).toBe(1)
    const second = buildReport(options)
    expect(decodes).toBe(1)
    expect(second.window.requests).toBe(first.window.requests)
    expect(second.totals.estimatedTokens).toBe(first.totals.estimatedTokens)
    expect(readFileSync(cachePath, 'utf8')).toContain('session-cached')
  })

  it('没有 request/header 的会话不进逐会话列表，剩下的按请求数倒序', () => {
    const root = scratch()
    const work = scratch()
    // 空会话：只有 system/message，没有任何 request/header。
    writeSession(root, {
      id: 'session-empty',
      lines: [JSON.stringify({ type: 'system/message', seq: 1, time: Date.now(), data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: '# persona' }] } } })],
    })
    writeSession(root, { id: 'session-small', lines: sessionLines('session-small', { turns: 1 }) })
    writeSession(root, { id: 'session-big', lines: sessionLines('session-big', { turns: 3 }) })

    const report = buildReport({
      days: 7,
      sessionsRoot: root,
      ledgerPath: join(work, 'missing.json'),
      cachePath: join(work, 'cache.json'),
    })
    const sections = breakDownSessions(report.analyses)
    expect(sections.map((section) => section.id)).toEqual(['session-big', 'session-small'])
    expect(sections.every((section) => section.requests > 0)).toBe(true)
    expect(report.warnings.join('\n')).toContain('没有 request/header')
  })
})
