/**
 * 81/82 O5/O7:session/attachment RPC 归属校验(tenant 守卫层)。
 * 真实 store + session,服务用记录器替身(同 tenant.spec.ts harness)。
 * 覆盖 I6/I7/I16/I22/I23 与畸形载荷/平铺参数/管理员/配置关闭;
 * 第二轮复核:B-1 宿主服务包装、B-3 malformed/B-4 prompt 与 subagents 附件校验。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentStore, type AttachmentAdmissionPart } from '@deepseek-ai/dsh-attachment'
import type { AccessAuditEvent } from '../src/audit.ts'
import { RPC_DENY_REASON } from '../src/attachment-isolation.ts'
import { DEFAULT_ATTACHMENT_ISOLATION_CONFIG, installAttachmentServiceWraps, runWithInternalHostCall, type AttachmentIsolationDeps } from '../src/attachment-guard.ts'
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
type ExtraServices = Record<string, Record<string, (...args: unknown[]) => unknown>>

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
    call: (
      account: 'alice' | 'bob' | 'admin' | undefined,
      payloadArgs: Record<string, unknown>,
      routePath?: string,
    ) => Promise<Record<string, unknown> | undefined>
  }

  function mount(attachmentIsolation?: AttachmentIsolationOption, extraServices: ExtraServices = {}): Mounted {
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
        prompt: (request: unknown) => {
          calls.push({ service: 'sessionController', method: 'prompt', params: [request] })
          return { accepted: true }
        },
      },
      ...extraServices,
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
      routePath = '/api/session/attachment',
    ): Promise<Record<string, unknown> | undefined> {
      const handler = routes.get(routePath)
      if (handler === undefined) throw new Error(`route not registered: ${routePath}`)
      let cookie: string | undefined
      if (account !== undefined) {
        const user = store.getUserById(ids[account] ?? 0)
        cookie = `eterna_session=${session.issue({ userId: ids[account] ?? 0, passwordVersion: user?.passwordVersion ?? 1 })}`
      }
      const rpcMethod = routePath.replace(/^\/api\//, '')
      const request = new Request(`http://app.local${routePath}`, {
        method: 'POST',
        headers: cookie === undefined
          ? { 'content-type': 'application/json' }
          : { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 't1',
          method: rpcMethod,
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

  it('I22/B-3: attachment 缺失/null/非对象交上游 invalid;对象存在但 attachmentId 畸形(含数组/数字/大写)malformed 拒绝并审计', async () => {
    const { call } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' })
    const upstreamInvalid: Record<string, unknown>[] = [
      { request: { sessionId: 's-bob' } },
      { request: { sessionId: 's-bob', attachment: null } },
      { request: { sessionId: 's-bob', attachment: 'not-an-object' } },
      { request: { sessionId: 's-bob', attachment: [ID_A] } },
    ]
    for (const payload of upstreamInvalid) {
      const res = await call('bob', payload)
      expect(res?.result, JSON.stringify(payload)).toMatchObject({
        ok: false,
        error: { code: 'gateway/internal', message: 'session/attachment-invalid', details: {} },
      })
    }
    expect(audits).toHaveLength(0)
    expect(calls).toHaveLength(upstreamInvalid.length)
    // B-3:附件对象存在但 id 非规范 → malformed fail-closed(含数组注入/数字/大写/畸形)
    const malformed: Record<string, unknown>[] = [
      { request: { sessionId: 's-bob', attachment: { attachmentId: 'sha256:xyz' } } },
      { request: { sessionId: 's-bob', attachment: { attachmentId: `sha256:${'A'.repeat(64)}` } } },
      { request: { sessionId: 's-bob', attachment: { attachmentId: 42 } } },
      { request: { sessionId: 's-bob', attachment: { attachmentId: [ID_A] } } },
      { request: { sessionId: 's-bob', attachment: { attachmentId: { toString: () => ID_A } } } },
      { request: { sessionId: 's-bob', attachment: {} } },
    ]
    for (const payload of malformed) {
      const before = audits.length
      const res = await call('bob', payload)
      expect(res?.result, JSON.stringify(payload)).toEqual({
        ok: false,
        error: { code: 'tenant/denied', message: RPC_DENY_REASON, details: {} },
      })
      expect(audits).toHaveLength(before + 1)
      expect(audits.at(-1)).toMatchObject({
        account: 'bob', ok: false, detail: { decision: 'deny', surface: 'rpc', reason: 'malformed' },
      })
    }
    expect(calls).toHaveLength(upstreamInvalid.length)
    // 管理员 + attachment 缺失:仍交上游
    const adminBad = await call('admin', { request: { sessionId: 's-admin' } })
    expect(adminBad?.result).toMatchObject({
      ok: false,
      error: { code: 'gateway/internal', message: 'session/attachment-invalid', details: {} },
    })
    // 管理员 + 畸形 id 同样 fail-closed(malformed 先于 admin)
    audits = []
    const adminMalformed = await call('admin', { request: { sessionId: 's-admin', attachment: { attachmentId: 42 } } })
    expect(adminMalformed?.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    expect(audits.at(-1)).toMatchObject({ account: 'admin', ok: false, detail: { reason: 'malformed' } })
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

  it('B-4:session/prompt 引用他人附件整条拒绝并审计;本人/管理员按规则放行', async () => {
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'image', account: 'alice', sessionId: 's-alice', name: 'a.png' })
    const { call } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' })
    const foreign = { request: { sessionId: 's-bob', content: [
      { type: 'text', text: 'hi' },
      { type: 'image', attachment: { attachmentId: ID_A, name: 'a.png', mediaType: 'image/png' } },
    ] } }
    const denied = await call('bob', foreign, '/api/session/prompt')
    expect(denied?.result).toEqual({
      ok: false,
      error: { code: 'tenant/denied', message: RPC_DENY_REASON, details: {} },
    })
    expect(calls).toHaveLength(0)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      account: 'bob', ok: false,
      detail: { decision: 'deny', surface: 'rpc', objectId: ID_A, reason: 'other-account', ownerAccounts: ['alice'], sessionId: 's-bob' },
    })
    // file 类型同样校验
    audits = []
    const fileDenied = await call('bob', { request: { sessionId: 's-bob', content: [
      { type: 'file', attachment: { attachmentId: ID_A } },
    ] } }, '/api/session/prompt')
    expect(fileDenied?.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    // 畸形 attachmentId(malformed)同样拒绝,数组不逃逸
    audits = []
    const malformed = await call('bob', { request: { sessionId: 's-bob', content: [
      { type: 'image', attachment: { attachmentId: [ID_A] } },
    ] } }, '/api/session/prompt')
    expect(malformed?.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    expect(audits.at(-1)).toMatchObject({ detail: { reason: 'malformed' } })
    // 本人引用放行到上游
    calls = []
    const own = await call('bob', { request: { sessionId: 's-bob', content: [
      { type: 'text', text: 'ok' },
    ] } }, '/api/session/prompt')
    expect(own?.result).toMatchObject({ ok: true })
    expect(calls).toHaveLength(1)
    // 管理员引用他人附件放行并写 allow+admin 审计
    audits = []
    const admin = await call('admin', { request: { sessionId: 's-admin', content: [
      { type: 'image', attachment: { attachmentId: ID_A } },
    ] } }, '/api/session/prompt')
    expect(admin?.result).toMatchObject({ ok: true })
    expect(audits[0]).toMatchObject({ account: 'admin', ok: true, detail: { decision: 'allow', admin: true, objectId: ID_A } })
    // 他人会话先被会话归属拒绝(不写附件审计)
    audits = []
    const otherSession = await call('bob', { request: { sessionId: 's-alice', content: [
      { type: 'image', attachment: { attachmentId: ID_A } },
    ] } }, '/api/session/prompt')
    expect(JSON.stringify(otherSession?.result)).toContain('会话不存在或不属于你')
    expect(audits).toHaveLength(0)
  })

  it('B-4:subagents/prompt 校验 childSessionId 归属与 content 附件,通过后转发 request 给 subagents.prompt', async () => {
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'image', account: 'alice', sessionId: 's-alice', name: 'a.png' })
    store.recordSession('s-child-alice', aliceId, null)
    store.recordSession('s-child-bob', bobId, null)
    const subagents = {
      prompt: (request: unknown) => {
        calls.push({ service: 'subagents', method: 'prompt', params: [request] })
        return { accepted: true }
      },
    }
    const { call } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' }, { subagents })
    // 非本人子会话拒绝
    const foreignChild = await call('bob', { request: { childSessionId: 's-child-alice', content: [] } }, '/api/subagents/prompt')
    expect(JSON.stringify(foreignChild?.result)).toContain('会话不存在或不属于你')
    expect(calls).toHaveLength(0)
    expect(audits.at(-1)).toMatchObject({ kind: 'access.tenant', account: 'bob', detail: { action: 'subagents.prompt.denied', reason: 'owner' } })
    // 缺 childSessionId 拒绝
    audits = []
    const missing = await call('bob', { request: { content: [] } }, '/api/subagents/prompt')
    expect(JSON.stringify(missing?.result)).toContain('会话不存在或不属于你')
    // 本人子会话但引用他人附件拒绝
    audits = []
    const foreignAttachment = await call('bob', { request: { childSessionId: 's-child-bob', content: [
      { type: 'image', attachment: { attachmentId: ID_A } },
    ] } }, '/api/subagents/prompt')
    expect(foreignAttachment?.result).toEqual({
      ok: false,
      error: { code: 'tenant/denied', message: RPC_DENY_REASON, details: {} },
    })
    expect(calls).toHaveLength(0)
    expect(audits[0]).toMatchObject({
      account: 'bob', ok: false, detail: { reason: 'other-account', objectId: ID_A, sessionId: 's-child-bob' },
    })
    // 本人子会话 + 无外部附件:转发(含平铺参数)
    calls = []
    audits = []
    const ok = await call('bob', { request: { childSessionId: 's-child-bob', content: [{ type: 'text', text: 'go' }] } }, '/api/subagents/prompt')
    expect(ok?.result).toMatchObject({ ok: true, value: { accepted: true } })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.service).toBe('subagents')
    expect(calls[0]?.params[0]).toMatchObject({ childSessionId: 's-child-bob' })
    // 子服务缺失拒不足(失败帧)而非放行
    const { call: callNoSvc } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' })
    const noSvc = await callNoSvc('bob', { request: { childSessionId: 's-child-bob', content: [] } }, '/api/subagents/prompt')
    expect(noSvc?.result).toMatchObject({ ok: false })
  })

  it('B-1:宿主 workspaceFiles.readBytes 库路径必拒+审计,officeKit.render 普通用户仅本人工作区放行、库内必拒+审计', () => {
    const storeRoot = join(dir, 'data', 'attachments', 'v1')
    const cacheRoot = join(dir, 'data', 'cache', 'attachments')
    const tenantRoot = join(dir, 'workspaces')
    const bobRoot = join(tenantRoot, 'bob')
    const bobWs = join(bobRoot, 'ws')
    for (const path of [storeRoot, cacheRoot, bobRoot, bobWs]) mkdirSync(path, { recursive: true })
    const objectPath = join(storeRoot, 'objects', 'aa', SHA_A)
    mkdirSync(join(storeRoot, 'objects', 'aa'), { recursive: true })
    writeFileSync(objectPath, 'secret')
    const wsPath = join(bobWs, 'ok.txt')
    writeFileSync(wsPath, 'ok')
    const hostAudits: AccessAuditEvent[] = []
    const workspaceFiles = {
      readBytes(...args: unknown[]) { void args; return Buffer.from('data') },
      read(...args: unknown[]) { void args; return 'text' },
      stat(...args: unknown[]) { void args; return { size: 1 } },
    }
    const officeKit = { render(...args: unknown[]) { void args; return Buffer.from('pdf') } }
    const deps: AttachmentIsolationDeps = {
      store,
      sessionOwner: id => store.sessionOwner(id),
      accountOf: id => store.getUserById(id)?.account,
      roots: { store: storeRoot, cache: cacheRoot },
      cwdOf: () => bobRoot,
      currentSessionId: () => undefined,
      env: { DSH_HOME: join(dir, 'data'), HOME: dir },
      config: DEFAULT_ATTACHMENT_ISOLATION_CONFIG,
      accountRootOf: account => join(tenantRoot, account),
      tenantRoot,
      workspaceRootsOfOwner: userId => (userId === bobId ? [bobWs] : []),
      workspaceFiles,
      officeKit,
    }
    const wraps = installAttachmentServiceWraps(deps, (record) => {
      hostAudits.push({
        kind: 'access.attachment-isolation',
        account: String(record.account),
        ok: Boolean(record.ok),
        detail: record,
      })
    })
    const bobCtx = { ctx: { invocation: { peer: { principal: { kind: 'eterna-user', userId: bobId } } } } }
    const adminCtx = { ctx: { invocation: { peer: { principal: { kind: 'eterna-user', userId: adminId } } } } }
    try {
      // workspaceFiles.readBytes 库路径必拒 + attachment-store 审计
      expect(() => workspaceFiles.readBytes.call(bobCtx, { workspaceRoot: bobWs }, objectPath)).toThrow(/该路径不可访问/)
      expect(hostAudits.at(-1)).toMatchObject({
        account: 'bob', ok: false,
        detail: { surface: 'host', tool: 'workspaceFiles.readBytes', decision: 'deny', reason: 'attachment-store', objectId: ID_A },
      })
      // 租户外路径拒绝 + outside-tenant 审计
      expect(() => workspaceFiles.read.call(bobCtx, { workspaceRoot: bobWs }, '/etc/passwd')).toThrow(/该路径不可访问/)
      expect(hostAudits.at(-1)).toMatchObject({ detail: { tool: 'workspaceFiles.read', reason: 'outside-tenant' } })
      // 本人工作区放行且不写审计
      const before = hostAudits.length
      expect(workspaceFiles.readBytes.call(bobCtx, { workspaceRoot: bobWs }, wsPath)).toEqual(Buffer.from('data'))
      expect(hostAudits).toHaveLength(before)
      // /api/officeKit/render 对应的服务入口(M-5):普通用户本人工作区文件放行;库内拒绝+审计
      expect(officeKit.render.call(bobCtx, {}, wsPath)).toEqual(Buffer.from('pdf'))
      expect(() => officeKit.render.call(bobCtx, { workspaceRoot: bobWs }, objectPath)).toThrow(/该路径不可访问/)
      expect(hostAudits.at(-1)).toMatchObject({
        account: 'bob', ok: false,
        detail: { surface: 'host', tool: 'officeKit.render', decision: 'deny', reason: 'attachment-store', objectId: ID_A },
      })
      expect(officeKit.render.call(adminCtx, {}, objectPath)).toEqual(Buffer.from('pdf'))
      expect(hostAudits.at(-1)).toMatchObject({
        account: 'admin', ok: true, detail: { surface: 'host', tool: 'officeKit.render', decision: 'allow', admin: true },
      })
      // B-1:无 principal 的插件 ctx 调用 fail-closed(不再直通);仅显式内部白名单放行
      expect(() => workspaceFiles.read.call({}, { workspaceRoot: bobWs }, objectPath)).toThrow(/该路径不可访问/)
      expect(hostAudits.at(-1)).toMatchObject({
        ok: false,
        detail: { surface: 'host', tool: 'workspaceFiles.read', decision: 'deny', reason: 'guard-error' },
      })
      expect(runWithInternalHostCall(() => workspaceFiles.read.call({}, { workspaceRoot: bobWs }, objectPath))).toBe('text')
    } finally {
      wraps.dispose()
    }
  })
  it('B-4a/m-7:真实上游 admitPromptContent 证实除 text/file 外任何带 attachment 的未知 type 都被当图片准入', async () => {
    const image = { attachmentId: ID_A, name: 'a.png', mediaType: 'image/png' as const, width: 1, height: 1, encodedBytes: 1 }
    const content = [
      { type: 'text', text: 'hi' },
      { type: 'file', attachment: image },
      { type: 'foo', attachment: image },
      { type: 'audio', attachment: image },
    ] as unknown as AttachmentAdmissionPart[]
    const admitted = await AttachmentStore.prototype.admitPromptContent.call({}, content)
    expect(admitted).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'file', attachment: image },
      { type: 'image', attachment: image },
      { type: 'image', attachment: image },
    ])
  })

  it('B-4a/m-7:未知 type 附件在 session/prompt 与 subagents/prompt(nested+平铺)均校验归属;本人引用正/负向', async () => {
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'image', account: 'alice', sessionId: 's-alice', name: 'a.png' })
    store.recordAttachmentOwner({ attachmentId: ID_B, kind: 'file', account: 'bob', sessionId: 's-bob', name: 'b.txt' })
    store.recordSession('s-child-bob', bobId, null)
    const subagents = {
      prompt: (request: unknown) => {
        calls.push({ service: 'subagents', method: 'prompt', params: [request] })
        return { accepted: true }
      },
    }
    const { call } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' }, { subagents })
    for (const type of ['foo', 'audio', 'document_custom']) {
      const denied = await call('bob', { request: { sessionId: 's-bob', content: [
        { type: 'text', text: 'hi' },
        { type, attachment: { attachmentId: ID_A } },
      ] } }, '/api/session/prompt')
      expect(denied?.result, type).toEqual({
        ok: false,
        error: { code: 'tenant/denied', message: RPC_DENY_REASON, details: {} },
      })
      expect(calls, type).toHaveLength(0)
      expect(audits.at(-1), type).toMatchObject({
        account: 'bob', ok: false,
        detail: { decision: 'deny', surface: 'rpc', reason: 'other-account', objectId: ID_A, ownerAccounts: ['alice'] },
      })
      audits = []
    }
    // 平铺 session/prompt + 畸形 unknown id 也拒绝
    const flatMalformed = await call('bob', { sessionId: 's-bob', content: [
      { type: 'foo', attachment: { attachmentId: [ID_A] } },
    ] }, '/api/session/prompt')
    expect(flatMalformed?.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    expect(audits.at(-1)).toMatchObject({ detail: { reason: 'malformed' } })
    expect(calls).toHaveLength(0)
    audits = []
    // 本人未知 type 引用正向放行并调上游
    const ownUnknown = await call('bob', { request: { sessionId: 's-bob', content: [
      { type: 'foo', attachment: { attachmentId: ID_B } },
    ] } }, '/api/session/prompt')
    expect(ownUnknown?.result).toMatchObject({ ok: true })
    expect(calls).toHaveLength(1)
    expect(audits).toHaveLength(0)
    calls = []
    // subagents/prompt nested 未知 type 他人附件拒绝(nested content)
    audits = []
    const nestedDenied = await call('bob', { request: { childSessionId: 's-child-bob', content: [
      { type: 'weird', attachment: { attachmentId: ID_A } },
    ] } }, '/api/subagents/prompt')
    expect(nestedDenied?.result).toEqual({
      ok: false,
      error: { code: 'tenant/denied', message: RPC_DENY_REASON, details: {} },
    })
    expect(calls).toHaveLength(0)
    expect(audits.at(-1)).toMatchObject({
      account: 'bob', ok: false, detail: { reason: 'other-account', objectId: ID_A, sessionId: 's-child-bob' },
    })
    // subagents/prompt 平铺(无 request 包装)未知 type 他人附件拒绝
    audits = []
    const flatDenied = await call('bob', { childSessionId: 's-child-bob', content: [
      { type: 'weird', attachment: { attachmentId: ID_A } },
    ] }, '/api/subagents/prompt')
    expect(flatDenied?.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    expect(calls).toHaveLength(0)
    expect(audits.at(-1)).toMatchObject({ detail: { reason: 'other-account', objectId: ID_A } })
    // subagents/prompt nested + 平铺本人引用正向放行
    audits = []
    const nestedOwn = await call('bob', { request: { childSessionId: 's-child-bob', content: [
      { type: 'weird', attachment: { attachmentId: ID_B } },
    ] } }, '/api/subagents/prompt')
    expect(nestedOwn?.result).toMatchObject({ ok: true, value: { accepted: true } })
    expect(calls).toHaveLength(1)
    expect(audits).toHaveLength(0)
    calls = []
    const flatOwn = await call('bob', { childSessionId: 's-child-bob', content: [
      { type: 'weird', attachment: { attachmentId: ID_B } },
    ] }, '/api/subagents/prompt')
    expect(flatOwn?.result).toMatchObject({ ok: true, value: { accepted: true } })
    expect(calls).toHaveLength(1)
    expect(audits).toHaveLength(0)
    // image/file 仍正常校验(没有因未知 type 分支放松)
    calls = []
    const fileForeign = await call('bob', { request: { sessionId: 's-bob', content: [
      { type: 'file', attachment: { attachmentId: ID_A } },
    ] } }, '/api/session/prompt')
    expect(fileForeign?.result).toMatchObject({ ok: false, error: { code: 'tenant/denied' } })
    expect(calls).toHaveLength(0)
  })

  it('M-2:真实 UserStore 故障注入(drop attachment_owners)后 session/attachment、session/prompt(已知/未知 type)、subagents/prompt(含平铺)均 deny lookup-failed,unknownOwner allow 也不放', async () => {
    store.recordAttachmentOwner({ attachmentId: ID_A, kind: 'image', account: 'alice', sessionId: 's-alice', name: 'a.png' })
    store.recordSession('s-child-bob', bobId, null)
    const db = new DatabaseSync(join(dir, 'users.db'))
    try {
      db.exec('DROP TABLE attachment_owners')
    } finally {
      db.close()
    }
    expect(() => store.attachmentOwners(ID_A)).toThrow()
    expect(() => store.accountOwnsAttachment('bob', ID_A)).toThrow()
    expect(store.getUserById(bobId)?.account).toBe('bob')
    const subagents = {
      prompt: (request: unknown) => {
        calls.push({ service: 'subagents', method: 'prompt', params: [request] })
        return { accepted: true }
      },
    }
    for (const unknownOwner of ['allow', 'deny'] as const) {
      audits = []
      calls = []
      const { call } = mount({ guardAttachmentRpc: true, unknownOwner }, { subagents })
      const checks: Array<[string, Record<string, unknown>, string]> = [
        ['session/attachment', requestOf('s-bob', ID_A), '/api/session/attachment'],
        ['session/prompt image', { request: { sessionId: 's-bob', content: [{ type: 'image', attachment: { attachmentId: ID_A } }] } }, '/api/session/prompt'],
        ['session/prompt unknown', { request: { sessionId: 's-bob', content: [{ type: 'weird', attachment: { attachmentId: ID_A } }] } }, '/api/session/prompt'],
        ['subagents/prompt nested', { request: { childSessionId: 's-child-bob', content: [{ type: 'weird', attachment: { attachmentId: ID_A } }] } }, '/api/subagents/prompt'],
        ['subagents/prompt flat', { childSessionId: 's-child-bob', content: [{ type: 'weird', attachment: { attachmentId: ID_A } }] }, '/api/subagents/prompt'],
      ]
      for (const [label, payload, path] of checks) {
        const before = audits.length
        const res = await call('bob', payload, path)
        expect(res?.result, `${unknownOwner}:${label}`).toEqual({
          ok: false,
          error: { code: 'tenant/denied', message: RPC_DENY_REASON, details: {} },
        })
        expect(audits, `${unknownOwner}:${label}`).toHaveLength(before + 1)
        expect(audits.at(-1), `${unknownOwner}:${label}`).toMatchObject({
          account: 'bob', ok: false,
          detail: { decision: 'deny', surface: 'rpc', reason: 'lookup-failed', objectId: ID_A },
        })
        expect((audits.at(-1)?.detail as Record<string, unknown>).reason, label).not.toBe('unknown-owner')
      }
      expect(calls, unknownOwner).toHaveLength(0)
    }
  })

  it('m-E:args.request 为 null/数组等非对象时不抛 TypeError(hasOwnProperty 安全),按平铺参数正常校验与调用', async () => {
    store.recordSession('s-child-bob', bobId, null)
    const subagents = {
      prompt: (request: unknown) => {
        calls.push({ service: 'subagents', method: 'prompt', params: [request] })
        return { accepted: true }
      },
    }
    const { call } = mount({ guardAttachmentRpc: true, unknownOwner: 'deny' }, { subagents })
    for (const bad of [null, [], 'text', 42]) {
      calls = []
      const promptReply = await call('bob', {
        request: bad,
        sessionId: 's-bob',
        content: [{ type: 'text', text: 'hi' }],
      }, '/api/session/prompt')
      expect(promptReply, String(bad)).toEqual({ type: 'server-response', rpcId: 't1', result: { ok: true, value: { accepted: true } } })
      expect(calls, String(bad)).toEqual([
        { service: 'sessionController', method: 'prompt', params: [{ request: bad, sessionId: 's-bob', content: [{ type: 'text', text: 'hi' }] }] },
      ])

      calls = []
      const subReply = await call('bob', {
        request: bad,
        childSessionId: 's-child-bob',
        content: [{ type: 'text', text: 'hi' }],
      }, '/api/subagents/prompt')
      expect(subReply, String(bad)).toEqual({ type: 'server-response', rpcId: 't1', result: { ok: true, value: { accepted: true } } })
      expect(calls, String(bad)).toHaveLength(1)
    }
  })

  it('m-F:仅首查询 accountOwnsAttachment 抛错、次查询正常 → 统一 lookup-failed 拒绝(unknownOwner allow 也不放)', async () => {
    const spy = vi.spyOn(store, 'accountOwnsAttachment').mockImplementation(() => {
      throw new Error('only-first-query')
    })
    try {
      for (const unknownOwner of ['allow', 'deny'] as const) {
        audits = []
        calls = []
        const { call } = mount({ guardAttachmentRpc: true, unknownOwner })
        const reply = await call('bob', requestOf('s-bob', ID_A), '/api/session/attachment')
        expect(reply?.result, unknownOwner).toEqual({
          ok: false,
          error: { code: 'tenant/denied', message: RPC_DENY_REASON, details: {} },
        })
        expect(audits.at(-1), unknownOwner).toMatchObject({
          account: 'bob', ok: false,
          detail: { decision: 'deny', surface: 'rpc', reason: 'lookup-failed', objectId: ID_A },
        })
        expect((audits.at(-1)?.detail as Record<string, unknown>).reason, unknownOwner).not.toBe('unknown-owner')
        expect(calls, unknownOwner).toHaveLength(0)
      }
    } finally {
      spy.mockRestore()
    }
  })

})
