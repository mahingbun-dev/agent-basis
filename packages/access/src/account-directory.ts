/**
 * 账号目录服务(60 号 §5.1/§5.2,WP8 接线)——access 侧提供,`eternaAccounts` 反射键。
 *
 * ## 为什么由 access 提供
 * 账号的**唯一真值是 access 的用户台账**(users 表 + sessions 归属台账 + tenantRoot 布局)。
 * tasks 侧不能反向 import access(铁律 T2/Tier1),因此 access 把这三件事做成结构服务面:
 * - `list()`:已开通账号(有目录、有台账行)——多账号启动预热面(§5.2 约束 5);
 * - `ofSession(id)`:会话 → 账号,走 `sessionOwner` 的父链回退(子代理会话随父账号);
 * - `pinned(realm)`:该账号是否仍有活动工作。
 *
 * ## fail-closed 口径(§5.1)
 * 未登记的会话返回 `undefined`(不猜、不退默认账号);目录不存在的账号不进 `list()`
 * (未开通账号不该被预热出一个空 runtime)。消费方(tasks)拿不到时走单账号老路,
 * 因此「退化」表现为「多账号没启用」而不是「跨账号串数据」。
 */
import { existsSync, statSync } from 'node:fs'
import { validatedUserRoot, WorkspaceRootError } from './account-root.ts'
import type { UserStore } from './store.ts'

/** 账号上下文(tasks `AccountContext` 的结构同形;access 不 import tasks)。 */
export interface AccountContextShape {
  readonly realm: string
  readonly ownerId: number
  readonly workspaceRoot: string
}

export interface AccountDirectoryDeps {
  readonly store: UserStore
  readonly tenantRoot: string
  /**
   * 该账号是否仍有活动工作(开放 Assignment / 未结算 Effects / 活跃 SSE)。
   *
   * access 不持有任务域,**由调用方(装配面)注入**:缺省实现恒 `false`(= 无活动工作),
   * 这与「不做额外假设」一致——pinned 只影响关停时是否跳过该账号,恒 false 只是
   * 让关停更积极,不会造成跨账号影响。真正的活动判据在 tasks 侧的 AccountRuntime。
   */
  readonly pinned?: (realm: string) => boolean
  /** #262 隔离名单(plugin 接线);隔离账号不进预热面与 ofSession(M-3)。 */
  readonly isAccountQuarantined?: ((account: string) => boolean) | undefined
}

/** 账号目录服务面(结构契约见 packages/tasks/src/session/account-directory.ts)。 */
export interface AccountDirectoryService {
  list(): readonly AccountContextShape[]
  ofSession(sessionId: string): AccountContextShape | undefined
  pinned(realm: string): boolean
}

/** 工作区存在且是目录(access 登录开通时创建;此处只校验不创建)。 */
function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * 构造账号目录服务。
 *
 * @param deps - store / tenantRoot / 可选 pinned 判据。
 * @returns 服务面(纯读;每次调用现查台账,不做缓存——台账在登录/删号时会变)。
 */
export function createAccountDirectory(deps: AccountDirectoryDeps): AccountDirectoryService {
  const logged = new Set<string>()
  // M-3:账号根统一走 validatedUserRoot(拒绝 `..` 等非法账号名/根外 symlink),
  // 失败返回 undefined 并只记一次日志,不再裸 join tenantRoot/account。
  const rootOf = (account: string): string | undefined => {
    // M-3:隔离账号整体跳过(与非法账号根同口径:返回 undefined + 一次性日志)。
    if (deps.isAccountQuarantined?.(account) === true) {
      const reason = 'quarantined'
      const key = `${account}:${reason}`
      if (!logged.has(key)) {
        logged.add(key)
        console.error(`[eterna-access] 账号目录跳过隔离账号: account=${JSON.stringify(account)} reason=${reason}`)
      }
      return undefined
    }
    try {
      return validatedUserRoot(deps.tenantRoot, account)
    } catch (error) {
      if (!(error instanceof WorkspaceRootError)) throw error
      const key = `${account}:${error.message}`
      if (!logged.has(key)) {
        logged.add(key)
        console.error(`[eterna-access] 账号目录跳过非法账号根: account=${JSON.stringify(account)} reason=${error.message}`)
      }
      return undefined
    }
  }
  return {
    list: () => {
      const out: AccountContextShape[] = []
      for (const user of deps.store.listUsers()) {
        const workspaceRoot = rootOf(user.account)
        // 目录不存在 = 未开通或已移除:不进预热面(§5.1 不得用 cwd 或共享目录兜底)。
        if (workspaceRoot === undefined || !isDirectory(workspaceRoot)) continue
        out.push({ realm: user.account, ownerId: user.id, workspaceRoot })
      }
      return out
    },
    ofSession: (sessionId: string) => {
      if (sessionId === '') return undefined
      const ownerId = deps.store.sessionOwner(sessionId)
      if (ownerId === undefined) return undefined
      const user = deps.store.getUserById(ownerId)
      if (user === undefined) return undefined
      const workspaceRoot = rootOf(user.account)
      if (workspaceRoot === undefined || !isDirectory(workspaceRoot)) return undefined
      return { realm: user.account, ownerId: user.id, workspaceRoot }
    },
    pinned: (realm: string) => deps.pinned?.(realm) === true,
  }
}
