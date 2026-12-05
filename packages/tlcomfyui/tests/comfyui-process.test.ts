// packages/tlcomfyui/tests/comfyui-process.test.ts
//
// 进程监护里真正容易出错的是"命令行怎么拼"和"不该被误判为可启动"。
// 真拉起进程的事交给 smoke 脚本，这里只锁纯函数与非破坏路径。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { ComfySupervisor, discoverLaunchSpec, splitArgs } from '../src/comfyui-process.js'

describe('splitArgs', () => {
  it('保留带空格的引号参数（Windows 路径必踩）', () => {
    const args = splitArgs('--enable-manager --extra-model-paths-config "C:\\Users\\a b\\x.yaml"')
    expect(args).toEqual(['--enable-manager', '--extra-model-paths-config', 'C:\\Users\\a b\\x.yaml'])
  })

  it('空串与多余空白不产生空项', () => {
    expect(splitArgs('   ')).toEqual([])
    expect(splitArgs(' a   b ')).toEqual(['a', 'b'])
  })
})

describe('discoverLaunchSpec', () => {
  it('既没有清单也没有 installPath 时返回 null（启动按钮据此报"找不到安装"）', () => {
    const spec = discoverLaunchSpec({ appDataDir: 'Z:\\__tlcomfyui_no_such_dir__' })
    expect(spec).toBeNull()
  })

  it('installPath 指向不存在的目录时也返回 null，不会瞎拼一条注定失败的命令行', () => {
    const spec = discoverLaunchSpec({
      installPath: 'Z:\\__tlcomfyui_no_such_install__',
      appDataDir: 'Z:\\__tlcomfyui_no_such_dir__',
    })
    expect(spec).toBeNull()
  })
})

describe('ComfySupervisor', () => {
  it('没有 spec 时 start() 落到 error，并把"怎么修"写进 error', async () => {
    const supervisor = new ComfySupervisor({ baseUrl: 'http://127.0.0.1:9', spec: null, probeTimeoutMs: 200 })
    const state = await supervisor.start()
    expect(state.phase).toBe('error')
    expect(state.error).toContain('comfyInstallPath')
  })

  it('probe 打不通就返回 false（不抛）', async () => {
    const supervisor = new ComfySupervisor({ baseUrl: 'http://127.0.0.1:9', spec: null, probeTimeoutMs: 200 })
    await expect(supervisor.probe()).resolves.toBe(false)
  })

  it('stop() 对"不是我拉起的实例"只报告，不硬杀', async () => {
    const supervisor = new ComfySupervisor({ baseUrl: 'http://127.0.0.1:9', spec: null, probeTimeoutMs: 200 })
    const state = await supervisor.stop()
    expect(state.phase).toBe('stopped')
    expect(state.managed).toBe(false)
  })

  it('onState 回调抛错不影响状态机推进', async () => {
    const supervisor = new ComfySupervisor({
      baseUrl: 'http://127.0.0.1:9',
      spec: null,
      probeTimeoutMs: 200,
      onState: () => {
        throw new Error('listener exploded')
      },
    })
    const state = await supervisor.start()
    expect(state.phase).toBe('error')
  })

  it('快照是副本，外部改不到内部状态', () => {
    const supervisor = new ComfySupervisor({ baseUrl: 'http://127.0.0.1:9', spec: null })
    const snapshot = supervisor.snapshot()
    snapshot.phase = 'ready'
    expect(supervisor.snapshot().phase).toBe('stopped')
  })

  // 真机踩过一次：Desktop 实例占着 user/comfyui.db，后起实例在 241s 后才超时失败。
  // 这里用一个「打印致命行但永不监听端口」的假 ComfyUI，验证它在启动窗口内就判死。
  it('日志里出现致命行就立刻判失败，不空等超时', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tlcomfy-fatal-'))
    const logPath = join(dir, 'spawn.log')
    const script = [
      'console.log("[ERROR] ASSETS_STARTUP_FAILED: in_use")',
      'console.log("Another ComfyUI is already using this database: x/comfyui.db")',
      'setInterval(() => {}, 1000)',
    ].join(';')

    const supervisor = new ComfySupervisor({
      baseUrl: 'http://127.0.0.1:9',
      spec: { command: process.execPath, args: ['-e', script], cwd: dir, logPath, installPath: dir },
      probeTimeoutMs: 200,
      pollMs: 120,
      startTimeoutMs: 8000,
    })

    const startedAt = Date.now()
    const state = await supervisor.start()
    const elapsed = Date.now() - startedAt

    expect(state.phase).toBe('error')
    expect(state.error ?? '').toContain('数据库')
    expect(elapsed).toBeLessThan(6000)

    supervisor.dispose(false)
    // 子进程刚被 taskkill，句柄可能还没释放；清理失败不该让测试红。
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 临时目录留给系统回收 */
    }
  })
})
