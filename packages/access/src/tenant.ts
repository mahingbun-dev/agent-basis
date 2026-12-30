/**
 * 租户守卫(T2.2,模型 A):connection.fetch 路由按完整路径拥有 unary /api 端点,
 * 读 eterna_session 归属用户 → ownership 表判定 → 钳制/放行 → 进程内直调真实
 * 控制器(spike 实证 reflect.get('<serviceKey>', false))→ 自框 RPC 信封。
 *
 * 事实依据(2026-11-10 spike/源码实读):
 * - fetchRoutes 按完整 pathname verbatim 键控,网页/直连同门(client-connection lib/index.js:823/849)
 * - 控制器方法直调可用,请求参数对象形态 {request:{...}}(workspace) / {path,name}(picker)
 * - 真实流(workspace/follow)走 WS mux /api/remote.mux(REMOTE_STREAM_MUX_PATH),
 *   fetch 守卫不覆盖 → 列表元数据可见性=R12 已知限制;数据面(写/picker/session)全守
 * - 直连线格式 payload={args:{...}}(REMOTE_EVENT_STREAM_PAYLOAD 同源解谜);
 *   守卫层在 gateway 校验之前,读原始 body 自行解包
 */
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  unlinkSync,
} from 'node:fs'
import type { Stats } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { isDegradedMode } from './isolation-state.ts'
import { withinRoot } from './within-root.ts'
import { isValidAccountName } from './account-name.ts'
import { validatedUserRoot, WorkspaceRootError } from './account-root.ts'
import { containsForeignPersonalPreset, personalPresetOwner } from './pack-presets.ts'
import { managedPresetUnavailable } from './preset-guard.ts'
import {
  IMAGE_GEN_PRESET_ID,
  VIDEO_GEN_PRESET_ID,
  enrichModelCatalog,
  filterModelCatalogForPreset,
  isModelAllowedForPreset,
  presetFromProjections,
  readHostModelCatalog,
  visionIndexFromConfigEditor,
} from './model-catalog.ts'
import { decayBias } from './thinking-score.ts'
// ── 知识库管理端点:调用者身份与服务面结构子集(仅类型;运行期零依赖)──
import type { KnowledgeAdminCaller, KnowledgeAdminFaceLike } from './knowledge-admin-face.ts'
import { registerUserPluginRoutes } from './user-plugins.ts'
import type { UserPluginLoader } from './user-plugins.ts'
import { ApprovalFlow, ensureApprovalSchema } from './approvals.ts'
import type { AccessAuditEvent, AuditReflect } from './audit.ts'
import type { SessionService } from './session.ts'
import type { UserStore } from './store.ts'
import { runWithSessionSearchUser } from './session-search-scope.ts'
import { accountPolicyMessage, quarantineCheckerOf, sessionAccountUser } from './account-auth.ts'
import { cookieAccountRejection } from './account-http.ts'
import { isAttachmentId, RPC_DENY_REASON } from './attachment-isolation.ts'

/** 守卫消费的 connection.fetch 注册面(结构子集,register 返回 async disposer)。 */
export interface TenantFetchRegistry {
  register(route: {
    readonly path: string
    readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
    readonly requestBody: 'buffered' | 'streaming'
    readonly fetch: (request: Request) => Promise<Response>
  }): () => Promise<void>
}

/** 宿主机 workspace 注册表消费面(dsh-workspace `workspaceRegistry`,结构子集)。
 *  session/create 的「先建会话、记账、再挂工作区」顺序修复消费 attachSession
 *  与成员/归档只读面(2026-11-19)。 */
interface WorkspaceEntityFace {
  readonly path: string
  readonly sessionIds: readonly string[]
  attachSession(sessionId: string): Promise<void>
}
interface WorkspaceRegistryFace {
  get(id: string): WorkspaceEntityFace | undefined
  readonly archivedSessionIds: readonly string[]
}

export interface TenantDeps {
  readonly store: UserStore
  readonly session: SessionService
  readonly reflect: AuditReflect
  /** 租户根基目录(默认 $ETERNA_TENANT_ROOT,再退 $DSH_HOME/workspaces);每用户根=其下账号目录。 */
  readonly tenantRoot: string
  audit(event: AccessAuditEvent): void
  /** P1-T2:mux 隔离惰性安装钩子(服务在插件 apply 后才挂载,首个守卫请求时落地)。 */
  readonly ensureMux?: () => void
  /** T6 装载器(2026-11-18):个人/共享插件进程内 mount;缺席=纯记账降级。 */
  readonly pluginLoader?: UserPluginLoader
  /** 个人 MCP 补挂:会话归属行写入后调用(agent/created 早于账本,见 runtime 注)。 */
  readonly ensurePersonalMcp?: ((sessionId: string) => Promise<void>) | undefined
  /** 账号隔离名单查询（M-2；缺省按 accessDir/dataDir 下 isolation-quarantine.json）。 */
  readonly isAccountQuarantined?: ((account: string) => boolean) | undefined
  readonly accessDir?: string | undefined
  readonly dataDir?: string | undefined
  /**
   * 81/82 附件 RPC 归属校验(session/attachment)。缺省视为开启且 unknownOwner='deny'
   * (与 §3.4 默认值一致);plugin 在 attachmentIsolation.enabled=false 时显式传 false。
   */
  readonly attachmentIsolation?: {
    readonly guardAttachmentRpc: boolean
    readonly unknownOwner: 'deny' | 'allow'
  } | undefined
}

/**
 * 工作台 SSE 流端点(38 号 O-5 开放问题的登记落位;33 号 G2-C4「新端点进本守卫
 * 清单」;本守卫清单登记的第一个插件数据端点):
 * - 铁律 T2 路由面独占:workbench/tasks 均不得自注册(tenant-scan
 *   tenant/route-escapes-gate CI 强制);24a 裁决 dwfq-843ec077-1 口径——
 *   **数据面经 tasks 提供、路由经 access 登记**;
 * - 数据面 = tasks 引擎 DomainEvents(eterna-workbench live hub 投影,服务反射键
 *   'eternaWorkbenchStream';src/stream.ts 桥装载,登记点 = plugin.ts 的
 *   webServer.register 精确路径);
 * - 守卫 = 登录会话(cookie→pwv→用户,与本清单同一身份面;未登录 401,hub 未就绪
 *   503 fail-closed);传输 = text/event-stream(GET,Last-Event-ID 续传,200ms
 *   合批,30 号 §3;插件启停面未收录——流随 eterna-workbench 装载,不在
 *   routes.ts TOGGLEABLE_PLUGINS)。
 */
export const WORKBENCH_STREAM_ENDPOINT = '/workbench/api/stream'

type ServiceHandle = Record<string, (...args: never[]) => unknown>

/** 反射取宿主控制器(audit-bridge 模式:strict=false 机会语义,缺席返回 undefined)。 */
function serviceOf(deps: Pick<TenantDeps, 'reflect'>, key: string): ServiceHandle | undefined {
  return deps.reflect.get(key, false) as ServiceHandle | undefined
}

interface InvocationLike {
  readonly principal?: { readonly kind?: string; readonly userId?: number }
  readonly peer?: { readonly principal?: { readonly kind?: string; readonly userId?: number } }
}

type ExtendableReflect = AuditReflect & {
  readonly ctx?: { extend?(meta: Record<string, unknown>): { get?(name: string): unknown } }
}

/**
 * WP3.1(2026-12-17):以登录用户身份取宿主服务(traceable proxy)。
 * 守卫 fetch 路由进程内直调网关服务时,官方 unary 通道的 owner Peer 身份不适用;
 * 经 Cordis `ctx.extend({invocation:{peer:{principal:{kind:'eterna-user',userId}}}})`
 * 构造调用点上下文,服务内 `this.ctx.invocation.peer.principal` 读到真实登录者
 * (adminAllowed/viewerIdOf/预设定向门同源)。宿主反射无 ctx(单测桩)回退 raw 服务。
 */
function serviceAs(deps: Pick<TenantDeps, 'reflect'>, key: string, userId: number): ServiceHandle | undefined {
  const reflect = deps.reflect as ExtendableReflect
  const ctx = reflect.ctx
  if (ctx !== undefined && typeof ctx.extend === 'function') {
    try {
      const child = ctx.extend({
        invocation: { peer: { principal: { kind: 'eterna-user', userId } } },
      })
      const service = typeof child.get === 'function' ? child.get(key) : undefined
      if (service !== undefined) return service as ServiceHandle
    } catch {
      // 回退 raw 服务:调用方守卫仍按 cookie 角色先行裁决(不在保底路径放行写面)。
    }
  }
  return serviceOf(deps, key)
}

interface GuardContext {
  readonly deps: TenantDeps
  readonly userId: number
  readonly account: string
}

function userRoot(ctx: GuardContext): string {
  return userRootFor(ctx.deps.tenantRoot, ctx.account, { guard: true })
}

export { validatedUserRoot, WorkspaceRootError } from './account-root.ts'

export interface UserRootOptions {
  uid?: number
  gid?: number
  env?: Record<string, string | undefined>
  chmod?: (path: string, mode: number) => void
  chown?: (path: string, uid: number, gid: number) => void
  onError?: (message: string) => void
  log?: (message: string) => void
  /**
   * 守卫路径（每次请求只做路径边界/目录类型校验，不重复 chmod/chown）。
   * 缺省=false：开通/迁移路径，执行 0700 收紧与 uid:gid chown。
   */
  guard?: boolean
}

const constantsWithCloexec = fsConstants as typeof fsConstants & { O_CLOEXEC?: number }
const NOFOLLOW_DIR_FLAGS = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY
  | fsConstants.O_NOFOLLOW | (constantsWithCloexec.O_CLOEXEC ?? 0)

function openDirNoFollow(path: string): number {
  return openSync(path, NOFOLLOW_DIR_FLAGS)
}

/**
 * 用户根目录:<tenantRoot>/<account>;缺目录则建(登录开通与守卫共用)。
 *
 * B-2 安全约束：只接受统一账号规则内的账号名，`resolve(tenantRoot, account)` 必须
 * 等于 `join(tenantRoot, account)` 且落在 `tenantRoot + sep` 内；账号根与 `.tmp`
 * 必须是非符号链接的真实目录并通过 realpath 校验；chmod/chown 使用
 * `open(O_DIRECTORY|O_NOFOLLOW)` + `fchmod/fchown`（不跟随链接）。
 * 守卫路径（guard=true）只校验不收紧；非降级开通路径维持账号根与 `.tmp` 0700
 * 并在传入 uid/gid 时 chown；失败记日志/回调但不阻断创建（验收要求成功）。
 * 降级模式只建账号根，不改权限/属主。
 */
export function userRootFor(tenantRoot: string, account: string, opts: UserRootOptions = {}): string {
  const env = opts.env ?? process.env
  const report = (message: string): void => {
    if (opts.onError) opts.onError(message)
    if (opts.log) opts.log(message)
    if (!opts.onError && !opts.log) console.error(message)
  }
  let root: string
  try {
    root = validatedUserRoot(tenantRoot, account)
  } catch (error) {
    const label = isValidAccountName(account) ? '越界账号工作区根' : '非法账号工作区根'
    report(`拒绝${label}: ${JSON.stringify(account)} ${error instanceof Error ? error.message : String(error)}`)
    throw error
  }
  const resolvedTenantRoot = resolve(tenantRoot)
  mkdirSync(resolvedTenantRoot, { recursive: true })

  let rootStat: Stats | undefined
  try {
    rootStat = lstatSync(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (rootStat !== undefined) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      const message = `tenant: 账号根不是真实目录（拒绝符号链接/非目录） ${root}`
      report(message)
      throw new Error(message)
    }
  } else {
    // m-1：守卫路径不创建目录（账号根缺失时只返回已校验路径，由登录开通/迁移补建）。
    if (opts.guard === true) return root
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }
  if (isDegradedMode(env)) return root

  let realTenantRoot: string
  let realRoot: string
  try {
    realTenantRoot = realpathSync(resolvedTenantRoot)
    realRoot = realpathSync(root)
  } catch (error) {
    const message = `tenant: realpath 失败 ${root}: ${error instanceof Error ? error.message : String(error)}`
    report(message)
    throw new Error(message)
  }
  if (realRoot !== join(realTenantRoot, account)) {
    const message = `tenant: 账号根 realpath 越界 ${root} -> ${realRoot}（期望 ${join(realTenantRoot, account)}）`
    report(message)
    throw new Error(message)
  }

  const tmpDir = join(root, '.tmp')
  let tmpStat: Stats | undefined
  try {
    tmpStat = lstatSync(tmpDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (tmpStat !== undefined && (tmpStat.isSymbolicLink() || !tmpStat.isDirectory())) {
    if (tmpStat.isSymbolicLink() && opts.guard !== true) {
      // 租户可删改 .tmp：开通/迁移路径移除符号链接并重建真实目录，绝不跟随目标。
      try {
        unlinkSync(tmpDir)
        report(`tenant: 检测到 .tmp 符号链接，已移除并重建真实目录 ${tmpDir}`)
      } catch (error) {
        const message = `tenant: 移除 .tmp 符号链接失败 ${tmpDir}: ${error instanceof Error ? error.message : String(error)}`
        report(message)
        throw new Error(message)
      }
      mkdirSync(tmpDir, { mode: 0o700 })
    } else {
      const message = `tenant: .tmp 不是真实目录（拒绝符号链接/非目录） ${tmpDir}`
      report(message)
      throw new Error(message)
    }
  } else if (tmpStat === undefined) {
    // m-1：守卫路径只校验不创建目录（缺 .tmp 时直接返回账号根，由后续开通/迁移补齐，
    // 避免 root 属主 0700 的 .tmp 锁死租户 TMPDIR）；仅非 guard 开通路径创建。
    if (opts.guard === true) return root
    mkdirSync(tmpDir, { mode: 0o700 })
  }

  const fds: number[] = []
  try {
    let rootFd: number
    let tmpFd: number
    try {
      rootFd = openDirNoFollow(root)
      fds.push(rootFd)
      tmpFd = openDirNoFollow(tmpDir)
      fds.push(tmpFd)
    } catch (error) {
      const message = `tenant: 打开账号目录失败（拒绝跟随符号链接）: ${error instanceof Error ? error.message : String(error)}`
      report(message)
      throw new Error(message)
    }
    let realTmp: string
    try {
      realTmp = realpathSync(tmpDir)
    } catch (error) {
      const message = `tenant: realpath 失败 ${tmpDir}: ${error instanceof Error ? error.message : String(error)}`
      report(message)
      throw new Error(message)
    }
    if (realTmp !== join(realRoot, '.tmp')) {
      const message = `tenant: .tmp realpath 越界 ${tmpDir} -> ${realTmp}（期望 ${join(realRoot, '.tmp')}）`
      report(message)
      throw new Error(message)
    }
    if (opts.guard === true) return root

    const safeChmod = (path: string, fd: number, mode: number): void => {
      try {
        if (opts.chmod) opts.chmod(path, mode)
        else fchmodSync(fd, mode)
      } catch (error) {
        report(`tenant: chmod 失败 ${path} -> ${mode.toString(8)}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const safeChown = (path: string, fd: number, uid: number, gid: number): void => {
      try {
        if (opts.chown) opts.chown(path, uid, gid)
        else fchownSync(fd, uid, gid)
      } catch (error) {
        report(`tenant: chown 失败 ${path} -> ${String(uid)}:${String(gid)}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    safeChmod(root, rootFd, 0o700)
    safeChmod(tmpDir, tmpFd, 0o700)
    if (opts.uid !== undefined && Number.isSafeInteger(opts.uid) && opts.uid > 0) {
      const gid = opts.gid ?? opts.uid
      if (Number.isSafeInteger(gid) && gid > 0) {
        safeChown(root, rootFd, opts.uid, gid)
        safeChown(tmpDir, tmpFd, opts.uid, gid)
      }
    }
    return root
  } finally {
    for (const fd of fds) {
      try {
        closeSync(fd)
      } catch {
        // 关闭失败不影响结果
      }
    }
  }
}

/**
 * 确保用户根工作区存在并记账:先查属主+路径记账,缺则直调控制器 create
 * (上游按 canonical path 幂等)再补记账。控制器未就绪返回 undefined。
 * 登录开通用;created=本次新建(区别于已记账复用),首开空会话以此为触发。
 */
export async function ensureTenantWorkspace(
  deps: Pick<TenantDeps, 'store' | 'reflect' | 'tenantRoot'>,
  userId: number,
  account: string,
  opts?: UserRootOptions,
): Promise<{ readonly workspaceId: string; readonly path: string; readonly created: boolean } | undefined> {
  const root = userRootFor(deps.tenantRoot, account, opts)
  const recorded = deps.store.workspaceIdByOwnerPath(userId, root)
  if (recorded !== undefined) return { workspaceId: recorded, path: root, created: false }
  const wc = serviceOf(deps, 'workspaceController')
  if (wc === undefined) return undefined
  const value = await callService(wc, 'create', { path: root }) as
    { workspace?: { workspaceId?: string; path?: string } } | undefined
  const id = value?.workspace?.workspaceId
  if (typeof id !== 'string') return undefined
  const recordedPath = value?.workspace?.path ?? root
  // m-9:登记入口校验控制器返回路径仍在本人账号根内,拒绝把他人/根外路径入账。
  if (!withinRoot(recordedPath, root)) throw new Error(`工作区路径越出账号根: ${recordedPath}`)
  deps.store.recordWorkspace(id, userId, recordedPath)
  return { workspaceId: id, path: recordedPath, created: true }
}

/**
 * 首开引导:新工作区建好后立刻建一个空会话——客户端引导(recentWorkspace)按
 * 「工作区内最近会话的 updatedAt」挑自动落座目标,没有会话的工作区会输给其他
 * 用户的活跃工作区;带上这个空会话,新用户首屏(除秒级竞态窗口)自动落座自己的
 * 工作区。空会话会被客户端复用(connectWorkspace 优先复用可复用空成员)。
 */
export async function ensureFirstSession(
  deps: Pick<TenantDeps, 'store' | 'reflect' | 'ensurePersonalMcp'>,
  userId: number,
  workspaceId: string,
): Promise<string | undefined> {
  const sc = serviceOf(deps, 'sessionController')
  if (sc === undefined) return undefined
  const value = await callService(sc, 'create', { workspaceId }) as
    { sessionId?: string; id?: string } | undefined
  const sessionId = typeof value?.sessionId === 'string' ? value.sessionId
    : typeof value?.id === 'string' ? value.id : undefined
  if (sessionId === undefined) return undefined
  deps.store.recordSession(sessionId, userId, workspaceId)
  await deps.ensurePersonalMcp?.(sessionId)
  return sessionId
}

// withinRoot 已抽至 ./within-root.ts(T1 G4 修复;T3 sandbox 钳制共用)。
// 见该文件:双侧 realpath 实解析 + 不存在路径向上取最近存在祖先实解析拼尾段。

/** m-E:args.request 运行时归一化(null/数组/非对象一律 undefined,避免 hasOwnProperty 抛 TypeError)。 */
function requestObjectOf(args: Record<string, unknown>): Record<string, unknown> | undefined {
  const value = args.request
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 解包客户端信封:{type,rpcId,method,payload:{args:{...}}} → {rpcId, args}。 */
function unpack(body: unknown): { rpcId: string; args: Record<string, unknown> } | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const envelope = body as Record<string, unknown>
  if (envelope.type !== 'client-request' || typeof envelope.rpcId !== 'string') return undefined
  const payload = envelope.payload as Record<string, unknown> | undefined
  const args = payload?.args
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  return { rpcId: envelope.rpcId, args: args as Record<string, unknown> }
}

function frame(rpcId: string, result: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function okFrame(rpcId: string, value: unknown): Response {
  return frame(rpcId, { ok: true, value })
}

// 失败帧必须带 details:record——客户端连接层(client/connection rpc.ts)按
// rpcErrorSchema 校验 {code,message,details},缺 details 会整包解析失败,
// 用户只能看到 "invalid server-response failure (gateway/internal)" 而非真实原因。
function deniedFrame(rpcId: string, message: string): Response {
  return frame(rpcId, { ok: false, error: { code: 'tenant/denied', message, details: {} } })
}

function unauthenticatedFrame(rpcId: string, message = '未登录', setCookie?: string): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (setCookie !== undefined) headers['set-cookie'] = setCookie
  return new Response(JSON.stringify({
    type: 'server-response',
    rpcId,
    result: { ok: false, error: { code: 'tenant/unauthenticated', message, details: {} } },
  }), { status: 200, headers })
}

function failureFrame(rpcId: string, error: unknown): Response {
  return frame(rpcId, {
    ok: false,
    error: { code: 'gateway/internal', message: error instanceof Error ? error.message : String(error), details: {} },
  })
}

/** 宿主业务错误帧(保留 code/details):客户端按 code 分流处理(如
 *  `session/workspace-attach-failed` 的 details.sessionId 用于列表对账)。 */
function errorFrame(rpcId: string, code: string, message: string, details: Record<string, unknown>): Response {
  return frame(rpcId, { ok: false, error: { code, message, details } })
}

/** 归属解析:cookie → 会话(pwv 比对)→ 用户;失败返回 undefined(由守卫回 401 帧)。 */
function currentUser(ctx: { deps: TenantDeps }, request: Request): GuardContext | undefined {
  const user = sessionAccountUser(
    ctx.deps.session, ctx.deps.store, request.headers.get('cookie') ?? undefined, quarantineCheckerOf(ctx.deps),
  )
  if (user === undefined) return undefined
  if (!isValidAccountName(user.account)) return undefined
  if (ctx.deps.isAccountQuarantined?.(user.account) === true) return undefined
  return { deps: ctx.deps, userId: user.id, account: user.account }
}

/** 从守卫请求读 JSON 信封(守卫在 gateway 校验前,自行解包)。 */
async function readJson(request: Request): Promise<unknown> {
  const text = await request.text()
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function callService(service: ServiceHandle, method: string, ...params: unknown[]): Promise<unknown> {
  const fn = service[method]
  if (typeof fn !== 'function') return Promise.reject(new Error(`service method missing: ${method}`))
  return Promise.resolve((fn as (...a: unknown[]) => unknown).apply(service, params))
}

/** 写路径归属审计(kind 统一 access.tenant)。 */
function tenantAudit(deps: TenantDeps, action: string, account: string, detail: Record<string, unknown>): void {
  deps.audit({ kind: 'access.tenant', account, detail: { action, ...detail } })
}

function attachmentRpcAudit(
  deps: TenantDeps,
  ctx: GuardContext,
  ok: boolean,
  detail: Record<string, unknown>,
  sessionId?: string,
): void {
  deps.audit({
    kind: 'access.attachment-isolation',
    account: ctx.account,
    ok,
    detail: {
      ...detail,
      surface: 'rpc',
      ...(sessionId === undefined ? {} : { sessionId }),
    },
  })
}

/**
 * 81/82 O5 + B-3:单个附件引用归属校验(session/attachment 与 session/prompt、subagents/prompt 共用)。
 * - attachment 对象存在但 attachmentId 非规范字符串(含数组/数字等)→ malformed 拒绝并审计
 *   (fail-closed;上游 dsh-attachment-local 用 `String(ref.attachmentId)` 会吞掉 `['sha256:...']`,B-3);
 * - 规范 id:admin 放行并写 allow+admin 审计;非 admin 按 accountOwnsAttachment/owners 判定,
 *   lookup 异常按 lookup-failed 拒绝;返回拒绝帧或 undefined(放行)。
 */
function checkRpcAttachment(
  deps: TenantDeps,
  ctx: GuardContext,
  rpcId: string,
  rawObjectId: unknown,
  sessionId?: string,
): Response | undefined {
  if (!isAttachmentId(rawObjectId)) {
    attachmentRpcAudit(deps, ctx, false, { decision: 'deny', reason: 'malformed' }, sessionId)
    return deniedFrame(rpcId, RPC_DENY_REASON)
  }
  const objectId = rawObjectId
  const role = deps.store.getUserById(ctx.userId)?.role
  if (role === 'admin') {
    attachmentRpcAudit(deps, ctx, true, { decision: 'allow', admin: true, objectId }, sessionId)
    return undefined
  }
  let owns = false
  let owners: string[] = []
  let lookupFailed = false
  // m-F:两次查询同一 try/catch;任一失败统一 lookupFailed(含仅首查询抛错),unknownOwner 不豁免。
  try {
    owns = deps.store.accountOwnsAttachment(ctx.account, objectId)
    if (!owns) {
      const list = deps.store.attachmentOwners(objectId)
      if (Array.isArray(list)) owners = list
      else lookupFailed = true
    }
  } catch {
    lookupFailed = true
  }
  if (lookupFailed) {
    attachmentRpcAudit(deps, ctx, false, { decision: 'deny', objectId, reason: 'lookup-failed' }, sessionId)
    return deniedFrame(rpcId, RPC_DENY_REASON)
  }
  if (owns) return undefined
  const unknownOwner = deps.attachmentIsolation?.unknownOwner === 'allow' ? 'allow' : 'deny'
  if (owners.length === 0 && unknownOwner === 'allow') return undefined
  attachmentRpcAudit(deps, ctx, false, {
    decision: 'deny',
    objectId,
    reason: owners.length === 0 ? 'unknown-owner' : 'other-account',
    ...(owners.length > 0 ? { ownerAccounts: owners } : {}),
  }, sessionId)
  return deniedFrame(rpcId, RPC_DENY_REASON)
}

/**
 * B-4/B-4a:prompt content 中附件引用的归属校验(逐项,任一不通过整条拒绝)。
 * 对齐上游 `admitPromptContent`:除 `type === 'text'` 外,任何 part 只要携带
 * `attachment` 键(包括未知 type,如 `{type:'foo', attachment:{attachmentId:...}}`)
 * 都会被上游当作图片/文件引用原样准入并在后续读取——必须按同一口径校验归属,
 * 不能只认 `image`/`file`(否则未知 type 可绕过租户校验引用他人附件)。
 * `attachment` 非对象(null/字符串等)上游会包装为无效引用,保持交上游拒绝;
 * 对象但缺/错 attachmentId 由 checkRpcAttachment 判 malformed 拒绝。
 */
function checkPromptContentAttachments(
  deps: TenantDeps,
  ctx: GuardContext,
  rpcId: string,
  content: unknown,
  sessionId?: string,
): Response | undefined {
  if (!Array.isArray(content)) return undefined
  for (const part of content) {
    if (part === null || typeof part !== 'object' || Array.isArray(part)) continue
    const record = part as Record<string, unknown>
    if (record.type === 'text') continue
    if (!Object.prototype.hasOwnProperty.call(record, 'attachment')) continue
    const attachment = record.attachment
    if (attachment === null || typeof attachment !== 'object' || Array.isArray(attachment)) continue
    const denied = checkRpcAttachment(
      deps,
      ctx,
      rpcId,
      (attachment as Record<string, unknown>).attachmentId,
      sessionId,
    )
    if (denied !== undefined) return denied
  }
  return undefined
}

/**
 * 注册全部租户守卫;返回组合 disposer。
 * slice-1 覆盖:workspace 写路径/picker 钳制/session 建与归属校验;
 * session/create 对他人 workspaceId 明确拒绝(文案含引导)——自动落座自己的
 * 工作区由登录开通保障(开通根工作区+首开空会话赢得 recentWorkspace 竞争);
 * 自动引导仍挑中他人工作区的极端竞态由门禁角标拒绝监听补可见提示。
 * follow(WS mux)不注册——见 R12。
 */
// signal 透传:session 控制器多个 Remote 方法(prompt/page/search/openWorkspacePath)
// 以 (request, signal) 签名消费 AbortSignal,prompt 首行即 signal.throwIfAborted();
// 直调漏传会让每次调用抛 TypeError,再被 failureFrame 包成协议外信封(发送会话即挂)。
type GuardHandler = (
  rpcId: string, args: Record<string, unknown>, ctx: GuardContext, signal: AbortSignal,
) => Response | Promise<Response>

export function registerTenantGuards(deps: TenantDeps, connection: { fetch: TenantFetchRegistry }): () => void {
  const disposers: Array<() => void> = []
  const register = (path: string, handler: GuardHandler): void => {
    const dispose = connection.fetch.register({
      path,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        deps.ensureMux?.()
        const body = await readJson(request)
        const unpacked = unpack(body)
        if (unpacked === undefined) return new Response('invalid client-request message', { status: 400 })
        const rejection = cookieAccountRejection(deps, request.headers.get('cookie') ?? undefined)
        if (rejection !== undefined) {
          deps.audit({
            kind: 'access.session.rejected',
            account: rejection.account,
            ok: false,
            detail: { reason: rejection.reason, surface: 'tenant-guard' },
          })
          return unauthenticatedFrame(unpacked.rpcId, accountPolicyMessage(rejection.reason), deps.session.clearCookieHeader())
        }
        const ctx = currentUser({ deps }, request)
        if (ctx === undefined) return unauthenticatedFrame(unpacked.rpcId)
        try {
          return await handler(unpacked.rpcId, unpacked.args, ctx, request.signal)
        } catch (error) {
          return failureFrame(unpacked.rpcId, error)
        }
      },
    })
    disposers.push(() => { void dispose() })
  }

  // ── workspace/create:路径钳制到用户根 + 归属记账 ──
  register('/api/workspace/create', async (rpcId, args, ctx) => {
    const request = args.request as { path?: string } | undefined
    const path = typeof request?.path === 'string' ? request.path : ''
    const root = userRoot(ctx)
    if (path === '' || !withinRoot(path, root)) {
      return deniedFrame(rpcId, `工作区路径必须在你的目录 ${root} 之内`)
    }
    const wc = serviceOf(deps, 'workspaceController')
    if (wc === undefined) return failureFrame(rpcId, new Error('workspaceController not ready'))
    const value = await callService(wc, 'create', request) as { workspace?: { workspaceId?: string; path?: string } } | undefined
    const id = value?.workspace?.workspaceId
    if (typeof id === 'string') {
      const recordedPath = value?.workspace?.path ?? path
      if (!withinRoot(recordedPath, root)) {
        tenantAudit(deps, 'workspace.create.denied', ctx.account, { reason: 'path-outside-root', path: recordedPath })
        return deniedFrame(rpcId, `工作区路径必须在你的目录 ${root} 之内`)
      }
      deps.store.recordWorkspace(id, ctx.userId, recordedPath)
    }
    tenantAudit(deps, 'workspace.create', ctx.account, { path })
    return okFrame(rpcId, value)
  })

  // ── workspace/initializeDefault:每用户默认工作区=其根目录(上游 create 幂等:
  //    已登记路径返回 created:false,无需自建合成值) ──
  register('/api/workspace/initializeDefault', async (rpcId, _args, ctx) => {
    const wc = serviceOf(deps, 'workspaceController')
    if (wc === undefined) return failureFrame(rpcId, new Error('workspaceController not ready'))
    const root = userRoot(ctx)
    const value = await callService(wc, 'create', { path: root }) as { workspace?: { workspaceId?: string; path?: string } } | undefined
    const recordedPath = value?.workspace?.path ?? root
    if (typeof recordedPath !== 'string' || !withinRoot(recordedPath, root)) {
      tenantAudit(deps, 'workspace.initializeDefault.denied', ctx.account, { reason: 'path-outside-root', path: recordedPath })
      return deniedFrame(rpcId, `工作区路径必须在你的目录 ${root} 之内`)
    }
    const id = value?.workspace?.workspaceId
    if (typeof id === 'string') deps.store.recordWorkspace(id, ctx.userId, recordedPath)
    return okFrame(rpcId, value)
  })

  // ── workspace 写路径(归属校验后直调) ──
  // 两族载荷不同(2026-11-12 修复「归档会话必被拒」):workspace 系上游 wire 带
  // workspaceId(archive/pin 系只带 sessionId,无 workspaceId——workspace-controller
  // index.ts WorkspaceArchiveSessionRequest),统一取 workspaceId 会把空串判成非本人,
  // 会话悬停归档/置顶按钮与右键菜单项点击后全部「工作区不存在或不属于你」。
  // 故按族分检:workspace 系校验 workspaceId 归属;session 系校验 sessionId 归属
  // (账本 sessionOwner,与 mux 策略同一事实源)。
  const workspaceOwned = ['delete', 'rename', 'insertBefore', 'insertSessionBefore', 'archiveAllSessions'] as const
  for (const name of workspaceOwned) {
    register(`/api/workspace/${name}`, async (rpcId, args, ctx) => {
      const request = args.request as { workspaceId?: string; sessionId?: string } | undefined
      const workspaceId = typeof request?.workspaceId === 'string' ? request.workspaceId : ''
      if (workspaceId === '' || deps.store.workspaceOwner(workspaceId) !== ctx.userId) {
        return deniedFrame(rpcId, '工作区不存在或不属于你')
      }
      const wc = serviceOf(deps, 'workspaceController')
      if (wc === undefined) return failureFrame(rpcId, new Error('workspaceController not ready'))
      const value = await callService(wc, name, request)
      if (name === 'delete') deps.store.forgetWorkspace(workspaceId)
      if (name === 'insertSessionBefore' && typeof request?.sessionId === 'string') {
        deps.store.recordSession(request.sessionId, ctx.userId, workspaceId)
      }
      tenantAudit(deps, `workspace.${name}`, ctx.account, { workspaceId })
      return okFrame(rpcId, value)
    })
  }

  // session 系 workspace 动作(UI 归档/置顶;上游 wire 载荷只带 sessionId)。
  const sessionOwned = ['pinSession', 'unpinSession', 'archiveSession', 'unarchiveSession'] as const
  for (const name of sessionOwned) {
    register(`/api/workspace/${name}`, async (rpcId, args, ctx) => {
      const request = args.request as { sessionId?: string } | undefined
      const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : ''
      if (sessionId === '' || deps.store.sessionOwner(sessionId) !== ctx.userId) {
        return deniedFrame(rpcId, '会话不存在或不属于你')
      }
      const wc = serviceOf(deps, 'workspaceController')
      if (wc === undefined) return failureFrame(rpcId, new Error('workspaceController not ready'))
      const value = await callService(wc, name, request)
      tenantAudit(deps, `workspace.${name}`, ctx.account, { sessionId })
      return okFrame(rpcId, value)
    })
  }

  // ── directoryPicker:路径钳制到用户根 ──
  register('/api/directoryPicker/list', async (rpcId, args, ctx) => {
    const dpc = serviceOf(deps, 'directoryPickerController')
    if (dpc === undefined) return failureFrame(rpcId, new Error('directoryPickerController not ready'))
    const root = userRoot(ctx)
    const raw = args.path
    const path = typeof raw === 'string' && raw !== '' ? resolve(raw) : root
    if (!withinRoot(path, root)) return deniedFrame(rpcId, `只能浏览你的目录 ${root}`)
    const value = await callService(dpc, 'list', path)
    return okFrame(rpcId, value)
  })
  // WP3.1:原生宿主目录选择器(pick)在多账号产品面不可达——它绕开用户目录钳制,
  // 直接唤起宿主侧原生对话框;产品 UI 使用 list/createDirectory(已钳制)。
  register('/api/directoryPicker/pick', (rpcId, _args, ctx) => {
    tenantAudit(deps, 'picker.pick.denied', ctx.account, {})
    return deniedFrame(rpcId, '多账号模式下不支持宿主原生目录选择，请使用目录列表')
  })
  register('/api/directoryPicker/createDirectory', async (rpcId, args, ctx) => {
    const dpc = serviceOf(deps, 'directoryPickerController')
    if (dpc === undefined) return failureFrame(rpcId, new Error('directoryPickerController not ready'))
    const root = userRoot(ctx)
    const path = typeof args.path === 'string' ? resolve(args.path) : ''
    if (path === '' || typeof args.name !== 'string' || args.name === '' || !withinRoot(path, root)) {
      return deniedFrame(rpcId, `只能在你的目录 ${root} 内创建`)
    }
    const value = await callService(dpc, 'createDirectory', path, args.name)
    tenantAudit(deps, 'picker.createDirectory', ctx.account, { path: join(path, args.name) })
    return okFrame(rpcId, value)
  })

  // ── session/create:归属校验(明确报错+引导)+ 会话记账 ──
  // 他人 workspaceId 明确拒绝,文案即引导(客户端手动路径的 toast 会透出 message;
  // 自动引导路径的静默失败由门禁角标监听拒绝帧补提示,见 pages.ts BADGE_SCRIPT)。
  // 自动落座由登录开通保障:开通过的工作区 + 首开空会话让 recentWorkspace 首屏
  // 选中用户自己的工作区(拒绝仅发生在点他人工作区/极端竞态,属预期反馈)。
  register('/api/session/create', async (rpcId, args, ctx) => {
    let request = args.request as
      { workspaceId?: string; cwd?: string; sessionId?: string; agentPreset?: string | undefined } | undefined
    // 个人预设(T6 扩展,2026-11-30):只能用本人的 `user:<userId>:<slug>`;他人预设
    // 的组合可能引用他人技能目录,必须在建会话前拒绝(注册表本身不做归属判定)。
    const requestedPreset = typeof request?.agentPreset === 'string' ? request.agentPreset : undefined
    if (requestedPreset !== undefined) {
      const presetOwner = personalPresetOwner(requestedPreset)
      if (presetOwner !== undefined && presetOwner !== ctx.userId) {
        tenantAudit(deps, 'session.create.denied', ctx.account, { reason: 'preset-owner', agentPreset: requestedPreset })
        return deniedFrame(rpcId, '该预设属于其他用户，不能用于你的会话')
      }
      // 受管产品预设(领域专家开发助手、文生图、视频生成)被停用/删除 → 预设取消:
      // 剥掉 agentPreset,会话按部署默认预设创建(与 mount 回退同语义:标准模式)。
      if (managedPresetUnavailable(requestedPreset, deps.store)) {
        tenantAudit(deps, 'session.create.fallback', ctx.account, { reason: 'managed-preset-disabled', agentPreset: requestedPreset })
        request = { ...request, agentPreset: undefined }
      }
    }
    const root = userRoot(ctx)
    const workspaceId = typeof request?.workspaceId === 'string' ? request.workspaceId : undefined
    // B-1/B-1'(2026-12-30,与 #261 同口径):守卫必须校验**将要转发的同一个原始字符串**,
    // 不能先 resolve。Node resolve 会词法折叠 `..`(`<根>/link/../etc` 折成 `<根>/etc` 放行),
    // 而上游按原串做真实路径遍历,物理上落到根外。withinRoot 自身按物理语义逐段解析
    // (相对输入锚定 process.cwd 且不词法折叠);会话载荷 cwd 仍强制绝对路径(与 mux 一致)。
    const cwd = typeof request?.cwd === 'string' ? request.cwd : undefined
    if (workspaceId !== undefined && deps.store.workspaceOwner(workspaceId) !== ctx.userId) {
      return deniedFrame(rpcId, '该工作区不属于你：请在左侧点击你自己的工作区（家目录）新建会话')
    }
    if (workspaceId === undefined && cwd !== undefined && (!isAbsolute(cwd) || !withinRoot(cwd, root))) {
      return deniedFrame(rpcId, `会话目录必须是你目录 ${root} 之内的绝对路径`)
    }
    // G5 修复(2026-11-11):不带 workspaceId 且不带 cwd 的缺省分支——上游落宿主 defaultCwd
    // (session-controller lib/index.js:673 附近),多用户下即落共享宿主目录;钳制为强制 cwd=用户根。
    const defaultCwdPatched = workspaceId === undefined && cwd === undefined
    const payload0 = request === undefined ? request : { ...request, ...(defaultCwdPatched ? { cwd: root } : {}) }
    // 复用会话 id 只认自己的(客户端选择残留他人 id 时剥掉,按全新会话建)
    const reuseId = typeof request?.sessionId === 'string' && deps.store.sessionOwner(request.sessionId) === ctx.userId
      ? request.sessionId
      : undefined
    const sc = serviceOf(deps, 'sessionController')
    if (sc === undefined) return failureFrame(rpcId, new Error('sessionController not ready'))

    // ── 顺序修复(2026-11-19):带 workspaceId 时「先建会话 → 记账 → 再 attachSession」──
    // 宿主 sessionController.create 带 workspaceId 时内部先 workspace.attachSession()
    // 广播成员关系、后返回 sessionId;守卫若照旧透传,广播早于 ownership 记账,mux 对
    // workspace/follow 的逐会话判定(`session/<id>` 绑定)看不到新会话 → 成员关系更新
    // 被丢弃 → 客户端 workspace 快照 sessionIds 恒空 → hero chip 回落「选择工作区」、
    // 输入框 inert,且每次点击都新建 blank(新增工作区后必现,刷新一次才恢复)。
    // 故改为以 cwd 建/复用(不触发 attach),记账后再 registry.attachSession 广播。
    // 仅当未同时带 cwd(宿主本身拒 workspaceId+cwd 并存)且注册表可用时走此路;
    // 注册表缺席(上游漂移)退回原直通路径,保持可用性。
    const registry = serviceOf(deps, 'workspaceRegistry') as WorkspaceRegistryFace | undefined
    if (workspaceId !== undefined && cwd === undefined && registry !== undefined) {
      const workspace = registry.get(workspaceId)
      if (workspace !== undefined) {
        // B-2:registry.path 只是创建时快照,转发前必须按当前文件系统物理复核是否仍在
        // 本人账号根内(替换成指向他人/宿主机目录的 symlink 会被 withinRoot 识破)。
        if (!isAbsolute(workspace.path) || !withinRoot(workspace.path, root)) {
          tenantAudit(deps, 'session.create.denied', ctx.account, {
            reason: 'workspace-path-outside-root', workspaceId, source: 'registry', path: workspace.path,
          })
          return deniedFrame(rpcId, `该工作区目录不在你的目录 ${root} 之内，已拒绝新建会话`)
        }
        // 与宿主 reusable 谓词同构:未归档 + 本工作区成员;否则按全新会话建(剥掉残留 id)。
        const reusable = reuseId !== undefined
          && workspace.sessionIds.includes(reuseId)
          && !registry.archivedSessionIds.includes(reuseId)
        const createRequest: Record<string, unknown> = { cwd: workspace.path }
        if (reusable) createRequest.sessionId = reuseId
        if (request?.agentPreset !== undefined) createRequest.agentPreset = request.agentPreset
        const value = await callService(sc, 'create', createRequest) as
          { sessionId?: string; id?: string } | undefined
        const sessionId = typeof value?.sessionId === 'string' ? value.sessionId
          : typeof value?.id === 'string' ? value.id : undefined
        if (sessionId !== undefined) {
          deps.store.recordSession(sessionId, ctx.userId, workspaceId)
          try {
            await workspace.attachSession(sessionId)
          } catch (error) {
            // B-2:首次创建的会话在 attach 失败时回滚归属行,不留下可经 sessionValidated
            // 继续使用(且 cwd 已落到错误位置)的"已创建"会话;复用旧会话保持原归属不变。
            if (!reusable) deps.store.deleteSession(sessionId)
            tenantAudit(deps, 'session.create.attach-failed', ctx.account, {
              workspaceId, sessionId, rolledBack: !reusable,
              error: error instanceof Error ? error.message : String(error),
            })
            return errorFrame(rpcId, 'session/workspace-attach-failed',
              `session "${sessionId}" was created but could not attach to workspace "${workspaceId}": ${error instanceof Error ? error.message : String(error)}`,
              { sessionId, workspaceId, rolledBack: !reusable })
          }
        }
        tenantAudit(deps, 'session.create', ctx.account, { workspaceId, cwd: null })
        return okFrame(rpcId, value)
      }
    }

    // B-2:fallback(无 registry / registry 缺条目 / 注册表缺席)仍把 workspaceId 交给
    // 上游解析,转发前按账本登记路径校验物理边界,脏账本行(fail-closed)不得穿透。
    if (workspaceId !== undefined) {
      const workspacePath = deps.store.workspacePath(workspaceId)
      if (workspacePath === undefined || !isAbsolute(workspacePath) || !withinRoot(workspacePath, root)) {
        tenantAudit(deps, 'session.create.denied', ctx.account, {
          reason: 'workspace-path-outside-root', workspaceId, source: 'store', path: workspacePath ?? null,
        })
        return deniedFrame(rpcId, `该工作区目录不在你的目录 ${root} 之内，已拒绝新建会话`)
      }
    }

    const payload = payload0 === undefined ? payload0 : { ...payload0, sessionId: reuseId }
    const value = await callService(sc, 'create', payload) as { sessionId?: string; id?: string } | undefined
    const sessionId = typeof value?.sessionId === 'string' ? value.sessionId : typeof value?.id === 'string' ? value.id : undefined
    if (sessionId !== undefined) {
      deps.store.recordSession(sessionId, ctx.userId, workspaceId ?? null)
      // 归属行已落库:补挂个人 MCP(agent/created 时账本还没这行 → 首挂会跳过)。
      await deps.ensurePersonalMcp?.(sessionId)
    }
    tenantAudit(deps, 'session.create', ctx.account, { workspaceId: workspaceId ?? null, cwd: cwd ?? (defaultCwdPatched ? root : null) })
    return okFrame(rpcId, value)
  })

  // ── session 其余端点(载荷带 sessionId/workspaceId 时校验归属;否则放行直调;
  //    流类端点(follow/observeState 流形态)走 WS mux 由 T2 policy 过滤,unary 形态在此列) ──
  // T1 补全(2026-11-11,G1/G2):state/projections/selectModel/updateQueue/wait 为 unary 且
  // 载荷带 sessionId——通用归属校验即覆盖。
  const sessionValidated = [
    'rename', 'cancel', 'fork', 'page', 'search', 'observeState',
    'observeProjections', 'prompt', 'control', 'attachment',
    'openWorkspacePath', 'canOpenWorkspacePath', 'initializeDefaultModel',
    'state', 'projections', 'selectModel', 'updateQueue', 'wait',
  ]
  for (const name of sessionValidated) {
    register(`/api/session/${name}`, async (rpcId, args, ctx, signal) => {
      const request0 = requestObjectOf(args)
      const sessionId = firstString(request0, 'sessionId') ?? firstString(args, 'sessionId')
      const workspaceId = firstString(request0, 'workspaceId') ?? firstString(args, 'workspaceId')
      const cwd = firstString(request0, 'cwd') ?? firstString(args, 'cwd')
      const root = userRoot(ctx)
      if (sessionId !== undefined && deps.store.sessionOwner(sessionId) !== ctx.userId) {
        return deniedFrame(rpcId, '会话不存在或不属于你')
      }
      if (workspaceId !== undefined && deps.store.workspaceOwner(workspaceId) !== ctx.userId) {
        return deniedFrame(rpcId, '工作区不存在或不属于你')
      }
      if (sessionId === undefined && workspaceId === undefined && cwd !== undefined
        && (!isAbsolute(cwd) || !withinRoot(cwd, root))) {
        return deniedFrame(rpcId, `路径必须是你目录 ${root} 之内的绝对路径`)
      }
      // 81/82 O5 + B-3/B-4:session/attachment 按账号校验归属(O7:管理员放行并写 allow+admin 审计;
      // 附件对象存在但 attachmentId 非规范 → malformed 拒绝;attachment 缺失/null/非对象
      // 保持交上游 session/attachment-invalid)。
      if (name === 'attachment' && deps.attachmentIsolation?.guardAttachmentRpc !== false) {
        const payload0 = request0 ?? args
        const attachmentRaw = payload0.attachment ?? (request0 === undefined ? undefined : args.attachment)
        const attachmentObj = attachmentRaw !== null && typeof attachmentRaw === 'object' && !Array.isArray(attachmentRaw)
          ? attachmentRaw as Record<string, unknown>
          : undefined
        if (attachmentObj !== undefined) {
          const denied = checkRpcAttachment(deps, ctx, rpcId, attachmentObj.attachmentId, sessionId)
          if (denied !== undefined) return denied
        }
      }
      // B-4:session/prompt 携带 image/file 附件引用时按归属校验(防止引用他人已存储附件入库/入模型)。
      if (name === 'prompt' && deps.attachmentIsolation?.guardAttachmentRpc !== false) {
        const content = request0 !== undefined && Object.prototype.hasOwnProperty.call(request0, 'content')
          ? request0.content
          : args.content
        const denied = checkPromptContentAttachments(deps, ctx, rpcId, content, sessionId)
        if (denied !== undefined) return denied
      }
      const sc = serviceOf(deps, 'sessionController')
      if (sc === undefined) return failureFrame(rpcId, new Error('sessionController not ready'))
      // selectModel 预设-模型能力硬守卫(2026-11-30):文生图预设仅允许「图片生成」模型、
      // 视频生成预设仅允许「视频生成」模型、普通对话预设禁止切纯生成模型,防绕过 UI 误选。
      if (name === 'selectModel' && sessionId !== undefined) {
        const provider = firstString(request0, 'provider') ?? firstString(args, 'provider')
        const model = firstString(request0, 'model') ?? firstString(args, 'model')
        if (model !== undefined) {
          let activePreset: string | undefined
          try {
            const proj = await callService(sc, 'projections', { sessionId }, signal)
            activePreset = presetFromProjections(proj)
          } catch { /* 读取投影失败不阻断合法切换 */ }
          if (!isModelAllowedForPreset(activePreset, { ...(provider === undefined ? {} : { provider }), id: model })) {
            const hint = activePreset === IMAGE_GEN_PRESET_ID
              ? '当前为「文生图」预设，仅可选择带「图片生成」标签的多模态模型'
              : activePreset === VIDEO_GEN_PRESET_ID
                ? '当前为「视频生成」预设，仅可选择带「视频生成」标签的多模态模型'
                : '纯图片/视频生成模型仅可在「文生图」或「视频生成」预设下使用'
            tenantAudit(deps, 'session.selectModel.denied', ctx.account, { sessionId, agentPreset: activePreset ?? null, provider: provider ?? null, model })
            return deniedFrame(rpcId, hint)
          }
        }
      }
      // WP3.2/D13:会话搜索在账号作用域内调用(包装层强制注入归属 id 过滤);响应
      // 再按归属账本裁剪兜底(包装缺席/上游漂移时也不会漏出他人会话)。
      if (name === 'search') {
        const value = await runWithSessionSearchUser(
          ctx.userId,
          () => callService(sc, name, request0 ?? args, signal),
        )
        const allowed = new Set(deps.store.sessionIdsAccessibleBy(ctx.userId))
        const shape = value as { items?: unknown } | undefined
        if (Array.isArray(shape?.items)) {
          const items = shape.items.filter((item) => {
            const sessionId = (item as { sessionId?: unknown } | null)?.sessionId
            return typeof sessionId === 'string' && allowed.has(sessionId)
          })
          return okFrame(rpcId, { ...(value as Record<string, unknown>), items })
        }
        return okFrame(rpcId, value)
      }
      const value = await callService(sc, name, request0 ?? args, signal)
      return okFrame(rpcId, value)
    })
  }

  // ── B-4:subagents/prompt 子会话归属 + content 附件归属校验(上游仅按 childSessionId
  //    资源查会话,不校验附件归属;这里按账本收口后进程内直调)。──
  register('/api/subagents/prompt', async (rpcId, args, ctx, signal) => {
    const request0 = requestObjectOf(args)
    const childSessionId = firstString(request0, 'childSessionId') ?? firstString(args, 'childSessionId')
    if (childSessionId === undefined || deps.store.sessionOwner(childSessionId) !== ctx.userId) {
      tenantAudit(deps, 'subagents.prompt.denied', ctx.account, { reason: 'owner' })
      return deniedFrame(rpcId, '会话不存在或不属于你')
    }
    if (deps.attachmentIsolation?.guardAttachmentRpc !== false) {
      const content = request0 !== undefined && Object.prototype.hasOwnProperty.call(request0, 'content')
        ? request0.content
        : args.content
      const denied = checkPromptContentAttachments(deps, ctx, rpcId, content, childSessionId)
      if (denied !== undefined) return denied
    }
    const subagents = serviceAs(deps, 'subagents', ctx.userId)
    if (subagents === undefined) return failureFrame(rpcId, new Error('subagents not ready'))
    const value = await callService(subagents, 'prompt', request0 ?? args, signal)
    return okFrame(rpcId, value)
  })

  // ── skills/list(冷会话斜杠菜单):上游 SessionSkillCatalog 只按 sessionId 读投影,
  //    不校验归属。这里按会话账本补同一把锁,他人会话一律拒;数据面仍委派上游
  //    服务(不复制 cwd/preset 解析)。热会话同一路径也经此,归属一致。
  register('/api/skills/list', async (rpcId, args, ctx, signal) => {
    const request0 = requestObjectOf(args)
    const sessionId = firstString(request0, 'sessionId') ?? firstString(args, 'sessionId')
    if (sessionId === undefined || deps.store.sessionOwner(sessionId) !== ctx.userId) {
      tenantAudit(deps, 'skills.list.denied', ctx.account, { reason: 'owner' })
      return deniedFrame(rpcId, '会话不存在或不属于你')
    }
    const catalog = serviceOf(deps, 'sessionSkillCatalog')
    if (catalog === undefined) return failureFrame(rpcId, new Error('sessionSkillCatalog not ready'))
    const value = await callService(catalog, 'list', request0 ?? args, signal)
    return okFrame(rpcId, value)
  })

  // ── session/modelCatalog 专路(2026-11-13,模型能力 tag):catalog 请求不带
  //    sessionId/workspaceId/cwd,通用循环守卫本就全放行——专路只为在响应上富化
  //    「视觉」badge(能力真值=llm-pi-ai 配置行 input/defaultInput,见 model-catalog.ts)。
  //    configEditor 经 reflect 机会语义读取,缺席/未就绪→空索引=逐字段纯透传;
  //    富化只补缺,provider 自带 badge(官方 listing 来源)与 failures 原样不动。
  //    同一 RPC 亦供上游 ui-model-selection(触发器/上游菜单)——一处富化双端亮。 ──
  register('/api/session/modelCatalog', async (rpcId, args, ctx, signal) => {
    const sc = serviceOf(deps, 'sessionController')
    if (sc === undefined) return failureFrame(rpcId, new Error('sessionController not ready'))
    const request0 = requestObjectOf(args)
    const reqSessionId = firstString(request0, 'sessionId') ?? firstString(args, 'sessionId')
    const reqPreset = firstString(request0, 'agentPreset') ?? firstString(args, 'agentPreset')
    if (reqSessionId !== undefined && deps.store.sessionOwner(reqSessionId) !== ctx.userId) {
      return deniedFrame(rpcId, '会话不存在或不属于你')
    }
    // rc.2:模型目录改由 settings-controller 的 modelController.catalog() 提供
    // (sessionController 已无 modelCatalog);兼容旧桩走 readHostModelCatalog。
    const value = await readHostModelCatalog(deps.reflect, signal)
    let visionIndex: Map<string, Set<string>> = new Map()
    const configEditor = serviceOf(deps, 'configEditor') as { configuration?: () => unknown } | undefined
    try {
      const configuration = configEditor?.configuration?.()
      if (configuration !== undefined) visionIndex = visionIndexFromConfigEditor(configuration)
    } catch { /* 配置面未就绪:空索引=纯透传,不炸目录读 */ }
    const enriched = enrichModelCatalog(value ?? {}, visionIndex)
    let filterPreset = reqPreset
    if (filterPreset === undefined && reqSessionId !== undefined) {
      try {
        const proj = await callService(sc, 'projections', { sessionId: reqSessionId }, signal)
        filterPreset = presetFromProjections(proj)
      } catch { /* 读取失败退回普通对话视图 */ }
    }
    // 过滤只对「带会话上下文」的请求生效(2026-12-01 回退 2026-11-30 的恒开过滤)。
    //
    // 教训链:0.2.12 只过滤带 sessionId/agentPreset 的请求 → 空会话菜单漏出 12 个
    // 纯生成模型;0.2.13 改为「恒开」把无参数请求也按普通对话过滤。后者修好了自家
    // 菜单,却打断了上游触发器:ui-model-selection 的输入框模型按钮**只**用共享的
    // 无参数 `session/modelCatalog()` 建 choices(ModelSelect.tsx:103-128, wire 签名
    // 零参数见 typert.remote-client),当前选中的图片/视频模型不在目录里 →
    // currentChoice 恒 undefined → 按钮回退「请选择模型」、aria 也无当前项
    // (ModelSelect.tsx:395-407)。state.routable 与 label 槽都救不了这条路径
    // (前者未被该组件读取,后者只在 currentChoice 存在时才渲染)。
    //
    // 因此共享目录必须保持完整(上游语义):无参请求原样返回 enriched。
    // 越权选模由下面的 selectModel 能力守卫兜底——文生图/视频生成预设之外的会话
    // 选生成模型会被明确拒绝,不会静默生效。自家抽屉菜单不走这条无参路径
    // (model-menu.tsx 恒带 sessionId/agentPreset),所以按预设过滤仍然生效。
    const scoped = filterPreset !== undefined || reqSessionId !== undefined
    return okFrame(rpcId, scoped ? filterModelCatalogForPreset(enriched, filterPreset) : enriched)
  })

  // ── session/thinkingAuto 专路(2026-11-18,思考强度自动模式开关)──
  // 读 {request:{sessionId}} → {enabled};写 {request:{sessionId, enabled}} → {enabled}。
  // 纯 access 记账(users.db sessions.thinking_auto,不打扰上游 sessionController):
  // 宿主侧 thinking-auto 路由器按此开关在消息入箱时自动调 agent.model.select 选档。
  // 默认开启(列默认 1,用户拍板);归属守卫同通用循环——会话必须存在且属于当前用户。
  register('/api/session/thinkingAuto', (rpcId, args, ctx) => {
    const request0 = requestObjectOf(args)
    const sessionId = firstString(request0, 'sessionId') ?? firstString(args, 'sessionId')
    if (sessionId === undefined || deps.store.sessionOwner(sessionId) !== ctx.userId) {
      tenantAudit(deps, 'thinking.auto.denied', ctx.account, { reason: 'owner' })
      return deniedFrame(rpcId, '会话不存在或不属于你')
    }
    // enabled 键存在即必须可解释为布尔:近似拼写、''、0、'false' 一律拒绝,不得静默
    // 落成读支(调用方会误以为写入成功);键缺席才是读。
    const enabledKey = keyKindOf(request0, 'enabled') ?? keyKindOf(args, 'enabled')
    if (enabledKey === 'near') {
      tenantAudit(deps, 'thinking.auto.denied', ctx.account, { sessionId, reason: 'enabled' })
      return deniedFrame(rpcId, 'enabled 无效')
    }
    const enabledArg = firstBoolean(request0, 'enabled') ?? firstBoolean(args, 'enabled')
    if (enabledKey === 'exact' && enabledArg === undefined) {
      tenantAudit(deps, 'thinking.auto.denied', ctx.account, { sessionId, reason: 'enabled' })
      return deniedFrame(rpcId, 'enabled 无效')
    }
    if (enabledArg === undefined) {
      return okFrame(rpcId, { enabled: deps.store.thinkingAutoOf(sessionId) })
    }
    if (!deps.store.setThinkingAuto(sessionId, enabledArg)) {
      tenantAudit(deps, 'thinking.auto.denied', ctx.account, { sessionId, reason: 'owner' })
      return deniedFrame(rpcId, '会话不存在或不属于你')
    }
    tenantAudit(deps, 'thinking.auto.set', ctx.account, { sessionId, enabled: enabledArg })
    return okFrame(rpcId, { enabled: enabledArg })
  })

  // ── session/thinkingFeedback 专路(V2,2026-11-18):显式纠正「想多了/想少了」──
  // 读 {request:{sessionId}} → {bias, effectiveBias}(bias=落库原值,effectiveBias=按 24h
  //   半衰减值;两者读侧不等,无偏置/已清零 ⇒ {0,0})。
  // 写 {request:{sessionId, messageId?, direction:'less'|'more'}} → 叠加 ±0.2 后同形。
  // 清 {request:{sessionId, messageId?, direction:'reset'}} → 清零后 {0,0}。
  // 语义:会话级偏置、同向累计/反向抵消、钳位 ±0.5;归属守卫同 thinkingAuto(会话必须
  // 存在且属于当前用户,守卫在方向分流之前);messageId 仅作审计锚点(须为 ≤128 字符的
  // 字符串;存在性不做校验——access 无消息访问面,越权由会话归属挡住)。
  // 审计:写/清各一条 thinking.feedback;所有拒绝(归属/方向/锚点)记 .denied + reason。
  // 读支不记(菜单每次打开都读,避免审计流被读刷屏)。
  register('/api/session/thinkingFeedback', (rpcId, args, ctx) => {
    const request0 = requestObjectOf(args)
    const sessionId = firstString(request0, 'sessionId') ?? firstString(args, 'sessionId')
    if (sessionId === undefined || deps.store.sessionOwner(sessionId) !== ctx.userId) {
      tenantAudit(deps, 'thinking.feedback.denied', ctx.account, { reason: 'owner' })
      return deniedFrame(rpcId, '会话不存在或不属于你')
    }
    const now = Date.now()
    // 分流按**原始键存在性**并识别近似拼写:firstString 把 ''/非字符串一律折成
    // undefined,按返回值判会把 direction:''/数字/拼错键静默解释成读请求。
    const directionKey = keyKindOf(request0, 'direction') ?? keyKindOf(args, 'direction')
    if (directionKey === 'near') {
      tenantAudit(deps, 'thinking.feedback.denied', ctx.account, { sessionId, reason: 'direction' })
      return deniedFrame(rpcId, 'direction 无效')
    }
    if (directionKey === undefined) {
      const raw = deps.store.thinkingBiasOf(sessionId)
      if (raw === undefined) return okFrame(rpcId, { bias: 0, effectiveBias: 0 })
      return okFrame(rpcId, { bias: raw.bias, effectiveBias: decayBias(raw.bias, raw.updatedAt, now) })
    }
    const direction = firstString(request0, 'direction') ?? firstString(args, 'direction')
    if (direction !== 'less' && direction !== 'more' && direction !== 'reset') {
      tenantAudit(deps, 'thinking.feedback.denied', ctx.account, { sessionId, reason: 'direction' })
      return deniedFrame(rpcId, 'direction 无效')
    }
    // messageId 仅作审计锚点:限长防放大审计日志;非字符串同样拒绝(不静默丢成 '')。
    const messageKey = keyKindOf(request0, 'messageId') ?? keyKindOf(args, 'messageId')
    const messageRaw = firstString(request0, 'messageId') ?? firstString(args, 'messageId')
    if (messageKey !== undefined
      && (messageRaw === undefined || messageRaw.length > MESSAGE_ID_MAX)) {
      tenantAudit(deps, 'thinking.feedback.denied', ctx.account, { sessionId, reason: 'messageId' })
      return deniedFrame(rpcId, 'messageId 无效')
    }
    const messageId = messageRaw ?? ''
    if (direction === 'reset') {
      // 写前只读一次留痕:清零后 thinkingBiasOf 即 undefined。审计同时保留**原始落库值**
      // 与衰减后有效值——只记衰减值会在死区里显示 0,事后无法复盘清零前的真实偏置。
      const previous = deps.store.thinkingBiasOf(sessionId)
      const previousEffective = previous === undefined
        ? 0
        : decayBias(previous.bias, previous.updatedAt, now)
      if (!deps.store.resetThinkingBias(sessionId, now)) {
        tenantAudit(deps, 'thinking.feedback.denied', ctx.account, { sessionId, reason: 'owner' })
        return deniedFrame(rpcId, '会话不存在或不属于你')
      }
      tenantAudit(deps, 'thinking.feedback', ctx.account, {
        sessionId,
        messageId,
        direction,
        bias: 0,
        effectiveBias: 0,
        previousBias: previous === undefined ? 0 : previous.bias,
        previousUpdatedAt: previous === undefined ? 0 : previous.updatedAt,
        previousBiasEffective: previousEffective,
      })
      return okFrame(rpcId, { bias: 0, effectiveBias: 0 })
    }
    const written = deps.store.addThinkingBias(sessionId, direction === 'less' ? -0.2 : 0.2, now)
    if (written === undefined) {
      tenantAudit(deps, 'thinking.feedback.denied', ctx.account, { sessionId, reason: 'owner' })
      return deniedFrame(rpcId, '会话不存在或不属于你')
    }
    // 落库时已把存量衰减到 now ⇒ effectiveBias=落库值(读侧再衰减,衰减函数同源)
    tenantAudit(deps, 'thinking.feedback', ctx.account, {
      sessionId, messageId, direction, bias: written.bias, effectiveBias: written.bias,
    })
    return okFrame(rpcId, { bias: written.bias, effectiveBias: written.bias })
  })

  // ── T1 补全(G1):session/events——读任意会话完整历史,之前完全不在守卫清单 ──
  // 请求形态 SessionPageRequest:{address:{kind:'session',sessionId}} 或
  // {address:{kind:'subagent',parentSessionId,childSessionId}}(子代理历史按父归属判定)。
  register('/api/session/events', async (rpcId, args, ctx, signal) => {
    interface EventsRequest { address?: { kind?: string; sessionId?: string; parentSessionId?: string; childSessionId?: string } }
    const request0 = requestObjectOf(args) as EventsRequest | undefined
    const address = request0?.address
    const primaryId = address?.kind === 'subagent' ? address.parentSessionId : address?.sessionId
    if (typeof primaryId !== 'string' || primaryId === '' || deps.store.sessionOwner(primaryId) !== ctx.userId) {
      tenantAudit(deps, 'session.events.denied', ctx.account, { addressKind: address?.kind ?? null })
      return deniedFrame(rpcId, '会话不存在或不属于你')
    }
    const sc = serviceOf(deps, 'sessionController')
    if (sc === undefined) return failureFrame(rpcId, new Error('sessionController not ready'))
    const value = await callService(sc, 'events', request0 ?? args, signal)
    return okFrame(rpcId, value)
  })

  // ── T1 补全(G2):session/list——结果集按归属过滤(非全拒;清单语义) ──
  // 上游 SessionListValue={items:[{sessionId,parentSessionId?,origin?,cwd?,…}]}。
  // 过滤规则:sessionId 属于本人,或 parentSessionId 属于本人(subagent 子会话随父可见);
  // 未归属且无父的条目剔除(存量已由启动迁移划归 admin)。
  register('/api/session/list', async (rpcId, args, ctx, signal) => {
    const sc = serviceOf(deps, 'sessionController')
    if (sc === undefined) return failureFrame(rpcId, new Error('sessionController not ready'))
    const value = await callService(sc, 'list', args.request, signal) as { items?: Array<Record<string, unknown>> } | undefined
    const items = Array.isArray(value?.items) ? value.items : []
    // 父子边回填(2026-11-24):list 是宿主唯一成批给出 parentSessionId 的 RPC,顺手
    // 落库——否则历史子会话(本补丁之前创建的)在 mux 绑定与一元判定里永远无主,
    // 表现为「无法加载子智能体」+「session/follow no-allow」。幂等 upsert,逐次 list
    // 自愈;新会话另有 subagent/start 生命周期实时登记(plugin.ts)。
    for (const item of items) {
      const childId = typeof item.sessionId === 'string' ? item.sessionId : undefined
      const parentId = typeof item.parentSessionId === 'string' ? item.parentSessionId : undefined
      if (childId !== undefined && parentId !== undefined) deps.store.recordChildSession(childId, parentId)
    }
    const filtered = items.filter((item) => {
      const id = typeof item.sessionId === 'string' ? item.sessionId : undefined
      const parentId = typeof item.parentSessionId === 'string' ? item.parentSessionId : undefined
      if (id !== undefined && deps.store.sessionOwner(id) === ctx.userId) return true
      if (parentId !== undefined && deps.store.sessionOwner(parentId) === ctx.userId) return true
      return false
    })
    return okFrame(rpcId, { ...(value ?? {}), items: filtered })
  })

  // ── T1 补全(G2):session/workspacePathApplications——载荷按 path 寻址,钳制用户根 ──
  register('/api/session/workspacePathApplications', async (rpcId, args, ctx, signal) => {
    const request0 = requestObjectOf(args) as { path?: string } | undefined
    const path = typeof request0?.path === 'string' ? request0.path : firstString(args, 'path')
    if (path !== undefined && (!isAbsolute(path) || !withinRoot(path, userRoot(ctx)))) {
      return deniedFrame(rpcId, `路径必须是你目录 ${userRoot(ctx)} 之内的绝对路径`)
    }
    const sc = serviceOf(deps, 'sessionController')
    if (sc === undefined) return failureFrame(rpcId, new Error('sessionController not ready'))
    const value = await callService(sc, 'workspacePathApplications', request0 ?? args, signal)
    return okFrame(rpcId, value)
  })

  // ── P4-T6/T7(2026-11-11):双层插件个人层端点+审批流(复用守卫 register=cookie 认证+审计) ──
  // T6(2026-11-18):装载器随 deps 注入——启停/移除/转内置即刻生效,零重启。
  ensureApprovalSchema(deps.store)
  const approvalFlow = new ApprovalFlow(deps)
  registerUserPluginRoutes(deps, register, {
    flow: approvalFlow,
    isAdmin: (userId: number) => deps.store.getUserById(userId)?.role === 'admin',
  }, deps.pluginLoader)

  // ── 记忆账号路由守卫(23 号 M-T2,S-6 修复,2026-11-16)─────────────────
  // unary SRC 通道的 invocation.principal 是 owner peer(不携带 userId,mux.ts
  // 头注:eterna-user principal 只存在于流通道)——panel 的记忆三端点因此拿不
  // 到登录账号,面板回落全局路径(已归档改名→空)。正解=身份面在守卫:本守卫
  // register 的 fetch 已做 cookie 认证(currentUser→userId/account),经 glue
  // provide 的 eterna-memory-accounts 账号路由面(账号级原语)完成路由与裁决。
  // 铁律对账:T2 路由面独占=access 是唯一合法的守卫注册方;数据仍由 glue 的
  // @eterna/memory 服务承载,本守卫零 SQL、零持久化逻辑。
  const accountsFaceOf = (): {
    accountOfUser(userId: number): string | undefined
    viewForAccount(account: string): unknown
    reviewForAccount(account: string, id: number, decision: 'approved' | 'rejected'): unknown
    recordCorrectionFor(account: string, section: string, keyHint: string): void
  } | undefined => serviceOf(deps, 'eterna-memory-accounts') as undefined

  /** B-1:记忆端点拒绝存量非法账号(`..`/`_x` 等),校验失败直接 denied,不触达账号目录。 */
  const rejectInvalidMemoryAccount = (rpcId: string, account: string): Response | undefined => {
    try {
      validatedUserRoot(deps.tenantRoot, account)
      return undefined
    } catch (error) {
      if (!(error instanceof WorkspaceRootError)) throw error
      console.error(`[eterna-access] /api/eternaMemory 拒绝非法账号: account=${JSON.stringify(account)} reason=${error.message}`)
      return deniedFrame(rpcId, '账号工作区根非法,拒绝访问记忆')
    }
  }

  register('/api/eternaMemory/accountSnapshot', (rpcId, _args, ctx) => {
    const rejected = rejectInvalidMemoryAccount(rpcId, ctx.account)
    if (rejected !== undefined) return rejected
    const face = accountsFaceOf()
    if (face === undefined) return failureFrame(rpcId, new Error('记忆路由面未挂载(eterna-memory 插件未启用)'))
    return okFrame(rpcId, face.viewForAccount(ctx.account))
  })

  register('/api/eternaMemory/review', (rpcId, args, ctx) => {
    const rejected = rejectInvalidMemoryAccount(rpcId, ctx.account)
    if (rejected !== undefined) return rejected
    const face = accountsFaceOf()
    if (face === undefined) return failureFrame(rpcId, new Error('记忆路由面未挂载(eterna-memory 插件未启用)'))
    const id = firstNumber(args, 'id')
    const decision = firstString(args, 'decision')
    if (id === undefined) return failureFrame(rpcId, new Error('id 必填(非负整数)'))
    if (decision !== 'approved' && decision !== 'rejected') {
      return failureFrame(rpcId, new Error("decision 只允许 'approved' | 'rejected'"))
    }
    return okFrame(rpcId, face.reviewForAccount(ctx.account, id, decision))
  })

  // 批量裁决守卫(2026-12-16 审批队列多选/全选):同一账号路由原语逐条消费,
  // 身份仍只来自 cookie → ctx.account;单条异常不拖死整批,结果逐条回报。
  // 上限 200 与账号视图待审窗口一致(客户端的「全选」覆盖当前筛选全部条目)。
  register('/api/eternaMemory/reviewBatch', (rpcId, args, ctx) => {
    const rejected = rejectInvalidMemoryAccount(rpcId, ctx.account)
    if (rejected !== undefined) return rejected
    const face = accountsFaceOf()
    if (face === undefined) return failureFrame(rpcId, new Error('记忆路由面未挂载(eterna-memory 插件未启用)'))
    const decision = firstString(args, 'decision')
    if (decision !== 'approved' && decision !== 'rejected') {
      return failureFrame(rpcId, new Error("decision 只允许 'approved' | 'rejected'"))
    }
    const rawIds = (args as { ids?: unknown } | undefined)?.ids
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      return failureFrame(rpcId, new Error('ids 必填(非空 id 数组)'))
    }
    if (rawIds.length > 200) {
      return failureFrame(rpcId, new Error('ids 一次最多 200 条'))
    }
    const ids: number[] = []
    for (const value of rawIds) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        return failureFrame(rpcId, new Error('ids 只允许非负安全整数'))
      }
      if (!ids.includes(value)) ids.push(value)
    }
    let changed = 0
    const failures: { id: number; message: string }[] = []
    for (const id of ids) {
      try {
        const record = face.reviewForAccount(ctx.account, id, decision)
        if (record !== null && record !== undefined) changed += 1
      } catch (error) {
        failures.push({ id, message: error instanceof Error ? error.message : String(error) })
      }
    }
    return okFrame(rpcId, { ok: failures.length === 0, reviewed: ids.length, changed, failures })
  })

  register('/api/eternaMemory/trackCorrection', (rpcId, args, ctx) => {
    const rejected = rejectInvalidMemoryAccount(rpcId, ctx.account)
    if (rejected !== undefined) return rejected
    const face = accountsFaceOf()
    if (face === undefined) return failureFrame(rpcId, new Error('记忆路由面未挂载(eterna-memory 插件未启用)'))
    const section = firstString(args, 'section')
    if (section === undefined || section.trim().length === 0 || section.trim().length > 64) {
      return failureFrame(rpcId, new Error('section 必填(非空,≤64 字符)'))
    }
    const keyHint = firstString(args, 'keyHint') ?? ''
    face.recordCorrectionFor(ctx.account, section.trim(), keyHint.slice(0, 128))
    return okFrame(rpcId, { ok: true })
  })

  // ── 面板快照守卫(2026-11-17):unary SRC 通道 principal 恒 owner(mux 换血只
  // 作用流通道,见 mux.ts 头注),登录身份只在守卫——快照按 cookie 身份组装
  // (admin=全局视野;普通账号=本人记忆/知识库/会话),同时堵住「登录后直调
  // /api/eternaPanel/snapshot 拿全局数据」的后端旁路。数据组装在 panel 包
  // (provide 'eterna-panel-accounts'),本守卫只做身份与归属解析(T2 语义)。
  register('/api/eternaPanel/snapshot', async (rpcId, _args, ctx) => {
    const face = serviceOf(deps, 'eterna-panel-accounts') as unknown as {
      snapshotForUser?(identity: {
        readonly account: string
        readonly admin: boolean
        readonly ownedSessionIds: readonly string[]
      }): unknown
    } | undefined
    if (face?.snapshotForUser === undefined) {
      return failureFrame(rpcId, new Error('面板账号路由面未挂载(eterna-panel 插件未启用)'))
    }
    const user = deps.store.getUserById(ctx.userId)
    if (user === undefined) return failureFrame(rpcId, new Error('登录账号不可解析'))
    const admin = user.role === 'admin'
    // WP2.7:panel 官方 sessionQuery 数据源为异步;await 兼容同步假体。
    return okFrame(rpcId, await face.snapshotForUser({
      account: user.account,
      admin,
      ownedSessionIds: admin ? [] : deps.store.sessionsOfOwner(ctx.userId),
    }))
  })

  // 面板写端点直调硬化(review/reviewForAccount/trackCorrection 会写记忆库):
  // 客户端走 /api/eternaMemory/* 守卫端(账号路由),裸网关直调一律 admin-only
  // (宿主侧 adminAllowed 在 unary principal 恒 owner 下兜不住)。
  for (const [endpoint, method] of [
    ['review', 'review'],
    ['reviewForAccount', 'reviewForAccount'],
    ['trackCorrection', 'trackCorrection'],
  ] as const) {
    register(`/api/eternaPanel/${endpoint}`, async (rpcId, args, ctx) => {
      if (deps.store.getUserById(ctx.userId)?.role !== 'admin') {
        tenantAudit(deps, `panel.${endpoint}.denied`, ctx.account, {})
        return deniedFrame(rpcId, '需要管理员权限')
      }
      const gateway = serviceOf(deps, 'eternaPanel') as unknown as Record<string, (...fnArgs: unknown[]) => unknown> | undefined
      const fn = gateway?.[method]
      if (typeof fn !== 'function') return failureFrame(rpcId, new Error('面板网关未挂载(eterna-panel 插件未启用)'))
      return okFrame(rpcId, await fn.call(gateway, args.payload))
    })
  }

  // ── 流程启动条配置(2026-11-20,每用户各自一套):对话框快捷启动语的增删改,
  // 登录即可读写**本人**配置(非 admin 面)——root 由守卫按 cookie 身份解析
  // (userRoot),客户端传参不采信,越权在路径解析面即不可能;数据面落
  // <userRoot>/.eterna/panel/chips.json(panel 网关守卫通道专用方法,无 Remote
  // 标记,SRC 直调无后门;读缺文件 fail-closed 回空配置,写 CAS 防并发互踩)。
  register('/api/eternaPanel/chips', (rpcId, _args, ctx) => {
    const gateway = serviceOf(deps, 'eternaPanel') as unknown as
      { chipsForUser?: (face: { account: string; root: string }) => unknown } | undefined
    if (gateway?.chipsForUser === undefined) {
      return failureFrame(rpcId, new Error('面板网关未挂载(eterna-panel 插件未启用)'))
    }
    return okFrame(rpcId, gateway.chipsForUser({ account: ctx.account, root: userRoot(ctx) }))
  })
  register('/api/eternaPanel/chipsSave', async (rpcId, args, ctx) => {
    const gateway = serviceOf(deps, 'eternaPanel') as unknown as
      { saveChipsForUser?: (face: { account: string; root: string }, input: unknown) => unknown } | undefined
    if (gateway?.saveChipsForUser === undefined) {
      return failureFrame(rpcId, new Error('面板网关未挂载(eterna-panel 插件未启用)'))
    }
    const outcome = await Promise.resolve(
      gateway.saveChipsForUser({ account: ctx.account, root: userRoot(ctx) }, args.input),
    ) as { ok?: boolean; config?: { chips?: unknown[] } } | undefined
    if (outcome?.ok === true) {
      tenantAudit(deps, 'panel.chips.saved', ctx.account, {
        chips: Array.isArray(outcome.config?.chips) ? outcome.config.chips.length : 0,
      })
    }
    return okFrame(rpcId, outcome)
  })

  // ── 多模态目录端点(@eterna/imagegen,2026-12-10)──────────────────────────
  // 用户反馈「文生图和视频生成的模型列表无法在配置中查看和配置修改」。目录真值在
  // imagegen 宿主侧($DSH_HOME/.eterna/imagegen.catalog.json,文件桥),本守卫只做
  // 身份与角色门,不复制任何校验(数据面全部委派 'eternaImageGen' 服务面):
  // - state:全员登录可读(查看目录/默认模型/端点配置——目录是产品说明性信息);
  // - updateConfig/discover:管理员专属(改目录影响全体用户的模型选择器与工具描述,
  //   与 llm-pi-ai/mcp-manager 同属全局配置面);成功/失败均落审计。
  // 前端走这三个守卫端(rpc.call '/api');宿主侧无 Remote 标记的裸网关直调不可达。
  type ImageGenFace = {
    catalog?: () => unknown
    catalogConfig?: () => unknown
    saveCatalog?: (input: unknown) => unknown
    discoverFromGateway?: (options: { commit?: boolean }) => Promise<unknown>
  }
  const imageGenFace = (): ImageGenFace | undefined => serviceOf(deps, 'eternaImageGen')
  const imageGenState = (face: ImageGenFace, admin: boolean): unknown => ({
    ok: true,
    admin,
    catalog: face.catalog?.() ?? null,
    config: face.catalogConfig?.() ?? null,
  })
  register('/api/imagegen/state', (rpcId, _args, ctx) => {
    const face = imageGenFace()
    if (face?.catalog === undefined) {
      return failureFrame(rpcId, new Error('多模态生成插件未挂载(eterna-imagegen 未启用)'))
    }
    // admin 标记供前端决定编辑控件是否渲染;越权写仍由下方写端点的角色门兜底。
    return okFrame(rpcId, imageGenState(face, deps.store.getUserById(ctx.userId)?.role === 'admin'))
  })
  register('/api/imagegen/updateConfig', async (rpcId, args, ctx) => {
    if (deps.store.getUserById(ctx.userId)?.role !== 'admin') {
      tenantAudit(deps, 'imagegen.updateConfig.denied', ctx.account, {})
      return deniedFrame(rpcId, '需要管理员权限')
    }
    const face = imageGenFace()
    if (face?.saveCatalog === undefined) {
      return failureFrame(rpcId, new Error('多模态生成插件未挂载(eterna-imagegen 未启用)'))
    }
    const input = (args as { input?: unknown }).input ?? (args as { payload?: unknown }).payload
    if (typeof input !== 'object' || input === null) {
      return failureFrame(rpcId, new Error('请求体缺少 input 对象'))
    }
    const outcome = await Promise.resolve(face.saveCatalog(input)) as
      { ok?: boolean; message?: string; catalog?: unknown } | undefined
    if (outcome?.ok === true) {
      tenantAudit(deps, 'imagegen.catalog.saved', ctx.account, {
        image: Array.isArray((outcome.catalog as { image?: unknown[] } | undefined)?.image)
          ? (outcome.catalog as { image: unknown[] }).image.length : 0,
        video: Array.isArray((outcome.catalog as { video?: unknown[] } | undefined)?.video)
          ? (outcome.catalog as { video: unknown[] }).video.length : 0,
      })
      return okFrame(rpcId, outcome.catalog === undefined ? { ok: true } : { ok: true, catalog: outcome.catalog })
    }
    return okFrame(rpcId, { ok: false, message: outcome?.message ?? '目录保存失败' })
  })
  register('/api/imagegen/discover', async (rpcId, args, ctx) => {
    if (deps.store.getUserById(ctx.userId)?.role !== 'admin') {
      tenantAudit(deps, 'imagegen.discover.denied', ctx.account, {})
      return deniedFrame(rpcId, '需要管理员权限')
    }
    const face = imageGenFace()
    if (face?.discoverFromGateway === undefined) {
      return failureFrame(rpcId, new Error('多模态生成插件未挂载(eterna-imagegen 未启用)'))
    }
    const input = (args as { input?: unknown }).input
    const commit = typeof input === 'object' && input !== null && (input as { commit?: unknown }).commit === true
    const outcome = await face.discoverFromGateway({ commit })
    tenantAudit(deps, 'imagegen.discover.done', ctx.account, {
      commit,
      ok: (outcome as { ok?: boolean } | undefined)?.ok === true,
    })
    return okFrame(rpcId, outcome)
  })

  // ── 知识库管理端点(@eterna/knowledge-admin,2026-11-18):20 方法守卫面 ──
  // 知识库管理是全员可用面(普通账号读写**本人**分库),不能整面 admin-only;守卫只做
  // ①cookie 身份(store.getUserById→{account,admin,userId})②显式跨账号兜底(非 admin 且
  // 目标账号≠本人 → denied+审计,零直调服务面;主防线仍是服务面 sanitizeTarget)
  // ③服务面机会语义读取(reflect.get(key,false),缺席=「未挂载」明说不静默降级)。
  // 调用约定:face[method].call(face, caller, args)——args 原样透传(unpack 已把
  // payload.args 解包,即客户端 rpc.call('/api','knowledgeAdmin/<m>',{args:DTO}) 的 DTO),
  // **绝不**传 owner/peer/principal 任何绕过字段(unary SRC 通道 principal 恒 owner,
  // 服务面不得自解身份——tenant.ts 头注不变式)。裸网关直调面 /api/eternaKnowledgeAdmin/*
  // 一律不注册;客户端只能走本守卫面。
  /** 知识库管理端点前缀(守卫路由;客户端只走这里,永不裸连网关)。 */
  const KNOWLEDGE_ADMIN_PREFIX = '/api/knowledgeAdmin'

  /**
   * 读类白名单(只读投影,不写库;仍经守卫身份,服务面自行按 caller 裁剪)。
   * 注:以 @eterna/knowledge-admin 契约表为准;方法名如变更须同步更新本白名单。
   */
  const KNOWLEDGE_ADMIN_READ_METHODS = [
    'listAccounts', 'overview', 'listDocs', 'readDoc', 'listProposals',
    'search', 'ask', 'listMembers', 'listAudit', 'testSource',
    'listRawDocs', 'searchRawDocs',
  ] as const

  /**
   * 写类白名单(逐条落 access 审计:成功 ok=true,失败带 error 摘要)。
   * 注:以 @eterna/knowledge-admin 契约表为准;方法名如变更须同步更新本白名单。
   */
  const KNOWLEDGE_ADMIN_WRITE_METHODS = [
    'saveDoc', 'deprecateDoc', 'undoDeprecate', 'reviewProposal', 'discardProposal',
    'importMarkdown', 'importRepo', 'setMember',
  ] as const

  const KNOWLEDGE_ADMIN_WRITE_SET: ReadonlySet<string> = new Set(KNOWLEDGE_ADMIN_WRITE_METHODS)

  /**
   * 请求体里的显式目标账号(跨账号兜底判据)。取 DTO 优先(body 形态兼容),再取 args 顶层;
   * 键只认 account/targetAccount/accountId——其余形态(以文档 id/成员键寻址)由服务面
   * sanitizeTarget 主防线裁决。
   */
  const knowledgeTargetAccountOf = (args: Record<string, unknown>): string | undefined => {
    const body0 = args.body
    const body = typeof body0 === 'object' && body0 !== null && !Array.isArray(body0)
      ? body0 as Record<string, unknown>
      : undefined
    for (const source of [body, args]) {
      if (source === undefined) continue
      const value = firstString(source, 'account')
        ?? firstString(source, 'targetAccount')
        ?? firstString(source, 'accountId')
      if (value !== undefined) return value
    }
    return undefined
  }

  const knowledgeErrorSummary = (error: unknown): string => {
    const message = error instanceof Error ? error.message : String(error)
    return message.length > 256 ? `${message.slice(0, 256)}…` : message
  }

  for (const method of [...KNOWLEDGE_ADMIN_READ_METHODS, ...KNOWLEDGE_ADMIN_WRITE_METHODS] as const) {
    const isWrite = KNOWLEDGE_ADMIN_WRITE_SET.has(method)
    register(`${KNOWLEDGE_ADMIN_PREFIX}/${method}`, async (rpcId, args, ctx) => {
      // ① 身份:守卫已 cookie 认证(ctx.userId/account);admin 由 access store 判读
      //    (与 /api/eternaPanel/snapshot 同一读法,不另建身份解析)。
      const user = deps.store.getUserById(ctx.userId)
      if (user === undefined) return failureFrame(rpcId, new Error('登录账号不可解析'))
      const admin = user.role === 'admin'
      // ② 兜底裁决:非管理员显式指向他人账号 → 守卫层先拒(服务面 sanitizeTarget 是主防线)
      const target = knowledgeTargetAccountOf(args)
      if (!admin && target !== undefined && target !== user.account) {
        tenantAudit(deps, `knowledgeAdmin.${method}.denied`, user.account, { target })
        return deniedFrame(rpcId, '非管理员只能访问本人知识库账号')
      }
      // ③ 服务面:机会语义读取(reflect.get(key,false),同 serviceOf);
      //    缺席 = failureFrame 明说,不静默降级、不回退全局库(23 号 M 记忆路由同口径)。
      const face = deps.reflect.get('eterna-knowledge-admin', false) as KnowledgeAdminFaceLike | undefined
      const fn = face?.[method]
      if (face === undefined || typeof fn !== 'function') {
        return failureFrame(rpcId, new Error('知识库管理服务未挂载(eterna-knowledge-admin 未注册)'))
      }
      // ④ 调用者身份 {account, admin, userId, human}:human=true 只由本守卫铸出(浏览器真人);
      //    Agent 工具/网关恒 false —— 服务面据此把审批/直接发布限死在面板。
      const caller: KnowledgeAdminCaller = { account: user.account, admin, userId: user.id, human: true }
      try {
        const value = await Promise.resolve(fn.call(face, caller, args))
        if (isWrite) tenantAudit(deps, `knowledgeAdmin.${method}`, user.account, { ok: true, target: target ?? user.account })
        return okFrame(rpcId, value)
      } catch (error) {
        if (isWrite) {
          tenantAudit(deps, `knowledgeAdmin.${method}`, user.account, {
            ok: false, target: target ?? user.account, error: knowledgeErrorSummary(error),
          })
        }
        return failureFrame(rpcId, error)
      }
    })
  }

  // ── 提示词工坊/循环轨迹端点管理员门(2026-11-17):工坊=系统提示词全局管理面,
  // unary principal 恒 owner → 宿主侧 requireAdmin 在此通道兜不住;守卫层按
  // cookie 角色拒绝非 admin。admin 直调网关方法(语义与网关 SRC 派发一致:
  // 带参端点 wire args={input:…},无参端点 {};参数按方法名传给实例方法)。
  const LOOP_PROMPT_METHODS: Readonly<Record<string, string>> = {
    'snapshot': 'snapshot',
    'trace': 'trace',
    'prompt-get': 'promptGet',
    'prompt-save': 'promptSave',
    'prompt-versions': 'promptVersions',
    'prompt-rollback': 'promptRollback',
    'prompt-export': 'promptExport',
    'prompt-import': 'promptImport',
    'session-snapshot': 'sessionSnapshot',
    'ai-status': 'aiStatus',
    'ai-polish': 'aiPolish',
    'ai-review': 'aiReview',
    'ai-proposal': 'aiProposal',
  }
  for (const [endpoint, method] of Object.entries(LOOP_PROMPT_METHODS)) {
    register(`/api/loopPrompt/${endpoint}`, async (rpcId, args, ctx) => {
      if (deps.store.getUserById(ctx.userId)?.role !== 'admin') {
        tenantAudit(deps, 'prompt-studio.denied', ctx.account, { endpoint })
        return deniedFrame(rpcId, '提示词工坊仅管理员可用(需要管理员权限)')
      }
      const gateway = serviceOf(deps, 'loopPrompt') as unknown as Record<string, (...fnArgs: unknown[]) => unknown> | undefined
      const fn = gateway?.[method]
      if (typeof fn !== 'function') return failureFrame(rpcId, new Error('提示词工坊服务未挂载(eterna-prompt-studio 插件未启用)'))
      return okFrame(rpcId, await fn.call(gateway, args.input))
    })
  }

  // ── WP3.1(2026-12-17)产品网关租户守卫:unary HTTP 官方 owner Peer 下网关跳过 ──
  // remote-access decide;以下产品网关此前无 guard fetch 路由,任意登录账号可直调。
  // 守卫按 exact path 抢占 gateway interceptor:先 cookie 身份+角色/会话归属裁决,
  // 再经 serviceAs(合成 invocation.peer.principal)直调网关方法,服务内 adminAllowed/
  // viewerIdOf 拿到真实调用者。响应保持各客户端既有契约(ok/code/message)。
  const isAdminUser = (ctx: GuardContext): boolean => deps.store.getUserById(ctx.userId)?.role === 'admin'
  const memoryForbidden = (rpcId: string): Response =>
    okFrame(rpcId, { ok: false, code: 'forbidden', message: '需要管理员权限' })
  const sessionOwnedOrDenied = (rpcId: string, sessionId: string, ctx: GuardContext): Response | undefined => {
    if (sessionId === '') return undefined
    if (deps.store.sessionOwner(sessionId) === ctx.userId) return undefined
    tenantAudit(deps, 'memory.session.denied', ctx.account, { sessionId })
    return okFrame(rpcId, { ok: false, code: 'forbidden', message: '会话不存在或不属于你' })
  }
  const payloadOf = (args: Record<string, unknown>): unknown => args.payload
  const sessionIdInPayload = (payload: unknown): string => {
    if (typeof payload !== 'object' || payload === null) return ''
    const value = (payload as { sessionId?: unknown }).sessionId
    return typeof value === 'string' ? value : ''
  }
  const MEMORY_ADMIN_ENDPOINTS: ReadonlyArray<readonly [string, string, boolean]> = [
    ['state', 'state', false],
    ['updateConfig', 'updateConfig', true],
    ['distillReport', 'distillReport', false],
    ['distillEnable', 'distillEnable', true],
    ['distillRun', 'distillRun', false],
    ['distillCandidates', 'distillCandidates', false],
    ['distillCandidateRelease', 'distillCandidateRelease', true],
    ['distillCandidateReject', 'distillCandidateReject', true],
  ]
  for (const [endpoint, method, hasPayload] of MEMORY_ADMIN_ENDPOINTS) {
    register(`/api/eternaMemory/${endpoint}`, async (rpcId, args, ctx) => {
      if (!isAdminUser(ctx)) {
        tenantAudit(deps, `memory.${endpoint}.denied`, ctx.account, {})
        return memoryForbidden(rpcId)
      }
      const gateway = serviceAs(deps, 'eternaMemory', ctx.userId)
      if (gateway === undefined || typeof gateway[method] !== 'function') {
        return failureFrame(rpcId, new Error('记忆网关未挂载(eterna-memory 插件未启用)'))
      }
      const value = await callService(gateway, method, ...(hasPayload ? [payloadOf(args)] : []))
      return okFrame(rpcId, value)
    })
  }
  const MEMORY_USER_ENDPOINTS: ReadonlyArray<readonly [string, string, boolean]> = [
    ['distillView', 'distillView', false],
    ['setDistillParticipate', 'setDistillParticipate', true],
  ]
  for (const [endpoint, method, hasPayload] of MEMORY_USER_ENDPOINTS) {
    register(`/api/eternaMemory/${endpoint}`, async (rpcId, args, ctx) => {
      const rejected = rejectInvalidMemoryAccount(rpcId, ctx.account)
      if (rejected !== undefined) return rejected
      const gateway = serviceAs(deps, 'eternaMemory', ctx.userId)
      if (gateway === undefined || typeof gateway[method] !== 'function') {
        return failureFrame(rpcId, new Error('记忆网关未挂载(eterna-memory 插件未启用)'))
      }
      const value = await callService(gateway, method, ...(hasPayload ? [payloadOf(args)] : []))
      return okFrame(rpcId, value)
    })
  }
  for (const endpoint of ['domains', 'sessionDomain', 'selectDomain'] as const) {
    register(`/api/eternaMemory/${endpoint}`, async (rpcId, args, ctx) => {
      const rejected = rejectInvalidMemoryAccount(rpcId, ctx.account)
      if (rejected !== undefined) return rejected
      const payload = payloadOf(args)
      const sessionId = sessionIdInPayload(payload)
      if (endpoint !== 'domains' && sessionId === '') {
        return okFrame(rpcId, { ok: false, code: 'invalid', message: 'sessionId 必须是非空字符串' })
      }
      const denied = sessionOwnedOrDenied(rpcId, sessionId, ctx)
      if (denied !== undefined) return denied
      const gateway = serviceAs(deps, 'eternaMemory', ctx.userId)
      if (gateway === undefined || typeof gateway[endpoint] !== 'function') {
        return failureFrame(rpcId, new Error('记忆网关未挂载(eterna-memory 插件未启用)'))
      }
      const value = await callService(gateway, endpoint, payload)
      return okFrame(rpcId, value)
    })
  }

  // 压缩观测端点:admin-only(全局配置/跨会话统计)。
  const COMPACTION_ENDPOINTS: ReadonlyArray<readonly [string, string, boolean]> = [
    ['state', 'state', false],
    ['recentCheckpoints', 'recentCheckpoints', true],
    ['updateConfig', 'updateConfig', true],
  ]
  for (const [endpoint, method, hasPayload] of COMPACTION_ENDPOINTS) {
    register(`/api/eternaCompaction/${endpoint}`, async (rpcId, args, ctx) => {
      if (!isAdminUser(ctx)) {
        tenantAudit(deps, `compaction.${endpoint}.denied`, ctx.account, {})
        return okFrame(rpcId, { ok: false, code: 'forbidden', message: '需要管理员权限' })
      }
      const gateway = serviceAs(deps, 'eternaCompaction', ctx.userId)
      if (gateway === undefined || typeof gateway[method] !== 'function') {
        return failureFrame(rpcId, new Error('压缩网关未挂载(eterna-compaction 插件未启用)'))
      }
      const value = await callService(gateway, method, ...(hasPayload ? [payloadOf(args)] : []))
      return okFrame(rpcId, value)
    })
  }

  // 用量统计:登录即可(网关按 principal 角色裁剪:admin 全局/普通用户仅本人)。
  register('/api/eternaUsageStats/stats', async (rpcId, _args, ctx) => {
    const gateway = serviceAs(deps, 'eternaUsageStats', ctx.userId)
    if (gateway === undefined) return failureFrame(rpcId, new Error('用量统计网关未挂载(eterna-usage-stats 插件未启用)'))
    return okFrame(rpcId, await callService(gateway, 'stats'))
  })

  // LLM 体检:health 会真实探测并自动写回配置、probe 消耗配额——admin-only。
  const LLM_DOCTOR_ENDPOINTS: ReadonlyArray<readonly [string, string, 'none' | 'input']> = [
    ['health', 'report', 'none'],
    ['probe', 'probeModel', 'input'],
    ['probe-capability', 'probeCapabilityPath', 'input'],
  ]
  for (const [endpoint, method, argKind] of LLM_DOCTOR_ENDPOINTS) {
    register(`/api/llmDoctor/${endpoint}`, async (rpcId, args, ctx) => {
      if (!isAdminUser(ctx)) {
        tenantAudit(deps, `llmDoctor.${endpoint}.denied`, ctx.account, {})
        return deniedFrame(rpcId, '需要管理员权限')
      }
      const gateway = serviceAs(deps, 'llmDoctor', ctx.userId)
      if (gateway === undefined || typeof gateway[method] !== 'function') {
        return failureFrame(rpcId, new Error('体检网关未挂载(eterna-llm-doctor 插件未启用)'))
      }
      const input = (args as { input?: unknown }).input
      const value = await callService(gateway, method, ...(argKind === 'input' ? [input] : []))
      return okFrame(rpcId, value)
    })
  }

  // 凭据面:describe 全员可读(脱敏徽标);set/unset 改共享 secrets,admin-only。
  register('/api/credentials/describe', async (rpcId, args) => {
    const cc = serviceOf(deps, 'credentialsController')
    if (cc === undefined) return failureFrame(rpcId, new Error('credentialsController not ready'))
    const refs = (args as { refs?: unknown }).refs
    return okFrame(rpcId, await callService(cc, 'describe', refs))
  })
  register('/api/credentials/set', async (rpcId, args, ctx) => {
    if (!isAdminUser(ctx)) {
      tenantAudit(deps, 'credentials.set.denied', ctx.account, { ref: firstString(args, 'ref') ?? null })
      return deniedFrame(rpcId, '凭据配置仅管理员可修改')
    }
    const cc = serviceOf(deps, 'credentialsController')
    if (cc === undefined) return failureFrame(rpcId, new Error('credentialsController not ready'))
    const value = await callService(cc, 'set', args.ref, args.value)
    tenantAudit(deps, 'credentials.set', ctx.account, { ref: firstString(args, 'ref') ?? null })
    return okFrame(rpcId, value)
  })
  register('/api/credentials/unset', async (rpcId, args, ctx) => {
    if (!isAdminUser(ctx)) {
      tenantAudit(deps, 'credentials.unset.denied', ctx.account, { ref: firstString(args, 'ref') ?? null })
      return deniedFrame(rpcId, '凭据配置仅管理员可修改')
    }
    const cc = serviceOf(deps, 'credentialsController')
    if (cc === undefined) return failureFrame(rpcId, new Error('credentialsController not ready'))
    const value = await callService(cc, 'unset', args.ref)
    tenantAudit(deps, 'credentials.unset', ctx.account, { ref: firstString(args, 'ref') ?? null })
    return okFrame(rpcId, value)
  })

  // 原生设置文档编辑器:在宿主侧唤起编辑器,仅 admin。
  register('/api/settings/openSettingsDocument', async (rpcId, _args, ctx, signal) => {
    if (!isAdminUser(ctx)) {
      tenantAudit(deps, 'settings.openSettingsDocument.denied', ctx.account, {})
      return deniedFrame(rpcId, '打开宿主配置文件仅管理员可用')
    }
    const sc = serviceOf(deps, 'settingsController')
    if (sc === undefined) return failureFrame(rpcId, new Error('settingsController not ready'))
    const value = await callService(sc, 'openSettingsDocument', signal)
    tenantAudit(deps, 'settings.openSettingsDocument', ctx.account, {})
    return okFrame(rpcId, value)
  })

  // ── P2-T1.7a(2026-11-11,D1 拍板):网关配置角色门——admin 可写,普通用户只读 ──
  // llm-pi-ai 承载行的设置命名空间=settingsNs=行 id('llm-pi-ai');供应商 key 与
  // baseURL 是组织资产,普通用户可写=可把全组织模型流量劫到任意端点。
  // 读(describe/openSettingsDocument)全员可用(D1:普通用户只读视图;响应含 redacted
  // views,apiKeyEnv 槽永不回传值——上游 settings describe 实证)。
  // 写(mutate/update/replace)仅 admin;其余命名空间(用户个人设置)不受影响。
  // 【双层拦截】HTTP unary 通道 peer 恒 owner(T2 换血只作用 mux)——实例 wrap 对
  // HTTP 免疫,故第一层=守卫 fetch 路由(cookie 判角色,fetchRoutes 精确匹配优先于
  // gateway interceptor,同 session/list 生效通路);第二层=实例 wrap(invocation
  // principal 判角色,覆盖 mux/进程内调用面)。两层同语义,漏一层即红(key-leak E2E)。
  // ── rc.5 B14 系统层第一道门(2026-11-20,50 §3.4.1/WP4-1)──────────────────
  // 命名空间集合从 {'llm-pi-ai'} 扩为 {'llm-pi-ai','mcp-manager'}:系统层 MCP 服务器
  // 机群的 servers 条目带 command/args/env/url,普通用户可写=在共享容器里拉起任意
  // 进程并读其他租户数据(H14)。mcp-manager 的写面与 llm-pi-ai 同门:仅 admin;
  // 普通用户走个人层(mcp-personal,按用户表),不碰全局表。
  // 真值=行 id(settingsNs),与 profile 的 `- id: mcp-manager` 行同名。
  const GATEWAY_SETTINGS_NS: ReadonlySet<string> = new Set(['llm-pi-ai', 'mcp-manager'])
  /**
   * 默认预设设置面(2026-11-30):agent-preset-registry 行的命名空间。写面仍对全员
   * 开放(用户选自己的默认),但不得把**他人**的个人预设(id `user:<userId>:<slug>`)
   * 设为部署默认——注册表是全局的,这条设置会串租户。
   */
  const PRESET_SETTINGS_NS: ReadonlySet<string> = new Set(['agent-preset-registry', 'agent-presets'])
  /** 角色拒绝文案(按命名空间给可执行的下一步;同含「仅管理员可修改」便于客户端识别)。 */
  const gatewaySettingsDeniedMessage = (ns: string): string => ns === 'mcp-manager'
    ? '系统 MCP 服务器配置仅管理员可修改（普通用户请使用个人 MCP 设置）'
    : '模型网关配置仅管理员可修改（普通用户只读）'
  // ── rc.5 B14 系统层第三道门(2026-11-20,50 §3.4.1):describe 面对非 admin 过滤
  // mcp-manager 命名空间。写门之外读面也要收:系统层 watch 流已被 mux 收窄
  // (ADMIN_ONLY_STREAM_ACTIONS),但 describe 会整表下发每个命名空间的 schema/
  // value/base/user——mcp-manager 的 servers(含 command/args/env/url)从这里照样
  // 可读。llm-pi-ai **不在**过滤集(D1:普通用户可读脱敏视图,apiKeyEnv 槽永不回传值)。
  const ADMIN_ONLY_SETTINGS_NS: ReadonlySet<string> = new Set(['mcp-manager'])
  /**
   * describe 响应过滤:非 admin 剥掉 ADMIN_ONLY_SETTINGS_NS 行,其余字段原样。
   * 入参/出参形状=上游 SettingsDescribeValue{writable,hasDocument,namespaces[]}
   * (dsh-api-settings-controller index.js:394-400)。形状漂移(上游改字段名)按
   * **fail-closed** 处理:非 admin 得到空 namespaces,不把未知结构原样透出——
   * 宁可见性回归/上报,不可静默泄露系统层配置。
   */
  const filterSettingsDescribe = (value: unknown, admin: boolean): unknown => {
    if (admin) return value
    if (typeof value !== 'object' || value === null) return value
    const record = value as Record<string, unknown>
    const namespaces = record.namespaces
    if (!Array.isArray(namespaces)) return { ...record, namespaces: [] }
    return {
      ...record,
      namespaces: namespaces.filter((row) => {
        const ns = typeof row === 'object' && row !== null ? (row as { ns?: unknown }).ns : undefined
        return typeof ns !== 'string' || !ADMIN_ONLY_SETTINGS_NS.has(ns)
      }),
    }
  }
  // describe 无参数(typert descriptor parameters:[]),HTTP fetch 路由直调实例;
  // 同写面:精确 path 注册优先于 gateway interceptor,响应仍是标准 server-response 帧。
  register('/api/settings/describe', async (rpcId, _args, ctx) => {
    const sc = serviceAs(deps, 'settingsController', ctx.userId)
    if (sc === undefined) return failureFrame(rpcId, new Error('settingsController not ready'))
    const value = await callService(sc, 'describe')
    const user = deps.store.getUserById(ctx.userId)
    return okFrame(rpcId, filterSettingsDescribe(value, user?.role === 'admin'))
  })
  const settingsWritePaths = ['/api/settings/mutate', '/api/settings/update', '/api/settings/replace']
  const settingsMethodOf = (path: string): string => path.split('/').pop() ?? ''
  for (const path of settingsWritePaths) {
    register(path, async (rpcId, args, ctx) => {
      const method = settingsMethodOf(path)
      // wire 第二参数名随方法而异(typert descriptor:update=patch / replace=section /
      // mutate=ops)。曾对三路统一取 ops,把 update/replace 的载荷丢成 undefined——
      // settings.update(ns, undefined) 在 @deepseek/settings cloneJsonShaped 抛
      // 「Config $ contains a non-plain root」,设置面所有 update/replace 写全灭
      // (Agent 预设分区「设为默认」= settings.update 即用户所报)。
      const payloadKey = method === 'update' ? 'patch' : method === 'replace' ? 'section' : 'ops'
      const request0 = requestObjectOf(args)
      const ns = firstString(request0, 'ns') ?? firstString(args, 'ns')
      const sc = serviceAs(deps, 'settingsController', ctx.userId)
      if (sc === undefined) return failureFrame(rpcId, new Error('settingsController not ready'))
      // 直调展开为位置参数 settingsController.<method>(ns, payload, expectedRevision)
      // (typert.host 签名);expectedRevision 原样透传,保住写冲突栅栏(此前硬编码
      // undefined 等于无条件写,静默吞掉并发编辑检测)。
      const revisionOf = (source: Record<string, unknown>): number | undefined =>
        typeof source.expectedRevision === 'number' ? source.expectedRevision : undefined
      const callArgs: unknown[] = request0 !== undefined
        ? [request0.ns, request0[payloadKey], revisionOf(request0)]
        : [args.ns, args[payloadKey], revisionOf(args)]
      // WP3.1:默认预设设置面(PRESET_SETTINGS_NS)的跨租户校验必须在守卫路由层
      // 也执行——HTTP 直调走本路由,若只依赖实例 wrap 的调用点 invocation 会被
      // 进程内直调绕过。
      if (ns !== undefined && PRESET_SETTINGS_NS.has(ns) && containsForeignPersonalPreset(callArgs, ctx.userId)) {
        tenantAudit(deps, 'gateway.preset-default.denied', ctx.account, { ns, method })
        return deniedFrame(rpcId, '默认预设不能指向其他用户的个人预设')
      }
      if (ns === undefined || !GATEWAY_SETTINGS_NS.has(ns)) {
        // 非系统层命名空间(用户个人设置)原样代理,不做角色判断
        const value = await callService(sc, method, ...callArgs)
        return okFrame(rpcId, value)
      }
      const user = deps.store.getUserById(ctx.userId)
      if (user?.role !== 'admin') {
        tenantAudit(deps, 'gateway.settings.denied', ctx.account, { ns, method })
        return deniedFrame(rpcId, gatewaySettingsDeniedMessage(ns))
      }
      const value = await callService(sc, method, ...callArgs)
      return okFrame(rpcId, value)
    })
  }
  const settingsController = serviceOf(deps, 'settingsController') as Record<string, unknown> | undefined
  if (settingsController !== undefined) {
    // WP3.1:身份面双形态 + 调用点优先(同 terminal.ts/preset-guard.ts):
    // - rc.2/rc.5 网关 GatewayInvocation 身份在 invocation.peer.principal(旧读法恒 undefined
    //   = 实例 wrap 对真实网关调用静默放行);
    // - 服务实例 ctx 是定义侧上下文;网关以 receiverContext 为 this 调用时必须读 this.ctx。
    const invocationOf = (holder: unknown): { principal?: { kind?: string; userId?: number } } => {
      const fromCallSite = (holder as { ctx?: { invocation?: InvocationLike } } | undefined)?.ctx?.invocation
      const raw = fromCallSite
        ?? (settingsController as { ctx?: { invocation?: InvocationLike } }).ctx?.invocation
      const principal = raw?.peer?.principal ?? raw?.principal
      return principal === undefined ? {} : { principal }
    }
    // 写面 ns 读取**两种形态**都认:
    // - 位置参数 settingsController.<method>(ns, payload, revision)(typert.host 直调;
    //   守卫 fetch 路由即此形态)——只读对象 .ns 会恒得 undefined,wrap 静默放行;
    // - 单对象 {request:{ns,…}} / {ns,…}(既有单测与部分内部调用形态)。
    const settingsNsOf = (callArgs: unknown[]): string | undefined => {
      const first = callArgs[0]
      if (typeof first === 'string') return first
      if (typeof first !== 'object' || first === null) return undefined
      const top = (first as { ns?: unknown }).ns
      if (typeof top === 'string') return top
      const request = (first as { request?: unknown }).request
      if (typeof request === 'object' && request !== null) {
        const nested = (request as { ns?: unknown }).ns
        if (typeof nested === 'string') return nested
      }
      return undefined
    }
    for (const method of ['mutate', 'update', 'replace'] as const) {
      const original = settingsController[method]
      if (typeof original !== 'function') continue
      const fn = original as (this: unknown, ...args: unknown[]) => unknown
      const wrapped = function (this: unknown, ...callArgs: unknown[]): unknown {
        const ns0 = settingsNsOf(callArgs)
        // 个人预设默认值门(先于网关门):只拦他人 user: 预设,不拦产品预设。
        if (ns0 !== undefined && PRESET_SETTINGS_NS.has(ns0)) {
          const presetPrincipal = invocationOf(this).principal
          if (presetPrincipal?.kind === 'eterna-user' && typeof presetPrincipal.userId === 'number'
            && containsForeignPersonalPreset(callArgs, presetPrincipal.userId)) {
            tenantAudit(deps, 'gateway.preset-default.denied', String(presetPrincipal.userId), { ns: ns0, method })
            const error = new Error('默认预设不能指向其他用户的个人预设') as Error & { code?: string }
            error.code = 'tenant/denied'
            throw error
          }
        }
        if (ns0 === undefined || !GATEWAY_SETTINGS_NS.has(ns0)) return Reflect.apply(fn, this ?? settingsController, callArgs)
        // 角色门只管 eterna-user principal(mux 换血用户);owner/本地流放行
        const principal = invocationOf(this).principal
        if (principal?.kind !== 'eterna-user' || typeof principal.userId !== 'number') return Reflect.apply(fn, this ?? settingsController, callArgs)
        const user = deps.store.getUserById(principal.userId)
        if (user?.role !== 'admin') {
          tenantAudit(deps, 'gateway.settings.denied', user?.account ?? String(principal.userId), { ns: ns0, method })
          const error = new Error(gatewaySettingsDeniedMessage(ns0)) as Error & { code?: string }
          error.code = 'tenant/denied'
          throw error
        }
        return Reflect.apply(fn, this ?? settingsController, callArgs)
      }
      settingsController[method] = wrapped
    }
    // 读面第三道门的实例侧(覆盖 mux/进程内 describe 调用面,与 HTTP 路由同语义):
    // eterna-user 非 admin 拿到过滤后的 namespaces;owner/本地流原样放行。
    const describeOriginal = settingsController.describe
    if (typeof describeOriginal === 'function') {
      const describeFn = describeOriginal as (this: unknown, ...args: unknown[]) => unknown
      settingsController.describe = function (this: unknown, ...callArgs: unknown[]): unknown {
        const value = Reflect.apply(describeFn, this ?? settingsController, callArgs)
        const principal = invocationOf(this).principal
        if (principal?.kind !== 'eterna-user' || typeof principal.userId !== 'number') return value
        const user = deps.store.getUserById(principal.userId)
        return filterSettingsDescribe(value, user?.role === 'admin')
      }
    }
  }

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 守卫卸载失败不阻断其余逆闭包
      }
    }
  }
}

function firstString(source: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = source?.[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 原始键存在性(含值为 undefined):分流判定专用——firstString 会折掉 ''/非字符串。 */
function hasKey(source: Record<string, unknown> | undefined, key: string): boolean {
  return source !== undefined && Object.prototype.hasOwnProperty.call(source, key)
}

/** 审计锚点 messageId 的字符上限(防伪造/超长值放大审计日志)。 */
const MESSAGE_ID_MAX = 128

/**
 * 键的三分判定:exact=精确键存在;near=存在前缀相近的拼错键(如 directon/enabeld);
 * undefined=完全没提及。分流前先跑本判定,拼错键不得静默落进读支。
 */
function keyKindOf(source: Record<string, unknown> | undefined, key: string): 'exact' | 'near' | undefined {
  if (source === undefined) return undefined
  if (hasKey(source, key)) return 'exact'
  const prefix = key.slice(0, 3).toLowerCase()
  for (const candidate of Object.keys(source)) {
    if (candidate === 'request') continue
    if (candidate.toLowerCase().startsWith(prefix)) return 'near'
  }
  return undefined
}

function firstNumber(source: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = source?.[key]
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function firstBoolean(source: Record<string, unknown> | undefined, key: string): boolean | undefined {
  const value = source?.[key]
  return typeof value === 'boolean' ? value : undefined
}
