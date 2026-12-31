/**
 * @eterna/access 装配位:DSH 宿主插件(default export 实例,DSH 硬性规范 1)。
 * inject ['webServer','connection','connection.authentication','tools','llm'](前二=frontend-static
 * 同款 lib/index.js:26 实证;'connection.authentication'=rc.2 下经 Cordis traceable 代理调用
 * `ctx.connection.admit(request)` 时,内部 `this.authentication.authenticate` 按调用方上下文解析,
 * 未 inject 即抛 `cannot get property "connection.authentication" without inject`(2026-12-16
 * 预演实测),故显式声明;'tools'=companion 分发边界 wrap 的宿主服务——cordis 过滤上下文访问未声明
 * 服务是 get trap 抛错,2026-11-13 生产事故根因,声明缺失时运行侧另有 readToolsService 降级兜底;
 * 'llm'=2026-11-18 思考强度自动模式的档位表来源,同 get-trap 纪律);
 * register 路由(/login /logout /account 精确 + /access/api 前缀 + /workbench/api/stream
 * 精确,均显式声明 rc.2 路由 auth 策略)+ tapIndex 注入账号角标;返回 handle 为 apply
 * 的配逆闭包(路由 disposer + store close)。
 * seam 用结构类型钉住(形态按 rc.2 实码核对:@deepseek-ai/dsh-host-webserver
 * WebRoute.auth / WebResourceRoute.auth(缺省 required)、dsh-client-connection
 * Connection.admit(来源信任 + 官方凭据认证)、webserver/entry-url 事件):不 import
 * 发布类型——其类型面拖入 cordis/typert-protocol/credentials/brand 等依赖面,
 * 只为几个方法签名,不值得。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { reportAccessAudit, type AccessAuditEvent, type AuditReflect } from './audit.ts'
import { companionTokenOf, revokeCompanionTokensOfUser } from './companion.ts'
import { installCompanionHostWrap, readToolsService, routeCompanion } from './companion-inject.ts'
import { ApprovalBridge, toolApprovalTimeoutMs } from './approval-bridge.ts'
import { QuestionBridge, userQuestionTimeoutMs } from './question-bridge.ts'
import { ReleaseCatalog } from './release-notes.ts'
import { type AccessRequest } from './http.ts'
import type { Context } from '@deepseek-ai/cordis'
// 空类型导入 = dsh-tools 对 cordis Events('tools/pre-execute')增广的触发器（governance-plugin 同款）：
// 下方 companion 身份注入钩子的监听签名依赖该声明文件进入本包 tsc 程序。
import type {} from '@deepseek-ai/dsh-tools'
import {
  ADVISER_ROUTE_PREFIX, READER_ROUTE_PREFIX, SESSION_EVAL_ROUTE_PREFIX, TASKS_SETTINGS_ROUTE_PREFIX,
  handleAccessRequest, handleAdviserRequest, handleTasksSettingsRequest,
  handleReaderRequest, handleSessionEvalRequest, handleTenantPluginHttpRequest, TENANT_PLUGIN_HTTP_ROUTE,
  type AccessDeps, type AdviserFace, type ReaderFace, type SessionEvalFace, type TasksSettingsFace,
} from './routes.ts'
import { handlePresenceRequest, PRESENCE_ROUTE_PREFIX, type PresenceFace } from './presence-routes.ts'
import { handleBoardRequest, BOARD_ROUTE_PREFIX, type BoardFace } from './board-routes.ts'
import {
  createWorkspaceFileUploadHandler, handleWorkspaceFilesRequest, WORKSPACE_FILES_ROUTE_PREFIX,
} from './workspace-files-routes.ts'
import {
  handleModelPolicyRequest, MODEL_POLICY_ROUTE_PREFIX, type ModelPolicyFaceShape,
} from './model-policy-routes.ts'
import { loadOrCreateSecret, SessionService } from './session.ts'
import { SlidingWindow } from './ratelimit.ts'
import { createStreamBridgeHandler } from './stream.ts'
import { UserStore } from './store.ts'
import { installThinkingAuto, type ThinkingAutoLlm } from './thinking-auto.ts'
import { ensureFirstSession, ensureTenantWorkspace, registerTenantGuards, WORKBENCH_STREAM_ENDPOINT } from './tenant.ts'
import { createAccountDirectory } from './account-directory.ts'
import { validatedUserRoot, WorkspaceRootError } from './account-root.ts'
import { withinRoot } from './within-root.ts'
import { installHostCallGate, type HostCallEventHost } from './host-call-gate.ts'
import { installMcpPersonalFetchRoutes, loadMcpMasterKey, MCP_PERSONAL_PROBE_TIMEOUT_MS, resolveMcpPersonalConfig } from './mcp-personal.ts'
import { createMcpClientProbe, mountPersonalMcp } from './mcp-personal-runtime.ts'
import { installSkillsFetchRoutes } from './skills-routes.ts'
import { mountAccessSkills } from './skills-provider.ts'
import { SkillMarket } from './skill-market.ts'
import { SkillStore } from './skills-store.ts'
import { createTenantPluginLoader, type TenantPluginPresetsFace, type TenantPluginToolsFace } from './tenant-plugins.ts'
import { listTenantUi, readTenantUiBundle } from './tenant-plugin-ui.ts'
import { createTenantArtifacts } from './artifacts-service.ts'
import { installPresetGuard, managedPresetUnavailable } from './preset-guard.ts'
import { defineInstallPersonalPluginTool } from './install-tool.ts'
import { defineSubmitPluginToMarketTool } from './publish-tool.ts'
import { installMuxIsolation, type MuxIsolationInstall } from './mux.ts'
import { installHistoryWindowClamp, resolvedPageMessages, type ClampableService } from './history-window.ts'
import { installAttachmentWorkspace } from './attachment-workspace.ts'
import { installSessionQueryScope, runWithSessionSearchUser, type ScopedSessionQueryService } from './session-search-scope.ts'
import { installChatImportGate, workspaceSessionIdsOf, type ChatImportEventHost } from './chat-import.ts'
import { installLoginGate, type LoginGateListener } from './login-gate.ts'
import { sessionAccountUser } from './account-auth.ts'
import { registerChannelsWebhook } from './channels-webhook.ts'
import { installToolClamp, type ToolExecLike } from './sandbox.ts'
import { installTerminalTenant, installTerminalToolPause, rawServiceOf } from './terminal.ts'
import { parseLockdownEnv, resolveLockdown, type ActiveLockdown } from './lockdown.ts'
import { isDegradedMode } from './isolation-state.ts'
import { isAccountQuarantined, updateQuarantine } from './isolation-quarantine.ts'
import { ensureAccountUser } from './os-identity.ts'
import { cleanupUser, type CleanupFailedItem, type CleanupReport } from './account-cleanup.ts'
import {
  bootstrapIsolation,
  createAccountPathResolver,
  createEnsureSandbox,
  createIdentityResolver,
  serviceInstanceOf,
} from './isolation-wiring.ts'
import { installFsPermissions, type FsPermissionsDisposer } from './fs-permissions-wrap.ts'
import { resolveTenantPath } from './workspace-permissions.ts'
import { runWithCallerSession } from './caller-context.ts'
import {
  createAttachmentWrapManager,
  createSessionScopeManager,
  installAttachmentToolGuard,
  resolveAttachmentIsolationConfig,
  type AttachmentIsolationDeps,
  type AttachmentStoreFace,
  type DesktopFilesFace,
  type FileUploadsFace,
  type OfficeKitFace,
  type WorkspaceFilesFace,
} from './attachment-guard.ts'
import { BADGE_SCRIPT } from './pages.ts'

export const ACCESS_PLUGIN_NAME = 'eterna-access'

export interface AccessPluginConfig {
  /** 数据目录(默认 $ETERNA_ACCESS_DIR,再退 $DSH_HOME/access);users.db/secret.key 落此。 */
  readonly dir?: string
  /**
   * B14 个人 MCP 配置(可选;profile 未来落点)。缺省全走环境变量
   * (`mcp.personal.*` / `ETERNA_MCP_PERSONAL_*`),见 mcp-personal.ts。
   */
  readonly mcpPersonal?: {
    readonly enabled?: unknown
    readonly catalog?: unknown
    readonly personalHttpHosts?: unknown
  } | undefined
  /** 单文件上传上限(字节;77 号 §16 O2,默认 50 MiB)。 */
  readonly workspaceFilesUploadMaxBytes?: number | undefined
  /** 上传独立限流窗口(每 IP 每分钟次数;77 号 §16 O4,默认 60)。 */
  readonly workspaceFilesUploadRatePerMinute?: number | undefined
  /** 目录递归 copy/move/delete 条目数上限(默认 10000;77 号 §16 O10)。 */
  readonly workspaceFilesMaxEntries?: number | undefined
  /**
   * 81/82 全局附件库读面租户隔离(§3.4 默认值:enabled/unknownOwner:'deny'/
   * interceptTerminal/hideForeignHandlePaths/guardAttachmentRpc)。
   */
  readonly attachmentIsolation?: {
    readonly enabled?: boolean
    readonly unknownOwner?: 'deny' | 'allow'
    readonly interceptTerminal?: boolean
    readonly hideForeignHandlePaths?: boolean
    readonly guardAttachmentRpc?: boolean
  } | undefined
}

/** rc.2 路由 auth 策略(与上游 WebAuthPolicy 的静态两档同构;函数选择器本插件不需要)。 */
export type AccessRouteAuthPolicy = 'anonymous' | 'required'

/** 本插件消费的 Web 载体 seam(WebServer.register/tapIndex 的结构子集;auth 对齐 rc.2)。 */
export interface AccessWebServer {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    /** rc.2 路由 auth:缺省 required;公共面必须显式 anonymous。 */
    auth?: AccessRouteAuthPolicy
    handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>
  }): () => void
  tapIndex(transform: (html: string) => string): () => void
}

/** 本插件消费的 Connection seam(rc.2 admit 门禁面 + fetch 路由注册面)。 */
export interface AccessConnection {
  fetch: import('./tenant.ts').TenantFetchRegistry
  /**
   * rc.2 `connection.admit(request)`:来源信任(Host/trustedHosts/Origin)+ 官方凭据
   * 认证。登录跳转门禁据此区分「未认证 401」与「来源拒绝 403 / 认证不可用 503」;
   * 缺省=上游漂移,跳转门禁降级不装。
   */
  admit?: (request: IncomingMessage) => import('./login-gate.ts').LoginGateAdmission
}

/** rc.2 Context.on 事件面结构子集(webserver/request 监听注册)。 */
interface WebserverRequestHost {
  on(event: string, listener: LoginGateListener): (() => void) | undefined
}

/** rc.2 `webserver/entry-url` 事件名(emit 收集登录入口 URL)。 */
export const WEBSERVER_ENTRY_URL_EVENT = 'webserver/entry-url'

/**
 * 从 `webserver/entry-url` 收集的入口里选出带官方 launch token 的同一入口
 * (与 rc.2 remote-connection `tokenLoginUrl` 同判据:同 origin+pathname、恰好一个
 * 非空 `token` 参数)。无匹配回退 baseUrl(不带凭据,绝不自造 token)。
 * 返回 URL 含凭据,调用方不得写入日志/审计。
 */
export function selectBridgeEntryUrl(baseUrl: string, entries: readonly unknown[]): string {
  let root: URL
  try {
    root = new URL(baseUrl)
  } catch {
    return baseUrl
  }
  for (const candidate of entries) {
    if (typeof candidate !== 'object' || candidate === null) continue
    const raw = (candidate as { readonly url?: unknown }).url
    if (typeof raw !== 'string') continue
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      continue
    }
    if (url.origin === root.origin && url.pathname === root.pathname
      && url.searchParams.getAll('token').length === 1 && Boolean(url.searchParams.get('token'))) {
      return raw
    }
  }
  return baseUrl
}

/** 最小宿主上下文(结构类型,不依赖 cordis 类型面)。 */
export interface AccessContext {
  readonly webServer: AccessWebServer
  readonly connection: AccessConnection
  readonly reflect: AuditReflect
  /** llm 服务(2026-11-18 思考强度自动模式:resolveModelInfo 取档位表;结构面见 ThinkingAutoLlm)。 */
  readonly llm: ThinkingAutoLlm
}

const MAX_BODY_BYTES = 2 * 1024 * 1024

type BodyResult = { readonly kind: 'body'; readonly data: Uint8Array } | { readonly kind: 'oversize' } | { readonly kind: 'aborted' }

function collectBody(req: IncomingMessage): Promise<BodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    const finish = (result: BodyResult): void => {
      if (done) return
      done = true
      resolve(result)
    }
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        finish({ kind: 'oversize' })
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { finish({ kind: 'body', data: Buffer.concat(chunks) }) })
    req.on('error', () => { finish({ kind: 'aborted' }) })
  })
}

function createNodeHandler(deps: AccessDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    let pathname = '/'
    let query: string | undefined
    try {
      const url = new URL(req.url ?? '/', 'http://local')
      pathname = url.pathname
      query = url.search === '' ? undefined : url.search.slice(1)
    } catch {
      // 非法 URL 按 / 处理,交 404
    }
    const collected = await collectBody(req)
    if (collected.kind !== 'body') {
      res.statusCode = collected.kind === 'oversize' ? 413 : 500
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: collected.kind === 'oversize' ? '请求体过大' : '请求中断' }))
      setImmediate(() => { req.destroy() })
      return
    }
    const request: AccessRequest = {
      method: (req.method ?? 'GET').toUpperCase(),
      pathname,
      query,
      cookie: req.headers.cookie,
      origin: req.headers.origin,
      host: req.headers.host,
      xff: req.headers['x-forwarded-for'],
      contentType: req.headers['content-type'],
      body: collected.data,
    }
    try {
      // 参谋面与评测面是异步路由面(服务面 Promise),走独立入口;其余全部同步。
      const reply = pathname.startsWith(ADVISER_ROUTE_PREFIX)
        ? await handleAdviserRequest(deps, request)
        : pathname.startsWith(READER_ROUTE_PREFIX)
          ? await handleReaderRequest(deps, request)
          : pathname.startsWith(PRESENCE_ROUTE_PREFIX)
            ? await handlePresenceRequest(deps, request)
            : pathname.startsWith(BOARD_ROUTE_PREFIX)
              ? handleBoardRequest(deps, request)
              : pathname.startsWith(SESSION_EVAL_ROUTE_PREFIX)
                ? await handleSessionEvalRequest(deps, request)
                : pathname === TENANT_PLUGIN_HTTP_ROUTE
                  ? await handleTenantPluginHttpRequest(deps, request)
                  : pathname.startsWith(MODEL_POLICY_ROUTE_PREFIX)
                    ? await handleModelPolicyRequest(deps, request)
                    : pathname.startsWith(WORKSPACE_FILES_ROUTE_PREFIX)
                      ? await handleWorkspaceFilesRequest(deps, request)
                      : pathname.startsWith(TASKS_SETTINGS_ROUTE_PREFIX)
                        ? await handleTasksSettingsRequest(deps, request)
                        : await handleAccessRequest(deps, request)
      res.statusCode = reply.status
      writeReplyHeaders(res, reply.headers)
      if (reply.body === undefined) res.end()
      else if (typeof reply.body === 'string') res.end(reply.body)
      else res.end(Buffer.from(reply.body))
    } catch (error) {
      // 未预期异常显式落容器日志(R7 可观测性:门禁插件静默失败=裸 400 无从排障)
      console.error('[eterna-access] handler error:', error)
      if (!res.headersSent) {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ error: 'internal error' }))
      } else {
        res.destroy()
      }
    }
  }
}

/** 把 AccessReply 头写回 Node 响应:同名多值 Set-Cookie 聚合为数组一次写回。 */
export function writeReplyHeaders(
  res: { setHeader(name: string, value: string | string[]): void },
  headers: ReadonlyArray<readonly [string, string]>,
): void {
  // 登出需同时清 eterna_session 与官方 dsh-auth-* 多个 Set-Cookie;逐次 setHeader
  // 会让 Node 后者覆盖前者(实测只剩官方 cookie 清零,产品 cookie 残留)。
  const setCookies: string[] = []
  for (const [name, value] of headers) {
    if (name.toLowerCase() === 'set-cookie') setCookies.push(value)
    else res.setHeader(name, value)
  }
  if (setCookies.length > 0) res.setHeader('set-cookie', setCookies)
}

export interface TerminalGuardRegistryOptions {
  /** 实际包装器(生产为 installTerminalTenant;测试可替身)。 */
  readonly installTenant: (
    terminalSvc: unknown,
    options: { readonly paused: boolean },
  ) => (() => void) | undefined
  readonly audit: (event: AccessAuditEvent) => void
  /** 插件级 disposers:安装时登记,清理时移除(避免卸载循环二次/跳项)。 */
  readonly disposers: Array<() => void>
  readonly paused: boolean
}

/**
 * 终端守卫生命周期(B5):按服务实例幂等包装(WeakMap<instance, cleanup>),同一实例
 * 重复 installOn 跳过,服务重载/替换为新实例后重新包装,旧实例由调用方(注入 fiber
 * 的清理函数)dispose。cleanup 幂等:恢复原方法、从 WeakMap/disposers 移除、审计
 * `access.terminal.uninstall`。ensureTerminal 与 ctx.inject 共用本实现。
 */
export function createTerminalGuardRegistry(options: TerminalGuardRegistryOptions): {
  installOn(terminalSvc: unknown): (() => void) | undefined
} {
  const { installTenant, audit, disposers, paused } = options
  const guards = new WeakMap<object, () => void>()
  const installOn = (terminalSvc: unknown): (() => void) | undefined => {
    // M-1:调用方可能传入 Cordis traceable Proxy(`ctx.reflect.get` 返回值);
    // WeakMap 键、installTenant 写入与清理必须针对原始实例(解包
    // `Symbol.for('cordis.original')`),否则代理读取的函数身份飘移、重复
    // installOn 幂等与 dispose 还原均不可靠。raw 只记一次 install/uninstall 审计。
    const instance = rawServiceOf(terminalSvc)
    if (instance === undefined) return undefined
    const existing = guards.get(instance)
    if (existing !== undefined) return existing
    const disposeTenant = installTenant(instance, { paused })
    if (disposeTenant === undefined) return undefined
    let disposed = false
    const cleanup = (): void => {
      if (disposed) return
      disposed = true
      if (guards.get(instance) === cleanup) guards.delete(instance)
      const index = disposers.indexOf(cleanup)
      if (index >= 0) disposers.splice(index, 1)
      disposeTenant()
      audit({ kind: 'access.terminal.uninstall', detail: { tenant: true, paused } })
    }
    guards.set(instance, cleanup)
    disposers.push(cleanup)
    audit({
      kind: 'access.terminal.install',
      detail: { tenant: true, ptySandbox: 'upstream', paused },
    })
    return cleanup
  }
  return { installOn }
}

/**
 * 合并工厂配置与 cordis 行配置(profile / cordis.patch.yml 的 `config:` 经
 * apply(ctx, rowConfig) 第二参传入,与 presence/prompt-studio 同构)。
 * `attachmentIsolation` 子对象按键合并,行配置可只覆盖 `enabled: false` 等个别开关。
 */
export function mergeAccessPluginConfig(
  base: AccessPluginConfig = {},
  row?: AccessPluginConfig,
): AccessPluginConfig {
  if (row === undefined) return base
  const attachmentIsolation = base.attachmentIsolation === undefined && row.attachmentIsolation === undefined
    ? undefined
    : { ...(base.attachmentIsolation ?? {}), ...(row.attachmentIsolation ?? {}) }
  return {
    ...base,
    ...row,
    ...(attachmentIsolation === undefined ? {} : { attachmentIsolation }),
  }
}

export function defineAccessPlugin(factoryConfig: AccessPluginConfig = {}) {
  return {
    name: ACCESS_PLUGIN_NAME,
    inject: ['webServer', 'connection', 'connection.authentication', 'tools', 'llm'],
    apply(ctx: AccessContext & Context, rowConfig?: AccessPluginConfig): () => void {
      const config = mergeAccessPluginConfig(factoryConfig, rowConfig)
      // ── m-2/B2 fail-closed 初始化(m-2:PR #261 第二轮评审)─────────────────
      // cordis 会吞掉 apply 内异常并继续启动,导致 access 静默缺席(路由/守卫全无
      // 却看似正常)。整段初始化(路径解析、new UserStore + 启停/删除清单加载、
      // seedAdmin、resolveLockdown、loadOrCreateSecret/ SessionService)统一包
      // try/catch:显式校验失败保留各自 FATAL 文案;其余任何异常一律
      // `[eterna-access] FATAL 初始化失败` + exit(1),绝不让插件半初始化运行。
      const initialized = ((): {
        readonly dir: string
        readonly store: UserStore
        readonly audit: (event: AccessAuditEvent) => void
        readonly activeLockdown: ActiveLockdown | undefined
        readonly session: SessionService
      } => {
        const fatalState = { handled: false }
        const fatal: (message: string) => never = (message) => {
          fatalState.handled = true
          console.error(`[eterna-access] FATAL ${message}`)
          process.exit(1)
          throw new Error(`FATAL ${message}`)
        }
        try {
          const dir = config.dir
            ?? (process.env.ETERNA_ACCESS_DIR !== undefined && process.env.ETERNA_ACCESS_DIR !== ''
              ? process.env.ETERNA_ACCESS_DIR
              : join(process.env.DSH_HOME ?? process.cwd(), 'access'))
          // ── 临时止血(2026-12-30 负责人临时处置;设计文档 85):配置严格校验 ──────
          // 非法配置不能只 throw(entrypoint 侧另有同规则预检
          // check-lockdown-config.mjs 双保险)。
          const lockdownParsed = parseLockdownEnv(process.env)
          if (!lockdownParsed.ok) {
            fatal(`临时限制配置非法,拒绝启动: ${lockdownParsed.error}`)
          }
          if (!lockdownParsed.enabled && lockdownParsed.warning !== undefined) {
            console.warn(`[eterna-access] WARNING ${lockdownParsed.warning}`)
          }
          const store = new UserStore(join(dir, 'users.db'))
          store.loadDisabledPlugins(join(dir, 'disabled-plugins.json'))
          store.loadRemovedPlugins(join(dir, 'removed-plugins.json'))
          const audit = (event: AccessAuditEvent): void => { reportAccessAudit(ctx, event) }
          const seededAccount = process.env.ETERNA_ACCESS_ADMIN_USER
          try {
            if (store.seedAdmin(seededAccount, process.env.ETERNA_ACCESS_ADMIN_PASSWORD) && seededAccount !== undefined) {
              audit({ kind: 'access.user.seed', account: seededAccount })
            }
          } catch (error) {
            // seedAdmin 抛 PasswordPolicyError 等异常不能被吞:
            // 预检 check-lockdown-config.mjs 已提前同规则拦截,双保险。
            fatal(`首启播种管理员失败,拒绝启动: ${error instanceof Error ? error.message : String(error)}`)
          }
          // 名单账号须在 users.db 存在(首启空库时上面刚播种的管理员算存在),否则拒启
          // ——防「名单没配好把所有人锁在外面」;措施关闭时 activeLockdown=undefined。
          const lockdownResolved = resolveLockdown(lockdownParsed, account => store.userIdByAccount(account))
          if (!lockdownResolved.ok) {
            fatal(`临时限制配置非法,拒绝启动: ${lockdownResolved.error}`)
          }
          const activeLockdown = lockdownResolved.lockdown
          audit({
            kind: 'access.lockdown',
            detail: {
              enabled: activeLockdown !== undefined,
              trustedCount: activeLockdown === undefined ? 0 : activeLockdown.trustedAccounts.size,
              terminalPaused: activeLockdown !== undefined,
            },
          })
          const session = new SessionService(loadOrCreateSecret(process.env.ETERNA_ACCESS_SECRET, dir), {
            secure: process.env.ETERNA_ACCESS_SECURE === '1',
            ...(activeLockdown === undefined
              ? {}
              : { isUserIdAllowed: (userId: number) => activeLockdown.isTrustedUserId(userId) }),
          })
          return { dir, store, audit, activeLockdown, session }
        } catch (error) {
          if (fatalState.handled) throw error
          console.error(`[eterna-access] FATAL 初始化失败,拒绝启动: ${error instanceof Error ? error.message : String(error)}`)
          process.exit(1)
          throw error instanceof Error ? error : new Error(String(error))
        }
      })()
      const { dir, store, audit, activeLockdown, session } = initialized
      const accountQuarantined = (account: string): boolean => isAccountQuarantined(dir, account)
      const isQuarantined = accountQuarantined
      const quarantineAccount = (account: string, reason: string): void => {
        try {
          updateQuarantine(dir, { quarantine: { [account]: reason } })
        } catch (error) {
          console.error(`[eterna-access] 写入隔离名单失败（${account}）：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const tenantRoot = process.env.ETERNA_TENANT_ROOT ?? join(process.env.DSH_HOME ?? process.cwd(), 'workspaces')
      // ── 隔离修复 Phase 0（开发 84 §2.1）：启动自检 + 降级态。
      // 显式降级：不调 ensureAccountUser/useradd，强制 ETERNA_ALLOW_FULL_ACCESS=0；
      // 非降级：补分配存量账号 OS 身份 → 自检，失败强制降级并落审计/告警。
      const identityCache = new Map<number, { uid: number; gid: number }>()
      const ensureOsIdentity = (userId: number): { uid: number; gid: number; osUser: string } => {
        // B1：已持久化的 OS 身份是唯一来源，绝不用新分配值覆盖；stored 与 ensured 不一致必须抛错
        // （由 bootstrapIsolation 隔离该账号并审计 access.tenant），只允许 stored === undefined 时写入。
        const stored = store.getOsIdentity(userId)
        const expected = stored === undefined
          ? undefined
          : { uid: stored.uid, ...(stored.gid !== undefined ? { gid: stored.gid } : {}) }
        const ensured = ensureAccountUser(userId, {
          tenantRoot,
          accountOf: (id: number) => store.getUserById(id)?.account,
          ...(expected !== undefined ? { expected } : {}),
        })
        if (stored !== undefined) {
          const gidMismatch = stored.gid !== undefined && stored.gid !== ensured.gid
          if (stored.uid !== ensured.uid || stored.osUser !== ensured.osUser || gidMismatch) {
            const storedGid = stored.gid === undefined ? '-' : String(stored.gid)
            throw new Error(
              `ensureOsIdentity: 用户 ${userId} 的已持久化 OS 身份与系统不一致（stored uid=${stored.uid} gid=${storedGid} osUser=${stored.osUser}，ensured uid=${ensured.uid} gid=${ensured.gid} osUser=${ensured.osUser}），拒绝覆盖`,
            )
          }
        } else {
          store.setOsIdentity(userId, { osUser: ensured.osUser, uid: ensured.uid, gid: ensured.gid })
        }
        identityCache.set(userId, { uid: ensured.uid, gid: ensured.gid })
        return ensured
      }
      {
        // m-6：启动门禁抽到 isolation-wiring.ts（degraded-mode.spec.ts 直接覆盖）。
        const boot = bootstrapIsolation({
          tenantRoot,
          listUsers: () => store.listUsers(),
          ensureOsIdentity: userId => ensureOsIdentity(userId),
          // A：区分“尚未开通工作区的合法新账号（如空库首启 seed 的管理员）”与“已开通/已落盘账号根异常”，
          // 前者不隔离、交由首次登录 provisioning 创建身份+账号根，后者照常自检并按账号隔离。
          hasProvisionedWorkspace: userId => store.ownsAnyWorkspace(userId),
          isQuarantined,
          quarantineAccount,
          reservedOsIds: () => {
            const uids: number[] = []
            const gids: number[] = []
            for (const user of store.listUsers()) {
              const identity = store.getOsIdentity(user.id)
              if (identity === undefined) continue
              uids.push(identity.uid)
              if (identity.gid !== undefined) gids.push(identity.gid)
            }
            return { uids, gids }
          },
          audit,
        })
        for (const warning of boot.selfcheck?.warnings ?? []) {
          console.warn(`[eterna-access] 隔离自检告警：${warning}`)
        }
      }
      // ── 81/82 全局附件库读面租户隔离装配 ──────────────────────────────
      // 配置、根目录推导与审计映射在其余服务就绪前先确定;工具守卫同步注册在
      // installToolClamp 之前(81 只处理库内路径,document_* / office_* / present 另做
      // 账号目录限制),服务实例(attachments/fileUploads/sessionController)惰性包装。
      const attachmentConfig = resolveAttachmentIsolationConfig(config.attachmentIsolation)
      const rawDshHome = process.env.DSH_HOME
      const dshHome = typeof rawDshHome === 'string' && rawDshHome.trim() !== ''
        ? resolve(rawDshHome)
        : join(homedir(), '.dsh')
      const attachmentRoots = {
        store: join(dshHome, 'attachments', 'v1'),
        cache: join(dshHome, 'cache', 'attachments'),
      }
      const attachmentLogger = {
        warn: (message: string): void => { console.warn(message) },
        error: (message: string): void => { console.error(message) },
        info: (message: string): void => { console.info(message) },
      }
      const attachmentAudit = (detail: Record<string, unknown>): void => {
        const account = typeof detail.account === 'string' ? detail.account : undefined
        const ok = typeof detail.ok === 'boolean' ? detail.ok : undefined
        const rest: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(detail)) {
          if (key === 'account' || key === 'ok') continue
          rest[key] = value
        }
        audit({
          kind: 'access.attachment-isolation',
          ...(account !== undefined ? { account } : {}),
          ...(ok !== undefined ? { ok } : {}),
          detail: rest,
        })
      }
      const attachmentSessionOwner = (id: string): number | undefined => store.sessionOwner(id)
      const attachmentAccountOf = (id: number): string | undefined => store.getUserById(id)?.account
      const attachmentCwdOf = (sessionId: string): string | undefined => {
        try {
          const agents = ctx.reflect.get('agents', false) as { get?: (id: string) => unknown } | undefined
          const agent = agents?.get?.(sessionId)
          const session = agent !== null && typeof agent === 'object'
            ? (agent as { session?: unknown }).session
            : undefined
          if (session === undefined || session === null || typeof session !== 'object') return undefined
          const wd = ctx.reflect.get('workingDirectory', false) as { get?: (session: unknown) => unknown } | undefined
          if (typeof wd?.get === 'function') {
            const dir = wd.get(session)
            if (typeof dir === 'string' && dir !== '') return dir
          }
          const headerCwd = (session as { header?: { cwd?: unknown } }).header?.cwd
          return typeof headerCwd === 'string' && headerCwd !== '' ? headerCwd : undefined
        } catch {
          return undefined
        }
      }
      const attachmentCurrentSessionId = (): string | undefined => {
        try {
          const agents = ctx.reflect.get('agents', false) as { currentInitiator?: () => unknown } | undefined
          const agent = agents?.currentInitiator?.()
          const id = agent !== null && typeof agent === 'object'
            ? (agent as { session?: { id?: unknown } }).session?.id
            : undefined
          return typeof id === 'string' && id !== '' ? id : undefined
        } catch {
          return undefined
        }
      }
      // M-3:个人 MCP 工作目录统一走 validatedUserRoot;非法/隔离账号返回 undefined 并只记一次日志。
      const warnedMcpCwdAccounts = new Set<string>()
      const personalMcpCwdOf = (userId: number): string | undefined => {
        const account = store.getUserById(userId)?.account
        if (account === undefined) return undefined
        if (accountQuarantined(account)) {
          const key = `${account}:quarantined`
          if (!warnedMcpCwdAccounts.has(key)) {
            warnedMcpCwdAccounts.add(key)
            attachmentLogger.warn(
              `[access] 个人 MCP 跳过隔离账号: account=${JSON.stringify(account)} reason=quarantined`,
            )
          }
          return undefined
        }
        try {
          return validatedUserRoot(tenantRoot, account)
        } catch (error) {
          const key = `${account}:${error instanceof Error ? error.message : String(error)}`
          if (!warnedMcpCwdAccounts.has(key)) {
            warnedMcpCwdAccounts.add(key)
            attachmentLogger.warn(
              `[access] 个人 MCP 跳过非法账号根: account=${JSON.stringify(account)} reason=${error instanceof Error ? error.message : String(error)}`,
            )
          }
          return undefined
        }
      }
      const makeAttachmentDeps = (services: {
        readonly attachments?: unknown
        readonly fileUploads?: unknown
        readonly workspaceFiles?: unknown
        readonly officeKit?: unknown
        readonly desktopFiles?: unknown
      } = {}): AttachmentIsolationDeps => ({
        store,
        sessionOwner: attachmentSessionOwner,
        workspaceMirror: {
          env: { reflect: { get: (name, strict) => ctx.reflect.get(name, strict) } },
          audit,
          identityOf: (userId, account) => identityForSubprocess(userId, account),
        },
        accountOf: attachmentAccountOf,
        roots: attachmentRoots,
        cwdOf: attachmentCwdOf,
        currentSessionId: attachmentCurrentSessionId,
        env: {
          ...(process.env.DSH_HOME !== undefined ? { DSH_HOME: process.env.DSH_HOME } : {}),
          ...(process.env.HOME !== undefined ? { HOME: process.env.HOME } : {}),
        },
        config: attachmentConfig,
        logger: attachmentLogger,
        accountRootOf: (account: string): string => validatedUserRoot(tenantRoot, account),
        tenantRoot,
        workspaceRootsOfOwner: (ownerId: number): readonly string[] => store.workspacesOfOwner(ownerId)
          .map(workspaceId => store.workspacePath(workspaceId))
          .filter((path): path is string => typeof path === 'string' && path !== ''),
        ...(services.attachments !== undefined && services.attachments !== null
          ? { attachments: services.attachments as AttachmentStoreFace }
          : {}),
        ...(services.fileUploads !== undefined && services.fileUploads !== null
          ? { fileUploads: services.fileUploads as FileUploadsFace }
          : {}),
        ...(services.workspaceFiles !== undefined && services.workspaceFiles !== null
          ? { workspaceFiles: services.workspaceFiles as WorkspaceFilesFace }
          : {}),
        ...(services.officeKit !== undefined && services.officeKit !== null
          ? { officeKit: services.officeKit as OfficeKitFace }
          : {}),
        ...(services.desktopFiles !== undefined && services.desktopFiles !== null
          ? { desktopFiles: services.desktopFiles as DesktopFilesFace }
          : {}),
      })
      // M-1:按原始服务实例跟踪包装(旧布尔标志在 reload/启停换新实例后不再重装)。
      const attachmentWrapManager = createAttachmentWrapManager()
      const sessionScopeManager = createSessionScopeManager()
      const readAttachmentService = (key: string): unknown => {
        try { return ctx.reflect.get(key, false) } catch { return undefined }
      }
      // M-2/B-1:服务实例就绪或更换后在下一请求/注入回调里对齐包装。
      const ensureAttachmentWraps = (): void => {
        if (!attachmentConfig.enabled) return
        const attachmentsSvc = readAttachmentService('attachments')
        if (attachmentsSvc !== null && typeof attachmentsSvc === 'object') {
          const actual = attachmentsSvc as { root?: unknown; cacheRoot?: unknown }
          if (typeof actual.root === 'string' && actual.root !== '') attachmentRoots.store = actual.root
          if (typeof actual.cacheRoot === 'string' && actual.cacheRoot !== '') attachmentRoots.cache = actual.cacheRoot
        }
        attachmentWrapManager.sync(makeAttachmentDeps({
          attachments: attachmentsSvc,
          fileUploads: readAttachmentService('fileUploads'),
          workspaceFiles: readAttachmentService('workspaceFiles'),
          officeKit: readAttachmentService('officeKit'),
          desktopFiles: readAttachmentService('desktopFiles'),
        }), attachmentAudit, attachmentLogger)
        sessionScopeManager.sync({
          sessionController: readAttachmentService('sessionController'),
          commands: readAttachmentService('commands'),
          subagents: readAttachmentService('subagents'),
        }, attachmentLogger)
      }
      // ── B14(2026-11-20):个人 MCP 装配——配置/主密钥/runtime 在 deps 之前就绪,
      // 路由与登出钩子共用同一 runtime。主密钥缺席 = fail-closed(路由 503 帧、
      // runtime 不挂且守卫 deny),绝不生成临时密钥或降级明文。
      const mcpPersonalConfig = resolveMcpPersonalConfig(config.mcpPersonal)
      const mcpMasterKeyState = loadMcpMasterKey()
      const mcpMasterKey = mcpMasterKeyState.key
      // ── Skill 个人/共享(2026-11-26)──────────────────────────────────────
      // 文件系统即事实源;provider 按 cwd 解析账号挂进 ctx.skills(见 skills-provider.ts)。
      // 初始化失败只降级(管理面 503 帧、provider 不挂),绝不阻断 boot。
      const skillLogger = { warn: (message: string): void => { console.warn(message) } }
      const skillStore = new SkillStore({ tenantRoot, accessDir: dir, logger: skillLogger })
      // 技能市场(2026-11-26):来源表落 access 数据目录;内置 SkillHub 恒在。
      // ETERNA_SKILL_MARKET_HTTP_HOSTS = http 来源白名单(内网/测试;缺省只允许 https)。
      const skillMarket = new SkillMarket({
        accessDir: dir,
        httpHosts: (process.env.ETERNA_SKILL_MARKET_HTTP_HOSTS ?? '')
          .split(',').map(item => item.trim().toLowerCase()).filter(item => item !== ''),
        logger: skillLogger,
      })
      // 共享目录不可用(只读卷/权限)时管理面返回 503,provider 不挂——绝不把自己的
      // "空观测"当成权威目录覆盖模型侧 last-good catalog(见 skills-provider list)。
      const skillsRuntime = skillStore.available
        ? mountAccessSkills(ctx, {
          store: skillStore,
          tenantRoot,
          isAccount: (account: string): boolean => store.userIdByAccount(account) !== undefined,
          // 活会话硬身份:scope 里的 sessionId → 账本归属账号;冷会话回退 cwd。
          accountOfSession: (sessionId: string): string | undefined => {
            const owner = store.sessionOwner(sessionId)
            return owner === undefined ? undefined : store.getUserById(owner)?.account
          },
          logger: skillLogger,
        })
        : { invalidate(): void { /* 存储不可用:无 provider 可失效 */ }, mounted: false }
      const mcpRuntime = mountPersonalMcp(ctx, {
        store,
        sessionOwnerOf: (id: string) => store.sessionOwner(id),
        logger: { warn: (message: string) => { console.warn(message) } },
        audit,
        config: mcpPersonalConfig,
        masterKey: mcpMasterKey,
        // stdio 子进程工作目录=该用户根(越权面与 terminal/sandbox 同口径,经白名单校验)。
        cwdOf: personalMcpCwdOf,
        // 生命周期缺口(2026-11-20):agent/created 早于 access 账本写入,首次挂载
        // 解析不出归属;create 记账后用 sessionId 回查 live Agent 补挂。
        agentsOf: (sessionId: string) => {
          const registry = ctx.reflect.get('agents', false) as { get?: (id: string) => unknown } | undefined
          const agent = registry?.get?.(sessionId)
          if (typeof agent !== 'object' || agent === null) return undefined
          const session = (agent as { session?: { id?: unknown } }).session
          return typeof session?.id === 'string' ? agent as never : undefined
        },
      })
      audit({
        kind: 'mcp.personal.install',
        detail: {
          enabled: mcpPersonalConfig.enabled,
          catalogSize: mcpPersonalConfig.catalog.length,
          httpHosts: mcpPersonalConfig.httpHosts.length,
          masterKey: mcpMasterKey !== undefined,
          ...(mcpPersonalConfig.error !== undefined ? { error: mcpPersonalConfig.error } : {}),
          ...(mcpMasterKeyState.error !== undefined ? { masterKeyError: mcpMasterKeyState.error } : {}),
        },
      })
      // ── T6 装载器(2026-11-18):个人/共享工具插件进程内 mount(闭合 P4-T6 一期
      // 边界「mount 面留后续任务」)。tools 面惰性取用——ctx.tools 在 apply 时点可能
      // 未就绪(companion wrap 同款时序),bootScan 未就绪则跳过,由首个工具调用的
      // pre-execute 监听补扫(见下方 ensureBootScan);个人插件启停/安装/转内置
      // 从此免重启。装载失败只记插件状态+审计,绝不炸 boot。
      const pluginLoader = createTenantPluginLoader({
        store,
        sessionOwnerOf: (id: string) => store.sessionOwner(id),
        // register 面(区别于 companion 的 setHosts 面):本插件已 inject 'tools',
        // 属性直取不触发 get trap;仍留 undefined 兜底(companion readToolsService 同款宽松)。
        readTools: () => (ctx as unknown as { readonly tools?: TenantPluginToolsFace }).tools,
        // 个人预设注册表(2026-11-30):声明 dsh.presets 的包必需;未就绪时拒载并
        // 由补扫钩子重试(bootScan 在 agentPresets 就绪后再跑一次)。
        readAgentPresets: () => ctx.reflect.get('agentPresets', false) as TenantPluginPresetsFace | undefined,
        audit,
      })
      let bootScanStarted = false
      const ensureBootScan = (): void => {
        if (bootScanStarted) return
        if (readToolsService(ctx) === undefined) return
        bootScanStarted = true
        void pluginLoader.bootScan()
      }
      // ── 工具审批桥(2026-11-13):web 前端无审批面,治理 ask 挂死不可见(session-
      // 7e15e6ab 事故)。宿主侧答者接内核 approval/request waterfall,按会话归属
      // 暴露给本人浏览器(轮询/裁决;超时 unavailable)。未知会话 next() 透传。
      const approvalBridge = new ApprovalBridge({
        sessionOwner: (id: string) => store.sessionOwner(id),
        audit,
        timeoutMs: toolApprovalTimeoutMs(process.env),
      })
      // ── 提问桥(2026-11-17):ask_user_question 在多租户下结构性不可达——网关
      // forward 只投 owner peer(dsh-api-gateway lib:1042/1136),mux 换血后浏览器
      // 是 eterna-user,提问挂死无 UI 无超时(session-c9a74388 事故 42 分钟)。
      // 宿主侧接 user-questions/request waterfall,浏览器轮询待答/提交答案。
      const questionBridge = new QuestionBridge({
        sessionOwner: (id: string) => store.sessionOwner(id),
        audit,
        timeoutMs: userQuestionTimeoutMs(process.env),
      })
      // ── 发布说明目录(55 号 §4.2):启动时读 releases/<VERSION>/release.json。
      // 解析失败不拦启动(装饰性能力),但逐条落审计——部署侧另有 entrypoint
      // fail-closed + verify.sh 第 15 项兜住「内容缺失」。
      const releaseNotes = new ReleaseCatalog()
      for (const issue of releaseNotes.issues) {
        audit({ kind: 'access.release-notes.load', ok: false, detail: { issue } })
      }
      if (releaseNotes.issues.length === 0 && releaseNotes.currentVersion !== undefined) {
        audit({
          kind: 'access.release-notes.load',
          ok: true,
          detail: { version: releaseNotes.currentVersion, versions: releaseNotes.summaries().length },
        })
      }
      const deps: AccessDeps = {
        store,
        session,
        isAccountQuarantined: accountQuarantined,
        loginWindow: new SlidingWindow(5, 60_000),
        globalWindow: new SlidingWindow(30, 60_000),
        uploadWindow: new SlidingWindow(
          typeof config.workspaceFilesUploadRatePerMinute === 'number' && config.workspaceFilesUploadRatePerMinute > 0
            ? Math.floor(config.workspaceFilesUploadRatePerMinute)
            : 60,
          60_000,
        ),
        workspaceFilesUploadMaxBytes: typeof config.workspaceFilesUploadMaxBytes === 'number' && config.workspaceFilesUploadMaxBytes > 0
          ? Math.floor(config.workspaceFilesUploadMaxBytes)
          : undefined,
        workspaceFilesMaxEntries: typeof config.workspaceFilesMaxEntries === 'number' && config.workspaceFilesMaxEntries > 0
          ? Math.floor(config.workspaceFilesMaxEntries)
          : undefined,
        audit,
        // rc.2 无 authenticatedUrl:现场 emit `webserver/entry-url` 收集官方入口
        // (authentication-token 返回 `/?token=<launchToken>`),再按同 origin+pathname+
        // 单 token 判据选取;缺失回退原 origin(不含凭据)。token 不落日志/审计。
        bridgeHome: (origin: string): string => {
          const entries: unknown[] = []
          try {
            ;(ctx as unknown as {
              emit(thisArg: unknown, event: string, baseUrl: string, entries: unknown[]): void
            }).emit(ctx.webServer, WEBSERVER_ENTRY_URL_EVENT, origin, entries)
          } catch {
            return origin
          }
          return selectBridgeEntryUrl(origin, entries)
        },
        publicOrigin: process.env.ETERNA_PUBLIC_URL !== undefined && process.env.ETERNA_PUBLIC_URL !== '' ? process.env.ETERNA_PUBLIC_URL : undefined,
        dataDir: dir,
        lockdown: activeLockdown,
        tenantRoot,
        reflect: ctx.reflect,
        provisionWorkspace: user => provisionTenantWorkspace({
          store, reflect: ctx.reflect, tenantRoot, audit,
          ensurePersonalMcp: (sessionId: string) => mcpRuntime.mountSession(sessionId),
          ensureOsIdentity: (target) => {
            if (isDegradedMode(process.env)) return undefined
            const ensured = ensureOsIdentity(target.id)
            return { uid: ensured.uid, gid: ensured.gid, osUser: ensured.osUser }
          },
        }, user),
        relayPublicWsUrl: process.env.ETERNA_RELAY_PUBLIC_URL !== undefined && process.env.ETERNA_RELAY_PUBLIC_URL !== ''
          ? process.env.ETERNA_RELAY_PUBLIC_URL
          : undefined,
        approvalBridge,
        questionBridge,
        releaseNotes,
        // 个人/共享 UI 插件接入面(2026-11-30):清单/工件/数据面。归属判定统一在
        // access(会话 → 用户);装载器只认已确认身份(见 tenant-plugin-ui.ts 头注)。
        tenantPlugins: {
          list: (userId: number) => {
            // UI-only 插件没有工具调用可触发补扫;清单请求本身就是「tools 已就绪」的
            // 明确信号(浏览器已登录取数据),补一次 bootScan(幂等、异步,首次可能空表)。
            ensureBootScan()
            return listTenantUi(
              {
                userPluginsOfOwner: ownerId => store.userPluginsOfOwner(ownerId),
                userPluginOwner: target => store.userPluginOwner(target),
                sharedPlugins: () => store.sharedPlugins(),
              },
              { uiOf: (pluginId, layer) => pluginLoader.uiOf(pluginId, layer) },
              userId,
            )
          },
          bundle: (pluginId: string, userId: number) => readTenantUiBundle(
            {
              userPluginsOfOwner: ownerId => store.userPluginsOfOwner(ownerId),
              userPluginOwner: target => store.userPluginOwner(target),
              sharedPlugins: () => store.sharedPlugins(),
            },
            { uiOf: (pluginId2, layer) => pluginLoader.uiOf(pluginId2, layer) },
            pluginId,
            userId,
          ),
          http: (pluginId: string, path: string, args: unknown, user: { readonly id: number; readonly account: string }) =>
            pluginLoader.dispatchHttp(pluginId, path, args, user),
        },
        // tasks 设置面(2026-11-19 任务设置分区):反射键 'tasks' 现读(ctx.provide('tasks', runtime)
        // 的服务;ephemeral/装配竞态下缺席 → 端点 503)。三键齐备才算就绪(结构校验 fail-closed,
        // 同 stream.ts/tenant.ts serviceOf 纪律;access 不 import @eterna/tasks)。可选 ensure
        // 若存在必须是函数(冷账号异步装配入口;单账号面可缺席)。
        tasksSettings: (): TasksSettingsFace | undefined => {
          const raw = ctx.reflect.get('tasks', false) as { settingsFace?: unknown } | undefined
          const face = raw?.settingsFace
          if (typeof face !== 'object' || face === null) return undefined
          const candidate = face as Record<string, unknown>
          const ensureOk = candidate.ensure === undefined || typeof candidate.ensure === 'function'
          return typeof candidate.read === 'function' && typeof candidate.roles === 'function'
            && typeof candidate.save === 'function' && ensureOk
            ? face as unknown as TasksSettingsFace
            : undefined
        },
        // 账号模型策略面(60 号 WP6/§10「主控与执行模型」):同一 tasks 服务的另一个面
        // (modelPolicyFace)。读/写两键齐备才算就绪(fail-closed);权限在路由层按账号判定
        // (账号本人可写,不是 admin 专属)。access 不 import @eterna/tasks。
        modelPolicy: (): ModelPolicyFaceShape | undefined => {
          const raw = ctx.reflect.get('tasks', false) as { modelPolicyFace?: unknown } | undefined
          const face = raw?.modelPolicyFace
          if (typeof face !== 'object' || face === null) return undefined
          const candidate = face as Record<string, unknown>
          return typeof candidate.read === 'function' && typeof candidate.save === 'function'
            ? face as unknown as ModelPolicyFaceShape
            : undefined
        },
        // 参谋服务面(2026-11-24 参谋面板):反射键 'eternaAdviser' 现读
        // (@eterna/adviser 的 mountAdviser provide 的 AdviserService;插件未装载 → 端点 503)。
        // 三键齐备才算就绪(结构校验 fail-closed,同 tasksSettings 纪律;access 不 import adviser)。
        adviser: (): AdviserFace | undefined => {
          const raw = ctx.reflect.get('eternaAdviser', false) as Record<string, unknown> | undefined
          if (raw === undefined) return undefined
          return typeof raw.list === 'function' && typeof raw.create === 'function' && typeof raw.deliver === 'function'
            ? raw as unknown as AdviserFace
            : undefined
        },
        // 共读服务面(2026-12-23 共读):反射键 'eternaReader' 现读(@eterna/reader 的
        // mountReader provide 的 ReaderService;插件未装载 → 端点 503)。三键齐备才算
        // 就绪(结构校验 fail-closed;access 不 import reader)。
        reader: (): ReaderFace | undefined => {
          const raw = ctx.reflect.get('eternaReader', false) as Record<string, unknown> | undefined
          if (raw === undefined) return undefined
          return typeof raw.open === 'function' && typeof raw.status === 'function' && typeof raw.setModify === 'function'
            && typeof raw.model === 'function' && typeof raw.backups === 'function' && typeof raw.restore === 'function'
            ? raw as unknown as ReaderFace
            : undefined
        },
        // 实时评测服务面(2026-11-25,56 号 P0):反射键 'eternaSessionEval' 现读
        // (@eterna/session-eval 的 mountSessionEval provide 的 SessionEvalService;
        // 插件未装载 → 端点 503)。只认 snapshot 一个方法(结构校验 fail-closed;
        // access 不 import session-eval)。
        sessionEval: (): SessionEvalFace | undefined => {
          const raw = ctx.reflect.get('eternaSessionEval', false) as Record<string, unknown> | undefined
          if (raw === undefined) return undefined
          return typeof raw.snapshot === 'function'
            ? raw as unknown as SessionEvalFace
            : undefined
        },
        // 会话协作服务面(2026-11-27 P2):反射键 'eternaPresence' 现读
        // (@eterna/presence 的 provide;插件未装载 → 端点 503)。只认 roster/
        // sendMessage 两个方法做结构校验(fail-closed;access 不 import presence)。
        presence: (): PresenceFace | undefined => {
          const raw = ctx.reflect.get('eternaPresence', false) as Record<string, unknown> | undefined
          if (raw === undefined) return undefined
          return typeof raw.roster === 'function' && typeof raw.sendMessage === 'function'
            ? raw as unknown as PresenceFace
            : undefined
        },
        // 任务看板服务面(2026-11-30):反射键 'eternaBoard' 现读(插件未装载 → 503)。
        // 只认 snapshot/quickAdd 两个方法做结构校验(fail-closed;access 不 import board)。
        board: (): BoardFace | undefined => {
          const raw = ctx.reflect.get('eternaBoard', false) as Record<string, unknown> | undefined
          if (raw === undefined) return undefined
          return typeof raw.snapshot === 'function' && typeof raw.quickAdd === 'function'
            ? raw as unknown as BoardFace
            : undefined
        },
        // B14:登出即摘除个人 MCP live scope(50 §3.4.3 生命周期接线;失败由
        // routes 侧 try/catch 吃掉,不影响登出)。
        onLogout: (user): void => { void mcpRuntime.disposeUser(user.id) },
        // Skill:删除用户时清掉其个人技能与共享资源缓存(避免同账号重建继承旧技能)。
        // C1:同时吊销该用户全部 companion 设备令牌(relay 每次重读令牌簿,即刻失效)。
        // 隔离③(B3):随后清理账号目录与 OS 身份（释放句柄 → fs.rm → userdel → 隔离元数据）。
        // 旧两步彼此独立、且不阻断账号清理；所有失败汇总进 CleanupReport.failed 由路由
        // 落 cleanup-failed / access.user.cleanup 审计并支持 cleanup-retry 完整重跑。
        onUserDeleted: async (user): Promise<CleanupReport> => {
          const cleanMessage = (message: string): string => {
            let text = message
            const roots = [tenantRoot, dir, process.cwd()]
              .filter(root => root.length >= 2)
              .sort((a, b) => b.length - a.length)
            for (const root of roots) text = text.split(root).join('<path>')
            return text
          }
          const failures: CleanupFailedItem[] = []
          try {
            for (const message of skillStore.removeUserRoots(user.account)) {
              failures.push({
                path: '.eterna/skills',
                reason: 'skill-cleanup-failed',
                error: `技能目录清理失败: ${cleanMessage(message)}`,
              })
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            failures.push({
              path: '.eterna/skills',
              reason: 'skill-cleanup-failed',
              error: `技能目录清理失败: ${cleanMessage(message)}`,
            })
          }
          try {
            revokeCompanionTokensOfUser(dir, user.id)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            failures.push({
              path: 'companion-tokens.json',
              reason: 'companion-revoke-failed',
              error: `companion 令牌吊销失败: ${cleanMessage(message)}`,
            })
          }
          const reflectClose = (serviceId: string, method: string): ((account: string) => Promise<boolean>) =>
            async (account: string): Promise<boolean> => {
              const raw: unknown = ctx.reflect.get(serviceId, false)
              if (raw === null || typeof raw !== 'object') return false
              const fn = (raw as Record<string, unknown>)[method]
              if (typeof fn !== 'function') return false
              const result = await (fn as (this: unknown, target: string) => unknown).call(raw, account)
              return result !== false
            }
          const releaseTasks: (account: string) => Promise<boolean> = async (account: string): Promise<boolean> => {
            const raw: unknown = ctx.reflect.get('tasks', false)
            if (raw === null || typeof raw !== 'object') return false
            const record = raw as Record<string, unknown>
            const fn = typeof record['disposeAccount'] === 'function' ? record['disposeAccount'] : record['evict']
            if (typeof fn !== 'function') return false
            const result = await (fn as (this: unknown, target: string) => unknown).call(raw, account)
            return result !== false
          }
          let cleanupReport: CleanupReport
          try {
            cleanupReport = await cleanupUser(
              { id: user.id, account: user.account },
              {
                tenantRoot,
                accessDir: dir,
                env: process.env,
                store,
                close: {
                  memory: reflectClose('eterna-memory-accounts', 'closeAccount'),
                  knowledge: reflectClose('eterna-knowledge-accounts', 'closeAccount'),
                  board: reflectClose('eternaBoard', 'closeAccount'),
                  tasks: releaseTasks,
                },
              },
            )
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            cleanupReport = {
              removed: [],
              failed: [{ path: 'account', reason: 'cleanup-exception', error: cleanMessage(message) }],
              keptSharedPool: true,
              keptGlobalAttachments: true,
            }
          }
          if (failures.length === 0) return cleanupReport
          return { ...cleanupReport, failed: [...failures, ...cleanupReport.failed] }
        },
      }
      // 答者随插件卸载解除;disposers 数组在下方 createNodeHandler 后才初始化(TDZ),
      // 故先留柄、落数组时统一收编。on 注册面走结构面 cast(cordis on 具体重载不进桥)。
      //
      // prepend(2026-11-17 测试容器实证):waterfall 是链式竞速——api-remotes 的
      // 转发答者(把事件发给浏览器、等 owner peer 应答)同挂宿主链。缺 prepend 时
      // 它先注册先执行,mux 换血后的浏览器永非 owner → 永远等不到应答,本桥根本
      // 没机会执行(提问 42 分钟挂死、审计无任何桥事件)。head 位置 = 先于网关
      // 转发判定;未知会话仍 next() 透传,维持上游行为。
      const offApprovalAnswerer = approvalBridge.installAnswerer(
        listener => (ctx as unknown as { on: (event: string, listener: (request: unknown, next: () => unknown) => unknown, options?: { prepend?: boolean }) => () => void }).on('approval/request', listener, { prepend: true }),
      )
      // 提问答者:与审批同款 waterfall seam(user-questions/request,scopeTarget(agent)
      // 作用域,由 dsh-user-questions lib:709-714 发起)。prepend 理由同上。
      const offQuestionAnswerer = questionBridge.installAnswerer(
        listener => (ctx as unknown as { on: (event: string, listener: (request: unknown, next: () => unknown) => unknown, options?: { prepend?: boolean }) => () => void }).on('user-questions/request', listener, { prepend: true }),
      )
      // ── 思考强度自动模式(2026-11-18):每轮用户消息入箱时按启发式评分自动
      // 调 agent.model.select 选档。信号面=agent/created 登记 + session/event
      // (alpha.3 主路径)+ inbox/inserted(rc.1 兼容,双路径去重);选档落盘在
      // 微任务(session.append 派发中嵌套 append 被宿主禁止)。开关存 users.db
      // sessions.thinking_auto(默认开启),UI=模型菜单「自动」chip(模型菜单铁律内)。
      const offThinkingAuto = installThinkingAuto(
        { store, llm: ctx.llm, audit },
        (event, listener) => (ctx as unknown as {
          on: (event: string, listener: (...args: unknown[]) => void) => () => void
        }).on(event, listener),
      )
      // ── 子代理父子边实时登记(2026-11-24)────────────────────────────────
      // 子会话不入 sessions 归属账本(thinking_auto/usage 口径不变),只记父子边;
      // 归属判定在 store.sessionOwner 里沿父链上溯(一元守卫)与 bindingsFor 里
      // 展开后代(mux 流)。两条登记来源互补:
      //  ① 本监听 = 新会话即时(子代理一创建就登记,不等下一次 list);
      //  ② session/list 守卫回填 = 本补丁之前就存在的历史子会话(见 tenant.ts)。
      // 只监听 start(不含 end):边是持久事实,与运行状态无关。
      // 监听体全同步(emit 分发不回等 promise);异常独立吞掉,绝不影响子代理启动。
      const offSubagentStart = (ctx as unknown as {
        on: (event: string, listener: (info: { id?: unknown; parentSessionId?: unknown }) => void) => () => void
      }).on('subagent/start', (info) => {
        try {
          const childId = typeof info.id === 'string' ? info.id : undefined
          const parentId = typeof info.parentSessionId === 'string' ? info.parentSessionId : undefined
          if (childId !== undefined && parentId !== undefined) store.recordChildSession(childId, parentId)
        } catch { /* 归属登记失败不影响子代理运行 */ }
      })
      // P3(2026-11-11):把归属账本 provide 出去(usage-stats 聚合的归属唯一事实源;
      // reflect 键 eternaAccessStore)。只读面不含凭据;A2(2026-11-19)增受限写面
      // recordSession 与映射读取面 userIdByAccount——账本写权限收口在本包(消费方
      // glue 的 tasks-access-bridge 桥只传参,不直碰 users.db)。
      const storeProvide = (ctx as unknown as { provide?: (id: string, value: unknown) => () => void }).provide
      // ── companion 身份注入（E4 多用户浏览器执行面；2026-12-16 rc.2 适配）──
      // 内核在 createExecution 时对 arguments 做 snapshot+deepFreeze，且合同禁止
      // pre-execute 改写输入（companion-inject.ts 头注详述）——原「瀑布末段原地写
      // arguments._eternaToken」在冻结对象上必炸（2026-11-12 生产事故：
      // mcp__browser__* 全灭）。rc.2 注入点 = 执行宿主注册表（ctx.tools.setHosts，
      // 经 `ctx.tools.get/getAll` 查询 root 并返回 shadow 定义，展开新对象注入）；
      // apply 时点立即尝试安装（ToolsService.execute 在进入 pipeline 前捕获 root，
      // 只在 pre-execute 里装会漏掉首批调用），pre-execute 监听仍做惰性补装兜底：
      // 1. 惰性安装 host registry（幂等 + 一次性审计）；
      // 2. fail-closed deny 判定（已知归属但一台设备都没添加 → deny，保持在人审之前）。
      // 语义不变：未知会话（系统任务等）→ 不注入（主域，同历史行为）。
      // 令牌取「当前选中的执行设备」（companion.ts v2 令牌簿；每台电脑一条，
      // 2026-12-02 起同账号多设备各自接入，不再抢同一命名空间）。
      const companionDeps = {
        sessionOwner: (id: string) => store.sessionOwner(id),
        tokenOf: (id: number) => companionTokenOf(dir, id)?.token,
      }
      let companionWrap: (() => void) | undefined
      let companionAuditDone = false
      let companionErrorLogged = false
      const ensureCompanionWrap = (): void => {
        if (companionWrap !== undefined) return
        // ctx.tools 读取必须走安全面:cordis 过滤上下文(inject 清单)访问未声明服务是
        // get trap 抛错(`cannot get property "tools" without inject`),可选链兜不住
        // ——2026-11-13 生产事故:本监听对每个工具调用先炸这一下,全工具面灭。
        // 根治 = inject 清单补 'tools';此助手只兜声明缺失/服务未就绪的退化路径。
        const tools = readToolsService(ctx)
        if (tools === undefined || typeof tools.setHosts !== 'function') return
        try {
          const dispose = installCompanionHostWrap(tools, companionDeps)
          if (dispose === undefined) return
          companionWrap = dispose
          disposers.push(dispose)
          if (!companionAuditDone) {
            companionAuditDone = true
            audit({ kind: 'access.companion.install', detail: { hostWrap: true } })
          }
        } catch (error) {
          // 宿主已有执行宿主注册表/root 冲突等:不阻断工具面,保留 pre-execute deny。
          if (!companionErrorLogged) {
            companionErrorLogged = true
            audit({
              kind: 'access.companion.install',
              detail: { hostWrap: false, error: error instanceof Error ? error.message : String(error) },
            })
          }
        }
      }
      const offCompanionIdentity = ctx.on('tools/pre-execute', async (exec, next) => {
        ensureCompanionWrap()
        // T6 补扫:apply 时点 tools 未就绪导致 bootScan 跳过时,首个工具调用补扫
        // (此时 tools 服务必已就绪——本监听正是 tools/pre-execute)。
        ensureBootScan()
        if (!exec.name.startsWith('mcp__browser__')) return next()
        const route = routeCompanion(companionDeps, exec.agent?.session.id)
        if (route.kind === 'deny') return { kind: 'deny', reason: route.reason }
        return next()
      })

      const handler = createNodeHandler(deps)
      const disposers = [
        // rc.2 路由 auth(附录 A §A.2.1):公共入口显式 anonymous,否则默认 required
        // 会把登录页/登出/账号跳转/manifest/channels 挡在承载层外。
        ctx.webServer.register({ kind: 'exact', path: '/login', auth: 'anonymous', handler }),
        ctx.webServer.register({ kind: 'exact', path: '/logout', auth: 'anonymous', handler }),
        // /account:旧独立页已废(账号自助=设置弹窗账号分区),此处仅接住残留链接
        // 302 回应用(routes.ts)——不注册则 webServer 直接 404 空体=浏览器黑屏。
        ctx.webServer.register({ kind: 'exact', path: '/account', auth: 'anonymous', handler }),
        // /access/api 承载层 required:无官方凭据先 401;过承载层后由各 handler 的
        // 产品会话守卫判 eterna_session(双态契约,附录 A §A.2.2)。
        ctx.webServer.register({ kind: 'prefix', path: '/access/api', auth: 'required', handler }),
        // 工作台实时流桥(T15;38 号 O-5/G2-C4,路径唯一事实源 = tenant.ts
        // WORKBENCH_STREAM_ENDPOINT 守卫清单登记行):GET + 登录会话守卫,数据面 =
        // eterna-workbench live hub(tasks DomainEvents,反射键 eternaWorkbenchStream)。
        // 铁律 T2 路由面独占——workbench/tasks 不得自注册,登记面只在 access。
        ctx.webServer.register({ kind: 'exact', path: WORKBENCH_STREAM_ENDPOINT, auth: 'required', handler: createStreamBridgeHandler({ store, session, reflect: ctx.reflect, audit, isAccountQuarantined: isQuarantined, accessDir: dir }) }),
        // 工作区文件上传(77 号 §4.6):精确路由绕开 createNodeHandler 的 2 MiB collectBody 上限;
        // 独立流式 multipart 解析 + 独立限流窗口,鉴权/归属/targetDir/文件名校验后锁内原子落盘。
        ctx.webServer.register({ kind: 'exact', path: '/access/api/workspace-files/upload', auth: 'required', handler: createWorkspaceFileUploadHandler(deps) }),
        ctx.webServer.tapIndex(html => injectBadge(html)),
      ]
      // 临时止血(设计文档 85):暂停网页终端——终端相关工具一律在 pre-execute 拒绝
      // (先于 installToolClamp 安装,保证 terminal_open 也返回「终端暂时停用」)。
      if (activeLockdown !== undefined) {
        const onPauseFn = (ctx as unknown as {
          on: (event: string, listener: unknown) => () => void
        }).on
        disposers.push(installTerminalToolPause(onPauseFn, (tool: string) => {
          audit({ kind: 'access.terminal.paused', ok: false, detail: { tool } })
        }))
      }
      disposers.push(offCompanionIdentity)
      ensureCompanionWrap()
      disposers.push(offApprovalAnswerer)
      disposers.push(offQuestionAnswerer)
      disposers.push(offThinkingAuto)
      disposers.push(offSubagentStart)
      // WP3.2/D13(2026-12-17):会话检索/读面的账号作用域。UI 搜索(`/api/session/
      // search` 守卫)与会话内工具(`session_search` 等五工具)都经宿主 sessionQuery;
      // 本监听按调用 agent 会话的归属账本(含子代理父链)注入 AsyncLocalStorage
      // 作用域,包装层据此强制按归属集合过滤。必须 {global:true}(同 mcp-personal)。
      disposers.push(ctx.on('tools/execute', async (exec, next) => {
        const sessionId = exec.agent?.session.id
        return runWithCallerSession(typeof sessionId === 'string' ? sessionId : undefined, () => {
          const ownerId = typeof sessionId === 'string' ? store.sessionOwner(sessionId) : undefined
          if (ownerId === undefined) return next()
          return runWithSessionSearchUser(ownerId, () => next())
        })
      }, { global: true }))
      // ── T6 自研安装工具(2026-11-18):install_personal_plugin。注册走 apply 直注
      // (glue knowledge/memory 先例;inject ['tools'] 使 ctx.tools 就绪),失败只降级
      // (审计+日志,不炸装配);装载器 disposer 随插件卸载(全部 mount 子树回收)。
      try {
        const toolDeps = {
          tenantDeps: { store, session, reflect: ctx.reflect, tenantRoot, audit, isAccountQuarantined: isQuarantined, accessDir: dir },
          loader: pluginLoader,
        }
        disposers.push(ctx.tools.register(defineInstallPersonalPluginTool(toolDeps)))
        // 一键发布(2026-11-19):submit_plugin_to_market——个人插件 → eterna-plugins
        // 分支 commit + PR(main 分支保护,永不直推);凭据走 ETERNA_MARKET_GITHUB_TOKEN
        // (.env/compose 注入,不入被跟踪文件)。失败只降级(审计+日志,不炸装配)。
        disposers.push(ctx.tools.register(defineSubmitPluginToMarketTool({ tenantDeps: toolDeps.tenantDeps })))
      } catch (error) {
        audit({ kind: 'access.tenant', detail: { action: 'install-tool.register.failed', error: error instanceof Error ? error.message : String(error) } })
      }
      disposers.push(() => { pluginLoader.dispose() })
      ensureBootScan()
      // 索引页登录跳转门禁(rc.2 适配):不再有 connection.authorizeIndex 可包,
      // 改挂 webserver/request 瀑布 + connection.admit:未认证索引请求(401)改写为
      // 302 /login;`/?token=` 官方兑换、403/503 与已认证请求原样下放。
      let loginGateDispose: (() => void) | undefined
      if (typeof ctx.connection.admit === 'function') {
        loginGateDispose = installLoginGate({
          onRequest: listener => (ctx as unknown as WebserverRequestHost).on('webserver/request', listener),
          admit: (request) => {
            const current = ctx.connection.admit
            if (current === undefined) throw new Error('connection.admit unavailable')
            return current.call(ctx.connection, request)
          },
          // WP3.1:索引页还要求有效产品会话(eterna_session 签名 + pwv + 用户存在 + 账号策略);
          // 官方 dsh-auth 单独有效(登出残留/直接入口)时回 /login 登录产品账号。
          hasProductSession: request => (
            sessionAccountUser(session, store, request.headers.cookie, isQuarantined) !== undefined
          ),
        })
      }
      if (loginGateDispose !== undefined) disposers.push(loginGateDispose)
      audit({ kind: 'access.login.gate', detail: { installed: loginGateDispose !== undefined } })
      // channels webhook 公共面(39 号 E8;铁律 T2 路由面独占,24a 裁决口径):外部渠道
      // 入站 webhook 与邮件审批令牌是服务器到服务器的公共面(无浏览器 cookie,自带
      // HMAC/单次令牌 fail-closed 鉴权),路由面归本插件登记,数据面归 channels 网关
      // (逐请求 reflect 机会读,卸载即 503)。语义与失败兜底见 channels-webhook.ts 头注。
      disposers.push(registerChannelsWebhook(ctx.webServer, ctx.reflect))
      // Phase 2 租户面(T2.2/T2.5):存量 workspace 划归首个 admin
      adoptLegacyWorkspaces(store, tenantRoot)
      // P1-T2(2026-11-11):mux 流租户隔离——principal 换血 + registerPolicy。
      // 连接服务经 ctx.connection 属性直取(inject 面,apply 时即得);remoteAccess 只经
      // reflect 可得且可能晚挂载。T6.1(2026-11-19)后 admit 包装(含市场面 admin 门)
      // 不再等 remoteAccess:**apply 即装**,无「首次请求前无门」窗口;策略面缺席时
      // mux 换血暂缺,由守卫请求重试 retryPolicy 补注册。审计记录首装与补注册两次事实。
      let muxInstall: MuxIsolationInstall | undefined
      let muxAuditDone = false
      const ensureMux = (): void => {
        if (muxInstall !== undefined) {
          // 服务晚挂载补注册(幂等);生效瞬间补审计,便于线上确认换血时点。
          if (!muxInstall.muxActive && muxInstall.retryPolicy()) {
            audit({ kind: 'access.mux.install', detail: { installed: true, policyLate: true, muxActive: true } })
          }
          return
        }
        // 连接服务经 ctx.connection 属性直取(cordis provide 面;reflect 键 'client-connection'
        // 实测不可得——2026-11-11 容器探针);remoteAccess 经 reflect 可得(探针实证),
        // 但可能晚挂载——传解析器让 retryPolicy 每次现查(T6.1 首装时它常缺席)。
        const connService = ctx.connection as unknown
        const accessService = ctx.reflect.get('remoteAccess', false)
        muxInstall = installMuxIsolation(
          { store, session, tenantRoot, isAccountQuarantined: accountQuarantined, audit,
            clearCookieHeader: () => session.clearCookieHeader() },
          connService as never,
          () => ctx.reflect.get('remoteAccess', false) as never,
        )
        if (muxInstall !== undefined) disposers.push(muxInstall.dispose)
        if (muxInstall !== undefined && typeof muxInstall.authorize === 'function') {
          // rc.2 路由/WS 升级准入经 webserver/authorize 直接签发官方 Peer,不走
          // connection.admit;以 prepend 先挂产品桥(内部先调原 admit 做官方来源信任
          // 与凭据认证,再按产品会话/角色换血或收口)。非管理路径/anonymous 返回
          // undefined 交上游监听器原样处理。
          const onAuthorize = (ctx as unknown as {
            on?: (
              event: string,
              listener: (request: unknown, policy?: unknown) => unknown,
              options?: { prepend?: boolean },
            ) => (() => void) | undefined
          }).on
          if (typeof onAuthorize === 'function') {
            try {
              const disposeAuthorize = onAuthorize.call(
                ctx,
                'webserver/authorize',
                (request, policy) => muxInstall?.authorize(request, policy),
                { prepend: true },
              )
              if (typeof disposeAuthorize === 'function') disposers.push(disposeAuthorize)
            } catch (error) {
              audit({
                kind: 'access.mux.install',
                detail: {
                  installed: true,
                  authorizeHook: false,
                  error: error instanceof Error ? error.message : String(error),
                },
              })
            }
          }
        }
        if (!muxAuditDone) {
          muxAuditDone = true
          audit({
            kind: 'access.mux.install',
            detail: {
              installed: muxInstall !== undefined,
              muxActive: muxInstall?.muxActive === true,
              probe: {
                connection: typeof connService,
                remoteAccess: typeof accessService,
                workspaceController: typeof ctx.reflect.get('workspaceController', false),
              },
            },
          })
        }
      }
      ensureMux()
      // ── 账本变更 → 访问快照推流(2026-12-04)────────────────────────────────
      // 上游客户端只在 remoteAccess/follow 流**开头**收一次 baseline,之后只靠
      // 服务端 invalidate() 推 upsert/remove 增量(api-remote-access
      // src/index.ts:170-181:「业务包须在每次授权、撤销、模式变更时调用」)。
      // 本包此前一次都没调 ⇒ 会话/工作区入账后客户端仍持旧快照,新会话在该快照
      // 里没有任何 session 绑定;而 useAccess 实为
      // `ctx.remoteAccess.source('session', <id>, <action>)`,资源缺失即 false ⇒
      // 新会话上 fileUploads/upload、session/prompt、session/cancel 一组门全拒
      // (附件按钮、「+」菜单文件项、整页拖拽、发送/停止同源),刷新重取 baseline
      // 才恢复。对照实验:无修复 access 流帧数 1→1 且新会话不在快照;有修复 1→3。
      // 这里把 store 的账本写入(recordSession/recordWorkspace/
      // recordChildSession)转成按 principal 的 invalidate:绑定下一次判定生效
      // 的同时,把增量推给该用户已打开的页面。按 principal 精确失效,不扰他人。
      disposers.push(store.onLedgerChange((change) => {
        const remoteAccess = ctx.reflect.get('remoteAccess', false) as
          { invalidate?: (principal?: unknown) => void } | undefined
        if (typeof remoteAccess?.invalidate !== 'function') return
        remoteAccess.invalidate({ kind: 'eterna-user', userId: change.userId })
      }))
      // ── B16 chat-import 租户桥(2026-11-20,T30;47 §2.11/B16 · 50 §3.6/§5.3 · 54 §4.6;
      //    WP1.7 rc.2 对齐)──
      // 上游 POST /api/deepseek-chat-import/archive 只有 owner 检查(unary HTTP 恒 owner
      // Peer = 对本品登录用户等于没有租户校验),且导入直写 sessionPersistence 绕过
      // recordSession。本门挂上游声明过的 connection/request waterfall(prepend:
      // 先于其它监听器),请求级 401/400/403 + 响应体经 pass-through TransformStream
      // 逐行取 outcome.value.sessionIds 幂等记账 + 终态按 workspace 会话清单对账。
      // rc.2 新增 POST /api/deepseek-chat-import/account(JSON body 取 workspaceId):
      // deepseek-account 已按 D7 禁用;本门显式拒绝该路径(未登录 401、已登录 403
      // account-disabled),即使未来启用账号服务也不会裸露无租户门的导入入口。
      // 不改 mux.ts(admit 包装属 W0 车道)、不碰上游源码、不 import 上游类型。
      const chatImportDispose = installChatImportGate({
        store,
        session,
        isAccountQuarantined: isQuarantined,
        accessDir: dir,
        workspaceSessionIds: (workspaceId: string) => workspaceSessionIdsOf(ctx.reflect, workspaceId),
        audit,
      }, ctx as unknown as ChatImportEventHost)
      if (chatImportDispose !== undefined) disposers.push(chatImportDispose)
      audit({ kind: 'access.chatImport', detail: { action: 'gate.install', installed: chatImportDispose !== undefined } })
      // ── B-1:present.open / changes.open 调用方身份注入门 ─────────────────────
      // 这两条 owner-Peer 精确 fetch 路由的上游 handler 用插件 ctx 调宿主服务(无
      // invocation);本门在 connection/request(prepend)校验产品 cookie/隔离状态/会话
      // 归属后以 ALS 注入调用方,宿主包装据此 fail-closed 判定并审计。
      const hostCallGateDispose = installHostCallGate({
        store,
        session,
        isAccountQuarantined: accountQuarantined,
        audit,
      }, ctx as unknown as HostCallEventHost)
      if (hostCallGateDispose !== undefined) disposers.push(hostCallGateDispose)
      audit({ kind: 'access.host-call.gate', detail: { installed: hostCallGateDispose !== undefined } })
      // P1-T3(2026-11-11):沙箱写边界钉死=账号目录 + 工具参数逃逸钳制。
      // pre-execute 监听可即时挂(ctx.on 全局事件总线,沿 glue governance-plugin 挂法);
      // sandboxPolicy.resolve wrap 惰性(服务挂载时点,同 ensureMux)。
      // 【单一注册纪律】registerTenantGuards 只允许一次调用(重复注册路由抛错,
      // 曾致 apply 中断、惰性安装永不生效——2026-11-11 容器实抓,已合并)。
      const sandboxDeps = {
        sessionOwner: (id: string) => store.sessionOwner(id),
        accountOf: (id: number) => store.getUserById(id)?.account,
        tenantRoot,
        // 相对路径基准(设计文档 85 / 83 §10.11.3):优先 workingDirectory 服务的 projection
        // (工具自身用 ensure 解析同源),服务缺席时退回 session.header.cwd;都取不到 →
        // sandbox.ts 拒绝相对路径。
        sessionCwd: (exec: ToolExecLike): string | undefined => {
          const session = exec.agent?.session
          if (session === undefined) return undefined
          try {
            const wd = ctx.reflect.get('workingDirectory', false) as
              | { get?: (target: unknown) => unknown }
              | undefined
            if (typeof wd?.get === 'function') {
              const dir = wd.get(session)
              if (typeof dir === 'string' && dir !== '') return dir
            }
          } catch {
            // 服务未就绪/会话形态不匹配:回退 header.cwd
          }
          const cwd = session.header?.cwd
          return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
        },
      }
      // 会话附件落盘工作区(79/80 号):上传成功后把文件/图片副本保存到会话工作目录
      // <cwd>/attachments/<内容哈希前 12 位>/<原文件名>,并注册 systemPrompt 说明段。
      // fileUploads 可能晚于本插件挂载,走 inject 子 fiber 等它就绪;失败只告警不阻断上传。
      const attachmentDeps = {
        tenantRoot,
        sessionOwner: (id: string) => store.sessionOwner(id),
        accountOf: (id: number) => store.getUserById(id)?.account,
        audit: (event: AccessAuditEvent) => { audit(event) },
      }
      if (attachmentConfig.enabled) {
        const install = installAttachmentWorkspace(ctx, attachmentDeps)
        disposers.push(() => { install.dispose() })
      }
      const tenantAudit = (detail: Record<string, unknown>): void => { audit({ kind: 'access.sandbox.clamp', detail }) }
      disposers.push(() => {
        attachmentWrapManager.dispose()
        sessionScopeManager.dispose()
      })
      ensureAttachmentWraps()
      // 81/82 附件隔离监听先于 installToolClamp 注册(只处理库内路径;83 的钳制由
      // 后合入方衔接 attachmentPathDecision,81 不依赖钳制是否存在)。
      if (typeof (ctx as unknown as { on?: unknown }).on === 'function') {
        const onFn = (ctx as unknown as { on: (event: string, listener: unknown) => () => void }).on
        disposers.push(installAttachmentToolGuard(makeAttachmentDeps(), onFn, attachmentAudit))
        disposers.push(installToolClamp(sandboxDeps, onFn, tenantAudit))
        audit({ kind: 'access.sandbox.install', detail: { toolClamp: true } })
      }
      const identityForSubprocess = createIdentityResolver({
        ensureOsIdentity: userId => ensureOsIdentity(userId),
        cache: identityCache,
        isQuarantined,
        audit,
      })
      const ensureSandboxBase = createEnsureSandbox({
        reflect: ctx.reflect,
        tenantRoot,
        sandboxDeps,
        identityOf: identityForSubprocess,
        resolveAccountForPath: createAccountPathResolver({
          tenantRoot,
          listUsers: () => store.listUsers(),
          identityOf: identityForSubprocess,
          isQuarantined,
        }),
        policy: () => ctx.reflect.get('sandboxPolicy', false),
        addDisposer: (dispose) => { disposers.push(dispose) },
        audit,
      })
      // P0-1（开发 84 §2.4）：fs 写后权限/属主归一化包装（ctx.fs 主路径 + tools/execute 退路）。
      // M-1：apply 即幂等安装（不再等首个 HTTP 请求）；安装失败可重试（不在 try 前置 done），
      // ctx.fs 晚注册时经 inject 重新安装把 tools/execute 退路升级为主路径。
      // M-2/m-7：identityForPath 用规范 tenantRoot 映射账号并回传完整 {uid,gid}。
      // M-3：记录被包装的 fs 实例；实例被替换/热重载时先释放旧包装，再对新实例重装。
      let fsPermissionsDispose: FsPermissionsDisposer | undefined
      let fsPermissionsMode: 'fs' | 'tools' | undefined
      let fsPermissionsInstance: object | undefined
      let fsPermissionsDegradedLogged = false
      const releaseFsPermissions = (): void => {
        const dispose = fsPermissionsDispose
        fsPermissionsDispose = undefined
        fsPermissionsMode = undefined
        fsPermissionsInstance = undefined
        if (dispose !== undefined) {
          try { dispose() } catch { /* 幂等清理 */ }
        }
      }
      const ensureFsPermissions = (): void => {
        if (isDegradedMode(process.env)) {
          // m-1：降级模式未安装包装，不写 installed 审计（避免误导为已生效）。
          if (!fsPermissionsDegradedLogged) {
            fsPermissionsDegradedLogged = true
            console.warn('[eterna-access] 隔离降级模式：未安装工作区权限归一包装')
          }
          return
        }
        const rawFs = ctx.reflect.get('fs', false)
        const fsCandidate = serviceInstanceOf(rawFs)
        const previousMode = fsPermissionsMode
        const previousInstance = fsPermissionsInstance
        if (fsPermissionsMode === 'fs') {
          // 同一 fs 实例仍有效：幂等返回；实例替换/服务消失时释放旧包装后重装。
          if (fsCandidate !== undefined && fsCandidate === fsPermissionsInstance) return
          releaseFsPermissions()
        } else if (fsPermissionsMode === 'tools') {
          // 已有 tools/execute 退路；仅当 fs 服务已出现才重试升级，避免重复注册监听。
          if (fsCandidate === undefined) return
        }
        try {
          const fsDispose = installFsPermissions(ctx, {
            tenantRoot,
            identityForPath: (absPath: string): { uid: number; gid: number } | undefined => {
              if (isDegradedMode(process.env)) return undefined
              const resolved = resolveTenantPath(absPath, tenantRoot)
              if (resolved === undefined) return undefined
              const userId = store.userIdByAccount(resolved.account)
              if (userId === undefined) return undefined
              const identity = identityForSubprocess(userId, resolved.account)
              return identity === undefined ? undefined : { uid: identity.uid, gid: identity.gid }
            },
            onUidFailure: ({ path, account, reason }) => {
              audit({
                kind: 'access.isolation.fsPermissions',
                ...(account !== undefined ? { account } : {}),
                ok: false,
                detail: { action: 'uid-resolve', path, reason },
              })
            },
            log: (message: string) => { console.warn(`[eterna-access] ${message}`) },
          })
          if (fsDispose === undefined) return
          const mode = fsDispose.mode ?? 'fs'
          if (mode === 'tools' && fsPermissionsMode === 'tools' && fsPermissionsDispose !== undefined) {
            // 重复的退路安装（fs 服务存在但无可包装写入方法）：保留旧监听，丢弃新监听。
            try { fsDispose() } catch { /* 幂等清理 */ }
            return
          }
          if (fsPermissionsMode !== undefined && fsPermissionsDispose !== undefined) {
            // 升级（tools → fs）或替换（fs 实例变更）：先恢复旧包装再登记新包装。
            releaseFsPermissions()
          }
          fsPermissionsDispose = fsDispose
          fsPermissionsMode = mode
          fsPermissionsInstance = mode === 'fs' ? fsCandidate : undefined
          disposers.push(fsDispose)
          if (previousMode === 'fs' && mode === 'fs' && previousInstance !== undefined && previousInstance !== fsCandidate) {
            // M-3：fs 实例替换后的重装单独记录（不计入 installed 审计，保持每个生效模式仅一条 installed 审计）。
            audit({ kind: 'access.isolation.fsPermissions', detail: { action: 'reinstall', mode } })
          } else {
            audit({
              kind: 'access.isolation.fsPermissions',
              detail: { installed: true, mode },
            })
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          console.error('[eterna-access] fs-permissions-wrap 安装失败：', message)
          audit({ kind: 'access.isolation.fsPermissions', ok: false, detail: { action: 'install', error: message } })
        }
      }
      const ensureSandbox = (): void => {
        ensureSandboxBase()
        ensureFsPermissions()
      }
      // P1-T4(2026-11-11):终端租户隔离(入口校验,实例级 wrap)。
      // rc.5(2026-11-20 TERM-006):PTY 沙箱不再本地包装——上游 terminal-bash
      // 已用真实 session 解析策略并在 spawnArgv 内 confine(见 terminal.ts 末注)。
      // 2026-12-30(设计文档 85 / PR #261 评审 B5):临时止血措施开启时 paused=true 让
      // 10 个终端方法统一抛「终端暂时停用」。守卫按服务实例幂等(WeakMap:同一实例
      // 跳过,新实例重新包装),inject 回调返回清理函数(恢复原方法、从 disposers 移除、
      // 复位记录、审计 uninstall);ensureTerminal 与 inject 共用同一实现。
      const terminalGuards = createTerminalGuardRegistry({
        installTenant: (terminalSvc, options) =>
          installTerminalTenant(sandboxDeps, terminalSvc as never, options),
        audit,
        disposers,
        paused: activeLockdown !== undefined,
      })
      const ensureTerminal = (): void => {
        terminalGuards.installOn(rawServiceOf(ctx.reflect.get('terminalController', false)))
      }
      ensureTerminal()
      ctx.inject(['terminalController'], (inner: Context) => {
        const cleanup = terminalGuards.installOn(rawServiceOf(inner.reflect.get('terminalController', false)))
        return cleanup === undefined ? undefined : () => { cleanup() }
      })
      // M-1：无 HTTP 请求的启动路径（tasks pending assignment 恢复、channels webhook、
      // presence 冷恢复等）也必须已装沙箱与写后归一，不能等首个守卫请求惰性触发。
      ensureSandbox()
      // 上游服务可能晚于 access 注册，或热重载/配置更新产生新实例（impl.uid 变化会重跑回调）：
      // 逐服务独立 inject，就绪/替换时经 ensureSandbox 重试并按实例重装（M-1/M-3/M-4）。
      ctx.inject(['sandboxPolicy'], () => { ensureSandbox() })
      ctx.inject(['subprocess'], () => { ensureSandbox() })
      ctx.inject(['sandbox'], () => { ensureSandbox() })
      ctx.inject(['fs'], () => { ensureSandbox() })
      if (typeof storeProvide === 'function') {
        disposers.push(storeProvide.call(ctx, 'eternaAccessStore', {
          sessionOwner: (id: string) => store.sessionOwner(id),
          sessionsOfOwner: (id: number) => store.sessionsOfOwner(id),
          workspaceOwner: (id: string) => store.workspaceOwner(id),
          workspacesOfOwner: (id: number) => store.workspacesOfOwner(id),
          getUserById: (id: number) => store.getUserById(id),
          // A2(2026-11-19):归属登记写面 + realm→账号映射面(glue 桥登记 orchestrator
          // 主会话归属用;upsert 语义幂等,见 store.recordSession)。
          recordSession: (sessionId: string, ownerId: number, workspaceId: string | null): void => {
            store.recordSession(sessionId, ownerId, workspaceId)
          },
          userIdByAccount: (account: string) => store.userIdByAccount(account),
          // A3(2026-11-30):站内通知窄写面——任务看板的到期/逾期提醒落在这里
          // (通知中心在设置分区,产品不新建第二套 toast/通知系统)。
          notify: (userId: number, kind: string, message: string): void => {
            store.notificationInsert(userId, kind, message)
          },
        }))
      }
      // 历史首屏窗口钳制(2026-11-24):上游客户端把每次历史请求写死在 500 条消息 /
      // 至少 2 个 turn,长会话首屏一次取回近乎整份日志(生产实测最坏 14.22 MB),
      // 前端长时间停在「载入历史…」且「加载更早」永不出现。这里在 Host 侧把
      // events/page/follow 的入参预算收到 30 条(只降不升、轮次跳转页放行),详见
      // history-window.ts 头注。sessionController 可能晚于本插件挂载,故走 inject
      // 子 fiber 等它就绪(brand 的 webServer 同款姿势)。
      const historyPageMessages = resolvedPageMessages(process.env.ETERNA_HISTORY_PAGE_MESSAGES)
      ctx.inject(['sessionController'], (inner: Context) => {
        // reflect.get 是 any 面(on-demand 服务读取口径同 tenant.ts 的 serviceOf)。
        const controller: unknown = inner.reflect.get('sessionController', false)
        // 81/82:sessionController.prompt 包装设置 promptSession ALS(admitPromptContent
        // 内嵌 base64 的 saveFile/saveImages 归属记录;不可包装时降级跳过)。
        ensureAttachmentWraps()
        const install = installHistoryWindowClamp(
          controller as ClampableService | undefined,
          historyPageMessages,
        )
        if (install === undefined) {
          audit({
            kind: 'access.history.window',
            ok: false,
            detail: { reason: 'sessionController 形态不匹配(上游漂移?)' },
          })
          return
        }
        disposers.push(install.dispose)
        audit({
          kind: 'access.history.window',
          ok: true,
          detail: { clamped: install.clamped, pageMessages: historyPageMessages },
        })
      })
      // WP3.2/D13:会话查询服务实例级账号作用域包装(先于守卫/工具调用的就绪时机;
      // sessionQuery 可能晚于本插件挂载,走 inject 子 fiber)。包装缺席/漂移只审计
      // 不炸 boot;搜索入口在包装层 fail-closed,未包装时由守卫响应裁剪兜底。
      ctx.inject(['sessionQuery'], (inner: Context) => {
        const query: unknown = inner.reflect.get('sessionQuery', false)
        const install = installSessionQueryScope(
          query as ScopedSessionQueryService | undefined,
          { sessionIdsAccessibleBy: (ownerId: number) => store.sessionIdsAccessibleBy(ownerId) },
        )
        if (install === undefined) {
          audit({
            kind: 'access.sessionQuery.scope',
            ok: false,
            detail: { reason: 'sessionQuery 形态不匹配(上游漂移?)' },
          })
          return
        }
        disposers.push(install.dispose)
        audit({ kind: 'access.sessionQuery.scope', ok: true, detail: { wrapped: install.wrapped } })
      })
      // 81/82:attachments / fileUploads / 宿主服务惰性就绪即包装(归属记录/句柄隐藏/B-1)。
      // 各服务分注入:任一缺失不阻塞其余;实例更换由 manager 在下次 sync(含 onRequest)重装。
      ctx.inject(['attachments'], () => { ensureAttachmentWraps() })
      ctx.inject(['fileUploads'], () => { ensureAttachmentWraps() })
      ctx.inject(['workspaceFiles'], () => { ensureAttachmentWraps() })
      ctx.inject(['officeKit'], () => { ensureAttachmentWraps() })
      ctx.inject(['desktopFiles'], () => { ensureAttachmentWraps() })
      // M-2:commands.execute / subagents.prompt 内嵌 base64 附件归属记录(按会话 id 作用域包装)。
      ctx.inject(['commands'], () => { ensureAttachmentWraps() })
      ctx.inject(['subagents'], () => { ensureAttachmentWraps() })
      disposers.push(registerTenantGuards({
        store,
        session,
        reflect: ctx.reflect,
        tenantRoot,
        audit,
        isAccountQuarantined: isQuarantined,
        accessDir: dir,
        ensureMux: () => { ensureMux(); ensureSandbox(); ensureTerminal(); ensureAttachmentWraps() },
        pluginLoader,
        // 个人 MCP:会话归属行写入后补挂(见 runtime agentsOf 注)。
        ensurePersonalMcp: (sessionId: string) => mcpRuntime.mountSession(sessionId),
        attachmentIsolation: {
          guardAttachmentRpc: attachmentConfig.enabled ? attachmentConfig.guardAttachmentRpc : false,
          unknownOwner: attachmentConfig.unknownOwner,
        },
      }, ctx.connection))
      // 注：原 `/api/eterna/attachmentPath`（产品自研附件卡预览一跳）已随 WP2.2 D8
      // 收敛移除；附件上传/草稿/图片预览全走上游 file-upload/ui-attachment。
      // ── 租户产物服务(2026-11-30):domain-expert 等 Tier1 插件经进程内服务面消费
      // 「会话 → 用户根/插件根 / 安装个人插件 / 我的插件列表」,不 import access 内部
      // 模块(铁律 T2 的服务面口径;presence 的 eternaPresence 同款)。
      try {
        const disposeArtifacts = ctx.provide('eternaTenantArtifacts', createTenantArtifacts({
          tenantDeps: {
            store,
            session,
            reflect: ctx.reflect,
            tenantRoot,
            audit,
            isAccountQuarantined: accountQuarantined,
            pluginLoader,
            ensurePersonalMcp: (sessionId: string) => mcpRuntime.mountSession(sessionId),
          },
          loader: pluginLoader,
          audit,
        }))
        if (typeof disposeArtifacts === 'function') disposers.push(disposeArtifacts)
      } catch (error) {
        audit({
          kind: 'access.tenant',
          detail: { action: 'artifacts.provide.failed', error: error instanceof Error ? error.message : String(error) },
        })
      }
      // ── 账号目录服务(60 号 WP8,2026-12-01):tasks 多账号形态的账号真值来源。
      // tasks 侧经反射键 `eternaAccounts` 读取(session/account-directory.ts):在位时
      // 自动切多账号;缺席且无固定 realm 时 tasks 保持未装配(fail-closed,health 暴露,
      // 等待该服务);仅显式配置固定 realm/sessionHost 才走单账号。
      try {
        const disposeAccounts = ctx.provide('eternaAccounts', createAccountDirectory({
          store, tenantRoot, isAccountQuarantined: accountQuarantined,
        }))
        if (typeof disposeAccounts === 'function') disposers.push(disposeAccounts)
      } catch (error) {
        audit({
          kind: 'access.tenant',
          detail: { action: 'accounts.provide.failed', error: error instanceof Error ? error.message : String(error) },
        })
      }
      // ── 个人预设租户守卫(2026-11-30):上游 agentPresets 的 roster 是全局的,
      // 个人包注册的 user:<userId>:<slug> 必须在这里过滤/拒选/拒读(见 preset-guard.ts)。
      // agentPresets 就绪后再跑一次 bootScan(声明 dsh.presets 的包需要它)。
      ctx.inject(['agentPresets'], (inner) => {
        const face: unknown = inner.reflect.get('agentPresets', false)
        disposers.push(installPresetGuard(face, {
          sessionOwnerOf: (id: string) => store.sessionOwner(id),
          // 受管产品预设(领域专家开发助手、文生图、视频生成)在恒灵插件页签被停用/删除
          // → 预设取消:roster 隐藏 + select/mount 回退部署默认,存量会话恢复切标准模式。
          presetUnavailable: (presetId: string) => managedPresetUnavailable(presetId, store),
          audit,
        }))
        // 注册表后到:重跑 bootScan,补挂声明 dsh.presets 的包(首次扫描时可能因
        // 注册表缺席被记为失败;bootScanStarted 一次性闸门必须在这里复位)。
        bootScanStarted = false
        ensureBootScan()
      })
      // ── B14 个人 MCP 五端点(2026-11-20,T26/T27 接线;54 §13.4 第 4 条):
      // 与租户守卫同一登录门/信封/401 帧(installMcpPersonalFetchRoutes 内部实现,
      // 不 import tenant.ts——tenant 属 T25 车道)。serverName 保留面取当前工具名
      // 的 mcp__<server>__ 前缀,防与全局/插件 MCP 撞名。
      const reservedServerNames = (): readonly string[] => {
        try {
          const tools = (ctx as unknown as {
            readonly tools?: { getAll?: (scope?: unknown) => readonly { readonly name?: unknown }[] }
          }).tools
          const names = new Set<string>()
          for (const definition of tools?.getAll?.() ?? []) {
            if (typeof definition.name !== 'string') continue
            const match = /^mcp__([A-Za-z0-9_-]+)__/.exec(definition.name)
            if (match?.[1] !== undefined) names.add(match[1])
          }
          return [...names]
        } catch {
          return []
        }
      }
      disposers.push(installMcpPersonalFetchRoutes({
        store,
        session,
        audit,
        isAccountQuarantined: isQuarantined,
        accessDir: dir,
        config: mcpPersonalConfig,
        masterKey: mcpMasterKey,
        runtime: mcpRuntime,
        reservedServerNames,
        probe: createMcpClientProbe(ctx, { timeoutMs: MCP_PERSONAL_PROBE_TIMEOUT_MS }),
        // 与 runtime 同口径:stdio probe 也落在该用户根,不跑宿主 cwd(经白名单校验)。
        cwdOf: personalMcpCwdOf,
      }, {
        fetch: ctx.connection.fetch,
        onRequest: () => { ensureMux(); ensureSandbox(); ensureTerminal(); ensureAttachmentWraps() },
      }))
      // ── Skill 七端点(2026-11-26):个人+共享管理;同登录门/信封/401 帧,
      // 前缀 /api/skills-manage(不遮蔽上游 session 级 skills/list Remote)。
      disposers.push(installSkillsFetchRoutes({
        skills: skillStore,
        session,
        audit,
        isAccountQuarantined: isQuarantined,
        accessDir: dir,
        runtime: skillsRuntime,
        userOf: (userId: number) => {
          const user = store.getUserById(userId)
          return user === undefined ? undefined : { account: user.account, role: user.role }
        },
        passwordVersionOf: (userId: number) => store.getPasswordVersion(userId),
        market: skillMarket,
      }, {
        fetch: ctx.connection.fetch,
        onRequest: () => { ensureMux(); ensureSandbox(); ensureTerminal(); ensureAttachmentWraps() },
      }))
      return () => {
        // 拷贝后迭代:terminal 守卫 cleanup 会把自己的条目从 disposers 移除(B5),
        // 直接迭代原数组会跳项。
        for (const dispose of [...disposers]) dispose()
        store.close()
      }
    },
  }
}

/** 角标注入:replace 用函数形式避免 $ 逃逸;无 </body> 时尾部追加(纯变换,幂等无副作用)。 */
export function injectBadge(html: string): string {
  const tag = `<script>${BADGE_SCRIPT}</script>`
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, () => `${tag}</body>`)
  return html + tag
}

/**
 * 登录开通(问题4):用户名下零工作区时,在 workspaces/<account> 建根工作区并记账;
 * 首开再补一个空会话,让客户端首屏自动落座自己的工作区(否则自动引导会挑中
 * 其他用户的活跃工作区,点开即被守卫拒绝)。失败只落容器日志+审计,不阻断登录。
 */
export async function provisionTenantWorkspace(
  deps: {
    readonly store: UserStore
    readonly reflect: AuditReflect
    readonly tenantRoot: string
    audit(event: AccessAuditEvent): void
    readonly ensurePersonalMcp?: ((sessionId: string) => Promise<void>) | undefined
    readonly ensureOsIdentity?: ((user: { readonly id: number; readonly account: string }) =>
      | { uid: number; gid: number; osUser?: string }
      | undefined) | undefined
  },
  user: { readonly id: number; readonly account: string },
): Promise<void> {
  try {
    if (deps.store.ownsAnyWorkspace(user.id)) return
    let identity: { uid: number; gid: number } | undefined
    if (deps.ensureOsIdentity !== undefined) {
      try {
        const ensuredIdentity = deps.ensureOsIdentity(user)
        if (ensuredIdentity !== undefined) identity = { uid: ensuredIdentity.uid, gid: ensuredIdentity.gid }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[eterna-access] provision workspace os identity failed (${user.account}):`, error)
        deps.audit({ kind: 'access.tenant', account: user.account, ok: false, detail: { action: 'os.identity', error: message } })
      }
    }
    const ensured = await ensureTenantWorkspace(deps, user.id, user.account, identity)
    if (ensured === undefined) return
    const firstSessionId = ensured.created
      ? await ensureFirstSession(deps, user.id, ensured.workspaceId)
      : undefined
    deps.audit({
      kind: 'access.tenant',
      account: user.account,
      detail: { action: 'workspace.provision', ...ensured, firstSessionId },
    })
  } catch (error) {
    console.error('[eterna-access] provision workspace failed:', error)
    deps.audit({ kind: 'access.tenant', account: user.account, detail: { action: 'workspace.provision', error: error instanceof Error ? error.message : String(error) } })
  }
}

/** T2.5:存量 workspace(dsh storages/workspace.json)一次性划归首个 admin。 */
function adoptLegacyWorkspaces(store: UserStore, tenantRoot: string): void {
  try {
    // m-F:逐个扫描管理员,选中首个账号根合法的管理员;非法者仅记日志跳过,
    // 不再因首个 admin 非法而整体放弃存量划归。
    let admin: { id: number; account: string } | undefined
    let adminRoot: string | undefined
    for (const candidate of store.listUsers().filter(user => user.role === 'admin')) {
      try {
        adminRoot = validatedUserRoot(tenantRoot, candidate.account)
        admin = { id: candidate.id, account: candidate.account }
        break
      } catch (error) {
        if (!(error instanceof WorkspaceRootError)) throw error
        console.error(`[eterna-access] 存量工作区划归跳过非法管理员账号: account=${JSON.stringify(candidate.account)} reason=${error.message}`)
      }
    }
    if (admin === undefined || adminRoot === undefined) return
    const file = join(process.env.DSH_HOME ?? process.cwd(), 'storages', 'workspace.json')
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    const tables = (parsed as { tables?: { workspaces?: Record<string, { path?: string }> } }).tables
    // m-9:只有落在 admin 本人账号根内的存量路径才登记,避免把他人账号目录原样
    // 入账后经 /api/file 读取。
    const rows = Object.entries(tables?.workspaces ?? {})
      .filter(([, row]) => typeof row.path === 'string' && withinRoot(row.path, adminRoot))
      .map(([workspaceId, row]) => ({ workspaceId, path: row.path as string }))
    if (rows.length > 0) store.adoptOrphanWorkspaces(admin.id, rows)
  } catch {
    // workspace.json 不存在/不可读=无存量,静默
  }
}
