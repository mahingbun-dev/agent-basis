/**
 * 个人/共享 UI 插件接入面单测(2026-11-30):清单去重/归属过滤、bundle 归属鉴权与
 * 占位符改写、rev 现算。store/loader 全部假件(不碰磁盘结构)。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listTenantUi, readTenantUiBundle, type TenantUiLoaderFace, type TenantUiStoreFace } from '../src/tenant-plugin-ui.ts'
import { tenantModuleId } from '../src/tenant-plugin-client.ts'

interface Row { pluginId: string; dir: string; enabled: boolean; promoted: boolean }

function makeStore(rows?: { personal?: Row[]; shared?: Array<{ pluginId: string; dir: string; enabled: boolean }> }): TenantUiStoreFace {
  const personal = rows?.personal ?? []
  const shared = rows?.shared ?? []
  return {
    userPluginsOfOwner: () => personal,
    userPluginOwner: (pluginId: string) => (personal.some(row => row.pluginId === pluginId) ? 1 : undefined),
    sharedPlugins: () => shared,
  }
}

function makeLoader(paths: Record<string, { clientPath: string; rev: string; layer: 'personal' | 'shared' }>): TenantUiLoaderFace {
  return {
    uiOf: (pluginId: string, layer: 'personal' | 'shared' = 'personal') => {
      const hit = paths[`${layer}:${pluginId}`]
      return hit === undefined ? undefined : { clientPath: hit.clientPath, rev: hit.rev, layer: hit.layer }
    },
  }
}

describe('tenant-plugin-ui:清单', () => {
  it('个人 enabled + 共享 enabled 都列;共享优先去重;rev 来自装载器', () => {
    const store = makeStore({
      personal: [
        { pluginId: 'user:alice:a', dir: '/x/a', enabled: true, promoted: false },
        { pluginId: 'user:alice:b', dir: '/x/b', enabled: false, promoted: false },
        { pluginId: 'user:alice:c', dir: '/x/c', enabled: true, promoted: false },
      ],
      shared: [{ pluginId: 'user:alice:a', dir: '/y/a', enabled: true }],
    })
    const loader = makeLoader({
      'personal:user:alice:a': { clientPath: '/x/a/lib/client.js', rev: 'aaaaaaaaaaaa', layer: 'personal' },
      'personal:user:alice:b': { clientPath: '/x/b/lib/client.js', rev: 'bbbbbbbbbbbb', layer: 'personal' },
      'shared:user:alice:a': { clientPath: '/y/a/lib/client.js', rev: 'cccccccccccc', layer: 'shared' },
    })
    const items = listTenantUi(store, loader, 1)
    // b 停用不列;c 无客户端半边不列;a 共享行覆盖个人行
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      pluginId: 'user:alice:a',
      moduleId: tenantModuleId('user:alice:a'),
      label: 'a',
      rev: 'cccccccccccc',
      shared: true,
    })
    expect(items[0]?.url).toContain('/access/api/my-plugins/client.js?plugin=user%3Aalice%3Aa')
  })

  it('未挂载(无 uiOf)= 不列;门面缺席=空表', () => {
    const store = makeStore({ personal: [{ pluginId: 'user:alice:a', dir: '/x/a', enabled: true, promoted: false }] })
    expect(listTenantUi(store, makeLoader({}), 1)).toEqual([])
  })
})

describe('tenant-plugin-ui:bundle 归属与改写', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'eterna-ui-bundle-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  function writeBundle(name: string): string {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'client.js')
    writeFileSync(file, 'window.__ModuleLoader__.load({ id: "__ETERNA_TENANT_MODULE_ID__", factory: (require) => { const PLUGIN = "__ETERNA_TENANT_PLUGIN_ID__"; return { apply() {} } } })')
    return file
  }

  it('属主读个人行:占位符改写成 moduleId/pluginId;非属主 404;停用 404', () => {
    const clientPath = writeBundle('a')
    const store = makeStore({ personal: [{ pluginId: 'user:alice:a', dir: join(root, 'a'), enabled: true, promoted: false }] })
    const loader = makeLoader({ 'personal:user:alice:a': { clientPath, rev: 'r'.repeat(12), layer: 'personal' } })

    const mine = readTenantUiBundle(store, loader, 'user:alice:a', 1)
    expect(mine.ok).toBe(true)
    if (!mine.ok) return
    expect(mine.body).toContain(JSON.stringify(tenantModuleId('user:alice:a')))
    expect(mine.body).toContain(JSON.stringify('user:alice:a'))
    expect(mine.body).not.toContain('__ETERNA_TENANT_MODULE_ID__')

    expect(readTenantUiBundle(store, loader, 'user:alice:a', 2)).toEqual({ ok: false, status: 404 })

    const disabled = makeStore({ personal: [{ pluginId: 'user:alice:a', dir: join(root, 'a'), enabled: false, promoted: false }] })
    expect(readTenantUiBundle(disabled, loader, 'user:alice:a', 1)).toEqual({ ok: false, status: 404 })
  })

  it('共享行:任意登录用户可读;未启用/未知 404', () => {
    const clientPath = writeBundle('shared')
    const store = makeStore({ shared: [{ pluginId: 'user:alice:a', dir: join(root, 'shared'), enabled: true }] })
    const loader = makeLoader({ 'shared:user:alice:a': { clientPath, rev: 's'.repeat(12), layer: 'shared' } })
    const other = readTenantUiBundle(store, loader, 'user:alice:a', 2)
    expect(other.ok).toBe(true)
    if (!other.ok) return
    expect(other.body).toContain(JSON.stringify(tenantModuleId('user:alice:a')))

    expect(readTenantUiBundle(makeStore({ shared: [{ pluginId: 'user:alice:a', dir: '/x', enabled: false }] }), loader, 'user:alice:a', 2))
      .toEqual({ ok: false, status: 404 })
    expect(readTenantUiBundle(store, makeLoader({}), 'user:alice:missing', 2)).toEqual({ ok: false, status: 404 })
  })

  it('转内置后:属主个人行停用 → 回落共享版(不是 404)', () => {
    const clientPath = writeBundle('promoted')
    const store = makeStore({
      personal: [{ pluginId: 'user:alice:a', dir: join(root, 'promoted'), enabled: false, promoted: true }],
      shared: [{ pluginId: 'user:alice:a', dir: join(root, 'promoted'), enabled: true }],
    })
    const loader = makeLoader({ 'shared:user:alice:a': { clientPath, rev: 'p'.repeat(12), layer: 'shared' } })
    const mine = readTenantUiBundle(store, loader, 'user:alice:a', 1)
    expect(mine.ok).toBe(true)
  })
})
