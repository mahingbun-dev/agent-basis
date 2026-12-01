/**
 * 60 号 WP8 接线:多账号形态自派生 + access 账号目录服务。
 *
 * 这组用例的**唯一价值**是钉住「grep 看得见、生产跑不到」的那条断链:
 * WP1-b 的 `defineMultiAccountTasksPlugin` 早已齐备,但 super 模板行加载的是包根默认导出
 * (`defineTasksPlugin()`),没有任何部署用到多账号工厂——与「worker 工具面无消费方」
 * 「resolveExecutionModel 无消费方」同类的静默失效。
 *
 * 现在的判据:either access 提供了 `eternaAccounts`(→ 自动多账号),or 没提供
 * (→ 单账号逐字不变)。两侧都必须被证明,且**服务缺方法时不得半启用**。
 */
import { describe, expect, it } from 'vitest'
import { accountDirectoryFromContext, multiAccountOptionsFrom, ACCOUNTS_SERVICE_ID } from '../src/session/account-directory.ts'
import type { Context } from '@deepseek-ai/cordis'

/** 只带 reflect 的假 ctx(直读会抛——验证双路反射兜底)。 */
const ctxWith = (service: unknown): Context => ({
  get reflect() {
    return { get: (name: string, _strict?: boolean) => (name === ACCOUNTS_SERVICE_ID ? service : undefined) }
  },
}) as unknown as Context

/** 直读会抛的 ctx(模拟 filtered ctx)。 */
const throwingCtx = (service: unknown): Context => new Proxy({}, {
  get(_target, key) {
    if (key === 'reflect') return { get: (name: string) => (name === ACCOUNTS_SERVICE_ID ? service : undefined) }
    throw new Error('filtered ctx')
  },
}) as unknown as Context

const account = (realm: string, ownerId = 1) => ({ realm, ownerId, workspaceRoot: `/w/${realm}` })

describe('accountDirectoryFromContext 的双路反射', () => {
  it('reflect 兜底读到完整服务', () => {
    const service = { list: () => [], ofSession: () => undefined }
    expect(accountDirectoryFromContext(ctxWith(service))).toBe(service)
  })

  it('直读抛错(filtered ctx)仍能经 reflect 拿到', () => {
    const service = { list: () => [], ofSession: () => undefined }
    expect(accountDirectoryFromContext(throwingCtx(service))).toBe(service)
  })

  it('★服务缺 list/ofSession 即视为未就绪:不得半启用(否则账号解析全失败)', () => {
    expect(accountDirectoryFromContext(ctxWith({ list: () => [] }))).toBeUndefined()
    expect(accountDirectoryFromContext(ctxWith({ ofSession: () => undefined }))).toBeUndefined()
    expect(accountDirectoryFromContext(ctxWith({}))).toBeUndefined()
  })

  it('服务完全缺席 = 单账号部署(返回 undefined)', () => {
    expect(accountDirectoryFromContext(ctxWith(undefined))).toBeUndefined()
  })
})

describe('multiAccountOptionsFrom 只填账号差异', () => {
  const directory = {
    list: () => [account('alice', 1), account('bob', 2)],
    ofSession: (id: string) => (id === 's-a' ? account('alice', 1) : undefined),
    pinned: (realm: string) => realm === 'bob',
  }

  it('accounts/directory/pinned 都接到服务', () => {
    const options = multiAccountOptionsFrom(directory, undefined)
    expect(options.accounts?.().map(item => item.realm)).toEqual(['alice', 'bob'])
    expect(options.directory.accountOfSession('s-a')?.realm).toBe('alice')
    expect(options.directory.accountOfSession('s-z')).toBeUndefined()
    expect(options.pinned?.(account('bob'), { masterId: 'm' })).toBe(true)
    expect(options.pinned?.(account('alice'), { masterId: 'm' })).toBe(false)
  })

  it('显式 catalogOf 才填 modelCatalog;缺席不伪造(装配面保留自己的端口)', () => {
    expect(multiAccountOptionsFrom(directory, undefined).modelCatalog).toBeUndefined()
    const port = { capabilitiesOf: () => undefined }
    expect(multiAccountOptionsFrom(directory, () => port).modelCatalog?.()).toBe(port)
  })

  it('★不填 modelPolicyFor/resolveExecutionModelFor:策略必须由账号工作区自动装配', () => {
    const options = multiAccountOptionsFrom(directory, undefined)
    expect(options.modelPolicyFor).toBeUndefined()
    expect(options.resolveExecutionModelFor).toBeUndefined()
  })
})
