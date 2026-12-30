/**
 * P1-T4(2026-11-11):终端租户隔离——上游实例级 wrap(同协议替换件的简化形态)。
 *
 * 与隔离计划 T4 原案(整包替换 @eterna/terminal)的差异:T2 落地后 mux 调用已换血
 * (eterna-user principal),在服务入口按 invocation principal + 归属账本校验即可拦截
 * 跨用户终端访问,零协议面风险(客户端零改动);PTY 沙箱经 ctx.sandbox.confine 包装
 * spawnTerminal(bash-sandbox 同款 seam,landlock 写边界=账号根,由 T3 边界 wrap 钳定)。
 * 防漂移由 fixture 测试钉 10 方法名(rc.5 增 watch,rc.2 增 handBack)。
 *
 * 上游事实(2026-11-11 实核;2026-11-20 rc.5 W5 门禁复核修订):
 * - 客户端每方法首参=sessionId(client.js:199/272/315,wire agentId)——攻击者可控;
 * - ~~terminal/* 无 session 资源注册~~ **rc.5 已不成立**:六方法的资源逐会话
 *   (agent lookup→session、list 具名 sessionId),网关对非 owner Peer 会 decide;
 *   但**身份面变了**:`ctx.invocation` 不再直挂 principal,而是 `invocation.peer.principal`
 *   (dsh-api-gateway lib/index.js 的 GatewayInvocation;typert-protocol
 *   principalOf=invocation?.peer.principal),旧读法恒 undefined=整条校验静默失效
 *   (TERM-004 跨租户读 cwd/shells 的根因)。另:`/api/terminal/*` 一元请求经
 *   connection.admit 恒 owner Peer,必须在 mux.ts 的 admit 包装换血成 eterna-user
 *   Peer 才能让本守卫拿到身份;
 * - spawnTerminal 不经沙箱(subprocess-local lib/index.js:1618 直调 node-pty)→
 *   终端内 cd / 写 /tmp 本可成功,经 confine 后 landlock 写边界=账号根。
 *
 * 不变式(设计文档 85 §10 / PR #261 评审 C4):非 @Remote 方法(openForAgent /
 * readScreen / inspectActivity)不在 RPC 描述符表内、无调用方 principal,无法被
 * Remote 面直接调用;它们只能经被暂停的终端工具(installTerminalToolPause)到达。
 * 若未来上游把它们挂上 Remote 面或新增终端工具,必须同步扩展
 * TERMINAL_METHODS / TERMINAL_TOOL_NAMES 与对应测试。
 */
export interface TerminalDeps {
  readonly sessionOwner: (sessionId: string) => number | undefined
  readonly accountOf: (userId: number) => string | undefined
}

/** 上游 10 方法(rc.5 增 watch、rc.2 增 handBack;防漂移:tests/terminal-tenant.spec.ts 与 typert.host 方法表对账)。
 *  watch 是 rc.5 新增的会话级流(sessionId 具名参数),必须同时进 mux 会话流守卫。
 *  handBack 是 rc.2 新增 direct 方法(首参 agent lookup→session),同样逐会话。 */
export const TERMINAL_METHODS: readonly string[] = [
  'environment', 'shells', 'list', 'create', 'close', 'rename', 'handBack', 'attach', 'retain', 'watch',
] as const

interface InvocationLike {
  /** alpha.3 旧形态:principal 直挂 invocation。 */
  readonly principal?: { readonly kind?: string; readonly userId?: number }
  /** rc.5 形态:GatewayInvocation 只暴露 peer(dsh-api-gateway lib/index.js:1653-1662
   *  字段 request/service/peer/signal/uplink_;身份在 peer.principal,
   *  typert-protocol lib/index.js:294 principalOf = invocation?.peer.principal)。 */
  readonly peer?: { readonly principal?: { readonly kind?: string; readonly userId?: number } }
}

interface TerminalServiceLike {
  readonly ctx?: { readonly invocation?: InvocationLike }
  readonly [method: string]: unknown
  /**
   * cordis 服务经 ctx 追踪(tracker.associate=name):方法以调用方(网关
   * receiverContext,内含 invocation)上下文执行,故 `this.ctx.invocation`
   * 才是本次 Remote 调用的身份面(上游 terminal-controller lib/index.js:1316
   * 读法同构)。实例自身的 ctx 是定义侧上下文,恒无 invocation。
   */
}

/**
 * 结构化远程错误形态(同 preset-guard.ts 的 guardRemoteError):上游 api-gateway 的
 * rpcFailure 只在错误带 `isDSHRemoteError === true` + 字符串 code 时才透传业务错误码,
 * 否则一律折成 `gateway/internal`(客户端看不到 terminal/paused / terminal/tenant-denied)。
 * 这里按 typert-protocol RemoteError 的跨 realm 结构标记构造,不新增运行时依赖。
 */
type TerminalRemoteErrorLike = Error & {
  readonly code: string
  readonly details: Record<string, unknown>
  readonly isDSHRemoteError: true
}

/** 临时止血(设计文档 85):网页终端暂停时所有终端方法统一抛出的中文说明。 */
export const TERMINAL_PAUSED_REASON = '终端暂时停用'

/** 上游终端相关工具(rc.2 实核):dsh-tool-terminal 6 个 + dsh-terminal-panel 2 个(后者
 *  仅在 readUserTerminals=true 注册;模板设 false,保险一并拒绝)。 */
export const TERMINAL_TOOL_NAMES: readonly string[] = [
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  'user_terminal_list', 'user_terminal_read',
] as const

function terminalRemoteError(code: string, message: string, details: Record<string, unknown> = {}): TerminalRemoteErrorLike {
  const error = new Error(message) as Error & {
    code: string
    details: Record<string, unknown>
    isDSHRemoteError: true
  }
  error.name = 'RemoteError'
  error.code = code
  error.details = details
  error.isDSHRemoteError = true
  return error
}

function tenantDenied(): TerminalRemoteErrorLike {
  return terminalRemoteError('terminal/tenant-denied', '终端不存在或不属于你的会话')
}

function terminalPaused(): TerminalRemoteErrorLike {
  return terminalRemoteError('terminal/paused', TERMINAL_PAUSED_REASON)
}

export type TerminalPauseDecision = { kind: 'deny'; reason: string } | { kind: 'allow' }

/**
 * 临时止血(设计文档 85):终端相关工具在 tools/pre-execute 一律拒绝(对所有账号、
 * 有无会话/owner 都拒绝,先于路径钳制)。返回 disposer;措施关闭时不安装。
 */
export function installTerminalToolPause(
  on: (
    event: 'tools/pre-execute',
    listener: (exec: { readonly name: string }, next: () => Promise<TerminalPauseDecision>) => Promise<TerminalPauseDecision>,
  ) => () => void,
  audit: (tool: string) => void,
): () => void {
  const blocked: ReadonlySet<string> = new Set(TERMINAL_TOOL_NAMES)
  return on('tools/pre-execute', async (exec, next) => {
    if (!blocked.has(exec.name)) return next()
    audit(exec.name)
    return { kind: 'deny', reason: TERMINAL_PAUSED_REASON }
  })
}

/** 从方法参数提取 sessionId:list 首参是字符串;其余首参是 agent(带 .session.id)。 */
function sessionIdOf(args: readonly unknown[]): string | undefined {
  const first = args[0] as { session?: { id?: string } } | string | undefined
  if (typeof first === 'string') return first
  return first?.session?.id
}

/** 调用方身份面:rc.5 `invocation.peer.principal` 优先,alpha.3 `invocation.principal` 兜底。 */
function principalOf(invocation: InvocationLike | undefined): { readonly kind?: string; readonly userId?: number } | undefined {
  if (invocation === undefined) return undefined
  return invocation.peer?.principal ?? invocation.principal
}

/** 读 `this` 或服务实例上的 invocation(调用点上下文优先——见 TerminalServiceLike 注释)。 */
function invocationOf(holder: unknown, fallback: TerminalServiceLike): InvocationLike | undefined {
  const fromCallSite = (holder as { ctx?: { invocation?: InvocationLike } } | undefined)?.ctx?.invocation
  if (fromCallSite !== undefined) return fromCallSite
  return fallback.ctx?.invocation
}

/**
 * 服务入口租户校验:eterna-user principal 只能访问归属会话的终端。
 * owner Peer(本地流)与非 eterna principal 原样放行。
 * 临时止血(设计文档 85):options.paused=true 时先于租户校验对所有 10 个方法
 * 抛 `terminal/paused`(中文「终端暂时停用」),对可信账号/owner/无 principal 同样拒绝。
 * 返回 disposer。
 */
export function rawServiceOf(service: unknown): object | undefined {
  if (service === null || service === undefined) return undefined
  if (typeof service !== 'object' && typeof service !== 'function') return undefined
  let raw: unknown
  try {
    raw = Reflect.get(service, Symbol.for('cordis.original'))
  } catch {
    raw = undefined
  }
  if (raw !== null && (typeof raw === 'object' || typeof raw === 'function')) return raw
  return service
}

export function installTerminalTenant(
  deps: TerminalDeps,
  terminalService: TerminalServiceLike | undefined,
  options: { readonly paused?: boolean } = {},
): (() => void) | undefined {
  // M-1(PR #261 第二轮评审):`ctx.reflect.get`/`ctx.provide` 返回的是 Cordis 的
  // traceable Proxy——对函数属性的每次读取都会生成新 shadow,写回/比较相等都应
  // 落在 `Symbol.for('cordis.original')` 指向的原始实例上,否则 WeakMap 幂等键
  // 不稳定且 dispose 的 `=== guarded` 还原校验失效。
  const raw = rawServiceOf(terminalService) as (TerminalServiceLike & Record<string, unknown>) | undefined
  if (raw === undefined) return undefined
  const slots = raw as unknown as Record<string, unknown>
  const wrapped: Array<{ readonly method: string; readonly guarded: unknown; readonly original: unknown }> = []
  for (const method of TERMINAL_METHODS) {
    const original = slots[method]
    if (typeof original !== 'function') continue
    const target = original as (...args: unknown[]) => unknown
    // 非箭头函数:网关以 receiverContext(内含 invocation)为 this 调用方法,
    // 身份面必须从调用点 this.ctx.invocation 读(实例自身 ctx 恒无 invocation)。
    // 同理,上游本体必须用**调用点的 this** 执行——bind 到服务实例会把 cordis 的
    // ctx 追踪钉在装配侧上下文,上游 `this.ctx.invocation`(attach/retain 的流面)
    // 将退化为 undefined("Terminal attachment requires a Remote invocation")。
    const guarded = function (this: unknown, ...args: unknown[]): unknown {
      if (options.paused === true) throw terminalPaused()
      const principal = principalOf(invocationOf(this, raw))
      if (principal?.kind === 'eterna-user' && typeof principal.userId === 'number') {
        const sessionId = sessionIdOf(args)
        const ownerId = sessionId === undefined ? undefined : deps.sessionOwner(sessionId)
        if (ownerId !== principal.userId) throw tenantDenied()
      }
      return Reflect.apply(target, this ?? raw, args)
    }
    try {
      slots[method] = guarded
    } catch {
      continue
    }
    wrapped.push({ method, guarded, original })
  }
  if (wrapped.length === 0) return undefined
  return () => {
    // 仅当当前方法仍是本次写入的 guarded 才恢复:若期间有其它包装者覆盖,
    // 不覆盖他人的包装(同 history-window.ts 的 === wrapped 约定)。
    for (const { method, guarded, original } of wrapped) {
      if (slots[method] === guarded) slots[method] = original
    }
  }
}

/**
 * PTY 沙箱(2026-11-20 W5 门禁修复 TERM-006):**无本地包装**,上游已自带。
 *
 * alpha.3 期 T4 在本层包装 `subprocess.spawnTerminal` 再 confine 一次;rc.5 的
 * `dsh-terminal-bash` 后端在 `BashTerminalBackend.spawn` 已用**真实 session**
 * 解析策略并 `spawnArgv` 内 confine(lib/index.js:1056-1068 + 970-979):
 *   `const policy = this.ctx.sandboxPolicy.resolve({ session: spec.owner.session })`
 *   `const argv = await spawnArgv(this.ctx, this.config, policy, spec.signal)`
 * 旧包装传的是伪 session `{id}`(只为拿 DSH_SESSION_ID),上游 `overrideOf` →
 * `sessionProjections.cellFor` 会调 `session.snapshotEvents()`,伪对象无此方法 →
 * `terminal/create` 恒 `gateway/internal: session.snapshotEvents is not a function`
 * (TERM-006/UI-006 根因);即便修好也会对已 confine 的 argv 二次 confine。
 * 写边界仍由 sandbox.ts 的 resolve wrap 钳到账号根;profile 固定 terminal-bash,
 * 该后端是唯一 spawn 入口,故本层不再包装。
 */
