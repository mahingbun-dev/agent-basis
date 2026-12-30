/**
 * 81/82 O5/O7:session/attachment RPC 归属校验(tenant 守卫层)。
 * 真实 store + session,服务用记录器替身(同 tenant.spec.ts harness)。
 * 覆盖 I6/I7/I16/I22/I23 与畸形载荷/平铺参数/管理员/配置关闭。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import { RPC_DENY_REASON } from '../src/attachment-isolation.ts'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { registerTenantGuards, type TenantFetchRegistry } from '../src/tenant.ts'

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const ID_A = `sha256:${SHA_A}`
const ID_B = `sha256:${SHA_B}`

interface RecordedCall {
  readonly service: string
  readonly method: string
  readonly params: unknown[]
}

type AttachmentIsolationOption = { guardAttachmentRpc: boolean; unknownOwner: 'deny' | 'allow' }

describe('tenant session/attachment 归属校验', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let aliceId: number
  let bobId: number
  let adminId: number
  let calls: RecordedCall[]
  let audits: AccessAuditEvent[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-attiso-rpc-'))
    store = new UserStore(join(dir, 'users.db'))
    session = new SessionService(Buffer.from('tenant-secret-tenant-secret-000'))
    calls = []
    audits = []
    aliceId = store.createUserWithSuffix({ account: 'alice', password: 'password8' }).user.id
    bobId = store.createUserWithSuffix({ account: 'bob', password: 'password8' }).user.id
    adminId = store.createUserWithSuffix({ account: 'admin', password: 'password8', role: 'admin' }).user.id
    store.recordSession('s-alice', aliceId, null)
    store.recordSession('s-bob', bobId, null)
    store.recordSession('s-admin', adminId, null)
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  interface Mounted {
    call: (account: 'alice' | 'bob' | 'admin' | undefined, payloadArgs: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>
  }

  function mount(attachmentIsolation?: AttachmentIsolationOption): Mounted {
    const routes = new Map<string, { fetch: (request: Request) => Promise<Response> }>()
    const services: Record<string, Record<string, (...args: unknown[]) => unknown>> = {
      sessionController: {
        attachment: (request: unknown) => {
          calls.push({ service: 'sessionController', method: 'attachment', params: [request] })
          const ref = (request as { attachment?: { attachmentId?: unknown } } | undefined)?.attachment
          const attachmentId = ref?.attachmentId
          if (typeof attachmentId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(attachmentId)) {
            throw new Error('session/attachment-invalid')
          }
          return { attachment: { attachmentId, name: 'a.png' }, data: 'aGVsbG8=' }
        },
      },
    }
    const reflect = { get: (key: string): unknown => services[key] }
    const registry: TenantFetchRegistry = {
      register: (route) => {
        routes.set(route.path, route)
        return () => Promise.resolve()
      },
    }
    registerTenantGuards({
      store,
      session,
      reflect,
      tenantRoot: join(dir, 'workspaces'),
      audit: (event) => { audits.push(event) },
      ...(attachmentIsolation === undefined ? {} : { attachmentIsolation }),
    }, { fetch: registry })

    const ids: Record<string, number> = { alice: aliceId, bob: bobId, admin: adminId }
    async function call(
      account: 'alice' | 'bob' | 'admin' | undefined,
      payloadArgs: Record<string, unknown>,
    ): Promise<Record<string, unknown> | undefined> {
      const handler = routes.get('/api/session/attachment')
      if (handler === undefined) throw new Error('route not registered')
      let cookie: string | undefined
      if (account !== undefined) {
        const user = store.getUserById(ids[account] ?? 0)
        cookie = `eterna_session=${session.issue({ userId: ids[account] ?? 0, passwordVersion: user?.passwordVersion ?? 1 })}`
      }
      const request = new Request('http://app.local/api/session/attachment', {
        method: 'POST',
        headers: cookie === undefined
          ? { 'content-type': 'application/json' }
          : { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 't1',
          method: 'session/attachment',
          payload: { args: payloadArgs },
        }),
      })
      const response = await handler.fetch(request)
      const text = await response.text()
      try {
        return JSON.parse(text) as Record<string, unknown>
      } catch {
        return undefined
      }
    }
    return { call }
  }

  function requestOf(sessionId: string, attachmentId: string): { request: Record<string, unknown> } {
    return { request: { sessionId, attachment: { attachmentId, name: 'a.png', mediaType: 'image/png' } } }
  }

  it('I6: bob 用自己的会话读 alice 的附件 → tenant/denied 固定文案,不调上游,写 other-account 审计', async () => {
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'image', account: 'alice', sessionId: 's-alice', name: 'a.png' })
    const { call } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' })
    const before = calls.length
    const denied = await call('bob', requestOf('s-bob', ID_A))
    expect(denied?.result).toEqual({
      ok: false,
      error: { code: 'tenant/denied', message: RPC_DENY_REASON, details: {} },
    })
    expect(RPC_DENY_REASON).toBe('附件不存在或不属于你')
    expect(calls.length).toBe(before)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      kind: 'access.attachment-isolation',
      account: 'bob',
      ok: false,
      detail: {
        decision: 'deny',
        surface: 'rpc',
        objectId: ID_A,
        reason: 'other-account',
        ownerAccounts: ['alice'],
        sessionId: 's-bob',
      },
    })
    expect(JSON.stringify(denied)).not.toContain('alice')
  })

  it('I7: alice 读自己的附件放行(含 request-image 种类);不写审计', async () => {
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'image', account: 'alice', sessionId: 's-alice', name: 'a.png' })
    store.recordAttachmentOwner({ attachmentId: ID_B, kind: 'request-image', account: 'alice', sessionId: 's-alice', name: 'r.png' })
    const { call } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' })
    for (const id of [ID_A, ID_B]) {
      const ok = await call('alice', requestOf('s-alice', id))
      expect(ok?.result).toEqual({
        ok: true,
        value: { attachment: { attachmentId: id, name: 'a.png' }, data: 'aGVsbG8=' },
      })
    }
    expect(calls).toHaveLength(2)
    expect(audits).toHaveLength(0)
  })

  it('多 owner(同一内容两账号保存)双方均可读', async () => {
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'image', account: 'alice', sessionId: null, name: null })
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'image', account: 'bob', sessionId: null, name: null })
    const { call } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' })
    expect((await call('bob', requestOf('s-bob', ID_A)))?.result).toMatchObject({ ok: true })
    expect((await call('alice', requestOf('s-alice', ID_A)))?.result).toMatchObject({ ok: true })
    expect(audits).toHaveLength(0)
  })

  it('会话归属先于附件归属:bob 用 alice 的会话 id 被拒', async () => {
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'image', account: 'alice', sessionId: 's-alice', name: null })
    const { call } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' })
    const denied = await call('bob', requestOf('s-alice', ID_A))
    expect(JSON.stringify(denied)).toContain('会话不存在或不属于你')
    expect(JSON.stringify(denied)).not.toContain(RPC_DENY_REASON)
    expect(calls).toHaveLength(0)
    expect(audits).toHaveLength(0)
  })

  it('I22: 无归属对象按 unknownOwner(deny 拒/allow 放行且仍拒他人对象)', async () => {
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'image', account: 'alice', sessionId: null, name: null })
    const denyMounted = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' })
    const denied = await denyMounted.call('bob', requestOf('s-bob', ID_B))
    expect(denied?.result).toEqual({
      ok: false,
      error: { code: 'tenant/denied', message: RPC_DENY_REASON, details: {} },
    })
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      account: 'bob',
      ok: false,
      detail: { decision: 'deny', surface: 'rpc', objectId: ID_B, reason: 'unknown-owner', sessionId: 's-bob' },
    })
    expect((audits[0]?.detail as Record<string, unknown>).ownerAccounts).toBeUndefined()
    expect(calls).toHaveLength(0)

    audits = []
    const allowMounted = mount({ guardAttachmentRpc: true, unknownOwner: 'allow' })
    const allowed = await allowMounted.call('bob', requestOf('s-bob', ID_B))
    expect(allowed?.result).toMatchObject({ ok: true })
    expect(calls).toHaveLength(1)
    expect(audits).toHaveLength(0)
    // 配置只管无归属:他人对象仍拒
    const otherDenied = await allowMounted.call('bob', requestOf('s-bob', ID_A))
    expect(otherDenied?.result).toEqual({
      ok: false,
      error: { code: 'tenant/denied', message: RPC_DENY_REASON, details: {} },
    })
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ detail: { reason: 'other-account', ownerAccounts: ['alice'] } })
  })

  it('I16: 管理员不拦截,每次读取写 allow+admin 审计(不采样)', async () => {
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'image', account: 'alice', sessionId: null, name: null })
    const { call } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' })
    const foreign = await call('admin', requestOf('s-admin', ID_A))
    expect(foreign?.result).toMatchObject({ ok: true })
    const unknown = await call('admin', requestOf('s-admin', ID_B))
    expect(unknown?.result).toMatchObject({ ok: true })
    expect(calls).toHaveLength(2)
    expect(audits).toHaveLength(2)
    expect(audits[0]).toMatchObject({
      kind: 'access.attachment-isolation',
      account: 'admin',
      ok: true,
      detail: { decision: 'allow', admin: true, surface: 'rpc', objectId: ID_A, sessionId: 's-admin' },
    })
    expect(audits[1]).toMatchObject({ ok: true, detail: { decision: 'allow', admin: true, objectId: ID_B } })
  })

  it('I23: guardAttachmentRpc:false 不做附件校验也不写审计;缺省配置按默认开启(deny)', async () => {
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'image', account: 'alice', sessionId: null, name: null })
    audits = []
    calls = []
    const disabled = mount({ guardAttachmentRpc: false, unknownOwner: 'deny' })
    const passed = await disabled.call('bob', requestOf('s-bob', ID_A))
    expect(passed?.result).toMatchObject({ ok: true })
    expect(calls).toHaveLength(1)
    expect(audits).toHaveLength(0)

    audits = []
    calls = []
    const defaulted = mount(undefined)
    const denied = await defaulted.call('bob', requestOf('s-bob', ID_A))
    expect(denied?.result).toEqual({
      ok: false,
      error: { code: 'tenant/denied', message: RPC_DENY_REASON, details: {} },
    })
    expect(calls).toHaveLength(0)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ ok: false, detail: { decision: 'deny', reason: 'other-account' } })
  })

  it('I22: 畸形/缺失 attachment 保持上游 session/attachment-invalid(不写隔离审计)', async () => {
    const { call } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' })
    const badRefs: Record<string, unknown>[] = [
      { request: { sessionId: 's-bob' } },
      { request: { sessionId: 's-bob', attachment: null } },
      { request: { sessionId: 's-bob', attachment: { attachmentId: 'sha256:xyz' } } },
      { request: { sessionId: 's-bob', attachment: { attachmentId: `sha256:${'A'.repeat(64)}` } } },
      { request: { sessionId: 's-bob', attachment: { attachmentId: 42 } } },
      { request: { sessionId: 's-bob', attachment: 'not-an-object' } },
    ]
    for (const payload of badRefs) {
      const res = await call('bob', payload)
      expect(res?.result).toMatchObject({
        ok: false,
        error: { code: 'gateway/internal', message: 'session/attachment-invalid', details: {} },
      })
    }
    expect(audits).toHaveLength(0)
    // 管理员 + 畸形:同样交上游
    const adminBad = await call('admin', { request: { sessionId: 's-admin' } })
    expect(adminBad?.result).toMatchObject({
      ok: false,
      error: { code: 'gateway/internal', message: 'session/attachment-invalid', details: {} },
    })
    expect(audits).toHaveLength(0)
  })

  it('args 平铺载荷(无 request 包装)也校验归属', async () => {
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'file', account: 'alice', sessionId: null, name: null })
    const { call } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' })
    const flat = { sessionId: 's-bob', attachment: { attachmentId: ID_A } }
    const denied = await call('bob', flat)
    expect(denied?.result).toEqual({
      ok: false,
      error: { code: 'tenant/denied', message: RPC_DENY_REASON, details: {} },
    })
    const ok = await call('alice', { sessionId: 's-alice', attachment: { attachmentId: ID_A } })
    expect(ok?.result).toMatchObject({ ok: true })
  })
})
