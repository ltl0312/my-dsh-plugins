// packages/tlmemory/tests/v3-tlembed-ensure.spec.ts
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import {
  ensureLocalTlembed,
  parseLoopbackEndpoint,
  resolveTlembedEntry,
} from '../src/daemon/tlembed-ensure.js'

function makeFakeChild(): ChildProcess & { killed: boolean } {
  const ee = new EventEmitter() as ChildProcess & { killed: boolean }
  ee.killed = false
  Object.defineProperty(ee, 'exitCode', { value: null, writable: true, configurable: true })
  ee.unref = vi.fn(() => ee)
  ee.kill = vi.fn(() => {
    ee.killed = true
    return true
  })
  return ee
}

describe('tlembed loopback auto-starter', () => {
  it('accepts loopback URLs and rejects remote URLs', () => {
    expect(parseLoopbackEndpoint('http://127.0.0.1:17890/v1')).toEqual({ host: '127.0.0.1', port: 17890 })
    expect(parseLoopbackEndpoint('http://localhost:19000/v1')).toEqual({ host: '127.0.0.1', port: 19000 })
    expect(parseLoopbackEndpoint('https://api.example.com/v1')).toBeNull()
  })

  it('skips spawning when disabled, remote, or already listening (e.g. DSH)', async () => {
    const spawnImpl = vi.fn()
    expect((await ensureLocalTlembed({ enabled: false }, { spawnImpl })).state).toBe('disabled')
    expect(
      (await ensureLocalTlembed({ enabled: true, baseUrl: 'https://api.example.com/v1' }, { spawnImpl })).state,
    ).toBe('non_loopback')
    expect(
      (
        await ensureLocalTlembed(
          { enabled: true, baseUrl: 'http://127.0.0.1:17890/v1' },
          { spawnImpl, probeImpl: async () => true },
        )
      ).state,
    ).toBe('already_listening')
    expect(spawnImpl).not.toHaveBeenCalled()
  })

  it('spawns cleanly when unreachable and stops only the spawned child', async () => {
    const fakeChild = makeFakeChild()
    const spawnImpl = vi.fn(() => fakeChild)
    const entry = resolveTlembedEntry(
      'D:\\fake\\tlembed\\dist\\index.js',
      (p) => p.includes('tlembed'),
      {},
    )
    expect(entry).toContain('tlembed')

    const res = await ensureLocalTlembed(
      { enabled: true, baseUrl: 'http://127.0.0.1:17891/v1' },
      {
        explicitEntry: 'D:\\fake\\tlembed\\dist\\index.js',
        existsImpl: () => true,
        probeImpl: async () => false,
        spawnImpl,
      },
    )
    expect(res.state).toBe('spawned')
    expect(spawnImpl).toHaveBeenCalledOnce()
    const callOpts = spawnImpl.mock.calls[0]?.[2] as { windowsHide?: boolean; env?: Record<string, string> }
    expect(callOpts.windowsHide).toBe(true)
    expect(callOpts.env?.TLMEMORY_TLEMBED_PORT).toBe('17891')
    res.stop?.()
    expect(fakeChild.kill).toHaveBeenCalledWith('SIGTERM')
  })
})
