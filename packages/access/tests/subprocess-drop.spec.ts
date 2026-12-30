/**
 * 隔离① 子进程降权包装（开发 84 §2.1 / 设计 83 §6.3）：身份来源、cwd 一致性、
 * fail-closed、允许清单、env 白名单 + tombstone、HISTFILE、disposer 还原。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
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
})
