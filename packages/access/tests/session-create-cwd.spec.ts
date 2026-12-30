/**
 * T1(G5 修复):session/create defaultCwd 钳制——不带 workspaceId 且不带 cwd 时,
 * 守卫强制注入 cwd=用户根(上游缺省落宿主 defaultCwd,多用户下即落共享宿主目录)。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { registerTenantGuards, type TenantFetchRegistry } from '../src/tenant.ts'

describe('T1(G5):session/create defaultCwd 钳制', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let routes: Map<string, { fetch: (request: Request) => Promise<Response> }>
  let aliceId: number
  let root: string
  let lastCreatePayload: Record<string, unknown> | undefined

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-cwd-'))
    store = new UserStore(join(dir, 'users.db'))
    routes = new Map()
    session = new SessionService(Buffer.from('tenant-secret-tenant-secret-000'))
    root = join(dir, 'workspaces')
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    aliceId = alice.user.id
    lastCreatePayload = undefined
    const reflect = {
      get: (key: string): unknown => key === 'sessionController'
        ? { create: (request: unknown) => { lastCreatePayload = request as Record<string, unknown>; return { sessionId: 's-new' } } }
        : undefined,
    }
    const registry: TenantFetchRegistry = { register: (route) => { routes.set(route.path, route); return () => Promise.resolve() } }
    registerTenantGuards({ store, session, reflect, tenantRoot: root, audit: () => {} }, { fetch: registry })
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function create(request: Record<string, unknown>) {
    const handler = routes.get('/api/session/create')
    if (handler === undefined) throw new Error('route missing')
    const cookie = `eterna_session=${session.issue({ userId: aliceId, passwordVersion: store.getUserById(aliceId)?.passwordVersion ?? 1 })}`
    const response = await handler.fetch(new Request('http://app.local/api/session/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: 't1', method: 'session/create', payload: { args: { request } } }),
    }))
    return JSON.parse(await response.text()) as Record<string, unknown>
  }

  it('完全缺省 → 转交载荷被注入 cwd=用户根(不再落宿主 defaultCwd)', async () => {
    const r = await create({})
    expect(JSON.stringify(r)).not.toContain('tenant/denied')
    expect((lastCreatePayload as { cwd?: string }).cwd).toBe(join(root, 'alice'))
    expect(store.sessionOwner('s-new')).toBe(aliceId)
  })

  it('显式越界 cwd → 拒绝帧(原有钳制保持)', async () => {
    const r = await create({ cwd: '/etc' })
    expect(JSON.stringify(r)).toContain('tenant/denied')
    expect(lastCreatePayload).toBeUndefined()
  })

  it('带 workspaceId 的缺省 cwd → 不注入(cwd 归属由 workspace 决定)', async () => {
    store.recordWorkspace('w-alice', aliceId, join(root, 'alice'))
    const r = await create({ workspaceId: 'w-alice' })
    expect(JSON.stringify(r)).not.toContain('tenant/denied')
    expect(lastCreatePayload?.cwd).toBeUndefined()
  })

  it('agentPreset 在用 → 原样转发', async () => {
    const r = await create({ agentPreset: 'eterna-domain-expert-builder' })
    expect(JSON.stringify(r)).not.toContain('tenant/denied')
    expect(lastCreatePayload?.agentPreset).toBe('eterna-domain-expert-builder')
  })

  it('领域专家插件停用 → agentPreset 被剥掉(预设取消,会话落部署默认=标准模式,58 号 §9)', async () => {
    store.disablePlugin('eterna-domain-expert')
    const r = await create({ agentPreset: 'eterna-domain-expert-builder' })
    expect(JSON.stringify(r)).not.toContain('tenant/denied')
    expect(lastCreatePayload?.agentPreset).toBeUndefined()
    expect(lastCreatePayload?.cwd).toBe(join(root, 'alice'))
  })

  it('领域专家插件停用不影响其它产品预设转发', async () => {
    store.disablePlugin('eterna-domain-expert')
    const r = await create({ agentPreset: 'eterna-adviser' })
    expect(JSON.stringify(r)).not.toContain('tenant/denied')
    expect(lastCreatePayload?.agentPreset).toBe('eterna-adviser')
  })

  // B-1(2026-12-30):校验与转发必须是同一个原始字符串;symlink+`..` 不得因词法折叠被放行。
  it('账号根内 symlink 指向 / + /.. → 拒绝(不再先 resolve 折回根内)', async () => {
    mkdirSync(root, { recursive: true })
    const aliceRoot = join(root, 'alice')
    mkdirSync(aliceRoot, { recursive: true })
    symlinkSync('/', join(aliceRoot, 'escape'))
    const raw = `${join(aliceRoot, 'escape')}/../etc`
    const r = await create({ cwd: raw })
    expect(JSON.stringify(r)).toContain('tenant/denied')
    expect(lastCreatePayload).toBeUndefined()
  })

  it('账号根内相对 symlink 指向根外 + /.. → 拒绝', async () => {
    const aliceRoot = join(root, 'alice')
    const outside = join(dir, 'outside')
    mkdirSync(aliceRoot, { recursive: true })
    mkdirSync(outside, { recursive: true })
    symlinkSync('../outside', join(aliceRoot, 'rel-escape'))
    const r = await create({ cwd: `${join(aliceRoot, 'rel-escape')}/../outside` })
    expect(JSON.stringify(r)).toContain('tenant/denied')
    expect(lastCreatePayload).toBeUndefined()
  })

  it('相对 raw cwd + 根内 symlink 指根外再 /.. → 拒绝且不调上游(B-1\')', async () => {
    const aliceRoot = join(root, 'alice')
    mkdirSync(aliceRoot, { recursive: true })
    symlinkSync('/', join(aliceRoot, 'escape'))
    // 以相对形式给出(含 symlink/..),isAbsolute 前置拒绝;不得因相对路径锚定/折叠放行。
    const r = await create({ cwd: 'workspaces/alice/escape/../etc' })
    expect(JSON.stringify(r)).toContain('tenant/denied')
    expect(lastCreatePayload).toBeUndefined()
    const relativeWithRoot = `${root.slice(1)}/alice/escape/../etc`.replace(/^/, '')
    const r2 = await create({ cwd: relativeWithRoot })
    expect(JSON.stringify(r2)).toContain('tenant/denied')
    expect(lastCreatePayload).toBeUndefined()
  })

  it('根内合法路径原样转发(不替换为 resolve 后的带 .. 折叠值)', async () => {
    const aliceRoot = join(root, 'alice')
    mkdirSync(join(aliceRoot, 'sub'), { recursive: true })
    const raw = `${join(aliceRoot, 'sub')}/../sub`
    const r = await create({ cwd: raw })
    expect(JSON.stringify(r)).not.toContain('tenant/denied')
    expect(lastCreatePayload?.cwd).toBe(raw)
  })

  it('B-1:cwd 物理语义(link/../x、link/sub/../../x、s -> /etc/ssl)越界拒绝', async () => {
    const aliceRoot = join(root, 'alice')
    const outsideTree = join(dir, 'outside-tree')
    mkdirSync(join(outsideTree, 'sub'), { recursive: true })
    mkdirSync(aliceRoot, { recursive: true })
    writeFileSync(join(outsideTree, 'x'), 'x')
    writeFileSync(join(outsideTree, 'secret'), 'secret')
    const link = join(aliceRoot, 'link')
    symlinkSync(join(outsideTree, 'sub'), link)
    const sslLink = join(aliceRoot, 's')
    symlinkSync('/etc/ssl', sslLink)
    // 保留原始 `..` 段(不要 join 词法折叠,否则拿到的是本人根内路径)。
    for (const cwd of [
      `${link}/../x`,
      `${link}/sub/../../x`,
      `${link}/../secret`,
      `${sslLink}/../passwd`,
      `${sslLink}/../hosts`,
    ]) {
      lastCreatePayload = undefined
      const r = await create({ cwd })
      expect(JSON.stringify(r), cwd).toContain('tenant/denied')
      expect(lastCreatePayload, cwd).toBeUndefined()
    }
  })

  it('B-1:原始 cwd 字符串原样转发(不先 resolve 词法折叠),根内合法 .. 放行', async () => {
    const aliceRoot = join(root, 'alice')
    mkdirSync(join(aliceRoot, 'sub'), { recursive: true })
    const raw = `${aliceRoot}/sub/../notes`
    const r = await create({ cwd: raw })
    expect(JSON.stringify(r)).not.toContain('tenant/denied')
    expect((lastCreatePayload as { cwd?: string }).cwd).toBe(raw)
  })

  it('B-1\':相对 cwd(含 symlink + ..)在路由入口拒绝,不触达上游', async () => {
    const aliceRoot = join(root, 'alice')
    mkdirSync(join(aliceRoot, 'sub'), { recursive: true })
    mkdirSync(join(root, 'bob'), { recursive: true })
    const link = join(aliceRoot, 'link')
    symlinkSync(join(root, 'bob'), link)
    // 相对 process.cwd() 拼接,保留原始 `link/../x` 段(不先 relative 折叠)
    const relBase = relative(process.cwd(), aliceRoot)
    for (const cwd of [
      `${relBase}/link/../x`,
      `${relBase}/sub/../notes`,
      'workspaces/alice/link/../x',
    ]) {
      lastCreatePayload = undefined
      const r = await create({ cwd })
      expect(JSON.stringify(r), cwd).toContain('tenant/denied')
      expect(lastCreatePayload, cwd).toBeUndefined()
    }
  })
})
