/**
 * 服务面:把 store / authorize / overlap / transport 组装成一组**领域操作**,
 * 供工具面与 access 守卫路由共用同一实现(两处不可能给出不同答案)。
 *
 * ## 为什么工具与 HTTP 面共用一个服务
 * 「同一条消息,agent 发和人在面板发」必须落到同一台账、同一授权、同一通道选择。
 * 两套实现是双份漂移:改了一处忘另一处,就是"面板能发、agent 发不了"这类
 * 鬼故事。故 `presence_send` 工具与 `/access/api/presence/send` 都调
 * {@link PresenceService.sendMessage}。
 *
 * ## 租户解析为什么在这一层而不在工具层
 * 工具面的 `exec.agent` 给出会话 id,HTTP 面的身份是 cookie。两个来源都要归到
 * **同一个 account**,才能进同一个库。故 {@link PresenceService} 持有
 * `accountOfSession` 端口,由装配方注入(access 侧用账本,cordis 侧用 env 缺省)。
 *
 * ## fail-closed 的三处
 * 1. 解析不出 account → 不返回任何数据(空花名册 + 拒写),绝不退回全局库;
 * 2. 解析不出目标事实 → 不在花名册列出、不可投递;
 * 3. 授权拒绝 → 类型化 code,不改写成"成功但没送到"。
 */
import {
  authorizeDelivery,
  looksLikeAdviserSession,
  visibleInRoster,
  ADVISER_PRESET_ID,
} from './authorize.ts'
import type { PresencePorts, SessionFacts } from './host.ts'
import { findOverlaps, type OverlapCandidate } from './overlap.ts'
import type { PresenceRealmRouter } from './store/realm.ts'
import { KV, type PresenceStore } from './store/store.ts'
import {
  applySettingsPatch,
  mergeUserSettings,
  normalizeSettingsPatch,
  readUserSettings,
  type UserSettings,
  type UserSettingsPatch,
} from './user-settings.ts'
import { deliver, replayPending, type DeliveryOutcome, type ReplaySummary } from './transport.ts'
import type {
  CallerFacts,
  Claim,
  DeliveryMode,
  OverlapReport,
  PresenceConfig,
  PresenceDenialCode,
  PresenceMessage,
  PresenceMessageSource,
  PresenceVerdict,
  RosterEntry,
  TargetFacts,
} from './types.ts'

/** 环境变量:覆盖 `presence.messageSource`(部署/回归回退用)。 */
export const PRESENCE_MESSAGE_SOURCE_ENV = 'ETERNA_PRESENCE_MESSAGE_SOURCE'

/** 解析前缀开关(非法值 fail-closed 抛错,不静默回落)。 */
function parseMessageSource(raw: unknown, origin: string): PresenceMessageSource | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error(`presence.messageSource 配置非法(${origin}):仅支持 legacy|official-prefix`)
  const value = raw.trim().toLowerCase()
  if (value === '') return undefined
  if (value === 'legacy' || value === 'official-prefix') return value
  throw new Error(`presence.messageSource 配置非法(${origin}=${JSON.stringify(raw)}):仅支持 legacy|official-prefix`)
}

/** 环境变量优先于行配置;缺省 legacy(兼容旧前缀)。 */
export function resolveMessageSource(
  configured?: PresenceMessageSource,
  env: string | undefined = process.env[PRESENCE_MESSAGE_SOURCE_ENV],
): PresenceMessageSource {
  return parseMessageSource(env, PRESENCE_MESSAGE_SOURCE_ENV)
    ?? parseMessageSource(configured, 'presence.messageSource')
    ?? 'legacy'
}

/** 服务操作失败(类型化 code,不解析文案)。 */
export class PresenceFailure extends Error {
  readonly code: PresenceDenialCode | 'account-unresolved' | 'store-unavailable' | 'not-found' | 'invalid'
  constructor(code: PresenceFailure['code'], message: string) {
    super(message)
    this.name = 'PresenceFailure'
    this.code = code
  }
}

/** 服务构造依赖(全部注入,便于测试换假件)。 */
export interface PresenceServiceDeps {
  readonly router: PresenceRealmRouter
  readonly ports: PresencePorts
  /** 会话 → 账号(账本 / env 缺省;解析不出返回 undefined = fail-closed)。 */
  readonly accountOfSession: (sessionId: string) => string | undefined
  /** 单会话事实(角色/活跃度/树根;不含相对关系)。 */
  readonly factsOf: (sessionId: string) => SessionFacts
  /**
   * **相对**投影:目标自己的事实 + 与调用方是否同树 + 是否可继续。
   *
   * 必须是双参函数而不是"单会话投影 + 调用方自己拼":一旦拆成两处,
   * 投递通道选择(transport)与授权判定(authorize)会用不同的 sameTree,
   * 表现为"授权通过但通道选错"——子会话永远走不到 subagents 分支。
   */
  readonly projectTarget: (callerSessionId: string, targetSessionId: string) => {
    readonly facts: SessionFacts
    readonly sameTree: boolean
    readonly continuable: boolean
  }
  /** 本机有哪些会话值得列入花名册(活 Agent + 近期冷会话;由装配方提供)。 */
  readonly knownSessions: (account: string) => readonly string[]
  readonly config: Required<PresenceConfig>
  readonly now: () => number
  /** id 生成(测试注入确定性;缺省用时间戳 + 随机)。 */
  readonly newId?: (prefix: string) => string
  /** 审计面的机会回调(access 侧注入 audit;缺席即静默)。 */
  readonly audit?: (event: { readonly kind: string; readonly detail: Record<string, unknown> }) => void
}

/** 归一化配置(补齐缺省;部署只写关心的字段)。 */
export function resolveConfig(
  config: PresenceConfig = {},
  env: string | undefined = process.env[PRESENCE_MESSAGE_SOURCE_ENV],
): Required<PresenceConfig> {
  return {
    enabled: config.enabled !== false,
    defaultMode: config.defaultMode ?? 'queue',
    allowSubToForeignMain: config.allowSubToForeignMain === true,
    messageSource: resolveMessageSource(config.messageSource, env),
    claimTtlMs: config.claimTtlMs ?? 30 * 60 * 1000,
    messageTtlMs: config.messageTtlMs ?? 24 * 60 * 60 * 1000,
    overlapThreshold: config.overlapThreshold ?? 0.5,
    topicWeight: config.topicWeight ?? 0.6,
  }
}

/** 花名册快照(UI 与工具面共用)。 */
export interface RosterSnapshot {
  readonly me: string
  readonly entries: readonly RosterEntry[]
  readonly inbox: readonly PresenceMessage[]
  readonly overlaps: readonly OverlapReport['warnings'][number][]
  readonly generatedAt: number
}

/**
 * 会话间协作服务。
 *
 * 每个操作都**先解析调用方账号**,再进该账号的库;解析不出即 fail-closed。
 */
export class PresenceService {
  readonly #deps: PresenceServiceDeps
  readonly #newId: (prefix: string) => string

  constructor(deps: PresenceServiceDeps) {
    this.#deps = deps
    this.#newId = deps.newId ?? (prefix => `${prefix}-${deps.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
  }

  /** 部署级配置(只读基线;工具面展示与钳制下限都用它)。 */
  get config(): Required<PresenceConfig> {
    return this.#deps.config
  }

  /**
   * 账号生效配置 = 部署基线 ⊕ 该账号的 KV 覆盖(按部署层钳制)。
   *
   * ## 为什么必须钳制而不是直接采用用户值
   * `enabled` 与 `allowSubToForeignMain` 是**授权边界**(谁能给谁发消息),
   * 只能由部署者定:前者关掉即全停,后者放开等于拓宽投递面。若让设置弹窗能改,
   * 边界就成了任何用户可调,与 authorize.ts 的单点判定意图相悖。故这两项**永不**从
   * 用户覆盖里读;用户只能调三个安全无关量(默认投递档 / claim TTL / 消息 TTL)。
   *
   * ## 数值区间钳制
   * TTL 下限锁在部署值的一半、上限锁在部署值的 2 倍:用户能把噪音调小,但不能把
   * 「消息永不过期」调出来(未读消息永久堆积会让收件箱失去可信度)。
   *
   * @param sessionId - 取哪个账号的覆盖(解析不出账号 → 回部署基线)。
   * @returns 生效配置。
   */
  configFor(sessionId: string): Required<PresenceConfig> {
    const account = this.#deps.accountOfSession(sessionId)
    return account === undefined ? this.#deps.config : this.configForAccount(account)
  }

  /**
   * 账号生效配置(补投等**只有账号名、没有会话**的场景用)。
   *
   * @param account - 账号目录名。
   * @returns 生效配置(库不可用 → 部署基线)。
   */
  configForAccount(account: string): Required<PresenceConfig> {
    const base = this.#deps.config
    let overrides: UserSettings
    try {
      const store = this.#deps.router.get(account)
      if (store === undefined) return base
      overrides = readUserSettings(store)
    } catch {
      // 覆盖配置读失败不能把功能打成不可用:回退部署基线并留痕。
      this.#deps.ports.log('warn', '[eterna-presence] 读取账号覆盖配置失败,回退部署基线')
      return base
    }
    return mergeUserSettings(base, overrides)
  }

  /**
   * 保存账号级覆盖(设置分区写面)。
   *
   * @param sessionId - 当前登录视角会话(取账号 + 归属校验在 access 侧先行)。
   * @param patch - 只允许三项安全无关字段;越界字段静默忽略(不报错也不生效)。
   * @returns 保存后的生效配置。
   */
  saveConfigFor(sessionId: string, patch: UserSettingsPatch): Required<PresenceConfig> {
    const base = this.#deps.config
    const store = this.#storeFor(sessionId)
    const current = readUserSettings(store)
    const next = applySettingsPatch(current, normalizeSettingsPatch(patch))
    // 三项全清 → 删掉整条覆盖,让部署基线变更能自然传导。
    if (Object.keys(next).length === 0) store.deleteKV(KV.settings)
    else store.writeKV(KV.settings, JSON.stringify(next))
    return mergeUserSettings(base, next)
  }

  /** 三处 fail-closed 的收口:解析账号 + 取库。 */
  #storeFor(sessionId: string): PresenceStore {
    if (!this.#deps.config.enabled) throw new PresenceFailure('store-unavailable', '会话协作已被管理员停用')
    const account = this.#deps.accountOfSession(sessionId)
    if (account === undefined) throw new PresenceFailure('account-unresolved', '无法解析当前会话归属账号')
    const store = this.#deps.router.get(account)
    // 目录解析失败 = 账号目录不存在(未开通);不隐式建目录(23 号 §3.1 fail-closed)。
    if (store === undefined) throw new PresenceFailure('store-unavailable', `账号「${account}」的工作区目录不可用`)
    return store
  }

  /** 调用方事实(角色由会话事实推出)。 */
  callerFacts(sessionId: string): CallerFacts {
    const facts = this.#deps.factsOf(sessionId)
    return { sessionId, role: facts.role }
  }

  /** 目标判定事实(账本判租户 + 树 + 可继续 + 参谋)。 */
  #targetFacts(callerSessionId: string, targetSessionId: string): TargetFacts {
    const callerAccount = this.#deps.accountOfSession(callerSessionId)
    const targetAccount = this.#deps.accountOfSession(targetSessionId)
    const target = this.#deps.projectTarget(callerSessionId, targetSessionId)
    // 任一账号解析不出 → sameTenant 为 undefined(单租户语义:账本缺席,不是"有账本但没这人");
    // 两边都解析出来才做真判定。
    const sameTenant = callerAccount === undefined || targetAccount === undefined
      ? undefined
      : callerAccount === targetAccount
    return {
      sessionId: targetSessionId,
      role: target.facts.role,
      sameTenant,
      sameTree: target.sameTree,
      continuable: target.continuable,
      reserved: target.facts.agentPreset === ADVISER_PRESET_ID || looksLikeAdviserSession(targetSessionId),
    }
  }

  /** 只判定不投递(工具面在真正写入前先过这一关,避免写了才拒)。 */
  check(callerSessionId: string, targetSessionId: string): PresenceVerdict {
    const caller = this.callerFacts(callerSessionId)
    return authorizeDelivery(caller, this.#targetFacts(callerSessionId, targetSessionId), this.configFor(callerSessionId))
  }

  /**
   * 该账号下可当"视角"的会话 id(侧栏全局页用;见 access 的 `overview` 动作)。
   *
   * ## 为什么排序是"主会话优先 + 新会话优先"
   * 视角决定三件事:花名册里的 `me`、排除谁、读谁的收件箱。选一个**子会话**当视角
   * 会让花名册把它的祖先树当成"别人";选主会话则符合直觉("我在主会话里看协作")。
   * 同一层级内取最近创建的:越新的会话越可能是用户正在用的那个。
   *
   * @param account - 账号目录名(由调用方解析好;本方法不猜账号)。
   * @returns 会话 id(空的 = 该账号当前没有可用于视角的会话)。
   */
  sessionsFor(account: string): readonly string[] {
    const ids: string[] = []
    for (const sessionId of this.#deps.knownSessions(account)) {
      const facts = this.#deps.factsOf(sessionId)
      // 参谋等私人旁注会话不做视角:它们的收件箱与花名册都该是空的(纪律面),
      // 拿它们当视角会把"私人旁注"变成"协作入口"。
      if (facts.agentPreset === 'eterna-adviser') continue
      if (/--adviser-\d+$/.test(sessionId)) continue
      ids.push(sessionId)
    }
    ids.sort((a, b) => {
      const fa = this.#deps.factsOf(a)
      const fb = this.#deps.factsOf(b)
      const rank = (facts: SessionFacts): number => (facts.role === 'main' ? 0 : 1)
      return rank(fa) - rank(fb) || (fb.createdAt ?? 0) - (fa.createdAt ?? 0)
    })
    return ids
  }

  /**
   * 花名册:同账号可见的会话 + 各自当前声明 + 与**我**的重叠告警 + 我的收件箱。
   *
   * @param viewerSessionId - 查看者会话。
   * @returns 快照;账号解析不出时返回空快照(不抛,UI 画空态)。
   */
  roster(viewerSessionId: string): RosterSnapshot {
    const empty: RosterSnapshot = { me: viewerSessionId, entries: [], inbox: [], overlaps: [], generatedAt: this.#deps.now() }
    let store: PresenceStore
    try {
      store = this.#storeFor(viewerSessionId)
    } catch {
      return empty
    }
    const account = this.#deps.accountOfSession(viewerSessionId)
    if (account === undefined) return empty
    const viewer = this.callerFacts(viewerSessionId)
    const config = this.configFor(viewerSessionId)
    const claims = store.activeClaims(config.claimTtlMs)
    const claimBySession = new Map(claims.map(claim => [claim.sessionId, claim]))

    const entries: RosterEntry[] = []
    for (const sessionId of this.#deps.knownSessions(account)) {
      if (sessionId === viewerSessionId) continue
      const target = this.#targetFacts(viewerSessionId, sessionId)
      if (!visibleInRoster(viewer, target)) continue
      const facts = this.#deps.factsOf(sessionId)
      entries.push({
        sessionId,
        role: facts.role,
        activity: facts.activity,
        ...facts.title === undefined ? {} : { title: facts.title },
        ...facts.parentSessionId === undefined ? {} : { parentSessionId: facts.parentSessionId },
        ...claimBySession.has(sessionId) ? { claim: claimBySession.get(sessionId) as Claim } : {},
        ...facts.createdAt === undefined ? {} : { lastActiveAt: facts.createdAt },
      })
    }
    // 运行中的排前面:人打开花名册第一眼要看「谁在动」。
    entries.sort((a, b) => rank(a.activity) - rank(b.activity) || (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))

    const inbox = store.inboxOf(viewerSessionId, undefined, 50)
    const mine = claimBySession.get(viewerSessionId)
    const overlaps = mine === undefined
      ? []
      : findOverlaps(
        { sessionId: viewerSessionId, claimId: mine.id, topic: mine.topic, paths: mine.paths },
        claims.map(claim => ({ sessionId: claim.sessionId, claimId: claim.id, topic: claim.topic, paths: claim.paths })),
        { threshold: config.overlapThreshold, topicWeight: config.topicWeight },
      ).warnings

    return { me: viewerSessionId, entries, inbox, overlaps, generatedAt: this.#deps.now() }
  }

  /**
   * 声明当前工作(见 Claim 的语义:每会话至多一条 active)。
   *
   * @param sessionId - 声明方会话。
   * @param input - 主题 + 路径 + 是否附带查重告警。
   * @returns 落库后的声明 + 与其它会话的重叠报告(声明方当即可见,不必等对方回信)。
   */
  declare(
    sessionId: string,
    input: { readonly topic: string; readonly paths?: readonly string[]; readonly check?: boolean },
  ): { readonly claim: Claim; readonly report: OverlapReport } {
    const topic = input.topic.trim()
    if (topic === '') throw new PresenceFailure('invalid', '主题不能为空')
    const store = this.#storeFor(sessionId)
    const claim = store.declareClaim({
      id: this.#newId('claim'),
      sessionId,
      topic,
      paths: input.paths ?? [],
      createdAt: new Date(this.#deps.now()).toISOString(),
    })
    const report = input.check === false
      ? { warnings: [], comparedAgainst: 0 }
      : this.checkOverlap(sessionId, { topic: claim.topic, paths: claim.paths })
    // 重叠告警静默通知对方(inject 不唤醒):对方下次动起来才看到,不打断它。
    for (const warning of report.warnings) {
      this.#notifyOverlap(store, sessionId, warning.withSessionId, claim)
    }
    return { claim, report }
  }

  /** 结束当前声明。 */
  endClaim(sessionId: string, status: 'done' | 'dropped'): number {
    const store = this.#storeFor(sessionId)
    return store.endClaim(sessionId, status, new Date(this.#deps.now()).toISOString())
  }

  /**
   * 查重(不写库;给"开工前先问一句"用)。
   *
   * @param sessionId - 查询方(只用其账号与树;自己的声明不参与比对)。
   * @param subject - 待查的主题 + 路径。
   */
  checkOverlap(sessionId: string, subject: { readonly topic: string; readonly paths?: readonly string[] }): OverlapReport {
    const store = this.#storeFor(sessionId)
    const config = this.configFor(sessionId)
    const claims = store.liveClaims(sessionId, config.claimTtlMs)
    const viewer = this.callerFacts(sessionId)
    // 可见性过滤:子会话只该看到自己树的;主会话看到同账号全部。
    // 与花名册同口径——查重不该比花名册看得更远。
    const visible = claims.filter((claim) => {
      const target = this.#targetFacts(sessionId, claim.sessionId)
      return visibleInRoster(viewer, target)
    })
    const candidates: OverlapCandidate[] = visible.map(claim => ({
      sessionId: claim.sessionId,
      claimId: claim.id,
      topic: claim.topic,
      paths: claim.paths,
    }))
    return findOverlaps(
      { sessionId, topic: subject.topic, paths: subject.paths ?? [] },
      candidates,
      { threshold: config.overlapThreshold, topicWeight: config.topicWeight },
    )
  }

  /** 重叠告警的静默通知(尽力而为:失败只记日志,不影响声明成功)。 */
  #notifyOverlap(store: PresenceStore, fromSessionId: string, toSessionId: string, claim: Claim): void {
    try {
      const now = new Date(this.#deps.now()).toISOString()
      const message = store.insertMessage({
        id: this.#newId('overlap'),
        fromSessionId,
        toSessionId,
        text: `对方声明了一项与你可能重叠的工作:「${claim.topic}」。若确实重叠,请协调后再继续(可用 presence_check 复查,或 presence_send 直接沟通)。`,
        mode: 'inject',
        createdAt: now,
      })
      const target = this.#deps.projectTarget(fromSessionId, toSessionId)
      // 不 await:声明不该等网络/恢复。失败由台账 pending + 补投兜底。
      void deliver(store, this.#deps.ports, undefined, {
        message,
        fromRole: this.callerFacts(fromSessionId).role,
        messageSource: this.configFor(fromSessionId).messageSource,
      }, target)
    } catch (error) {
      this.#deps.ports.log('warn', `[eterna-presence] 重叠告警通知失败:${errorText(error)}`)
    }
  }

  /**
   * 发消息(工具面与 HTTP 面共用)。
   *
   * 顺序是**先授权、后落库**:被拒的请求不该在台账留痕(否则收件箱会出现
   * 一条永不可达的幽灵消息)。
   *
   * @param fromSessionId - 发送方。
   * @param input - 目标 + 正文 + 投递档 + 幂等键。
   * @returns 投递结果;被拒抛 {@link PresenceFailure}。
   */
  async sendMessage(
    fromSessionId: string,
    input: {
      readonly to: string
      readonly text: string
      readonly mode?: DeliveryMode
      readonly clientRef?: string
      readonly replyTo?: string
    },
  ): Promise<DeliveryOutcome> {
    const text = input.text.trim()
    if (text === '') throw new PresenceFailure('invalid', '消息正文不能为空')
    if (text.length > 4000) throw new PresenceFailure('invalid', '消息正文过长(上限 4000 字)')

    const verdict = this.check(fromSessionId, input.to)
    if (!verdict.ok) throw new PresenceFailure(verdict.code, verdict.message)

    const store = this.#storeFor(fromSessionId)
    const fromRole = this.callerFacts(fromSessionId).role
    const messageSource = this.configFor(fromSessionId).messageSource
    // 幂等:命中既有单则直接重试投递,不新建。
    if (input.clientRef !== undefined) {
      const existing = store.byClientRef(fromSessionId, input.clientRef)
      if (existing !== undefined) {
        if (existing.state === 'pending') {
          const target = this.#deps.projectTarget(fromSessionId, existing.toSessionId)
          return deliver(store, this.#deps.ports, this.#liveCaller(fromSessionId), {
            message: existing,
            fromRole,
            messageSource,
          }, target)
        }
        return { message: existing, channel: 'live-agent', delivered: true, note: '该消息已处理(幂等命中,未重复发送)' }
      }
    }

    const message = store.insertMessage({
      id: this.#newId('msg'),
      fromSessionId,
      toSessionId: input.to,
      text,
      mode: input.mode ?? this.configFor(fromSessionId).defaultMode,
      ...input.clientRef === undefined ? {} : { clientRef: input.clientRef },
      ...input.replyTo === undefined ? {} : { replyTo: input.replyTo },
      createdAt: new Date(this.#deps.now()).toISOString(),
    })
    const target = this.#deps.projectTarget(fromSessionId, input.to)
    const outcome = await deliver(store, this.#deps.ports, this.#liveCaller(fromSessionId), {
      message,
      fromRole,
      messageSource,
    }, target)
    this.#deps.audit?.({ kind: 'presence.send', detail: { from: fromSessionId, to: input.to, id: message.id, delivered: outcome.delivered } })
    return outcome
  }

  /** 回复一条消息(把被回复消息标 answered)。 */
  async reply(
    fromSessionId: string,
    input: { readonly to: string; readonly text: string; readonly replyTo: string },
  ): Promise<DeliveryOutcome> {
    const store = this.#storeFor(fromSessionId)
    const original = store.messageById(input.replyTo)
    if (original === undefined) throw new PresenceFailure('not-found', '找不到要回复的消息')
    if (original.toSessionId !== fromSessionId) {
      throw new PresenceFailure('not-found', '这条消息不是发给当前会话的,不能回复')
    }
    if (original.state === 'expired') throw new PresenceFailure('invalid', '该消息已过期,无法回复')
    const outcome = await this.sendMessage(fromSessionId, { to: input.to, text: input.text, replyTo: input.replyTo })
    const at = new Date(this.#deps.now()).toISOString()
    if (outcome.delivered) store.advanceMessage(original.id, original.state, 'answered', at)
    this.#deps.audit?.({ kind: 'presence.reply', detail: { from: fromSessionId, to: input.to, replyTo: input.replyTo } })
    return outcome
  }

  /** 确认收到(best-effort;不要求回复)。 */
  ack(sessionId: string, messageId: string): boolean {
    const store = this.#storeFor(sessionId)
    const message = store.messageById(messageId)
    if (message === undefined) throw new PresenceFailure('not-found', '找不到该消息')
    if (message.toSessionId !== sessionId) throw new PresenceFailure('not-found', '这条消息不是发给当前会话的')
    return store.advanceMessage(messageId, message.state, 'acked', new Date(this.#deps.now()).toISOString())
  }

  /** 收件箱(默认只给需要行动的)。 */
  inbox(sessionId: string, options: { readonly includeSettled?: boolean } = {}): readonly PresenceMessage[] {
    const store = this.#storeFor(sessionId)
    const states = options.includeSettled === true ? undefined : (['pending', 'delivered'] as const)
    return store.inboxOf(sessionId, states, 50)
  }

  /**
   * 补投一轮(定时器与启动各调一次;按账号逐个走,因为一账号一库)。
   *
   * 不能做成"遍历所有账号"是因为**进程并不知道全部账号名**——那是 access 的账本面。
   * 所以调用方(装配方)从账本/listSessions 给出账号集合,这里只负责单账号补投。
   *
   * @param account - 账号目录名。
   */
  async replayAccount(account: string): Promise<ReplaySummary> {
    const store = this.#deps.router.get(account)
    if (store === undefined) return { attempted: 0, delivered: 0, expired: 0, stillPending: 0 }
    const config = this.configForAccount(account)
    return replayPending(store, this.#deps.ports, {
      factsOf: sessionId => ({
        facts: this.#deps.factsOf(sessionId),
        sameTree: false,
        continuable: this.#deps.factsOf(sessionId).role === 'sub',
      }),
      messageTtlMs: config.messageTtlMs,
      messageSource: config.messageSource,
    })
  }

  /** 发送方的活 Agent(同树通道需要真 Agent 做身份校验)。 */
  #liveCaller(sessionId: string): ReturnType<typeof asLiveCaller> {
    const agents = this.#deps.ports.agents()
    if (agents === undefined) return undefined
    return asLiveCaller(agents.get(sessionId))
  }
}

/** 活 Agent 收窄(transport 需要 followup;此处复用其形状检查语义)。 */
function asLiveCaller(value: unknown): import('./host.ts').HostAgent | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  if (typeof candidate.id !== 'string' || typeof candidate.followup !== 'function') return undefined
  return value as import('./host.ts').HostAgent
}

/** 活跃度排序秩(运行中排最前:人打开花名册第一眼要看「谁在动」)。 */
function rank(activity: RosterEntry['activity']): number {
  return activity === 'running' ? 0 : activity === 'idle' ? 1 : 2
}

/** 异常文本。 */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message === '' ? error.name : error.message
  return String(error)
}
