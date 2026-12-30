/**
 * T2 mux 流租户隔离(2026-11-11,统一方案 §6/P1-T2):principal 换血 + registerPolicy。
 *
 * 架构(源码考证见隔离计划 §7 T2/T0.2,全部 file:line 实核):
 * - 浏览器请求共享 owner Peer(client-connection lib/index.js:714),而 WS mux 通道
 *   (/api/remote.mux)完全绕过 eterna 守卫 → 会话/工作区列表元数据全局可见(R12)。
 * - 修法:对 mux 升级请求按 eterna_session 换血——wrap `admit`,mux 路径且 cookie 合法时
 *   返回 per-user Peer(principal={kind:'eterna-user',userId});其余路径(含全部 unary HTTP)
 *   维持 owner Peer + 守卫路由双保险(unary fetch 路由上游硬性要求 owner,
 *   client-connection lib/index.js:830)。
 * - TERM-004 终端一元门(2026-11-20 W5 门禁修复):`/api/terminal/*` 一元 RPC 同样换血
 *   per-user Peer——rc.5 网关对 owner principal 跳过 prepareInvocation 的 decide
 *   (dsh-api-gateway lib/index.js:1204),terminal 服务入口守卫因此拿不到身份,跨租户
 *   可读他人会话 cwd/shells。terminal 六方法的资源逐会话(agent lookup→session),故
 *   动作授在会话绑定(TERMINAL_UNARY_ACTIONS),他人会话由 decide 拒
 *   (remote-access/denied);策略面未就绪时 fail-closed 503,绝不退回 owner。
 * - T6.1 市场面收口(2026-11-19)→ T6.2 读放行/写 admin(2026-11-24):同一 admit 包装
 *   兼任市场路径门——插件市场 unary RPC 走 owner Peer、上游不认 eterna 角色,而装/卸/
 *   启停/索引源写入落**共享 profile**,影响全体用户。admit 是全部 `/api` 请求的请求级
 *   必经点(client-connection lib/index.js:1049 前缀路由 handler 首行),故在此 fail-closed
 *   收口:无 eterna 会话 401;admin 全量放行;非 admin 只放行读白名单
 *   (MARKET_MEMBER_METHODS + 两条 detail-file),写方法与宿主探测方法 403。
 * - 策略经 ctx.remoteAccess.registerPolicy('eterna-user', …):bindings 按归属账本
 *   (store.sessionOwner/workspaceOwner)返回资源绑定;此后流 open 越权抛 remote-access/denied、
 *   workspace/follow 列表按 allows() 逐项过滤(workspace-controller lib/index.js:965)全部
 *   由上游 decide 链自动生效。
 *
 * 绑定动作清单 = 上游全部 mode:'stream' 方法盘点(2026-11-11 typert.remote-client 全量扫描;
 *   2026-11-12 补 UI 门缺项——session/control 升 GLOBAL、会话级 unary 补 prompt/cancel/upload;
 *   2026-11-18 资源 kind 复核——动作按「网关解析出的资源 kind」归位,不再是按方法名一刀切 global):
 *   GLOBAL: workspace/follow · account/watch · account/watchExpiry · job/follow · session/control
 *           (open 时解析为 global 资源:无 lookup 参数、无 sessionId 参数、无对象参数带
 *           sessionId 字段;job/follow 的 sessionId 可选=双授,见 SESSION_STREAM_ACTIONS 注释)
 *   session 资源: session/follow · session/observeState · session/observeProjections ·
 *           session/observeEvent · session/control(双授) · terminal/attach · terminal/retain ·
 *           workspaceFiles/changes · job/list · job/follow(双授)
 *           ——2026-11-18「右侧文件面板 读取失败:remote access: workspaceFiles/changes:
 *           access denied (no-allow)」根因:上游自 0.2.2-rc.1 起这些流方法的资源解析即
 *           逐会话(dsh-api-gateway access.ts lookupResources:lookup 参数读 lookups.register
 *           的 resource kind;workspace-files lib/index.js:399 workspaceFileScope lookup
 *           resource:'session' · core/agent lib/index.js:452 agent lookup resource:'session';
 *           session-controller lib/index.js:3401 resolveSessionResource + :3801
 *           resources.register('session',{resolve}) 读 sessionId 参数/首对象参数的
 *           address.sessionId),decide 按 sameResource 严格匹配绑定(remote-access
 *           lib/index.js:338),global 绑定永不命中 → 恒 no-allow。T2 当年的
 *           「terminal 与 workspaceFiles 无 per-user 资源注册」盘点结论已过时。
 *           租户面同时收窄:旧 global 授予下任意登录用户可 attach/retain/watch 任意
 *           会话的终端与文件变更流(元数据越权),改会话绑定后仅本人会话可达。
 *   workspace 资源: workspace/follow(逐项可见性过滤用)
 *   session 事件: event:api-session/{status,added,removed,activity,error}(2026-11-13 补,
 *           逐会话资源判定零泄漏,停止按钮生命线 status 见 SESSION_EVENT_ACTIONS 处注释)
 *   global 事件: event:{llm/adapters-updated,llm/models-updated,settings/document-updated,
 *           credentials/reference-updated,credentials/record-updated}(2026-11-18 补,
 *           浏览器缓存失效信号,见 GLOBAL_EVENT_ACTIONS 处注释)
 * 防漂移:tests/mux-drift.spec.ts 断言本清单与上游 typert 流方法表差集=∅,且逐方法
 *   资源 kind(lookup/资源注册表推导)与归位清单一致——名称覆盖之外再锁 kind 归位。
 *   事件面两条互斥断言:会话事件必须带 resources={session}(逐租户过滤);
 *   全局事件必须不带 resources(不携带任何资源身份),且仅在 ACTION 清单内。
 */
import { isAbsolute, resolve } from 'node:path'
import { accountPolicyRejection, quarantineCheckerOf } from './account-auth.ts'
import { CHAT_IMPORT_ACCOUNT_PATH, CHAT_IMPORT_ARCHIVE_PATH } from './chat-import.ts'
import type { SessionService } from './session.ts'
import type { UserStore, UserRole } from './store.ts'
import { validatedUserRoot, WorkspaceRootError } from './tenant.ts'
import { withinRoot } from './within-root.ts'
import { validatedUserRoot, WorkspaceRootError } from './account-root.ts'

/** 换血后的 principal 形态(Typert PrincipalMap 合并声明;类型面,无运行时注册)。 */
export interface EternaUserPrincipal {
  readonly kind: 'eterna-user'
  readonly userId: number
}

/** mux 通道路径(=上游 REMOTE_STREAM_MUX_PATH,dsh-api-gateway lib/index.js:534)。 */
export const MUX_PATH = '/api/remote.mux'

/** 上游会话文件桥路径(rc.2 session-controller media-references:GET/HEAD
 *  `/api/file?path=<绝对路径>`;供 Markdown 图片与文档预览读取工作区文件)。
 *  上游按认证连接直读 ctx.fs 且不校验路径归属,故由本文件做租户归属守卫。 */
export const FILE_ROUTE_PATH = '/api/file'

/** 市场面路径前缀(请求级收口的**作用域**;读/写方法分类见
 *  MARKET_MEMBER_METHODS / MARKET_ADMIN_METHODS)。
 *
 *  T6.2(2026-11-24 用户裁定「任何角色都能进插件页、看到全部页签,只有『我的插件』
 *  可操作,其余只读」)把 T6.1 的整片 admin-only 改为**读放行 / 写 admin**:
 *  市场读方法对所有登录用户开放(页面能看到插件清单),写方法与宿主探测方法
 *  仍仅 admin。前端另加只读置灰(体验层),真正边界仍是本门。
 *
 *  为什么在市场 RPC 面做请求级门:市场写动作(安装/更新/卸载/启停/版本豁免/
 *  索引源写入)都落**共享 profile**(package.json + cordis.patch.yml + node_modules),
 *  影响全体用户;上游 unary 走 owner Peer(mux 策略只覆盖流通道),Web 面不认 eterna
 *  角色。admit 是 `/api` 全部请求的唯一必经点——前缀路由 handler 首行即
 *  `connection.admit(req)`,rejection 直接写 401/403(client-connection lib/index.js:1049),
 *  故收口于此,fail-closed。
 *
 *  路径形态(上游 0.2.2-rc.1 实核):
 *  - RPC 端点 = `/api/<method>`,方法名即路径段(endpointFromPath,lib/index.js:888):
 *    pluginManager/* 15 个方法与 pluginMarket/* 4 个方法由两份方法名清单分类覆盖;
 *  - detail-file fetch 路由 = `/api/plugin-manager/detail-file`(dsh-plugin-manager)与
 *    `/api/plugin-market/detail-file`(dsh-plugin-market lib/index.js:987)——二者经
 *    `/api` 前缀路由 admit 后才进 createSharedFetchHandler(lib/index.js:834),
 *    admit 拒绝即不触达;
 *  - 大小写敏感与上游端点匹配同口径(方法名 camelCase);`%2F` 等编码段过不了上游
 *    endpoint 校验(恒 404),无需本门额外解码。
 *
 *  豁免面:admin(role='admin')全量放行并走原 admit;非 admin 只放行读白名单
 *  (MARKET_MEMBER_METHODS + 两条 detail-file);安全操作(登录/守卫路由/我的插件
 *  /api/my-plugins/*)不在清单内,不受影响——个人插件面走 eterna 自己的守卫路由。 */
export const MARKET_SURFACE_PREFIXES: readonly string[] = [
  '/api/pluginManager/',
  '/api/pluginMarket/',
  '/api/plugin-manager/',
  '/api/plugin-market/',
]

/** 市场面路径前缀的**向后兼容别名**(T6.1 命名;语义已由 T6.2 更新为「市场面」)。 */
export const MARKET_ADMIN_PREFIXES: readonly string[] = MARKET_SURFACE_PREFIXES

/** 路径是否属市场面(前缀口径;query 串由调用方先剥离)。 */
export function isMarketPath(pathname: string): boolean {
  return MARKET_SURFACE_PREFIXES.some(prefix => pathname.startsWith(prefix))
}

/** `/api/<ns>/<method>` → `<ns>/<method>`;空方法名或含额外路径段 → undefined。
 *
 *  纪律:只认两段且**命名空间必须是 RPC 命名空间**(pluginManager / pluginMarket);
 *  `/api/pluginManager/listBundles` ✓;`/api/pluginManager/a/b` 与
 *  `/api/plugin-manager/detail-file`(kebab 命名空间的 fetch 路由,由
 *  MARKET_MEMBER_FETCH_PATHS 精确匹配)在本函数下均不产生方法名——否则
 *  `/api/plugin-manager/anything` 会被误当成方法而绕过 fail-closed 语义。 */
export function marketMethodOf(pathname: string): string | undefined {
  const match = /^\/api\/(pluginManager|pluginMarket)\/([^/]+)$/u.exec(pathname)
  if (match === null) return undefined
  const namespace = match[1]
  const method = match[2]
  if (namespace === undefined || method === undefined) return undefined
  return `${namespace}/${method}`
}

/** 非 admin 可读的市场方法(T6.2 读白名单;**fail-closed**:不在本清单即拒)。
 *
 *  口径=「插件页渲染所需的最小读面」:
 *  - 已安装页:listBundles / listPlugins / listVersions / listVersionExemptions /
 *    readBundleDetail;
 *  - 发现页:listIndexes / search / readEntryDetail。
 *
 *  **不收** inspect / registries:二者接受路径 spec、可探测宿主文件系统,而只有
 *  安装对话框消费它们(非 admin 无法安装)——归写面。
 *
 *  防漂移:`tests/mux-drift.spec.ts` 读上游 typert 声明,断言
 *  「上游全部插件方法 ⊆ MARKET_MEMBER_METHODS ∪ MARKET_ADMIN_METHODS」,
 *  上游新增方法未分类即 CI 红(本清单是读侧白名单,未知方法默认拒)。 */
export const MARKET_MEMBER_METHODS: readonly string[] = [
  'pluginManager/listBundles',
  'pluginManager/listPlugins',
  'pluginManager/listVersions',
  'pluginManager/listVersionExemptions',
  'pluginManager/readBundleDetail',
  'pluginMarket/listIndexes',
  'pluginMarket/search',
  'pluginMarket/readEntryDetail',
]

/** 非 admin 可读的市场 detail-file 路由(只读图片)。
 *
 *  上游已钳(2026-11-24 实核):只允许「活详情文档自身文件源」的相对路径,
 *  `..`/绝对路径/反斜杠/NUL 全拒,仅图片扩展名,≤5 MiB——不构成任意文件读,
 *  故随读白名单放行(详情页缩略图对非 admin 可显示)。 */
export const MARKET_MEMBER_FETCH_PATHS: readonly string[] = [
  '/api/plugin-manager/detail-file',
  '/api/plugin-market/detail-file',
]

/** 市场写方法 + 宿主探测方法(仅 admin)。
 *
 *  - 写:installBundle / updateBundle / removeBundle / setBundleEnabled /
 *    setPluginEnabled / setVersionExemption / cancelInstall / waitForInstall
 *    (安装流程状态机)、pluginMarket/setIndexes(索引源写入,落 profile);
 *  - 探测:inspect / registries(接受路径 spec,可探宿主文件系统;仅安装对话框消费)。 */
export const MARKET_ADMIN_METHODS: readonly string[] = [
  'pluginManager/installBundle',
  'pluginManager/updateBundle',
  'pluginManager/removeBundle',
  'pluginManager/setBundleEnabled',
  'pluginManager/setPluginEnabled',
  'pluginManager/setVersionExemption',
  'pluginManager/cancelInstall',
  'pluginManager/waitForInstall',
  'pluginManager/inspect',
  'pluginManager/registries',
  'pluginMarket/setIndexes',
]

/** 非 admin 对该市场路径是否可读(读白名单 + 两条 detail-file;其余一律 false)。 */
export function marketMemberAllowed(pathname: string): boolean {
  if (MARKET_MEMBER_FETCH_PATHS.includes(pathname)) return true
  const method = marketMethodOf(pathname)
  return method !== undefined && MARKET_MEMBER_METHODS.includes(method)
}

/** 终端一元动作路径前缀(2026-11-20 W5 门禁修复 TERM-004;rc.5 实核)。 */
export const TERMINAL_UNARY_PATH_PREFIX = '/api/terminal/'

/** 路径是否属 terminal 一元 RPC(`POST /api/terminal/<method>`)。 */
export function isTerminalUnaryPath(pathname: string): boolean {
  return pathname.startsWith(TERMINAL_UNARY_PATH_PREFIX)
}

/** 文件面一元动作路径前缀(2026-11-20 W5 门禁修复 ACC-008/SEC-004)。
 *
 *  rc.5 workspaceFiles 五个一元方法的 scope 是 typert lookup `workspaceFileScope`
 *  (wire 名 workspaceFileScopeId,resource:'session'),网关对**非 owner** Peer
 *  会按会话资源 decide;但 `/api/workspaceFiles/<method>` 一元 HTTP 的 admit 恒
 *  owner Peer,decide 整段跳过 → 必须在本包装换血成 per-user Peer,资源判定才生效。 */
export const WORKSPACE_FILES_UNARY_PATH_PREFIX = '/api/workspaceFiles/'

/** 路径是否属 workspaceFiles 一元 RPC。 */
export function isWorkspaceFilesUnaryPath(pathname: string): boolean {
  return pathname.startsWith(WORKSPACE_FILES_UNARY_PATH_PREFIX)
}

/** officeKit 一元路径前缀(B-3/B-4/M-3:render 内部经 workspaceFiles 读任意绝对路径并
 *  渲染;通用 /api 分支回落 owner Peer 会跳过 decide,须在 mux 层换血 per-user Peer,
 *  由网关按会话资源裁决,服务入口 host-read-guard 再按账号根/保护路径钳制)。 */
export const OFFICE_KIT_PATH_PREFIX = '/api/officeKit/'

/** 路径是否属 officeKit 一元 RPC。 */
export function isOfficeKitPath(pathname: string): boolean {
  return pathname.startsWith(OFFICE_KIT_PATH_PREFIX)
}

/** desktopFiles 一元路径前缀(B-3/B-4:可对宿主路径探测/打开,仅 admin)。 */
export const DESKTOP_FILES_PATH_PREFIX = '/api/desktopFiles/'

/** 路径是否属 desktopFiles 一元 RPC。 */
export function isDesktopFilesPath(pathname: string): boolean {
  return pathname.startsWith(DESKTOP_FILES_PATH_PREFIX)
}

/** 系统层 MCP 管理面一元路径前缀(2026-11-20 W5 门禁修复 MCPS-006/SEC-005)。
 *  probe/restart 只谈全局机群(可拉起任意 command),仅 admin;普通用户走个人层。 */
export const MCP_MANAGER_PATH_PREFIX = '/api/mcpManager/'

/** 路径是否属系统层 MCP 管理面一元 RPC。 */
export function isMcpManagerPath(pathname: string): boolean {
  return pathname.startsWith(MCP_MANAGER_PATH_PREFIX)
}

/** 产品 API 路径(`/api` 前缀,WP3.1):所有 required 的 API 请求都必须同时携带
 *  有效产品 eterna_session(官方 dsh-auth cookie 只证明宿主 owner 凭据,不证明
 *  已登录某个产品账号)。JS 侧准入由 wrapped/authorize 强制 401。 */
export function isProductApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/')
}

/** agentPresets 一元 RPC 路径前缀(默认预设/个人预设读取与切换)。 */
export const AGENT_PRESETS_PATH_PREFIX = '/api/agentPresets/'

/** 路径是否属 agentPresets 一元 RPC。 */
export function isAgentPresetsPath(pathname: string): boolean {
  return pathname.startsWith(AGENT_PRESETS_PATH_PREFIX)
}

/** 裸知识库管理 SRC 网关面(`/api/eternaKnowledgeAdmin/*`):产品守卫路由
 *  (`/api/knowledgeAdmin/*`)才是唯一合法入口;裸网关面仅 owner/本地内部使用,
 *  多账号 Web 面在准入层直接 403 封闭。 */
export const KNOWLEDGE_ADMIN_BARE_PREFIX = '/api/eternaKnowledgeAdmin/'

/** 路径是否属裸知识库管理网关面。 */
export function isBareKnowledgeAdminPath(pathname: string): boolean {
  return pathname.startsWith(KNOWLEDGE_ADMIN_BARE_PREFIX)
}

/** 文件面一元动作(5 个;changes 是会话级流,已在 SESSION_STREAM_ACTIONS)。
 *  资源=会话(workspaceFileScope lookup),故授**会话绑定**:本人会话放行、
 *  他人会话 deny;global 绑定永不命中会话资源(同 TERMINAL_UNARY_ACTIONS 纪律)。 */
export const WORKSPACE_FILE_UNARY_ACTIONS: readonly string[] = [
  'workspaceFiles/list',
  'workspaceFiles/stat',
  'workspaceFiles/read',
  'workspaceFiles/readBytes',
  'workspaceFiles/search',
]

/**
 * 终端一元动作(7 个;stream 三件套 attach/retain/watch 走 mux,不在此列;rc.2 增 handBack)。
 *
 * 为什么必须授在**会话绑定**上而不是全局:rc.5 网关 prepareInvocation 对非 owner
 * Peer 先按 callResources 解析资源再 decide(dsh-api-gateway lib/index.js:1204-1215),
 * terminal 七方法的资源全部逐会话——首参 `agent` 是 lookup(typert.host.js 描述符
 * `source:'lookup', lookup:'agent'`;agent 注册 resource:'session',core/agent
 * lib/index.js:452),`list` 是具名 sessionId 参数(session-controller lib/index.js:3495
 * resolveSessionResource 按参数名直读)。remote-access evaluate 对资源做
 * sameResource 严格匹配(lib/index.js:338)——global 绑定永不命中 session 资源,
 * 只授 global 会让本人会话也恒 no-allow;授会话绑定则本人放行、他人会话 deny
 * (`remote-access/denied`)。
 *
 * 防漂移:tests/mux-drift.spec.ts 断言本清单与上游 terminal typert.host.js 的
 * 非流方法表一致。
 */
export const TERMINAL_UNARY_ACTIONS: readonly string[] = [
  'terminal/environment',
  'terminal/shells',
  'terminal/list',
  'terminal/create',
  'terminal/close',
  'terminal/rename',
  'terminal/handBack',
]

/** 从 admit 请求的 url 面取 pathname。双形态兼容:node IncomingMessage 的 req.url
 *  为纯路径(`/api/...`),mux 升级/测试/部分载体可能带完整 URL——同 eternaUserOf
 *  的双形态纪律。解析失败按首段兜底(宁可少命中,不误伤其它路径)。 */
export function requestPathname(rawUrl: string): string {
  const trim = (value: string): string => value.split('?')[0] ?? ''
  if (rawUrl.startsWith('/')) return trim(rawUrl)
  try { return new URL(rawUrl).pathname } catch { return trim(rawUrl) }
}

/** 路径是否属上游会话文件桥 `/api/file`(exact;文件路径在 query `path`)。 */
export function isFileRoutePath(pathname: string): boolean {
  return pathname === FILE_ROUTE_PATH
}

/** 从请求 URL(URL 对象 / 完整 URL / 纯路径)取 `/api/file` 的 `path` 查询参数。 */
export function fileRoutePathOf(rawUrl: unknown): string | undefined {
  let parsed: URL
  try {
    if (rawUrl instanceof URL) parsed = rawUrl
    else if (typeof rawUrl === 'string') parsed = new URL(rawUrl, 'http://eterna.invalid')
    else return undefined
  } catch {
    return undefined
  }
  const value = parsed.searchParams.get('path')
  return value === null || value === '' ? undefined : value
}

/** `/api/file` 路径守卫(WP3.3):上游 rc.2 media-references 对已认证连接按绝对
 *  路径直读(ctx.fs),不校验归属——双 cookie 产品账号可读宿主任意文件(WP3.1 §7.1
 *  实测 `/etc/hosts` 302→200)。此处把读面限制在登录用户自己的租户根与本人登记的
 *  工作区根内(`withinRoot` 双侧 realpath,防 `..`/symlink 逃逸),其余 403。
 *  返回 undefined=放行;400=缺/非法 path;403=越界或用户缺席(fail-closed)。 */
export function fileRouteRejection(
  deps: Pick<MuxPolicyDeps, 'store' | 'tenantRoot'>, userId: number, rawUrl: unknown,
): 400 | 403 | undefined {
  const target = fileRoutePathOf(rawUrl)
  if (target === undefined || target.includes('\0') || !isAbsolute(target)) return 400
  const user = deps.store.getUserById(userId)
  if (user === undefined) return 403
  const tenantRoot = deps.tenantRoot
  if (tenantRoot === undefined || tenantRoot === '') {
    // m-9:无 tenantRoot 无法解析本人账号根,已登记 workspace 也不再放行(fail-closed)。
    return 403
  }
  let userRoot: string
  try {
    userRoot = validatedUserRoot(tenantRoot, user.account)
  } catch (error) {
    if (!(error instanceof WorkspaceRootError)) throw error
    // 存量不合规账号(如 `..`)不能经 /api/file 落回 tenantRoot 或任意裸 join 路径。
    console.error(`[eterna-access] /api/file 拒绝非法账号工作区根: account=${JSON.stringify(user.account)} reason=${error.message}`)
    return 403
  }
  if (withinRoot(target, userRoot)) return undefined
  for (const workspaceId of deps.store.workspacesOfOwner(userId)) {
    const workspacePath = deps.store.workspacePath(workspaceId)
    if (workspacePath === undefined || workspacePath === '') continue
    const resolved = resolve(workspacePath)
    // m-9:登记工作区只能收窄在本人账号根内(不能借 tenantRoot 内他人账号目录或
    // 根外遗留路径扩权;登记入口同样校验,此处兜底拦截既有脏账本)。
    if (resolved === resolve(userRoot) || !withinRoot(resolved, userRoot)) continue
    if (withinRoot(target, resolved)) return undefined
  }
  return 403
}

/** 上游 owner-trust 精确 fetch 路由(WP3.5 追加收口):`connection.fetch.register`
 *  的精确路由命中时,上游 `createSharedFetchHandler` 只检查 `peer.principal.kind ===
 *  'owner'` 并绕过网关 decide(rpc-host.ts:143-158)。产品登录桥让每个真实浏览器
 *  正常持有 eterna_session + 官方 dsh-auth-* 双 cookie,若只在 admit/authorize 做
 *  「产品会话门」后返回官方 owner Peer,则任何登录用户凭他人 sessionId 即可读取
 *  他人会话转录/日志 ZIP 或向他人会话写暂存附件。故这些路径必须在两个入口统一
 *  按账本归属判定:本人(含子代理后代)放行,他人/不存在 404,缺 sessionId 400,
 *  拒绝发生在 upstream handler 之前(零读取/零写入)。 */
export const SESSION_OWNED_FETCH_ROUTES: readonly string[] = [
  '/api/session.markdown',
  '/api/session.export',
  '/api/session/uploadFileBinary',
  '/api/changes.summary',
  '/api/changes.diff',
]

/** M-1(PR #261 第三轮评审):deliverables 的两个 open 路由显式拒绝。
 *
 *  上游 dsh-client-ui-deliverables 的 handler 在静态上下文调用
 *  `ctx.workspaceFiles.stat` 与 `ctx.desktopFiles.applications/open`——没有
 *  `GatewayInvocation`(无 principal),host-read-guard 无从校验账号根/角色;
 *  而 exact fetch 路由又硬性要求 owner Peer,无法在该路由上携 eterna-user Peer。
 *  放行即等于任何会话 owner 可对任意宿主路径触发 desktopFiles.open/applications
 *  (绕过 admin-only 与账号根钳制,无审计)。故在 mux 双入口统一 401/403 拒绝
 *  (零触达上游 handler),限制登记于 docs/design/85 §10。 */
export const REJECTED_FETCH_ROUTES: readonly string[] = [
  '/api/present.open',
  '/api/changes.open',
]

/** 宿主桌面元数据路由(`/api/present.host`,无 sessionId):返回宿主 hostname 与
 *  桌面能力。普通租户用户不需要宿主桌面拓扑,仅 admin 放行;非 admin 403。 */
export const ADMIN_ONLY_FETCH_ROUTES: readonly string[] = [
  '/api/present.host',
]

/** 未在默认产品 profile 挂载的上游 owner-trust 精确路由(D7 liveshare 禁用、
 *  experimental-inspector 不在默认 bundles)。兜底显式拒绝(已登录 403 / 匿名 401),
 *  即使未来某 profile 误启用也不会以 owner Peer 裸露。 */
export const DISABLED_UPSTREAM_FETCH_ROUTES: readonly string[] = [
  '/api/liveshare.ownerCredential',
  '/api/liveshare.ownerLoginStart',
  '/api/liveshare.ownerLoginStatus',
  '/api/liveshare.ownerLoginCancel',
  '/api/experimental-inspector/bootstrap',
]

/** 由产品已有专属门承接的上游 exact fetch 路由(不在 mux 重复判定,但纳入
 *  防漂移白名单):market detail-file 走 MARKET_MEMBER_FETCH_PATHS 读白名单;
 *  chat-import 两路由由 `connection/request` 上的租户桥按 cookie + workspace 归属
 *  裁决(chat-import.ts)。 */
export const DELEGATED_FETCH_ROUTES: readonly string[] = [
  ...MARKET_MEMBER_FETCH_PATHS,
  CHAT_IMPORT_ARCHIVE_PATH,
  CHAT_IMPORT_ACCOUNT_PATH,
]

/** 全部在册上游 exact fetch 路由(防漂移测试断言与上游扫描差集=∅)。 */
export const KNOWN_UPSTREAM_FETCH_ROUTES: readonly string[] = [
  FILE_ROUTE_PATH,
  ...SESSION_OWNED_FETCH_ROUTES,
  ...ADMIN_ONLY_FETCH_ROUTES,
  ...DISABLED_UPSTREAM_FETCH_ROUTES,
  ...REJECTED_FETCH_ROUTES,
  ...DELEGATED_FETCH_ROUTES,
]

/** 路径是否属精确 fetch 路由里的会话归属守卫面。 */
export function isSessionOwnedFetchRoute(pathname: string): boolean {
  return SESSION_OWNED_FETCH_ROUTES.includes(pathname)
}

/** 路径是否属仅 admin 的宿主元数据精确路由。 */
export function isAdminOnlyFetchRoute(pathname: string): boolean {
  return ADMIN_ONLY_FETCH_ROUTES.includes(pathname)
}

/** 路径是否属显式拒绝的上游未挂载精确路由。 */
export function isDisabledUpstreamFetchRoute(pathname: string): boolean {
  return DISABLED_UPSTREAM_FETCH_ROUTES.includes(pathname)
}

/** 路径是否属显式拒绝的 deliverables open 路由(无 invocation,见 REJECTED_FETCH_ROUTES)。 */
export function isRejectedFetchRoute(pathname: string): boolean {
  return REJECTED_FETCH_ROUTES.includes(pathname)
}

/** 从请求 URL(URL 对象 / 完整 URL / 纯路径)取唯一 query `sessionId`。
 *  上游各 handler 解析口径不一致:`session.markdown`/`uploadFileBinary`/`changes.*`/
 *  `present.open` 用 `searchParams.get` 取首值,而 `session.export` 用
 *  `Object.fromEntries(searchParams)` 取末值;重复 `sessionId` 会让守卫与 handler
 *  选中不同会话(已实证可绕过归属校验读他人导出)。故缺失、空串或出现任何重复
 *  `sessionId` 都返回 undefined,由调用方 fail-closed 400。 */
export function sessionIdOf(rawUrl: unknown): string | undefined {
  let parsed: URL
  try {
    if (rawUrl instanceof URL) parsed = rawUrl
    else if (typeof rawUrl === 'string') parsed = new URL(rawUrl, 'http://eterna.invalid')
    else return undefined
  } catch {
    return undefined
  }
  const values = parsed.searchParams.getAll('sessionId')
  if (values.length !== 1) return undefined
  const value = values[0]
  return value === undefined || value === '' ? undefined : value
}

/** 会话归属路由统一判定(WP3.5):缺/重复 sessionId 400;目标会话不属于当前用户
 *  (含不存在)404。归属 = store.sessionOwner(直接账本 + 子代理父链回退);
 *  admin 不豁免(与 mux 绑定零放宽、tenant 守卫同口径)。返回 undefined=放行。 */
export function sessionRouteRejection(
  deps: MuxPolicyDeps, userId: number, rawUrl: unknown,
): 400 | 404 | undefined {
  const sessionId = sessionIdOf(rawUrl)
  if (sessionId === undefined) return 400
  const owner = deps.store.sessionOwner(sessionId)
  if (owner === undefined || owner !== userId) return 404
  return undefined
}

/** open 时解析为 global 资源的流动作(策略 GLOBAL 绑定;新上游流方法归位错误时
 *  mux-drift 的资源 kind 断言红)。判定口径=网关 callResources(api-gateway
 *  lib/index.js:1207):无 lookup 参数、无 sessionId 参数、无对象参数带 sessionId
 *  字段,kind 注册面(resources.register)亦不命中 → 资源集空 → 按 GLOBAL 判定。
 *  remoteAccess/follow 为上游 FOLLOW_ACTION(decide 链恒 allow),不需绑定。
 *  session/control 双授亦在此列(2026-11-12 修复「发送按钮/控制流双失」):上游
 *  control 快照流是无载荷宿主级流(session-controller client/transport.ts:121 open
 *  不带 sessionId),网关资源解析为空时按 global 资源判定——只授在会话绑定上时
 *  open 恒 no-allow。租户安全:上游对流基线/增量逐会话 allows() 过滤
 *  (session-controller index.ts:636/641,action 取当前调用面 session/control,
 *  会话绑定已含),他人会话的投影不落本用户流。
 *  job/follow 双授亦在此列:JobFollowRequest.sessionId 可选(typert schema
 *  required 只含 jobId),省略时上游按「无主 job 任何调用者可观察」的自身语义
 *  放行——global 授予仅覆盖该无主面;带 sessionId 的有主读由会话绑定把关。 */
export const GLOBAL_STREAM_ACTIONS: readonly string[] = [
  'workspace/follow',
  'account/watch',
  'account/watchExpiry',
  'job/follow',
  'session/control',
  // rc.5 新增流面(2026-11-20 对账):远程面不再只住 dsh-api-*,扫描面=全部 dsh-*;
  // 资源 kind 由 mux-drift 按网关 callResources 口径推导并锁表。
  'productAnalytics/watchPolicy',
  'mcpManager/watch',
  'speech/follow',
  'forgePanel/changeRequestStates',
  // rc.2 新增全局流面(WP1.13):资源 kind 由 mux-drift 按网关 callResources 口径
  // 推导并锁表;无会话资源绑定的方法在 multi-tenant mux 下按 global 判定。
  'connectorAccounts/watch',
  'connectors/watchServers',
  'deviceHub/presence',
  'forgePanel/extensions',
  'forgePanel/providerHosts',
  'forgePanel/reviewChangeRequest',
  'forgePanel/reviewCount',
  'forgePanel/reviewLists',
  'frameForwarding/events',
  'officePreview/events',
  'officePreview/retain',
  'pluginEvents/follow',
  'readAloud/follow',
  'readAloud/sample',
  'sessionAutoResume/watch',
  'sessionStatus/follow',
]

/** 宿主级一元(非流)读面动作:浏览器 peer 换血为 eterna-user 后,客户端 whenAccess
 *  门控的授权快照按本策略判定——缺项即对应 UI 永不注册(2026-11-11 E2E:
 *  settings/describe 缺席=设置弹窗入口消失;pluginManager/listBundles 缺席=
 *  插件发现页不渲染)。实际一元 HTTP 走 owner peer 不受影响,此处只开 UI 门。
 *  session/create(2026-11-11 第二轮):上游三处新建会话入口(工作区行「+」/
 *  侧栏头/侧栏根)全部 useRemoteAccess('session/create') 门控,缺席=按钮不渲染。
 *  实际创建由守卫 fetch 路由校验工作区归属+钳制 cwd,此处只开按钮门。
 *  schedule/list(2026-11-12 同批清扫):会话日程目录入口门(ui-schedule
 *  ScheduleCatalogAction.tsx:41 useAccess('schedule/list'),缺席=入口不渲染)。
 *  防漂移:mux-drift 断言本清单与流方法表交集=∅(一元/流互斥,防重复放宽)。 */
export const GLOBAL_UNARY_ACTIONS: readonly string[] = [
  'settings/describe',
  'pluginManager/listBundles',
  'session/create',
  'schedule/list',
  // rc.5 会话导入入口门(2026-11-20 W5 门禁修复 UI-006):上游
  // ImportSessionsAction 先 `useRemoteAccess('deepseekChatImport/limits')`,
  // 答案非真直接返回 children(入口按钮不渲染);该动作无参数、无资源
  // (typert.host.js limits descriptor) = GLOBAL。缺项=「导入 DeepSeek 会话」
  // 入口整体消失,配额字段本身只读(maxUploadBytes)无泄露面。
  'deepseekChatImport/limits',
  // rc.5 B14 系统层 MCP 管理面(2026-11-20,50 §3.4.1):restart/probe 只谈全局机群
  // (rebuild 单个 server / 连接探测),授予 global 绑定;非 admin 不下发(见
  // ADMIN_ONLY_UNARY_ACTIONS)。写配置不走 RPC(settings 门收口),本组只开 UI 门。
  'mcpManager/restart',
  'mcpManager/probe',
  // WP3.1(2026-12-17):agentPresets 一元 RPC 走 eterna-user Peer(同终端/文件面换血),
  // 网关对非 owner 按动作 decide;list/read 资源=GLOBAL,授全员门(preset-guard 在服务
  // 入口再按 principal.userId 过滤个人预设)。
  'agentPresets/list',
  'agentPresets/read',
  // B-2(PR #261 第三轮评审):officeKit/desktopFiles 产品请求改走 eterna-user Peer
  // (owner Peer 令网关跳过 decide、服务入口 guard 读不到身份而整段直通)。
  // M-3(第三轮复评):默认 Office 预览对产品用户放行——generation 授全员,
  // render 授会话绑定(仅本人会话);路径由 host-read-guard 钳在本人账号根。
  // desktopFiles 仍仅 admin,见 ADMIN_ONLY_UNARY_ACTIONS。
  'officeKit/generation',
  'desktopFiles/canOpen',
  'desktopFiles/applications',
  'desktopFiles/open',
]

/** 管理员专属一元门(角色 UI 门收窄面)。
 *
 *  T6.2(2026-11-24)从本清单**移除** `pluginManager/listBundles`:插件页
 *  (已安装 + 发现 + 恒灵插件 + 我的插件 + 全局蒸馏)对三档角色全部渲染,
 *  页面内写控件按角色置灰(体验层),服务端写方法仍 403(请求级门见
 *  MARKET_MEMBER_METHODS / MARKET_ADMIN_METHODS)。T6.1 时代本清单用它让非
 *  admin 整页不渲染——那使「我的插件」页签对非 admin 完全不可达(用户报告的
 *  原始问题),T6.2 起废除此用法。
 *
 *  分派纪律:只收窄不放宽——非 admin 动作集 = GLOBAL_UNARY_ACTIONS 减去本清单,
 *  内容绑定(流/会话/工作区)三角色仍逐项同构(WS-C 零放宽不变式)。本清单
 *  不得含任何流动作(流面按资源绑定判,只谈 UI 快照门)。
 *  防漂移:mux-policy 断言本清单 ⊆ GLOBAL_UNARY_ACTIONS、非 admin 不含清单项、
 *  且 listBundles **不在**本清单(三档角色都在位)。 */
export const ADMIN_ONLY_UNARY_ACTIONS: readonly string[] = [
  // rc.5 B14(2026-11-20):系统层 MCP restart/probe 仅 admin——rebuild 全局 server
  // (可拉起任意 command)与探测其连接面都是管理动作;普通用户只走个人层。
  'mcpManager/restart',
  'mcpManager/probe',
  // B-2(PR #261 第三轮评审):desktopFiles 全局动作仅 admin(服务入口 guard 仍做
  // 账号根/保护路径钳制与审计;mux 层先 403 非 admin)。M-3:officeKit/generation
  // 已移出——默认 Office 预览对产品用户按账号根钳制放行。
  'desktopFiles/canOpen',
  'desktopFiles/applications',
  'desktopFiles/open',
]

/** 管理员专属**会话资源**一元门。
 *  M-3(PR #261 第三轮复评):原含 officeKit/render,现撤出——默认 Office 预览对
 *  产品用户按账号根钳制放行(officeKit/render 的 workspaceFileScope lookup 解析为
 *  会话资源,普通会话绑定已含该动作,仅本人会话命中;路径由 host-read-guard 校验)。
 *  常量与策略剥离逻辑保留,供未来按角色收窄的会话动作使用;纪律同
 *  ADMIN_ONLY_UNARY_ACTIONS(只收窄,必须 ⊆ SESSION_UNARY_ACTIONS)。防漂移:
 *  mux-policy 断言子集关系与三角色内容绑定同构。 */
export const ADMIN_ONLY_SESSION_UNARY_ACTIONS: readonly string[] = []

/** 管理员专属流门(2026-11-20,rc.5 B14):系统层 MCP 的 watch 面对非 admin 不下发
 *  ——普通用户只走个人层(mcp-personal),系统层连接状态/服务器清单仅管理员可见。
 *  纪律同 ADMIN_ONLY_UNARY_ACTIONS:本清单必须 ⊆ GLOBAL_STREAM_ACTIONS(只收窄);
 *  非 admin 全局绑定 = GLOBAL_STREAM_ACTIONS − 本清单。*/
export const ADMIN_ONLY_STREAM_ACTIONS: readonly string[] = [
  'mcpManager/watch',
  // rc.2 新增宿主级敏感流(WP1.13):不绑定会话/工作区资源却承载宿主全局状态或
  // 宿主用户配置——与系统层 MCP 同口径仅 admin 可见,非 admin 不下发:
  // - sessionAutoResume/watch:启动恢复候选含所有会话 sessionId/标题;
  // - connectors/watchServers:读取宿主 CLI 配置与 MCP server 行(含命令/参数);
  // - connectorAccounts/watch:宿主注册的连接器账号目录(账号行当前按 WP1.4 禁用)。
  'sessionAutoResume/watch',
  'connectors/watchServers',
  'connectorAccounts/watch',
]

/** 宿主级失效信号事件(策略 global 绑定;2026-11-18「设置页新增模型供应商保存后
 *  配置页看不到」根因修复)。
 *
 *  机制:网关对非 owner peer 的广播逐条 decide(action=`event:<名>`,资源=转发清单
 *  声明的 resources;api-gateway lib/index.js:625-633 + access.ts:98 无 readers
 *  即 GLOBAL)。mux 换血后浏览器 peer 恒 kind='eterna-user' ≠ owner(answers=false,
 *  index.js:584),故这五个事件在旧清单下恒 deny——保存落在宿主与磁盘、页面却
 *  永远读自己镜像里的旧 describe(mirror.ensure 只从 idle 读,settings-mirror.ts:125;
 *  模型页 load() 正是 ensure+getSnapshot),模型选择服务也订阅同样五个事件
 *  (ui-model-selection client/service.ts:54-58)。
 *
 *  安全面:五事件均为纯失效信号,上游声明无 resources(remote-events.ts 无
 *  resources 字段=GLOBAL 资源),载荷仅 adapters-updated() / models-updated(provider) /
 *  document-updated(ns,revision) / reference-updated(ref) / record-updated(key)——
 *  不含模型内容、会话/工作区身份或密钥值;其指向的目录面本就全员可读
 *  (settings/describe 全量命名空间、session/modelCatalog、credentials/describe 脱敏徽标)。
 *  三角色绑定保持同构(WS-C 不变式),不做角色分叉。
 *  防漂移:mux-drift 断言每个成员都在上游 emit 转发清单内**且不带 resources**
 *  (带 resources 的会话事件只许走 SESSION_EVENT_ACTIONS)。 */
export const GLOBAL_EVENT_ACTIONS: readonly string[] = [
  'event:llm/adapters-updated',
  'event:llm/models-updated',
  'event:settings/document-updated',
  'event:credentials/reference-updated',
  'event:credentials/record-updated',
]

/** 会话级广播事件动作(策略 session 绑定;2026-11-13 补「回合中无停止按钮」)。
 *  gateway broadcastRemoteEvent 对非 owner peer 按 action=`event:<名>` decide
 *  (api-gateway index.ts:626-635);api-session 五事件在转发清单逐会话声明资源
 *  (api-remotes remote-events.ts:30-34 resources={session:(id)=>id},经 gateway
 *  access.ts eventResources 解析)——decide 即逐会话租户判定:本人会话放行,
 *  他人会话在 decide 丢弃,**零跨租户元数据暴露**(与 R12 修复同构)。五事件=
 *  owner 体验全量:status=停止按钮生命线(客户端 running 旗标唯此一路:事件→
 *  sessions/manager.ts handleSessionStatus→InputBar interruptible:372/535,
 *  缺席=回合中按钮恒「发送消息」无从停止);added/removed=侧栏实时增删;
 *  activity=侧栏时序;error=会话错误浮出。客户端 $on 订阅见 session-controller
 *  client/index.ts:116-124。防漂移:mux-drift 断言均在上游转发清单(逐会话
 *  resources)+emit 声明表内,且全局绑定不得含任何**会话** event:* 动作(卫生锚;
 *  全局失效信号白名单见 GLOBAL_EVENT_ACTIONS)。 */
export const SESSION_EVENT_ACTIONS: readonly string[] = [
  'event:api-session/status',
  'event:api-session/added',
  'event:api-session/removed',
  'event:api-session/activity',
  'event:api-session/error',
]

/** 会话资源级一元动作(只授在用户自己的会话绑定上——上游右键菜单项
 *  session/rename/session/fork 逐项 remoteAccess.source 判定,缺席=菜单空;
 *  置顶/归档菜单项以 session 资源判 workspace 动作(Rows.tsx/context-menus.tsx
 *  remoteAccess.source('session', id, 'workspace/archiveSession')),故
 *  workspace 系会话动作也在此列)。实际调用走守卫 fetch 路由归属校验,双保险。
 *  session/prompt·session/cancel·fileUploads/upload(2026-11-12 修复「发送按钮
 *  消失」):InputBar.tsx:63-65 以 useAccess(...) === false 判定,缺席=发送/停止
 *  按钮与文件上传门整体不渲染(T2 换血后线上三按钮实证;fileUploads/upload
 *  同时是附件入口门——缺席=「+」菜单"文件"命令/粘贴/拖拽全拒,附件功能
 *  整体不可见,fix/attachment-entry 实证)。四动作均为上游 unary(mux-drift
 *  互斥断言保持绿),快照门在此,数据面仍由守卫路由把关。 */
export const SESSION_UNARY_ACTIONS: readonly string[] = [
  'session/rename',
  'session/fork',
  'fileUploads/upload',
  'workspace/pinSession',
  'workspace/unpinSession',
  'workspace/archiveSession',
  'workspace/unarchiveSession',
  'session/prompt',
  'session/cancel',
  // schedule/list 双授(global+session):入口挂会话头部槽位(ui-schedule
  // index.ts:271 conversation.session.header.utilities),上游资源级答案严格查
  // 该资源自身绑定(PR#57 实证),global 绑定不兜底——按两处 useAccess 的
  // 资源口径各自命中。
  'schedule/list',
  // WP3.1:agentPresets/composed·select 的 agent lookup 解析为 session 资源,
  // 必须授在会话绑定(本人会话放行,他人会话 decide 拒)。
  'agentPresets/composed',
  'agentPresets/select',
  // B-2/M-3:officeKit/render 的 workspaceFileScope lookup 解析为会话资源,
  // 对全部产品用户的会话绑定下发(仅本人会话命中;路径由 host-read-guard 钳制)。
  'officeKit/render',
]

/** 工作区资源级一元动作(只授在用户自己的工作区绑定上——上游右键菜单
 *  重命名/删除与会话置顶/归档逐项 remoteAccess.source 判定,缺席=菜单空)。
 *  session/create(2026-11-12 第三轮):dsh 0.2.2-rc.1 的工作区行「+」不是全局门,
 *  是 useWorkspaceAccess(workspaceId,'session/create') 资源级门(ui-workspace
 *  Rows.tsx:273),而客户端 answer() 对资源答案严格查该资源自身绑定
 *  (remote-access client/state.ts),global 绑定永不兜底——缺项=工作区行加号
 *  不渲染(mux 隔离上线前 owner peer 恒真所以从未暴露)。未分组行/侧栏头/
 *  侧栏根三处仍走全局门,不受影响。实际创建仍由守卫 fetch 路由校验工作区
 *  归属+钳制 cwd,双保险不变。
 *  实际调用走守卫 fetch 路由 workspaceOwned 归属校验,双保险。
 *  workspace/insertBefore(2026-11-12 同批清扫):侧栏行拖拽排序门
 *  (ui-workspace Rows.tsx:275 useWorkspaceAccess(id,'workspace/insertBefore'),
 *  缺席=拖拽把手不渲染;守卫路由同名单租户校验)。 */
export const WORKSPACE_UNARY_ACTIONS: readonly string[] = [
  'workspace/rename',
  'workspace/delete',
  'session/create',
  'workspace/pinSession',
  'workspace/unpinSession',
  'workspace/archiveSession',
  'workspace/unarchiveSession',
  'workspace/insertBefore',
]

/** 会话级流动作(策略 session 绑定)。2026-11-18 资源 kind 复核后本清单收编四个
 *  原 GLOBAL 成员——上游资源解析逐会话,global 绑定永不命中(decide sameResource
 *  严格匹配,证据链见文件头注):
 *  - terminal/attach:参数 agent 为 lookup(agent 注册 resource:'session',
 *    core/agent lib/index.js:452),scope.context 亦 agent;
 *  - terminal/retain:参数名 sessionId,session 解析器按参数名直读
 *    (session-controller lib/index.js:3405);
 *  - workspaceFiles/changes:参数 workspaceFileScope 为 lookup(resource:'session',
 *    workspace-files lib/index.js:399-402)——「右侧文件面板读取失败」直接当事动作;
 *  - job/list:JobListRequest.sessionId required(schema required:['sessionId']),
 *    解析器读首对象参数 sessionId → 恒会话资源;
 *  - job/follow 双授:sessionId 可选(省略=无主 job,上游语义任何调用者可观察),
 *    会话绑定覆盖有主读那半。 */
export const SESSION_STREAM_ACTIONS: readonly string[] = [
  'session/follow',
  'session/observeState',
  'session/observeProjections',
  'session/observeEvent',
  'session/control',
  'terminal/attach',
  'terminal/retain',
  'terminal/watch',
  'workspaceFiles/changes',
  'job/list',
  'job/follow',
  // rc.5 新增会话级流(逐会话资源,跨租户 deny):
  'toolResults/watch',
  'forgePanel/follow',
  'userQuestions/attachWait',
  // rc.2 新增会话级流(WP1.13):sessionId / lookup session / 必需 sessionId 参数。
  'appCast/events',
  'cuaAccess/sessionApps',
  'forgePanel/changesLens',
  'officePreview/open',
  'readAloud/synthesize',
]

/** 工作区级流动作(策略 workspace 绑定;供 follow 逐项可见性过滤)。 */
export const WORKSPACE_STREAM_ACTIONS: readonly string[] = [
  'workspace/follow',
]

/** 上游 remote-access 绑定的结构同构(避免引 @deepseek-ai 类型面,行号注记升级门禁复核)。 */
export interface TenantBinding {
  readonly resource: { readonly kind: 'global' } | { readonly kind: 'session'; readonly id: string } | { readonly kind: 'workspace'; readonly id: string }
  readonly role: { readonly name: string; readonly resource: 'global' | 'session' | 'workspace'; readonly actions: readonly string[] }
}

/** 策略所需的最小依赖面。 */
export interface MuxPolicyDeps {
  /** WS-C(37 号 M-2):增 getUserById——bindings 回调内按 principal.userId 现查角色,
   *  不得在 installMuxIsolation 时缓存(G2-C5「角色变更对 mux 可见性即时生效」)。
   *  2026-11-24:增 sessionIdsAccessibleBy——流绑定须覆盖子代理子孙会话(见 bindingsFor)。 */
  readonly store: Pick<UserStore, 'sessionsOfOwner' | 'sessionIdsAccessibleBy' | 'sessionOwner' | 'workspacesOfOwner' | 'workspacePath' | 'getUserById'>
  readonly session: SessionService
  /** 租户根(plugin.ts: ETERNA_TENANT_ROOT 或 DSH_HOME/workspaces)。`/api/file`
   *  归属口径=`<tenantRoot>/<account>`;缺省时 fail-closed(已登记 workspace 也必须
   *  落在本人账号根内)。 */
  readonly tenantRoot?: string
  /** 账号隔离名单查询（M-2；缺省按 accessDir 下 isolation-quarantine.json）。 */
  readonly isAccountQuarantined?: ((account: string) => boolean) | undefined
  readonly accessDir?: string | undefined
}

/** 30 号 §4.5:工作台数据可见性档位——普通用户仅自己;审批人全租户待人项;管理员全量。
 *  消费面:P2 工作台数据端点(待人项过滤)与 G2-C3 三角色断言。mux 内容绑定不消费
 *  此谓词放宽(见 bindingsFor 的零放宽不变式)。 */
export type VisibilityScope = 'self' | 'tenant-pending' | 'all'

/** 三档映射(单真值;exhaustive switch,default fail-closed 判 'self'——宁可少可见,
 *  不可多可见,23 §3.1 fail-closed 纪律同构迁移)。 */
export function visibilityScopeOf(role: UserRole): VisibilityScope {
  switch (role) {
    case 'approver': return 'tenant-pending'
    case 'admin': return 'all'
    case 'user': return 'self'
    default: return 'self'
  }
}

/** 待人项动作分派表(37 号 M-2「角色感知」的唯一行为面):当前上游流方法表无任何
 *  person/* 待人项端点(本文件头注动作清单盘点;PLUGIN-AUTHORING §1.1 第 6 条:
 *  无上游端点即不登记动作,mux-drift 防漂移测试即红),三档一律空集=零新增动作。
 *  Record 以 VisibilityScope 全键约束——扩档漏配即编译红(同 exhaustive switch 语义,
 *  M-5 锚②的行为面)。WS-D 待人项端点落地时在此按档分派。 */
const PENDING_ACTIONS_BY_SCOPE: Record<VisibilityScope, readonly string[]> = {
  self: [],
  'tenant-pending': [],
  all: [],
}

function pendingStreamActionsOf(scope: VisibilityScope): readonly string[] {
  return PENDING_ACTIONS_BY_SCOPE[scope]
}

interface ServiceHandle {
  admit?: (request: unknown) => unknown
  createPeer?: (options: { principal: unknown }) => { id: string; principal: unknown; dispose: () => unknown }
  registerPolicy?: (kind: string, policy: unknown) => unknown
}

/** 解析 mux 升级请求的 eterna 登录态(合法 → userId;否则 undefined 走原 admit)。
 *  双形态兼容:Fetch Request(headers.get)与 node 升级请求(headers.cookie 平面属性)。 */
function eternaUserOf(deps: MuxPolicyDeps, request: unknown): number | undefined {
  const headers = (request as { headers?: unknown }).headers
  let cookie: string | undefined
  if (headers !== null && typeof headers === 'object' && typeof (headers as { get?: unknown }).get === 'function') {
    cookie = (headers as { get: (name: string) => string | null }).get('cookie') ?? undefined
  } else if (headers !== null && typeof headers === 'object') {
    const value = (headers as Record<string, unknown>).cookie
    if (typeof value === 'string') cookie = value
  }
  if (cookie === undefined) return undefined
  const claims = deps.session.resolveUser(cookie)
  if (claims === undefined) return undefined
  // WP3.1:无状态 HMAC cookie 必须逐请求对账账本——改密/重置(passwordVersion 递增)
  // 或用户删除后旧 cookie 即刻失效;不能只看签名有效。
  const user = deps.store.getUserById(claims.userId)
  if (user === undefined || user.passwordVersion !== claims.passwordVersion) return undefined
  if (accountPolicyRejection(user.account, quarantineCheckerOf(deps)) !== undefined) return undefined
  return claims.userId
}

/** 一个用户的资源绑定(账本为唯一事实源;子代理子会话经 parentSessionId 由上游随父判定)。
 *
 * WS-C(37 号 M-2)内容绑定零放宽不变式:普通用户/审批人/管理员三角色返回**完全同构**
 * 的本人内容绑定(GLOBAL 内容动作 + 本人 sessions + 本人 workspaces)——30 §7-3 只授权
 * 审批人见「待人项」(工作台数据面),未授权跨租户会话/工作区内容流;「管理员全量」同样是
 * 工作台数据语义(30 §4.5),mux 内容流无放宽依据(37 号 §7 缺口 3)。角色现查(不缓存)
 * 仅驱动两处:**收窄**面=待人项动作分派点 pendingStreamActionsOf(本批三档皆空)与
 * 管理员专属 UI 门 ADMIN_ONLY_UNARY_ACTIONS(非 admin 不下发;T6.2 起只剩系统层
 * MCP 管理面——插件页整页门已按用户裁定放开,见该清单注释);
 * 任何角色档都不得因角色获得额外内容绑定(零放宽)。 */
export function bindingsFor(deps: MuxPolicyDeps, userId: number): readonly TenantBinding[] {
  const role: UserRole = deps.store.getUserById(userId)?.role ?? 'user'
  const unaryActions = role === 'admin'
    ? GLOBAL_UNARY_ACTIONS
    : GLOBAL_UNARY_ACTIONS.filter(action => !ADMIN_ONLY_UNARY_ACTIONS.includes(action))
  const streamActions = role === 'admin'
    ? GLOBAL_STREAM_ACTIONS
    : GLOBAL_STREAM_ACTIONS.filter(action => !ADMIN_ONLY_STREAM_ACTIONS.includes(action))
  const globalRole = { name: 'eterna:member-global', resource: 'global' as const, actions: [...streamActions, ...unaryActions, ...GLOBAL_EVENT_ACTIONS, ...pendingStreamActionsOf(visibilityScopeOf(role))] }
  // 会话资源还须授予 workspace/follow:上游 workspace-controller 的 follow 流对
  // workspace.sessionIds 逐项 allows({kind:'session',id}) 判定,action 取当前
  // 调用面(=workspace/follow)——会话绑定不含此动作时,连用户自己的会话也会被从
  // workspace 视图的 sessionIds 里过滤掉(侧栏落「未分组」),blank 会话的
  // sessionWorkspace/chipTitle 断链 = 新用户首屏死锁根因(2026-11-11 E2E)。
  const sessionRole = { name: 'eterna:session-member', resource: 'session' as const, actions: [...SESSION_STREAM_ACTIONS, ...TERMINAL_UNARY_ACTIONS, ...WORKSPACE_FILE_UNARY_ACTIONS, ...WORKSPACE_STREAM_ACTIONS, ...SESSION_UNARY_ACTIONS.filter(action => role === 'admin' || !ADMIN_ONLY_SESSION_UNARY_ACTIONS.includes(action)), ...SESSION_EVENT_ACTIONS] }
  const workspaceRole = { name: 'eterna:workspace-member', resource: 'workspace' as const, actions: [...WORKSPACE_STREAM_ACTIONS, ...WORKSPACE_UNARY_ACTIONS] }
  const bindings: TenantBinding[] = [{ resource: { kind: 'global' }, role: globalRole }]
  // 2026-11-24:绑定源用 sessionIdsAccessibleBy(直接入账行 + 子代理后代)——
  // 上游资源级答案严格查「该资源自身绑定」,global 不兜底(PR#57 教训);子会话
  // 不在绑定点上 ⇒ session/follow 恒 no-allow,点击子智能体打开历史即「历史加载
  // 失败:session/follow: access denied」。租户面不放宽:后代集合由账本父链推导,
  // 他人父链的子会话仍无绑定。
  for (const sessionId of deps.store.sessionIdsAccessibleBy(userId)) {
    bindings.push({ resource: { kind: 'session', id: sessionId }, role: sessionRole })
  }
  for (const workspaceId of deps.store.workspacesOfOwner(userId)) {
    bindings.push({ resource: { kind: 'workspace', id: workspaceId }, role: workspaceRole })
  }
  return bindings
}

/** rc.2 `webserver/authorize` 的同步准入决策结构子集(不 import 上游类型面)。 */
export type MuxAuthorizeDecision =
  | { readonly kind: 'allow'; readonly peer?: unknown }
  | { readonly kind: 'deny'; readonly status: 400 | 401 | 403 | 404 | 503 }

export interface MuxIsolationInstall {
  /** 卸载:还原 admit/解除 per-user Peer/撤销策略。 */
  readonly dispose: () => void
  /** 防漂移观测:换血 hook 是否已挂(测试与 gate 断言面)。 */
  readonly wrapped: boolean
  /** mux 换血是否已生效(策略面注册完成)。false = 市场门已生效,但 mux 路径仍走原
   *  admit(owner Peer——remoteAccess 服务晚挂载时的过渡态)。 */
  readonly muxActive: boolean
  /** 策略面补注册(幂等;服务晚挂载时由调用方重试)。返回是否已生效。 */
  readonly retryPolicy: () => boolean
  /**
   * rc.2 `webserver/authorize` 桥(2026-12-16):rc.2 路由/WS 升级准入经
   * `webserver/authorize` → `connection.authentication.authenticate` 直接签发官方
   * owner Peer,不再调用 `connection.admit`,故本包装另挂此同步钩子(plugin.ts 以
   * prepend 监听)。仅接管产品管理的 required 路径:先经原 `connection.admit`
   * 做官方来源信任 + 凭据认证(不绕过承载层),再按产品会话/角色保持与 admit 包装
   * 相同的换血/收口语义;非管理路径或 anonymous 返回 undefined 交上游监听器。
   */
  readonly authorize: (request: unknown, policy: unknown) => MuxAuthorizeDecision | undefined
}

/**
 * 安装 mux 换血 + 租户策略 + T6.1 市场面 admin 门。connection 为 client-connection
 * 服务实例(ctx.connection,inject 面恒可得);remoteAccess 为 api-remote-access 服务
 * 实例或其**解析器**(上游服务晚挂载——传 `() => ctx.reflect.get('remoteAccess', false)`
 * 让 retryPolicy 每次现查;传实例则只试一次)。
 *
 * 分相(2026-11-19 T6.1):
 * - admit 包装(mux 换血 + 市场门)只依赖 connection,**首调即装**——市场门不得因
 *   remoteAccess 未就绪而出现无门窗口;
 * - 策略面依赖 remoteAccess.registerPolicy + connection.createPeer,缺席时 mux 路径
 *   维持原 admit(owner),由 retryPolicy 在服务挂载后补注册。
 * connection 缺席(上游漂移/非 Web 载体)返回 undefined(装载冒烟告警)。
 */
export function installMuxIsolation(
  deps: MuxPolicyDeps,
  connection: ServiceHandle | undefined,
  remoteAccess: ServiceHandle | (() => ServiceHandle | undefined) | undefined,
): MuxIsolationInstall | undefined {
  if (connection === undefined) return undefined
  const admitFn = connection.admit
  if (typeof admitFn !== 'function') return undefined
  const remoteAccessOf = (): ServiceHandle | undefined =>
    typeof remoteAccess === 'function' ? remoteAccess() : remoteAccess

  // 1. 策略(每用户绑定动态读账本+角色。TS-37-1 已核实上游求值时机:dsh-api-remote-access
  //    lib/index.js:326 bindingsOf 每 decide(:227)/allows(:259)直调 policy.bindings,
  //    无 per-principal 快照缓存(:212 注释「bindings() is called once per decision」;
  //    :245 长 coursing 流逐检查重读)——角色/归属变更下一次判定即生效,本批无需
  //    per-user Peer 失效面;绑定形变待人项落地时由调用方 remoteAccess.invalidate 推流。)
  let muxActive = false
  let disposePolicy: unknown
  const retryPolicy = (): boolean => {
    if (muxActive) return true
    const service = remoteAccessOf()
    const registerPolicyFn = service?.registerPolicy
    const createPeerFn = connection.createPeer
    if (typeof registerPolicyFn !== 'function' || typeof createPeerFn !== 'function') return false
    disposePolicy = registerPolicyFn.call(service, 'eterna-user', {
      bindings: (principal: EternaUserPrincipal) => bindingsFor(deps, principal.userId),
    })
    muxActive = true
    return true
  }
  retryPolicy()

  // 2. 换血 + T6.1 市场门 + TERM-004 终端一元门 + ACC-008 文件面门 + MCPS-006
  //    系统 MCP 管理门:单一 admit 包装,全部请求必经。
  //    - 市场路径:先按 eterna 登录态收口(fail-closed:无会话 401、非 admin 403),
  //      admin 走原 admit(owner Peer)——见 MARKET_ADMIN_PREFIXES;
  //    - 系统 MCP 管理面(/api/mcpManager/probe|restart):仅 admin。显式角色判
  //      403(可执行文案)+ 换血 per-user Peer(策略面亦不含非 admin 的这两个
  //      动作,双保险);普通用户只走个人层 /api/mcp-personal/*;
  //    - 终端一元路径(/api/terminal/*):必须换血成 per-user Peer——rc.5 的
  //      browser admit 恒 owner(client-connection lib/index.js:714/790-800),
  //      而 owner principal 会被网关 prepareInvocation 的 decide 整段跳过
  //      (dsh-api-gateway lib/index.js:1204 `peer.principal.kind !== 'owner'`),
  //      terminal 服务入口的归属守卫(terminal.ts)因此看不到任何身份。换血后
  //      网关按会话资源 decide:本人会话(会话绑定含 TERMINAL_UNARY_ACTIONS)放行,
  //      他人会话 deny(remote-access/denied)。策略面未就绪时 fail-closed 503,
  //      绝不以 owner 身份放行(否则跨租户读 cwd/shells 的老洞复现);
  //    - 文件面一元路径(/api/workspaceFiles/*):同上换血;workspaceFileScope
  //      lookup 解析为会话资源,他人会话 deny(ACC-008/SEC-004 读到他人文件的根因
  //      = owner Peer 令 decide 跳过);
  //    - mux 路径:策略面就绪时按 eterna_session 换血 per-user Peer(≤20 人,常驻不逐
  //      连接 dispose);未就绪时维持原 admit(过渡态,同旧行为);
  //    - 其余路径(含全部其它 unary HTTP 与 fetch 路由)→ 原 admit。
  const peers = new Map<number, { id: string; principal: unknown; dispose: () => unknown }>()
  const originalAdmit = admitFn.bind(connection)
  const createPeerFn = connection.createPeer
  const peerOf = (userId: number): { id: string; principal: unknown; dispose: () => unknown } => {
    let peer = peers.get(userId)
    if (peer === undefined) {
      if (typeof createPeerFn !== 'function') throw new Error('connection.createPeer is unavailable')
      peer = createPeerFn.call(connection, { principal: { kind: 'eterna-user', userId } })
      peers.set(userId, peer)
    }
    return peer
  }
  const wrapped = (request: unknown): unknown => {
    const rawUrl = (request as { url?: unknown }).url
    const path = typeof rawUrl === 'string' ? requestPathname(rawUrl) : ''
    if (path !== '' && isMarketPath(path)) {
      // T6.2:无 eterna 会话 401(持 owner 级 dsh cookie 也拒,fail-closed);
      // admin 全量走原 admit;非 admin 只放行读白名单(未知方法默认拒)。
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      if (deps.store.getUserById(userId)?.role !== 'admin' && !marketMemberAllowed(path)) return { rejection: 403 }
      return originalAdmit(request)
    }
    if (path !== '' && isMcpManagerPath(path)) {
      if (!muxActive && !retryPolicy()) return { rejection: 503 }
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      if (deps.store.getUserById(userId)?.role !== 'admin') return { rejection: 403 }
      if (typeof createPeerFn !== 'function') return { rejection: 503 }
      return { peer: peerOf(userId) }
    }
    if (path !== '' && isTerminalUnaryPath(path)) {
      // 策略未就绪(remoteAccess/createPeer 服务面缺席)→ 现场补注册;仍缺席则拒,
      // 不退回 owner Peer(终端租户校验的唯一身份来源是 eterna-user principal)。
      if (!muxActive && !retryPolicy()) return { rejection: 503 }
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      if (typeof createPeerFn !== 'function') return { rejection: 503 }
      return { peer: peerOf(userId) }
    }
    if (path !== '' && isWorkspaceFilesUnaryPath(path)) {
      // 同终端:策略面缺席时 fail-closed,不得退回 owner Peer(否则 decide 跳过=
      // 跨租户读文件复现)。换血后由 workspaceFileScope 会话资源逐项判定。
      if (!muxActive && !retryPolicy()) return { rejection: 503 }
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      if (typeof createPeerFn !== 'function') return { rejection: 503 }
      return { peer: peerOf(userId) }
    }
    if (path !== '' && isOfficeKitPath(path)) {
      // B-2/M-3:officeKit 产品请求(含 admin)必须走 per-user eterna-user Peer——
      // owner Peer 会被网关跳过 decide 且服务入口 host-read-guard 读不到身份
      // (product:false)整段直通;换血后网关按会话资源裁决(仅本人会话),
      // guard 再做账号根/保护路径/symlink 钳制与审计。策略面未就绪 fail-closed 503。
      if (!muxActive && !retryPolicy()) return { rejection: 503 }
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      if (typeof createPeerFn !== 'function') return { rejection: 503 }
      return { peer: peerOf(userId) }
    }
    if (path !== '' && isDesktopFilesPath(path)) {
      // B-2:desktopFiles 仍仅 admin;同口径必须走 per-user eterna-user Peer,
      // 不得退回 owner Peer(否则 guard 无身份直通)。策略面未就绪 503。
      if (!muxActive && !retryPolicy()) return { rejection: 503 }
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      if (deps.store.getUserById(userId)?.role !== 'admin') return { rejection: 403 }
      if (typeof createPeerFn !== 'function') return { rejection: 503 }
      return { peer: peerOf(userId) }
    }
    if (path !== '' && isAgentPresetsPath(path)) {
      // WP3.1:agentPresets 同终端换血——owner peer 下 preset-guard 读不到 userId,
      // 跨租户读取/切换个人预设;换血后由网关 decide(global/session 动作)与
      // preset-guard(服务入口)双层裁决。策略面未就绪 fail-closed 503。
      if (!muxActive && !retryPolicy()) return { rejection: 503 }
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      if (typeof createPeerFn !== 'function') return { rejection: 503 }
      return { peer: peerOf(userId) }
    }
    const isMux = typeof rawUrl === 'string' && rawUrl.includes(MUX_PATH)
    if (isMux) {
      // WP3.1 fail-closed:mux 不得退回官方 owner Peer(owner 跳过网关 decide=
      // 全量跨租户流)。策略面未就绪 503;无有效产品会话 401。
      if (!muxActive && !retryPolicy()) return { rejection: 503 }
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      if (typeof createPeerFn !== 'function') return { rejection: 503 }
      return { peer: peerOf(userId) }
    }
    if (path !== '' && isFileRoutePath(path)) {
      // WP3.3:上游 /api/file 按认证连接直读任意绝对路径;产品会话校验后仍须
      // 把读面钳在本人租户根/本人工作区内,越界 403(不进入原 admit)。
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      const denied = fileRouteRejection(deps, userId, rawUrl)
      if (denied !== undefined) return { rejection: denied }
      return originalAdmit(request)
    }
    if (path !== '' && isSessionOwnedFetchRoute(path)) {
      // WP3.5:上游 owner-trust 精确 fetch 路由(session.markdown/export/upload、
      // changes.*、present.open)绕过网关 decide;双 cookie 下须按账本归属判定,
      // 拒绝发生在 upstream handler 之前(零读取/零写入)。
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      const denied = sessionRouteRejection(deps, userId, rawUrl)
      if (denied !== undefined) return { rejection: denied }
      return originalAdmit(request)
    }
    if (path !== '' && isAdminOnlyFetchRoute(path)) {
      // WP3.5:/api/present.host 返回宿主 hostname/桌面能力,仅 admin 放行。
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      if (deps.store.getUserById(userId)?.role !== 'admin') return { rejection: 403 }
      return originalAdmit(request)
    }
    if (path !== '' && isDisabledUpstreamFetchRoute(path)) {
      // WP3.5:未挂载上游 owner-trust 路由兜底拒绝(匿名 401、已登录 403)。
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      return { rejection: 403 }
    }
    if (path !== '' && isRejectedFetchRoute(path)) {
      // M-1:deliverables open 路由无 invocation(见 REJECTED_FETCH_ROUTES),匿名 401、
      // 已登录 403,零触达上游 handler(不触发 desktopFiles.applications/open)。
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      return { rejection: 403 }
    }
    if (path !== '' && isProductApiPath(path)) {
      // WP3.1:所有产品 /api 请求(含 guard fetch 路由与其余上游 unary)都要求有效
      // 产品会话;官方 owner cookie 单独不足以访问 API。守卫 fetch 路由仍须 owner
      // Peer(上游 createSharedFetchHandler 硬性要求),故此处只做会话门后交原 admit。
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { rejection: 401 }
      if (isBareKnowledgeAdminPath(path)) return { rejection: 403 }
      return originalAdmit(request)
    }
    return originalAdmit(request)
  }
  ;(connection as { admit: unknown }).admit = wrapped

  // 3. rc.2 路由/WS 升级准入桥(webserver/authorize):原 admit 仍保留直调语义,
  //    路由准入另走本钩子。官方来源/凭据认证永远先过原 admit(不绕过承载层),
  //    且只接管 required 的产品管理路径;其余返回 undefined 交上游监听器原样处理。
  const officialAdmission = (request: unknown): MuxAuthorizeDecision => {
    const rawUrl = (request as { url?: unknown }).url
    let facts: Record<string, unknown>
    if (rawUrl instanceof URL) facts = { ...(request as Record<string, unknown>), url: rawUrl.href }
    else if (typeof rawUrl === 'string') facts = { ...(request as Record<string, unknown>), url: rawUrl }
    else facts = { ...(request as Record<string, unknown>) }
    let base: unknown
    try { base = originalAdmit(facts) } catch { return { kind: 'deny', status: 503 } }
    if (base === null || typeof base !== 'object') return { kind: 'deny', status: 503 }
    const rejection = (base as { rejection?: unknown }).rejection
    if (rejection === 401 || rejection === 403 || rejection === 503) return { kind: 'deny', status: rejection }
    const peer = (base as { peer?: unknown }).peer
    if (peer === undefined) return { kind: 'deny', status: 503 }
    return { kind: 'allow', peer }
  }
  const authorize = (request: unknown, policy: unknown): MuxAuthorizeDecision | undefined => {
    if (policy !== 'required') return undefined
    const rawUrl = (request as { url?: unknown }).url
    const path = rawUrl instanceof URL
      ? rawUrl.pathname
      : typeof rawUrl === 'string' ? requestPathname(rawUrl) : ''
    if (path === '') return undefined
    const managed = path === MUX_PATH || isProductApiPath(path) || isMarketPath(path) || isMcpManagerPath(path)
      || isTerminalUnaryPath(path) || isWorkspaceFilesUnaryPath(path) || isAgentPresetsPath(path)
      || isOfficeKitPath(path) || isDesktopFilesPath(path)
    if (!managed) return undefined
    const base = officialAdmission(request)
    if (base.kind === 'deny') return base
    if (isFileRoutePath(path)) {
      // WP3.3:与 wrapped 同口径——官方认证 + 产品会话后仍按路径归属收口。
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { kind: 'deny', status: 401 }
      const denied = fileRouteRejection(deps, userId, rawUrl)
      if (denied !== undefined) return { kind: 'deny', status: denied }
      return base
    }
    if (isSessionOwnedFetchRoute(path)) {
      // WP3.5:与 wrapped 同口径——上游 owner-trust 精确 fetch 路由按会话账本归属
      // 收口(缺 sessionId 400、他人/不存在 404);admin 不豁免。
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { kind: 'deny', status: 401 }
      const denied = sessionRouteRejection(deps, userId, rawUrl)
      if (denied !== undefined) return { kind: 'deny', status: denied }
      return base
    }
    if (isAdminOnlyFetchRoute(path)) {
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { kind: 'deny', status: 401 }
      if (deps.store.getUserById(userId)?.role !== 'admin') return { kind: 'deny', status: 403 }
      return base
    }
    if (isDisabledUpstreamFetchRoute(path)) {
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { kind: 'deny', status: 401 }
      return { kind: 'deny', status: 403 }
    }
    if (isRejectedFetchRoute(path)) {
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { kind: 'deny', status: 401 }
      return { kind: 'deny', status: 403 }
    }
    if (isMarketPath(path)) {
      // 市场面:无产品会话 401(持官方 cookie 也拒);admin 全量;非 admin 只读白名单;
      // 放行时仍用官方认证 Peer(owner),与旧 admit 门后的 unary 身份语义一致。
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { kind: 'deny', status: 401 }
      if (deps.store.getUserById(userId)?.role !== 'admin' && !marketMemberAllowed(path)) return { kind: 'deny', status: 403 }
      return base
    }
    if (isOfficeKitPath(path)) {
      // B-2/M-3:与 wrapped 同口径——产品会话 + per-user eterna-user Peer
      // (策略面未就绪 503,绝不退回 owner)。
      if (!muxActive && !retryPolicy()) return { kind: 'deny', status: 503 }
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { kind: 'deny', status: 401 }
      if (typeof createPeerFn !== 'function') return { kind: 'deny', status: 503 }
      return { kind: 'allow', peer: peerOf(userId) }
    }
    if (isDesktopFilesPath(path)) {
      // B-2:与 wrapped 同口径——产品会话 + admin + per-user eterna-user Peer
      // (策略面未就绪 503,绝不退回 owner)。
      if (!muxActive && !retryPolicy()) return { kind: 'deny', status: 503 }
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { kind: 'deny', status: 401 }
      if (deps.store.getUserById(userId)?.role !== 'admin') return { kind: 'deny', status: 403 }
      if (typeof createPeerFn !== 'function') return { kind: 'deny', status: 503 }
      return { kind: 'allow', peer: peerOf(userId) }
    }
    if (isMcpManagerPath(path)) {
      if (!muxActive && !retryPolicy()) return { kind: 'deny', status: 503 }
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { kind: 'deny', status: 401 }
      if (deps.store.getUserById(userId)?.role !== 'admin') return { kind: 'deny', status: 403 }
      if (typeof createPeerFn !== 'function') return { kind: 'deny', status: 503 }
      return { kind: 'allow', peer: peerOf(userId) }
    }
    if (isTerminalUnaryPath(path) || isWorkspaceFilesUnaryPath(path) || isAgentPresetsPath(path)) {
      if (!muxActive && !retryPolicy()) return { kind: 'deny', status: 503 }
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { kind: 'deny', status: 401 }
      if (typeof createPeerFn !== 'function') return { kind: 'deny', status: 503 }
      return { kind: 'allow', peer: peerOf(userId) }
    }
    if (path === MUX_PATH) {
      // WP3.1 fail-closed:官方认证已过仍必须策略面就绪(503)且产品会话有效(401);
      // 绝不退回官方 owner Peer。
      if (!muxActive && !retryPolicy()) return { kind: 'deny', status: 503 }
      const userId = eternaUserOf(deps, request)
      if (userId === undefined) return { kind: 'deny', status: 401 }
      if (typeof createPeerFn !== 'function') return { kind: 'deny', status: 503 }
      return { kind: 'allow', peer: peerOf(userId) }
    }
    // WP3.1:其余 /api/* required 路径:官方认证已过 + 产品会话有效后放行官方
    // 认证 Peer(owner);guard fetch 路由在 handler 内再做 cookie 身份与归属裁决。
    // 裸知识库管理网关面一律 403(守卫路由 /api/knowledgeAdmin/* 独占)。
    const userId = eternaUserOf(deps, request)
    if (userId === undefined) return { kind: 'deny', status: 401 }
    if (isBareKnowledgeAdminPath(path)) return { kind: 'deny', status: 403 }
    return base
  }

  return {
    wrapped: true,
    get muxActive() { return muxActive },
    retryPolicy,
    authorize,
    dispose: () => {
      ;(connection as { admit: unknown }).admit = admitFn
      for (const peer of peers.values()) { try { void peer.dispose() } catch { /* 常驻 Peer 尽力而为 */ } }
      peers.clear()
      const disposePolicyFn = disposePolicy as (() => void) | undefined
      disposePolicyFn?.()
    },
  }
}
