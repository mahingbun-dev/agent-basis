/**
 * 隔离① 子进程降权包装（开发 84 §2.1 / 设计 83 §6.3）：身份来源、cwd 一致性、
 * fail-closed、允许清单、env 白名单 + tombstone、HISTFILE、disposer 还原。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runWithCallerSession } from '../src/caller-context.ts'
import { installSubprocessDrop, type SubprocessDropDeps } from '../src/subprocess-drop.ts'

interface SpawnSpec {
  argv: string[]
  cwd?: string
  env?: Record<string, string | undefined>
}

interface FakeSubprocess {
  spawn: (...args: unknown[]) => unknown
  spawnTerminal?: (...args: unknown[]) => unknown
}

describe('subprocess-drop', () => {
  let dir: string
  let tenantRoot: string
  let aliceRoot: string
  let bobRoot: string
  let captured: SpawnSpec[]
  let capturedThis: unknown[]
  let service: FakeSubprocess

  const sessionOwner = (sessionId: string): number | undefined =>
    sessionId === 's-alice' ? 1 : sessionId === 's-bob' ? 2 : undefined
  const accountOf = (userId: number): string | undefined =>
    userId === 1 ? 'alice' : userId === 2 ? 'bob' : undefined
  const identityOf = (userId: number): { uid: number; gid: number } | undefined =>
    userId === 1 ? { uid: 1001, gid: 1001 } : userId === 2 ? { uid: 1002, gid: 1002 } : undefined

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-subdrop-'))
    tenantRoot = join(dir, 'workspaces')
    aliceRoot = join(tenantRoot, 'alice')
    bobRoot = join(tenantRoot, 'bob')
    mkdirSync(aliceRoot, { recursive: true })
    mkdirSync(bobRoot, { recursive: true })
    captured = []
    capturedThis = []
    service = {
      spawn: function (this: unknown, rawSpec: unknown): unknown {
        captured.push(rawSpec as SpawnSpec)
        capturedThis.push(this)
        return { handle: true }
      },
      spawnTerminal: function (this: unknown, rawSpec: unknown): unknown {
        captured.push(rawSpec as SpawnSpec)
        capturedThis.push(this)
        return Promise.resolve({ terminal: true })
      },
    }
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function install(overrides: Partial<SubprocessDropDeps> = {}): (() => void) | undefined {
    return installSubprocessDrop(
      { reflect: { get: (name: string): unknown => (name === 'subprocess' ? service : undefined) } },
      {
        tenantRoot,
        sessionOwner,
        accountOf,
        identityOf,
        env: { ETERNA_DEGRADED_MODE: '0' },
        parentEnv: {
          PATH: '/usr/bin:/bin',
          LANG: 'zh_CN.UTF-8',
          TZ: 'Asia/Shanghai',
          DSH_HOME: '/data',
          FOO: 'from-root',
          SECRET_TOKEN: 'should-not-leak',
          NODE_CHANNEL_FD: '3',
          GIT_DIR: '/repo/.git',
          HISTFILE: '/root/.bash_history',
        },
        ...overrides,
      },
    )
  }

  it('降级模式不安装、方法不变并写日志告警', () => {
    const log: string[] = []
    const originalSpawn = service.spawn
    const dispose = install({ env: { ETERNA_DEGRADED_MODE: '1' }, log: (m: string) => { log.push(m) } })
    expect(dispose).toBeUndefined()
    expect(service.spawn).toBe(originalSpawn)
    expect(log.join('\n')).toContain('降级模式')
    expect(log.join('\n')).toContain('未安装')
  })

  it('subprocess 服务/方法缺席时返回 undefined 并记日志', () => {
    const log: string[] = []
    const disposeMissing = installSubprocessDrop(
      { reflect: { get: () => undefined } },
      {
        tenantRoot,
        sessionOwner,
        accountOf,
        identityOf,
        env: { ETERNA_DEGRADED_MODE: '0' },
        log: (m: string) => { log.push(m) },
      },
    )
    expect(disposeMissing).toBeUndefined()
    expect(log.join('\n')).toContain('subprocess 服务不可用')

    const log2: string[] = []
    const empty = { reflect: { get: () => ({}) } }
    expect(installSubprocessDrop(empty, {
      tenantRoot,
      sessionOwner,
      accountOf,
      identityOf,
      env: { ETERNA_DEGRADED_MODE: '0' },
      log: (m: string) => { log2.push(m) },
    })).toBeUndefined()
    expect(log2.join('\n')).toContain('缺少 spawn/spawnTerminal')
  })

  it('按 spec.env.DSH_SESSION_ID 解析账号并添加 setpriv 前缀；保留 this；env 白名单 + tombstone', () => {
    const dispose = install()
    expect(typeof dispose).toBe('function')
    const spec: SpawnSpec = {
      argv: ['bash', '-c', 'ls'],
      cwd: aliceRoot,
      env: {
        DSH_SESSION_ID: 's-alice',
        DSH_SHELL: '1',
        NO_COLOR: '1',
        HOME: '/root',
        GIT_DIR: '/evil',
        HISTFILE: '/tmp/dsh-agent-history-abc',
        FOO: undefined,
      },
    }
    const result = service.spawn(spec)
    expect(result).toEqual({ handle: true })
    expect(captured).toHaveLength(1)
    const prepared = captured[0] as SpawnSpec
    expect(prepared.argv).toEqual(['setpriv', '--reuid=1001', '--regid=1001', '--clear-groups', '--', 'bash', '-c', 'ls'])
    expect(prepared.cwd).toBe(aliceRoot)
    expect(capturedThis[0]).toBe(service)
    const env = prepared.env ?? {}
    expect(env['HOME']).toBe(aliceRoot)
    expect(env['TMPDIR']).toBe(join(aliceRoot, '.tmp'))
    expect(env['PATH']).toBe('/usr/bin:/bin')
    expect(env['LANG']).toBe('zh_CN.UTF-8')
    expect(env['TZ']).toBe('Asia/Shanghai')
    expect(env['DSH_HOME']).toBe('/data')
    expect(env['DSH_SESSION_ID']).toBe('s-alice')
    expect(env['DSH_SHELL']).toBe('1')
    expect(env['NO_COLOR']).toBe('1')
    expect(env['HISTFILE']).toBe(join(aliceRoot, '.tmp', 'dsh-agent-history-abc'))
    // 非白名单父键以 undefined tombstone 删除（含敏感键/GIT_*/Node IPC/父 HISTFILE）
    for (const key of ['FOO', 'SECRET_TOKEN', 'NODE_CHANNEL_FD', 'GIT_DIR', 'HISTFILE', 'HOME']) {
      if (key === 'HOME' || key === 'HISTFILE') {
        expect(env[key]).toBe(key === 'HOME' ? aliceRoot : join(aliceRoot, '.tmp', 'dsh-agent-history-abc'))
      } else {
        expect(Object.prototype.hasOwnProperty.call(env, key)).toBe(true)
        expect(env[key]).toBeUndefined()
      }
    }
    // spec 中显式 HOME 覆盖与 GIT_DIR 被忽略
    dispose?.()
  })

  it('HISTFILE 在账号根内保留、空串保留；ZONE 等未知 spec.env 键不注入', () => {
    install()
    const insideHistory = join(aliceRoot, 'my-history')
    service.spawn({
      argv: ['bash'],
      cwd: aliceRoot,
      env: { DSH_SESSION_ID: 's-alice', HISTFILE: insideHistory, PYTHONPATH: '/repo/python', TMPDIR: '/tmp' },
    })
    const env1 = (captured[0] as SpawnSpec).env ?? {}
    expect(env1['HISTFILE']).toBe(insideHistory)
    expect(env1['PYTHONPATH']).toBeUndefined()
    expect(env1['TMPDIR']).toBe(join(aliceRoot, '.tmp'))

    service.spawn({
      argv: ['bash'],
      cwd: aliceRoot,
      env: { DSH_SESSION_ID: 's-alice', HISTFILE: '' },
    })
    expect((captured[1] as SpawnSpec).env?.['HISTFILE']).toBe('')
  })

  it('相对 cwd 按账号根解析；cwd 越界/缺失/会话未知/无会话且非白名单均 fail-closed', () => {
    install()
    service.spawn({ argv: ['ls'], cwd: 'sub', env: { DSH_SESSION_ID: 's-alice' } })
    expect((captured[0] as SpawnSpec).cwd).toBe(join(aliceRoot, 'sub'))

    expect(() => service.spawn({ argv: ['ls'], cwd: bobRoot, env: { DSH_SESSION_ID: 's-alice' } }))
      .toThrow(/工作目录越出账号工作区/u)
    expect(() => service.spawn({ argv: ['ls'], env: { DSH_SESSION_ID: 's-alice' } }))
      .toThrow(/缺少工作目录/u)
    expect(() => service.spawn({ argv: ['ls'], cwd: aliceRoot, env: { DSH_SESSION_ID: 'ghost' } }))
      .toThrow(/无归属账号/u)
    expect(() => service.spawn({ argv: ['ls'], cwd: aliceRoot, env: {} }))
      .toThrow(/无法确定会话主体/u)
    expect(() => service.spawn({ argv: ['ls'], cwd: `${aliceRoot}/../bob`, env: { DSH_SESSION_ID: 's-alice' } }))
      .toThrow(/越出账号工作区/u)
  })

  it('cwd 绝不用于推断身份：会话 A 的 cwd 位于 B 目录 → 拒绝而非切换为 B', () => {
    install()
    expect(() => service.spawn({ argv: ['ls'], cwd: bobRoot, env: { DSH_SESSION_ID: 's-alice' } }))
      .toThrow(/工作目录越出账号工作区/u)
    expect(captured).toHaveLength(0)
  })

  it('AsyncLocalStorage 调用链上下文可解析会话；与 spec.env 冲突时 fail-closed', () => {
    install()
    const out = runWithCallerSession('s-alice', () => service.spawn({ argv: ['ls'], cwd: aliceRoot, env: {} }))
    expect(out).toEqual({ handle: true })
    expect((captured[0] as SpawnSpec).argv[0]).toBe('setpriv')
    expect(() =>
      runWithCallerSession('s-alice', () => service.spawn({ argv: ['ls'], cwd: aliceRoot, env: { DSH_SESSION_ID: 's-bob' } })),
    ).toThrow(/会话主体冲突/u)
  })

  it('身份查询异常/未分配 uid 时 fail-closed', () => {
    install({ identityOf: () => { throw new Error('lookup boom') } })
    expect(() => service.spawn({ argv: ['ls'], cwd: aliceRoot, env: { DSH_SESSION_ID: 's-alice' } }))
      .toThrow(/解析 OS 身份失败（lookup boom）/u)
    install({ identityOf: () => ({ uid: 0, gid: 0 }) })
    expect(() => service.spawn({ argv: ['ls'], cwd: aliceRoot, env: { DSH_SESSION_ID: 's-alice' } }))
      .toThrow(/未分配有效 OS 身份/u)
  })

  it('系统允许清单 terminal-remove-history：无会话命中时以 root 运行并记日志；非清单命令仍拒绝', () => {
    const log: string[] = []
    install({ log: (m: string) => { log.push(m) } })
    const spec = {
      argv: ['rm', '-f', '--', '/tmp/dsh-agent-history-abc'],
      cwd: aliceRoot,
      env: {},
    }
    const result = service.spawn(spec)
    expect(result).toEqual({ handle: true })
    expect(captured[0]).toBe(spec)
    expect(log.join('\n')).toContain('系统允许清单命中（以 root 运行）id=terminal-remove-history')
    expect(() => service.spawn({ argv: ['rm', '-rf', '--', '/tmp/dsh-agent-history-abc'], cwd: '/tmp', env: {} }))
      .toThrow(/无法确定会话主体/u)
    expect(() => service.spawn({ argv: ['rm', '-f', '--', '/tmp/../etc/passwd'], cwd: '/tmp', env: {} }))
      .toThrow(/无法确定会话主体/u)
  })

  it('自定义 allowlist 显式登记后可用', () => {
    const log: string[] = []
    install({
      allowlist: [{
        id: 'custom-root-tool',
        matches: (spec): boolean => spec.argv[0] === 'uptime',
      }],
      log: (m: string) => { log.push(m) },
    })
    const spec = { argv: ['uptime'], cwd: '/tmp', env: {} }
    expect(service.spawn(spec)).toEqual({ handle: true })
    expect(captured[0]).toBe(spec)
    expect(log.join('\n')).toContain('id=custom-root-tool')
  })

  it('spawnTerminal：成功降权；失败返回 rejected Promise 而非同步抛出', async () => {
    install()
    const ok = await service.spawnTerminal?.({ argv: ['bash'], cwd: aliceRoot, env: { DSH_SESSION_ID: 's-alice' } })
    expect(ok).toEqual({ terminal: true })
    expect((captured[0] as SpawnSpec).argv).toEqual([
      'setpriv', '--reuid=1001', '--regid=1001', '--clear-groups', '--', 'bash',
    ])
    const rejected = service.spawnTerminal?.({ argv: ['bash'], cwd: bobRoot, env: { DSH_SESSION_ID: 's-alice' } })
    expect(rejected).toBeInstanceOf(Promise)
    await expect(rejected as Promise<unknown>).rejects.toThrow(/工作目录越出账号工作区/u)
  })

  it('disposer 还原 spawn/spawnTerminal（自有属性）', () => {
    const originalSpawn = service.spawn
    const originalTerminal = service.spawnTerminal
    const dispose = install()
    expect(service.spawn).not.toBe(originalSpawn)
    expect(service.spawnTerminal).not.toBe(originalTerminal)
    dispose?.()
    expect(service.spawn).toBe(originalSpawn)
    expect(service.spawnTerminal).toBe(originalTerminal)
    expect(Object.prototype.hasOwnProperty.call(service, 'spawn')).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(service, 'spawnTerminal')).toBe(true)
  })

  it('M-3 workspace-changes git：无会话按 cwd 所属账号以 uid 运行、scratch chown、拒绝越界/非法形状', () => {
    const log: string[] = []
    const chowns: Array<{ path: string; uid: number; gid: number }> = []
    const scratch = mkdtempSync(join(dir, 'dsh-workspace-changes-'))
    const objects = join(scratch, 'objects')
    mkdirSync(objects)
    const indexDir = mkdtempSync(join(scratch, 'index-'))
    const indexFile = join(indexDir, 'index')
    writeFileSync(indexFile, 'index')
    const repo = join(aliceRoot, 'repo')
    mkdirSync(repo, { recursive: true })
    const repoObjects = join(repo, '.git', 'objects')
    mkdirSync(repoObjects, { recursive: true })
    const resolver = (path: string): { account: string; uid: number; gid: number } | undefined => {
      if (path === aliceRoot || path.startsWith(`${aliceRoot}/`)) return { account: 'alice', uid: 1001, gid: 1001 }
      return undefined
    }
    install({
      resolveAccountForPath: resolver,
      chownPath: (path, uid, gid) => { chowns.push({ path, uid, gid }) },
      log: (m: string) => { log.push(m) },
    })
    const gitEnv = {
      GIT_CONFIG_COUNT: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      LC_ALL: 'C',
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: repoObjects,
      GIT_INDEX_FILE: indexFile,
    }
    service.spawn({
      argv: ['/usr/bin/git', 'rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-path', 'objects'],
      cwd: repo,
      env: gitEnv,
    })
    const prepared = captured[0] as SpawnSpec
    expect(prepared.argv.slice(0, 6)).toEqual([
      'setpriv', '--reuid=1001', '--regid=1001', '--clear-groups', '--', '/usr/bin/git',
    ])
    expect(prepared.argv[6]).toBe('rev-parse')
    expect(prepared.cwd).toBe(repo)
    expect(prepared.env?.['HOME']).toBe(aliceRoot)
    expect(prepared.env?.['GIT_OBJECT_DIRECTORY']).toBe(objects)
    expect(prepared.env?.['GIT_INDEX_FILE']).toBe(indexFile)
    expect(prepared.env?.['GIT_DIR']).toBeUndefined()
    expect(prepared.env?.['SECRET_TOKEN']).toBeUndefined()
    expect(chowns).toEqual([
      { path: scratch, uid: 1001, gid: 1001 },
      { path: objects, uid: 1001, gid: 1001 },
      { path: indexDir, uid: 1001, gid: 1001 },
      { path: indexFile, uid: 1001, gid: 1001 },
    ])
    expect(log.join('\n')).toContain('系统允许清单命中（以账号 uid 运行）id=workspace-changes-git account=alice')

    // 有会话（ALS）且同账号 → 允许；跨账号 → fail-closed
    runWithCallerSession('s-alice', () => {
      service.spawn({ argv: ['/usr/bin/git', 'ls-files', '-z', '--stage'], cwd: repo, env: gitEnv })
    })
    expect((captured[1] as SpawnSpec).argv[0]).toBe('setpriv')
    expect(() => {
      runWithCallerSession('s-bob', () => {
        service.spawn({ argv: ['/usr/bin/git', 'ls-files', '-z', '--stage'], cwd: repo, env: gitEnv })
      })
    }).toThrow(/不属于同一账号/u)

    // 非白名单子命令 → 无会话 fail-closed
    expect(() => service.spawn({ argv: ['/usr/bin/git', 'push'], cwd: repo, env: gitEnv }))
      .toThrow(/无法确定会话主体/u)
    // 相对可执行路径 → 不匹配
    expect(() => service.spawn({ argv: ['git', 'rev-parse'], cwd: repo, env: gitEnv }))
      .toThrow(/无法确定会话主体/u)
    // cwd 越出账号工作区
    expect(() => service.spawn({ argv: ['/usr/bin/git', 'rev-parse'], cwd: '/tmp', env: gitEnv }))
      .toThrow(/不在任何账号工作区内/u)
    // 禁止的环境变量键
    expect(() => service.spawn({ argv: ['/usr/bin/git', 'rev-parse'], cwd: repo, env: { ...gitEnv, GIT_DIR: '/etc' } }))
      .toThrow(/无法确定会话主体/u)
    // 必需环境变量缺失/错误
    expect(() => service.spawn({ argv: ['/usr/bin/git', 'rev-parse'], cwd: repo, env: { ...gitEnv, GIT_CONFIG_COUNT: '1' } }))
      .toThrow(/GIT_CONFIG_COUNT 必须为 0/u)
    // 备用对象目录越出账号根
    expect(() => service.spawn({
      argv: ['/usr/bin/git', 'rev-parse'],
      cwd: repo,
      env: { ...gitEnv, GIT_ALTERNATE_OBJECT_DIRECTORIES: '/root/objects' },
    })).toThrow(/备用对象目录越出账号工作区/u)
  })

  it('M-3 workspace-changes git：scratch 目录为符号链接时拒绝（lstat 校验）', () => {
    const scratch = mkdtempSync(join(dir, 'dsh-workspace-changes-'))
    const objects = join(scratch, 'objects')
    mkdirSync(objects)
    install({
      resolveAccountForPath: () => ({ account: 'alice', uid: 1001, gid: 1001 }),
      chownPath: () => {},
      lstatPath: path => ({
        isDirectory: () => true,
        isFile: () => true,
        isSymbolicLink: () => path === objects,
      }),
    })
    expect(() => service.spawn({
      argv: ['/usr/bin/git', 'rev-parse'],
      cwd: aliceRoot,
      env: {
        GIT_CONFIG_COUNT: '0',
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        LC_ALL: 'C',
        GIT_OBJECT_DIRECTORY: objects,
      },
    })).toThrow(/git 对象目录 不是真实目录/u)
  })

  it('m-7 office-kit poppler：无会话以 root、cwd=/、env 全 tombstone；有会话以账号 uid 运行；拒绝形状/stdio/env 不符', () => {
    const log: string[] = []
    install({ log: (m: string) => { log.push(m) } })
    service.spawn({
      argv: ['/usr/bin/pdfinfo', '-'],
      cwd: '/usr/bin',
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 1024 } },
    })
    const rootSpec = captured[0] as SpawnSpec & { stdio?: unknown }
    expect(rootSpec.argv).toEqual(['/usr/bin/pdfinfo', '-'])
    expect(rootSpec.cwd).toBe('/')
    const rootEnv = rootSpec.env ?? {}
    for (const key of Object.keys(rootSpec.env ?? {})) {
      expect(rootEnv[key]).toBeUndefined()
    }
    expect(Object.prototype.hasOwnProperty.call(rootEnv, 'PATH')).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(rootEnv, 'DSH_HOME')).toBe(true)
    expect(log.join('\n')).toContain('系统允许清单命中（以 root 运行）id=office-kit-poppler')

    runWithCallerSession('s-alice', () => {
      service.spawn({
        argv: ['/usr/bin/pdftoppm', '-png', '-cropbox', '-r', '96', '-f', '1', '-l', '2', '-'],
        cwd: '/usr/bin',
        stdio: { stdin: 'pipe', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 1024 } },
      })
    })
    const accountSpec = captured[1] as SpawnSpec
    expect(accountSpec.argv).toEqual([
      '/usr/bin/setpriv', '--reuid=1001', '--regid=1001', '--clear-groups', '--',
      '/usr/bin/pdftoppm', '-png', '-cropbox', '-r', '96', '-f', '1', '-l', '2', '-',
    ])
    expect(accountSpec.cwd).toBe(aliceRoot)
    expect(accountSpec.env?.['PATH']).toBeUndefined()
    expect(accountSpec.env?.['HOME']).toBeUndefined()
    expect(log.join('\n')).toContain('系统允许清单命中（以账号 uid 运行）id=office-kit-poppler account=alice')

    // 非绝对白名单路径
    expect(() => service.spawn({ argv: ['/usr/local/bin/pdfinfo', '-'], cwd: '/usr/bin', stdio: { stdin: 'pipe', stdout: 'pipe' } }))
      .toThrow(/无法确定会话主体/u)
    // 额外参数
    expect(() => service.spawn({ argv: ['/usr/bin/pdfinfo', '-', '/etc/passwd'], cwd: '/usr/bin', stdio: { stdin: 'pipe', stdout: 'pipe' } }))
      .toThrow(/无法确定会话主体/u)
    // pdftoppm 页码非数字 / first > last
    expect(() => service.spawn({
      argv: ['/usr/bin/pdftoppm', '-png', '-cropbox', '-r', '96', '-f', '2', '-l', '1', '-'],
      cwd: '/usr/bin',
      stdio: { stdin: 'pipe', stdout: 'pipe' },
    })).toThrow(/无法确定会话主体/u)
    // stdio 多余键或 stdin 非 pipe
    expect(() => service.spawn({ argv: ['/usr/bin/pdfinfo', '-'], cwd: '/usr/bin', stdio: { stdin: 'pipe', stdout: 'pipe', extra: 'x' } }))
      .toThrow(/无法确定会话主体/u)
    expect(() => service.spawn({ argv: ['/usr/bin/pdfinfo', '-'], cwd: '/usr/bin', stdio: { stdin: 'ignore', stdout: 'pipe' } }))
      .toThrow(/无法确定会话主体/u)
    // spec 携带 env 键（office-kit 形状应无 env）→ 不允许
    expect(() => service.spawn({
      argv: ['/usr/bin/pdfinfo', '-'],
      cwd: '/usr/bin',
      env: { XDG_CACHE_HOME: aliceRoot },
      stdio: { stdin: 'pipe', stdout: 'pipe' },
    })).toThrow(/无法确定会话主体/u)
    // 有会话但账号未知 → fail-closed（不回落 root）
    expect(() => runWithCallerSession('ghost', () => service.spawn({
      argv: ['/usr/bin/pdfinfo', '-'],
      cwd: '/usr/bin',
      stdio: { stdin: 'pipe', stdout: 'pipe' },
    }))).toThrow(/无归属账号/u)
  })

  it('m-8 终端 shell activity：bash --rcfile 与 zsh ZDOTDIR，目录在账号 .tmp 且 chown；inspectActivity/invalidate/terminate', async () => {
    const chowns: Array<{ path: string; uid: number; gid: number }> = []
    const stateWrites: string[] = []
    const handle: Record<string, unknown> = {
      pid: 4242,
      output: 'out',
      done: Promise.resolve(),
      inspectActivity: async () => ({ state: 'unknown', revision: 0 }),
      write: (data: string) => { stateWrites.push(data) },
      signalForeground: () => {},
      terminate: async () => {},
    }
    const terminalCaptures: Array<SpawnSpec & { shellActivity?: boolean }> = []
    service.spawnTerminal = function (this: unknown, rawSpec: unknown): unknown {
      terminalCaptures.push(rawSpec as SpawnSpec & { shellActivity?: boolean })
      capturedThis.push(this)
      return Promise.resolve(handle)
    }
    install({
      chownPath: (path, uid, gid) => { chowns.push({ path, uid, gid }) },
    })
    const wrapped = await service.spawnTerminal?.({
      argv: ['bash', '-i'],
      cwd: aliceRoot,
      env: { DSH_SESSION_ID: 's-alice' },
      shellActivity: true,
    }) as Record<string, unknown> & {
      inspectActivity: () => Promise<{ state: string; revision: number }>
      write: (data: string) => void
      terminate: () => Promise<void>
    }
    const prepared = terminalCaptures[0]
    expect(prepared?.argv.slice(0, 6)).toEqual([
      'setpriv', '--reuid=1001', '--regid=1001', '--clear-groups', '--', 'bash',
    ])
    expect(prepared?.argv[6]).toBe('--rcfile')
    expect(prepared?.argv[8]).toBe('-i')
    const rc = prepared?.argv[7] ?? ''
    const activityDir = join(aliceRoot, '.tmp')
    expect(rc.startsWith(activityDir)).toBe(true)
    expect(rc.split('/').some(part => part.startsWith('dsh-shell-'))).toBe(true)
    expect(readFileSync(rc, 'utf8')).toContain('PROMPT_COMMAND')
    expect(chowns.some(c => c.path === rc && c.uid === 1001 && c.gid === 1001)).toBe(true)
    expect(chowns.some(c => c.path === rc.slice(0, rc.lastIndexOf('/')) && c.uid === 1001 && c.gid === 1001)).toBe(true)
    expect(prepared?.env?.['ZDOTDIR']).toBeUndefined()

    // 无状态文件 → unknown；shell 写 idle → idle；write 输入后 invalidate → unknown，新 state 再恢复
    expect((await wrapped.inspectActivity()).state).toBe('unknown')
    writeFileSync(join(rc.slice(0, rc.lastIndexOf('/')), 'state'), '4242:1:idle\n')
    const idle = await wrapped.inspectActivity()
    expect(idle.state).toBe('idle')
    wrapped.write('ls\n')
    expect(stateWrites).toEqual(['ls\n'])
    expect((await wrapped.inspectActivity()).state).toBe('unknown')
    writeFileSync(join(rc.slice(0, rc.lastIndexOf('/')), 'state'), '4242:2:idle\n')
    const idle2 = await wrapped.inspectActivity()
    expect(idle2.state).toBe('idle')
    expect(idle2.revision).toBeGreaterThan(idle.revision)
    await wrapped.terminate?.()
    expect(existsSync(rc.slice(0, rc.lastIndexOf('/')))).toBe(false)

    // zsh：argv 不变 + ZDOTDIR 指向账号 .tmp 下 dsh-shell-*，.zshenv 存在
    const zshWrapped = await service.spawnTerminal?.({
      argv: ['/bin/zsh', '-i'],
      cwd: aliceRoot,
      env: { DSH_SESSION_ID: 's-alice' },
      shellActivity: true,
    }) as Record<string, unknown>
    expect(zshWrapped).toBeDefined()
    const zshPrepared = terminalCaptures[1]
    expect(zshPrepared?.argv).toEqual([
      'setpriv', '--reuid=1001', '--regid=1001', '--clear-groups', '--', '/bin/zsh', '-i',
    ])
    const zdotdir = zshPrepared?.env?.['ZDOTDIR'] ?? ''
    expect(zdotdir.startsWith(activityDir)).toBe(true)
    expect(existsSync(join(zdotdir, '.zshenv'))).toBe(true)
    expect(chowns.some(c => c.path === join(zdotdir, '.zshenv') && c.uid === 1001)).toBe(true)
  })

  it('m-8 终端 shell activity：上游 busy 优先合并；非 shellActivity / 未知 shell 保持原 argv', async () => {
    const baseHandle: Record<string, unknown> = {
      pid: 77,
      inspectActivity: async () => ({ state: 'busy', revision: 4 }),
    }
    service.spawnTerminal = () => Promise.resolve(baseHandle)
    install({ chownPath: () => {} })
    const wrapped = await service.spawnTerminal?.({
      argv: ['bash', '-i'],
      cwd: aliceRoot,
      env: { DSH_SESSION_ID: 's-alice' },
      shellActivity: true,
    }) as { inspectActivity: () => Promise<{ state: string }> }
    expect((await wrapped.inspectActivity()).state).toBe('busy')

    const noActivity = await service.spawnTerminal?.({
      argv: ['bash', '-i'],
      cwd: aliceRoot,
      env: { DSH_SESSION_ID: 's-alice' },
    })
    expect(noActivity).toBe(baseHandle)
    const fish = await service.spawnTerminal?.({
      argv: ['fish', '-i'],
      cwd: aliceRoot,
      env: { DSH_SESSION_ID: 's-alice' },
      shellActivity: true,
    })
    expect(fish).toBe(baseHandle)
  })

  it('m-9 removeHistory：HISTFILE 改写到账号 .tmp 后，rm 目标同步改写为同一路径（仍以 root 运行）', async () => {
    const log: string[] = []
    install({ log: (m: string) => { log.push(m) } })
    await service.spawnTerminal?.({
      argv: ['bash', '-i'],
      cwd: aliceRoot,
      env: { DSH_SESSION_ID: 's-alice', HISTFILE: '/tmp/dsh-agent-history-session1' },
    })
    const termSpec = captured[0] as SpawnSpec
    const rewrittenHistory = join(aliceRoot, '.tmp', 'dsh-agent-history-session1')
    expect(termSpec.env?.['HISTFILE']).toBe(rewrittenHistory)

    service.spawn({
      argv: ['rm', '-f', '--', '/tmp/dsh-agent-history-session1'],
      cwd: '/',
      env: {},
    })
    const cleanup = captured[1] as SpawnSpec
    expect(cleanup).not.toBe(termSpec)
    expect(cleanup.argv).toEqual(['rm', '-f', '--', rewrittenHistory])
    expect(cleanup.argv[0]).toBe('rm')
    expect(log.join('\n')).toContain('系统允许清单命中（以 root 运行）id=terminal-remove-history')
  })
})
