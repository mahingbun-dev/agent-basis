/**
 * 会话探针:把「这个会话属于谁、是什么角色、和谁同树」收成一处同步投影。
 *
 * ## 为什么单独成文件(而不是塞在 plugin.apply 里)
 * 同一组问题有**两处**要问:投递判定(相对调用方的树关系)与花名册(绝对角色/状态)。
 * 塞在 apply 里会写两遍,两遍迟早给出不同答案——而它们的答案决定「能不能发」,
 * 不一致就是越权或误拒。收成一处、只此一份实现。
 *
 * ## 为什么必须是同步的
 * 工具 `execute` 的调用方解析、`authorize` 的判定都要在**一次 SQL 写之前**完成,
 * 而 `observeSession` 是异步的。故本文件只读**已经活着**的 Agent 的 header
 * (同步可得),冷会话一律降级为「主会话 + 离线」。这个降级的后果是可接受的:
 * 冷子会话本来就不可投递(不在任何活树里),冷主会话本来也走 cold-resume。
 * 真正的冷会话回填是 P3 的批量预热(`sessionQuery.listSessions`),那里的可见性
 * 才需要异步——花名册可以异步,授权不能。
 *
 * ## 账号解析的两条腿
 * ① access 账本 `sessionOwner` → `getUserById().account`:它沿子代理父链上溯
 *   32 跳,是子会话唯一能归到账号的路;② 活 Agent 的 `header.cwd` 反推
 *   `<tenantRoot>/<account>/...` 的账号段。两条都拿不到 → undefined(fail-closed)。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  createHostPorts,
  sessionFactsOf,
  type PresencePorts,
  type SessionFacts,
} from './host.ts'
import type { PresenceRole } from './types.ts'

/** 一个会话的原始 header(冷会话可能缺席)。 */
export interface HeaderFacts {
  readonly parentSession?: string
  readonly origin?: string
  readonly agentPreset?: string
  readonly cwd?: string
  readonly createdAt?: number
}

/** 目标投影:目标自己的事实 + 相对调用方的树关系。 */
export interface TargetProjection {
  readonly facts: SessionFacts
  readonly sameTree: boolean
  readonly continuable: boolean
}

/** 会话探针(同步;服务面与装配方共用)。 */
export interface SessionProbe {
  readonly ports: PresencePorts
  /** 账号工作区目录(供 realm 拼库路径);账号名非法或解析不出 → undefined。 */
  workspaceDirFor(account: string): string | undefined
  /** 会话 → 账号(fail-closed)。 */
  accountOfSession(sessionId: string): string | undefined
  /** 会话 header(只从活 Agent 读;冷会话 undefined)。 */
  headerOf(sessionId: string): HeaderFacts | undefined
  /** 会话事实(角色/活跃度/树根)。 */
  factsOf(sessionId: string): SessionFacts
  /** 相对调用方的目标投影(sameTree 按两边树根比,continuable 按角色推)。 */
  targetFor(callerSessionId: string, targetSessionId: string): TargetProjection
  /** 该账号下本进程可见的会话(活 Agent;冷会话回填留 P3)。 */
  knownSessions(account: string): readonly string[]
  /** 本进程当前可见的账号集合(补投定时器用)。 */
  accountsNow(): readonly string[]
  /** 从 Agent 对象取会话 id(非字符串一律空串)。 */
  sessionIdOf(value: unknown): string
}

/** 账号名合法性(拼路径前唯一断言点;与 store 的 assertAccountName 同口径)。 */
export function isSafeAccountName(account: string): boolean {
  if (account === '' || account === '.' || account === '..') return false
  return !account.includes('/') && !account.includes('\\') && !account.includes('\0')
}

/** 从对象上取字符串字段(非字符串 → undefined)。 */
function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  if (record === undefined) return undefined
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 从 Agent 对象取 id(非字符串 → 空串)。 */
function sessionIdOf(value: unknown): string {
  if (typeof value !== 'object' || value === null) return ''
  const id = (value as { readonly id?: unknown }).id
  return typeof id === 'string' ? id : ''
}

/**
 * 构造探针。
 *
 * @param ctx - 插件上下文(服务每次现读,与 host.ts 同纪律)。
 * @param options.tenantRoot - 租户根目录(`$ETERNA_TENANT_ROOT ?? $DSH_HOME/workspaces`)。
 * @param options.now - 时钟。
 */
export function createSessionProbe(
  ctx: Context,
  options: { readonly tenantRoot: string; readonly now: () => number },
): SessionProbe {
  const ports = createHostPorts(ctx, options.now)
  const tenantRoot = options.tenantRoot

  /** 活 Agent 上的 header(同步唯一来源)。 */
  const headerOf = (sessionId: string): HeaderFacts | undefined => {
    const agents = ports.agents()
    if (agents === undefined) return undefined
    const raw = agents.get(sessionId)
    if (typeof raw !== 'object' || raw === null) return undefined
    const header = (raw as { readonly session?: { readonly header?: unknown } }).session?.header
    if (typeof header !== 'object' || header === null) return undefined
    const record = header as Record<string, unknown>
    const createdAt = record.createdAt
    return {
      ...stringField(record, 'parentSession') === undefined ? {} : { parentSession: stringField(record, 'parentSession') as string },
      ...stringField(record, 'origin') === undefined ? {} : { origin: stringField(record, 'origin') as string },
      ...stringField(record, 'agentPreset') === undefined ? {} : { agentPreset: stringField(record, 'agentPreset') as string },
      ...stringField(record, 'cwd') === undefined ? {} : { cwd: stringField(record, 'cwd') as string },
      ...typeof createdAt === 'number' ? { createdAt } : {},
    }
  }

  /** 会话事实(header 缺席 ⇒ 主会话 + 离线:唯一安全降级)。 */
  const factsOf = (sessionId: string): SessionFacts =>
    sessionFactsOf(sessionId, ports.agents(), headerOf)

  /** 账号:账本优先,其次 cwd 反推。 */
  const accountOfSession = (sessionId: string): string | undefined => {
    const ledger = ports.accessLedger()
    if (ledger !== undefined && typeof ledger.getUserById === 'function') {
      try {
        const owner = ledger.sessionOwner(sessionId)
        if (owner !== undefined) {
          const account = ledger.getUserById(owner)?.account
          if (typeof account === 'string' && account !== '') return account
        }
      } catch {
        // 账本形态异常:继续走 cwd 反推(不因一条异常丢掉整个归属判定)。
      }
    }
    const cwd = headerOf(sessionId)?.cwd
    if (cwd === undefined) return undefined
    const prefix = `${tenantRoot}/`
    if (!cwd.startsWith(prefix)) return undefined
    const first = cwd.slice(prefix.length).split('/')[0] ?? ''
    return first === '' ? undefined : first
  }

  const knownSessions = (account: string): readonly string[] => {
    const agents = ports.agents()
    if (agents === undefined) return []
    const out: string[] = []
    for (const agent of agents.list()) {
      const id = sessionIdOf(agent)
      if (id !== '' && accountOfSession(id) === account) out.push(id)
    }
    return out
  }

  return {
    ports,
    workspaceDirFor: account => (isSafeAccountName(account) ? `${tenantRoot}/${account}` : undefined),
    accountOfSession,
    headerOf,
    factsOf,
    targetFor: (callerSessionId, targetSessionId) => {
      const facts = factsOf(targetSessionId)
      const caller = factsOf(callerSessionId)
      const sameTree = caller.rootSessionId !== '' && caller.rootSessionId === facts.rootSessionId
      // continuable:子会话在 P1 一律视为可继续——上游 one-shot 子会话没有稳定 id,
      // 不会成为寻址目标;冷子会话本就走不到 subagents 分支(需要活调用方)。
      const continuable = facts.role === 'sub'
      return { facts, sameTree, continuable }
    },
    knownSessions,
    accountsNow: () => {
      const agents = ports.agents()
      if (agents === undefined) return []
      const set = new Set<string>()
      for (const agent of agents.list()) {
        const id = sessionIdOf(agent)
        if (id === '') continue
        const account = accountOfSession(id)
        if (account !== undefined) set.add(account)
      }
      return [...set]
    },
    sessionIdOf,
  }
}

/** 角色标签(工具结果/日志用)。 */
export function roleLabel(role: PresenceRole): string {
  return role === 'main' ? '主会话' : '子会话'
}
