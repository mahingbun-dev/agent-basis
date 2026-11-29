/**
 * 浏览器 UI 宿主单测(2026-11-30):清单对账/rev 重载/移除/失败隔离/回收。
 * 纯端口假件——不碰真实 loader/modules/DOM。
 */
import { describe, expect, it } from 'vitest'
import { createTenantUiHost, type TenantUiItem, type TenantUiPorts } from '../src/client/tenant-ui-host.ts'

interface Recorder {
  readonly ports: TenantUiPorts
  readonly events: string[]
  readonly loaded: string[]
  items: TenantUiItem[]
  failList: boolean
  failScripts: Set<string>
}

function makePorts(initial: TenantUiItem[]): Recorder {
  const events: string[] = []
  const loaded: string[] = []
  const state: Recorder = {
    events,
    loaded,
    items: initial,
    failList: false,
    failScripts: new Set(),
    ports: {
      async list() {
        events.push('list')
        if (state.failList) throw new Error('list down')
        return state.items
      },
      async loadScript(url) {
        events.push(`script:${url}`)
        if (state.failScripts.has(url)) throw new Error(`script down ${url}`)
      },
      async create(name) {
        events.push(`create:${name}`)
        loaded.push(name)
        return `entry-${name}`
      },
      remove(entryId) {
        events.push(`remove:${entryId}`)
        const name = entryId.replace(/^entry-/u, '')
        const at = loaded.indexOf(name)
        if (at >= 0) loaded.splice(at, 1)
      },
      invalidate(moduleId) {
        events.push(`invalidate:${moduleId}`)
      },
      log() { /* 静默 */ },
    },
  }
  return state
}

function item(name: string, rev: string): TenantUiItem {
  return {
    pluginId: `user:alice:${name}`,
    moduleId: `eterna-tenant/user:alice:${name}`,
    label: name,
    rev,
    url: `/access/api/my-plugins/client.js?plugin=${encodeURIComponent(`user:alice:${name}`)}&rev=${rev}`,
    shared: false,
  }
}

describe('tenant-ui-host:对账', () => {
  it('首载:invalidate → 脚本 → create;状态 loaded', async () => {
    const rec = makePorts([item('a', 'r1')])
    const host = createTenantUiHost(rec.ports)
    await host.refresh()
    expect(rec.events).toEqual([
      'list',
      'invalidate:eterna-tenant/user:alice:a',
      'script:/access/api/my-plugins/client.js?plugin=user%3Aalice%3Aa&rev=r1',
      'create:eterna-tenant/user:alice:a',
    ])
    expect(rec.loaded).toEqual(['eterna-tenant/user:alice:a'])
    expect(host.status()).toEqual([{ pluginId: 'user:alice:a', state: 'loaded' }])
  })

  it('rev 变化 → 卸载重载;清单移除 → 卸载;重复刷新幂等', async () => {
    const rec = makePorts([item('a', 'r1'), item('b', 'r1')])
    const host = createTenantUiHost(rec.ports)
    await host.refresh()
    rec.events.length = 0

    rec.items = [item('a', 'r2')]
    await host.refresh()
    expect(rec.events).toEqual([
      'list',
      'remove:entry-eterna-tenant/user:alice:a',
      'invalidate:eterna-tenant/user:alice:a',
      'remove:entry-eterna-tenant/user:alice:b',
      'invalidate:eterna-tenant/user:alice:b',
      'invalidate:eterna-tenant/user:alice:a',
      expect.stringMatching(/^script:/u),
      'create:eterna-tenant/user:alice:a',
    ])
    expect(rec.loaded).toEqual(['eterna-tenant/user:alice:a'])

    rec.events.length = 0
    await host.refresh()
    expect(rec.events).toEqual(['list'])
  })

  it('清单失败保持现状;脚本失败只记 error,下次可重试', async () => {
    const rec = makePorts([item('a', 'r1')])
    const host = createTenantUiHost(rec.ports)
    await host.refresh()
    rec.failList = true
    await host.refresh()
    expect(host.status()).toEqual([{ pluginId: 'user:alice:a', state: 'loaded' }])

    rec.failList = false
    rec.items = [item('b', 'r1')]
    rec.failScripts.add('/access/api/my-plugins/client.js?plugin=user%3Aalice%3Ab&rev=r1')
    await host.refresh()
    expect(host.status()).toContainEqual(expect.objectContaining({ pluginId: 'user:alice:b', state: 'error' }))

    rec.failScripts.clear()
    await host.refresh()
    expect(host.status()).toContainEqual({ pluginId: 'user:alice:b', state: 'loaded' })
  })

  it('dispose 全量卸载且不再响应刷新', async () => {
    const rec = makePorts([item('a', 'r1'), item('b', 'r1')])
    const host = createTenantUiHost(rec.ports)
    await host.refresh()
    host.dispose()
    expect(rec.loaded).toEqual([])
    rec.events.length = 0
    await host.refresh()
    expect(rec.events).toEqual([])
  })

  it('并发刷新串行化:后一次看到前一次的结果', async () => {
    const rec = makePorts([item('a', 'r1')])
    const host = createTenantUiHost(rec.ports)
    await Promise.all([host.refresh(), host.refresh()])
    // 第二次不会重复 create(第一次已装载且 rev 未变)
    expect(rec.loaded).toEqual(['eterna-tenant/user:alice:a'])
    expect(rec.events.filter(event => event.startsWith('create:'))).toHaveLength(1)
  })
})
