/**
 * 60 号 WP1-b:多账号装配面(perAccountOptions 的隔离不变量)。
 *
 * 重点不是「值能传进去」,而是「哪些字段必须被丢弃」——漏一个 masterId 就会让 B 账号
 * 指向 A 的主会话(§5.3 反面),这是多账号最难在集成里发现的缺陷。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { perAccountOptions } from '../src/session/multi-account.ts'
import type { AccountContext } from '../src/session/account.ts'
import type { TasksOptions } from '../src/plugin.ts'

const root = mkdtempSync(join(tmpdir(), 'tasks-multi-options-'))
const alice: AccountContext = { realm: 'alice', ownerId: 1, workspaceRoot: join(root, 'alice') }
const bob: AccountContext = { realm: 'bob', ownerId: 2, workspaceRoot: join(root, 'bob') }
mkdirSync(alice.workspaceRoot, { recursive: true })
mkdirSync(bob.workspaceRoot, { recursive: true })

describe('perAccountOptions:按账号派生', () => {
  it('realm 与工作区来自 AccountContext,dirOf 恒指向本账号工作区', () => {
    const base: TasksOptions = { realm: 'Mr.Ma', tenantRoot: '/srv/workspaces', dirOf: () => '/wrong' }
    const { realm, workspaceRoot, options } = perAccountOptions(base, alice)
    expect(realm).toBe('alice')
    expect(workspaceRoot).toBe(alice.workspaceRoot)
    expect(options.dirOf?.('anything')).toBe(alice.workspaceRoot)
    expect(options.realm).toBeUndefined()
    expect(options.tenantRoot).toBeUndefined()
  })

  it('★工作区目录不存在 → dirOf 返回 undefined(fail-closed,不把 cwd/共享目录当工作区)', () => {
    const ghost: AccountContext = { realm: 'ghost', ownerId: 3, workspaceRoot: join(root, 'ghost') }
    expect(perAccountOptions({ realm: 'Mr.Ma' }, ghost).options.dirOf?.('ghost')).toBeUndefined()
  })

  it('★丢弃部署注入的 masterId:每个账号的 master 由 realm 确定性派生', () => {
    const base: TasksOptions = { realm: 'Mr.Ma', masterId: 'orchestrator-Mr.Ma' }
    expect(perAccountOptions(base, alice).options.masterId).toBeUndefined()
    expect(perAccountOptions(base, bob).options.masterId).toBeUndefined()
  })

  it('★丢弃部署级 modelPolicy/resolveExecutionModel,改由账号端口提供(策略真值在账号工作区)', () => {
    const deployPolicy = { read: () => undefined } as unknown as NonNullable<TasksOptions['modelPolicy']>
    const base: TasksOptions = {
      modelPolicy: deployPolicy,
      resolveExecutionModel: () => ({ error: '部署级占位' }),
    }
    const bare = perAccountOptions(base, alice)
    expect(bare.options.modelPolicy).toBeUndefined()
    expect(bare.options.resolveExecutionModel).toBeUndefined()

    const withAccount = perAccountOptions(base, alice, {
      modelPolicyFor: account => (
        account.realm === 'alice' ? deployPolicy : undefined
      ) as NonNullable<TasksOptions['modelPolicy']>,
      resolveExecutionModelFor: account => () => ({ error: `no-model-for-${account.realm}` }),
    })
    expect(withAccount.options.modelPolicy).toBe(deployPolicy)
    expect(withAccount.options.resolveExecutionModel?.('code', 'simple')).toEqual({ error: 'no-model-for-alice' })
  })

  it('共享端口原样透传(sessionHost/channels/scope 等不被账号派生触碰)', () => {
    const channels = { available: () => true, channelAllowed: () => true, send: () => Promise.resolve('sent' as const) }
    const base: TasksOptions = { realm: 'Mr.Ma', channels, passIntervalMs: 1234, effort: 'compare' }
    const { options } = perAccountOptions(base, bob)
    expect(options.channels).toBe(channels)
    expect(options.passIntervalMs).toBe(1234)
    expect(options.effort).toBe('compare')
  })

  it('sessionOwner 缺省不注入(createTasks 自以 realm 为主人);显式端口按账号覆盖', () => {
    const base: TasksOptions = { realm: 'Mr.Ma', sessionOwner: () => ({ source: 'webchat', id: 'deploy-owner' }) }
    // 部署级 sessionOwner 是单账号时代的接线,多账号保留但由 actorFor 覆盖为账号主人。
    const bare = perAccountOptions(base, alice)
    expect(bare.options.sessionOwner?.('orchestrator-alice')?.id).toBe('deploy-owner')
    const routed = perAccountOptions(base, alice, { actorFor: account => ({ source: 'webchat', id: account.realm }) })
    expect(routed.options.sessionOwner?.('orchestrator-alice')).toEqual({ source: 'webchat', id: 'alice' })
  })

  it('★给 modelCatalog 即自动装配模型端口(设置面与解析器共享同一快照)', () => {
    const base: TasksOptions = { realm: 'Mr.Ma' }
    const catalog = { capabilitiesOf: () => undefined }
    const derived = perAccountOptions(base, alice, { modelCatalog: () => catalog })
    expect(derived.options.modelPolicy).toBeDefined()
    expect(typeof derived.options.resolveExecutionModel).toBe('function')
    // 两账号各自一份快照(策略文件在各自工作区)。
    const other = perAccountOptions(base, bob, { modelCatalog: () => catalog })
    expect(other.options.modelPolicy).not.toBe(derived.options.modelPolicy)
    // 解析器与快照同源:空策略下解析报「没有选择」而不是抛错。
    const result = derived.options.resolveExecutionModel?.('simple', undefined)
    expect(result !== undefined && 'error' in result).toBe(true)
  })

  it('显式 modelPolicyFor / resolveExecutionModelFor 优先于自动装配(逃生口)', () => {
    const custom = { read: () => undefined } as unknown as NonNullable<TasksOptions['modelPolicy']>
    const derived = perAccountOptions({ realm: 'Mr.Ma' }, alice, {
      modelCatalog: () => ({ capabilitiesOf: () => undefined }),
      modelPolicyFor: () => custom,
      resolveExecutionModelFor: () => () => ({ error: 'custom' }),
    })
    expect(derived.options.modelPolicy).toBe(custom)
    expect(derived.options.resolveExecutionModel?.('simple', undefined)).toEqual({ error: 'custom' })
  })

  it('两账号派生出的选项互不共享可变引用(除共享端口)', () => {
    const base: TasksOptions = { realm: 'Mr.Ma' }
    const a = perAccountOptions(base, alice)
    const b = perAccountOptions(base, bob)
    expect(a.options).not.toBe(b.options)
    expect(a.options.dirOf).not.toBe(b.options.dirOf)
    expect(a.realm).not.toBe(b.realm)
  })

  it('清理临时工作区', () => {
    rmSync(root, { recursive: true, force: true })
    expect(perAccountOptions({ realm: 'Mr.Ma' }, alice).options.dirOf?.('alice')).toBeUndefined()
  })
})
