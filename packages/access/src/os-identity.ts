/**
 * 每账号 OS 身份（隔离①；设计 83 §6.3 A.1–A.4 / 开发 84 §2.1）。
 *
 * 账号名到 OS 用户的映射只由用户编号决定：`eterna-u<userId>`（不使用账号名，
 * 也禁止由 `cwd` 推断账号——不存在 `lookupAccountByCwd`/`accountOfCwd`）。
 *
 * 导出面刻意保持为六个函数；依赖注入通过各函数的可选 `deps` 参数完成，
 * 便于在无 root 的单测环境断言 exec/lookup 调用参数。
 */
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  chownSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

import { ACCOUNT_NAME_PATTERN, safeAccountRoot } from './account-name.ts'

interface ExecResult {
  status: number | null
  stdout?: string
  stderr?: string
  error?: NodeJS.ErrnoException | undefined
}

type ExecFn = (file: string, args: string[]) => ExecResult

interface LookupResult {
  uid: number
  gid: number
  user: string
}

type LookupFn = (userName: string) => LookupResult | undefined

interface OsIdentityDeps {
  exec?: ExecFn
  lookup?: LookupFn
  tenantRoot?: string
  accountOf?: (userId: number) => string | undefined
  /** 兜底直接写 /etc/passwd 时的文件路径覆盖（单测用临时文件）。 */
  passwdPath?: string
  groupPath?: string
  shadowPath?: string
}

interface EnvWhitelistOptions {
  env?: Record<string, string | undefined>
  tenantRoot?: string
}

const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

function defaultExec(file: string, args: string[]): ExecResult {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 15_000 })
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  }
}

function defaultLookup(userName: string): LookupResult | undefined {
  const getent = spawnSync('getent', ['passwd', userName], { encoding: 'utf8', timeout: 15_000 })
  if (getent.status === 0 && typeof getent.stdout === 'string' && getent.stdout.trim().length > 0) {
    return parsePasswdLine(getent.stdout.trim())
  }
  try {
    const content = readFileSync('/etc/passwd', 'utf8')
    for (const line of content.split(/\r?\n/u)) {
      const parsed = parsePasswdLine(line)
      if (parsed?.user === userName) return parsed
    }
  } catch {
    // /etc/passwd 不可读时视为未找到；由 useradd 或兜底路径给出明确错误。
  }
  return undefined
}

function parsePasswdLine(line: string): LookupResult | undefined {
  const fields = line.split(':')
  if (fields.length < 4) return undefined
  const uid = Number(fields[2])
  const gid = Number(fields[3])
  const user = fields[0]
  if (!user || !Number.isInteger(uid) || !Number.isInteger(gid) || uid < 0 || gid < 0) return undefined
  return { uid, gid, user }
}

function validateUserId(userId: unknown, caller: string): asserts userId is number {
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error(`${caller}: 非法用户编号 ${String(userId)}（要求正整数）`)
  }
}

function osUserNameOf(userId: number): string {
  return `eterna-u${userId}`
}

function tenantRootOf(deps: OsIdentityDeps): string {
  if (deps.tenantRoot) return resolve(deps.tenantRoot)
  if (process.env['ETERNA_TENANT_ROOT']) return resolve(process.env['ETERNA_TENANT_ROOT'])
  return resolve(process.env['DSH_HOME'] ?? process.cwd(), 'workspaces')
}

function homeDirOf(userId: number, osUser: string, deps: OsIdentityDeps): string {
  const account = deps.accountOf?.(userId)
  const root = tenantRootOf(deps)
  const accountRoot = account === undefined ? undefined : safeAccountRoot(root, account)
  return accountRoot ?? join(root, osUser)
}

function isMissingExecutable(result: ExecResult): boolean {
  if (result.error) {
    return result.error.code === 'ENOENT'
  }
  if (result.status === 127) return true
  const stderr = result.stderr ?? ''
  return /not found|No such file or directory/iu.test(stderr) && result.status !== 0
}

function writeFallbackPasswd(userName: string, homeDir: string, deps: OsIdentityDeps): { uid: number; gid: number } {
  const passwdPath = deps.passwdPath ?? '/etc/passwd'
  const groupPath = deps.groupPath ?? '/etc/group'
  const shadowPath = deps.shadowPath ?? '/etc/shadow'

  const readOptional = (path: string): string => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return ''
    }
  }
  const passwd = readOptional(passwdPath)
  const group = readOptional(groupPath)
  const usedUids = new Set<number>()
  const usedGids = new Set<number>()
  for (const line of passwd.split(/\r?\n/u)) {
    const parsed = parsePasswdLine(line)
    if (parsed) usedUids.add(parsed.uid)
  }
  for (const line of group.split(/\r?\n/u)) {
    const fields = line.split(':')
    const gid = Number(fields[2])
    if (Number.isInteger(gid) && gid >= 0) usedGids.add(gid)
  }
  let candidate = 1000
  while (usedUids.has(candidate) || usedGids.has(candidate) || candidate === 0) candidate += 1
  const uid = candidate
  const gid = candidate

  const appendLine = (file: string, content: string, line: string, defaultMode: number): void => {
    const suffix = content.length === 0 || content.endsWith('\n') ? '' : '\n'
    const next = `${content}${suffix}${line}\n`
    const tmp = `${file}.eterna-tmp-${process.pid}`
    // m-12：重写已有文件必须保留原 mode/属主（shadow 仍为 0640，passwd/group 0644），
    // 缺失时使用调用方显式默认值，避免 rename 后权限被临时文件默认值放宽。
    let mode = defaultMode
    let ownerUid: number | undefined
    let ownerGid: number | undefined
    try {
      const stats = statSync(file)
      mode = stats.mode & 0o7777
      ownerUid = stats.uid
      ownerGid = stats.gid
    } catch {
      // 文件尚不存在：使用显式默认 mode。
    }
    try {
      writeFileSync(tmp, next, { encoding: 'utf8', mode })
      try {
        chmodSync(tmp, mode)
      } catch {
        // 保留写入时 mode；chmod 失败不阻断 passwd/group 更新。
      }
      if (ownerUid !== undefined && ownerGid !== undefined) {
        try {
          chownSync(tmp, ownerUid, ownerGid)
        } catch {
          // 非 root 测试环境对同属主无权限时忽略；生产 root 兜底路径可保留。
        }
      }
      renameSync(tmp, file)
    } catch {
      appendFileSync(file, `${suffix}${line}\n`, 'utf8')
    }
  }

  appendLine(passwdPath, passwd, `${userName}:x:${uid}:${gid}::${homeDir}:/bin/bash`, 0o644)
  appendLine(groupPath, group, `${userName}:x:${gid}:`, 0o644)
  if (existsSync(shadowPath)) {
    const shadow = readFileSync(shadowPath, 'utf8')
    appendLine(shadowPath, shadow, `${userName}:!:::::::`, 0o640)
  } else {
    try {
      writeFileSync(shadowPath, `${userName}:!:::::::\n`, { encoding: 'utf8', mode: 0o640 })
      try {
        chmodSync(shadowPath, 0o640)
      } catch {
        // 忽略：保留默认创建模式。
      }
    } catch {
      // shadow 不可写时仍保留 passwd/group 锁定口令 x/! 语义；调用方以 lookup 结果为准。
    }
  }
  return { uid, gid }
}

function ensureAccountUser(userId: number, deps: OsIdentityDeps = {}): { uid: number; gid: number; osUser: string } {
  validateUserId(userId, 'ensureAccountUser')
  const osUser = osUserNameOf(userId)
  const lookup = deps.lookup ?? defaultLookup
  const exec = deps.exec ?? defaultExec

  const existing = lookup(osUser)
  if (existing) {
    if (existing.uid <= 0) {
      throw new Error(`ensureAccountUser: OS 用户 ${osUser} 的 uid 非法（${existing.uid}）`)
    }
    return { uid: existing.uid, gid: existing.gid, osUser }
  }

  const homeDir = homeDirOf(userId, osUser, deps)
  const result = exec('useradd', ['-r', '-M', '-d', homeDir, '-s', '/bin/bash', osUser])
  if (result.status !== 0) {
    if (isMissingExecutable(result)) {
      const created = writeFallbackPasswd(osUser, homeDir, deps)
      if (created.uid <= 0) {
        throw new Error(`ensureAccountUser: 兜底创建 ${osUser} 失败（uid=${created.uid}）`)
      }
      return { uid: created.uid, gid: created.gid, osUser }
    }
    const reason = (result.stderr ?? '').trim() || `exit=${String(result.status)}`
    throw new Error(`ensureAccountUser: useradd 创建 ${osUser} 失败：${reason}`)
  }

  const created = lookup(osUser)
  if (!created || created.uid <= 0) {
    throw new Error(`ensureAccountUser: useradd 后未查到 ${osUser} 的有效 uid`)
  }
  return { uid: created.uid, gid: created.gid, osUser }
}

function uidOf(userId: number, deps: OsIdentityDeps = {}): number | undefined {
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0) return undefined
  const lookup = deps.lookup ?? defaultLookup
  const found = lookup(osUserNameOf(userId))
  if (!found || found.uid <= 0) return undefined
  return found.uid
}

function dropPrivilegesArgv(uid: number, gid: number): string[] {
  if (!Number.isSafeInteger(uid) || uid <= 0) {
    throw new Error(`dropPrivilegesArgv: 非法 uid ${String(uid)}（要求正整数）`)
  }
  if (!Number.isSafeInteger(gid) || gid <= 0) {
    throw new Error(`dropPrivilegesArgv: 非法 gid ${String(gid)}（要求正整数）`)
  }
  return ['setpriv', `--reuid=${uid}`, `--regid=${gid}`, '--clear-groups', '--']
}

function isDropPrivilegesAvailable(deps: OsIdentityDeps = {}): boolean {
  const exec = deps.exec ?? defaultExec
  try {
    const result = exec('setpriv', ['--version'])
    return !isMissingExecutable(result) && result.status === 0
  } catch {
    return false
  }
}

function deleteAccountUser(userId: number, deps: OsIdentityDeps = {}): { ok: boolean; detail: string } {
  validateUserId(userId, 'deleteAccountUser')
  const osUser = osUserNameOf(userId)
  const exec = deps.exec ?? defaultExec
  try {
    const result = exec('userdel', [osUser])
    if (result.status === 0) return { ok: true, detail: `userdel ${osUser} ok` }
    const reason = (result.stderr ?? '').trim() || `exit=${String(result.status)}`
    return { ok: false, detail: `userdel ${osUser} 失败：${reason}` }
  } catch (error) {
    return { ok: false, detail: `userdel ${osUser} 失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

function envWhitelist(
  account: string,
  uid: number,
  gid: number,
  options: EnvWhitelistOptions = {},
): { set: Record<string, string>; tombstone: string[] } {
  if (typeof account !== 'string' || !ACCOUNT_NAME_PATTERN.test(account)) {
    throw new Error(`envWhitelist: 非法账号名 ${account}`)
  }
  if (!Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(gid) || gid <= 0) {
    throw new Error(`envWhitelist: 非法 uid/gid ${String(uid)}/${String(gid)}`)
  }
  const parentEnv = options.env ?? process.env
  const root = options.tenantRoot ? resolve(options.tenantRoot) : tenantRootOf({})
  const accountRoot = safeAccountRoot(root, account)
  if (accountRoot === undefined) throw new Error(`envWhitelist: 非法账号名 ${account}`)
  const set: Record<string, string> = {
    HOME: accountRoot,
    PATH: typeof parentEnv['PATH'] === 'string' && parentEnv['PATH'].length > 0 ? parentEnv['PATH'] : DEFAULT_PATH,
    LANG: typeof parentEnv['LANG'] === 'string' && parentEnv['LANG'].length > 0 ? parentEnv['LANG'] : 'C.UTF-8',
    TERM: typeof parentEnv['TERM'] === 'string' && parentEnv['TERM'].length > 0 ? parentEnv['TERM'] : 'xterm-256color',
    TZ: typeof parentEnv['TZ'] === 'string' && parentEnv['TZ'].length > 0 ? parentEnv['TZ'] : 'UTC',
    TMPDIR: join(accountRoot, '.tmp'),
  }
  const whitelisted = new Set(Object.keys(set))
  const tombstone: string[] = []
  // 开发 84 §2.1.B：全部非白名单父环境键写 undefined tombstone（含敏感键与
  // Node 私有 IPC 键），与上游 childEnv 的 `{ ...scrubbedParentEnv(), ...extra }` 合并。
  for (const key of Object.keys(parentEnv)) {
    if (whitelisted.has(key)) continue
    if (parentEnv[key] === undefined) continue
    tombstone.push(key)
  }
  return { set, tombstone }
}

export {
  ensureAccountUser,
  uidOf,
  dropPrivilegesArgv,
  isDropPrivilegesAvailable,
  deleteAccountUser,
  envWhitelist,
}
