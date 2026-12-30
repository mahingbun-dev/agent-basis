/**
 * 隔离基线启动自检（开发 84 §2.1 / 设计 83 §4.5）：DI 注入 exec，无 root/容器依赖。
 * 断言三项检查判定、专用自检账号分支、探针清理与降级标志。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runIsolationSelfcheck, type IsolationSelfcheckDeps } from '../src/isolation-selfcheck.ts'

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

function commandKind(command: string): 'id' | 'ls' | 'cat' | 'probe' {
  if (command === 'id -u') return 'id'
  if (command.startsWith('ls -A ')) return 'ls'
  if (command.startsWith('cat ')) return 'cat'
  return 'probe'
}

describe('runIsolationSelfcheck', () => {
  let dir: string
  let tenantRoot: string
  let workspaceA: string
  let workspaceB: string
  let protectedDir: string
  let pid: number

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-selfcheck-'))
    tenantRoot = join(dir, 'workspaces')
    workspaceA = join(tenantRoot, 'alice')
    workspaceB = join(tenantRoot, 'bob')
    mkdirSync(workspaceA, { recursive: true })
    mkdirSync(workspaceB, { recursive: true })
    protectedDir = join(dir, 'protected-root-0700')
    mkdirSync(protectedDir, { recursive: true })
    writeFileSync(join(protectedDir, 'probe'), 'eterna-selfcheck')
    pid = 4242
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function baseDeps(exec: (file: string, args: string[]) => FakeResult): IsolationSelfcheckDeps {
    return {
      tenantRoot,
      dshHome: dir,
      launcher: '/fake/landlock-run',
      protectedDir,
      pid,
      exists: (path: string): boolean => path === '/fake/landlock-run' || existsSync(path),
      chown: (): void => {},
      exec,
    }
  }

  it('三项全过：降权探针成功、id -u 非 root 且 0700 目录被拒、跨账号被拒', () => {
    const calls: ExecCall[] = []
    const deps = baseDeps((file, args): FakeResult => {
      calls.push({ file, args })
      const kind = commandKind(COMMAND_OF(args))
      if (kind === 'id') return { status: 0, stdout: '501\n' }
      if (kind === 'ls') return { status: 2, stderr: 'Permission denied' }
      if (kind === 'cat') return { status: 1, stderr: 'Permission denied' }
      return { status: 0, stdout: 'eterna-selfcheck' }
    })
    const result = runIsolationSelfcheck({
      ...deps,
      accounts: [
        { account: 'alice', uid: 501, gid: 501, root: workspaceA },
        { account: 'bob', uid: 502, gid: 502, root: workspaceB },
      ],
    })
    expect(result.ok).toBe(true)
    expect(result.degraded).toBe(false)
    expect(result.checks.map(c => [c.name, c.ok, c.skipped ?? false])).toEqual([
      ['drop-privileges', true, false],
      ['authenticity', true, false],
      ['cross-account', true, false],
    ])
    // 链路 argv 顺序：setpriv --reuid --regid --clear-groups -- launcher --ro / --rw /dev/null --rw /tmp --rw <WS> -- /bin/sh -c cmd
    const chain = calls.find(c => COMMAND_OF(c.args) === 'id -u')
    expect(chain?.file).toBe('setpriv')
    expect(chain?.args.slice(0, 4)).toEqual(['--reuid=501', '--regid=501', '--clear-groups', '--'])
    expect(chain?.args.slice(4, 14)).toEqual([
      '/fake/landlock-run', '--ro', '/', '--rw', '/dev/null', '--rw', '/tmp', '--rw', workspaceA, '--',
    ])
    expect(chain?.args.slice(14)).toEqual(['/bin/sh', '-c', 'id -u'])
    // 探针目录被清理
    expect(existsSync(join(workspaceA, `.selfcheck-${String(pid)}`))).toBe(false)
  })

  it('降权探针失败（退出码非 0）→ ok=false / degraded=true', () => {
    const result = runIsolationSelfcheck({
      ...baseDeps(() => ({ status: 1, stderr: 'landlock denied' })),
      accounts: [{ account: 'alice', uid: 501, gid: 501, root: workspaceA }],
    })
    expect(result.ok).toBe(false)
    expect(result.degraded).toBe(true)
    const drop = result.checks.find(c => c.name === 'drop-privileges')
    expect(drop?.ok).toBe(false)
    expect(drop?.detail).toContain('退出码 1')
  })

  it('降权探针输出缺少 marker 也判定失败', () => {
    const result = runIsolationSelfcheck({
      ...baseDeps((_file, args) => {
        const kind = commandKind(COMMAND_OF(args))
        if (kind === 'id') return { status: 0, stdout: '501' }
        if (kind === 'cat') return { status: 1 }
        return { status: 0, stdout: '' }
      }),
      accounts: [{ account: 'alice', uid: 501, gid: 501, root: workspaceA }],
    })
    expect(result.checks.find(c => c.name === 'drop-privileges')?.ok).toBe(false)
    expect(result.checks.find(c => c.name === 'drop-privileges')?.detail).toContain('输出不符合预期')
  })

  it('降权真实性失败：id -u 返回 0（未真实降权）', () => {
    const result = runIsolationSelfcheck({
      ...baseDeps((_file, args) => {
        const kind = commandKind(COMMAND_OF(args))
        if (kind === 'id') return { status: 0, stdout: '0' }
        if (kind === 'cat') return { status: 1 }
        return { status: 0, stdout: 'eterna-selfcheck' }
      }),
      accounts: [{ account: 'alice', uid: 501, gid: 501, root: workspaceA }],
    })
    expect(result.ok).toBe(false)
    const auth = result.checks.find(c => c.name === 'authenticity')
    expect(auth?.ok).toBe(false)
    expect(auth?.detail).toContain('降权不真实')
  })

  it('降权真实性失败：root 0700 测试目录可读（越权）', () => {
    const result = runIsolationSelfcheck({
      ...baseDeps((_file, args) => {
        const kind = commandKind(COMMAND_OF(args))
        if (kind === 'id') return { status: 0, stdout: '501' }
        if (kind === 'cat') return { status: 0, stdout: 'eterna-selfcheck' }
        return { status: 0, stdout: 'eterna-selfcheck' }
      }),
      accounts: [{ account: 'alice', uid: 501, gid: 501, root: workspaceA }],
    })
    expect(result.ok).toBe(false)
    const auth = result.checks.find(c => c.name === 'authenticity')
    expect(auth?.ok).toBe(false)
    expect(auth?.detail).toContain('root 0700 测试目录可读')
  })

  it('跨账号检查：B 目录缺失判失败；仅一个账号标 skipped 且不失败', () => {
    const missing = runIsolationSelfcheck({
      ...baseDeps((_file, args) => {
        const kind = commandKind(COMMAND_OF(args))
        if (kind === 'id') return { status: 0, stdout: '501' }
        if (kind === 'cat') return { status: 1 }
        return { status: 0, stdout: 'eterna-selfcheck' }
      }),
      accounts: [
        { account: 'alice', uid: 501, gid: 501, root: workspaceA },
        { account: 'bob', uid: 502, gid: 502, root: join(tenantRoot, 'ghost') },
      ],
    })
    expect(missing.ok).toBe(false)
    expect(missing.checks.find(c => c.name === 'cross-account')?.ok).toBe(false)
    expect(missing.checks.find(c => c.name === 'cross-account')?.detail).toContain('目录缺失')

    const single = runIsolationSelfcheck({
      ...baseDeps((_file, args) => {
        const kind = commandKind(COMMAND_OF(args))
        if (kind === 'id') return { status: 0, stdout: '501' }
        if (kind === 'cat') return { status: 1 }
        return { status: 0, stdout: 'eterna-selfcheck' }
      }),
      accounts: [{ account: 'alice', uid: 501, gid: 501, root: workspaceA }],
    })
    const cross = single.checks.find(c => c.name === 'cross-account')
    expect(cross).toMatchObject({ ok: true, skipped: true })
    expect(single.ok).toBe(true)
  })

  it('跨账号检查：A 能列出 B 目录即失败', () => {
    const result = runIsolationSelfcheck({
      ...baseDeps((_file, args) => {
        const kind = commandKind(COMMAND_OF(args))
        if (kind === 'id') return { status: 0, stdout: '501' }
        if (kind === 'ls') return { status: 0, stdout: 'secret.txt' }
        if (kind === 'cat') return { status: 1 }
        return { status: 0, stdout: 'eterna-selfcheck' }
      }),
      accounts: [
        { account: 'alice', uid: 501, gid: 501, root: workspaceA },
        { account: 'bob', uid: 502, gid: 502, root: workspaceB },
      ],
    })
    expect(result.ok).toBe(false)
    expect(result.checks.find(c => c.name === 'cross-account')?.detail).toContain('跨账号读取未被拒绝')
  })

  it('landlock 启动器缺失：检查 1/2 失败（不跳过）且不执行探针', () => {
    const calls: string[] = []
    const result = runIsolationSelfcheck({
      tenantRoot,
      dshHome: dir,
      launcher: '/fake/landlock-run',
      protectedDir,
      pid,
      exists: () => false,
      exec: (file) => {
        calls.push(file)
        return { status: 0 }
      },
      accounts: [{ account: 'alice', uid: 501, gid: 501, root: workspaceA }],
    })
    expect(result.ok).toBe(false)
    expect(result.checks.find(c => c.name === 'drop-privileges')?.detail).toContain('启动器缺失')
    expect(result.checks.find(c => c.name === 'authenticity')?.detail).toContain('启动器缺失')
    expect(calls).toHaveLength(0)
    expect(existsSync(join(workspaceA, `.selfcheck-${String(pid)}`))).toBe(false)
  })

  it('无账号时创建专用自检账号与临时工作区，结束后 userdel + 清理目录', () => {
    const calls: ExecCall[] = []
    const result = runIsolationSelfcheck({
      tenantRoot,
      dshHome: dir,
      launcher: '/fake/landlock-run',
      protectedDir,
      pid,
      exists: (path: string): boolean => path === '/fake/landlock-run' || existsSync(path),
      chown: (): void => {},
      lookup: (name: string) => (name === 'eterna-selfcheck' ? { uid: 501, gid: 501 } : undefined),
      exec: (file, args): FakeResult => {
        calls.push({ file, args })
        if (file === 'useradd' || file === 'userdel') return { status: 0 }
        const kind = commandKind(COMMAND_OF(args))
        if (kind === 'id') return { status: 0, stdout: '501' }
        if (kind === 'cat') return { status: 1 }
        return { status: 0, stdout: 'eterna-selfcheck' }
      },
    })
    expect(result.ok).toBe(true)
    expect(result.checks.find(c => c.name === 'cross-account')).toMatchObject({ ok: true, skipped: true })
    expect(calls.some(c => c.file === 'useradd' && c.args.join(' ') === '-r -M -s /bin/sh eterna-selfcheck')).toBe(true)
    expect(calls.some(c => c.file === 'userdel' && c.args.join(' ') === 'eterna-selfcheck')).toBe(true)
    expect(existsSync(join(tenantRoot, `.selfcheck-ws-${String(pid)}`))).toBe(false)
  })

  it('无账号且专用自检账号创建失败：检查失败并给出原因', () => {
    const result = runIsolationSelfcheck({
      tenantRoot,
      dshHome: dir,
      launcher: '/fake/landlock-run',
      pid,
      exists: () => true,
      exec: () => ({ status: 1, stderr: 'useradd failed' }),
    })
    expect(result.ok).toBe(false)
    expect(result.degraded).toBe(true)
    expect(result.checks.find(c => c.name === 'drop-privileges')?.detail).toContain('专用自检账号创建失败')
    expect(result.checks.find(c => c.name === 'authenticity')?.detail).toContain('专用自检账号创建失败')
  })
})
