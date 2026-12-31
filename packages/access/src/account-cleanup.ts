/**
 * 账号删除清理（隔离③ / B3）。
 *
 * 删除顺序与红线（与 b3-spec + 架构师补充约束一致）：
 * 1. 账号名重新走 `isValidAccountName` + `safeAccountRoot`（禁止路径穿越）；
 *    以删除请求返回的清理绑定 / `users` 表核对 / 持久 os_uid 标记校验 OS 身份，
 *    OS 用户名只由 id 派生 `eterna-u<id>`。
 * 2. `users` 表 `BEGIN IMMEDIATE` 核对：`id` 与 `account` 均不存在才继续；同名
 *    重注册（新 id）→ 拒绝删目录、拒绝 userdel，返回 `account-name-reused`。
 *    绑定/持久待清理记录（`pending_cleanup`）按 id+account 匹配；清理全成功才清除
 *    记录，任一失败保留供重试/同名注册阻断（409 `cleanup-pending`）。
 * 3. 账号根必须 `lstat` 为非符号链接目录，且属主与持久/查得的 uid 一致。
 * 4. 先释放活动对象：memory/knowledge/board/tasks 的 closeAccount/disposeAccount；
 *    任一释放失败 → 记 failed，不删目录、不 userdel、不做半删。
 * 5. `fs.rm(<tenantRoot>/<account>, {recursive:true, force:true, maxRetries:2, signal})`
 *    （超时 `ETERNA_ACCOUNT_CLEANUP_TIMEOUT_MS`，默认 10000ms）；失败/超时 → 不 userdel。
 * 6. 仅目录清理成功后：userdel 前置校验（系统用户 uid 与持久 os_uid 一致或用户
 *    已不存在；无其他账号行引用 os_user/os_uid；passwd 中无同 uid 其他用户；
 *    无活动进程）→ 调 `deleteAccountUser`。降级模式跳过 userdel（目录照删）。
 *    失败记 failed 不抛出，系统用户/标记保留供重试。
 * 7. 最后清理 isolation-quarantine.json 与 isolation-migrate-state.json 的账号项。
 *
 * O-ISO-3：不删除共享看板池 `board-shared.sqlite3` 卡片与全局附件对象
 * 全局附件库 `attachments/v1`（`deleteUser` 只删 attachment_owners 归属行）。
 * failed 只记相对名（top-level 名/相对文件名/系统用户名/阶段名），不泄漏绝对路径。
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { isValidAccountName, safeAccountRoot } from './account-name.ts'
import { resolveAccessDir, updateQuarantine } from './isolation-quarantine.ts'
import { isDegradedMode, type EternaEnv } from './isolation-state.ts'
import { deleteAccountUser } from './os-identity.ts'
import type { CleanupTargetCheck, UserCleanupBinding } from './store.ts'

export const DEFAULT_CLEANUP_TIMEOUT_MS = 10_000
export const CLEANUP_TIMEOUT_ENV = 'ETERNA_ACCOUNT_CLEANUP_TIMEOUT_MS'
export const MIGRATE_STATE_FILE = 'isolation-migrate-state.json'

export interface CleanupUserInput {
  readonly id: number
  readonly account: string
}

export interface CleanupFailedItem {
  /** 相对名（账号名、top-level 名、hook 阶段名、系统用户名或相对文件名）。 */
  readonly path: string
  readonly reason: string
  readonly error?: string
}

export interface CleanupReport {
  readonly removed: readonly string[]
  readonly failed: readonly CleanupFailedItem[]
  readonly osUserDeleted?: boolean
  readonly keptSharedPool: true
  readonly keptGlobalAttachments: true
}

export interface CleanupStoreAdapter {
  verifyCleanupTarget(id: number, account: string): CleanupTargetCheck
  osIdentityReferenced(id: number, osUser: string, uid: number): boolean
  cleanupBindingOf?(id: number, account: string): UserCleanupBinding | undefined
  /** 持久待清理记录（`users.db` pending_cleanup；按 id+account 匹配）。 */
  pendingCleanupOf?(id: number, account: string): UserCleanupBinding | undefined
  clearCleanupBinding?(id: number): void
  /** 清理全部成功后移除持久待清理记录（失败时保留以便重试/注册阻断）。 */
  clearPendingCleanup?(id: number, account?: string): void
}

export type CleanupCloseFn = (account: string) => boolean | void | Promise<boolean | void>

export interface CleanupCloseHooks {
  readonly memory?: CleanupCloseFn | undefined
  readonly knowledge?: CleanupCloseFn | undefined
  readonly board?: CleanupCloseFn | undefined
  readonly tasks?: CleanupCloseFn | undefined
}

export interface CleanupOsUser {
  readonly uid: number
  readonly gid: number
  readonly user: string
  readonly home?: string
}

export interface CleanupExecResult {
  status: number | null
  stdout?: string
  stderr?: string
  error?: NodeJS.ErrnoException | undefined
}

export type CleanupExec = (file: string, args: string[]) => CleanupExecResult

export interface CleanupRmOptions {
  readonly recursive: true
  readonly force: true
  readonly maxRetries: number
  readonly signal: AbortSignal
}

export interface CleanupDeps {
  readonly tenantRoot: string
  readonly accessDir?: string | undefined
  readonly env?: EternaEnv | undefined
  readonly degraded?: boolean | undefined
  readonly timeoutMs?: number | undefined
  readonly store: CleanupStoreAdapter
  readonly binding?: UserCleanupBinding | undefined
  readonly close?: CleanupCloseHooks | undefined
  readonly lookup?: ((userName: string) => CleanupOsUser | undefined) | undefined
  readonly listOsUsers?: (() => readonly CleanupOsUser[]) | undefined
  readonly exec?: CleanupExec | undefined
  readonly activeProcesses?: ((uid: number) => readonly number[] | Promise<readonly number[]>) | undefined
  readonly rm?: ((path: string, options: CleanupRmOptions) => Promise<void>) | undefined
  readonly lstat?: ((path: string) => { isSymbolicLink(): boolean; isDirectory(): boolean; uid: number }) | undefined
  readonly readdir?: ((path: string) => string[]) | undefined
}

function resolveTimeoutMs(deps: CleanupDeps): number {
  if (deps.timeoutMs !== undefined && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0) {
    return Math.floor(deps.timeoutMs)
  }
  const env = deps.env ?? process.env
  const raw = env[CLEANUP_TIMEOUT_ENV]
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return DEFAULT_CLEANUP_TIMEOUT_MS
}

function errorCodeOf(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function errorNameOf(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'name' in error) {
    const name = (error as { name?: unknown }).name
    return typeof name === 'string' ? name : undefined
  }
  return undefined
}

/** 错误文案脱敏：把已知绝对根替换为占位符，避免 failed 泄漏绝对路径。 */
function sanitizeErrorText(error: unknown, absoluteRoots: readonly string[]): string {
  const raw = error instanceof Error
    ? (error.message === '' ? '未知错误' : error.message)
    : typeof error === 'string'
      ? (error === '' ? '未知错误' : error)
      : '非 Error 异常'
  let text = raw
  for (const root of absoluteRoots) {
    if (root.length >= 2 && text.includes(root)) text = text.split(root).join('<path>')
  }
  return text
}

function makeReport(
  removed: readonly string[],
  failed: readonly CleanupFailedItem[],
  osUserDeleted?: boolean,
): CleanupReport {
  return {
    removed: [...removed],
    failed: [...failed],
    ...(osUserDeleted === undefined ? {} : { osUserDeleted }),
    keptSharedPool: true,
    keptGlobalAttachments: true,
  }
}

/** 解析一行 `/etc/passwd`（`user:x:uid:gid:gecos:home:shell`）。 */
export function parsePasswdEntry(line: string): CleanupOsUser | undefined {
  const fields = line.split(':')
  if (fields.length < 4) return undefined
  const user = fields[0] ?? ''
  const uid = Number(fields[2])
  const gid = Number(fields[3])
  if (user === '' || !Number.isInteger(uid) || !Number.isInteger(gid) || uid < 0 || gid < 0) return undefined
  const home = fields.length > 5 && fields[5] !== undefined && fields[5] !== '' ? fields[5] : undefined
  return { uid, gid, user, ...(home === undefined ? {} : { home }) }
}

/** 默认 OS 用户查询：`getent passwd <name>`，不可用时回落 `/etc/passwd`。 */
export function lookupOsUser(userName: string): CleanupOsUser | undefined {
  const getent = spawnSync('getent', ['passwd', userName], { encoding: 'utf8', timeout: 15_000 })
  if (getent.status === 0 && typeof getent.stdout === 'string' && getent.stdout.trim().length > 0) {
    const first = getent.stdout.trim().split(/\r?\n/u)[0] ?? ''
    const parsed = parsePasswdEntry(first)
    if (parsed !== undefined && parsed.user === userName) return parsed
  }
  try {
    const content = readFileSync('/etc/passwd', 'utf8')
    for (const line of content.split(/\r?\n/u)) {
      const parsed = parsePasswdEntry(line)
      if (parsed?.user === userName) return parsed
    }
  } catch {
    // /etc/passwd 不可读视为未找到（userdel 前置校验将跳过）。
  }
  return undefined
}

/** 默认 OS 用户列表（passwd uid 占用校验；查询失败返回空表）。 */
export function listOsUsers(): readonly CleanupOsUser[] {
  const entries: CleanupOsUser[] = []
  const getent = spawnSync('getent', ['passwd'], { encoding: 'utf8', timeout: 15_000 })
  if (getent.status === 0 && typeof getent.stdout === 'string' && getent.stdout.length > 0) {
    for (const line of getent.stdout.split(/\r?\n/u)) {
      const parsed = parsePasswdEntry(line)
      if (parsed !== undefined) entries.push(parsed)
    }
    return entries
  }
  try {
    const content = readFileSync('/etc/passwd', 'utf8')
    for (const line of content.split(/\r?\n/u)) {
      const parsed = parsePasswdEntry(line)
      if (parsed !== undefined) entries.push(parsed)
    }
  } catch {
    // 不可读按空表处理，userdel 前置校验仍有 users 表引用检查兜底。
  }
  return entries
}

/** 扫描某 uid 的活动进程（Linux `/proc`；无 `/proc` 时回落 `ps -u <uid>`）。 */
export function activeProcessesOfUid(uid: number): readonly number[] {
  if (!Number.isSafeInteger(uid) || uid <= 0) return []
  const pids: number[] = []
  let procAvailable = false
  try {
    const entries = readdirSync('/proc')
    procAvailable = true
    for (const entry of entries) {
      if (!/^\d+$/u.test(entry)) continue
      const pid = Number(entry)
      if (pid === process.pid) continue
      try {
        const status = readFileSync(`/proc/${entry}/status`, 'utf8')
        const lines = status.split(/\r?\n/u)
        const uidLine = lines.find(line => line.startsWith('Uid:'))
        if (uidLine === undefined) continue
        const uidFields = uidLine.trim().split(/\s+/u)
        const effectiveUid = Number(uidFields[2] ?? uidFields[1])
        if (effectiveUid !== uid) continue
        const stateLine = lines.find(line => line.startsWith('State:'))
        if (stateLine !== undefined && /\bZ\b/u.test(stateLine)) continue
        pids.push(pid)
      } catch {
        // 进程在读取间隙退出。
      }
    }
  } catch {
    // 非 Linux 或 /proc 不可读。
  }
  if (procAvailable) return pids
  const ps = spawnSync('ps', ['-u', String(uid), '-o', 'pid='], { encoding: 'utf8', timeout: 5000 })
  if (ps.status === 0 && typeof ps.stdout === 'string') {
    for (const raw of ps.stdout.split(/\s+/u)) {
      const pid = Number(raw)
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !pids.includes(pid)) pids.push(pid)
    }
  }
  return pids
}

function readMigrateMarker(
  accessDir: string,
  account: string,
): { readonly marker: { readonly userId?: number; readonly uid?: number; readonly osUser?: string } | undefined } {
  const statePath = join(accessDir, MIGRATE_STATE_FILE)
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { marker: undefined }
    const accounts = (parsed as Record<string, unknown>)['accounts']
    if (accounts === null || typeof accounts !== 'object' || Array.isArray(accounts)) return { marker: undefined }
    const rawMarker = (accounts as Record<string, unknown>)[account]
    if (rawMarker === null || typeof rawMarker !== 'object' || Array.isArray(rawMarker)) return { marker: undefined }
    const rec = rawMarker as Record<string, unknown>
    const marker: { userId?: number; uid?: number; osUser?: string } = {}
    if (typeof rec['userId'] === 'number' && Number.isSafeInteger(rec['userId']) && rec['userId'] > 0) marker.userId = rec['userId']
    if (typeof rec['uid'] === 'number' && Number.isSafeInteger(rec['uid']) && rec['uid'] > 0) marker.uid = rec['uid']
    if (typeof rec['osUser'] === 'string' && rec['osUser'].length > 0) marker.osUser = rec['osUser']
    return { marker }
  } catch {
    return { marker: undefined }
  }
}

function removeMigrateMarker(accessDir: string, account: string): void {
  const statePath = join(accessDir, MIGRATE_STATE_FILE)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8'))
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return
    throw error
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
  const obj = parsed as Record<string, unknown>
  const accounts = obj['accounts']
  if (accounts === null || typeof accounts !== 'object' || Array.isArray(accounts)) return
  const accountMap = accounts as Record<string, unknown>
  if (!Object.prototype.hasOwnProperty.call(accountMap, account)) return
  Reflect.deleteProperty(accountMap, account)
  const tmp = `${statePath}.tmp-${String(process.pid)}`
  try {
    writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(tmp, 0o600)
    } catch {
      // 保留创建模式。
    }
    renameSync(tmp, statePath)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // 临时文件清理失败不覆盖主错误。
    }
    throw error
  }
}

/**
 * 清理被删账号的账号目录与 OS 身份并移除隔离元数据。
 * @param user - `{id, account}`（id 由删除请求绑定；CLI 历史孤儿可用 0 表示仅目录清理）。
 * @param deps - 存储/关闭钩子/OS 查询/fs 注入。
 * @returns `{removed, failed, osUserDeleted?, keptSharedPool:true, keptGlobalAttachments:true}`。
 */
export async function cleanupUser(user: CleanupUserInput, deps: CleanupDeps): Promise<CleanupReport> {
  const id = user.id
  const account = user.account
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) {
    return makeReport([], [{ path: 'account', reason: 'invalid-user-id', error: '用户编号非法，拒绝清理' }])
  }
  if (typeof account !== 'string' || !isValidAccountName(account)) {
    return makeReport([], [{ path: 'account', reason: 'invalid-account-name', error: '账号名不符合白名单，拒绝清理' }])
  }
  const rootPath = safeAccountRoot(deps.tenantRoot, account)
  if (rootPath === undefined) {
    return makeReport([], [{ path: 'account', reason: 'path-outside-tenant-root', error: '账号目录解析越界，拒绝清理' }])
  }
  const env = deps.env ?? process.env
  const accessDir = deps.accessDir ?? resolveAccessDir(env)
  const absoluteRoots = [rootPath, deps.tenantRoot, accessDir, process.cwd()]
    .filter(root => root.length >= 2)
    .sort((a, b) => b.length - a.length)
  const osUser = id > 0 ? `eterna-u${String(id)}` : undefined

  // 绑定来源顺序：显式 deps.binding → 进程内删除请求绑定 → 持久 pending_cleanup（按
  // id+account 匹配；进程重启后 cleanup-retry 仍能恢复绑定）。
  const binding = deps.binding
    ?? deps.store.cleanupBindingOf?.(id, account)
    ?? deps.store.pendingCleanupOf?.(id, account)
  if (binding !== undefined) {
    if (
      binding.id !== id
      || binding.account !== account
      || (osUser !== undefined && binding.osUser !== osUser)
      || id === 0
      || (binding.osUid !== undefined && (!Number.isSafeInteger(binding.osUid) || binding.osUid <= 0))
    ) {
      return makeReport([], [{ path: 'account', reason: 'binding-mismatch', error: '清理绑定与被删账号不一致，拒绝清理' }])
    }
  }

  type TargetProbe =
    | { readonly check: CleanupTargetCheck }
    | { readonly failure: CleanupFailedItem }
  const checkTarget = (): TargetProbe => {
    try {
      return { check: deps.store.verifyCleanupTarget(id, account) }
    } catch (error) {
      return { failure: { path: account, reason: 'db-check-failed', error: sanitizeErrorText(error, absoluteRoots) } }
    }
  }
  const targetFailure = (check: CleanupTargetCheck): CleanupFailedItem => {
    if (check.ok) return { path: account, reason: 'db-check-failed', error: '清理前核对状态异常' }
    return {
      path: account,
      reason: check.reason,
      error: check.reason === 'account-name-reused'
        ? '同名账号已重新注册，拒绝删除账号目录与系统用户'
        : '账号仍存在于 users 表，拒绝清理',
    }
  }

  // ① users 表核对（BEGIN IMMEDIATE）：id 存在 / 同名账号存在 → 一律拒绝。
  const initialProbe = checkTarget()
  if ('failure' in initialProbe) return makeReport([], [initialProbe.failure])
  if (!initialProbe.check.ok) return makeReport([], [targetFailure(initialProbe.check)])

  // ② 持久 os_uid / 绑定身份校验（migrate-state 标记）。
  const marker = readMigrateMarker(accessDir, account).marker
  if (marker !== undefined) {
    if (marker.userId !== undefined && marker.userId !== id) {
      return makeReport([], [{ path: 'account', reason: 'binding-mismatch', error: '迁移标记中的用户编号不一致，拒绝清理' }])
    }
    if (marker.osUser !== undefined && (osUser === undefined || marker.osUser !== osUser)) {
      return makeReport([], [{ path: 'account', reason: 'binding-mismatch', error: '迁移标记中的 OS 用户不一致，拒绝清理' }])
    }
    if (id === 0 && (marker.userId !== undefined || marker.osUser !== undefined)) {
      return makeReport([], [{ path: 'account', reason: 'binding-mismatch', error: '缺失被删账号绑定，拒绝清理带 OS 身份的目录' }])
    }
  }
  const persistentUids: number[] = []
  if (binding?.osUid !== undefined) persistentUids.push(binding.osUid)
  if (marker?.uid !== undefined) persistentUids.push(marker.uid)
  if (new Set(persistentUids).size > 1) {
    return makeReport([], [{ path: 'account', reason: 'binding-mismatch', error: '持久 os_uid 记录不一致，拒绝清理' }])
  }
  const persistentUid = persistentUids[0]

  // ③ 查询系统用户（只读）；uid 与持久 os_uid 不符时拒绝清理。
  const lookup = deps.lookup ?? lookupOsUser
  let osEntry: CleanupOsUser | undefined
  if (osUser !== undefined) {
    try {
      osEntry = lookup(osUser)
    } catch (error) {
      return makeReport([], [{ path: osUser, reason: 'os-lookup-failed', error: sanitizeErrorText(error, absoluteRoots) }])
    }
  }
  const degraded = deps.degraded ?? isDegradedMode(env)
  const osFlag = (): boolean | undefined => (osEntry === undefined ? undefined : false)
  if (!degraded && osUser !== undefined && osEntry !== undefined && persistentUid !== undefined && osEntry.uid !== persistentUid) {
    return makeReport([], [{
      path: osUser,
      reason: 'os-uid-mismatch',
      error: '系统用户 uid 与被删账号持久 os_uid 不一致，拒绝清理',
    }], false)
  }

  // ④ 账号根必须是非符号链接目录且属主匹配预期 uid。
  const lstatFn = deps.lstat ?? ((path: string) => lstatSync(path))
  const readdirFn = deps.readdir ?? ((path: string) => readdirSync(path))
  let dirExists = false
  let topEntries: string[] = []
  let stats: { isSymbolicLink(): boolean; isDirectory(): boolean; uid: number } | undefined
  try {
    stats = lstatFn(rootPath)
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') {
      stats = undefined
    } else {
      return makeReport([], [{ path: account, reason: 'lstat-failed', error: sanitizeErrorText(error, absoluteRoots) }], osFlag())
    }
  }
  if (stats !== undefined) {
    if (stats.isSymbolicLink()) {
      return makeReport([], [{ path: account, reason: 'symlink-root', error: '账号根为符号链接，拒绝删除' }], osFlag())
    }
    if (!stats.isDirectory()) {
      return makeReport([], [{ path: account, reason: 'not-directory', error: '账号根不是目录，拒绝删除' }], osFlag())
    }
    const expectedOwner = persistentUid ?? osEntry?.uid ?? process.geteuid?.() ?? 0
    if (stats.uid !== expectedOwner) {
      return makeReport([], [{
        path: account,
        reason: 'owner-uid-mismatch',
        error: '账号目录属主与预期 OS 身份不一致，拒绝清理',
      }], osFlag())
    }
    dirExists = true
    try {
      topEntries = [...readdirFn(rootPath)]
    } catch (error) {
      return makeReport([], [{ path: account, reason: 'readdir-failed', error: sanitizeErrorText(error, absoluteRoots) }], osFlag())
    }
  }

  // ⑤ 先释放活动对象（句柄/任务）；任一失败不删目录、不 userdel、不做半删。
  const closeFailures: CleanupFailedItem[] = []
  const hookOrder = ['memory', 'knowledge', 'board', 'tasks'] as const
  for (const name of hookOrder) {
    const hook = deps.close?.[name]
    if (hook === undefined) continue
    try {
      await hook(account)
    } catch (error) {
      closeFailures.push({ path: name, reason: 'close-failed', error: sanitizeErrorText(error, absoluteRoots) })
    }
  }
  if (closeFailures.length > 0) return makeReport([], closeFailures, osFlag())

  // ⑥ 活动进程检查（OS 用户存在或持久 uid 已知时）。
  const checkUid = osEntry?.uid ?? persistentUid
  if (osUser !== undefined && checkUid !== undefined && Number.isSafeInteger(checkUid) && checkUid > 0) {
    const scan = deps.activeProcesses ?? activeProcessesOfUid
    let activePids: readonly number[] = []
    try {
      activePids = await scan(checkUid)
    } catch (error) {
      return makeReport([], [{
        path: 'process',
        reason: 'active-process-check-failed',
        error: sanitizeErrorText(error, absoluteRoots),
      }], osFlag())
    }
    if (activePids.length > 0) {
      return makeReport([], [{
        path: 'process',
        reason: 'active-process',
        error: `存在运行中的账号进程（${String(activePids.length)} 个），拒绝清理`,
      }], osFlag())
    }
  }

  // ⑦ fs.rm 前再次串行化核对 users 表（防止核对后同名重注册）。
  const preRmProbe = checkTarget()
  if ('failure' in preRmProbe) return makeReport([], [preRmProbe.failure], osFlag())
  if (!preRmProbe.check.ok) return makeReport([], [targetFailure(preRmProbe.check)], osFlag())

  // ⑧ 删除账号目录（幂等；force:true，目录不存在也成功）。
  let removed: string[] = []
  if (dirExists) {
    const timeoutMs = resolveTimeoutMs(deps)
    const rmFn = deps.rm ?? ((path: string, options: CleanupRmOptions) => fsp.rm(path, options))
    const signal = AbortSignal.timeout(timeoutMs)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutState = { timedOut: false }
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timeoutState.timedOut = true
        reject(new Error('账号目录清理超时'))
      }, timeoutMs)
      timer.unref()
    })
    try {
      await Promise.race([
        rmFn(rootPath, { recursive: true, force: true, maxRetries: 2, signal }),
        timeoutPromise,
      ])
      removed = [...topEntries].sort()
    } catch (error) {
      const name = errorNameOf(error)
      const isTimeout = timeoutState.timedOut || name === 'TimeoutError' || name === 'AbortError' || errorCodeOf(error) === 'ETIMEDOUT'
      if (timer !== undefined) clearTimeout(timer)
      return makeReport([], [{
        path: account,
        reason: isTimeout ? 'timeout' : 'fs-rm-failed',
        error: isTimeout ? '账号目录清理超时' : sanitizeErrorText(error, absoluteRoots),
      }], osFlag())
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  // ⑨ userdel 前置校验：目录清理成功后再次核对；降级跳过 userdel。
  const failed: CleanupFailedItem[] = []
  let osUserDeleted: boolean | undefined = osEntry === undefined ? undefined : false
  if (osUser !== undefined && osEntry !== undefined) {
    if (degraded) {
      // 降级模式：只删目录，不动系统用户。
    } else if (!Number.isSafeInteger(osEntry.uid) || osEntry.uid <= 0) {
      failed.push({ path: osUser, reason: 'os-uid-mismatch', error: '系统用户 uid 非法，拒绝 userdel' })
    } else if (persistentUid !== undefined && osEntry.uid !== persistentUid) {
      failed.push({ path: osUser, reason: 'os-uid-mismatch', error: '系统用户 uid 与持久 os_uid 不一致，拒绝 userdel' })
    } else {
      const postRmProbe = checkTarget()
      if ('failure' in postRmProbe) {
        failed.push(postRmProbe.failure)
      } else if (!postRmProbe.check.ok) {
        failed.push(targetFailure(postRmProbe.check))
      }
      if (failed.length === 0) {
        try {
          if (deps.store.osIdentityReferenced(id, osUser, osEntry.uid)) {
            failed.push({ path: osUser, reason: 'os-uid-in-use', error: 'OS 身份仍被其他账号引用，拒绝 userdel' })
          }
        } catch (error) {
          failed.push({ path: osUser, reason: 'os-identity-check-failed', error: sanitizeErrorText(error, absoluteRoots) })
        }
      }
      if (failed.length === 0) {
        const listUsers = deps.listOsUsers ?? listOsUsers
        try {
          const entries = listUsers()
          const conflicted = entries.some(entry => entry.user !== osUser && entry.uid === osEntry.uid)
          if (conflicted) {
            failed.push({ path: osUser, reason: 'os-uid-in-use', error: 'uid 已被其他系统用户占用，拒绝 userdel' })
          }
        } catch (error) {
          failed.push({ path: osUser, reason: 'os-user-check-failed', error: sanitizeErrorText(error, absoluteRoots) })
        }
      }
      if (failed.length === 0) {
        const scan = deps.activeProcesses ?? activeProcessesOfUid
        try {
          const activePids = await scan(osEntry.uid)
          if (activePids.length > 0) {
            failed.push({
              path: 'process',
              reason: 'active-process',
              error: `存在运行中的账号进程（${String(activePids.length)} 个），拒绝 userdel`,
            })
          }
        } catch (error) {
          failed.push({ path: 'process', reason: 'active-process-check-failed', error: sanitizeErrorText(error, absoluteRoots) })
        }
      }
      if (failed.length === 0) {
        let result: { ok: boolean; detail: string }
        try {
          const osDeps: Parameters<typeof deleteAccountUser>[1] = {
            ...(deps.exec === undefined ? {} : { exec: deps.exec }),
            ...(deps.lookup === undefined ? {} : { lookup: deps.lookup }),
          }
          result = deleteAccountUser(id, osDeps)
        } catch (error) {
          result = { ok: false, detail: `userdel ${osUser} 失败：${sanitizeErrorText(error, absoluteRoots)}` }
        }
        if (result.ok) {
          osUserDeleted = true
        } else {
          failed.push({ path: osUser, reason: 'userdel-failed', error: sanitizeErrorText(result.detail, absoluteRoots) })
        }
      }
    }
  }

  // ⑩ 仅当至今全部成功：移除隔离名单与迁移标记中的账号项。
  if (failed.length === 0) {
    let metadataFailed = false
    try {
      updateQuarantine(accessDir, { clear: [account] })
    } catch (error) {
      metadataFailed = true
      failed.push({ path: 'isolation-quarantine.json', reason: 'metadata-cleanup-failed', error: sanitizeErrorText(error, absoluteRoots) })
    }
    try {
      removeMigrateMarker(accessDir, account)
    } catch (error) {
      metadataFailed = true
      failed.push({ path: MIGRATE_STATE_FILE, reason: 'metadata-cleanup-failed', error: sanitizeErrorText(error, absoluteRoots) })
    }
    if (!metadataFailed && id > 0) {
      let pendingCleared = true
      try {
        deps.store.clearPendingCleanup?.(id, account)
      } catch (error) {
        pendingCleared = false
        failed.push({
          path: 'pending_cleanup',
          reason: 'pending-cleanup-failed',
          error: sanitizeErrorText(error, absoluteRoots),
        })
      }
      if (pendingCleared) {
        try {
          deps.store.clearCleanupBinding?.(id)
        } catch {
          // 内存绑定清理失败不影响清理结论（持久标记与 pending_cleanup 已清理）。
        }
      }
    }
  }

  return makeReport(removed, failed, osUserDeleted)
}
