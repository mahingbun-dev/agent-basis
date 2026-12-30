/**
 * 子进程降权包装（隔离①；设计 83 §6.3 A.1–A.4 / 开发 84 §2.1）。
 *
 * 包装 `ctx.subprocess.spawn` / `spawnTerminal`：
 * - 身份只取自会话/登录主体（AsyncLocalStorage 调用链或 `spec.env.DSH_SESSION_ID`），
 *   绝不由 `spec.cwd` 推断；
 * - `spec.cwd` 只做一致性校验：必须位于本账号根目录内（相对路径按账号根解析）；
 * - 身份未知且不在系统允许清单 → fail-closed（不降权、不执行、不回落 root）；
 * - 系统允许清单：
 *   - `terminal-remove-history`：无会话时以 root 删除已改写后的账号历史文件；
 *   - `workspace-changes-git`：M-3——上游 git 在 ALS 外且无 DSH_SESSION_ID，按 cwd 所属账号
 *     以账号 uid 运行（cwd 必须落在账号根内），并把私有 scratch 目录属主交给账号；
 *   - `office-kit-poppler`：m-7——`/usr/bin/pdfinfo`、`/usr/bin/pdftoppm` 固定参数形状，
 *     有会话时以账号 uid、cwd=账号根运行，无会话以 root、cwd=/ 运行；env 不继承父环境；
 * - 命中账号 → argv 前缀 `setpriv --reuid=<uid> --regid=<gid> --clear-groups --`，
 *   环境按 A.4 白名单 + 父环境 tombstone，`TMPDIR`/`HOME` 指向账号目录；
 * - 终端：m-8 在账号 `.tmp` 下生成 shell activity rc/state（复刻上游
 *   `prepareShellActivity` 语义），并在返回的 handle 上提供 `inspectActivity`；
 * - 历史文件：m-9 `HISTFILE` 改写到账号 `.tmp`，`removeHistory` 删除目标同步改写；
 * - 降级模式不安装（保持上游行为并记录告警）。
 */
import { randomBytes } from 'node:crypto'
import {
  closeSync, constants, existsSync, fchmodSync, fchownSync, fstatSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, rmSync, writeSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isValidAccountName, safeAccountRoot } from './account-name.ts'
import { currentCallerSession } from './caller-context.ts'
import { isDegradedMode } from './isolation-state.ts'
import { dropPrivilegesArgv, envWhitelist } from './os-identity.ts'
import { validatedUserRoot } from './account-root.ts'
import { withinRoot } from './within-root.ts'

interface ReflectLike {
  get(name: string, strict?: boolean): unknown
}

export interface SubprocessDropContext {
  reflect?: ReflectLike
}

export interface SystemAllowlistSpec {
  argv: readonly string[]
  cwd?: string | undefined
  env?: Record<string, unknown> | undefined
  stdio?: unknown
}

export interface SystemAllowlistEntry {
  id: string
  matches: (spec: SystemAllowlistSpec) => boolean
  /** 有会话主体时是否也评估该规则（默认仅无会话时评估）。 */
  allowWithSession?: boolean
  /** 内建规则的处理类型；自定义规则缺省按 root 原样放行。 */
  kind?: 'root' | 'terminal-remove-history' | 'git' | 'poppler'
}

export interface AccountResolution {
  account: string
  uid: number
  gid: number
}

export interface SubprocessDropDeps {
  tenantRoot: string
  sessionOwner: (sessionId: string) => number | undefined
  accountOf: (userId: number) => string | undefined
  identityOf: (userId: number, account: string) => { uid: number; gid: number } | undefined
  /** M-3：把 cwd 解析到账号根内的账号及其 OS 身份（由 plugin 注入 store 查询）。 */
  resolveAccountForPath?: ((path: string) => AccountResolution | undefined) | undefined
  env?: Record<string, string | undefined>
  parentEnv?: Record<string, string | undefined>
  log?: (message: string) => void
  allowlist?: readonly SystemAllowlistEntry[] | undefined
  /** 测试注入；默认 fchownSync（必须基于已安全打开的 fd，不做路径版 chown）。 */
  fchown?: ((fd: number, uid: number, gid: number) => void) | undefined
  /** git 子进程的 landlock-run 启动器（缺省取 ETERNA_LANDLOCK_LAUNCHER 或镜像兜底路径）。 */
  landlockLauncher?: string | undefined
}

interface SubprocessServiceLike {
  spawn?: (...args: unknown[]) => unknown
  spawnTerminal?: (...args: unknown[]) => unknown
  [key: string]: unknown
}

interface AnySpec {
  argv?: unknown
  cwd?: unknown
  env?: unknown
  [key: string]: unknown
}

/** 白名单中允许来自 spec.env（上游 shell-env / terminal / bash / ptc 注入）的键。 */
const SPEC_ALLOWED_KEYS = new Set([
  // 基线可覆盖项（HOME/PATH/TMPDIR 强制由白名单决定，不允许 spec 覆盖）
  'LANG',
  'TERM',
  'TZ',
  // 产品/终端注入且经源码核实的必需项
  'DSH_HOME',
  'DSH_SHELL',
  'DSH_NODE_EXECUTABLE',
  'DSH_SESSION_ID',
  'DSH_PROFILE',
  'DSH_PROFILE_DIR',
  'DSH_INSTALL_DIR',
  'DSH_PTC_RUNTIME_NODE',
  'PAGER',
  'GIT_PAGER',
  'NO_COLOR',
  'DSH_PTY_SESSION_ID',
  'PS1',
  'PROMPT_COMMAND',
  'BASH_SILENCE_DEPRECATION_WARNING',
  'HISTFILE',
  'NODE_OPTIONS',
])

/** 上游 terminal-controller removeHistory 生成的历史文件前缀（避免硬编码绝对路径字面量）。 */
const HISTORY_PREFIX = ['', 'tmp', 'dsh-agent-history-'].join('/')
const GIT_SCRATCH_PREFIX = 'dsh-workspace-changes-'
const GIT_SUBCOMMANDS = new Set([
  'rev-parse',
  'add',
  'write-tree',
  'ls-tree',
  'cat-file',
  'diff-tree',
  'ls-files',
  'check-ignore',
])
const GIT_ENV_ALLOWED = new Set([
  'GIT_CONFIG_COUNT',
  'GIT_TERMINAL_PROMPT',
  'GIT_OPTIONAL_LOCKS',
  'LC_ALL',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_INDEX_FILE',
  'GIT_LITERAL_PATHSPECS',
])
const POPPLER_SETPRIV = '/usr/bin/setpriv'
const DEFAULT_LANDLOCK_LAUNCHER = '/usr/local/libexec/eterna/landlock-run'
const constantsWithCloexec = constants as typeof constants & { O_CLOEXEC?: number }
const NO_FLAGS = constantsWithCloexec.O_CLOEXEC ?? 0
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | NO_FLAGS
const FILE_RO_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | NO_FLAGS
const FILE_EXCL_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | NO_FLAGS
const HAS_PROC_FD = existsSync('/proc/self/fd')

/** 基于父目录 fd 的子项路径（Linux 走 /proc/self/fd 等价 openat；其他平台回退显式路径）。 */
function fdChildPath(parentFd: number, name: string, fallback: string): string {
  return HAS_PROC_FD ? `/proc/self/fd/${String(parentFd)}/${name}` : fallback
}

function openDirNoFollow(path: string): number {
  const fd = openSync(path, DIR_FLAGS)
  try {
    if (!fstatSync(fd).isDirectory()) throw new Error(`不是真实目录（${path}）`)
    return fd
  } catch (error) {
    try { closeSync(fd) } catch { /* ignore */ }
    throw error
  }
}

function lstatDirFile(path: string, what: string): void {
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(path)
  } catch {
    throw new Error(`拒绝启动子进程（fail-closed）：${what} 不存在（${path}）`)
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`拒绝启动子进程（fail-closed）：${what} 不是真实文件（${path}）`)
  }
}

function writeAllFd(fd: number, data: string): void {
  const buffer = Buffer.from(data, 'utf8')
  let offset = 0
  while (offset < buffer.length) {
    offset += writeSync(fd, buffer, offset, buffer.length - offset)
  }
}

function realRootForCheck(tenantRoot: string, accountRoot: string): string {
  return join(realpathSync(tenantRoot), basename(accountRoot))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasMaxBytes(value: unknown): boolean {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== 'maxBytes') return false
  const maxBytes = value['maxBytes']
  return typeof maxBytes === 'number' && Number.isSafeInteger(maxBytes) && maxBytes > 0
}

/** office-kit poppler 的 stdio 只允许 stdin pipe、stdout pipe 或 maxBytes、stderr maxBytes。 */
function validPopplerStdio(stdio: unknown): boolean {
  if (!isRecord(stdio)) return false
  for (const key of Object.keys(stdio)) {
    if (key !== 'stdin' && key !== 'stdout' && key !== 'stderr') return false
  }
  if (stdio['stdin'] !== 'pipe') return false
  if (stdio['stdout'] !== 'pipe' && !hasMaxBytes(stdio['stdout'])) return false
  if (stdio['stderr'] !== undefined && !hasMaxBytes(stdio['stderr'])) return false
  return true
}

function positiveIntegerText(value: string | undefined): boolean {
  if (value === undefined || !/^[1-9]\d{0,5}$/u.test(value)) return false
  return Number.isSafeInteger(Number(value))
}

function isPopplerArgv(argv: readonly string[]): boolean {
  const executable = argv[0]
  if (executable !== '/usr/bin/pdfinfo' && executable !== '/usr/bin/pdftoppm') return false
  if (argv.some(arg => arg.includes('\0'))) return false
  if (executable === '/usr/bin/pdfinfo') return argv.length === 2 && argv[1] === '-'
  // pdftoppm -png -cropbox -r <dpi> -f <first> -l <last> -
  if (argv.length !== 10) return false
  if (argv[1] !== '-png' || argv[2] !== '-cropbox' || argv[3] !== '-r') return false
  if (argv[5] !== '-f' || argv[7] !== '-l' || argv[9] !== '-') return false
  if (!positiveIntegerText(argv[4]) || !positiveIntegerText(argv[6]) || !positiveIntegerText(argv[8])) return false
  const first = Number(argv[6])
  const last = Number(argv[8])
  return first >= 1 && last >= first
}

function isGitArgv(argv: readonly string[]): boolean {
  if (argv.length < 2) return false
  const executable = argv[0]
  if (executable === undefined || !isAbsolute(executable) || basename(executable) !== 'git') return false
  if (!GIT_SUBCOMMANDS.has(argv[1] ?? '')) return false
  return argv.every(arg => !arg.includes('\0'))
}

function gitEnvAllowed(env: Record<string, unknown>): boolean {
  for (const key of Object.keys(env)) {
    if (!GIT_ENV_ALLOWED.has(key)) return false
  }
  return true
}

function defaultAllowlist(): SystemAllowlistEntry[] {
  return [
    {
      id: 'terminal-remove-history',
      kind: 'terminal-remove-history',
      matches: (spec) => {
        if (spec.argv.length !== 4) return false
        if (basename(spec.argv[0] ?? '') !== 'rm') return false
        if (spec.argv[1] !== '-f' || spec.argv[2] !== '--') return false
        const target = spec.argv[3] ?? ''
        if (!target.startsWith(HISTORY_PREFIX)) return false
        if (target.length <= HISTORY_PREFIX.length) return false
        if (target.includes('..')) return false
        return true
      },
    },
    {
      id: 'workspace-changes-git',
      kind: 'git',
      allowWithSession: true,
      matches: (spec) => {
        if (!isGitArgv(spec.argv)) return false
        if (spec.cwd === undefined || !isAbsolute(spec.cwd)) return false
        const env = spec.env ?? {}
        return gitEnvAllowed(env)
      },
    },
    {
      id: 'office-kit-poppler',
      kind: 'poppler',
      allowWithSession: true,
      matches: (spec) => {
        if (!isPopplerArgv(spec.argv)) return false
        const env = spec.env ?? {}
        if (Object.keys(env).length > 0) return false
        return validPopplerStdio(spec.stdio)
      },
    },
  ]
}

/** 上游 prepareShellActivity 的 quote（单引号 shell 转义）。 */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

class ShellActivityTracker {
  private revision = 0
  private observed = ''
  private invalidated: string | undefined
  private state: 'idle' | 'busy' | 'unknown' = 'unknown'

  private readonly directory: string
  private dirFd: number | undefined

  constructor(directory: string, dirFd?: number) {
    this.directory = directory
    this.dirFd = dirFd
  }

  invalidate(): void {
    this.invalidated = this.read()
    this.revision++
    this.state = 'unknown'
  }

  inspect(pid: number): { state: 'idle' | 'busy' | 'unknown'; revision: number } {
    const record = this.read()
    if (record !== this.observed) {
      this.observed = record
      this.revision++
    }
    const match = /^(\d+):(\d+):(idle|busy)\n?$/u.exec(record)
    this.state = record === this.invalidated || match?.[1] !== String(pid)
      ? 'unknown'
      : match[3] as 'idle' | 'busy'
    return { state: this.state, revision: this.revision }
  }

  dispose(): void {
    if (this.dirFd !== undefined) {
      try { closeSync(this.dirFd) } catch { /* ignore */ }
      this.dirFd = undefined
    }
    try {
      rmSync(this.directory, { recursive: true, force: true })
    } catch {
      // 清理失败不覆盖终止结果。
    }
  }

  private read(): string {
    let fd: number | undefined
    try {
      const path = this.dirFd !== undefined
        ? fdChildPath(this.dirFd, 'state', join(this.directory, 'state'))
        : join(this.directory, 'state')
      fd = openSync(path, FILE_RO_FLAGS)
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.size > 4096) return ''
      const buffer = Buffer.alloc(stat.size)
      const read = stat.size === 0 ? 0 : readSync(fd, buffer, 0, buffer.length, 0)
      return buffer.subarray(0, read).toString('utf8')
    } catch {
      return ''
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
    }
  }
}

interface PreparedActivity {
  tracker: ShellActivityTracker
  /** 需要额外合并进账号环境变量的键（zsh ZDOTDIR）。 */
  env: Record<string, string>
}

/**
 * m-8：在上游 subprocess-local 之前把账号终端的 shell 启动参数补上 activity rc，
 * 复刻上游 `prepareShellActivity`（bash `--rcfile` / zsh `ZDOTDIR`）。
 *
 * B-3：`.tmp` 与 activity 目录全程走 `O_DIRECTORY|O_NOFOLLOW`/fd 相对路径，
 * 文件 `O_CREAT|O_EXCL|O_NOFOLLOW` 创建后用 `fchown`/`fchmod` 设属主权限，
 * 不做任何路径版 chown。
 */
function prepareTerminalActivity(
  argv: readonly string[],
  account: string,
  accountRoot: string,
  uid: number,
  gid: number,
  deps: SubprocessDropDeps,
  log: (message: string) => void,
): { argv: string[]; activity: PreparedActivity } | undefined {
  if (argv.length < 2 || argv[argv.length - 1] !== '-i') return undefined
  const shellPath = argv[argv.length - 2]
  if (typeof shellPath !== 'string') return undefined
  const shell = basename(shellPath)
  if (shell !== 'bash' && shell !== 'zsh') return undefined
  const fchown = deps.fchown ?? ((fd: number, owner: number, group: number): void => { fchownSync(fd, owner, group) })
  let directory: string | undefined
  let tmpFd: number | undefined
  let childFd: number | undefined
  try {
    const expected = validatedUserRoot(deps.tenantRoot, account)
    if (resolve(expected) !== resolve(accountRoot)) throw new Error('账号根不一致')
    const rootStat = lstatSync(accountRoot)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('账号根不是真实目录')
    if (realpathSync(accountRoot) !== realRootForCheck(deps.tenantRoot, accountRoot)) {
      throw new Error('账号根路径越界')
    }
    const tmpBase = join(accountRoot, '.tmp')
    try {
      lstatSync(tmpBase)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      mkdirSync(tmpBase, { mode: 0o700 })
    }
    tmpFd = openDirNoFollow(tmpBase)
    fchmodSync(tmpFd, 0o700)
    fchown(tmpFd, uid, gid)

    let name = ''
    for (let attempt = 0; attempt < 16; attempt += 1) {
      name = `dsh-shell-${randomBytes(8).toString('hex')}`
      const candidate = fdChildPath(tmpFd, name, join(tmpBase, name))
      try {
        mkdirSync(candidate, { mode: 0o700 })
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt === 15) throw error
      }
    }
    directory = join(tmpBase, name)
    childFd = openDirNoFollow(fdChildPath(tmpFd, name, directory))
    const state = shellQuote(join(directory, 'state'))
    const guards = shellQuote(join(directory, 'guards'))
    const prefix = argv.slice(0, -2)
    if (shell === 'bash') {
      const rcName = 'bashrc'
      const rc = join(directory, rcName)
      const rcFd = openSync(fdChildPath(childFd, rcName, rc), FILE_EXCL_FLAGS, 0o600)
      try {
        writeAllFd(rcFd, [
          '[[ ! -r ~/.bashrc ]] || builtin source ~/.bashrc',
          'if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )) && [[ ! $(declare -p PROMPT_COMMAND PS0 2>/dev/null) =~ declare\\ -[^[:space:]]*r ]]; then',
          '  __dsh_shell_pid=$BASHPID; __dsh_shell_sequence=0',
          '  __dsh_shell_idle() {',
          '    local result=$?',
          '    if [[ $BASHPID == "$__dsh_shell_pid" ]]; then',
          '      (( ++__dsh_shell_sequence ))',
          '      local activity=idle',
          `      builtin trap -p >| ${guards}`,
          `      [[ ! -s ${guards} ]] || activity=unknown`,
          `      builtin printf '%s:%s:%s\\n' "$BASHPID" "$__dsh_shell_sequence" "$activity" >| ${state}`,
          '    fi',
          '    return "$result"',
          '  }',
          '  if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == "declare -a "* ]]; then',
          '    PROMPT_COMMAND+=(__dsh_shell_idle)',
          '  else',
          '    PROMPT_COMMAND="${PROMPT_COMMAND}"$\'\\n\'"__dsh_shell_idle"',
          '  fi',
          `  PS0+=${shellQuote(`$(builtin printf '%s:%s:busy' "$__dsh_shell_pid" "$__dsh_shell_sequence" >| ${state})`)}`,
          'fi',
          '',
        ].join('\n'))
        fchown(rcFd, uid, gid)
        fchmodSync(rcFd, 0o600)
      } finally {
        closeSync(rcFd)
      }
      fchown(childFd, uid, gid)
      fchmodSync(childFd, 0o700)
      const tracker = new ShellActivityTracker(directory, childFd)
      childFd = undefined
      return { argv: [...prefix, shellPath, '--rcfile', rc, '-i'], activity: { tracker, env: {} } }
    }
    const zshName = '.zshenv'
    const zshFd = openSync(fdChildPath(childFd, zshName, join(directory, zshName)), FILE_EXCL_FLAGS, 0o600)
    try {
      writeAllFd(zshFd, [
        'unset ZDOTDIR',
        '[[ ! -r ${ZDOTDIR:-$HOME}/.zshenv ]] || builtin source "${ZDOTDIR:-$HOME}/.zshenv"',
        'typeset -g __dsh_shell_pid=$$ __dsh_shell_sequence=0',
        '__dsh_shell_activity() {',
        '  (( ZSH_SUBSHELL == 0 && $$ == __dsh_shell_pid )) || return',
        '  (( ++__dsh_shell_sequence ))',
        `  builtin printf '%s:%s:%s\\n' "$$" "$__dsh_shell_sequence" "$1" >| ${state}`,
        '  return 0',
        '}',
        '__dsh_shell_idle() {',
        `  { builtin trap; zle -F; } >| ${guards}`,
        '  if [[ $CONTEXT != start || -n $BUFFER ]]; then __dsh_shell_activity busy',
        `  elif [[ -s ${guards}` + ' || -n ${(k)functions[(I)TRAP*]} ]]; then __dsh_shell_activity unknown',
        '  else __dsh_shell_activity idle; fi',
        '}',
        '__dsh_shell_busy() { __dsh_shell_activity busy }',
        '__dsh_shell_init() {',
        '  autoload -Uz add-zle-hook-widget add-zsh-hook',
        '  add-zle-hook-widget line-init __dsh_shell_idle',
        '  add-zle-hook-widget line-finish __dsh_shell_busy',
        '  add-zsh-hook preexec __dsh_shell_busy',
        '  precmd_functions=(${precmd_functions:#__dsh_shell_init})',
        '}',
        'typeset -ga precmd_functions',
        'precmd_functions+=(__dsh_shell_init)',
        '',
      ].join('\n'))
      fchown(zshFd, uid, gid)
      fchmodSync(zshFd, 0o600)
    } finally {
      closeSync(zshFd)
    }
    fchown(childFd, uid, gid)
    fchmodSync(childFd, 0o700)
    const tracker = new ShellActivityTracker(directory, childFd)
    childFd = undefined
    return { argv: [...argv], activity: { tracker, env: { ZDOTDIR: directory } } }
  } catch (error) {
    if (childFd !== undefined) {
      try { closeSync(childFd) } catch { /* ignore */ }
    }
    if (tmpFd !== undefined) {
      try { closeSync(tmpFd) } catch { /* ignore */ }
    }
    if (directory !== undefined) {
      try { rmSync(directory, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    log(`subprocess-drop: 终端 shell activity 初始化失败，改为上游默认（${error instanceof Error ? error.message : String(error)}）`)
    return undefined
  }
}

function wrapTerminalHandle(handle: unknown, activity: PreparedActivity): unknown {
  if (handle === null || typeof handle !== 'object') return handle
  const target = handle as Record<string, unknown>
  const tracker = activity.tracker
  let revision = 0
  let lastKey = ''
  return new Proxy(target, {
    get(obj, prop): unknown {
      if (prop === 'inspectActivity') {
        return async (): Promise<{ state: string; revision: number }> => {
          let baseState = 'unknown'
          let baseRevision = 0
          if (typeof obj['inspectActivity'] === 'function') {
            try {
              const base: unknown = await (obj['inspectActivity'] as () => Promise<unknown>).call(obj)
              if (isRecord(base)) {
                if (typeof base['state'] === 'string') baseState = base['state']
                if (typeof base['revision'] === 'number') baseRevision = base['revision']
              }
            } catch {
              baseState = 'unknown'
            }
          }
          const pid = typeof obj['pid'] === 'number' ? obj['pid'] : undefined
          const own = pid === undefined ? { state: 'unknown' as const, revision: 0 } : tracker.inspect(pid)
          const state = baseState === 'busy' ? 'busy' : own.state !== 'unknown' ? own.state : baseState
          const key = `${String(baseRevision)}:${String(own.revision)}:${state}`
          if (key !== lastKey) {
            lastKey = key
            revision++
          }
          return { state, revision }
        }
      }
      if (prop === 'write' && typeof obj['write'] === 'function') {
        return (data: unknown): unknown => {
          tracker.invalidate()
          return (obj['write'] as (value: unknown) => unknown).call(obj, data)
        }
      }
      if (prop === 'signalForeground' && typeof obj['signalForeground'] === 'function') {
        return (signal: unknown): unknown => {
          tracker.invalidate()
          return (obj['signalForeground'] as (value: unknown) => unknown).call(obj, signal)
        }
      }
      if (prop === 'terminate' && typeof obj['terminate'] === 'function') {
        return (): unknown => {
          const result = (obj['terminate'] as () => unknown).call(obj)
          if (typeof (result as { then?: unknown } | null)?.then === 'function') {
            return Promise.resolve(result).finally(() => { tracker.dispose() })
          }
          tracker.dispose()
          return result
        }
      }
      const value = Reflect.get(obj, prop, obj) as unknown
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(obj) : value
    },
  })
}

/**
 * m-9：HISTFILE 与 removeHistory 共用的历史文件路径改写：
 * 账号根内的路径保留；否则落到每账号 0700 的 `.tmp/<basename>`。
 */
function rewriteHistoryPath(accountRoot: string, raw: string): string {
  const resolvedHistory = resolve(accountRoot, raw)
  if (withinRoot(resolvedHistory, accountRoot)) return raw
  const name = basename(raw).length > 0 ? basename(raw) : 'dsh-agent-history'
  return join(accountRoot, '.tmp', name)
}

function buildEmptyEnv(parentEnv: Record<string, string | undefined>): Record<string, string | undefined> {
  const empty: Record<string, string | undefined> = {}
  for (const key of Object.keys(parentEnv)) empty[key] = undefined
  return empty
}

function buildDroppedEnv(
  account: string,
  accountRoot: string,
  uid: number,
  gid: number,
  specEnv: Record<string, unknown>,
  deps: SubprocessDropDeps,
  onHistory: (name: string, target: string) => void,
): Record<string, string | undefined> {
  const parentEnv = deps.parentEnv ?? process.env
  const { set, tombstone } = envWhitelist(account, uid, gid, { env: parentEnv, tenantRoot: deps.tenantRoot })
  const finalSet: Record<string, string> = { ...set }

  // V-ISO-8：DSH_HOME 默认保留（工具链可能依赖），未在 spec 提供时继承父环境。
  if (!('DSH_HOME' in specEnv) && typeof parentEnv['DSH_HOME'] === 'string' && parentEnv['DSH_HOME'].length > 0) {
    finalSet['DSH_HOME'] = parentEnv['DSH_HOME']
  }

  for (const key of SPEC_ALLOWED_KEYS) {
    if (!(key in specEnv)) continue
    const raw = specEnv[key]
    if (raw === undefined) {
      if (key !== 'HISTFILE') Reflect.deleteProperty(finalSet, key)
      continue
    }
    if (typeof raw !== 'string') continue
    if (key === 'HISTFILE') {
      if (raw.length === 0) {
        finalSet['HISTFILE'] = ''
        continue
      }
      const target = rewriteHistoryPath(accountRoot, raw)
      if (raw.startsWith(HISTORY_PREFIX)) onHistory(basename(target), target)
      finalSet['HISTFILE'] = target
      continue
    }
    finalSet[key] = raw
  }

  // 基线不变量：HOME/TMPDIR 永远指向账号目录；PATH 保留父值。
  finalSet['HOME'] = accountRoot
  finalSet['TMPDIR'] = join(accountRoot, '.tmp')

  const dropped: Record<string, string | undefined> = {}
  for (const key of tombstone) {
    if (key in finalSet) continue
    if (parentEnv[key] === undefined) continue
    dropped[key] = undefined
  }
  for (const [key, value] of Object.entries(finalSet)) {
    dropped[key] = value
  }
  return dropped
}

function resolveSessionId(specEnv: Record<string, unknown>, contextSession: string | undefined): string | undefined {
  const envSessionRaw = specEnv['DSH_SESSION_ID']
  const envSession = typeof envSessionRaw === 'string' && envSessionRaw.length > 0 ? envSessionRaw : undefined
  const ctxSession = typeof contextSession === 'string' && contextSession.length > 0 ? contextSession : undefined
  if (ctxSession && envSession && ctxSession !== envSession) {
    throw new Error(`拒绝启动子进程（fail-closed）：会话主体冲突（上下文=${ctxSession}，env=${envSession}）`)
  }
  return ctxSession ?? envSession
}

/**
 * 安装降权包装。返回 disposer；降级模式或底层服务缺失时返回 undefined（no-op + 日志）。
 */
export function installSubprocessDrop(
  ctx: SubprocessDropContext,
  deps: SubprocessDropDeps,
): (() => void) | undefined {
  const env = deps.env ?? process.env
  const log = deps.log ?? (() => {})
  if (isDegradedMode(env)) {
    log('subprocess-drop: 降级模式，未安装子进程降权包装（子进程保持上游行为）')
    return undefined
  }

  const subprocess = ctx.reflect?.get('subprocess', false)
  if (!subprocess || typeof subprocess !== 'object') {
    log('subprocess-drop: subprocess 服务不可用，跳过安装')
    return undefined
  }
  const service = subprocess as SubprocessServiceLike
  const allowlist = deps.allowlist ?? defaultAllowlist()
  const hasSpawn = typeof service.spawn === 'function'
  const hasTerminal = typeof service.spawnTerminal === 'function'
  if (!hasSpawn && !hasTerminal) {
    log('subprocess-drop: 子进程服务缺少 spawn/spawnTerminal，跳过安装')
    return undefined
  }
  const fchown = deps.fchown ?? ((fd: number, uid: number, gid: number): void => { fchownSync(fd, uid, gid) })
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined
  const envLauncher = env['ETERNA_LANDLOCK_LAUNCHER']
  const landlockLauncher = deps.landlockLauncher
    ?? (envLauncher !== undefined && envLauncher.length > 0 ? envLauncher : DEFAULT_LANDLOCK_LAUNCHER)
  const parentEnv = deps.parentEnv ?? process.env
  /** m-9：终端历史文件名 → 改写后的账号 `.tmp` 绝对路径。 */
  const historyTargets = new Map<string, string>()

  const resolveSessionAccount = (sessionId: string): { userId: number; account: string; accountRoot: string; uid: number; gid: number } => {
    const userId = deps.sessionOwner(sessionId)
    if (userId === undefined) {
      throw new Error(`拒绝启动子进程（fail-closed）：会话 ${sessionId} 无归属账号`)
    }
    const account = deps.accountOf(userId)
    if (!account) {
      throw new Error(`拒绝启动子进程（fail-closed）：用户 ${String(userId)} 无账号映射`)
    }
    if (!isValidAccountName(account)) {
      throw new Error(`拒绝启动子进程（fail-closed）：账号名非法（${String(account)}）`)
    }
    const accountRoot = safeAccountRoot(deps.tenantRoot, account)
    if (accountRoot === undefined) {
      throw new Error(`拒绝启动子进程（fail-closed）：账号根越界（${account}）`)
    }
    let identity: { uid: number; gid: number } | undefined
    try {
      identity = deps.identityOf(userId, account)
    } catch (error) {
      throw new Error(`拒绝启动子进程（fail-closed）：解析 OS 身份失败（${error instanceof Error ? error.message : String(error)}）`)
    }
    if (!identity || !Number.isSafeInteger(identity.uid) || identity.uid <= 0 || !Number.isSafeInteger(identity.gid) || identity.gid <= 0) {
      throw new Error(`拒绝启动子进程（fail-closed）：账号 ${account} 未分配有效 OS 身份`)
    }
    return { userId, account, accountRoot, uid: identity.uid, gid: identity.gid }
  }

  const validateAccountIdentity = (
    resolution: AccountResolution,
    source: string,
  ): { account: string; accountRoot: string; uid: number; gid: number } => {
    if (!isValidAccountName(resolution.account)) {
      throw new Error(`拒绝启动子进程（fail-closed）：${source} 账号名非法（${String(resolution.account)}）`)
    }
    const accountRoot = safeAccountRoot(deps.tenantRoot, resolution.account)
    if (accountRoot === undefined) {
      throw new Error(`拒绝启动子进程（fail-closed）：${source} 账号根越界（${resolution.account}）`)
    }
    if (!Number.isSafeInteger(resolution.uid) || resolution.uid <= 0 || !Number.isSafeInteger(resolution.gid) || resolution.gid <= 0) {
      throw new Error(`拒绝启动子进程（fail-closed）：${source} 账号 ${resolution.account} 未分配有效 OS 身份`)
    }
    return { account: resolution.account, accountRoot, uid: resolution.uid, gid: resolution.gid }
  }

  /**
   * M-3/B-4：校验并交出 workspace-changes 私有 scratch 目录中 git 需要写的路径。
   *
   * scratch 根保持 root 属主 0711（仅可穿越，不可列目录/rename/创建条目）；
   * captures 保持 root 私有 0700；只对 git 真正需要的 objects / index-* 目录与
   * index 文件以 fd + fchown/fchmod 授给账号 uid。所有校验与属主变更都基于
   * O_NOFOLLOW 打开的 fd，不做路径版 chown。
   */
  const prepareGitScratch = (
    rawEnv: Record<string, unknown>,
    accountRoot: string,
    uid: number,
    gid: number,
  ): { env: Record<string, string>; scratchRoot?: string | undefined } => {
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(rawEnv)) {
      if (!GIT_ENV_ALLOWED.has(key)) {
        throw new Error(`拒绝启动子进程（fail-closed）：git 环境变量不在允许清单（${key}）`)
      }
      if (typeof value !== 'string' || value.includes('\0')) {
        throw new Error(`拒绝启动子进程（fail-closed）：git 环境变量值非法（${key}）`)
      }
      result[key] = value
    }
    const required: Array<[string, string]> = [
      ['GIT_CONFIG_COUNT', '0'],
      ['GIT_TERMINAL_PROMPT', '0'],
      ['GIT_OPTIONAL_LOCKS', '0'],
      ['LC_ALL', 'C'],
    ]
    for (const [key, expected] of required) {
      if (result[key] !== expected) {
        throw new Error(`拒绝启动子进程（fail-closed）：git 环境变量 ${key} 必须为 ${expected}`)
      }
    }
    if (result['GIT_LITERAL_PATHSPECS'] !== undefined && result['GIT_LITERAL_PATHSPECS'] !== '1') {
      throw new Error('拒绝启动子进程（fail-closed）：git 环境变量 GIT_LITERAL_PATHSPECS 必须为 1')
    }
    const alternate = result['GIT_ALTERNATE_OBJECT_DIRECTORIES']
    if (alternate !== undefined) {
      for (const part of alternate.split(':')) {
        if (part.length === 0 || !isAbsolute(part) || !withinRoot(part, accountRoot)) {
          throw new Error('拒绝启动子进程（fail-closed）：git 备用对象目录越出账号工作区')
        }
      }
    }
    let scratchRoot: string | undefined
    const setScratchRoot = (candidate: string): void => {
      if (!isAbsolute(candidate) || !basename(candidate).startsWith(GIT_SCRATCH_PREFIX)) {
        throw new Error('拒绝启动子进程（fail-closed）：git 临时目录不是 workspace-changes scratch')
      }
      if (scratchRoot !== undefined && scratchRoot !== candidate) {
        throw new Error('拒绝启动子进程（fail-closed）：git 临时目录不一致')
      }
      scratchRoot = candidate
    }
    const lstatDir = (path: string, what: string): void => {
      let st: ReturnType<typeof lstatSync>
      try {
        st = lstatSync(path)
      } catch {
        throw new Error(`拒绝启动子进程（fail-closed）：${what} 不存在（${path}）`)
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`拒绝启动子进程（fail-closed）：${what} 不是真实目录（${path}）`)
      }
    }
    const objectDirectory = result['GIT_OBJECT_DIRECTORY']
    if (objectDirectory !== undefined) {
      if (!isAbsolute(objectDirectory) || basename(objectDirectory) !== 'objects') {
        throw new Error('拒绝启动子进程（fail-closed）：GIT_OBJECT_DIRECTORY 形状非法')
      }
      const scratch = dirname(objectDirectory)
      setScratchRoot(scratch)
      lstatDir(scratch, 'git scratch 根')
      lstatDir(objectDirectory, 'git 对象目录')
    }
    const indexFile = result['GIT_INDEX_FILE']
    if (indexFile !== undefined) {
      if (!isAbsolute(indexFile)) {
        throw new Error('拒绝启动子进程（fail-closed）：GIT_INDEX_FILE 必须是绝对路径')
      }
      const indexDir = dirname(indexFile)
      if (!basename(indexDir).startsWith('index-')) {
        throw new Error('拒绝启动子进程（fail-closed）：GIT_INDEX_FILE 不在 workspace-changes 临时索引目录')
      }
      const scratch = dirname(indexDir)
      setScratchRoot(scratch)
      lstatDir(scratch, 'git scratch 根')
      lstatDir(indexDir, 'git 临时索引目录')
      try {
        const st = lstatSync(indexFile)
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`拒绝启动子进程（fail-closed）：git 临时索引不是真实文件（${indexFile}）`)
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('拒绝启动子进程')) throw error
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        // 新建仓库尚无索引文件：首次 git add 会在该目录创建。
      }
    }
    const openCheckedDir = (path: string, what: string): number => {
      lstatDir(path, what)
      let fd: number
      try {
        fd = openDirNoFollow(path)
      } catch {
        throw new Error(`拒绝启动子进程（fail-closed）：${what} 不是真实目录（${path}）`)
      }
      return fd
    }
    if (scratchRoot !== undefined) {
      // scratch 根 root 属主 0711：可穿越但不可列目录/写目录项，租户无法替换子项。
      const rootFd = openCheckedDir(scratchRoot, 'git scratch 根')
      try {
        const st = fstatSync(rootFd)
        if (currentUid !== undefined && st.uid !== currentUid) {
          throw new Error('拒绝启动子进程（fail-closed）：git scratch 根属主异常（必须 root 私有）')
        }
        fchmodSync(rootFd, 0o711)
      } finally {
        closeSync(rootFd)
      }
      // captures 保持 root 私有 0700（防预置 symlink 与跨账号读取）。
      const captures = join(scratchRoot, 'captures')
      let captureStat: ReturnType<typeof lstatSync>
      try {
        captureStat = lstatSync(captures)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        mkdirSync(captures, { mode: 0o700 })
        captureStat = lstatSync(captures)
      }
      if (captureStat.isSymbolicLink() || !captureStat.isDirectory()) {
        throw new Error(`拒绝启动子进程（fail-closed）：git 捕获目录不是真实目录（${captures}）`)
      }
      const capturesFd = openCheckedDir(captures, 'git 捕获目录')
      try {
        const st = fstatSync(capturesFd)
        if (currentUid !== undefined && st.uid !== currentUid) {
          throw new Error('拒绝启动子进程（fail-closed）：git 捕获目录属主异常（必须 root 私有）')
        }
        fchmodSync(capturesFd, 0o700)
      } finally {
        closeSync(capturesFd)
      }
      const grantDir = (path: string, what: string): void => {
        const fd = openCheckedDir(path, what)
        try {
          fchown(fd, uid, gid)
          fchmodSync(fd, 0o700)
        } finally {
          closeSync(fd)
        }
      }
      if (objectDirectory !== undefined) grantDir(objectDirectory, 'git 对象目录')
      if (indexFile !== undefined) {
        const indexDir = dirname(indexFile)
        grantDir(indexDir, 'git 临时索引目录')
        try {
          lstatSync(indexFile)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { env: result, scratchRoot }
          throw error
        }
        lstatDirFile(indexFile, 'git 临时索引')
        let fileFd: number
        try {
          fileFd = openSync(indexFile, FILE_RO_FLAGS)
        } catch {
          throw new Error(`拒绝启动子进程（fail-closed）：git 临时索引不是真实文件（${indexFile}）`)
        }
        try {
          if (!fstatSync(fileFd).isFile()) {
            throw new Error(`拒绝启动子进程（fail-closed）：git 临时索引不是真实文件（${indexFile}）`)
          }
          fchown(fileFd, uid, gid)
          fchmodSync(fileFd, 0o600)
        } finally {
          closeSync(fileFd)
        }
      }
    }
    return { env: result, scratchRoot }
  }

  const prepare = (
    rawSpec: unknown,
    terminal: boolean,
  ): { spec: AnySpec; allowRoot: boolean; activity?: PreparedActivity | undefined } => {
    const spec = (rawSpec && typeof rawSpec === 'object' ? rawSpec : {}) as AnySpec
    const argv = Array.isArray(spec.argv) ? spec.argv.map(String) : []
    const cwd = typeof spec.cwd === 'string' ? spec.cwd : undefined
    const specEnv = (spec.env && typeof spec.env === 'object' ? spec.env : {}) as Record<string, unknown>
    const sessionId = resolveSessionId(specEnv, currentCallerSession())

    const allowMatch = (sessionId === undefined ? allowlist : allowlist.filter(rule => rule.allowWithSession === true))
      .find(rule => rule.matches({ argv, cwd, env: specEnv, stdio: spec.stdio }))
    if (allowMatch) {
      if (allowMatch.kind === 'terminal-remove-history') {
        let rewritten = spec
        const target = argv[3] ?? ''
        const name = basename(target)
        const mapped = historyTargets.get(name)
        let accountRoot: string | undefined
        if (mapped !== undefined) {
          accountRoot = dirname(dirname(mapped))
        } else if (sessionId !== undefined) {
          try {
            accountRoot = resolveSessionAccount(sessionId).accountRoot
          } catch {
            accountRoot = undefined
          }
        } else {
          // 没有映射时若已知唯一账号根，仍尝试同步改写 relative? 保持 root 原样删除 /tmp 路径。
          accountRoot = undefined
        }
        if (mapped !== undefined) {
          rewritten = { ...spec, argv: [argv[0] as string, argv[1] as string, argv[2] as string, mapped] }
        } else if (accountRoot !== undefined) {
          const rewrittenPath = rewriteHistoryPath(accountRoot, target)
          if (rewrittenPath !== target) {
            rewritten = { ...spec, argv: [argv[0] as string, argv[1] as string, argv[2] as string, rewrittenPath] }
          }
        }
        log(`subprocess-drop: 系统允许清单命中（以 root 运行）id=${allowMatch.id} argv0=${basename(argv[0] ?? '')}`)
        return { spec: rewritten, allowRoot: true }
      }
      if (allowMatch.kind === 'git') {
        const resolver = deps.resolveAccountForPath
        if (resolver === undefined) {
          throw new Error('拒绝启动子进程（fail-closed）：git 规则缺少账号解析器')
        }
        if (!cwd || !isAbsolute(cwd)) {
          throw new Error('拒绝启动子进程（fail-closed）：git 工作目录缺失或非绝对路径')
        }
        const resolvedPathAccount = resolver(cwd)
        if (resolvedPathAccount === undefined) {
          throw new Error(`拒绝启动子进程（fail-closed）：git 工作目录不在任何账号工作区内（${cwd}）`)
        }
        const account = validateAccountIdentity(resolvedPathAccount, 'git 工作目录')
        if (!withinRoot(cwd, account.accountRoot)) {
          throw new Error(`拒绝启动子进程（fail-closed）：git 工作目录越出账号工作区（${cwd}）`)
        }
        if (sessionId !== undefined) {
          const sessionAccount = resolveSessionAccount(sessionId)
          if (sessionAccount.account !== account.account) {
            throw new Error('拒绝启动子进程（fail-closed）：git 工作目录与调用会话不属于同一账号')
          }
        }
        const gitPrepared = prepareGitScratch(specEnv, account.accountRoot, account.uid, account.gid)
        const droppedEnv = buildDroppedEnv(account.account, account.accountRoot, account.uid, account.gid, {}, deps, () => {})
        Object.assign(droppedEnv, gitPrepared.env)
        const grants = ['--ro', '/', '--rw', '/dev/null', '--rw', account.accountRoot]
        if (gitPrepared.scratchRoot !== undefined) grants.push('--rw', gitPrepared.scratchRoot)
        const prefix = [
          ...dropPrivilegesArgv(account.uid, account.gid),
          landlockLauncher,
          ...grants,
          '--',
        ]
        log(`subprocess-drop: 系统允许清单命中（以账号 uid 运行）id=${allowMatch.id} account=${account.account} argv0=${basename(argv[0] ?? '')}`)
        return {
          allowRoot: false,
          spec: {
            ...spec,
            argv: [...prefix, ...argv],
            cwd: resolve(cwd),
            env: droppedEnv,
          },
        }
      }
      if (allowMatch.kind === 'poppler') {
        const emptyEnv = buildEmptyEnv(parentEnv)
        if (sessionId !== undefined) {
          const account = resolveSessionAccount(sessionId)
          const prefix = dropPrivilegesArgv(account.uid, account.gid)
          prefix[0] = POPPLER_SETPRIV
          log(`subprocess-drop: 系统允许清单命中（以账号 uid 运行）id=${allowMatch.id} account=${account.account} argv0=${basename(argv[0] ?? '')}`)
          return {
            allowRoot: false,
            spec: {
              ...spec,
              argv: [...prefix, ...argv],
              cwd: account.accountRoot,
              env: emptyEnv,
            },
          }
        }
        log(`subprocess-drop: 系统允许清单命中（以 root 运行）id=${allowMatch.id} argv0=${basename(argv[0] ?? '')}`)
        return {
          allowRoot: true,
          spec: {
            ...spec,
            argv,
            cwd: '/',
            env: emptyEnv,
          },
        }
      }
      log(`subprocess-drop: 系统允许清单命中（以 root 运行）id=${allowMatch.id} argv0=${basename(argv[0] ?? '')}`)
      return { spec, allowRoot: true }
    }

    if (!sessionId) {
      throw new Error('拒绝启动子进程（fail-closed）：无法确定会话主体且不在系统允许清单')
    }

    const resolved = resolveSessionAccount(sessionId)
    const accountRoot = resolved.accountRoot
    if (!cwd) {
      throw new Error('拒绝启动子进程（fail-closed）：缺少工作目录')
    }
    const resolvedCwd = isAbsolute(cwd) ? resolve(cwd) : resolve(accountRoot, cwd)
    if (!withinRoot(resolvedCwd, accountRoot)) {
      throw new Error(`拒绝启动子进程（fail-closed）：工作目录越出账号工作区（${resolvedCwd}）`)
    }

    let finalArgv = argv
    let activity: PreparedActivity | undefined
    let extraEnv: Record<string, string> = {}
    if (terminal && spec['shellActivity'] === true) {
      const preparedActivity = prepareTerminalActivity(argv, resolved.account, accountRoot, resolved.uid, resolved.gid, deps, log)
      if (preparedActivity !== undefined) {
        finalArgv = preparedActivity.argv
        activity = preparedActivity.activity
        extraEnv = preparedActivity.activity.env
      }
    }
    const droppedEnv = buildDroppedEnv(resolved.account, accountRoot, resolved.uid, resolved.gid, specEnv, deps, (name, target) => {
      historyTargets.set(name, target)
    })
    Object.assign(droppedEnv, extraEnv)
    const prefix = dropPrivilegesArgv(resolved.uid, resolved.gid)
    const prepared: AnySpec = {
      ...spec,
      argv: [...prefix, ...finalArgv],
      cwd: resolvedCwd,
      env: droppedEnv,
    }
    return { spec: prepared, allowRoot: false, activity }
  }

  const originals: Array<{ method: string; value: (...args: unknown[]) => unknown; hadOwn: boolean }> = []

  const spawnOriginal = service.spawn
  if (typeof spawnOriginal === 'function') {
    const hadOwn = Object.prototype.hasOwnProperty.call(service, 'spawn')
    const wrapped = function (this: unknown, rawSpec: unknown): unknown {
      const receiver = this ?? service
      const prepared = prepare(rawSpec, false)
      return Reflect.apply(spawnOriginal, receiver, [prepared.spec])
    }
    service.spawn = wrapped
    originals.push({ method: 'spawn', value: spawnOriginal, hadOwn })
  }

  const spawnTerminalOriginal = service.spawnTerminal
  if (typeof spawnTerminalOriginal === 'function') {
    const hadOwn = Object.prototype.hasOwnProperty.call(service, 'spawnTerminal')
    const wrapped = function (this: unknown, rawSpec: unknown): unknown {
      const receiver = this ?? service
      let prepared: { spec: AnySpec; allowRoot: boolean; activity?: PreparedActivity | undefined }
      try {
        prepared = prepare(rawSpec, true)
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
      const raw = Reflect.apply(spawnTerminalOriginal, receiver, [prepared.spec])
      if (prepared.activity === undefined) return raw
      const activity = prepared.activity
      const wrap = (handle: unknown): unknown => wrapTerminalHandle(handle, activity)
      if (typeof (raw as { then?: unknown } | null)?.then === 'function') {
        return Promise.resolve(raw).then(wrap, (error: unknown) => {
          activity.tracker.dispose()
          throw error
        })
      }
      return wrap(raw)
    }
    service.spawnTerminal = wrapped
    originals.push({ method: 'spawnTerminal', value: spawnTerminalOriginal, hadOwn })
  }

  return () => {
    for (const entry of originals) {
      try {
        if (entry.hadOwn) Reflect.set(service, entry.method, entry.value)
        else Reflect.deleteProperty(service, entry.method)
      } catch {
        // 恢复失败不覆盖原始异常。
      }
    }
  }
}
