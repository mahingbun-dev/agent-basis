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

interface GroupLookupResult {
  gid: number
  group: string
}

type LookupByUidFn = (uid: number) => LookupResult | undefined

interface OsIdentityDeps {
  exec?: ExecFn
  lookup?: LookupFn
  /** 按 uid 查询 passwd 条目（冲突检测用；默认 getent passwd <uid>）。 */
  lookupByUid?: LookupByUidFn
  /** 按组名查询 /etc/group 条目（默认 getent group <name>）。 */
  lookupGroupByName?: (groupName: string) => GroupLookupResult | undefined
  /** 按 gid 查询 /etc/group 条目（默认 getent group <gid>）。 */
  lookupGroupByGid?: (gid: number) => GroupLookupResult | undefined
  /** 期望身份（B1）：存在则校验已存在用户/组，缺失时按显式 uid:gid 确定性重建。 */
  expected?: { uid: number; gid?: number }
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

function parseGroupLine(line: string): GroupLookupResult | undefined {
  const fields = line.split(':')
  if (fields.length < 3) return undefined
  const gid = Number(fields[2])
  const group = fields[0]
  if (!group || !Number.isInteger(gid) || gid < 0) return undefined
  return { gid, group }
}

function readPasswdFile(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function findPasswdEntry(content: string, predicate: (entry: LookupResult) => boolean): LookupResult | undefined {
  for (const line of content.split(/\r?\n/u)) {
    const parsed = parsePasswdLine(line)
    if (parsed && predicate(parsed)) return parsed
  }
  return undefined
}

function findGroupEntry(content: string, predicate: (entry: GroupLookupResult) => boolean): GroupLookupResult | undefined {
  for (const line of content.split(/\r?\n/u)) {
    const parsed = parseGroupLine(line)
    if (parsed && predicate(parsed)) return parsed
  }
  return undefined
}

function defaultLookupByUid(uid: number): LookupResult | undefined {
  const getent = spawnSync('getent', ['passwd', String(uid)], { encoding: 'utf8', timeout: 15_000 })
  if (getent.status === 0 && typeof getent.stdout === 'string' && getent.stdout.trim().length > 0) {
    return parsePasswdLine(getent.stdout.trim())
  }
  return findPasswdEntry(readPasswdFile('/etc/passwd'), entry => entry.uid === uid)
}

function defaultLookupGroup(value: string | number): GroupLookupResult | undefined {
  const getent = spawnSync('getent', ['group', String(value)], { encoding: 'utf8', timeout: 15_000 })
  if (getent.status === 0 && typeof getent.stdout === 'string' && getent.stdout.trim().length > 0) {
    return parseGroupLine(getent.stdout.trim())
  }
  return typeof value === 'number'
    ? findGroupEntry(readPasswdFile('/etc/group'), entry => entry.gid === value)
    : findGroupEntry(readPasswdFile('/etc/group'), entry => entry.group === value)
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

function writeFallbackPasswd(
  userName: string,
  homeDir: string,
  deps: OsIdentityDeps,
  explicit?: { uid: number; gid: number },
): { uid: number; gid: number } {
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
  const passwdByName = findPasswdEntry(passwd, entry => entry.user === userName)
  const groupByName = findGroupEntry(group, entry => entry.group === userName)

  let uid: number
  let gid: number
  if (explicit !== undefined) {
    if (!Number.isSafeInteger(explicit.uid) || explicit.uid <= 0) {
      throw new Error(`writeFallbackPasswd: 非法显式 uid ${String(explicit.uid)}`)
    }
    if (!Number.isSafeInteger(explicit.gid) || explicit.gid <= 0) {
      throw new Error(`writeFallbackPasswd: 非法显式 gid ${String(explicit.gid)}`)
    }
    uid = explicit.uid
    gid = explicit.gid
    if (passwdByName && (passwdByName.uid !== uid || passwdByName.gid !== gid)) {
      throw new Error(
        `writeFallbackPasswd: OS 用户 ${userName} 已存在但身份不匹配（现有 uid=${passwdByName.uid} gid=${passwdByName.gid}，期望 uid=${uid} gid=${gid}）`,
      )
    }
    const occupiedUid = findPasswdEntry(passwd, entry => entry.uid === uid && entry.user !== userName)
    if (occupiedUid) {
      throw new Error(`writeFallbackPasswd: 持久 uid ${uid} 已被用户 ${occupiedUid.user} 占用`)
    }
    if (groupByName && groupByName.gid !== gid) {
      throw new Error(
        `writeFallbackPasswd: 同名组 ${userName} 已存在但 gid 不匹配（现有 gid=${groupByName.gid}，期望 gid=${gid}）`,
      )
    }
    const occupiedGid = findGroupEntry(group, entry => entry.gid === gid && entry.group !== userName)
    if (occupiedGid) {
      throw new Error(`writeFallbackPasswd: 持久 gid ${gid} 已被组 ${occupiedGid.group} 占用`)
    }
  } else {
    if (passwdByName) {
      throw new Error(`writeFallbackPasswd: OS 用户 ${userName} 已存在（uid=${passwdByName.uid} gid=${passwdByName.gid}）`)
    }
    if (groupByName) {
      throw new Error(`writeFallbackPasswd: 同名组 ${userName} 已存在（gid=${groupByName.gid}）`)
    }
    const usedUids = new Set<number>()
    const usedGids = new Set<number>()
    for (const line of passwd.split(/\r?\n/u)) {
      const parsed = parsePasswdLine(line)
      if (parsed) usedUids.add(parsed.uid)
    }
    for (const line of group.split(/\r?\n/u)) {
      const parsed = parseGroupLine(line)
      if (parsed) usedGids.add(parsed.gid)
    }
    let candidate = 1000
    while (usedUids.has(candidate) || usedGids.has(candidate) || candidate === 0) candidate += 1
    uid = candidate
    gid = candidate
  }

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

  if (!passwdByName) appendLine(passwdPath, passwd, `${userName}:x:${uid}:${gid}::${homeDir}:/bin/bash`, 0o644)
  if (!groupByName) appendLine(groupPath, group, `${userName}:x:${gid}:`, 0o644)
  if (existsSync(shadowPath)) {
    const shadow = readFileSync(shadowPath, 'utf8')
    const hasShadow = shadow.split(/\r?\n/u).some(line => line.startsWith(`${userName}:`))
    if (!hasShadow) appendLine(shadowPath, shadow, `${userName}:!:::::::`, 0o640)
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

function validateExpected(expected: unknown): { uid: number; gid?: number } | undefined {
  if (expected === undefined) return undefined
  if (typeof expected !== 'object' || expected === null) {
    throw new Error('ensureAccountUser: 非法期望身份（expected 必须为对象）')
  }
  const { uid, gid } = expected as { uid?: unknown; gid?: unknown }
  if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid <= 0) {
    throw new Error(`ensureAccountUser: 非法期望 uid ${String(uid)}`)
  }
  if (gid !== undefined && (typeof gid !== 'number' || !Number.isSafeInteger(gid) || gid <= 0)) {
    throw new Error(`ensureAccountUser: 非法期望 gid ${JSON.stringify(gid)}`)
  }
  return gid === undefined ? { uid } : { uid, gid }
}

function readbackPasswdUser(
  userName: string,
  deps: OsIdentityDeps,
  lookup: LookupFn,
): LookupResult | undefined {
  if (deps.lookup !== undefined) return lookup(userName)
  if (deps.passwdPath !== undefined) {
    return findPasswdEntry(readPasswdFile(deps.passwdPath), entry => entry.user === userName)
  }
  return defaultLookup(userName)
}

function readbackGroup(
  groupName: string,
  deps: OsIdentityDeps,
  lookupGroupByName: (name: string) => GroupLookupResult | undefined,
): GroupLookupResult | undefined {
  if (deps.lookupGroupByName !== undefined) return lookupGroupByName(groupName)
  if (deps.groupPath !== undefined) {
    return findGroupEntry(readPasswdFile(deps.groupPath), entry => entry.group === groupName)
  }
  return defaultLookupGroup(groupName)
}

function ensureAccountUser(userId: number, deps: OsIdentityDeps = {}): { uid: number; gid: number; osUser: string } {
  validateUserId(userId, 'ensureAccountUser')
  const osUser = osUserNameOf(userId)
  const lookup = deps.lookup ?? defaultLookup
  const exec = deps.exec ?? defaultExec
  const lookupByUid = deps.lookupByUid ?? defaultLookupByUid
  const lookupGroupByName = deps.lookupGroupByName ?? ((name: string) => defaultLookupGroup(name))
  const lookupGroupByGid = deps.lookupGroupByGid ?? ((gid: number) => defaultLookupGroup(gid))
  const expected = validateExpected(deps.expected)

  const existing = lookup(osUser)
  if (existing) {
    if (existing.uid <= 0) {
      throw new Error(`ensureAccountUser: OS 用户 ${osUser} 的 uid 非法（${existing.uid}）`)
    }
    if (expected && (existing.uid !== expected.uid || (expected.gid !== undefined && existing.gid !== expected.gid))) {
      const expectedGid = expected.gid === undefined ? '-' : String(expected.gid)
      throw new Error(
        `ensureAccountUser: OS 用户 ${osUser} 已存在但身份不匹配（现有 uid=${existing.uid} gid=${existing.gid}，期望 uid=${expected.uid} gid=${expectedGid}）`,
      )
    }
    return { uid: existing.uid, gid: existing.gid, osUser }
  }

  const homeDir = homeDirOf(userId, osUser, deps)

  if (expected === undefined) {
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

  if (expected.gid === undefined) {
    throw new Error(`ensureAccountUser: ${osUser} 不存在且期望身份缺少 gid（无法按持久 uid:gid 重建）`)
  }

  // B1 确定性重建：持久 uid:gid 是唯一来源；禁止 -o/--non-unique，冲突即抛错。
  const occupiedUid = lookupByUid(expected.uid)
  if (occupiedUid && occupiedUid.user !== osUser) {
    throw new Error(`ensureAccountUser: 持久 uid ${expected.uid} 已被用户 ${occupiedUid.user} 占用（${osUser} 无法重建）`)
  }
  if (occupiedUid && occupiedUid.user === osUser) {
    throw new Error(`ensureAccountUser: uid ${expected.uid} 已属于 ${osUser} 但按用户名查询缺失（passwd 状态不一致）`)
  }

  const expectedGid = expected.gid
  let createdGroup = false
  const existingGroup = lookupGroupByName(osUser)
  if (existingGroup) {
    if (existingGroup.gid !== expectedGid) {
      throw new Error(
        `ensureAccountUser: 同名组 ${osUser} 已存在但 gid 不匹配（现有 gid=${existingGroup.gid}，期望 gid=${expectedGid}）`,
      )
    }
  } else {
    const occupiedGid = lookupGroupByGid(expectedGid)
    if (occupiedGid) {
      throw new Error(`ensureAccountUser: 持久 gid ${expectedGid} 已被组 ${occupiedGid.group} 占用（${osUser} 无法重建）`)
    }
    const groupadd = exec('groupadd', ['-g', String(expectedGid), osUser])
    if (groupadd.status !== 0) {
      if (isMissingExecutable(groupadd)) {
        writeFallbackPasswd(osUser, homeDir, deps, { uid: expected.uid, gid: expectedGid })
        const actualUser = readbackPasswdUser(osUser, deps, lookup)
        if (!actualUser || actualUser.uid !== expected.uid || actualUser.gid !== expectedGid) {
          throw new Error(
            `ensureAccountUser: 兜底创建 ${osUser} 后回读校验失败（期望 uid=${expected.uid} gid=${expectedGid}，实际 ${actualUser ? `uid=${actualUser.uid} gid=${actualUser.gid}` : '缺失'}）`,
          )
        }
        return { uid: actualUser.uid, gid: actualUser.gid, osUser }
      }
      const reason = (groupadd.stderr ?? '').trim() || `exit=${String(groupadd.status)}`
      throw new Error(`ensureAccountUser: groupadd 创建 ${osUser} 失败：${reason}`)
    }
    createdGroup = true
  }

  const useradd = exec('useradd', [
    '-r', '-M', '-u', String(expected.uid), '-g', String(expectedGid), '-d', homeDir, '-s', '/bin/bash', osUser,
  ])
  if (useradd.status !== 0) {
    if (isMissingExecutable(useradd)) {
      writeFallbackPasswd(osUser, homeDir, deps, { uid: expected.uid, gid: expectedGid })
      const actualUser = readbackPasswdUser(osUser, deps, lookup)
      if (!actualUser || actualUser.uid !== expected.uid || actualUser.gid !== expectedGid) {
        throw new Error(
          `ensureAccountUser: 兜底创建 ${osUser} 后回读校验失败（期望 uid=${expected.uid} gid=${expectedGid}，实际 ${actualUser ? `uid=${actualUser.uid} gid=${actualUser.gid}` : '缺失'}）`,
        )
      }
      return { uid: actualUser.uid, gid: actualUser.gid, osUser }
    }
    if (createdGroup) {
      try {
        exec('groupdel', [osUser])
      } catch {
        // 清理失败不掩盖原始创建错误。
      }
    }
    const reason = (useradd.stderr ?? '').trim() || `exit=${String(useradd.status)}`
    throw new Error(`ensureAccountUser: useradd 按持久身份创建 ${osUser} 失败：${reason}`)
  }

  const actualUser = readbackPasswdUser(osUser, deps, lookup)
  if (!actualUser || actualUser.uid <= 0) {
    throw new Error(`ensureAccountUser: 按持久身份创建 ${osUser} 后未查到有效 uid`)
  }
  if (actualUser.uid !== expected.uid || actualUser.gid !== expectedGid) {
    throw new Error(
      `ensureAccountUser: ${osUser} 创建后回读 uid/gid 与持久身份不一致（期望 uid=${expected.uid} gid=${expectedGid}，实际 uid=${actualUser.uid} gid=${actualUser.gid}）`,
    )
  }
  const actualGroup = readbackGroup(osUser, deps, lookupGroupByName)
  if (!actualGroup || actualGroup.gid !== expectedGid) {
    throw new Error(
      `ensureAccountUser: ${osUser} 创建后回读组不一致（期望 gid=${expectedGid}，实际 ${actualGroup ? `gid=${actualGroup.gid}` : '缺失'}）`,
    )
  }
  return { uid: actualUser.uid, gid: actualUser.gid, osUser }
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
