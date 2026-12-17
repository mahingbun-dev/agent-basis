/**
 * tenant realm 运行时测试(Cordis 4.2 真实内核):
 * - ctx.isolate(label) 同 label 相连、异 label 隔离、未提供 realm fail-closed(不回落 root);
 * - cordis:group 真实 Loader 装载 buildTenantGroupRows 产出的 行业→客户 嵌套组,
 *   提供方/消费方按 tenantRealmLabel(realm) 隔离,多客户互不可见;
 * - 与 WP3.1 多账号边界对账:账号 A/B 各自 realm 的 memory 服务互不可见。
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Group, Loader, type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import {
  buildTenantGroupRows, formatRealm, loadTenantRealmConfig, parseRealm, tenantRealmLabel,
  type CustomerRealm,
} from '../src/tenant-realm.ts'

interface MemoryLike {
  readonly realm: string
  read(key: string): string | undefined
  write(key: string, value: string): void
}

function memoryOf(realm: string): MemoryLike {
  const data = new Map<string, string>()
  return {
    realm,
    read: key => data.get(key),
    write: (key, value) => { data.set(key, value) },
  }
}

const ACME: CustomerRealm = { level: 'customer', industry: 'event-planning', customer: 'acme' }
const BETA: CustomerRealm = { level: 'customer', industry: 'event-planning', customer: 'beta-corp' }

/** 注册测试用 Cordis 插件(直接提供/消费 memory 服务,不经 isolate 的裸装法用于对照组)。 */
function isolatedProviderPlugin(seen: Record<string, string>) {
  return {
    name: 'test-tenant-memory-provider',
    apply(ctx: Context, config: { realm: string; account: string }) {
      const realm = parseRealm(config.realm)
      const key = formatRealm(realm)
      const scoped = ctx.isolate('memory', tenantRealmLabel(realm))
      scoped.provide('memory', {
        ...memoryOf(key),
        account: config.account,
      })
      seen[`provider:${config.account}`] = key
    },
  }
}

function isolatedConsumerPlugin(observed: Record<string, unknown>) {
  return {
    name: 'test-tenant-memory-consumer',
    apply(ctx: Context, config: { realm: string; account: string; probe?: { key: string; value: string } }) {
      const realm = parseRealm(config.realm)
      const scoped = ctx.isolate('memory', tenantRealmLabel(realm))
      scoped.inject(['memory'], (c: Context & { memory?: MemoryLike & { account?: string } }) => {
        const memory = c.memory
        if (memory === undefined) return
        if (config.probe !== undefined) memory.write(config.probe.key, config.probe.value)
        observed[config.account] = {
          realm: memory.realm,
          account: memory.account ?? null,
          value: config.probe === undefined ? null : memory.read(config.probe.key) ?? null,
        }
      })
    },
  }
}

describe('Cordis 4.2 ctx.isolate 多租户运行时', () => {
  it('同 label 相连/异 label 隔离;root 不回落;未提供 realm fail-closed', async () => {
    const root = new Context()
    const acmeCtx = root.isolate('memory', tenantRealmLabel(ACME))
    const acmeAgainCtx = root.isolate('memory', tenantRealmLabel({ ...ACME }))
    const betaCtx = root.isolate('memory', tenantRealmLabel(BETA))

    const provider = (account: string, realm: string) => ({
      name: `provider-${account}`,
      apply(ctx: Context) {
        ctx.provide('memory', { ...memoryOf(realm), account })
      },
    })
    await acmeCtx.plugin(provider('acme', formatRealm(ACME))).await()
    await betaCtx.plugin(provider('beta', formatRealm(BETA))).await()

    // 同 label 另一子上下文相连到同一 provider(不是新实例)
    expect(acmeAgainCtx.get('memory')).toBe(acmeCtx.get('memory'))
    expect(acmeCtx.get('memory')).not.toBe(betaCtx.get('memory'))

    // root 未提供 memory:隔离服务不会泄漏回全局
    expect(root.get('memory')).toBeUndefined()

    const observed: Record<string, unknown> = {}
    const consume = (key: string) => ({
      name: `consume-${key}`,
      inject: ['memory'],
      apply(ctx: Context & { memory?: MemoryLike & { account?: string } }) {
        observed[key] = { realm: ctx.memory?.realm ?? null, account: ctx.memory?.account ?? null }
      },
    })
    await acmeCtx.plugin(consume('acme')).await()
    await acmeAgainCtx.plugin(consume('acme-again')).await()
    await betaCtx.plugin(consume('beta')).await()

    expect(observed['acme']).toEqual({ realm: formatRealm(ACME), account: 'acme' })
    expect(observed['acme-again']).toEqual({ realm: formatRealm(ACME), account: 'acme' })
    expect(observed['beta']).toEqual({ realm: formatRealm(BETA), account: 'beta' })

    // 未提供 realm 的消费者永远不激活(inject 保持 PENDING,fail-closed)
    const gammaCtx = root.isolate('memory', tenantRealmLabel({ level: 'customer', industry: 'legal-consulting', customer: 'gamma' }))
    const gammaFiber = gammaCtx.plugin(consume('gamma'))
    expect(observed['gamma']).toBeUndefined()
    await gammaFiber.dispose()

    // 跨 realm 写读:各写各的,互不可见
    const acmeMemory = acmeCtx.get('memory') as MemoryLike
    const betaMemory = betaCtx.get('memory') as MemoryLike
    acmeMemory.write('secret', 'acme-only')
    betaMemory.write('secret', 'beta-only')
    expect(acmeMemory.read('secret')).toBe('acme-only')
    expect(betaMemory.read('secret')).toBe('beta-only')
  })
})

describe('cordis:group 装载(行业→客户两级组,多账号隔离)', () => {
  it('真实 Loader 装载 buildTenantGroupRows 行树,客户组内 provider/consumer 同 realm 相连且互斥', async () => {
    const root = new Context()
    await root.plugin(Loader).await()
    root.loader.builtins['group'] = Group

    const observed: Record<string, unknown> = {}
    const providerSeen: Record<string, string> = {}
    root.loader.builtins['tenant-memory-provider'] = isolatedProviderPlugin(providerSeen)
    root.loader.builtins['tenant-memory-consumer'] = isolatedConsumerPlugin(observed)

    const doc = loadTenantRealmConfig('industries:\n  - slug: event-planning\n    customers: [acme, beta-corp]')
    const rows = buildTenantGroupRows(doc, (realm) => {
      const account = realm.customer
      const key = formatRealm(realm)
      return [
        { id: 'provider', name: 'cordis:tenant-memory-provider', config: { realm: key, account } },
        { id: 'consumer', name: 'cordis:tenant-memory-consumer', config: { realm: key, account, probe: { key: 'owner', value: account } } },
      ]
    })
    const treeRows = rows as unknown as EntryOptions[]
    root.loader.root.data = treeRows
    await root.loader.root.update(treeRows)
    await root.loader.await()
    // 嵌套组加载为异步级联:等所有子树任务收敛
    for (let i = 0; i < 20; i += 1) {
      await root.loader.await()
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    // Cordis 4.2 Loader 组行与子行共享树内 store;buildTenantGroupRows 生成的 id 树内唯一
    const ids = [...root.loader.entries()].map(entry => entry.id).sort()
    expect(ids).toContain('ind-event-planning')
    expect(ids).toContain('cust-event-planning-acme')
    expect(ids).toContain('cust-event-planning-acme-provider')
    expect(ids).toContain('cust-event-planning-acme-consumer')
    expect(ids).toContain('cust-event-planning-beta-corp')
    expect(ids).toContain('cust-event-planning-beta-corp-provider')
    expect(ids).toContain('cust-event-planning-beta-corp-consumer')
    expect(new Set(ids).size).toBe(ids.length)

    expect(providerSeen).toEqual({ 'provider:acme': formatRealm(ACME), 'provider:beta-corp': formatRealm(BETA) })
    expect(observed['acme']).toEqual({ realm: formatRealm(ACME), account: 'acme', value: 'acme' })
    expect(observed['beta-corp']).toEqual({ realm: formatRealm(BETA), account: 'beta-corp', value: 'beta-corp' })

    // root 无泄漏;跨 realm label 取不到对方 provider
    expect(root.get('memory')).toBeUndefined()
    const acmeLabelCtx = root.isolate('memory', tenantRealmLabel(ACME))
    const betaLabelCtx = root.isolate('memory', tenantRealmLabel(BETA))
    expect((acmeLabelCtx.get('memory') as MemoryLike).realm).toBe(formatRealm(ACME))
    expect((betaLabelCtx.get('memory') as MemoryLike).realm).toBe(formatRealm(BETA))
    expect(acmeLabelCtx.get('memory')).not.toBe(betaLabelCtx.get('memory'))
    await root.fiber.dispose()
  })

  it('原生 Loader isolate 选项:组行声明 isolate 标签,子插件继承同一 realm 且跨组隔离', async () => {
    const root = new Context()
    await root.plugin(Loader).await()
    root.loader.builtins['group'] = Group
    const seen: Record<string, unknown> = {}
    root.loader.builtins['plain-provider'] = {
      name: 'plain-provider',
      apply(ctx: Context, config: { realm: string; account: string }) {
        ctx.provide('memory', { ...memoryOf(config.realm), account: config.account })
      },
    }
    root.loader.builtins['plain-consumer'] = {
      name: 'plain-consumer',
      apply(ctx: Context, config: { account: string }) {
        ctx.inject(['memory'], (c: Context & { memory?: MemoryLike & { account?: string } }) => {
          seen[config.account] = { realm: c.memory?.realm ?? null, account: c.memory?.account ?? null }
        })
      },
    }
    const rows = [
      {
        id: 'grp-acme', name: 'cordis:group', group: true, isolate: { memory: formatRealm(ACME) },
        config: [
          { id: 'acme-p', name: 'cordis:plain-provider', config: { realm: formatRealm(ACME), account: 'acme' } },
          { id: 'acme-c', name: 'cordis:plain-consumer', config: { account: 'acme' } },
        ],
      },
      {
        id: 'grp-beta', name: 'cordis:group', group: true, isolate: { memory: formatRealm(BETA) },
        config: [
          { id: 'beta-p', name: 'cordis:plain-provider', config: { realm: formatRealm(BETA), account: 'beta-corp' } },
          { id: 'beta-c', name: 'cordis:plain-consumer', config: { account: 'beta-corp' } },
        ],
      },
    ]
    root.loader.root.data = rows
    await root.loader.root.update(rows)
    for (let i = 0; i < 20; i += 1) {
      await root.loader.await()
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(seen).toEqual({
      acme: { realm: formatRealm(ACME), account: 'acme' },
      'beta-corp': { realm: formatRealm(BETA), account: 'beta-corp' },
    })
    expect(root.get('memory')).toBeUndefined()
    await root.fiber.dispose()
  })
})

