// packages/tlsettings/tests/registry.spec.ts
//
// 合流协议的行为测试。注册表是 globalThis 上的单例，所以测试之间**不能**靠
// 「重新 import 拿一个新实例」来隔离；这里的做法是每条用例都把自己 publish 的
// 页签 dispose 干净，并保证 hub 处于 release 态。

import { afterEach, describe, expect, it } from 'vitest'
import { tlSettingsTabs } from '../src/client/settings-tab'

let cleanups: Array<() => void> = []

function track<T>(value: T): T {
  if (typeof value === 'function') cleanups.push(value as unknown as () => void)
  return value
}

function makeEntry(id: string, order: number) {
  const state = { mounts: 0, unmounts: 0 }
  return {
    state,
    entry: {
      id,
      order,
      label: () => id,
      render: () => id,
      mountOwnSection: () => {
        state.mounts += 1
        return () => {
          state.unmounts += 1
        }
      },
    },
  }
}

afterEach(() => {
  for (const cleanup of [...cleanups].reverse()) {
    try {
      cleanup()
    } catch {
      /* 用例自己制造的失败，回收时忽略 */
    }
  }
  cleanups = []
})

describe('tl settings tab registry', () => {
  it('hub 不在时，每个页签自己挂栏目（单独安装不退化）', () => {
    const first = makeEntry('a', 10)
    track(tlSettingsTabs.publish(first.entry))

    expect(first.state.mounts).toBe(1)
    expect(first.state.unmounts).toBe(0)
  })

  it('activateHub 摘掉所有已发布页签的栏目，release 再挂回去', () => {
    const first = makeEntry('a', 10)
    const second = makeEntry('b', 20)
    track(tlSettingsTabs.publish(first.entry))
    track(tlSettingsTabs.publish(second.entry))
    expect(first.state.mounts).toBe(1)
    expect(second.state.mounts).toBe(1)

    const release = tlSettingsTabs.activateHub()
    cleanups.push(release)
    expect(tlSettingsTabs.isHubActive()).toBe(true)
    expect(first.state.unmounts).toBe(1)
    expect(second.state.unmounts).toBe(1)

    release()
    expect(tlSettingsTabs.isHubActive()).toBe(false)
    expect(first.state.mounts).toBe(2)
    expect(second.state.mounts).toBe(2)
  })

  it('hub 已激活后发布的页签不再自挂栏目（顺序无关）', () => {
    const release = tlSettingsTabs.activateHub()
    cleanups.push(release)

    const late = makeEntry('late', 30)
    track(tlSettingsTabs.publish(late.entry))
    expect(late.state.mounts).toBe(0)

    release()
    expect(late.state.mounts).toBe(1)
  })

  it('快照按 order 升序，order 相同按 id 稳定排序', () => {
    track(tlSettingsTabs.publish(makeEntry('z', 10).entry))
    track(tlSettingsTabs.publish(makeEntry('a', 10).entry))
    track(tlSettingsTabs.publish(makeEntry('m', 5).entry))

    const ids = tlSettingsTabs
      .getSnapshot()
      .map((tab) => tab.id)
      // 只关心本条用例自己发布的三个页签，忽略同进程里其它用例可能残留的
      .filter((id) => ['a', 'm', 'z'].includes(id))
    expect(ids).toEqual(['m', 'a', 'z'])
  })

  it('dispose 之后页签从快照里消失，并触发订阅者', () => {
    let notifications = 0
    const unsubscribe = tlSettingsTabs.subscribe(() => {
      notifications += 1
    })
    cleanups.push(unsubscribe)

    const dispose = tlSettingsTabs.publish(makeEntry('gone', 40).entry)
    expect(tlSettingsTabs.getSnapshot().some((tab) => tab.id === 'gone')).toBe(true)

    const before = notifications
    dispose()
    expect(tlSettingsTabs.getSnapshot().some((tab) => tab.id === 'gone')).toBe(false)
    expect(notifications).toBeGreaterThan(before)

    // 二次 dispose 必须是幂等的（宿主可能重复回收）
    expect(() => dispose()).not.toThrow()
  })

  it('同 id 重发替换旧记录，不留下孤儿栏目', () => {
    const first = makeEntry('dup', 50)
    const second = makeEntry('dup', 51)
    track(tlSettingsTabs.publish(first.entry))
    track(tlSettingsTabs.publish(second.entry))

    expect(first.state.unmounts).toBe(1)
    expect(second.state.mounts).toBe(1)
    expect(tlSettingsTabs.getSnapshot().filter((tab) => tab.id === 'dup')).toHaveLength(1)
  })

  it('mountOwnSection 抛错被隔离，其它页签照常', () => {
    let installed = false
    track(
      tlSettingsTabs.publish({
        id: 'broken',
        order: 60,
        label: () => 'broken',
        render: () => 'broken',
        mountOwnSection: () => {
          throw new Error('boom')
        },
      }),
    )

    const healthy = makeEntry('healthy', 61)
    track(tlSettingsTabs.publish(healthy.entry))
    expect(healthy.state.mounts).toBe(1)
    installed = tlSettingsTabs.getSnapshot().some((tab) => tab.id === 'healthy')
    expect(installed).toBe(true)
  })

  it('缺少 id 或 render 时立即报错（不静的坏发布）', () => {
    expect(() => tlSettingsTabs.publish({ id: '', label: () => '', render: () => null })).toThrow()
    expect(() =>
      tlSettingsTabs.publish({ id: 'bad', label: () => 'bad', render: undefined as never }),
    ).toThrow()
  })
})
