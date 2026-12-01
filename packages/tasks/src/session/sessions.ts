/**
 * Sessions——orchestrator 与 worker 两条 DSH session 的生命周期与消息投递面
 * (35 号 A22;34 号 §2.5 sessions 行「ensure/prompt/promptedId/relay/holds 契约保留,
 * 实现按本仓 DSH session 面重写」;A0 评审 tasks-engine-review.md §5-C11 宿主面钉住)。
 *
 * 真实 seam(A0 §5-C11:resolveAgent/create/rename/agents/workspaceRegistry/
 * permissionPresets/sessionPersistence 在 DSH 0.2.2-rc.1 全部存在且签名与 SA 用法
 * 吻合;逐字签名见其 §5 表,编译期钉住见 tests/types.seam-pin.ts):
 * - `ensure(id, cwd, title, role)`(SA app/sessions.ts:138-155 同路径):resolveAgent
 *   → `'session/not-found'` 判新建 → `workspaceRegistry.create(cwd)`(标题解耦:rc.1
 *   的 create 同 canonical path 幂等复用既有登记且不改其 title,workspace 标题回落宿主
 *   缺省=目录末段,会话标题不作 workspace 标题)→
 *   `sessionController.create({ sessionId, workspaceId, agentPreset })`(rc.1 的
 *   SessionCreateRequest.agentPreset「replacing a reused Session's recorded preset」
 *   即 SA 的 preset 重选兜底)→ 复解析 → `permissionPresets.set(session, preset)`
 *   (A4 拍板 v1 现有沙箱旋钮;缺省 workspace-write,见 permissionPreset 注)→
 *   `roleModel` 播种(46 号:A25 双角色模型设置的消费面——每角色现读 settings,
 *   非 null 即 `agent.model.select` 落定下一步,首轮第一步即生效;null=不覆写随宿主
 *   默认)→ `rename(sessionId, title)`;
 * - worker session id 约定 `worker-<ticketId>`(SA dsh.ts:24;executor/dsh.ts 定义)保留;
 *   worker session cwd 一律由调用方(executor)从租户 realm 工作区派生(A22 交付原文
 *   「worker session 一律建在租户 realm 工作区内」;R4 目录 `.ticket/<id>/`)。
 * - 投递幂等(A0 §2-C8/处置 D3「AgentDelivery at-most-once 模式照搬」):消息 id 自
 *   requestId 确定(每次重试同一 id);已入史(session/event 实时跟踪 ∪
 *   sessionPersistence 持久史逐页回读)或已在 inbox 等待的不重发;投递落定后再 flush
 *   持久化——重启后同一 requestId 恒至多一次(SA app/delivery.ts 重写级校对移植)。
 *
 * 宿主服务面(本文件 `SessionHostPorts`)为结构端口:glue 组合层按 access 包
 * tenant.ts `serviceOf`(ctx.reflect 反射,audit-bridge 同款惯例)从宿主 ctx 取
 * 'sessionController'/'workspaceRegistry'/'permissionPresets'/'sessionPersistence'
 * 适配注入(tasks 不 import 其服务实例,34 号 §1 依赖方向行「接线经端口注入」);
 * 签名逐字对齐 A0 §5 实测的 0.2.2-rc.1 面,形状漂移由 fixtures/host.ts 的假件
 * (按同一结构实现)与 types.seam-pin.ts 看护。
 *
 * 消息源(kind 'eterna-tasks')仿 SA 'dsh-superagent' 源声明:投递的消息永不被人写的
 * 消息混淆;executor 的 inputsRead 订阅按同一 kind 识别(见 executor/dsh.ts)。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, type ContextFormed } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { key } from '../core/ids.ts'
import type { ModelRef } from '../core/model.ts'
import type { Effects } from '../effects/effects.ts'
import type { RoleModel } from '../policy/settings.ts'

/** 本包投递的消息在 DSH 里的生产者身份(executor 的 inputsRead 订阅按它识别)。 */
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'eterna-tasks': { kind: 'eterna-tasks' } & ContextFormed
  }
}

/**
 * 宿主 session 服务面的结构端口(A0 §5-C11 钉住的 0.2.2-rc.1 签名;glue 以
 * ctx.reflect 反射适配注入,签名漂移即 fixtures/verify 的结构断言失败):
 * - `controller`:SessionController 的调用面(resolveAgent/create/rename;错误分支
 *   按 `code` 判别——「Discrimination is always by `code`,never by instanceof」,
 *   RemoteError 本体 extends Error 故原样可抛);`'session/not-found'` 是新建判据,
 *   其余错误原样抛出;
 * - `workspaces`:WorkspaceRegistry.create(path, title?) → { id, path, title }
 *   (rc.1 index.d.ts:146;title 仅新建时生效,同 path 幂等复用既有登记且不改其 title——
 *   ensure 只传 path,workspace 标题回落宿主缺省,与会话标题解耦);
 * - `permissions`:PermissionPresetService.set(session, name)(rc.1 index.d.ts:177);
 * - `persistence`:SessionPersistence.flush() + open(id, 'read') → 句柄
 *   read(offset, length) → { events } / close()(rc.1 index.d.ts:133/145、
 *   handle.d.ts:75;close 即唯一释放面,Symbol.asyncDispose 委托于它)。
 */
/** 宿主 Remote 失败面(判别恒按 `code`,「Discrimination is always by `code`, never by instanceof」)。 */
export interface RemoteErrorSeam extends Error {
  readonly code: string
}

export interface SessionHostPorts {
  readonly controller: {
    resolveAgent(sessionId: SessionId): Promise<{ readonly agent: Agent } | { readonly error: RemoteErrorSeam }>
    create(request: {
      readonly sessionId?: SessionId
      readonly workspaceId?: string
      readonly cwd?: string
      readonly agentPreset?: string
    }): Promise<{ readonly sessionId: SessionId; readonly agentPreset?: string }>
    rename(request: { readonly sessionId: SessionId; readonly title: string }): Promise<{ readonly title: string }>
  }
  readonly workspaces: {
    create(path: string, title?: string): Promise<{ readonly id: string; readonly path: string; readonly title: string }>
  }
  readonly permissions: {
    set(session: Session, name: string): void
  }
  readonly persistence: {
    flush(): Promise<void>
    open(id: SessionId, access: 'read'): Promise<{
      read(offset?: number, length?: number): Promise<{ readonly events: readonly unknown[] }>
      close(): Promise<void>
    }>
  }
}

/** `prompt` 在 `requestId` 下投递的消息 id——每次重试都是同一个(SA messageId 同构)。 */
export const messageId = (requestId: string): ReturnType<typeof MessageId> => MessageId(`eterna-tasks:${requestId}`)

/**
 * master 会话的缺省 id 约定:`orchestrator-<realm>`(★master 会话引导,2026-11-18 出票端到端
 * 三断点①;SA app/runtime.ts:104 `orchestrator-${key(stateDir)}` 同构——确定性派生 + KV
 * 持久,重启复用同一 id;worker 侧 `worker-<ticketId>` 约定的主会话半边)。仅宿主 session
 * 面在场且 config/KV 三处皆缺席时由装配派生;config/sessionHost 显式注入的 id 原样采信。
 */
export const masterSessionId = (realm: string): string => `orchestrator-${realm}`
/** master 会话标题(Sessions.ensure 的 rename 半边;SA ensure(masterId, …, 'dsh-superagent orchestrator') 同构)。 */
export const MASTER_SESSION_TITLE = 'eterna-tasks orchestrator'

/** 会话角色:orchestrator(主会话)或 worker(工单的 Executor session)。 */
export type SessionRole = 'orchestrator' | 'worker'

/**
 * ★60 号 WP5(60 §8.2):worker 会话的启动规格——由工单 `Execution` 派生。
 * `presetId` 来自 WorkerProfile 注册表(平台资产),`model` 是 accept 时冻结的快照,
 * `profileSection` 是工作类型专属能力段文本。三者都由 executor 显式传入,
 * 不靠 `agent/created` 事后静默补选(60 §8.2 明令)。
 */
export interface WorkerLaunchSpec {
  readonly presetId?: string
  readonly model?: ModelRef
  readonly profileSection?: string
}

/** Sessions 的宿主依赖。 */
export interface SessionsHost {
  /** DSH Cordis context:agents 注册表(ctx.agents)与其事件。 */
  readonly context: Context
  /** 宿主 session 服务面(结构端口,见 `SessionHostPorts` 注)。 */
  readonly ports: SessionHostPorts
  /** 持久 effect 队列:relay 经它按序投递到主会话。 */
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  /** 主会话(orchestrator)的 session id(装配注入)。 */
  readonly masterId: string
  /** 宿主生命周期信号:停止后拒绝投递。 */
  readonly lifetime: AbortSignal
  /** 各角色创建 session 时选用的 agent preset 名(A25 cordis.patch.yml 落地后由装配注入;未注入用宿主默认)。 */
  readonly presets?: Partial<Record<SessionRole, string>>
  /**
   * 各角色的 system prompt 文本(R22 接线面;装配注入):ensure 时经该 agent 自己的
   * `agent.ctx.systemPrompt.section` 注册(additive,order 0,与 SA decorate 同位——
   * per-agent 注册归 agent.ctx,全局注册会撞 dsh-system-prompt 的同名守卫;每次模型
   * 请求以 provider 现算,Policy 段随 settings 热改)。缺席/返回 undefined = 不注册、
   * 会话随宿主 prompt(缺省降级形态)。
   */
  readonly rolePrompt?: (role: SessionRole) => string | undefined
  /** 各角色的模型播种面(46 号;A25 role-models 语义的消费端):每次 ensure **现读**
   * (装配注入 settings 派生 getter,设置热生效,无需重启),非 null 经
   * `agent.model.select` 覆写该会话下一步的模型;null/缺席 = 不播种、随宿主会话默认
   * (/api/session/modelCatalog 里人选的默认模型)——与 SA initializeRoleModel 的
   * 「模型缺席即不播种」同一语义。 */
  readonly roleModel?: (role: SessionRole) => RoleModel | null
  /** 建会话写入的权限 preset 名(A4 拍板 v1 现有沙箱旋钮;缺省 'workspace-write'——worker
   * 要在租户工作区写工单目录,workspace-write 正是其语义;★2026-11-18 改缺省:SA 同款
   * 'danger-full-access' 非标准部署 preset(permission-presets 按部署 config.presets 配置,
   * 标准面仅 read-only/workspace-write),worker 首启即 `permission: unknown preset` 失败
   * (M4 真实链路实测);glue 可按部署显式覆写)。 */
  readonly permissionPreset?: string
}

/** 每个 session 的已入史消息 id 集合:实时跟踪 ∪ 持久史回读,按 Session 对象跟踪。 */
interface SeenState {
  ids: Set<string>
  /** 持久史回读的一次性装载(SA delivery.ts loaded 同款);失败置回 undefined 允许重试。 */
  loaded?: Promise<Set<string>> | undefined
}

/** 「消息被回合收走」的等待者(`promptHeld` 的 resolve/reject 面)。 */
interface ClaimWaiter {
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

/**
 * 取、建 orchestrator 与 worker 的 DSH session,并按 requestId 幂等地向其投递消息;
 * 主会话的 relay 经 `Effects` 有序排队。Executor、装配面与人行路由用它 ensure
 * session、投递去重消息、处理 relay。
 */
export class Sessions {
  private readonly ctx: Context
  private readonly host: SessionsHost
  /** 每 session 的已入史消息 id(实时 ∪ 持久),按 Session 对象跟踪(SA delivery.ts seen 同构)。 */
  private readonly seen = new WeakMap<Session, SeenState>()
  /**
   * 等待「消息被 session 回合收走」的 waiter,键 = `<sessionId>\0<messageId>`。
   * 只服务 `promptHeld`(候选卡:入 inbox 不等于已送达,被回合 claim 才起 deadline)。
   */
  private readonly claimWaiters = new Map<string, Set<ClaimWaiter>>()
  /** 每 agent 已注册的角色 section(ensure 幂等半边:同一 agent 重复 ensure 不重复注册)。 */
  private readonly roleSections = new WeakSet<Agent>()
  private readonly disposers: (() => void)[] = []
  constructor(host: SessionsHost) {
    this.host = host
    this.ctx = host.context
    // relay 按入队序一次一个地投给主会话(SA Sessions 构造器同款 ordered handler)。
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    // 实时半边:本包消息被 session 纳入步骤(session/event)即记入已持有
    // (SA AgentDelivery 构造器同款;持久半边见 loadHistory)。
    this.disposers.push(this.ctx.on('session/event', (session, event) => {
      if (event.type !== 'user/message' || event.data.source.kind !== 'eterna-tasks') return
      const id = String(event.data.id)
      this.seenStateFor(session).ids.add(id)
      this.settleClaimed(session.id, id)
    }))
    // 回合领取(inbox claim)才是「消息已进入回合」的时刻——宿主 0.2.2 的类型面原文:
    // claimed 的消息被纳入该回合;若 pre-step 拒绝,它既不 discarded 也不再发 user/message,
    // 回合无 step 收口(故只等 session/event 会漏掉被拒的领取,promptHeld 会永挂)。
    this.disposers.push(this.ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      if (message.source.kind !== 'eterna-tasks') return
      this.settleClaimed(agent.session.id, String(message.id))
    }))
    // 人从队列删除(或宿主 clear inbox):该次投递已被消费——记为已持有(同一 requestId
    // 不重发),并结束等待;deadline 起算后由超时重排兜底,不留下永挂的 assessment effect。
    this.disposers.push(this.ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      if (message.source.kind !== 'eterna-tasks') return
      const id = String(message.id)
      this.seenStateFor(agent.session).ids.add(id)
      this.settleClaimed(agent.session.id, id)
    }))
    // 关停:等在 claim 上的投递立即拒绝(Effects.drain 不能等一条永远不会被 claim 的消息)。
    const abort = (): void => {
      const error = new Error('Sessions 已关停:候选卡投递等待中止')
      for (const waiters of [...this.claimWaiters.values()]) for (const waiter of [...waiters]) waiter.reject(error)
      this.claimWaiters.clear()
    }
    this.host.lifetime.addEventListener('abort', abort, { once: true })
    this.disposers.push(() => { this.host.lifetime.removeEventListener('abort', abort) })
  }
  /**
   * 取或建 session `id`,工作区为 `cwd`(A22「worker session 一律建在租户 realm 工作
   * 区内」——cwd 由调用方(executor)从 store.workspaceDir 派生 R4 目录):
   * resolveAgent 已有即取(宿主重启后由它 resume 持久化的会话);`session/not-found`
   * 则建 workspace → create(sessionId + agentPreset) → 复解析;再写权限 preset 与标题。
   *
   * ★60 号 WP5:可选 `spec` 让调用方(executor)按工单的 `Execution` 指定本会话的
   * preset 与冻结模型——媒体类工单必须用 `eterna-image-gen`/`eterna-video-gen` 起会话,
   * 不能继承通用 worker preset 再靠 `agent/created` 事后静默改选(60 §8.2 末三条)。
   * 缺席时行为与旧形态完全一致(角色缺省 preset + settings 角色模型播种)。
   * @throws resolveAgent/create 的宿主错误(仅 'session/not-found' 被新建路径消费)。
   */
  async ensure(id: string, cwd: string, title: string, role: SessionRole, spec?: WorkerLaunchSpec): Promise<Agent> {
    const { controller, workspaces, permissions } = this.host.ports
    let result = await controller.resolveAgent(SessionId(id))
    if ('error' in result && result.error.code === 'session/not-found') {
      // workspace 标题与会话标题解耦(43-M4 §四『workspace 组名重名』根因):rc.1 的
      // create 同 canonical path 幂等复用且 title 仅新建时生效,这里只登记 cwd——
      // workspace 标题回落宿主缺省(目录末段);会话标题照旧走下方 rename。
      const workspace = await workspaces.create(cwd)
      // ★60 号 WP5:工单执行面指定的 preset 优先(媒体类按 profile 起会话);
      // 缺席回角色缺省 preset(旧形态)。
      const preset = spec?.presetId ?? this.host.presets?.[role]
      await controller.create({ sessionId: SessionId(id), workspaceId: workspace.id,
        ...(preset !== undefined ? { agentPreset: preset } : {}) })
      result = await controller.resolveAgent(SessionId(id))
    }
    if ('error' in result) throw result.error
    // 角色模型播种(46 号):新建与复用(重启 resume)同走此处——设置在场即该角色恒用
    // 此模型(每次 ensure 现读,热改下一次 ensure 生效);select 早于任何投递,首轮第一步
    // 即捕获该选择(宿主 pre-step 的 model.current() 捕获时点,thinking-auto 同款纪律)。
    // ★60 号 WP5:执行面冻结了模型快照时以快照为准(旧工单不因账号策略热改而换模)。
    this.seedModel(result.agent, role, spec?.model)
    // 角色 prompt section(R22):新建与复用同走此处,每 agent 恰一次——主会话按标准
    // preset 创建/复用时(工单 worker 每票新建天然带角色 preset),角色纪律以 additive
    // section 投递,主会话不再缺「你是 orchestrator/## dispatch」而自行派 subagent。
    this.registerRoleSection(result.agent, role, spec?.profileSection)
    permissions.set(result.agent.session, this.host.permissionPreset ?? 'workspace-write')
    await controller.rename({ sessionId: SessionId(id), title })
    return result.agent
  }
  /**
   * 把角色模型落到该 session 的下一步(46 号 §二;宿主 `Agent.model.select` 结构面):
   * - 未配置(roleModel 缺席或返回 null)= 不播种——随宿主会话默认(UI 里选的默认
   *   模型),这是缺省形态,任何工单都不因配置缺席改变路由;
   * - 已配置 = 覆写:`select` 对同档是原子 no-op(不产生事件噪音),异档落
   *   `model/selection` 事件;已入史换档时宿主 pre-step 会补一条 model changed 提示语
   *   (仅当既有 request/header 已用过别的路由,新会话首轮无提示);
   * - 结构面缺席(stub 假件/未实现 model 的 Agent)或 select 抛错时 fail-neutral:
   *   记一条 warn 跳过,不阻断 ensure(权限/标题半边照旧)——角色模型是增强面,
   *   不能成为建会话的硬依赖。
   */
  private seedModel(agent: Agent, role: SessionRole, frozen?: ModelRef): void {
    // ★60 号 WP5:执行面快照优先——旧工单重启/resume 用它自己的快照,不随账号策略热改。
    const model = frozen ?? this.host.roleModel?.(role)
    if (model === null || model === undefined) return
    const surface = (agent as unknown as {
      readonly model?: {
        readonly select?: (selection: {
          readonly provider: string
          readonly model: string
          readonly reasoningEffort?: string
        }) => void
      }
    }).model
    const select = surface?.select
    if (select === undefined) return
    try {
      // 三键原样落定;exactOptionalPropertyTypes 下可选档位按「在场才带」装配。
      select.call(surface, { provider: model.provider, model: model.model,
        ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }) })
    } catch (error) {
      // 宿主 logger 机会读取(plugin.ts 同款结构面;测试 ctx 可缺席,缺席静默)。
      const logger = (this.ctx as unknown as {
        readonly logger?: { readonly warn?: (...args: unknown[]) => void }
      }).logger
      logger?.warn?.(`[tasks] 角色模型 ${role} 播种失败(${model.provider}/${model.model}):${String(error)}`)
    }
  }
  /**
   * 把角色 prompt 注册到该 agent 自己的 ctx(R22;SA decorate 同位):`agent.ctx`
   * 的 systemPrompt 是 per-agent 作用域层——全局注册同名会被 dsh-system-prompt 的
   * 同名守卫拒绝(其报错原文即指引「register through that agent's agent.ctx」)。
   * - section 为 provider(每次装配现算):Policy 段按当前 settings 现算,设置热改
   *   下一次装配即生效,无需重启或重注册;
   * - additive order 0:与部署 persona 前缀同段位区(asc 拼接,同名并列按名序)——
   *   角色纪律排在 harness 身份之后、工具段之前,不遮蔽也不被遮蔽;
   * - 幂等:WeakSet 按 agent 去重(重启 resume 会重走 ensure,实时集合清零后靠它
   *   不重复注册);同 agent 已有本名 section 时 dsh 会抛,落 catch 同样 fail-neutral;
   * - 结构面缺席(fixture 假件/宿主未装配 system-prompt)或注册抛错:记 warn 跳过,
   *   不阻断 ensure(权限/标题半边照旧)——角色 prompt 是增强面,不是建会话硬依赖。
   */
  private registerRoleSection(agent: Agent, role: SessionRole, extra?: string): void {
    const composed = this.host.rolePrompt?.(role)
    // ★60 号 WP5:工作类型专属能力段(profile 的 promptSection 文本)——与角色段同名
    // 幂等面合并,不重复注册第二个 section(全局层同名会撞守卫)。
    const text = [composed, extra].filter(part => part !== undefined && part !== '').join('\n\n')
    if (text === '' || this.roleSections.has(agent)) return
    const surface = (agent as unknown as {
      readonly ctx?: {
        readonly systemPrompt?: {
          readonly section?: (section: {
            readonly name: string
            readonly order: number
            readonly text: string | (() => string)
            readonly interpolate?: boolean
          }) => () => void
        }
      }
    }).ctx
    const systemPrompt = surface?.systemPrompt
    const section = systemPrompt?.section
    if (systemPrompt === undefined || section === undefined) return
    try {
      const dispose = section.call(systemPrompt, {
        name: `eterna-tasks:role-${role}`,
        order: 0,
        // provider 现算:每次装配重新组合(Policy 段按当前 settings),宿主每个 agent
        // 各自装配,互不串写;空段(团队段全空不会发生——固定段恒在)返回原文组合。
        text: () => this.host.rolePrompt?.(role) ?? '',
        interpolate: false,
      })
      this.roleSections.add(agent)
      this.disposers.push(dispose)
      // 装配日志(生产 boot 可见):R22 验证面——主会话/worker 首次 ensure 即应有本行。
      const logger = (this.ctx as unknown as {
        readonly logger?: { readonly info?: (...args: unknown[]) => void }
      }).logger
      logger?.info?.(`[tasks] 角色 prompt section(${role}) 已注册 session=${agent.id}(additive order 0)`)
    } catch (error) {
      // 宿主 logger 机会读取(seedModel 同款;测试 ctx 可缺席,缺席静默)。
      const logger = (this.ctx as unknown as {
        readonly logger?: { readonly warn?: (...args: unknown[]) => void }
      }).logger
      logger?.warn?.(`[tasks] 角色 prompt section(${role}) 注册失败,会话随宿主 prompt:${String(error)}`)
    }
  }
  /**
   * session `sessionId` 是否已持有 `requestId` 的消息(在 inbox 里等,或已入史)。
   * session 不存在返回 false(SA holds 同款——不存在的会话谈不上持有)。
   */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.host.ports.controller.resolveAgent(SessionId(sessionId))
    if ('error' in result) return false
    const seen = await this.seenOf(result.agent)
    return this.holdsMessage(result.agent, seen.ids, key(requestId))
  }
  /**
   * 按 `requestId` 幂等投递一条消息:到下一回合(queue)、当前回合(steer),或以
   * `{ inject }` 注入史中而不唤醒;已在 inbox 或已入史(含持久史回读)的不重发。
   * `authorize` 在投递前、`accepted` 在(唯一一次)投递落下后调用——executor 用前者
   * 撤销过期的启动授权;投递落定后 flush 持久化(SA delivery.ts send 同序)。
   * @throws session 不存在或已被处置、或宿主错误时。
   */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string },
    authorize?: () => void, accepted?: () => void): Promise<void> {
    this.host.lifetime.throwIfAborted()
    const result = await this.host.ports.controller.resolveAgent(SessionId(sessionId))
    if ('error' in result) throw result.error
    const agent = result.agent
    // 投递目标已被处置(经 Web UI 删除等):重试无意义,让上层按失败处理。
    if (this.ctx.agents.get(agent.id) !== agent) throw new Error(`Session ${sessionId} 已被处置,投递目标失效`)
    const seen = await this.seenOf(agent)
    this.host.lifetime.throwIfAborted()
    authorize?.()
    this.send(agent, seen, key(requestId), text, mode)
    accepted?.()
    // 收据半边:投递落定后冲刷持久化,重启后的回读才不漏这条(SA delivery.ts 同款)。
    await this.host.ports.persistence.flush()
  }
  /**
   * 按 `requestId` 幂等投递一条消息,并等到它**被 session 的回合收走**(`agent/inbox/claimed`
   * 或已入史)才 resolve——候选卡「送达才起 deadline」的接缝:
   * - 只入 inbox(`followup`)不算送达:忙碌的主会话把卡排在下一回合时,评估不被超时消耗
   *   (修复 2026-11-19 生产「同一触发每 120s 超时重投、排队区累积多张卡」);
   * - 已被回合 claim 或已在史中即立刻 resolve(重试同一 requestId 不重发);
   * - 人从队列删除(discarded)按已消费处理(记入已持有并 resolve,超时重排兜底);
   * - 关停(装配逆序的 lifetime.abort)拒绝等待,Effects.drain 不被永挂的 handler 拖住。
   * 幂等与持久化半边与 `prompt` 完全同序(已持有不重发、投递落定后 flush)。
   * @throws session 不存在或已被处置、宿主错误、或等待期间关停。
   */
  async promptHeld(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer'): Promise<void> {
    this.host.lifetime.throwIfAborted()
    const result = await this.host.ports.controller.resolveAgent(SessionId(sessionId))
    if ('error' in result) throw result.error
    const agent = result.agent
    if (this.ctx.agents.get(agent.id) !== agent) throw new Error(`Session ${sessionId} 已被处置,投递目标失效`)
    const deliveryId = key(requestId)
    const id = String(messageId(deliveryId))
    // 先登记 waiter,再装载持久史/投递:消息可能在回读期间被回合收走(事件早于登记即漏)。
    const claim = this.awaitClaim(agent.session.id, id)
    try {
      const seen = await this.seenOf(agent)
      this.host.lifetime.throwIfAborted()
      // 已入史 = 早已进入回合:立刻视为送达(重试同一 requestId 不重发)。
      if (seen.ids.has(id)) return
      this.send(agent, seen, deliveryId, text, mode)
      // 收据半边:投递落定后冲刷持久化(与 prompt 同序;消息仍在 inbox 也不丢)。
      await this.host.ports.persistence.flush()
      this.host.lifetime.throwIfAborted()
      await claim.done
    }
    finally { claim.dispose() }
  }
  /** `prompt` 在 `requestId` 下投递的消息 id:DSH 的 inbox 事件以它点名消息。 */
  promptedId(requestId: string): ReturnType<typeof MessageId> { return messageId(key(requestId)) }
  /** 排队一条到主会话的 steering relay:持久、由 Effects 重试至送达,每 requestId 至多一次。 */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** 退订宿主 session 事件(装配关停配逆用)。 */
  dispose(): void { for (const dispose of this.disposers.splice(0)) dispose() }
  /** 登记一条「被回合收走」的等待;`dispose` 撤销登记(不改变已 resolve 的 promise)。 */
  private awaitClaim(sessionId: string, deliveryId: string): { readonly done: Promise<void>; readonly dispose: () => void } {
    const waitKey = `${sessionId}\u0000${deliveryId}`
    let waiters = this.claimWaiters.get(waitKey)
    if (waiters === undefined) { waiters = new Set(); this.claimWaiters.set(waitKey, waiters) }
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const waiter: ClaimWaiter = { resolve, reject }
    waiters.add(waiter)
    // 未被 await 的 rejection(登记后走了「已入史」/抛错分支)不冒到进程级。
    void promise.catch(() => {})
    return {
      done: promise,
      dispose: () => {
        waiters.delete(waiter)
        if (!waiters.size) this.claimWaiters.delete(waitKey)
      },
    }
  }
  /** 一条消息被回合收走(claim/入史/discarded):唤醒该 session+message 的全部等待者。 */
  private settleClaimed(sessionId: string, deliveryId: string): void {
    const waitKey = `${sessionId}\u0000${deliveryId}`
    const waiters = this.claimWaiters.get(waitKey)
    if (waiters === undefined) return
    this.claimWaiters.delete(waitKey)
    for (const waiter of waiters) waiter.resolve()
  }
  /** session 是否已持有 `deliveryId` 的消息:已入史(实时/持久)或已在 inbox 等待。 */
  private holdsMessage(agent: Agent, seenIds: Set<string>, deliveryId: string): boolean {
    const id = String(messageId(deliveryId))
    return seenIds.has(id)
      || [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message =>
        message.source.kind === 'eterna-tasks' && String(message.id) === id)
  }
  /** 投递一次到所选 inbox,或不唤醒地注入史中(SA AgentDelivery.send 的重写半边)。 */
  private send(agent: Agent, seen: SeenState, deliveryId: string, text: string, mode: 'queue' | 'steer' | { inject: string }): void {
    if (this.holdsMessage(agent, seen.ids, deliveryId)) return
    const source = typeof mode === 'object'
      ? { kind: 'eterna-tasks' as const, form: 'notice' as const, summary: mode.inject }
      : { kind: 'eterna-tasks' as const, form: 'relay' as const }
    const message = freezeMessage({ id: messageId(deliveryId), role: 'user' as const, content: [{ type: 'text' as const, text }], source })
    if (typeof mode === 'object') {
      agent.inject(message)
      // inject 不经 inbox、不必然产 session/event,立即记为已持有(SA 同款)。
      seen.ids.add(String(message.id))
    }
    else if (mode === 'steer') agent.steer(message)
    else agent.followup(message)
  }
  /** 每 session 的实时状态(无则建)。 */
  private seenStateFor(session: Session): SeenState {
    let state = this.seen.get(session)
    if (!state) { state = { ids: new Set() }; this.seen.set(session, state) }
    return state
  }
  /** 每 session 的已持有全集:实时集合 ∪ 持久史回读(一次性装载,失败可重试)。 */
  private seenOf(agent: Agent): Promise<SeenState> {
    const state = this.seenStateFor(agent.session)
    state.loaded ??= this.loadHistory(agent, state).catch((error: unknown) => { state.loaded = undefined; throw error })
    return state.loaded.then((): SeenState => state)
  }
  /**
   * 持久史半边:flush 后以只读句柄逐页回读该 session 的 user/message 事件,把本包
   * 消息 id 并入实时集合——宿主重启后(进程内实时跟踪清零)由持久史兜底,同一
   * requestId 恒不重发(A0-C8「宿主无幂等投递原语,照搬 SA AgentDelivery」)。
   */
  private async loadHistory(agent: Agent, state: SeenState): Promise<Set<string>> {
    const { persistence } = this.host.ports
    await persistence.flush()
    const handle = await persistence.open(SessionId(agent.id), 'read')
    try {
      for (let offset = 0; ;) {
        const { events } = await handle.read(offset, 512)
        if (!events.length) break
        offset += events.length
        for (const event of events) {
          const data = event as { type?: unknown; data?: unknown }
          if (data.type !== 'user/message') continue
          const id = deliveryIdOf(data.data)
          if (id !== undefined) state.ids.add(id)
        }
      }
    }
    finally { await handle.close() }
    return state.ids
  }
}

/** 从一条(持久史里的)消息取本包投递的幂等键;非 'eterna-tasks' 源返回 undefined。 */
function deliveryIdOf(message: unknown): string | undefined {
  const shape = message as { source?: { kind?: unknown }; id?: unknown } | undefined
  return shape?.source?.kind === 'eterna-tasks' && typeof shape.id === 'string' ? shape.id : undefined
}
