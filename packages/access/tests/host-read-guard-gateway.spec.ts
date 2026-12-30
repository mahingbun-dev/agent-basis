/**
 * PR #261 第四轮评审 B-2:真实网关链路本地回归(与 host-read-guard-chain.spec.ts 的分段用例互补)。
 *
 * 链路 = 真实 @deepseek-ai/cordis Context
 *      → 真实 HostConnectionService/ConnectionAuthentication(注册真实 browserPeer)→ installMuxIsolation
 *      → 真实 TypertGatewayService.dispatchRpc(真实 peer)→ 上游 GatewayInvocation/策略
 *      → 真实 RemoteAccessService.decide(由 mux 注册的 eterna-user 策略)
 *      → 真实 WorkspaceFiles/OfficeKit/DesktopFiles + 真实 LocalFileSystem/SandboxPolicyService
 *      → createHostReadGuardRegistry 安装的 officeKit.render/desktopFiles/workspaceFiles 包装。
 *
 * 仅替换两项外部重活:OfficeKit.convert 返回固定 PDF 字节(render/renderFile/readBytes/stat
 * 全走真实实现),DesktopFiles 的原生桌面打开钩子改为记录 (避免真的拉起桌面应用)。
 * 网关/策略/Peer/守卫均使用真实服务,不 stub decide/Peer/策略注册。
 *
 * 每个用例分别断言:策略裁决(decisions)、服务层实际结果(response/convertCalls/opened)、
 * 对应守卫审计(audits)。策略拒绝(他人会话/非 admin desktopFiles)发生在网关 decide 阶段,
 * 不进入服务层,因此没有 host-read-guard 审计;守卫拒绝发生在策略放行之后,写 deny 审计。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { installMuxIsolation } from '../src/mux.ts'
import {
  createHostReadGuardRegistry,
  HOST_GUARD_SERVICE_KEYS,
  HOST_READ_DENY_REASON,
  type HostReadAuditEntry,
} from '../src/host-read-guard.ts'

type Principal = { kind: string; userId?: number }

interface RemoteAccessDecisionRequest {
  principal: Principal
  action: string
  resources: Array<{ kind: string; id?: string }>
  args?: unknown
}

interface RemoteAccessDecision {
  kind: string
  reason?: string
}

interface RemoteAccessLike {
  decide: (request: RemoteAccessDecisionRequest) => RemoteAccessDecision
  registerPolicy: (kind: string, policy: unknown) => unknown
}

interface GatewayResponse {
  ok?: boolean
  value?: Record<string, unknown>
  attachments?: Array<{ path?: string[]; bytes?: unknown }>
  error?: { code?: string; message?: string; details?: Record<string, unknown> }
}

interface GatewayLike {
  dispatchRpc(
    endpoint: string,
    payload: { args: Record<string, unknown> },
    signal: AbortSignal,
    peer: unknown,
  ): Promise<GatewayResponse>
}

interface AuthLike {
  register(provider: { authenticate: (request: unknown) => unknown }): void
}

interface CreatedPeer {
  id?: string
  principal?: unknown
  dispose: () => unknown
}

interface ConnectionLike {
  admit: (request: unknown) => unknown
  browserPeer: unknown
  createPeer: (options: { principal: unknown }) => { id: string; principal: unknown; dispose: () => unknown }
}

interface SandboxPolicyLike {
  sandboxModeProjectionHandle?: { stateOf: (session: unknown) => string | null }
  resolve: (request?: { session?: unknown }) => { mode: string; workspaceRoot: string }
}

interface OfficeKitLike {
  generation: string
  convert: (
    request: { extension?: string; priority?: string; source?: { key?: string } },
    signal?: AbortSignal,
  ) => Promise<{ pdf: Uint8Array; missingFonts: string[]; generation: string }>
}

interface DesktopFilesLike {
  canOpenPath: () => boolean
  openPath: (path: string, signal: AbortSignal) => Promise<void>
  openFileApplication: (path: string, app: unknown, signal: AbortSignal) => Promise<void>
  revealPath: (path: string, signal: AbortSignal) => Promise<void>
  fileApplications: (path: string, signal: AbortSignal) => Promise<unknown[]>
}

interface TypertLike {
  lookups?: { definitions(): Array<{ parameter?: string }> }
}

interface CordisContextLike {
  provide(name: string, value: unknown): unknown
  get(name: string): unknown
}

type WorkspaceFilesCtor = (new (ctx: CordisContextLike, config: unknown) => unknown) & {
  Config(input: Record<string, unknown>): unknown
}

type OfficeKitCtor = (new (ctx: CordisContextLike, config: unknown) => unknown) & {
  Config(input: Record<string, unknown>): unknown
}

interface Upstream {
  Context: new () => CordisContextLike
  TypertRegistry: new (ctx: CordisContextLike) => unknown
  RemoteAccessService: new (ctx: CordisContextLike) => RemoteAccessLike
  TypertGatewayService: new (ctx: CordisContextLike, options: Record<string, unknown>) => GatewayLike
  ConnectionAuthentication: new (ctx: CordisContextLike) => AuthLike
  HostConnectionService: new (ctx: CordisContextLike, trustedOrigins: string[]) => ConnectionLike
  LocalFileSystem: new (ctx: CordisContextLike, config: Record<string, unknown>) => unknown
  SandboxPolicyService: new (ctx: CordisContextLike, config: Record<string, unknown>) => SandboxPolicyLike
  WorkspaceFiles: WorkspaceFilesCtor
  OfficeKit: OfficeKitCtor
}

function findPnpmRoot(): string {
  let dir = new URL('..', import.meta.url).pathname
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'node_modules', '.pnpm')
    if (existsSync(candidate)) return candidate
    dir = join(dir, '..')
  }
  throw new Error('找不到 node_modules/.pnpm')
}

function upstreamEntry(pnpmRoot: string, pkg: string): string {
  const entry = readdirSync(pnpmRoot).find(name => name.startsWith(`@deepseek-ai+${pkg}@`))
  if (entry === undefined) throw new Error(`找不到 ${pkg}`)
  return join(pnpmRoot, entry, 'node_modules', '@deepseek-ai', pkg, 'lib', 'index.js')
}

async function loadUpstream(): Promise<Upstream> {
  const pnpmRoot = findPnpmRoot()
  const load = (pkg: string): string => upstreamEntry(pnpmRoot, pkg)
  const cordis = await import(pathToFileURL(load('cordis')).href) as {
    Context: new () => CordisContextLike
  }
  const typert = await import(pathToFileURL(load('dsh-typert-registry')).href) as {
    TypertRegistry: new (ctx: CordisContextLike) => unknown
  }
  const remoteAccess = await import(pathToFileURL(load('dsh-api-remote-access')).href) as {
    RemoteAccessService: new (ctx: CordisContextLike) => RemoteAccessLike
  }
  const gateway = await import(pathToFileURL(load('dsh-api-gateway')).href) as {
    TypertGatewayService: new (ctx: CordisContextLike, options: Record<string, unknown>) => GatewayLike
  }
  const clientConnection = await import(pathToFileURL(load('dsh-client-connection')).href) as {
    ConnectionAuthentication: new (ctx: CordisContextLike) => AuthLike
    HostConnectionService: new (ctx: CordisContextLike, trustedOrigins: string[]) => ConnectionLike
  }
  const fsLocal = await import(pathToFileURL(load('dsh-fs-local')).href) as {
    LocalFileSystem: new (ctx: CordisContextLike, config: Record<string, unknown>) => unknown
  }
  const sandboxPolicy = await import(pathToFileURL(load('dsh-sandbox-policy')).href) as {
    SandboxPolicyService: new (ctx: CordisContextLike, config: Record<string, unknown>) => SandboxPolicyLike
  }
  const workspaceFiles = await import(pathToFileURL(load('dsh-api-workspace-files')).href) as {
    WorkspaceFiles: WorkspaceFilesCtor
  }
  const officeKit = await import(pathToFileURL(load('dsh-office-kit')).href) as {
    OfficeKit: OfficeKitCtor
  }
  return {
    Context: cordis.Context,
    TypertRegistry: typert.TypertRegistry,
    RemoteAccessService: remoteAccess.RemoteAccessService,
    TypertGatewayService: gateway.TypertGatewayService,
    ConnectionAuthentication: clientConnection.ConnectionAuthentication,
    HostConnectionService: clientConnection.HostConnectionService,
    LocalFileSystem: fsLocal.LocalFileSystem,
    SandboxPolicyService: sandboxPolicy.SandboxPolicyService,
    WorkspaceFiles: workspaceFiles.WorkspaceFiles,
    OfficeKit: officeKit.OfficeKit,
  }
}

function rawService(value: unknown): unknown {
  if (value !== null && typeof value === 'object') {
    const raw = (value as Record<PropertyKey, unknown>)[Symbol.for('cordis.original')]
    if (raw !== undefined) return raw
  }
  return value
}

async function waitFor(check: () => boolean, message: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
  }
}

interface DecisionRecord {
  principal: Principal
  action: string
  resources: Array<{ kind: string; id?: string }>
  result: RemoteAccessDecision
}

interface ConvertCall {
  extension: string | undefined
  priority: string | undefined
  key: string | undefined
}

interface AdmitResult {
  rejection?: number
  peer?: CreatedPeer
}

type AuthorizeResult = { kind: 'allow'; peer?: unknown } | { kind: 'deny'; status: number }

interface ChainFixture {
  dir: string
  tenantRoot: string
  aliceRoot: string
  adminRoot: string
  aliceId: number
  adminId: number
  aliceCookie: string
  adminCookie: string
  store: UserStore
  session: SessionService
  connection: ConnectionLike
  remoteAccess: RemoteAccessLike
  gateway: GatewayLike
  isolation: NonNullable<ReturnType<typeof installMuxIsolation>>
  reinstallIsolation(service: RemoteAccessLike | undefined): NonNullable<ReturnType<typeof installMuxIsolation>>
  audits: HostReadAuditEntry[]
  decisions: DecisionRecord[]
  convertCalls: ConvertCall[]
  opened: string[]
  pdf: Uint8Array
  dispose(): void
}

const requestOf = (path: string, cookie: string): { url: string; headers: { host: string; cookie: string } } => ({
  url: `http://app.local${path}`,
  headers: { host: 'app.local', cookie },
})

async function setupChain(upstream: Upstream): Promise<ChainFixture> {
  // realpath:macOS /var -> /private/var;DesktopFiles.verifyDesktopPath 用 fs.resolve 规范化后比对
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-gateway-chain-')))
  const tenantRoot = join(dir, 'tenants')
  const aliceRoot = join(tenantRoot, 'alice')
  const bobRoot = join(tenantRoot, 'bob')
  const adminRoot = join(tenantRoot, 'root')
  for (const target of [
    aliceRoot, join(aliceRoot, '.secrets'), bobRoot, adminRoot, join(dir, 'office-out'), join(dir, 'access'),
  ]) {
    mkdirSync(target, { recursive: true })
  }
  writeFileSync(join(aliceRoot, 'doc.docx'), 'alice docx bytes')
  writeFileSync(join(aliceRoot, '.secrets', 'token'), 'alice protected token')
  writeFileSync(join(bobRoot, 'bob.docx'), 'bob docx bytes')
  writeFileSync(join(adminRoot, 'admin.docx'), 'admin docx bytes')
  writeFileSync(join(dir, 'outside.docx'), 'outside docx bytes')
  symlinkSync(join(dir, 'outside.docx'), join(aliceRoot, 'escape.docx'))

  const store = new UserStore(join(dir, 'users.db'))
  const session = new SessionService(Buffer.alloc(32, 7))
  const aliceId = store.createUserWithSuffix({ account: 'alice', password: 'password8' }).user.id
  const bobId = store.createUserWithSuffix({ account: 'bob', password: 'password8' }).user.id
  const adminId = store.createUserWithSuffix({ account: 'root', password: 'password8' }).user.id
  store.setUserRole(adminId, 'admin')
  store.recordSession('s-alice', aliceId, null)
  store.recordSession('s-bob', bobId, null)
  store.recordSession('s-admin', adminId, null)
  const cookieOf = (userId: number): string =>
    `eterna_session=${session.issue({ userId, passwordVersion: store.getUserById(userId)?.passwordVersion ?? 1 })}`
  const aliceCookie = cookieOf(aliceId)
  const adminCookie = cookieOf(adminId)

  const ctx = new upstream.Context()
  const sessions = new Map<string, { id: string; header: { cwd: string } }>([
    ['s-alice', { id: 's-alice', header: { cwd: aliceRoot } }],
    ['s-bob', { id: 's-bob', header: { cwd: bobRoot } }],
    ['s-admin', { id: 's-admin', header: { cwd: adminRoot } }],
  ])
  // workspaceFileScope lookup 的真实输入面:提供会话记录(header.cwd),实际解析仍由真实
  // SandboxPolicyService.resolve 按会话 cwd 计算。
  ctx.provide('sessions', { get: (sessionId: string) => sessions.get(sessionId) })
  new upstream.TypertRegistry(ctx)
  const remoteAccess = new upstream.RemoteAccessService(ctx)
  const gateway = new upstream.TypertGatewayService(ctx, {})
  const auth = new upstream.ConnectionAuthentication(ctx)
  const connection = new upstream.HostConnectionService(ctx, ['app.local'])
  auth.register({ authenticate: () => connection.browserPeer })
  new upstream.LocalFileSystem(ctx, { cwd: aliceRoot, diffBasisMaxBytes: 1024 * 1024 })
  const sandboxPolicy = new upstream.SandboxPolicyService(ctx, {
    mode: 'workspace-write',
    workspaceRoot: aliceRoot,
    additionalWritableRoots: [],
  })
  // 真实 SandboxPolicyService 的异步激活依赖 sessionProjections;本地回归没有会话事件日志,
  // 提供一个「无 sandbox/mode 覆盖」的投影句柄,resolve 仍走真实默认模式 + 会话 header.cwd。
  sandboxPolicy.sandboxModeProjectionHandle = { stateOf: () => null }
  new upstream.WorkspaceFiles(ctx, upstream.WorkspaceFiles.Config({ nativeOpen: false }))
  new upstream.OfficeKit(ctx, upstream.OfficeKit.Config({ outputDirectory: join(dir, 'office-out') }))

  const typert = ctx.get('typert') as TypertLike | undefined
  await waitFor(
    () => ctx.get('desktopFiles') !== undefined
      && typert?.lookups?.definitions().some(def => def.parameter === 'workspaceFileScope') === true,
    '真实服务异步注册超时(desktopFiles/workspaceFileScope)',
  )

  const pdf = Buffer.from('%PDF-1.4\nreal-gateway-chain\n')
  const decisions: DecisionRecord[] = []
  const audits: HostReadAuditEntry[] = []
  const convertCalls: ConvertCall[] = []
  const opened: string[] = []
  const rawOfficeKit = rawService(ctx.get('officeKit')) as OfficeKitLike
  const rawDesktopFiles = rawService(ctx.get('desktopFiles')) as DesktopFilesLike
  rawOfficeKit.convert = async (request) => {
    convertCalls.push({
      extension: request.extension,
      priority: request.priority,
      key: request.source?.key,
    })
    return { pdf, missingFonts: [], generation: rawOfficeKit.generation }
  }
  rawDesktopFiles.canOpenPath = () => true
  rawDesktopFiles.openPath = async (path) => { opened.push(path) }
  rawDesktopFiles.openFileApplication = async (path, app) => { opened.push(`${path}@${String(app)}`) }
  rawDesktopFiles.revealPath = async (path) => { opened.push(`reveal:${path}`) }
  rawDesktopFiles.fileApplications = async () => [{ name: 'TestApp' }]

  const realDecide = remoteAccess.decide.bind(remoteAccess)
  remoteAccess.decide = (request: RemoteAccessDecisionRequest): RemoteAccessDecision => {
    const result = realDecide(request)
    decisions.push({
      principal: request.principal,
      action: request.action,
      resources: request.resources,
      result,
    })
    return result
  }

  const disposers: Array<() => void> = []
  const registry = createHostReadGuardRegistry({
    deps: {
      store,
      tenantRoot,
      audit: (entry) => { audits.push(entry) },
      logger: { warn: () => {} },
    },
    disposers,
  })
  for (const key of HOST_GUARD_SERVICE_KEYS) {
    if (registry.installOn(key, ctx.get(key)) === undefined) {
      throw new Error(`守卫未安装:${key}`)
    }
  }

  let isolation = installMuxIsolation({ store, session, tenantRoot }, connection, remoteAccess)
  if (isolation === undefined || !isolation.muxActive) throw new Error('真实 mux 策略未激活')

  const reinstallIsolation = (
    service: RemoteAccessLike | undefined,
  ): NonNullable<ReturnType<typeof installMuxIsolation>> => {
    isolation?.dispose()
    const next = installMuxIsolation({ store, session, tenantRoot }, connection, service)
    if (next === undefined) throw new Error('重新安装 mux 失败')
    isolation = next
    return next
  }
  const fixture: ChainFixture = {
    dir,
    tenantRoot,
    aliceRoot,
    adminRoot,
    aliceId,
    adminId,
    aliceCookie,
    adminCookie,
    store,
    session,
    connection,
    remoteAccess,
    gateway,
    get isolation() {
      return isolation as NonNullable<ReturnType<typeof installMuxIsolation>>
    },
    reinstallIsolation,
    audits,
    decisions,
    convertCalls,
    opened,
    pdf,
    dispose: () => {
      isolation?.dispose()
      registry.dispose()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
  return fixture
}

interface ProductDispatch {
  request: { url: string; headers: { host: string; cookie: string } }
  authorized: AuthorizeResult | undefined
  admitted: AdmitResult
  peer: CreatedPeer | undefined
  response: GatewayResponse | undefined
  audits: HostReadAuditEntry[]
  decisions: DecisionRecord[]
  convertCalls: ConvertCall[]
  opened: string[]
}

async function dispatchProduct(
  chain: ChainFixture,
  path: string,
  endpoint: string,
  args: Record<string, unknown>,
  cookie: string,
): Promise<ProductDispatch> {
  chain.audits.length = 0
  chain.decisions.length = 0
  chain.convertCalls.length = 0
  chain.opened.length = 0
  const request = requestOf(path, cookie)
  const authorized = chain.isolation.authorize(request, 'required') as AuthorizeResult | undefined
  const admitted = chain.connection.admit(request) as AdmitResult
  const peer = authorized?.kind === 'allow'
    ? authorized.peer as CreatedPeer | undefined
    : admitted.peer
  const response = peer === undefined
    ? undefined
    : await chain.gateway.dispatchRpc(endpoint, { args }, new AbortController().signal, peer)
  return {
    request,
    authorized,
    admitted,
    peer,
    response,
    audits: [...chain.audits],
    decisions: [...chain.decisions],
    convertCalls: [...chain.convertCalls],
    opened: [...chain.opened],
  }
}

async function dispatchWithPeer(
  chain: ChainFixture,
  endpoint: string,
  args: Record<string, unknown>,
  peer: unknown,
): Promise<{ response: GatewayResponse; audits: HostReadAuditEntry[]; decisions: DecisionRecord[]; opened: string[] }> {
  chain.audits.length = 0
  chain.decisions.length = 0
  chain.convertCalls.length = 0
  chain.opened.length = 0
  const response = await chain.gateway.dispatchRpc(endpoint, { args }, new AbortController().signal, peer)
  return {
    response,
    audits: [...chain.audits],
    decisions: [...chain.decisions],
    opened: [...chain.opened],
  }
}

describe('PR #261 B-2:真实网关链路(mux → gateway/decide → 已安装服务守卫)', () => {
  let upstream: Upstream
  let chain: ChainFixture | undefined

  beforeAll(async () => {
    upstream = await loadUpstream()
  })

  afterEach(() => {
    chain?.dispose()
    chain = undefined
  })

  it('普通账号本人根内 Office 渲染:真实 mux/gateway 放行,真实 render/readBytes/stat 执行并写 allow 审计', async () => {
    chain = await setupChain(upstream)
    const out = await dispatchProduct(
      chain,
      '/api/officeKit/render',
      'officeKit/render',
      { workspaceFileScopeId: 's-alice', path: 'doc.docx', priority: 'foreground' },
      chain.aliceCookie,
    )

    // 入口:mux authorize/admit 均签发真实 per-user eterna-user Peer
    expect(out.authorized).toMatchObject({ kind: 'allow', peer: { principal: { kind: 'eterna-user', userId: chain.aliceId } } })
    expect(out.admitted.rejection).toBeUndefined()
    expect(out.admitted.peer?.principal).toEqual({ kind: 'eterna-user', userId: chain.aliceId })

    // 策略裁决:officeKit/render 按本人会话资源 s-alice 放行
    expect(out.decisions).toHaveLength(1)
    expect(out.decisions[0]).toMatchObject({
      principal: { kind: 'eterna-user', userId: chain.aliceId },
      action: 'officeKit/render',
      resources: [{ kind: 'session', id: 's-alice' }],
      result: { kind: 'allow' },
    })

    // 服务层实际结果:真实 OfficeKit.render/renderFile + 真实 WorkspaceFiles readBytes/stat 成功,
    // convert 被测试钩子替换为固定 PDF(render 返回 data 附件)。
    expect(out.response?.ok).toBe(true)
    expect(out.response?.value).toMatchObject({
      absolutePath: join(chain.aliceRoot, 'doc.docx'),
      offset: 0,
      eof: true,
      bytes: chain.pdf.length,
      data: null,
      missingFonts: [],
    })
    expect(out.response?.value?.generation).toEqual(expect.any(String))
    expect(out.convertCalls).toHaveLength(1)
    expect(out.convertCalls[0]?.extension).toBe('docx')
    expect(out.convertCalls[0]?.priority).toBe('foreground')
    const attachment = out.response?.attachments?.[0]
    expect(attachment?.path).toEqual(['data'])
    expect(Buffer.from(attachment?.bytes as Uint8Array).equals(Buffer.from(chain.pdf))).toBe(true)

    // 审计:守卫放行并落 allow(非 admin)
    expect(out.audits).toEqual([
      {
        account: 'alice',
        ok: true,
        decision: 'allow',
        admin: false,
        surface: 'host',
        tool: 'officeKit.render',
        path: 'doc.docx',
      },
    ])
  })

  it('越界/保护路径/~ /越界 symlink:策略放行后由已安装 officeKit.render 守卫拒绝(tenant/denied)并写 deny 审计', async () => {
    chain = await setupChain(upstream)
    const cases: Array<{
      label: string
      path: string
      reason: string
      expectedTarget?: string
    }> = [
      {
        label: '越界绝对路径',
        path: join(chain.adminRoot, 'admin.docx'),
        reason: 'outside-tenant',
        expectedTarget: join(chain.adminRoot, 'admin.docx'),
      },
      {
        label: '保护路径 .secrets',
        path: '.secrets/token',
        reason: 'protected-path',
        expectedTarget: join(chain.aliceRoot, '.secrets', 'token'),
      },
      {
        label: '~ 家目录前缀',
        path: '~/doc.docx',
        reason: 'home-prefix',
      },
      {
        label: '越界 symlink',
        path: 'escape.docx',
        reason: 'outside-tenant',
        expectedTarget: join(chain.dir, 'outside.docx'),
      },
    ]
    for (const item of cases) {
      const out = await dispatchProduct(
        chain,
        '/api/officeKit/render',
        'officeKit/render',
        { workspaceFileScopeId: 's-alice', path: item.path, priority: 'foreground' },
        chain.aliceCookie,
      )
      expect(out.authorized, item.label).toMatchObject({
        kind: 'allow',
        peer: { principal: { kind: 'eterna-user', userId: chain.aliceId } },
      })
      // 策略裁决:本人会话资源放行,拒绝发生在服务入口守卫(与网关策略拒绝分阶段)
      expect(out.decisions, item.label).toHaveLength(1)
      expect(out.decisions[0], item.label).toMatchObject({
        principal: { kind: 'eterna-user', userId: chain.aliceId },
        action: 'officeKit/render',
        resources: [{ kind: 'session', id: 's-alice' }],
        result: { kind: 'allow' },
      })
      // 服务层实际结果:守卫抛结构化 RemoteError,网关 rpcFailure 保留 tenant/denied
      expect(out.response?.ok, item.label).toBe(false)
      expect(out.response?.error, item.label).toMatchObject({
        code: 'tenant/denied',
        message: HOST_READ_DENY_REASON,
        details: {
          tool: 'officeKit.render',
          reason: item.reason,
          ...(item.expectedTarget === undefined ? {} : { target: item.expectedTarget }),
        },
      })
      expect(out.convertCalls, item.label).toHaveLength(0)
      // 守卫拒绝审计:每次拒绝恰有一条 deny
      expect(out.audits, item.label).toEqual([{
        account: 'alice',
        ok: false,
        decision: 'deny',
        surface: 'host',
        tool: 'officeKit.render',
        path: item.path,
        reason: item.reason,
        ...(item.expectedTarget === undefined ? {} : { target: item.expectedTarget }),
      }])
    }
  })

  it('他人 session:网关策略 decide 阶段拒绝(remote-access/denied),不进入服务层也无守卫审计', async () => {
    chain = await setupChain(upstream)
    const out = await dispatchProduct(
      chain,
      '/api/officeKit/render',
      'officeKit/render',
      { workspaceFileScopeId: 's-admin', path: 'admin.docx', priority: 'foreground' },
      chain.aliceCookie,
    )

    // 入口:alice 仍取得本人 per-user Peer(换血发生在 mux,会话资源归属由策略裁决)
    expect(out.authorized).toMatchObject({ kind: 'allow', peer: { principal: { kind: 'eterna-user', userId: chain.aliceId } } })

    // 策略裁决:资源解析为 s-admin(admin 的会话),alice 无绑定 → deny(no-allow)
    expect(out.decisions).toHaveLength(1)
    expect(out.decisions[0]).toMatchObject({
      principal: { kind: 'eterna-user', userId: chain.aliceId },
      action: 'officeKit/render',
      resources: [{ kind: 'session', id: 's-admin' }],
      result: { kind: 'deny', reason: 'no-allow' },
    })

    // 服务层实际结果:网关在调用 receiver 前拒绝,返回 remote-access/denied,未触达 officeKit/convert
    expect(out.response?.ok).toBe(false)
    expect(out.response?.error).toMatchObject({
      code: 'remote-access/denied',
      details: { action: 'officeKit/render', reason: 'no-allow' },
    })
    expect(out.convertCalls).toHaveLength(0)

    // 审计:策略拒绝阶段无 host-read-guard 事件(守卫未执行)
    expect(out.audits).toEqual([])
  })

  it('admin desktopFiles:真实网关策略放行、服务直通并写 allow 审计;管理员越界仍由守卫拒绝', async () => {
    chain = await setupChain(upstream)
    const adminDoc = join(chain.adminRoot, 'admin.docx')
    const openOut = await dispatchProduct(
      chain,
      '/api/desktopFiles/open',
      'desktopFiles/open',
      { request: { path: adminDoc } },
      chain.adminCookie,
    )
    expect(openOut.authorized).toMatchObject({
      kind: 'allow',
      peer: { principal: { kind: 'eterna-user', userId: chain.adminId } },
    })
    expect(openOut.admitted.rejection).toBeUndefined()
    expect(openOut.admitted.peer?.principal).toEqual({ kind: 'eterna-user', userId: chain.adminId })
    expect(openOut.decisions).toHaveLength(1)
    expect(openOut.decisions[0]).toMatchObject({
      principal: { kind: 'eterna-user', userId: chain.adminId },
      action: 'desktopFiles/open',
      resources: [{ kind: 'global' }],
      result: { kind: 'allow' },
    })
    expect(openOut.response).toEqual({ ok: true, value: { opened: true } })
    expect(openOut.opened).toEqual([adminDoc])
    expect(openOut.audits).toEqual([{
      account: 'root',
      ok: true,
      decision: 'allow',
      admin: true,
      surface: 'host',
      tool: 'desktopFiles.open',
      path: adminDoc,
    }])

    const canOpenOut = await dispatchProduct(
      chain,
      '/api/desktopFiles/canOpen',
      'desktopFiles/canOpen',
      {},
      chain.adminCookie,
    )
    expect(canOpenOut.response).toEqual({ ok: true, value: true })
    expect(canOpenOut.decisions[0]?.result).toMatchObject({ kind: 'allow' })
    expect(canOpenOut.audits).toEqual([{
      account: 'root',
      ok: true,
      decision: 'allow',
      admin: true,
      surface: 'host',
      tool: 'desktopFiles.canOpen',
    }])

    const appsOut = await dispatchProduct(
      chain,
      '/api/desktopFiles/applications',
      'desktopFiles/applications',
      { request: { path: adminDoc } },
      chain.adminCookie,
    )
    expect(appsOut.response).toEqual({ ok: true, value: [{ name: 'TestApp' }] })
    expect(appsOut.decisions[0]?.result).toMatchObject({ kind: 'allow' })
    expect(appsOut.audits).toEqual([{
      account: 'root',
      ok: true,
      decision: 'allow',
      admin: true,
      surface: 'host',
      tool: 'desktopFiles.applications',
      path: adminDoc,
    }])

    // 管理员同样钳在本人账号根内:策略放行 global,守卫拒绝并审计,服务未执行打开
    const aliceDoc = join(chain.aliceRoot, 'doc.docx')
    const outsideOut = await dispatchProduct(
      chain,
      '/api/desktopFiles/open',
      'desktopFiles/open',
      { request: { path: aliceDoc } },
      chain.adminCookie,
    )
    expect(outsideOut.decisions[0]?.result).toMatchObject({ kind: 'allow' })
    expect(outsideOut.response?.error).toMatchObject({
      code: 'tenant/denied',
      details: { tool: 'desktopFiles.open', reason: 'outside-tenant', target: aliceDoc },
    })
    expect(outsideOut.opened).toEqual([])
    expect(outsideOut.audits).toEqual([{
      account: 'root',
      ok: false,
      decision: 'deny',
      surface: 'host',
      tool: 'desktopFiles.open',
      path: aliceDoc,
      target: aliceDoc,
      reason: 'outside-tenant',
    }])
  })

  it('非 admin desktopFiles:mux 入口 403 且不签发 Peer;绕过 mux 直接进网关也被策略拒绝', async () => {
    chain = await setupChain(upstream)
    const aliceDoc = join(chain.aliceRoot, 'doc.docx')
    const out = await dispatchProduct(
      chain,
      '/api/desktopFiles/open',
      'desktopFiles/open',
      { request: { path: aliceDoc } },
      chain.aliceCookie,
    )
    expect(out.authorized).toEqual({ kind: 'deny', status: 403 })
    expect(out.admitted).toEqual({ rejection: 403 })
    expect(out.peer).toBeUndefined()
    expect(out.response).toBeUndefined()
    expect(out.decisions).toEqual([])
    expect(out.audits).toEqual([])
    expect(out.opened).toEqual([])

    // 网关侧二次防线:用 alice 经真实 mux 取得的 per-user Peer 直接调用 desktopFiles/open,
    // 策略面 ADMIN_ONLY 动作对非 admin 无绑定 → remote-access/denied,未进入服务/守卫。
    const officeEntry = chain.isolation.authorize(
      requestOf('/api/officeKit/render', chain.aliceCookie),
      'required',
    ) as AuthorizeResult | undefined
    expect(officeEntry).toMatchObject({
      kind: 'allow',
      peer: { principal: { kind: 'eterna-user', userId: chain.aliceId } },
    })
    const alicePeer = officeEntry?.kind === 'allow' ? officeEntry.peer : undefined
    const direct = await dispatchWithPeer(
      chain,
      'desktopFiles/open',
      { request: { path: aliceDoc } },
      alicePeer,
    )
    expect(direct.decisions).toHaveLength(1)
    expect(direct.decisions[0]).toMatchObject({
      principal: { kind: 'eterna-user', userId: chain.aliceId },
      action: 'desktopFiles/open',
      resources: [{ kind: 'global' }],
      result: { kind: 'deny', reason: 'no-allow' },
    })
    expect(direct.response).toMatchObject({
      ok: false,
      error: {
        code: 'remote-access/denied',
        details: { action: 'desktopFiles/open', reason: 'no-allow' },
      },
    })
    expect(direct.opened).toEqual([])
    expect(direct.audits).toEqual([])
  })

  it('策略未就绪:真实连接上 officeKit/desktopFiles 的 authorize 与 admit 均 503 fail-closed', async () => {
    chain = await setupChain(upstream)
    const noPolicy = chain.reinstallIsolation(undefined)
    expect(noPolicy.muxActive).toBe(false)
    for (const [path, cookie] of [
      ['/api/officeKit/render', chain.aliceCookie],
      ['/api/desktopFiles/open', chain.adminCookie],
    ] as const) {
      const request = requestOf(path, cookie)
      expect(noPolicy.authorize(request, 'required'), path).toEqual({ kind: 'deny', status: 503 })
      expect(chain.connection.admit(request), path).toEqual({ rejection: 503 })
    }
    expect(chain.decisions).toEqual([])
    expect(chain.audits).toEqual([])
    expect(chain.opened).toEqual([])
  })
})

