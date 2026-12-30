/**
 * 子进程降权包装（隔离①；设计 83 §6.3 A.1–A.4 / 开发 84 §2.1）。
 *
 * 包装 `ctx.subprocess.spawn` / `spawnTerminal`：
 * - 身份只取自会话/登录主体（AsyncLocalStorage 调用链或 `spec.env.DSH_SESSION_ID`），
 *   绝不由 `spec.cwd` 推断；
 * - `spec.cwd` 只做一致性校验：必须位于本账号根目录内（相对路径按账号根解析）；
 * - 身份未知且不在系统允许清单 → fail-closed（不降权、不执行、不回落 root）；
 * - 命中系统允许清单（如 terminal-controller removeHistory）→ 以 root 运行并记录日志；
 * - 命中账号 → argv 前缀 `setpriv --reuid=<uid> --regid=<gid> --clear-groups --`，
 *   环境按 A.4 白名单 + 父环境 tombstone，`TMPDIR`/`HOME` 指向账号目录；
 * - 降级模式不安装（保持上游行为并记录告警）。
 */
import { basename, isAbsolute, join, resolve } from 'node:path'
import { currentCallerSession } from './caller-context.ts'
import { isDegradedMode } from './isolation-state.ts'
import { dropPrivilegesArgv, envWhitelist } from './os-identity.ts'
import { withinRoot } from './within-root.ts'

interface ReflectLike {
  get(name: string, strict?: boolean): unknown
}

export interface SubprocessDropContext {
  reflect?: ReflectLike
}

export interface SystemAllowlistEntry {
  id: string
  matches: (spec: { argv: readonly string[]; cwd?: string | undefined; env?: Record<string, unknown> | undefined }) => boolean
}

export interface SubprocessDropDeps {
  tenantRoot: string
  sessionOwner: (sessionId: string) => number | undefined
  accountOf: (userId: number) => string | undefined
  identityOf: (userId: number, account: string) => { uid: number; gid: number } | undefined
  env?: Record<string, string | undefined>
  parentEnv?: Record<string, string | undefined>
  log?: (message: string) => void
  allowlist?: readonly SystemAllowlistEntry[]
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

function defaultAllowlist(): SystemAllowlistEntry[] {
  return [
    {
      id: 'terminal-remove-history',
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
  ]
}

function buildDroppedEnv(
  account: string,
  uid: number,
  gid: number,
  specEnv: Record<string, unknown>,
  deps: SubprocessDropDeps,
): Record<string, string | undefined> {
  const parentEnv = deps.parentEnv ?? process.env
  const accountRoot = resolve(deps.tenantRoot, account)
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
      const resolvedHistory = resolve(accountRoot, raw)
      if (withinRoot(resolvedHistory, accountRoot)) {
        finalSet['HISTFILE'] = raw
      } else {
        // 不在账号目录内的历史文件改到每账号 0700 的 .tmp 下，避免共享 /tmp 跨账号可读。
        const name = basename(raw).length > 0 ? basename(raw) : 'dsh-agent-history'
        finalSet['HISTFILE'] = join(accountRoot, '.tmp', name)
      }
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
    log('subprocess-drop: subprocess 服务缺少 spawn/spawnTerminal，跳过安装')
    return undefined
  }

  const prepare = (rawSpec: unknown): { spec: AnySpec; allowRoot: boolean } => {
    const spec = (rawSpec && typeof rawSpec === 'object' ? rawSpec : {}) as AnySpec
    const argv = Array.isArray(spec.argv) ? spec.argv.map(String) : []
    const cwd = typeof spec.cwd === 'string' ? spec.cwd : undefined
    const specEnv = (spec.env && typeof spec.env === 'object' ? spec.env : {}) as Record<string, unknown>
    const sessionId = resolveSessionId(specEnv, currentCallerSession())

    if (!sessionId) {
      const matched = allowlist.find(rule => rule.matches({ argv, cwd, env: specEnv }))
      if (matched) {
        log(`subprocess-drop: 系统允许清单命中（以 root 运行）id=${matched.id} argv0=${basename(argv[0] ?? '')}`)
        return { spec, allowRoot: true }
      }
      throw new Error('拒绝启动子进程（fail-closed）：无法确定会话主体且不在系统允许清单')
    }

    const userId = deps.sessionOwner(sessionId)
    if (userId === undefined) {
      throw new Error(`拒绝启动子进程（fail-closed）：会话 ${sessionId} 无归属账号`)
    }
    const account = deps.accountOf(userId)
    if (!account) {
      throw new Error(`拒绝启动子进程（fail-closed）：用户 ${String(userId)} 无账号映射`)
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

    const accountRoot = resolve(deps.tenantRoot, account)
    if (!cwd) {
      throw new Error('拒绝启动子进程（fail-closed）：缺少工作目录')
    }
    const resolvedCwd = isAbsolute(cwd) ? resolve(cwd) : resolve(accountRoot, cwd)
    if (!withinRoot(resolvedCwd, accountRoot)) {
      throw new Error(`拒绝启动子进程（fail-closed）：工作目录越出账号工作区（${resolvedCwd}）`)
    }

    const prefix = dropPrivilegesArgv(identity.uid, identity.gid)
    const droppedEnv = buildDroppedEnv(account, identity.uid, identity.gid, specEnv, deps)
    const prepared: AnySpec = {
      ...spec,
      argv: [...prefix, ...argv],
      cwd: resolvedCwd,
      env: droppedEnv,
    }
    return { spec: prepared, allowRoot: false }
  }

  const originals: Array<{ method: string; value: (...args: unknown[]) => unknown; hadOwn: boolean }> = []

  const spawnOriginal = service.spawn
  if (typeof spawnOriginal === 'function') {
    const hadOwn = Object.prototype.hasOwnProperty.call(service, 'spawn')
    const wrapped = function (this: unknown, rawSpec: unknown): unknown {
      const receiver = this ?? service
      const prepared = prepare(rawSpec)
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
      let prepared: { spec: AnySpec; allowRoot: boolean }
      try {
        prepared = prepare(rawSpec)
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
      return Reflect.apply(spawnTerminalOriginal, receiver, [prepared.spec])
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
