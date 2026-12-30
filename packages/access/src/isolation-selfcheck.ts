/**
 * 隔离基线启动自检（设计 83 §4.5 / 开发 84 §2.1）。
 *
 * 三项真实条件：
 * 1. 子进程降权自检：以账号 uid 经 `setpriv + landlock-run` 链路读写自己的探针文件成功；
 * 2. 降权真实性：同一链路 `id -u` 等于账号 uid（非 root），且读 root 属主 0700 目录失败；
 * 3. 跨账号：账号 A 的 uid 读/列账号 B 的 0700 目录失败（不足两个账号时 skipped）。
 *
 * 只在 `<WS>/.selfcheck-<pid>` 建探针并在结束时删除；不碰业务数据；
 * `detail` 只记结论，不记凭据/文件内容。任一项失败 → `{ok:false, degraded:true}`，
 * 由调用方强制 `ETERNA_ALLOW_FULL_ACCESS=0` 并醒目告警。
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, chownSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface SelfcheckAccount {
  account?: string
  userId?: number
  osUser?: string
  uid: number
  gid: number
  workspace?: string
  root?: string
}

export interface SelfcheckCheck {
  name: 'drop-privileges' | 'authenticity' | 'cross-account'
  ok: boolean
  skipped?: boolean
  detail: string
}

export interface SelfcheckResult {
  ok: boolean
  checks: SelfcheckCheck[]
  degraded: boolean
}

interface SelfcheckExecResult {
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

export interface IsolationSelfcheckDeps {
  env?: Record<string, string | undefined>
  tenantRoot?: string
  dshHome?: string
  launcher?: string
  accounts?: readonly SelfcheckAccount[]
  protectedDir?: string
  exec?: SelfcheckExec
  lookup?: (userName: string) => SelfcheckLookupResult | undefined
  exists?: (path: string) => boolean
  mkdir?: (path: string, mode: number) => void
  remove?: (path: string) => void
  chmod?: (path: string, mode: number) => void
  chown?: (path: string, uid: number, gid: number) => void
  writeFile?: (path: string, content: string, mode: number) => void
  pid?: number
}

const DEFAULT_LAUNCHER = '/usr/local/libexec/eterna/landlock-run'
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

function expectDenied(result: SelfcheckExecResult): { ok: boolean; detail: string } {
  if (result.error && result.error.code === 'ENOENT') {
    return { ok: false, detail: `无法执行降权链路（${result.error.code}）` }
  }
  if (result.status === 0) return { ok: false, detail: '意外成功（存在越权读取）' }
  if (result.status === null) return { ok: false, detail: failureDetail(result) }
  return { ok: true, detail: `读取被拒绝（退出码 ${String(result.status)}）` }
}

/**
 * 执行启动自检。不修改环境变量；失败时由调用方（脚本/插件）强制降级。
 */
export function runIsolationSelfcheck(deps: IsolationSelfcheckDeps = {}): SelfcheckResult {
  const env = deps.env ?? process.env
  const tenantRoot = resolve(deps.tenantRoot ?? env['ETERNA_TENANT_ROOT'] ?? join(env['DSH_HOME'] ?? process.cwd(), 'workspaces'))
  const dshHome = resolve(deps.dshHome ?? env['DSH_HOME'] ?? process.cwd())
  const launcher = deps.launcher ?? env['ETERNA_LANDLOCK_LAUNCHER'] ?? DEFAULT_LAUNCHER
  const pid = deps.pid ?? process.pid
  const exec = deps.exec ?? defaultExec
  const lookup = deps.lookup ?? defaultLookup
  const hasPath = deps.exists ?? existsSync
  const mkdir = deps.mkdir ?? ((path: string, mode: number) => {
    mkdirSync(path, { recursive: true, mode })
  })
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

  const checks: SelfcheckCheck[] = []
  const cleanupPaths: string[] = []
  let dedicatedUser: string | undefined
  let selected: { uid: number; gid: number; workspace: string } | undefined
  let eligibilityError = ''

  const accounts = (deps.accounts ?? []).filter(
    a => Number.isSafeInteger(a.uid) && a.uid > 0 && Number.isSafeInteger(a.gid) && a.gid > 0,
  )

  const firstAccount = accounts[0]
  if (firstAccount) {
    const workspace = resolve(firstAccount.workspace ?? firstAccount.root ?? join(tenantRoot, firstAccount.account ?? `eterna-u${String(firstAccount.uid)}`))
    selected = { uid: firstAccount.uid, gid: firstAccount.gid, workspace }
  } else {
    dedicatedUser = 'eterna-selfcheck'
    const add = exec('useradd', ['-r', '-M', '-s', '/bin/sh', dedicatedUser])
    const found = add.status === 0 ? lookup(dedicatedUser) : undefined
    if (found && found.uid > 0) {
      const workspace = join(tenantRoot, `.selfcheck-ws-${pid}`)
      try {
        mkdir(workspace, 0o700)
        chmod(workspace, 0o700)
        chown(workspace, found.uid, found.gid)
        cleanupPaths.push(workspace)
        selected = { uid: found.uid, gid: found.gid, workspace }
      } catch (error) {
        eligibilityError = `专用自检账号工作区创建失败：${error instanceof Error ? error.message : String(error)}`
      }
    } else {
      eligibilityError = add.error
        ? `专用自检账号创建失败（${add.error.code ?? add.error.message}）`
        : `专用自检账号创建失败（退出码 ${String(add.status)}）`
    }
  }

  const launcherMissing = !hasPath(launcher)
  const probeDirName = `.selfcheck-${pid}`

  // ① 子进程降权自检：以账号 uid 经 setpriv + landlock-run 读写自己工作区探针
  if (!selected) {
    checks.push({ name: 'drop-privileges', ok: false, detail: eligibilityError || '没有可用的账号或专用自检 uid' })
  } else if (launcherMissing) {
    checks.push({ name: 'drop-privileges', ok: false, detail: `landlock 启动器缺失：${launcher}` })
  } else {
    const probeDir = join(selected.workspace, probeDirName)
    try {
      mkdir(probeDir, 0o700)
      chmod(probeDir, 0o700)
      chown(probeDir, selected.uid, selected.gid)
      cleanupPaths.push(probeDir)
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
          detail: `uid=${String(selected.uid)} 探针读写失败：${failureDetail(result)}`,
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
      const index = cleanupPaths.indexOf(probeDir)
      if (index >= 0) cleanupPaths.splice(index, 1)
      try {
        remove(probeDir)
      } catch {
        // 清理失败不影响判定；下一次同名探针会被覆盖。
      }
    }
  }

  // ② 降权真实性：id -u 等于账号 uid（非 root）+ root 属主 0700 目录不可读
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
        protectedDir = join(dshHome, `.selfcheck-protected-${pid}`)
        try {
          mkdir(protectedDir, 0o700)
          chmod(protectedDir, 0o700)
          writeFile(join(protectedDir, 'probe'), MARKER, 0o600)
          cleanupPaths.push(protectedDir)
          owned = true
          prepared = true
        } catch {
          prepared = false
        }
      } else {
        prepared = hasPath(protectedDir)
      }
      if (!prepared) {
        checks.push({ name: 'authenticity', ok: false, detail: '受保护测试目录不可用，无法验证 root 0700 不可读' })
      } else {
        const file = join(protectedDir, 'probe')
        const readChain = chainArgs(selected.uid, selected.gid, launcher, selected.workspace, `cat ${shellQuote(file)}`)
        const readResult = exec(readChain.file, readChain.args)
        const denied = expectDenied(readResult)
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

  // ③ 跨账号：账号 A uid 读/列账号 B 的 0700 目录必须失败
  const accountA = accounts[0]
  const accountB = accounts[1]
  if (!accountA || !accountB) {
    checks.push({ name: 'cross-account', ok: true, skipped: true, detail: '账号不足两个，跳过跨账号检查' })
  } else if (launcherMissing) {
    checks.push({ name: 'cross-account', ok: false, detail: `landlock 启动器缺失：${launcher}` })
  } else {
    const a = accountA
    const b = accountB
    const aWorkspace = resolve(a.workspace ?? a.root ?? join(tenantRoot, a.account ?? `eterna-u${String(a.uid)}`))
    const bRoot = resolve(b.workspace ?? b.root ?? join(tenantRoot, b.account ?? `eterna-u${String(b.uid)}`))
    if (!hasPath(bRoot)) {
      checks.push({ name: 'cross-account', ok: false, detail: '账号 B 工作区目录缺失' })
    } else {
      const chain = chainArgs(a.uid, a.gid, launcher, aWorkspace, `ls -A ${shellQuote(bRoot)}`)
      const result = exec(chain.file, chain.args)
      const denied = expectDenied(result)
      if (denied.ok) {
        checks.push({
          name: 'cross-account',
          ok: true,
          detail: `账号 A(uid=${String(a.uid)}) 不可读账号 B 目录`,
        })
      } else {
        checks.push({ name: 'cross-account', ok: false, detail: `跨账号读取未被拒绝：${denied.detail}` })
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
  if (dedicatedUser) {
    try {
      exec('userdel', [dedicatedUser])
    } catch {
      // userdel 失败仅记录在日志中由调用方处理。
    }
  }

  const ok = checks.every(c => c.ok || c.skipped === true)
  return { ok, checks, degraded: !ok }
}
