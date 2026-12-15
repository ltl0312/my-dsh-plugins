// packages/tleval/tests/boot-timing.test.ts
//
// 这一组测试锁的是**卡片上那个毫秒数到底是谁的时间**。
//
// 真实事故：dsh-plugin-tlcost 的 L1 卡在会话里不结束，宿主在 8.7s 吐出首字节
// （模型开始推理），然后一直不退；tleval 等满 120s 杀掉进程树。但卡片写的是
// 「装载失败 5,384ms」——那是首字节时间，看起来像「5 秒就崩了」。结论完全被
// 数字带偏：问题不在「起不来」，而在「退不出来」。
//
// 所以：成功 → 显示首字节（多久起来）；失败/超时 → 显示总耗时（等了多久）。

import { describe, expect, it } from 'vitest'
import { renderCard } from '../src/card.js'
import { classifyBootFailure, probeBoot } from '../src/probe-boot.js'
import { Sandbox } from '../src/sandbox.js'
import type { ScoreCard } from '../src/types.js'

const DSH = { command: 'dsh', args: [], via: 'test' as const }

function card(partial: Partial<ScoreCard>): ScoreCard {
  return {
    pkg: 'dsh-plugin-fake',
    version: '1.0.0',
    layers: { l0: 'ran', l1: 'ran', l2: 'skipped' },
    boot: { ok: false, ms: 126_000 },
    tools: [],
    promptTokens: null,
    writes: [],
    egress: [],
    violations: [],
    score: 70,
    checkedAt: '2026-11-05T00:00:00.000Z',
    notes: [],
    ...partial,
  }
}

describe('L1 计时口径', () => {
  it('超时时 ms 是总耗时，不是首字节时间', async () => {
    const sandbox = Sandbox.create({ label: 't' })
    try {
      const boot = await probeBoot({
        sandbox,
        dsh: DSH,
        timeoutMs: 120_000,
        run: async () => ({
          exitCode: null,
          stdout: 'dsh: reasoning: 用户说 reply with the single word OK…',
          stderr: '',
          timedOut: true,
          firstByteMs: 8_700,
          ms: 126_000,
          spawnError: null,
          killed: true,
        }),
      })
      expect(boot.ok).toBe(false)
      expect(boot.failure?.kind).toBe('timeout')
      // 关键断言：卡片用的 ms 必须是「等了 126s」，不是「8.7s 就没了」
      expect(boot.ms).toBe(126_000)
      expect(boot.firstByteMs).toBe(8_700)
      expect(boot.totalMs).toBe(126_000)
      expect(boot.violations[0]?.reason).toContain('120s')
      expect(boot.violations[0]?.reason).toContain('8.7s')
      expect(boot.violations[0]?.reason).toContain('--timeout')
    } finally {
      sandbox.cleanup()
    }
  })

  it('成功时 ms 仍是首字节（多久起来的），总耗时另存 totalMs', async () => {
    const sandbox = Sandbox.create({ label: 't' })
    try {
      const boot = await probeBoot({
        sandbox,
        dsh: DSH,
        run: async () => ({
          exitCode: 0,
          stdout: 'OK\n',
          stderr: '',
          timedOut: false,
          firstByteMs: 640,
          ms: 5_200,
          spawnError: null,
          killed: false,
        }),
      })
      expect(boot.ok).toBe(true)
      expect(boot.ms).toBe(640)
      expect(boot.totalMs).toBe(5_200)
      expect(boot.violations).toEqual([])
    } finally {
      sandbox.cleanup()
    }
  })

  it('子进程一次输出都没有时 firstByteMs 是 null，ms 仍给总耗时', async () => {
    const sandbox = Sandbox.create({ label: 't' })
    try {
      const boot = await probeBoot({
        sandbox,
        dsh: DSH,
        timeoutMs: 30_000,
        run: async () => ({
          exitCode: null,
          stdout: '',
          stderr: '',
          timedOut: true,
          firstByteMs: null,
          ms: 31_000,
          spawnError: null,
          killed: true,
        }),
      })
      expect(boot.ms).toBe(31_000)
      expect(boot.firstByteMs).toBeNull()
      expect(boot.violations[0]?.reason).toContain('首字节 无')
    } finally {
      sandbox.cleanup()
    }
  })

  it('classifyBootFailure 本身仍给出可读的默认超时说明', () => {
    const verdict = classifyBootFailure({
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: true,
      firstByteMs: null,
      ms: 120_000,
      spawnError: null,
      killed: true,
    })
    expect(verdict.kind).toBe('timeout')
    expect(verdict.reason).toContain('超时')
  })
})

describe('卡片上的 L1 行', () => {
  it('超时显示「装载超时 … 仍未结束」，不是「装载失败」', () => {
    const text = renderCard(
      card({
        boot: { ok: false, ms: 126_000 },
        violations: [
          {
            kind: 'timeout',
            layer: 'l1',
            reason: 'headless 会话 120s 内没有结束',
            penalty: 30,
          },
        ],
      }),
    )
    expect(text).toContain('装载超时')
    expect(text).toContain('126,000ms')
    expect(text).toContain('仍未结束')
    expect(text).not.toContain('装载失败')
  })

  it('非超时的崩溃仍显示「装载失败 ms」', () => {
    const text = renderCard(
      card({
        boot: { ok: false, ms: 1_200 },
        violations: [{ kind: 'boot-failed', layer: 'l1', reason: '退出码 1', penalty: 30 }],
      }),
    )
    expect(text).toContain('装载失败')
    expect(text).not.toContain('装载超时')
  })
})
