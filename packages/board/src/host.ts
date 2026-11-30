/**
 * 宿主端口:身份解析、账号存在性、站内通知(结构面,不 import access)。
 *
 * ## 每次现读,不缓存
 * 插件装载顺序由服务可用性驱动,board 常在 agents/sessionQuery 之前 apply;apply
 * 时快照服务面会永久拿到 undefined(presence 同款教训)。故所有读取都经
 * {@link readService} 当次解析,调用点各自判缺席。
 *
 * ## 身份只信账本
 * `exec.agent` 只给会话 id;账号归属查询 access 的 `eternaAccessStore.sessionOwner`
 * (沿子代理父链上溯)。解析不出 = fail-closed(工具直接拒绝),绝不回退"默认账号"。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Actor } from './types.ts'

/** access 归属账本的最小面。 */
export interface AccessLedgerFace {
  sessionOwner(sessionId: string): number | undefined
  getUserById?(userId: number): { readonly id?: number; readonly account?: string } | undefined
  userIdByAccount?(account: string): number | undefined
  /** A3(本次新增):站内通知窄写面;缺席 = 只算不推。 */
  notify?(userId: number, kind: string, message: string): void
}

/** 宿主端口。 */
export interface HostPorts {
  /** 会话 → 操作者(账号 + 用户 id);fail-closed。 */
  readonly actorOfSession: (sessionId: string) => Actor | undefined
  /** 账号是否存在(undefined = 检查面缺席)。 */
  readonly accountExists: (account: string) => boolean | undefined
  /** 站内通知(账号名 → userId;缺席静默)。 */
  readonly notify: (account: string, kind: string, message: string) => void
  /** 从 Agent 对象取会话 id(非字符串 → 空串)。 */
  readonly sessionIdOf: (value: unknown) => string
}

/** 读宿主服务(每次现读;缺席不抛)。 */
function readService(ctx: Context, name: string): unknown {
  try {
    return (ctx as unknown as { get(id: string): unknown }).get(name)
  } catch {
    return undefined
  }
}

/** 账本形状检查(sessionOwner 是硬要求)。 */
function asLedger(value: unknown): AccessLedgerFace | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  return typeof candidate.sessionOwner === 'function' ? value as AccessLedgerFace : undefined
}

/** 从对象取字符串字段。 */
function stringField(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const field = (value as Record<string, unknown>)[key]
  return typeof field === 'string' && field !== '' ? field : undefined
}

/**
 * 构造端口。
 *
 * @param ctx - 插件上下文(apply 时捕获;内部每次操作重新解析服务)。
 */
export function createHostPorts(ctx: Context): HostPorts {
  const ledger = (): AccessLedgerFace | undefined => asLedger(readService(ctx, 'eternaAccessStore'))

  const accountOfUser = (userId: number): string | undefined => {
    const user = ledger()?.getUserById?.(userId)
    return stringField(user, 'account')
  }

  return {
    actorOfSession(sessionId: string): Actor | undefined {
      if (sessionId === '') return undefined
      const owner = ledger()?.sessionOwner(sessionId)
      if (owner === undefined) return undefined
      const account = accountOfUser(owner)
      if (account === undefined) return undefined
      return { account, userId: owner }
    },
    accountExists(account: string): boolean | undefined {
      const face = ledger()
      if (face?.userIdByAccount === undefined) return undefined
      try {
        return face.userIdByAccount(account) !== undefined
      } catch {
        return undefined
      }
    },
    notify(account: string, kind: string, message: string): void {
      const face = ledger()
      if (face?.notify === undefined || face.userIdByAccount === undefined) return
      const userId = face.userIdByAccount(account)
      if (userId === undefined) return
      try {
        face.notify(userId, kind, message)
      } catch {
        // 通知面失败不影响快照与工具结果
      }
    },
    sessionIdOf(value: unknown): string {
      return stringField(value, 'id') ?? ''
    },
  }
}
