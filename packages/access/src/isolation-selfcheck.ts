/**
 * 隔离基线启动自检（设计 83 §4.5 / 开发 84 §2.1）。
 *
 * 五项真实条件：
 * 1. 子进程降权自检：以账号 uid 经 `setpriv + landlock-run` 链路读写自己的探针文件成功；
 * 2. 账号根可写：账号根为真实目录且属主 = 账号 uid，账号 uid 对账号根 `touch` 成功；
 * 3. Landlock 只读写拒绝：账号 uid 对 world-writable 但 Landlock 只读路径（默认 `/dev/shm`）
 *    `touch` 被拒绝（必须拿到 EACCES/EPERM 等权限拒绝证据，ENOENT/125 拒绝不通过）；
 * 4. 降权真实性：同一链路 `id -u` 等于账号 uid（非 root），且读 root 属主 0700 目录失败；
 * 5. 跨账号：账号 A 的 uid 读/列与写入账号 B 的 0700 目录均失败（不足两个账号时 skipped）。
 *
 * 探针目录一律 `mkdtemp` 随机后缀（并发启动不会互相删除）；探针在结束时清理，不碰业务数据；
 * `detail` 只记结论，不记凭据/文件内容。任一项失败 → `{ok:false, degraded:true}`，
 * 由调用方强制 `ETERNA_ALLOW_FULL_ACCESS=0` 并醒目告警。
 * 父目录不可穿越时给出独立 detail（指出具体父目录与 mode）。
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACCOUNT_NAME_PATTERN, safeAccountRoot } from './account-name.ts'

export interface SelfcheckAccount {
  account?: string
  userId?: number
  osUser?: string
  uid: number
  gid: number
  workspace?: string
  root?: string
}

export type SelfcheckCheckName =
  | 'drop-privileges'
  | 'account-root-write'
  | 'landlock-ro-write-deny'
  | 'authenticity'
  | 'cross-account'

export interface SelfcheckCheck {
  name: SelfcheckCheckName
  ok: boolean
  skipped?: boolean
  detail: string
}

export interface SelfcheckResult {
  ok: boolean
  checks: SelfcheckCheck[]
  degraded: boolean
  warnings: string[]
  /** 账号根异常/非法而跳过自检并隔离的账号（单账号隔离，不导致全实例降级）。 */
  isolatedAccounts?: string[]
  /** B1 就绪判定：ok 且无部分账号隔离（isolated/skipped）时为 true；不得只凭 ok 判断就绪。 */
  ready?: boolean
}

export interface SelfcheckExecResult {
  status: number | null
  stdout?: string
  stderr?: string
  error?: NodeJS.ErrnoException | undefined
}

type SelfcheckExec = (file: string, args: string[]) => SelfcheckExecResult

interface SelfcheckLookupResult {
  uid: number
  gid: number
}

export interface StatLike {
  uid: number
  gid: number
  mode: number
  isDirectory?: () => boolean
  isSymbolicLink?: () => boolean
}

export interface IsolationSelfcheckDeps {
  env?: Record<string, string | undefined> | undefined
  tenantRoot?: string | undefined
  dshHome?: string | undefined
  launcher?: string | undefined
  resolveUpstreamLauncher?: () => string | undefined
  accounts?: readonly SelfcheckAccount[]
  protectedDir?: string
  worldWritablePath?: string
  exec?: SelfcheckExec
  lookup?: (userName: string) => SelfcheckLookupResult | undefined
  exists?: (path: string) => boolean
  mkdir?: (path: string, mode: number) => void
  mkdtemp?: (prefix: string) => string
  remove?: (path: string) => void
  chmod?: (path: string, mode: number) => void
  chown?: (path: string, uid: number, gid: number) => void
  writeFile?: (path: string, content: string, mode: number) => void
  stat?: (path: string) => StatLike
  lstat?: (path: string) => StatLike
  warn?: (message: string) => void
  warnings?: readonly string[]
  pid?: number
  /** B1：users.db 已持久化 uid/gid 集合（专用自检账号必须避让，不得占号）。 */
  reservedUids?: readonly number[]
  reservedGids?: readonly number[]
  /** B1：自检前跳过的已隔离账号（非空 → ready=false，标注部分账号隔离）。 */
  skippedQuarantinedAccounts?: readonly string[]
  /** B1：专用自检账号 uid/gid 挑选器（默认扫描 /etc/passwd、/etc/group 避让占用）。 */
  pickDedicatedIds?: (
    reservedUids: ReadonlySet<number>,
    reservedGids: ReadonlySet<number>,
  ) => { uid: number; gid: number } | undefined
}

const DEFAULT_LAUNCHER = '/usr/local/libexec/eterna/landlock-run'
const DEFAULT_WORLD_WRITABLE = '/dev/shm'
const DEFAULT_SETPRIV_ARGS = (uid: number, gid: number): string[] => [
  `--reuid=${String(uid)}`,
  `--regid=${String(gid)}`,
  '--clear-groups',
  '--',
]
const MARKER = 'eterna-selfcheck'

function defaultExec(file: string, args: string[]): SelfcheckExecResult {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 15_000 })
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  }
}

function defaultPickDedicatedIds(
  reservedUids: ReadonlySet<number>,
  reservedGids: ReadonlySet<number>,
): { uid: number; gid: number } | undefined {
  const usedUids = new Set<number>(reservedUids)
  const usedGids = new Set<number>(reservedGids)
  try {
    for (const line of readFileSync('/etc/passwd', 'utf8').split(/\r?\n/u)) {
      const fields = line.split(':')
      const uid = Number(fields[2])
      if (fields.length >= 3 && Number.isInteger(uid) && uid >= 0) usedUids.add(uid)
    }
  } catch {
    // /etc/passwd 不可读时仅依 reserved 集合挑选。
  }
  try {
    for (const line of readFileSync('/etc/group', 'utf8').split(/\r?\n/u)) {
      const fields = line.split(':')
      const gid = Number(fields[2])
      if (fields.length >= 3 && Number.isInteger(gid) && gid >= 0) usedGids.add(gid)
    }
  } catch {
    // /etc/group 不可读时仅依 reserved 集合挑选。
  }
  const pick = (used: Set<number>): number | undefined => {
    for (let candidate = 999; candidate >= 101; candidate -= 1) {
      if (!used.has(candidate)) return candidate
    }
    for (let candidate = 1000; candidate <= 60000; candidate += 1) {
      if (!used.has(candidate)) return candidate
    }
    return undefined
  }
  const uid = pick(usedUids)
  const gid = pick(usedGids)
  if (uid === undefined || gid === undefined) return undefined
  return { uid, gid }
}

function defaultLookup(userName: string): SelfcheckLookupResult | undefined {
  const result = spawnSync('getent', ['passwd', userName], { encoding: 'utf8', timeout: 15_000 })
  if (result.status !== 0 || typeof result.stdout !== 'string') return undefined
  const fields = result.stdout.trim().split(':')
  if (fields.length < 4) return undefined
  const uid = Number(fields[2])
  const gid = Number(fields[3])
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || uid <= 0) return undefined
  return { uid, gid }
}

/**
 * 默认副本缺失时回退上游 `@deepseek-ai/node-addon-system` 的 `launcherPath()` 语义（m-4）：
 * 按真实 pnpm 依赖链解析 `@deepseek-ai/dsh` → `dsh-sandbox-local` → `node-addon-system`
 * → `node-addon-system-<platform>-<arch>` → 平台包同级 `bin/landlock-run`（避免在根
 * node_modules 直接解析平台包，pnpm 隔离布局下会 MODULE_NOT_FOUND）。
 */
export interface UpstreamLauncherOptions {
  roots?: readonly string[]
  platform?: string
  arch?: string
  exists?: (path: string) => boolean
}

function packageDirFromResolve(req: NodeJS.Require, name: string): string | undefined {
  try {
    return dirname(req.resolve(`${name}/package.json`))
  } catch {
    // 某些包 exports 未暴露 package.json，退回解析入口后向上找 package.json。
  }
  try {
    let current = dirname(req.resolve(name))
    for (let depth = 0; depth < 16; depth += 1) {
      const pkgPath = join(current, 'package.json')
      try {
        const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'))
        if (parsed !== null && typeof parsed === 'object' && (parsed as { name?: unknown }).name === name) return current
      } catch {
        // 继续向上
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  } catch {
    // 未安装
  }
  return undefined
}

export function resolveUpstreamLandlockLauncher(options: UpstreamLauncherOptions = {}): string | undefined {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const platformPackage = `@deepseek-ai/node-addon-system-${platform}-${arch}`
  const has = options.exists ?? existsSync
  const repoRoot = fileURLToPath(new URL('../../../package.json', import.meta.url))
  const roots = options.roots ?? [
    '/repo/package.json',
    join(process.cwd(), 'package.json'),
    repoRoot,
  ]
  const seen = new Set<string>()
  for (const rawRoot of roots) {
    const root = rawRoot.endsWith('package.json') ? rawRoot : join(rawRoot, 'package.json')
    if (seen.has(root)) continue
    seen.add(root)
    try {
      const rootReq = createRequire(root)
      const dshDir = packageDirFromResolve(rootReq, '@deepseek-ai/dsh')
      if (dshDir === undefined) continue
      const dshReq = createRequire(join(dshDir, 'package.json'))
      const sandboxDir = packageDirFromResolve(dshReq, '@deepseek-ai/dsh-sandbox-local')
      if (sandboxDir === undefined) continue
      const sandboxReq = createRequire(join(sandboxDir, 'package.json'))
      const addonDir = packageDirFromResolve(sandboxReq, '@deepseek-ai/node-addon-system')
      if (addonDir === undefined) continue
      const addonReq = createRequire(join(addonDir, 'package.json'))
      const platformDir = packageDirFromResolve(addonReq, platformPackage)
      if (platformDir === undefined) continue
      const candidate = join(platformDir, 'bin', 'landlock-run')
      if (has(candidate)) return candidate
    } catch {
      // 下一个候选根
    }
  }
  return undefined
}

function defaultUpstreamLauncher(): string | undefined {
  const roots: string[] = []
  const dshPkg = process.env['DSH_PKG']
  if (typeof dshPkg === 'string' && dshPkg.trim().length > 0) roots.push(join(dshPkg, 'package.json'))
  roots.push('/repo/package.json', join(process.cwd(), 'package.json'))
  return resolveUpstreamLandlockLauncher({ roots })
}

/**
 * 自检前置条件（B-1）：创建 tenantRoot 仅授予穿越权 `0711`，DSH_HOME / tenantRoot
 * 只放宽穿越（x）而不放宽内容读（r）。entrypoint 在调用自检前执行同样的 preflight；
 * 独立运行 CLI 时也由本函数保证，失败通过异常/警告上抛。
 */
export function prepareSelfcheckPrerequisites(deps: {
  dshHome: string
  tenantRoot: string
  exists?: (path: string) => boolean
  mkdir?: (path: string, mode: number) => void
  chmod?: (path: string, mode: number) => void
}): void {
  const has = deps.exists ?? existsSync
  const mkdir = deps.mkdir ?? ((path: string, mode: number) => {
    mkdirSync(path, { recursive: true, mode })
  })
  const chmod = deps.chmod ?? ((path: string, mode: number) => {
    chmodSync(path, mode)
  })
  const dshHome = resolve(deps.dshHome)
  const tenantRoot = resolve(deps.tenantRoot)
  if (!has(dshHome)) mkdir(dshHome, 0o711)
  chmod(dshHome, 0o711)
  if (!has(tenantRoot)) mkdir(tenantRoot, 0o711)
  chmod(tenantRoot, 0o711)
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`
}

function chainArgs(
  uid: number,
  gid: number,
  launcher: string,
  workspace: string,
  command: string,
): { file: string; args: string[] } {
  return {
    file: 'setpriv',
    args: [
      ...DEFAULT_SETPRIV_ARGS(uid, gid),
      launcher,
      '--ro',
      '/',
      '--rw',
      '/dev/null',
      '--rw',
      '/tmp',
      '--rw',
      workspace,
      '--',
      '/bin/sh',
      '-c',
      command,
    ],
  }
}

function failureDetail(result: SelfcheckExecResult): string {
  if (result.error) {
    const code = result.error.code
    return `执行失败（${code ?? result.error.message}）`
  }
  const stderr = (result.stderr ?? '').trim()
  const tail = stderr.length > 0 ? `：${stderr.slice(0, 160)}` : ''
  return `退出码 ${String(result.status)}${tail}`
}

const PERMISSION_DENIED_RE = /Permission denied|Operation not permitted|EACCES|EPERM|Read-only file system|EROFS/iu

/**
 * 判定「确实被拒绝」：
 * - spawn 错误（含 ENOENT）→ 不是拒绝；
 * - 退出码 0 → 越权；
 * - 退出码 125/126/127/null → 启动器/命令链路失败，不构成拒绝证据；
 * - stderr 必须含权限拒绝 errno/文案（EACCES/EPERM/Permission denied 等），
 *   避免「目录不存在/命令拼错」被误判为拒绝（假绿）。
 */
function expectDenied(
  result: SelfcheckExecResult,
  action = '读取',
): { ok: boolean; detail: string } {
  if (result.error) {
    return { ok: false, detail: `无法执行降权链路（${result.error.code ?? result.error.message}）` }
  }
  if (result.status === 0) return { ok: false, detail: `意外成功（存在越权${action}）` }
  if (result.status === null || result.status === 125 || result.status === 126 || result.status === 127) {
    return { ok: false, detail: `降权链路失败（${failureDetail(result)}），无权限拒绝证据` }
  }
  const stderr = result.stderr ?? ''
  if (!PERMISSION_DENIED_RE.test(stderr)) {
    const tail = stderr.trim().length > 0 ? `：${stderr.trim().slice(0, 160)}` : ''
    return { ok: false, detail: `未取得权限拒绝证据（退出码 ${String(result.status)}${tail}）` }
  }
  return { ok: true, detail: `${action}被拒绝（退出码 ${String(result.status)}）` }
}

function modeText(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, '0')
}

/**
 * 从 `/` 到 `target`（含 target）逐级检查 `uid/gid` 是否具备 x（穿越）权限；
 * 返回第一处不可穿越目录的说明，没有则 undefined。符号链接按目标权限（stat）。
 */
function findUntraversableAncestor(
  target: string,
  uid: number,
  gid: number,
  stat: (path: string) => StatLike,
): string | undefined {
  const absolute = resolve(target)
  const parts = absolute.split('/').filter(part => part.length > 0)
  let current = '/'
  for (const part of parts) {
    current = current === '/' ? `/${part}` : `${current}/${part}`
    let st: StatLike
    try {
      st = stat(current)
    } catch {
      // 缺失组件由调用方的原始失败详情说明（如 ENOENT），此处不误报为不可穿越。
      return undefined
    }
    const needed = st.uid === uid ? 0o100 : st.gid === gid ? 0o010 : 0o001
    if ((st.mode & needed) === 0) {
      return `${current}（mode=${modeText(st.mode)}，缺少 x 权限；需 0711 仅授予穿越）`
    }
  }
  return undefined
}

function resolveAccountWorkspace(
  account: SelfcheckAccount,
  tenantRoot: string,
): string | undefined {
  const candidate = account.workspace ?? account.root
  if (account.account !== undefined) {
    if (!ACCOUNT_NAME_PATTERN.test(account.account)) return undefined
    const expected = safeAccountRoot(tenantRoot, account.account)
    if (expected === undefined) return undefined
    if (candidate === undefined) return expected
    return resolve(candidate) === resolve(expected) ? resolve(expected) : undefined
  }
  return candidate === undefined ? undefined : resolve(candidate)
}

/**
 * 执行启动自检。不修改环境变量；失败时由调用方（脚本/插件）强制降级。
 */
export function runIsolationSelfcheck(deps: IsolationSelfcheckDeps = {}): SelfcheckResult {
  const env = deps.env ?? process.env
  const tenantRoot = resolve(deps.tenantRoot ?? env['ETERNA_TENANT_ROOT'] ?? join(env['DSH_HOME'] ?? process.cwd(), 'workspaces'))
  const dshHome = resolve(deps.dshHome ?? env['DSH_HOME'] ?? process.cwd())
  const exec = deps.exec ?? defaultExec
  const lookup = deps.lookup ?? defaultLookup
  const hasPath = deps.exists ?? existsSync
  const mkdtemp = deps.mkdtemp ?? ((prefix: string) => mkdtempSync(prefix))
  const remove = deps.remove ?? ((path: string) => {
    rmSync(path, { recursive: true, force: true })
  })
  const chmod = deps.chmod ?? ((path: string, mode: number) => {
    chmodSync(path, mode)
  })
  const chown = deps.chown ?? ((path: string, uid: number, gid: number) => {
    chownSync(path, uid, gid)
  })
  const writeFile = deps.writeFile ?? ((path: string, content: string, mode: number) => {
    writeFileSync(path, content, { encoding: 'utf8', mode })
  })
  const stat = deps.stat ?? ((path: string) => statSync(path))
  const lstat = deps.lstat ?? ((path: string) => lstatSync(path))
  const warn = deps.warn ?? ((message: string) => {
    process.stderr.write(message.endsWith('\n') ? message : `${message}\n`)
  })

  const warnings: string[] = [...(deps.warnings ?? [])]
  // m-7：显式启动器空串按未设置处理（与 entrypoint / wrap 口径一致）。
  const rawLauncher = deps.launcher ?? env['ETERNA_LANDLOCK_LAUNCHER']
  const explicitLauncher = typeof rawLauncher === 'string' && rawLauncher.trim().length > 0 ? rawLauncher : undefined
  let launcher = explicitLauncher ?? DEFAULT_LAUNCHER
  if (!hasPath(launcher) && explicitLauncher === undefined) {
    const upstream = (deps.resolveUpstreamLauncher ?? defaultUpstreamLauncher)()
    if (upstream !== undefined && hasPath(upstream)) {
      warnings.push(`默认 landlock 启动器缺失（${launcher}），回退上游 launcherPath：${upstream}`)
      launcher = upstream
    }
  }
  const token = randomBytes(8).toString('hex')

  const checks: SelfcheckCheck[] = []
  const cleanupPaths: string[] = []
  let dedicatedUser: string | undefined
  let dedicatedCreated = false
  let dedicatedGroupCreated = false
  let dedicatedInUse = false
  let selected: { uid: number; gid: number; workspace: string } | undefined
  let eligibilityError = ''

  // B-5：自检只检查健康账号（根为真实目录、属主=uid、gid 匹配、0700）；账号根异常或
  // 账号名非法的账号记入 isolatedAccounts + warning（单账号隔离），不拉全实例失败；
  // 没有健康账号时回退专用自检账号。
  const isolatedAccounts: string[] = []
  const healthyAccounts: SelfcheckAccount[] = []
  const candidates = deps.accounts ?? []
  for (const candidate of candidates) {
    const label = candidate.account ?? `uid=${String(candidate.uid)}`
    if (!Number.isSafeInteger(candidate.uid) || candidate.uid <= 0
      || !Number.isSafeInteger(candidate.gid) || candidate.gid <= 0) {
      isolatedAccounts.push(label)
      warnings.push(`账号 ${label} 的 uid/gid 非法，跳过自检并隔离`)
      continue
    }
    if (candidate.account !== undefined && !ACCOUNT_NAME_PATTERN.test(candidate.account)) {
      isolatedAccounts.push(label)
      warnings.push(`账号 ${label} 账号名不符合白名单，跳过自检并隔离`)
      continue
    }
    const workspace = resolveAccountWorkspace(candidate, tenantRoot)
    if (workspace === undefined) {
      isolatedAccounts.push(label)
      warnings.push(`账号 ${label} 工作区路径越界，跳过自检并隔离`)
      continue
    }
    let rootStat: StatLike
    try {
      rootStat = lstat(workspace)
    } catch (error) {
      isolatedAccounts.push(label)
      warnings.push(`账号 ${label} 账号根不可用（${error instanceof Error ? error.message : String(error)}），跳过自检并隔离`)
      continue
    }
    const isDir = typeof rootStat.isDirectory === 'function' ? rootStat.isDirectory() : true
    const isLink = typeof rootStat.isSymbolicLink === 'function' ? rootStat.isSymbolicLink() : false
    if (isLink || !isDir) {
      isolatedAccounts.push(label)
      warnings.push(`账号 ${label} 账号根不是真实目录，跳过自检并隔离：${workspace}`)
      continue
    }
    if (rootStat.uid !== candidate.uid || rootStat.gid !== candidate.gid) {
      isolatedAccounts.push(label)
      warnings.push(`账号 ${label} 账号根属主不匹配（期望 ${String(candidate.uid)}:${String(candidate.gid)}，实际 ${String(rootStat.uid)}:${String(rootStat.gid)}），跳过自检并隔离`)
      continue
    }
    if ((rootStat.mode & 0o777) !== 0o700) {
      isolatedAccounts.push(label)
      warnings.push(`账号 ${label} 账号根权限异常（mode=${modeText(rootStat.mode)}，期望 0700），跳过自检并隔离`)
      continue
    }
    healthyAccounts.push({ ...candidate, workspace })
  }
  const accounts = healthyAccounts

  const firstAccount = accounts[0]
  if (firstAccount) {
    const workspace = resolveAccountWorkspace(firstAccount, tenantRoot)
    if (workspace === undefined) {
      eligibilityError = '首个账号的工作区路径越界或账号名非法'
    } else {
      selected = { uid: firstAccount.uid, gid: firstAccount.gid, workspace }
    }
  } else {
    dedicatedUser = 'eterna-selfcheck'
    const reservedUids = new Set<number>(deps.reservedUids ?? [])
    const reservedGids = new Set<number>(deps.reservedGids ?? [])
    for (const candidate of candidates) {
      if (Number.isSafeInteger(candidate.uid) && candidate.uid > 0) reservedUids.add(candidate.uid)
      if (Number.isSafeInteger(candidate.gid) && candidate.gid > 0) reservedGids.add(candidate.gid)
    }
    const existing = lookup(dedicatedUser)
    const existingCollides = existing !== undefined && existing.uid > 0
      && (reservedUids.has(existing.uid) || reservedGids.has(existing.gid))
    if (existing && existing.uid > 0 && !existingCollides) {
      // 复用已存在且不冲突的专用自检账号；B1：结束时仍必删。
      dedicatedCreated = false
      dedicatedInUse = true
    } else {
      if (existing && existing.uid > 0) {
        // 残留专用账号占用 users.db 持久 uid/gid：先删除，再按避让规则重建。
        try {
          exec('userdel', [dedicatedUser])
        } catch {
          // 清理失败由后续创建失败暴露。
        }
        try {
          exec('groupdel', [dedicatedUser])
        } catch {
          // 组可能不存在。
        }
      }
      const pick = deps.pickDedicatedIds ?? defaultPickDedicatedIds
      const ids = pick(reservedUids, reservedGids)
      if (ids === undefined) {
        eligibilityError = '专用自检账号创建失败（无法挑选避让持久 uid/gid 的空闲编号）'
      } else if (
        !Number.isSafeInteger(ids.uid) || ids.uid <= 0 || !Number.isSafeInteger(ids.gid) || ids.gid <= 0
      ) {
        eligibilityError = `专用自检账号创建失败（挑选的 uid/gid 非法：${String(ids.uid)}/${String(ids.gid)}）`
      } else if (reservedUids.has(ids.uid) || reservedGids.has(ids.gid)) {
        eligibilityError = `专用自检账号创建失败（挑选的 uid/gid 落在持久集合内：${String(ids.uid)}/${String(ids.gid)}）`
      } else {
        const grp = exec('groupadd', ['-g', String(ids.gid), dedicatedUser])
        if (grp.status === 0) {
          dedicatedGroupCreated = true
        } else {
          eligibilityError = grp.error
            ? `专用自检账号创建失败（groupadd：${grp.error.code ?? grp.error.message}）`
            : `专用自检账号创建失败（groupadd 退出码 ${String(grp.status)}）`
        }
        if (eligibilityError.length === 0) {
          const add = exec('useradd', [
            '-r', '-M', '-u', String(ids.uid), '-g', String(ids.gid), '-s', '/bin/sh', dedicatedUser,
          ])
          if (add.status === 0) {
            dedicatedCreated = true
            dedicatedInUse = true
          } else {
            eligibilityError = add.error
              ? `专用自检账号创建失败（${add.error.code ?? add.error.message}）`
              : `专用自检账号创建失败（退出码 ${String(add.status)}）`
            if (dedicatedGroupCreated) {
              try {
                exec('groupdel', [dedicatedUser])
              } catch {
                // 回滚组失败不覆盖原始错误。
              }
              dedicatedGroupCreated = false
            }
          }
        }
      }
    }
    if (eligibilityError.length === 0) {
      const found = lookup(dedicatedUser)
      if (found && found.uid > 0) {
        if (reservedUids.has(found.uid) || reservedGids.has(found.gid)) {
          eligibilityError = `专用自检账号 uid/gid 与 users.db 持久身份冲突（uid=${String(found.uid)} gid=${String(found.gid)}）`
        } else {
          let workspace: string | undefined
          try {
            workspace = mkdtemp(join(tenantRoot, '.selfcheck-ws-'))
            cleanupPaths.push(workspace)
            chmod(workspace, 0o700)
            chown(workspace, found.uid, found.gid)
            selected = { uid: found.uid, gid: found.gid, workspace }
          } catch (error) {
            eligibilityError = `专用自检账号工作区创建失败：${error instanceof Error ? error.message : String(error)}`
          }
        }
      } else {
        eligibilityError = dedicatedCreated
          ? '专用自检账号创建后无法解析 uid'
          : '专用自检账号创建失败（getent 未查到）'
      }
    }
  }

  const launcherMissing = !hasPath(launcher)
  const describeWithAncestor = (
    uid: number,
    gid: number,
    target: string,
    result: SelfcheckExecResult,
  ): string => {
    const ancestor = findUntraversableAncestor(target, uid, gid, stat)
    if (ancestor !== undefined) {
      return `父目录不可穿越：${ancestor}；原始失败：${failureDetail(result)}`
    }
    return failureDetail(result)
  }

  // ① 子进程降权自检：以账号 uid 经 setpriv + landlock-run 读写自己工作区探针
  if (!selected) {
    checks.push({ name: 'drop-privileges', ok: false, detail: eligibilityError || '没有可用的账号或专用自检 uid' })
  } else if (launcherMissing) {
    checks.push({ name: 'drop-privileges', ok: false, detail: `landlock 启动器缺失：${launcher}` })
  } else {
    let probeDir: string | undefined
    try {
      probeDir = mkdtemp(join(selected.workspace, '.selfcheck-'))
      cleanupPaths.push(probeDir)
      chmod(probeDir, 0o700)
      chown(probeDir, selected.uid, selected.gid)
      const probeFile = join(probeDir, 'probe')
      const command = `printf '%s' ${shellQuote(MARKER)} > ${shellQuote(probeFile)} && cat ${shellQuote(probeFile)}`
      const { file, args } = chainArgs(selected.uid, selected.gid, launcher, selected.workspace, command)
      const result = exec(file, args)
      const output = result.stdout ?? ''
      if (result.status === 0 && output.includes(MARKER)) {
        checks.push({
          name: 'drop-privileges',
          ok: true,
          detail: `uid=${String(selected.uid)} 经 setpriv+landlock 读写探针成功`,
        })
      } else if (result.status === 0) {
        checks.push({
          name: 'drop-privileges',
          ok: false,
          detail: `uid=${String(selected.uid)} 探针读写输出不符合预期`,
        })
      } else {
        checks.push({
          name: 'drop-privileges',
          ok: false,
          detail: `uid=${String(selected.uid)} 探针读写失败：${describeWithAncestor(selected.uid, selected.gid, selected.workspace, result)}`,
        })
      }
    } catch (error) {
      checks.push({
        name: 'drop-privileges',
        ok: false,
        detail: `探针准备失败：${error instanceof Error ? error.message : String(error)}`,
      })
    } finally {
      // 探针目录立即清理，避免异常路径残留。
      if (probeDir !== undefined) {
        const index = cleanupPaths.indexOf(probeDir)
        if (index >= 0) cleanupPaths.splice(index, 1)
        try {
          remove(probeDir)
        } catch {
          // 清理失败不影响判定。
        }
      }
    }
  }

  // ② 账号根可写：账号根为真实目录、属主=账号 uid，且账号 uid touch 账号根成功
  if (!selected) {
    checks.push({ name: 'account-root-write', ok: false, detail: eligibilityError || '没有可用的账号或专用自检 uid' })
  } else if (launcherMissing) {
    checks.push({ name: 'account-root-write', ok: false, detail: `landlock 启动器缺失：${launcher}` })
  } else {
    let rootStat: StatLike | undefined
    let statError = ''
    try {
      rootStat = lstat(selected.workspace)
    } catch (error) {
      statError = error instanceof Error ? error.message : String(error)
    }
    if (rootStat === undefined) {
      checks.push({ name: 'account-root-write', ok: false, detail: `无法检查账号根目录：${statError}` })
    } else {
      const isDir = typeof rootStat.isDirectory === 'function' ? rootStat.isDirectory() : true
      const isLink = typeof rootStat.isSymbolicLink === 'function' ? rootStat.isSymbolicLink() : false
      if (isLink || !isDir) {
        checks.push({ name: 'account-root-write', ok: false, detail: '账号根不是真实目录（拒绝符号链接/非目录）' })
      } else if (rootStat.uid !== selected.uid) {
        checks.push({
          name: 'account-root-write',
          ok: false,
          detail: `账号根属主不匹配：${selected.workspace} 期望 uid=${String(selected.uid)}，实际 uid=${String(rootStat.uid)}（迁移未完成或失败）`,
        })
      } else {
        const probeFile = join(selected.workspace, `.selfcheck-write-${token}`)
        cleanupPaths.push(probeFile)
        const { file, args } = chainArgs(
          selected.uid,
          selected.gid,
          launcher,
          selected.workspace,
          `touch ${shellQuote(probeFile)}`,
        )
        const result = exec(file, args)
        if (result.status === 0) {
          checks.push({
            name: 'account-root-write',
            ok: true,
            detail: `uid=${String(selected.uid)} 可写账号根（属主与迁移校验通过）`,
          })
        } else {
          checks.push({
            name: 'account-root-write',
            ok: false,
            detail: `账号根写入失败：${describeWithAncestor(selected.uid, selected.gid, selected.workspace, result)}`,
          })
        }
      }
    }
  }

  // ③ Landlock 只读写拒绝：world-writable 但 Landlock 只读路径 touch 必须被拒（EACCES/EPERM）
  const worldWritable = resolve(deps.worldWritablePath ?? DEFAULT_WORLD_WRITABLE)
  if (!selected) {
    checks.push({ name: 'landlock-ro-write-deny', ok: false, detail: eligibilityError || '没有可用的账号或专用自检 uid' })
  } else if (launcherMissing) {
    checks.push({ name: 'landlock-ro-write-deny', ok: false, detail: `landlock 启动器缺失：${launcher}` })
  } else if (!hasPath(worldWritable)) {
    checks.push({ name: 'landlock-ro-write-deny', ok: false, detail: `world-writable 只读路径不可用：${worldWritable}` })
  } else {
    const probeFile = join(worldWritable, `.selfcheck-write-${token}`)
    const { file, args } = chainArgs(
      selected.uid,
      selected.gid,
      launcher,
      selected.workspace,
      `touch ${shellQuote(probeFile)}`,
    )
    const result = exec(file, args)
    const denied = expectDenied(result, '写入')
    if (denied.ok) {
      checks.push({
        name: 'landlock-ro-write-deny',
        ok: true,
        detail: `uid=${String(selected.uid)} 无法写入只读路径 ${worldWritable}（${denied.detail}）`,
      })
    } else {
      checks.push({
        name: 'landlock-ro-write-deny',
        ok: false,
        detail: `Landlock 只读路径写入未被拒绝：${denied.detail}`,
      })
    }
  }

  // ④ 降权真实性：id -u 等于账号 uid（非 root）+ root 属主 0700 目录不可读
  if (!selected) {
    checks.push({ name: 'authenticity', ok: false, detail: eligibilityError || '没有可用的账号或专用自检 uid' })
  } else if (launcherMissing) {
    checks.push({ name: 'authenticity', ok: false, detail: `landlock 启动器缺失：${launcher}` })
  } else {
    const idChain = chainArgs(selected.uid, selected.gid, launcher, selected.workspace, 'id -u')
    const idResult = exec(idChain.file, idChain.args)
    const idText = (idResult.stdout ?? '').trim()
    const idValue = /^\d+$/u.test(idText) ? Number(idText) : undefined
    if (idResult.status !== 0 || idValue === undefined) {
      checks.push({
        name: 'authenticity',
        ok: false,
        detail: `id -u 检查失败：${idResult.status === 0 ? '输出非数字' : failureDetail(idResult)}`,
      })
    } else if (idValue !== selected.uid || idValue === 0) {
      checks.push({
        name: 'authenticity',
        ok: false,
        detail: `降权不真实：期望 uid=${String(selected.uid)}，实际 uid=${String(idValue)}`,
      })
    } else {
      let protectedDir = deps.protectedDir
      let owned = false
      let prepared = false
      if (!protectedDir) {
        try {
          protectedDir = mkdtemp(join(dshHome, '.selfcheck-protected-'))
          cleanupPaths.push(protectedDir)
          chmod(protectedDir, 0o700)
          writeFile(join(protectedDir, 'probe'), MARKER, 0o600)
          owned = true
          prepared = true
        } catch {
          prepared = false
        }
      } else {
        prepared = hasPath(protectedDir)
      }
      if (!prepared || protectedDir === undefined) {
        checks.push({ name: 'authenticity', ok: false, detail: '受保护测试目录不可用，无法验证 root 0700 不可读' })
      } else {
        const file = join(protectedDir, 'probe')
        const readChain = chainArgs(selected.uid, selected.gid, launcher, selected.workspace, `cat ${shellQuote(file)}`)
        const readResult = exec(readChain.file, readChain.args)
        const denied = expectDenied(readResult, '读取')
        if (denied.ok) {
          checks.push({
            name: 'authenticity',
            ok: true,
            detail: `uid=${String(idValue)} 真实降权；root 0700 目录${owned ? '探针' : ''}不可读`,
          })
        } else {
          checks.push({
            name: 'authenticity',
            ok: false,
            detail: `root 0700 测试目录可读或链路异常：${denied.detail}`,
          })
        }
      }
    }
  }

  // ⑤ 跨账号：账号 A uid 读/列并写入账号 B 的 0700 目录必须失败
  const accountA = accounts[0]
  const accountB = accounts[1]
  if (!accountA || !accountB) {
    checks.push({ name: 'cross-account', ok: true, skipped: true, detail: '账号不足两个，跳过跨账号检查' })
  } else if (launcherMissing) {
    checks.push({ name: 'cross-account', ok: false, detail: `landlock 启动器缺失：${launcher}` })
  } else {
    const a = accountA
    const b = accountB
    const aWorkspace = resolveAccountWorkspace(a, tenantRoot)
    const bRoot = resolveAccountWorkspace(b, tenantRoot)
    if (aWorkspace === undefined || bRoot === undefined) {
      checks.push({ name: 'cross-account', ok: false, detail: '账号工作区路径越界或账号名非法' })
    } else if (!hasPath(bRoot)) {
      checks.push({ name: 'cross-account', ok: false, detail: '账号 B 工作区目录缺失' })
    } else {
      const readChain = chainArgs(a.uid, a.gid, launcher, aWorkspace, `ls -A ${shellQuote(bRoot)}`)
      const readDenied = expectDenied(exec(readChain.file, readChain.args), '读取')
      const writeChain = chainArgs(
        a.uid,
        a.gid,
        launcher,
        aWorkspace,
        `touch ${shellQuote(join(bRoot, `.selfcheck-write-${token}`))}`,
      )
      const writeDenied = expectDenied(exec(writeChain.file, writeChain.args), '写入')
      if (readDenied.ok && writeDenied.ok) {
        checks.push({
          name: 'cross-account',
          ok: true,
          detail: `账号 A(uid=${String(a.uid)}) 不可读/写账号 B 目录`,
        })
      } else {
        const reason = readDenied.ok
          ? `跨账号写入未被拒绝：${writeDenied.detail}`
          : `跨账号读取未被拒绝：${readDenied.detail}`
        checks.push({ name: 'cross-account', ok: false, detail: reason })
      }
    }
  }

  // 统一清理所有探针/临时工作区/专用自检账号
  for (const path of cleanupPaths) {
    try {
      remove(path)
    } catch {
      // 清理失败不改变自检结论。
    }
  }
  if (dedicatedUser !== undefined && dedicatedInUse) {
    try {
      const del = exec('userdel', [dedicatedUser])
      if (del.status !== 0 || del.error) {
        warn(`[isolation-selfcheck] WARNING userdel ${dedicatedUser} 失败：${failureDetail(del)}`)
      }
    } catch (error) {
      warn(`[isolation-selfcheck] WARNING userdel ${dedicatedUser} 异常：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (dedicatedGroupCreated && dedicatedUser !== undefined) {
    try {
      const delGroup = exec('groupdel', [dedicatedUser])
      if (delGroup.status !== 0 || delGroup.error) {
        warn(`[isolation-selfcheck] WARNING groupdel ${dedicatedUser} 失败：${failureDetail(delGroup)}`)
      }
    } catch (error) {
      warn(`[isolation-selfcheck] WARNING groupdel ${dedicatedUser} 异常：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const ok = checks.every(c => c.ok || c.skipped === true)
  const skippedQuarantined = deps.skippedQuarantinedAccounts ?? []
  const ready = ok && isolatedAccounts.length === 0 && skippedQuarantined.length === 0
  return { ok, ready, checks, degraded: !ok, warnings, ...(isolatedAccounts.length > 0 ? { isolatedAccounts } : {}) }
}
