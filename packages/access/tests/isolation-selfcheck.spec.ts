/**
 * 隔离基线启动自检（开发 84 §2.1 / 设计 83 §4.5）：DI 注入 exec/stat，无 root/容器依赖。
 * 覆盖五项检查（drop-privileges / account-root-write / landlock-ro-write-deny /
 * authenticity / cross-account）、expectDenied 证据判定（ENOENT/125/0 不空过）、
 * 专用自检账号复用（m-1）、随机探针与清理（m-2）、父目录不可穿越 detail（B-1）、
 * launcher 回退上游与 ETERNA_LANDLOCK_LAUNCHER（m-11）、preflight 0711。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  prepareSelfcheckPrerequisites,
  runIsolationSelfcheck,
  type IsolationSelfcheckDeps,
  type StatLike,
} from '../src/isolation-selfcheck.ts'

interface ExecCall {
  file: string
  args: string[]
}

interface FakeResult {
  status: number | null
  stdout?: string
  stderr?: string
  error?: NodeJS.ErrnoException
}

const COMMAND_OF = (args: string[]): string => args[args.length - 1] ?? ''
const LAUNCHER = '/fake/landlock-run'
const WORLD = '/fake-world-writable'
const MARKER = 'eterna-selfcheck'

function statLike(overrides: Partial<StatLike> = {}): StatLike {
  return {
    uid: 501,
    gid: 501,
    mode: 0o755,
    isDirectory: () => true,
    isSymbolicLink: () => false,
    ...overrides,
  }
}

describe('runIsolationSelfcheck', () => {
  let dir: string
  let tenantRoot: string
  let workspaceA = ''
  let workspaceB = ''
  let protectedDir: string

  let bothAccounts: { account: string; uid: number; gid: number; root: string }[] = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-selfcheck-'))
    tenantRoot = join(dir, 'workspaces')
    workspaceA = join(tenantRoot, 'alice')
    workspaceB = join(tenantRoot, 'bob')
    mkdirSync(workspaceA, { recursive: true })
    mkdirSync(workspaceB, { recursive: true })
    protectedDir = join(dir, 'protected-root-0700')
    mkdirSync(protectedDir, { recursive: true })
    writeFileSync(join(protectedDir, 'probe'), MARKER)
    bothAccounts = [
      { account: 'alice', uid: 501, gid: 501, root: workspaceA },
      { account: 'bob', uid: 502, gid: 502, root: workspaceB },
    ]
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function okExec(
    calls: ExecCall[] = [],
    overrides: {
      touchDenied?: (cmd: string) => FakeResult | undefined
      id?: () => FakeResult
      cat?: () => FakeResult
      ls?: () => FakeResult
      probe?: () => FakeResult
    } = {},
  ): (file: string, args: string[]) => FakeResult {
    return (file, args): FakeResult => {
      calls.push({ file, args })
      const cmd = COMMAND_OF(args)
      if (cmd === 'id -u') return overrides.id?.() ?? { status: 0, stdout: '501\n' }
      if (cmd.startsWith('ls -A ')) return overrides.ls?.() ?? { status: 2, stderr: 'ls: Permission denied' }
      if (cmd.startsWith('cat ')) return overrides.cat?.() ?? { status: 1, stderr: 'cat: Permission denied' }
      if (cmd.startsWith('touch ')) {
        const custom = overrides.touchDenied?.(cmd)
        if (custom !== undefined) return custom
        if (cmd.includes(WORLD) || cmd.includes(workspaceB)) return { status: 1, stderr: 'touch: Permission denied' }
        return { status: 0 }
      }
      if (cmd.startsWith('printf ')) return overrides.probe?.() ?? { status: 0, stdout: MARKER }
      return { status: 0 }
    }
  }

  function baseDeps(
    exec: (file: string, args: string[]) => FakeResult,
    overrides: Partial<IsolationSelfcheckDeps> = {},
  ): IsolationSelfcheckDeps {
    return {
      tenantRoot,
      dshHome: dir,
      launcher: LAUNCHER,
      protectedDir,
      worldWritablePath: WORLD,
      exists: (path: string): boolean => path === LAUNCHER || path === WORLD || existsSync(path),
      chown: (): void => {},
      stat: (): StatLike => statLike(),
      lstat: (): StatLike => statLike({ mode: 0o700 }),
      exec,
      ...overrides,
    }
  }

  it('五项全过：降权探针、账号根可写、只读拒绝、降权真实、跨账号拒绝；链路形状与随机探针清理', () => {
    const calls: ExecCall[] = []
    const result = runIsolationSelfcheck({
      ...baseDeps(okExec(calls)),
      accounts: bothAccounts,
    })
    expect(result.ok).toBe(true)
    expect(result.degraded).toBe(false)
    expect(result.checks.map(c => [c.name, c.ok, c.skipped ?? false])).toEqual([
      ['drop-privileges', true, false],
      ['account-root-write', true, false],
      ['landlock-ro-write-deny', true, false],
      ['authenticity', true, false],
      ['cross-account', true, false],
    ])
    // m-2：随机探针目录（非 pid 命名）已清理
    expect(readdirSync(workspaceA).filter(name => name.startsWith('.selfcheck'))).toEqual([])
    // 链路 argv 形状
    const idCall = calls.find(c => COMMAND_OF(c.args) === 'id -u')
    expect(idCall?.file).toBe('setpriv')
    expect(idCall?.args.slice(0, 4)).toEqual(['--reuid=501', '--regid=501', '--clear-groups', '--'])
    expect(idCall?.args.slice(4, 14)).toEqual([
      LAUNCHER, '--ro', '/', '--rw', '/dev/null', '--rw', '/tmp', '--rw', workspaceA, '--',
    ])
    expect(idCall?.args.slice(14)).toEqual(['/bin/sh', '-c', 'id -u'])
    // 账号根 touch 与 world 只读 touch 都经同一链路
    const touchRoot = calls.find(c => COMMAND_OF(c.args).startsWith(`touch '${workspaceA}/.selfcheck-write-`))
    expect(touchRoot).toBeDefined()
    expect(touchRoot?.args.slice(4, 10)).toEqual([LAUNCHER, '--ro', '/', '--rw', '/dev/null', '--rw'])
    expect(calls.some(c => COMMAND_OF(c.args).startsWith(`touch '${WORLD}/.selfcheck-write-`))).toBe(true)
  })

  it('降权探针失败（退出码非 0）/缺少 marker → 失败并说明原因', () => {
    const failed = runIsolationSelfcheck({
      ...baseDeps(okExec([], { probe: () => ({ status: 1, stderr: 'landlock denied' }) })),
      accounts: bothAccounts.slice(0, 1),
    })
    expect(failed.ok).toBe(false)
    expect(failed.degraded).toBe(true)
    const drop = failed.checks.find(c => c.name === 'drop-privileges')
    expect(drop?.ok).toBe(false)
    expect(drop?.detail).toContain('退出码 1')

    const missingMarker = runIsolationSelfcheck({
      ...baseDeps(okExec([], { probe: () => ({ status: 0, stdout: '' }) })),
      accounts: bothAccounts.slice(0, 1),
    })
    const drop2 = missingMarker.checks.find(c => c.name === 'drop-privileges')
    expect(drop2?.ok).toBe(false)
    expect(drop2?.detail).toContain('输出不符合预期')
  })

  it('account-root-write：属主不匹配/符号链接/写入失败均判失败；父目录不可穿越给出独立 detail（B-1）', () => {
    const wrongOwner = runIsolationSelfcheck({
      ...baseDeps(okExec(), { lstat: () => statLike({ uid: 0, mode: 0o700 }) }),
      accounts: bothAccounts.slice(0, 1),
    })
    expect(wrongOwner.ok).toBe(false)
    const rootCheck = wrongOwner.checks.find(c => c.name === 'account-root-write')
    expect(rootCheck?.ok).toBe(false)
    expect(rootCheck?.detail).toContain('账号根属主不匹配')
    expect(rootCheck?.detail).toContain('迁移未完成或失败')

    const symlinkRoot = runIsolationSelfcheck({
      ...baseDeps(okExec(), { lstat: () => statLike({ isSymbolicLink: () => true }) }),
      accounts: bothAccounts.slice(0, 1),
    })
    expect(symlinkRoot.checks.find(c => c.name === 'account-root-write')?.detail).toContain('不是真实目录')

    const writeDenied = runIsolationSelfcheck({
      ...baseDeps(okExec([], {
        touchDenied: cmd => (cmd.startsWith(`touch '${workspaceA}/`) ? { status: 1, stderr: 'touch: Permission denied' } : undefined),
      })),
      accounts: bothAccounts.slice(0, 1),
    })
    expect(writeDenied.checks.find(c => c.name === 'account-root-write')?.ok).toBe(false)
    expect(writeDenied.checks.find(c => c.name === 'account-root-write')?.detail).toContain('账号根写入失败')

    // B-1：父目录（dshHome/tenantRoot 的父）oi 0700 导致不可穿越 → 独立 detail 指明目录与 mode
    const blocked = runIsolationSelfcheck({
      ...baseDeps(okExec([], {
        touchDenied: cmd => (cmd.startsWith(`touch '${workspaceA}/`) ? { status: 1, stderr: 'touch: Permission denied' } : undefined),
      }), {
        stat: path => (path === tenantRoot ? statLike({ uid: 0, mode: 0o700 }) : statLike()),
      }),
      accounts: bothAccounts.slice(0, 1),
    })
    const blockedDetail = blocked.checks.find(c => c.name === 'account-root-write')?.detail ?? ''
    expect(blockedDetail).toContain('父目录不可穿越')
    expect(blockedDetail).toContain(tenantRoot)
    expect(blockedDetail).toContain('mode=0700')
    expect(blockedDetail).toContain('0711')
  })

  it('landlock-ro-write-deny：EACCES/EPERM 才算拒绝；成功/ENOENT/125/ENOENT spawn 错误均失败', () => {
    const pass = runIsolationSelfcheck({ ...baseDeps(okExec()), accounts: bothAccounts.slice(0, 1) })
    expect(pass.checks.find(c => c.name === 'landlock-ro-write-deny')?.ok).toBe(true)

    const succeeded = runIsolationSelfcheck({
      ...baseDeps(okExec([], {
        touchDenied: cmd => (cmd.includes(WORLD) ? { status: 0 } : undefined),
      })),
      accounts: bothAccounts.slice(0, 1),
    })
    const successCheck = succeeded.checks.find(c => c.name === 'landlock-ro-write-deny')
    expect(successCheck?.ok).toBe(false)
    expect(successCheck?.detail).toContain('未被拒绝')
    expect(successCheck?.detail).toContain('意外成功')

    const enoent = runIsolationSelfcheck({
      ...baseDeps(okExec([], {
        touchDenied: cmd => (cmd.includes(WORLD) ? { status: 1, stderr: 'touch: No such file or directory' } : undefined),
      })),
      accounts: bothAccounts.slice(0, 1),
    })
    const enoentCheck = enoent.checks.find(c => c.name === 'landlock-ro-write-deny')
    expect(enoentCheck?.ok).toBe(false)
    expect(enoentCheck?.detail).toContain('未取得权限拒绝证据')

    const chain125 = runIsolationSelfcheck({
      ...baseDeps(okExec([], {
        touchDenied: cmd => (cmd.includes(WORLD) ? { status: 125, stderr: 'Permission denied' } : undefined),
      })),
      accounts: bothAccounts.slice(0, 1),
    })
    expect(chain125.checks.find(c => c.name === 'landlock-ro-write-deny')?.ok).toBe(false)
    expect(chain125.checks.find(c => c.name === 'landlock-ro-write-deny')?.detail).toContain('降权链路失败')

    const spawnError = runIsolationSelfcheck({
      ...baseDeps(okExec([], {
        touchDenied: cmd => (cmd.includes(WORLD)
          ? { status: null, error: Object.assign(new Error('spawn'), { code: 'ENOENT' }) }
          : undefined),
      })),
      accounts: bothAccounts.slice(0, 1),
    })
    expect(spawnError.checks.find(c => c.name === 'landlock-ro-write-deny')?.ok).toBe(false)
    expect(spawnError.checks.find(c => c.name === 'landlock-ro-write-deny')?.detail).toContain('无法执行降权链路')
    expect(spawnError.checks.find(c => c.name === 'landlock-ro-write-deny')?.detail).toContain('ENOENT')

    const missingWorld = runIsolationSelfcheck({
      ...baseDeps(okExec(), {
        exists: path => path === LAUNCHER || existsSync(path),
      }),
      accounts: bothAccounts.slice(0, 1),
    })
    expect(missingWorld.checks.find(c => c.name === 'landlock-ro-write-deny')?.detail).toContain('world-writable 只读路径不可用')
  })

  it('authenticity：id 非账号 uid（含 0）失败；root 0700 可读/无拒绝证据失败', () => {
    const rootId = runIsolationSelfcheck({
      ...baseDeps(okExec([], { id: () => ({ status: 0, stdout: '0\n' }) })),
      accounts: bothAccounts.slice(0, 1),
    })
    expect(rootId.checks.find(c => c.name === 'authenticity')?.ok).toBe(false)
    expect(rootId.checks.find(c => c.name === 'authenticity')?.detail).toContain('降权不真实')

    const nonNumeric = runIsolationSelfcheck({
      ...baseDeps(okExec([], { id: () => ({ status: 0, stdout: 'root\n' }) })),
      accounts: bothAccounts.slice(0, 1),
    })
    expect(nonNumeric.checks.find(c => c.name === 'authenticity')?.detail).toContain('id -u 检查失败')

    const readable = runIsolationSelfcheck({
      ...baseDeps(okExec([], { cat: () => ({ status: 0, stdout: MARKER }) })),
      accounts: bothAccounts.slice(0, 1),
    })
    const readableCheck = readable.checks.find(c => c.name === 'authenticity')
    expect(readableCheck?.ok).toBe(false)
    expect(readableCheck?.detail).toContain('root 0700 测试目录可读或链路异常')

    const catEnoent = runIsolationSelfcheck({
      ...baseDeps(okExec([], { cat: () => ({ status: 1, stderr: 'cat: No such file or directory' }) })),
      accounts: bothAccounts.slice(0, 1),
    })
    expect(catEnoent.checks.find(c => c.name === 'authenticity')?.ok).toBe(false)
    expect(catEnoent.checks.find(c => c.name === 'authenticity')?.detail).toContain('未取得权限拒绝证据')

    const chainFail = runIsolationSelfcheck({
      ...baseDeps(okExec([], { cat: () => ({ status: 127, stderr: 'Permission denied' }) })),
      accounts: bothAccounts.slice(0, 1),
    })
    expect(chainFail.checks.find(c => c.name === 'authenticity')?.ok).toBe(false)
    expect(chainFail.checks.find(c => c.name === 'authenticity')?.detail).toContain('降权链路失败')
  })

  it('cross-account：B 目录缺失/读取放行/写入放行均失败；仅一个账号 skipped 且不失败', () => {
    const missing = runIsolationSelfcheck({
      ...baseDeps(okExec(), {
        exists: path => path === LAUNCHER || path === WORLD || (path !== workspaceB && existsSync(path)),
      }),
      accounts: bothAccounts,
    })
    expect(missing.ok).toBe(false)
    expect(missing.checks.find(c => c.name === 'cross-account')?.detail).toContain('账号 B 工作区目录缺失')

    const readOpen = runIsolationSelfcheck({
      ...baseDeps(okExec([], { ls: () => ({ status: 0, stdout: 'secret.txt' }) })),
      accounts: bothAccounts,
    })
    expect(readOpen.ok).toBe(false)
    expect(readOpen.checks.find(c => c.name === 'cross-account')?.detail).toContain('跨账号读取未被拒绝')

    const writeOpen = runIsolationSelfcheck({
      ...baseDeps(okExec([], {
        touchDenied: cmd => (cmd.includes(workspaceB) ? { status: 0 } : undefined),
      })),
      accounts: bothAccounts,
    })
    expect(writeOpen.ok).toBe(false)
    expect(writeOpen.checks.find(c => c.name === 'cross-account')?.detail).toContain('跨账号写入未被拒绝')

    const single = runIsolationSelfcheck({
      ...baseDeps(okExec()),
      accounts: bothAccounts.slice(0, 1),
    })
    const cross = single.checks.find(c => c.name === 'cross-account')
    expect(cross).toMatchObject({ ok: true, skipped: true })
    expect(single.ok).toBe(true)
  })

  it('账号名/路径越界被过滤或拒绝（. / .. / .tmp / 非默认根）', () => {
    const result = runIsolationSelfcheck({
      ...baseDeps(okExec()),
      accounts: [{ account: '..', uid: 501, gid: 501, root: workspaceA }],
      lookup: () => undefined,
      exec: (file, args) => (file === 'useradd'
        ? { status: 1, stderr: 'useradd failed' }
        : okExec()(file, args)),
    })
    // 非法账号被过滤 → 进入专用自检账号分支（lookup 无结果 → useradd 失败）
    expect(result.checks.find(c => c.name === 'drop-privileges')?.detail).toContain('专用自检账号创建失败')

    const mismatch = runIsolationSelfcheck({
      ...baseDeps(okExec()),
      accounts: [{ account: 'alice', uid: 501, gid: 501, root: workspaceB }],
    })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.checks.find(c => c.name === 'drop-privileges')?.detail).toContain('工作区路径越界或账号名非法')
  })

  it('显式 launcher 缺失不回退上游、不执行探针；ETERNA_LANDLOCK_LAUNCHER 生效', () => {
    const calls: ExecCall[] = []
    const missing = runIsolationSelfcheck({
      ...baseDeps(okExec(calls), {
        exists: path => path === WORLD || existsSync(path),
      }),
      accounts: bothAccounts.slice(0, 1),
    })
    expect(missing.ok).toBe(false)
    expect(missing.checks.find(c => c.name === 'drop-privileges')?.detail).toContain('landlock 启动器缺失')
    expect(missing.checks.find(c => c.name === 'account-root-write')?.detail).toContain('landlock 启动器缺失')
    expect(missing.checks.find(c => c.name === 'authenticity')?.detail).toContain('landlock 启动器缺失')
    expect(calls).toHaveLength(0)

    const customCalls: ExecCall[] = []
    const custom = runIsolationSelfcheck({
      ...baseDeps(okExec(customCalls), {
        env: { ETERNA_LANDLOCK_LAUNCHER: '/custom/landlock-run' },
        exists: path => path === '/custom/landlock-run' || path === WORLD || existsSync(path),
        resolveUpstreamLauncher: () => {
          throw new Error('不应回退上游')
        },
      }),
      launcher: undefined,
      accounts: bothAccounts.slice(0, 1),
    })
    expect(custom.ok).toBe(true)
    expect(customCalls[0]?.args[4]).toBe('/custom/landlock-run')
    expect(custom.warnings).toEqual([])
  })

  it('默认 launcher 缺失时回退上游 launcherPath 并记 warning（m-11）', () => {
    const calls: ExecCall[] = []
    const callsToUpstream: string[] = []
    const result = runIsolationSelfcheck({
      ...baseDeps(okExec(calls), {
        env: {},
        exists: path => path === '/upstream/node-addon/bin/landlock-run' || path === WORLD || existsSync(path),
        resolveUpstreamLauncher: () => {
          callsToUpstream.push('called')
          return '/upstream/node-addon/bin/landlock-run'
        },
      }),
      launcher: undefined,
      accounts: bothAccounts.slice(0, 1),
    })
    expect(result.ok).toBe(true)
    expect(callsToUpstream).toEqual(['called'])
    expect(result.warnings.join('\n')).toContain('回退上游 launcherPath')
    expect(calls[0]?.args[4]).toBe('/upstream/node-addon/bin/landlock-run')

    // 显式 env 指定缺失路径 → 不回退
    const explicitMissing = runIsolationSelfcheck({
      ...baseDeps(okExec([]), {
        env: { ETERNA_LANDLOCK_LAUNCHER: '/missing/explicit' },
        exists: path => path === '/upstream/x' || path === WORLD || existsSync(path),
        resolveUpstreamLauncher: () => '/upstream/x',
      }),
      launcher: undefined,
      accounts: bothAccounts.slice(0, 1),
    })
    expect(explicitMissing.ok).toBe(false)
    expect(explicitMissing.checks.find(c => c.name === 'drop-privileges')?.detail).toContain('/missing/explicit')
  })

  it('无账号时创建专用自检账号与随机工作区，结束后 userdel + 清理目录', () => {
    const calls: ExecCall[] = []
    let userCreated = false
    const result = runIsolationSelfcheck({
      ...baseDeps((file, args) => {
        if (file === 'useradd') {
          calls.push({ file, args })
          userCreated = true
          return { status: 0 }
        }
        if (file === 'userdel') {
          calls.push({ file, args })
          return { status: 0 }
        }
        return okExec(calls)(file, args)
      }, {
        lookup: (name: string) => (name === 'eterna-selfcheck' && userCreated ? { uid: 501, gid: 501 } : undefined),
      }),
    })
    expect(result.ok).toBe(true)
    expect(result.checks.find(c => c.name === 'cross-account')).toMatchObject({ ok: true, skipped: true })
    expect(calls.some(c => c.file === 'useradd' && c.args.join(' ') === '-r -M -s /bin/sh eterna-selfcheck')).toBe(true)
    expect(calls.some(c => c.file === 'userdel' && c.args.join(' ') === 'eterna-selfcheck')).toBe(true)
    expect(readdirSync(tenantRoot).filter(name => name.startsWith('.selfcheck-ws-'))).toEqual([])
  })

  it('m-1：专用自检账号已存在时直接复用（不 useradd、不 userdel）；userdel 失败记 warning', () => {
    const calls: ExecCall[] = []
    const reused = runIsolationSelfcheck({
      tenantRoot,
      dshHome: dir,
      launcher: LAUNCHER,
      protectedDir,
      worldWritablePath: WORLD,
      exists: path => path === LAUNCHER || path === WORLD || existsSync(path),
      chown: () => {},
      stat: () => statLike(),
      lstat: () => statLike(),
      lookup: () => ({ uid: 501, gid: 501 }),
      exec: okExec(calls),
    })
    expect(reused.ok).toBe(true)
    expect(calls.some(c => c.file === 'useradd')).toBe(false)
    expect(calls.some(c => c.file === 'userdel')).toBe(false)

    const warn: string[] = []
    let created = false
    const delFail = runIsolationSelfcheck({
      tenantRoot,
      dshHome: dir,
      launcher: LAUNCHER,
      protectedDir,
      worldWritablePath: WORLD,
      exists: path => path === LAUNCHER || path === WORLD || existsSync(path),
      chown: () => {},
      stat: () => statLike(),
      lstat: () => statLike(),
      warn: (message) => { warn.push(message) },
      lookup: name => (name === 'eterna-selfcheck' && created ? { uid: 501, gid: 501 } : undefined),
      exec: (file, args) => {
        if (file === 'useradd') { created = true; return { status: 0 } }
        if (file === 'userdel') return { status: 1, stderr: 'userdel: busy' }
        return okExec()(file, args)
      },
    })
    expect(delFail.ok).toBe(true)
    expect(warn.join('\n')).toContain('userdel eterna-selfcheck 失败')
  })

  it('无账号且专用自检账号创建失败：检查失败并给出原因；useradd 回退路径不再使用', () => {
    const result = runIsolationSelfcheck({
      tenantRoot,
      dshHome: dir,
      launcher: LAUNCHER,
      protectedDir,
      worldWritablePath: WORLD,
      exists: path => path === LAUNCHER || path === WORLD || existsSync(path),
      exec: () => ({ status: 1, stderr: 'useradd failed' }),
    })
    expect(result.ok).toBe(false)
    expect(result.degraded).toBe(true)
    expect(result.checks.find(c => c.name === 'drop-privileges')?.detail).toContain('专用自检账号创建失败')
    expect(result.checks.find(c => c.name === 'authenticity')?.detail).toContain('专用自检账号创建失败')
  })

  it('warnings 透传（脚本/entrypoint 汇总告警）', () => {
    const result = runIsolationSelfcheck({
      ...baseDeps(okExec()),
      accounts: bothAccounts.slice(0, 1),
      warnings: ['前置告警'],
    })
    expect(result.warnings).toContain('前置告警')
  })
})

describe('prepareSelfcheckPrerequisites（B-1 preflight）', () => {
  it('缺失目录以 0711 创建并 chmod 0711；已存在只 chmod 0711', () => {
    const created: Array<{ path: string; mode: number }> = []
    const chmods: Array<{ path: string; mode: number }> = []
    const existing = new Set<string>()
    prepareSelfcheckPrerequisites({
      dshHome: '/data/dsh-home',
      tenantRoot: '/data/tenant',
      exists: path => existing.has(path),
      mkdir: (path, mode) => { created.push({ path, mode }); existing.add(path) },
      chmod: (path, mode) => { chmods.push({ path, mode }) },
    })
    expect(created).toEqual([
      { path: '/data/dsh-home', mode: 0o711 },
      { path: '/data/tenant', mode: 0o711 },
    ])
    expect(chmods).toEqual([
      { path: '/data/dsh-home', mode: 0o711 },
      { path: '/data/tenant', mode: 0o711 },
    ])

    const chmods2: Array<{ path: string; mode: number }> = []
    prepareSelfcheckPrerequisites({
      dshHome: '/data/dsh-home',
      tenantRoot: '/data/tenant',
      exists: () => true,
      mkdir: () => { throw new Error('不应 mkdir') },
      chmod: (path, mode) => { chmods2.push({ path, mode }) },
    })
    expect(chmods2.map(c => c.mode)).toEqual([0o711, 0o711])
  })
})
