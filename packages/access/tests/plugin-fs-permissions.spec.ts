/**
 * PR #263 第三轮复盘 M-1 / m-1：插件层真实 `apply` 的 fs 权限归一接线。
 *
 * 用结构替身 Context 调真实 `defineAccessPlugin().apply`（不触发任何 HTTP 路由），覆盖：
 * - apply 即幂等安装（不再等首个守卫请求），stub 持久化写盘仍被归一；
 * - 审计 `access.isolation.fsPermissions` 的 installed/mode/失败/uid-resolve 形态；
 * - disposer 恢复 fs 方法；`ctx.fs` 晚注册时经 inject 把 tools/execute 退路升级为主路径；
 * - 首次安装失败可重试（不在 try 前置 done）；
 * - 降级模式跳过安装且不写 installed:true 审计；
 * - identityForPath 经规范 tenantRoot → 账号白名单 → store → identityForSubprocess
 *   返回完整 {uid,gid}（含 uid≠gid），并委托真实 fs-permissions-wrap 包装真实 LocalFileSystem。
 */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import type { FsPermissionsWrapDeps } from '../src/fs-permissions-wrap.ts'
import { defineAccessPlugin } from '../src/plugin.ts'
import { UserStore } from '../src/store.ts'

const mocks = vi.hoisted(() => ({
  ensureAccountUser: vi.fn((..._args: unknown[]): unknown => undefined),
  selfcheckCalls: [] as unknown[],
  wrapCalls: [] as Array<{ deps: FsPermissionsWrapDeps }>,
  wrapImpl: undefined as undefined | ((ctx: unknown, deps: FsPermissionsWrapDeps) => unknown),
  actualInstall: undefined as unknown,
}))

vi.mock('../src/os-identity.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/os-identity.ts')>()
  return {
    ...actual,
    ensureAccountUser: (...args: unknown[]) => mocks.ensureAccountUser(...args),
  }
})

vi.mock('../src/isolation-selfcheck.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/isolation-selfcheck.ts')>()
  return {
    ...actual,
    runIsolationSelfcheck: (...args: unknown[]) => {
      mocks.selfcheckCalls.push(args[0])
      return {
        ok: true,
        degraded: false,
        warnings: [],
        checks: [
          { name: 'drop-privileges', ok: true, detail: 'ok' },
          { name: 'account-root-write', ok: true, detail: 'ok' },
          { name: 'landlock-ro-write-deny', ok: true, detail: 'ok' },
          { name: 'authenticity', ok: true, detail: 'ok' },
          { name: 'cross-account', ok: true, detail: 'ok' },
        ],
      }
    },
  }
})

vi.mock('../src/fs-permissions-wrap.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/fs-permissions-wrap.ts')>()
  mocks.actualInstall = actual.installFsPermissions
  return {
    ...actual,
    installFsPermissions: (
      ctx: Parameters<typeof actual.installFsPermissions>[0],
      deps: Parameters<typeof actual.installFsPermissions>[1],
    ): ReturnType<typeof actual.installFsPermissions> => {
      mocks.wrapCalls.push({ deps })
      if (mocks.wrapImpl !== undefined) {
        return mocks.wrapImpl(ctx, deps) as ReturnType<typeof actual.installFsPermissions>
      }
      return actual.installFsPermissions(ctx, deps)
    },
  }
})

// 个人 MCP 探测构造上游 McpClientHost(ctx.isolate)，与 fs 归一接线无关，测试替身掉。
vi.mock('../src/mcp-personal-runtime.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/mcp-personal-runtime.ts')>()
  return {
    ...actual,
    createMcpClientProbe: () => async () => ({ ok: false, toolCount: 0, error: 'probe stub' }),
  }
})

interface FakeEvent {
  event: string
  listener: unknown
  options: unknown
  disposed: boolean
}

interface FakeInject {
  deps: readonly string[]
  callback: (inner: unknown) => void
  lastUidKey?: string | undefined
}

const CORDIS_ORIGINAL = Symbol.for('cordis.original')
const TRACEABLE_SERVICES = new Set(['fs', 'sandboxPolicy', 'subprocess', 'sandbox'])

class FakePluginCtx {
  readonly auditEvents: AccessAuditEvent[] = []
  readonly services = new Map<string, unknown>()
  readonly serviceUids = new Map<string, number>()
  readonly events: FakeEvent[] = []
  readonly injects: FakeInject[] = []
  readonly provided = new Map<string, unknown>()
  readonly routes: unknown[] = []
  readonly fetchRoutes: unknown[] = []
  readonly toolsRegistered: unknown[] = []
  private uidSeq = 0
  private readonly auditService = {
    report: (event: Record<string, unknown>): unknown[] => {
      this.auditEvents.push(event as unknown as AccessAuditEvent)
      return []
    },
  }
  private readonly traceableProxy = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value
    // 模拟真实 Cordis reflect.get：带 tracker 的服务每次读取返回新的 traceable Proxy，
    // 底层实例经 Symbol.for('cordis.original') 取得（M-1/M-3/M-4 实例身份回归）。
    return new Proxy(value, {
      get: (target, prop, receiver) => {
        if (prop === CORDIS_ORIGINAL) return target
        return Reflect.get(target, prop, receiver) as unknown
      },
    })
  }
  readonly reflect = {
    get: (name: string, _strict?: boolean): unknown => {
      if (name === 'audit') return this.auditService
      const value = this.services.get(name)
      if (TRACEABLE_SERVICES.has(name)) return this.traceableProxy(value)
      return value
    },
  }
  readonly webServer = {
    register: (route: unknown): (() => void) => {
      this.routes.push(route)
      return () => {}
    },
    tapIndex: (_transform: unknown): (() => void) => () => {},
  }
  readonly connection = {
    fetch: {
      register: (route: unknown): (() => void) => {
        this.fetchRoutes.push(route)
        return () => {}
      },
    },
  }
  readonly tools = {
    register: (definition: unknown): (() => void) => {
      this.toolsRegistered.push(definition)
      return () => {}
    },
    get: (): undefined => undefined,
    getAll: (): unknown[] => [],
  }
  readonly llm = {}
  readonly provide = (name: string, value: unknown): (() => void) => {
    this.provided.set(name, value)
    return () => { this.provided.delete(name) }
  }
  readonly on = (event: string, listener: unknown, options?: unknown): (() => void) => {
    const entry: FakeEvent = { event, listener, options, disposed: false }
    this.events.push(entry)
    return () => { entry.disposed = true }
  }
  readonly inject = (deps: readonly string[], callback: (inner: unknown) => void): (() => void) => {
    const entry: FakeInject = { deps, callback }
    this.injects.push(entry)
    return () => {
      const index = this.injects.indexOf(entry)
      if (index >= 0) this.injects.splice(index, 1)
    }
  }
  readonly emit = (): void => {}
  private refreshInjects(changed?: string): void {
    for (const entry of [...this.injects]) {
      if (changed !== undefined && !entry.deps.includes(changed)) continue
      if (!entry.deps.every(dep => this.services.has(dep))) {
        entry.lastUidKey = undefined
        continue
      }
      const key = entry.deps.map(dep => `${dep}@${String(this.serviceUids.get(dep) ?? 0)}`).join('|')
      if (key === entry.lastUidKey) continue
      entry.lastUidKey = key
      entry.callback(this)
    }
  }
  /** 模拟 Cordis 服务 provide/替换：新 impl.uid 会卸载并重跑依赖该服务的 inject 回调。 */
  readonly provideService = (name: string, value: unknown): void => {
    this.services.set(name, value)
    this.serviceUids.set(name, ++this.uidSeq)
    this.refreshInjects(name)
  }
  readonly removeService = (name: string): void => {
    this.services.delete(name)
    this.serviceUids.set(name, ++this.uidSeq)
    this.refreshInjects(name)
  }
  /** 模拟 impl.uid 变化（热重载/重新 provide）并重跑依赖回调。 */
  readonly triggerInject = (name: string): void => {
    this.serviceUids.set(name, ++this.uidSeq)
    this.refreshInjects(name)
  }
}

interface LocalFsModule {
  LocalFileSystem: new (ctx: Context, config: { cwd: string; diffBasisMaxBytes: number }) => {
    resolve(path: string): Promise<{ targetKey: string; displayPath: string }>
    writeText(target: { targetKey: string }, content: string): Promise<unknown>
    readText(target: { targetKey: string }): Promise<string>
  }
}

function findPnpmRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'node_modules', '.pnpm')
    try {
      if (readdirSync(candidate).length > 0) return candidate
    } catch {
      // 继续向上找。
    }
    dir = dirname(dir)
  }
  throw new Error('找不到 node_modules/.pnpm（上游包根）')
}

async function loadLocalFileSystem(): Promise<LocalFsModule> {
  const pnpmRoot = findPnpmRoot()
  const entry = readdirSync(pnpmRoot).find(name => name.startsWith('@deepseek-ai+dsh-fs-local@'))
  if (entry === undefined) throw new Error('找不到 @deepseek-ai/dsh-fs-local')
  const modulePath = join(pnpmRoot, entry, 'node_modules', '@deepseek-ai', 'dsh-fs-local', 'lib', 'index.js')
  return await import(/* @vite-ignore */ pathToFileURL(modulePath).href) as LocalFsModule
}

const ENV_KEYS = [
  'ETERNA_DEGRADED_MODE',
  'ETERNA_TENANT_ROOT',
  'ETERNA_ACCESS_DIR',
  'ETERNA_ACCESS_ADMIN_USER',
  'ETERNA_ACCESS_ADMIN_PASSWORD',
  'ETERNA_ACCESS_SECRET',
  'ETERNA_ALLOW_FULL_ACCESS',
  'ETERNA_LANDLOCK_LAUNCHER',
  'DSH_HOME',
] as const

const savedEnv = new Map<string, string | undefined>()

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) Reflect.deleteProperty(process.env, key)
  else process.env[key] = value
}

function makeHarness(): {
  base: string
  accessDir: string
  tenantRoot: string
  aliceDir: string
} {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-plugin-fs-perm-')))
  const accessDir = join(base, 'access')
  const tenantRoot = join(base, 'workspaces')
  const aliceDir = join(tenantRoot, 'alice')
  const dshHome = join(base, 'dsh-home')
  mkdirSync(accessDir, { recursive: true })
  mkdirSync(aliceDir, { recursive: true, mode: 0o755 })
  mkdirSync(dshHome, { recursive: true })
  setEnv('ETERNA_TENANT_ROOT', tenantRoot)
  setEnv('ETERNA_ACCESS_DIR', accessDir)
  setEnv('DSH_HOME', dshHome)
  setEnv('ETERNA_DEGRADED_MODE', '0')
  setEnv('ETERNA_ACCESS_ADMIN_USER', undefined)
  setEnv('ETERNA_ACCESS_ADMIN_PASSWORD', undefined)
  setEnv('ETERNA_ACCESS_SECRET', undefined)
  setEnv('ETERNA_ALLOW_FULL_ACCESS', undefined)
  setEnv('ETERNA_LANDLOCK_LAUNCHER', undefined)
  const seed = new UserStore(join(accessDir, 'users.db'))
  seed.createUserWithSuffix({ account: 'alice', password: 'password8' })
  seed.close()
  onTestFinished(() => { rmSync(base, { recursive: true, force: true }) })
  return { base, accessDir, tenantRoot, aliceDir }
}

function fsPermissionsAudits(ctx: FakePluginCtx): AccessAuditEvent[] {
  return ctx.auditEvents.filter(event => event.kind === 'access.isolation.fsPermissions')
}

describe('defineAccessPlugin fs-permissions 接线（M-1/m-1）', () => {
  let warnSpy: { mock: { calls: unknown[][] } }

  beforeEach(() => {
    mocks.ensureAccountUser.mockReset()
    mocks.selfcheckCalls.length = 0
    mocks.wrapCalls.length = 0
    mocks.wrapImpl = undefined
    mocks.ensureAccountUser.mockImplementation((...raw) => {
      const [userId, opts] = raw as [number, { tenantRoot: string; accountOf: (id: number) => string | undefined }]
      const account = opts.accountOf(userId)
      if (account !== 'alice') throw new Error(`unexpected account ${String(account)}`)
      return { uid: process.getuid?.() === 0 ? 4321 : (process.getuid?.() ?? 4321), gid: process.getgid?.() === 0 ? 4322 : (process.getgid?.() ?? 4322), osUser: 'eterna-alice' }
    })
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    // #262 a82ec323：非 root 环境启动门禁按环境级降级（geteuid()!==0 不隔离账号）。
    // 单测进程通常非 root；模拟具备管理 OS 身份能力的运行环境以覆盖非降级接线，
    // 显式降级用例仍由 ETERNA_DEGRADED_MODE=1 短路。
    if (typeof process.geteuid === 'function') {
      vi.spyOn(process, 'geteuid').mockReturnValue(0)
    }
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv.has(key)) {
        const previous = savedEnv.get(key)
        if (previous === undefined) Reflect.deleteProperty(process.env, key)
        else process.env[key] = previous
      }
    }
    savedEnv.clear()
    vi.restoreAllMocks()
  })

  it('apply 后零 HTTP 请求即已安装（无等待）：真实 LocalFileSystem 写 pending 目标仍被归一，disposer 恢复方法', async () => {
    const { base, accessDir, tenantRoot, aliceDir } = makeHarness()
    setEnv('ETERNA_TENANT_ROOT', tenantRoot)
    chmodSync(aliceDir, 0o755)
    const host = new Context()
    const fsService = new (await loadLocalFileSystem()).LocalFileSystem(host, {
      cwd: tenantRoot,
      diffBasisMaxBytes: 1024 * 1024,
    })
    onTestFinished(async () => { await host.fiber.dispose() })
    const ctx = new FakePluginCtx()
    ctx.services.set('fs', fsService)
    const plugin = defineAccessPlugin({ dir: accessDir })
    // 不发任何 HTTP 请求、不调用任何守卫 handler：apply 同步即完成安装。
    const dispose = plugin.apply(ctx as never)
    try {
      const installed = fsPermissionsAudits(ctx)
      expect(installed).toContainEqual(expect.objectContaining({ detail: { installed: true, mode: 'fs' } }))
      expect(installed.some(event => event.ok === false)).toBe(false)
      expect(mocks.wrapCalls).toHaveLength(1)
      expect(Object.hasOwn(fsService, 'writeText')).toBe(true)

      const targetPath = join(aliceDir, '.tmp', 'tasks', 'pending-assignment.json')
      const target = await fsService.resolve(targetPath)
      await fsService.writeText(target, '{"task":"pending"}')
      expect(statSync(targetPath).mode & 0o777).toBe(0o644)
      expect(statSync(join(aliceDir, '.tmp')).mode & 0o777).toBe(0o700)
      expect(statSync(join(aliceDir, '.tmp', 'tasks')).mode & 0o777).toBe(0o755)
      expect(statSync(aliceDir).mode & 0o777).toBe(0o700)
      const warnings = warnSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n')
      expect(warnings).not.toContain('chown 失败')
      expect(warnings).not.toContain('chmod 失败')
      expect(warnings).not.toContain('uid')
    } finally {
      dispose()
    }
    // disposer 恢复实例方法（即使后续有写入，也不再经过包装）。
    expect(Object.hasOwn(fsService, 'writeText')).toBe(false)
    expect(base).toContain('eterna-plugin-fs-perm-')
  })

  it('identityForPath：规范 tenantRoot + 账号白名单 + store 映射返回完整 {uid,gid}（uid≠gid），越界/降级返回 undefined；onUidFailure 审计', () => {
    const { accessDir, tenantRoot, aliceDir } = makeHarness()
    setEnv('ETERNA_TENANT_ROOT', tenantRoot)
    mocks.ensureAccountUser.mockImplementation((...raw) => {
      const [userId, opts] = raw as [number, { tenantRoot: string; accountOf: (id: number) => string | undefined }]
      expect(opts.tenantRoot).toBe(tenantRoot)
      const account = opts.accountOf(userId)
      expect(account).toBe('alice')
      return { uid: 4321, gid: 4322, osUser: 'eterna-alice' }
    })
    const ctx = new FakePluginCtx()
    const dispose = defineAccessPlugin({ dir: accessDir }).apply(ctx as never)
    try {
      expect(mocks.wrapCalls).toHaveLength(1)
      const deps = mocks.wrapCalls[0]?.deps
      expect(deps?.identityForPath).toBeTypeOf('function')
      expect(deps?.identityForPath?.(join(tenantRoot, 'alice', 'work', 'a.txt'))).toEqual({ uid: 4321, gid: 4322 })
      // tenantRoot 词法别名（点段）仍能映射到白名单账号。
      expect(deps?.identityForPath?.(`${tenantRoot}/./alice/b.txt`)).toEqual({ uid: 4321, gid: 4322 })
      // 非租户路径、未注册账号、租户根自身 → undefined。
      expect(deps?.identityForPath?.('/etc/passwd')).toBeUndefined()
      expect(deps?.identityForPath?.(join(tenantRoot, 'nobody', 'x'))).toBeUndefined()
      expect(deps?.identityForPath?.(tenantRoot)).toBeUndefined()
      // 降级开关即时生效（写路径不归一）。
      setEnv('ETERNA_DEGRADED_MODE', '1')
      expect(deps?.identityForPath?.(join(aliceDir, 'a.txt'))).toBeUndefined()
      setEnv('ETERNA_DEGRADED_MODE', '0')

      // onUidFailure → 审计 action:'uid-resolve'，带账号且 ok:false。
      deps?.onUidFailure?.({ path: join(aliceDir, 'a.txt'), account: 'alice', reason: 'uid 解析失败: x' })
      const failed = fsPermissionsAudits(ctx).filter(event => event.ok === false)
      expect(failed).toContainEqual(expect.objectContaining({
        kind: 'access.isolation.fsPermissions',
        account: 'alice',
        ok: false,
        detail: {
          action: 'uid-resolve',
          path: join(aliceDir, 'a.txt'),
          reason: 'uid 解析失败: x',
        },
      }))
      // 安装成功审计恰一次（mode fs）。
      expect(fsPermissionsAudits(ctx).filter(event => event.detail?.['installed'] === true)).toHaveLength(1)
    } finally {
      dispose()
    }
  })

  it('tools/execute 退路 → fs 晚注册经 inject 升级主路径：旧监听被 dispose、审计先 tools 后 fs', () => {
    const { accessDir, tenantRoot } = makeHarness()
    setEnv('ETERNA_TENANT_ROOT', tenantRoot)
    mocks.ensureAccountUser.mockImplementation(() => ({ uid: 4321, gid: 4322, osUser: 'eterna-alice' }))
    const ctx = new FakePluginCtx()
    // fs 服务晚于 access 注册：apply 时只有 ctx.on 可用 → 退路安装。
    const dispose = defineAccessPlugin({ dir: accessDir }).apply(ctx as never)
    try {
      expect(Object.hasOwn(ctx.provided.get('eternaAccessStore') as object, 'userIdByAccount')).toBe(true)
      const audits = fsPermissionsAudits(ctx)
      expect(audits).toContainEqual(expect.objectContaining({ detail: { installed: true, mode: 'tools' } }))
      const globalExecute = (): FakeEvent[] => ctx.events.filter(
        event => event.event === 'tools/execute' && (event.options as { global?: boolean } | undefined)?.global === true,
      )
      // 基线：mcp-personal 1 个 + sessionSearch 作用域 1 个；退路安装再 +1 = 3。
      const activeBefore = globalExecute().filter(event => !event.disposed)
      expect(activeBefore).toHaveLength(3)
      const wrapperListener = activeBefore[activeBefore.length - 1]
      expect(wrapperListener).toBeDefined()

      // fs 服务就绪后由 inject 回调触发 ensureSandbox → 升级为 fs 主路径。
      const writeText = async (): Promise<string> => 'ok'
      const fsService = {
        writeText,
        processPath: (target: { targetKey: string }): string => target.targetKey,
      }
      ctx.services.set('fs', fsService)
      ctx.triggerInject('fs')
      const upgraded = fsPermissionsAudits(ctx)
      expect(upgraded).toContainEqual(expect.objectContaining({ detail: { installed: true, mode: 'fs' } }))
      expect(mocks.wrapCalls).toHaveLength(2)
      expect(fsService.writeText).not.toBe(writeText)
      // 旧 tools 监听被 dispose；fs 主路径不再需要退路监听（剩 mcp-personal + sessionSearch 2 个）。
      expect(wrapperListener?.disposed).toBe(true)
      expect(globalExecute().filter(event => !event.disposed)).toHaveLength(2)
      // 重复触发 inject/ensure 幂等：不再新增安装与审计。
      ctx.triggerInject('fs')
      ctx.triggerInject('fs')
      expect(fsPermissionsAudits(ctx).filter(event => event.detail?.['installed'] === true)).toHaveLength(2)
    } finally {
      dispose()
    }
  })

  it('首次安装异常：审计 ok:false action:install 且不写 installed；后续 inject 重试成功', () => {
    const { accessDir, tenantRoot } = makeHarness()
    setEnv('ETERNA_TENANT_ROOT', tenantRoot)
    mocks.ensureAccountUser.mockImplementation(() => ({ uid: 4321, gid: 4322, osUser: 'eterna-alice' }))
    let attempts = 0
    mocks.wrapImpl = (ctx, deps) => {
      attempts++
      if (attempts === 1) throw new Error('boom install')
      return (mocks.actualInstall as (c: unknown, d: FsPermissionsWrapDeps) => unknown)(ctx, deps)
    }
    const ctx = new FakePluginCtx()
    const originalWriteText = async (): Promise<string> => 'ok'
    const fsService = {
      writeText: originalWriteText,
      processPath: (target: { targetKey: string }): string => target.targetKey,
    }
    ctx.services.set('fs', fsService)
    const dispose = defineAccessPlugin({ dir: accessDir }).apply(ctx as never)
    try {
      const events = fsPermissionsAudits(ctx)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        kind: 'access.isolation.fsPermissions',
        ok: false,
        detail: { action: 'install', error: 'boom install' },
      })
      expect(events.some(event => event.detail?.['installed'] === true)).toBe(false)
      expect(fsService.writeText).toBe(originalWriteText)
      expect(warnSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n')).not.toContain('降级模式')

      // fs 就绪回调触发重试，安装成功。
      ctx.triggerInject('fs')
      expect(fsPermissionsAudits(ctx)).toContainEqual(expect.objectContaining({
        detail: { installed: true, mode: 'fs' },
      }))
      expect(fsService.writeText).not.toBe(originalWriteText)
    } finally {
      dispose()
    }
  })

  it('降级模式：跳过安装、不写 installed 审计、告警只打一次（含 fs 晚注册回调）', () => {
    const { accessDir, tenantRoot } = makeHarness()
    setEnv('ETERNA_TENANT_ROOT', tenantRoot)
    setEnv('ETERNA_DEGRADED_MODE', '1')
    const ctx = new FakePluginCtx()
    const originalWriteText = async (): Promise<string> => 'ok'
    const fsService = { writeText: originalWriteText }
    ctx.services.set('fs', fsService)
    const dispose = defineAccessPlugin({ dir: accessDir }).apply(ctx as never)
    try {
      expect(mocks.wrapCalls).toHaveLength(0)
      expect(fsPermissionsAudits(ctx)).toHaveLength(0)
      expect(fsService.writeText).toBe(originalWriteText)
      ctx.triggerInject('fs')
      ctx.triggerInject('fs')
      expect(mocks.wrapCalls).toHaveLength(0)
      expect(fsPermissionsAudits(ctx)).toHaveLength(0)
      const degradedWarnings = warnSpy.mock.calls
        .map((call: unknown[]) => String(call[0]))
        .filter((message: string) => message.includes('隔离降级模式：未安装工作区权限归一包装'))
      expect(degradedWarnings).toHaveLength(1)
    } finally {
      dispose()
    }
  })

  function installSandboxFixtures(tenantRoot: string): {
    policy: { resolve: (request?: unknown) => unknown }
    policyResolve: (request?: unknown) => unknown
    subprocess: { spawn: (...args: unknown[]) => unknown; spawnTerminal: (...args: unknown[]) => unknown }
    spawn: (...args: unknown[]) => unknown
    spawnTerminal: (...args: unknown[]) => unknown
    sandbox: { confine: (...args: unknown[]) => unknown }
    confine: (...args: unknown[]) => unknown
  } {
    const policyResolve = (): unknown => ({ mode: 'danger-full-access', workspaceRoot: tenantRoot })
    const policy = { resolve: policyResolve }
    const spawn = (..._args: unknown[]): unknown => ({ pid: 1 })
    const spawnTerminal = (..._args: unknown[]): unknown => ({ pid: 2 })
    const subprocess = { spawn, spawnTerminal }
    const confine = (..._args: unknown[]): unknown => ({ argv: ['/repo/x/landlock-run', '--'] })
    const sandbox = { confine }
    return { policy, policyResolve, subprocess, spawn, spawnTerminal, sandbox, confine }
  }

  it('M-1/M-4：注入 sandboxPolicy/subprocess/sandbox 服务后三件套安装审计，disposer 恢复原方法', () => {
    const { base, accessDir, tenantRoot } = makeHarness()
    setEnv('ETERNA_TENANT_ROOT', tenantRoot)
    const launcher = join(base, 'landlock-run')
    writeFileSync(launcher, '')
    setEnv('ETERNA_LANDLOCK_LAUNCHER', launcher)
    const ctx = new FakePluginCtx()
    const fx = installSandboxFixtures(tenantRoot)
    ctx.provideService('sandboxPolicy', fx.policy)
    ctx.provideService('subprocess', fx.subprocess)
    ctx.provideService('sandbox', fx.sandbox)
    const dispose = defineAccessPlugin({ dir: accessDir }).apply(ctx as never)
    try {
      expect(ctx.auditEvents).toContainEqual(expect.objectContaining({
        kind: 'access.sandbox.install',
        detail: { boundaryWrap: true },
      }))
      expect(ctx.auditEvents).toContainEqual(expect.objectContaining({
        kind: 'access.isolation.subprocessDrop',
        detail: { installed: true },
      }))
      expect(ctx.auditEvents).toContainEqual(expect.objectContaining({
        kind: 'access.isolation.landlockLauncher',
        detail: { wrapped: true },
      }))
      expect(fx.policy.resolve).not.toBe(fx.policyResolve)
      expect((fx.policy.resolve({}) as { mode?: string }).mode).toBe('workspace-write')
      expect(fx.subprocess.spawn).not.toBe(fx.spawn)
      expect(fx.subprocess.spawnTerminal).not.toBe(fx.spawnTerminal)
      expect(fx.sandbox.confine).not.toBe(fx.confine)
      expect((fx.sandbox.confine() as { argv: string[] }).argv[0]).toBe(launcher)
    } finally {
      dispose()
    }
    // disposer 恢复服务原方法。
    expect((fx.policy.resolve({}) as { mode?: string }).mode).toBe('danger-full-access')
    expect(fx.subprocess.spawn).toBe(fx.spawn)
    expect(fx.subprocess.spawnTerminal).toBe(fx.spawnTerminal)
    expect(fx.sandbox.confine).toBe(fx.confine)
  })

  it('M-1：sandbox 服务晚到时 apply 写 ok:false service-missing 审计，provide 后经 inject 回调补齐三件套', () => {
    const { base, accessDir, tenantRoot } = makeHarness()
    setEnv('ETERNA_TENANT_ROOT', tenantRoot)
    const launcher = join(base, 'landlock-run')
    writeFileSync(launcher, '')
    setEnv('ETERNA_LANDLOCK_LAUNCHER', launcher)
    const ctx = new FakePluginCtx()
    const dispose = defineAccessPlugin({ dir: accessDir }).apply(ctx as never)
    try {
      const missing = (): AccessAuditEvent[] => ctx.auditEvents.filter(event =>
        event.ok === false && event.detail?.['reason'] === 'service-missing')
      expect(missing()).toHaveLength(3)
      expect(missing()).toContainEqual(expect.objectContaining({
        kind: 'access.sandbox.install',
        detail: { action: 'install', boundaryWrap: false, reason: 'service-missing', service: 'sandboxPolicy' },
      }))
      expect(missing()).toContainEqual(expect.objectContaining({
        kind: 'access.isolation.subprocessDrop',
        detail: { action: 'install', installed: false, reason: 'service-missing', service: 'subprocess' },
      }))
      expect(missing()).toContainEqual(expect.objectContaining({
        kind: 'access.isolation.landlockLauncher',
        detail: { action: 'install', wrapped: false, reason: 'service-missing', service: 'sandbox' },
      }))

      const fx = installSandboxFixtures(tenantRoot)
      ctx.provideService('sandboxPolicy', fx.policy)
      expect(ctx.auditEvents).toContainEqual(expect.objectContaining({
        kind: 'access.sandbox.install',
        detail: { boundaryWrap: true },
      }))
      // 其余两项仍缺席：不重复写缺失审计。
      expect(missing()).toHaveLength(3)

      ctx.provideService('subprocess', fx.subprocess)
      expect(ctx.auditEvents).toContainEqual(expect.objectContaining({
        kind: 'access.isolation.subprocessDrop',
        detail: { installed: true },
      }))
      expect(missing()).toHaveLength(3)

      ctx.provideService('sandbox', fx.sandbox)
      expect(ctx.auditEvents).toContainEqual(expect.objectContaining({
        kind: 'access.isolation.landlockLauncher',
        detail: { wrapped: true },
      }))
      expect(missing()).toHaveLength(3)
      expect(fx.subprocess.spawn).not.toBe(fx.spawn)
      expect(fx.sandbox.confine).not.toBe(fx.confine)
    } finally {
      dispose()
    }
  })

  it('M-4/M-1：sandbox 服务实例替换时释放旧包装并重装新实例，disposer 恢复最新实例', () => {
    const { base, accessDir, tenantRoot } = makeHarness()
    setEnv('ETERNA_TENANT_ROOT', tenantRoot)
    const launcher = join(base, 'landlock-run')
    writeFileSync(launcher, '')
    setEnv('ETERNA_LANDLOCK_LAUNCHER', launcher)
    const ctx = new FakePluginCtx()
    const first = installSandboxFixtures(tenantRoot)
    ctx.provideService('sandboxPolicy', first.policy)
    ctx.provideService('subprocess', first.subprocess)
    ctx.provideService('sandbox', first.sandbox)
    const second = installSandboxFixtures(tenantRoot)
    const dispose = defineAccessPlugin({ dir: accessDir }).apply(ctx as never)
    try {
      ctx.provideService('sandboxPolicy', second.policy)
      ctx.provideService('subprocess', second.subprocess)
      ctx.provideService('sandbox', second.sandbox)
      // 旧实例包装已释放。
      expect((first.policy.resolve({}) as { mode?: string }).mode).toBe('danger-full-access')
      expect(first.subprocess.spawn).toBe(first.spawn)
      expect(first.subprocess.spawnTerminal).toBe(first.spawnTerminal)
      expect(first.sandbox.confine).toBe(first.confine)
      // 新实例已包装。
      expect((second.policy.resolve({}) as { mode?: string }).mode).toBe('workspace-write')
      expect(second.subprocess.spawn).not.toBe(second.spawn)
      expect(second.sandbox.confine).not.toBe(second.confine)
      // 两个实例各一条成功审计（无重复安装膨胀）。
      expect(ctx.auditEvents.filter(e => e.kind === 'access.sandbox.install' && e.detail?.['boundaryWrap'] === true)).toHaveLength(2)
      expect(ctx.auditEvents.filter(e => e.kind === 'access.isolation.subprocessDrop' && e.detail?.['installed'] === true)).toHaveLength(2)
      expect(ctx.auditEvents.filter(e => e.kind === 'access.isolation.landlockLauncher' && e.detail?.['wrapped'] === true)).toHaveLength(2)
    } finally {
      dispose()
    }
    // plugin disposer 恢复最新实例。
    expect((second.policy.resolve({}) as { mode?: string }).mode).toBe('danger-full-access')
    expect(second.subprocess.spawn).toBe(second.spawn)
    expect(second.sandbox.confine).toBe(second.confine)
  })

  it('M-3：两个 fs 实例先后 provide 并重跑回调，旧包装释放、新实例被包装、仅一条 installed 审计', () => {
    const { accessDir, tenantRoot } = makeHarness()
    setEnv('ETERNA_TENANT_ROOT', tenantRoot)
    const ctx = new FakePluginCtx()
    const writeText1 = async (): Promise<string> => 'one'
    const writeText2 = async (): Promise<string> => 'two'
    const fs1 = { writeText: writeText1, processPath: (target: { targetKey: string }): string => target.targetKey }
    const fs2 = { writeText: writeText2, processPath: (target: { targetKey: string }): string => target.targetKey }
    ctx.provideService('fs', fs1)
    const dispose = defineAccessPlugin({ dir: accessDir }).apply(ctx as never)
    try {
      expect(mocks.wrapCalls).toHaveLength(1)
      expect(fs1.writeText).not.toBe(writeText1)
      expect(fs2.writeText).toBe(writeText2)
      expect(fsPermissionsAudits(ctx).filter(event => event.detail?.['installed'] === true)).toHaveLength(1)
      expect(fsPermissionsAudits(ctx).filter(event => event.detail?.['action'] === 'reinstall')).toHaveLength(0)

      // 新 fs 实例 provide：释放旧包装、仅包装新实例。
      ctx.provideService('fs', fs2)
      expect(mocks.wrapCalls).toHaveLength(2)
      expect(fs1.writeText).toBe(writeText1)
      expect(fs2.writeText).not.toBe(writeText2)
      expect(fsPermissionsAudits(ctx).filter(event => event.detail?.['installed'] === true)).toHaveLength(1)
      expect(fsPermissionsAudits(ctx).filter(event => event.detail?.['action'] === 'reinstall')).toEqual([
        expect.objectContaining({ kind: 'access.isolation.fsPermissions', detail: { action: 'reinstall', mode: 'fs' } }),
      ])

      // 同一实例再次触发（每次 reflect.get 返回新 traceable Proxy）：不重装、不追加审计。
      ctx.triggerInject('fs')
      ctx.triggerInject('fs')
      expect(mocks.wrapCalls).toHaveLength(2)
      expect(fsPermissionsAudits(ctx).filter(event => event.detail?.['installed'] === true)).toHaveLength(1)
      expect(fsPermissionsAudits(ctx).filter(event => event.detail?.['action'] === 'reinstall')).toHaveLength(1)
    } finally {
      dispose()
    }
    expect(fs1.writeText).toBe(writeText1)
    expect(fs2.writeText).toBe(writeText2)
  })

  it('B1：已持久化身分与 ensured 不一致时拒绝覆盖、隔离账号并审计 access.tenant', () => {
    const { accessDir, tenantRoot } = makeHarness()
    setEnv('ETERNA_TENANT_ROOT', tenantRoot)
    let aliceId = 0
    {
      const store = new UserStore(join(accessDir, 'users.db'))
      const alice = store.listUsers().find(user => user.account === 'alice')
      if (alice === undefined) throw new Error('缺少 alice')
      aliceId = alice.id
      store.setOsIdentity(aliceId, { osUser: 'eterna-alice', uid: 9001, gid: 9002 })
      store.close()
    }
    mocks.ensureAccountUser.mockImplementation((...raw) => {
      const [userId, opts] = raw as [number, Record<string, unknown>]
      expect(userId).toBe(aliceId)
      expect(opts.accountOf).toBeTypeOf('function')
      expect(opts.expected).toEqual({ uid: 9001, gid: 9002 })
      return { uid: 9003, gid: 9004, osUser: 'eterna-alice' }
    })
    const ctx = new FakePluginCtx()
    const dispose = defineAccessPlugin({ dir: accessDir }).apply(ctx as never)
    try {
      const store = new UserStore(join(accessDir, 'users.db'))
      // 插件绝不把新分配值写回已持久化行。
      expect(store.getOsIdentity(aliceId)).toEqual({ uid: 9001, gid: 9002, osUser: 'eterna-alice' })
      store.close()
      const tenantAudits = ctx.auditEvents.filter(event => event.kind === 'access.tenant')
      const aliceAudit = tenantAudits.find(event => event.account === 'alice')
      expect(aliceAudit).toMatchObject({
        kind: 'access.tenant',
        account: 'alice',
        ok: false,
        detail: { action: 'isolation.quarantine' },
      })
      expect(aliceAudit?.detail?.['error']).toEqual(expect.stringContaining('拒绝覆盖'))
      expect(aliceAudit?.detail?.['reason']).toEqual(expect.stringContaining('拒绝覆盖'))
      // 被隔离账号传给自检作为跳过对象，且 reserved 包含持久 uid/gid。
      expect(mocks.selfcheckCalls).toHaveLength(1)
      const selfcheckDeps = mocks.selfcheckCalls[0] as {
        accounts: unknown[]
        reservedUids?: number[]
        reservedGids?: number[]
        skippedQuarantinedAccounts?: string[]
      }
      expect(selfcheckDeps.accounts).toEqual([])
      expect(selfcheckDeps.reservedUids).toContain(9001)
      expect(selfcheckDeps.reservedGids).toContain(9002)
      expect(selfcheckDeps.skippedQuarantinedAccounts).toEqual(['alice'])
    } finally {
      dispose()
    }
  })

  it('B1：已持久化身分与 ensured 一致时不重写 users.db，仍传递 expected', () => {
    const { accessDir, tenantRoot } = makeHarness()
    setEnv('ETERNA_TENANT_ROOT', tenantRoot)
    let aliceId = 0
    {
      const store = new UserStore(join(accessDir, 'users.db'))
      const alice = store.listUsers().find(user => user.account === 'alice')
      if (alice === undefined) throw new Error('缺少 alice')
      aliceId = alice.id
      store.setOsIdentity(aliceId, { osUser: 'eterna-alice', uid: 4321, gid: 4322 })
      store.close()
    }
    mocks.ensureAccountUser.mockImplementation((...raw) => {
      const [, opts] = raw as [number, Record<string, unknown>]
      expect(opts.expected).toEqual({ uid: 4321, gid: 4322 })
      return { uid: 4321, gid: 4322, osUser: 'eterna-alice' }
    })
    const setSpy = vi.spyOn(UserStore.prototype, 'setOsIdentity')
    const ctx = new FakePluginCtx()
    const dispose = defineAccessPlugin({ dir: accessDir }).apply(ctx as never)
    try {
      expect(setSpy).not.toHaveBeenCalled()
      const store = new UserStore(join(accessDir, 'users.db'))
      expect(store.getOsIdentity(aliceId)).toEqual({ uid: 4321, gid: 4322, osUser: 'eterna-alice' })
      store.close()
      expect(ctx.auditEvents.filter(event => event.kind === 'access.tenant')).toEqual([])
      expect(mocks.selfcheckCalls).toHaveLength(1)
      const selfcheckDeps = mocks.selfcheckCalls[0] as {
        accounts: Array<{ account: string; userId: number; uid: number; gid: number }>
        skippedQuarantinedAccounts?: string[]
      }
      expect(selfcheckDeps.accounts).toEqual([
        expect.objectContaining({ account: 'alice', userId: aliceId, uid: 4321, gid: 4322 }),
      ])
      expect(selfcheckDeps.skippedQuarantinedAccounts).toBeUndefined()
    } finally {
      dispose()
    }
  })

  it('B1：stored 缺失时传递无 expected 并立即持久化 uid/gid/osUser', () => {
    const { accessDir, tenantRoot } = makeHarness()
    setEnv('ETERNA_TENANT_ROOT', tenantRoot)
    let aliceId = 0
    {
      const store = new UserStore(join(accessDir, 'users.db'))
      const alice = store.listUsers().find(user => user.account === 'alice')
      if (alice === undefined) throw new Error('缺少 alice')
      aliceId = alice.id
      expect(store.getOsIdentity(aliceId)).toBeUndefined()
      store.close()
    }
    mocks.ensureAccountUser.mockImplementation((...raw) => {
      const [, opts] = raw as [number, Record<string, unknown>]
      expect(Object.hasOwn(opts, 'expected')).toBe(false)
      return { uid: 4321, gid: 4322, osUser: 'eterna-alice' }
    })
    const ctx = new FakePluginCtx()
    const dispose = defineAccessPlugin({ dir: accessDir }).apply(ctx as never)
    try {
      const store = new UserStore(join(accessDir, 'users.db'))
      expect(store.getOsIdentity(aliceId)).toEqual({ uid: 4321, gid: 4322, osUser: 'eterna-alice' })
      store.close()
      expect(mocks.selfcheckCalls).toHaveLength(1)
      const selfcheckDeps = mocks.selfcheckCalls[0] as {
        reservedUids?: number[]
        reservedGids?: number[]
        accounts: Array<{ account: string; uid: number; gid: number }>
      }
      expect(selfcheckDeps.accounts).toEqual([expect.objectContaining({ account: 'alice', uid: 4321, gid: 4322 })])
      expect(selfcheckDeps.reservedUids).toContain(4321)
      expect(selfcheckDeps.reservedGids).toContain(4322)
    } finally {
      dispose()
    }
  })

})
