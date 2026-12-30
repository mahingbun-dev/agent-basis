/**
 * 临时止血(2026-12-30 负责人临时处置;设计文档 85):
 * ① 只允许可信账号使用(非可信账号不能登录、已有会话服务端拒绝、暂停新账号注册);
 * ② 暂停网页终端(界面隐藏 + terminalController 全方法拒绝 + 终端工具拒绝)。
 *
 * 不是根治:Agent 的 bash/终端命令仍以 root 运行且不受 Landlock 约束,读文件工具
 * 路径限制(见 sandbox.ts)是仅有的应用层约束;根治见设计文档 83/84。
 *
 * 配置(环境变量):
 * - ETERNA_LOCKDOWN_TRUSTED_ONLY:严格值域 `'1'` = 开启,`''`/`'0'`/未设 = 关闭;
 *   其它任何值(如 `true`/`yes`)= 启动 FATAL(防「以为打开其实没打开」)。
 * - ETERNA_TRUSTED_ACCOUNTS:逗号分隔账号名。开启时必填且非空;逐项 trim 后
 *   不得出现空项/非法账号名/重复;每个账号必须已存在于 users.db(首启空库时
 *   由 ETERNA_ACCESS_ADMIN_USER 播种的管理员在 seed 之后算存在),否则启动
 *     FATAL(防「名单没配好把所有人锁在外面」)。关闭时忽略(可日志提示)。
 */
import { validateAccount } from './password.ts'

export const LOCKDOWN_SWITCH_ENV = 'ETERNA_LOCKDOWN_TRUSTED_ONLY'
export const LOCKDOWN_TRUSTED_ENV = 'ETERNA_TRUSTED_ACCOUNTS'

export interface LockdownEnvLike {
  readonly [key: string]: string | undefined
}

export type LockdownParseResult =
  | { readonly ok: true; readonly enabled: false; readonly warning?: string }
  | { readonly ok: true; readonly enabled: true; readonly trustedAccounts: readonly string[] }
  | { readonly ok: false; readonly enabled: boolean; readonly error: string }

/** 措施开启后的生效形态(路由/会话/终端共用;不可变)。 */
export interface ActiveLockdown {
  readonly enabled: true
  readonly trustedAccounts: ReadonlySet<string>
  readonly trustedUserIds: ReadonlySet<number>
  isTrustedAccount(account: string): boolean
  isTrustedUserId(userId: number): boolean
}

export function parseLockdownEnv(env: LockdownEnvLike): LockdownParseResult {
  const rawSwitch = env[LOCKDOWN_SWITCH_ENV]
  const normalized = rawSwitch === undefined ? '' : rawSwitch.trim()
  if (normalized !== '' && normalized !== '0' && normalized !== '1') {
    return {
      ok: false,
      enabled: false,
      error: `${LOCKDOWN_SWITCH_ENV} 只接受 '1'(开启)或 '0'/留空(关闭),当前值无法识别(拒绝启动,避免误以为措施已开启)`,
    }
  }
  const enabled = normalized === '1'
  const rawList = env[LOCKDOWN_TRUSTED_ENV]
  if (!enabled) {
    const warning = rawList !== undefined && rawList.trim() !== ''
      ? `${LOCKDOWN_TRUSTED_ENV} 已配置但 ${LOCKDOWN_SWITCH_ENV} 未开启(≠1),名单被忽略`
      : undefined
    return { ok: true, enabled: false, ...(warning === undefined ? {} : { warning }) }
  }
  if (rawList === undefined || rawList.trim() === '') {
    return {
      ok: false,
      enabled: true,
      error: `${LOCKDOWN_SWITCH_ENV}=1 时 ${LOCKDOWN_TRUSTED_ENV} 必填且不能为空(否则所有账号都会被拒绝)`,
    }
  }
  const items = rawList.split(',').map(item => item.trim())
  const seen = new Set<string>()
  for (const [index, item] of items.entries()) {
    if (item === '') {
      return {
        ok: false,
        enabled: true,
        error: `${LOCKDOWN_TRUSTED_ENV} 第 ${index + 1} 项为空(检查多余的逗号或空白)`,
      }
    }
    try {
      validateAccount(item)
    } catch {
      return {
        ok: false,
        enabled: true,
        error: `${LOCKDOWN_TRUSTED_ENV} 第 ${index + 1} 项账号名不合法: ${item}`,
      }
    }
    if (seen.has(item)) {
      return { ok: false, enabled: true, error: `${LOCKDOWN_TRUSTED_ENV} 含重复账号: ${item}` }
    }
    seen.add(item)
  }
  return { ok: true, enabled: true, trustedAccounts: [...seen] }
}

export type LockdownResolveResult =
  | { readonly ok: true; readonly lockdown: ActiveLockdown | undefined }
  | { readonly ok: false; readonly error: string }

/**
 * 校验名单中的账号在 users.db 中存在并生成生效对象。
 * 调用方必须已执行 seedAdmin(首启空库的播种管理员据此算存在)。
 * 关闭时返回 lockdown: undefined(行为与历史完全一致)。
 */
export function resolveLockdown(
  parsed: LockdownParseResult,
  lookupUserId: (account: string) => number | undefined,
): LockdownResolveResult {
  if (!parsed.ok) return { ok: false, error: parsed.error }
  if (!parsed.enabled) return { ok: true, lockdown: undefined }
  const ids = new Map<string, number>()
  const missing: string[] = []
  for (const account of parsed.trustedAccounts) {
    const userId = lookupUserId(account)
    if (userId === undefined) missing.push(account)
    else ids.set(account, userId)
  }
  if (missing.length > 0) {
    return {
      ok: false,
      error: `${LOCKDOWN_TRUSTED_ENV} 中的账号不存在于 users.db: ${missing.join(', ')}(请先建号或修正名单)`,
    }
  }
  const trustedAccounts = new Set(ids.keys())
  const trustedUserIds = new Set(ids.values())
  return {
    ok: true,
    lockdown: {
      enabled: true,
      trustedAccounts,
      trustedUserIds,
      isTrustedAccount: (account: string) => trustedAccounts.has(account),
      isTrustedUserId: (userId: number) => trustedUserIds.has(userId),
    },
  }
}
