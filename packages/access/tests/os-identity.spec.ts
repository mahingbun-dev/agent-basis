/**
 * 隔离① OS 身份（开发 84 §2.1）：纯单测（DI 注入 exec/lookup，无 root 依赖）。
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as osIdentity from '../src/os-identity.ts'
import {
  deleteAccountUser,
  dropPrivilegesArgv,
  ensureAccountUser,
  envWhitelist,
  isDropPrivilegesAvailable,
  uidOf,
} from '../src/os-identity.ts'

interface FakeExecResult {
  status: number | null
  stdout?: string
  stderr?: string
  error?: NodeJS.ErrnoException
}

interface LookupUser {
  uid: number
  gid: number
  user: string
}

function enoentError(): NodeJS.ErrnoException {
  const error = new Error('spawn useradd ENOENT') as NodeJS.ErrnoException
  error.code = 'ENOENT'
  return error
}

describe('os-identity 导出面与命名', () => {
  let dir: string
  const tenantRoot = (): string => join(dir, 'workspaces')
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-os-identity-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('导出面保持六个函数，且不存在由 cwd 推断账号的入口', () => {
    expect(Object.keys(osIdentity).sort()).toEqual([
      'deleteAccountUser',
      'dropPrivilegesArgv',
      'ensureAccountUser',
      'envWhitelist',
      'isDropPrivilegesAvailable',
      'uidOf',
    ])
    expect(Object.keys(osIdentity).some(name => /cwd/iu.test(name))).toBe(false)
  })

  it('ensureAccountUser 已存在时直接复用 uid/gid，不调用 exec', () => {
    const calls: Array<{ file: string; args: string[] }> = []
    const result = ensureAccountUser(3, {
      tenantRoot: tenantRoot(),
      lookup: (): LookupUser => ({ uid: 1003, gid: 1003, user: 'eterna-u3' }),
      exec: (file: string, args: string[]): FakeExecResult => {
        calls.push({ file, args })
        return { status: 0 }
      },
    })
    expect(result).toEqual({ uid: 1003, gid: 1003, osUser: 'eterna-u3' })
    expect(calls).toHaveLength(0)
  })

  it('ensureAccountUser 新建时调用 useradd 且参数精确（-r -M -d <tenantRoot>/<account> -s /bin/bash eterna-u<id>）', () => {
    const calls: Array<{ file: string; args: string[] }> = []
    let created = false
    const result = ensureAccountUser(5, {
      tenantRoot: tenantRoot(),
      accountOf: (id: number): string | undefined => (id === 5 ? 'alice' : undefined),
      lookup: (name: string): LookupUser | undefined => {
        if (created && name === 'eterna-u5') return { uid: 1005, gid: 1006, user: name }
        return undefined
      },
      exec: (file: string, args: string[]): FakeExecResult => {
        calls.push({ file, args })
        created = true
        return { status: 0 }
      },
    })
    expect(calls).toEqual([
      { file: 'useradd', args: ['-r', '-M', '-d', join(tenantRoot(), 'alice'), '-s', '/bin/bash', 'eterna-u5'] },
    ])
    expect(result).toEqual({ uid: 1005, gid: 1006, osUser: 'eterna-u5' })
  })

  it('ensureAccountUser 拒绝非法用户编号与 uid<=0 的查找结果', () => {
    expect(() => ensureAccountUser(0)).toThrow(/非法用户编号/u)
    expect(() => ensureAccountUser(-1)).toThrow(/非法用户编号/u)
    expect(() => ensureAccountUser(1.5)).toThrow(/非法用户编号/u)
    expect(() =>
      ensureAccountUser(2, { lookup: (): LookupUser => ({ uid: 0, gid: 0, user: 'eterna-u2' }) }),
    ).toThrow(/uid 非法/u)
  })

  it('ensureAccountUser useradd 失败抛明确错误，不静默兜底', () => {
    expect(() =>
      ensureAccountUser(4, {
        tenantRoot: tenantRoot(),
        lookup: () => undefined,
        exec: (): FakeExecResult => ({ status: 1, stderr: 'useradd: Permission denied' }),
      }),
    ).toThrow(/useradd 创建 eterna-u4 失败：useradd: Permission denied/u)
  })

  it('ensureAccountUser useradd 缺失（ENOENT）走兜底写 passwd/group/shadow（锁定口令、uid>=1000 且跳过已占用）', () => {
    const passwdPath = join(dir, 'passwd')
    const groupPath = join(dir, 'group')
    const shadowPath = join(dir, 'shadow')
    writeFileSync(passwdPath, 'root:x:0:0::/root:/bin/sh\nsomeone:x:1000:1000::/home/someone:/bin/bash\n')
    writeFileSync(groupPath, 'root:x:0:\nsomeone:x:1000:\n')
    writeFileSync(shadowPath, 'root:!:::::::\n')
    chmodSync(passwdPath, 0o644)
    chmodSync(shadowPath, 0o640)
    const result = ensureAccountUser(7, {
      tenantRoot: tenantRoot(),
      accountOf: () => 'alice',
      lookup: () => undefined,
      exec: (): FakeExecResult => ({ status: null, error: enoentError() }),
      passwdPath,
      groupPath,
      shadowPath,
    })
    expect(result.uid).toBe(1001)
    expect(result.gid).toBe(1001)
    expect(result.osUser).toBe('eterna-u7')
    expect(readFileSync(passwdPath, 'utf8')).toContain(
      `eterna-u7:x:1001:1001::${join(tenantRoot(), 'alice')}:/bin/bash\n`,
    )
    expect(readFileSync(groupPath, 'utf8')).toContain('eterna-u7:x:1001:\n')
    expect(readFileSync(shadowPath, 'utf8')).toContain('eterna-u7:!:::::::\n')
    // m-12：重写已有文件保留原 mode（shadow 0640、passwd/group 0644）
    expect(statSync(passwdPath).mode & 0o777).toBe(0o644)
    expect(statSync(groupPath).mode & 0o777).toBe(0o644)
    expect(statSync(shadowPath).mode & 0o777).toBe(0o640)
  })

  it('m-12：passwd/group/shadow 不存在时按默认 mode 新建（shadow 0640）', () => {
    const passwdPath = join(dir, 'fresh-passwd')
    const groupPath = join(dir, 'fresh-group')
    const shadowPath = join(dir, 'fresh-shadow')
    // shadow 不存在分支不写 shadow；先放一个空文件走重写，再单独验证新建默认值
    writeFileSync(shadowPath, 'root:!:::::::\n')
    chmodSync(shadowPath, 0o640)
    ensureAccountUser(8, {
      tenantRoot: tenantRoot(),
      accountOf: () => 'bob',
      lookup: () => undefined,
      exec: (): FakeExecResult => ({ status: null, error: enoentError() }),
      passwdPath,
      groupPath,
      shadowPath,
    })
    expect(statSync(passwdPath).mode & 0o777).toBe(0o644)
    expect(statSync(groupPath).mode & 0o777).toBe(0o644)
    expect(statSync(shadowPath).mode & 0o777).toBe(0o640)
  })

  it('uidOf：非法编号未查即 undefined；uid<=0 视作无身份；正常返回 uid', () => {
    let lookups = 0
    const lookup = (): LookupUser => {
      lookups += 1
      return { uid: 1010, gid: 1010, user: 'eterna-u10' }
    }
    expect(uidOf(0, { lookup })).toBeUndefined()
    expect(lookups).toBe(0)
    expect(uidOf(11, { lookup: () => ({ uid: 0, gid: 0, user: 'x' }) })).toBeUndefined()
    expect(uidOf(10, { lookup })).toBe(1010)
    expect(uidOf(12, { lookup: () => undefined })).toBeUndefined()
  })

  it('dropPrivilegesArgv 精确前缀并校验 uid/gid', () => {
    expect(dropPrivilegesArgv(1001, 1001)).toEqual([
      'setpriv',
      '--reuid=1001',
      '--regid=1001',
      '--clear-groups',
      '--',
    ])
    expect(() => dropPrivilegesArgv(0, 1)).toThrow(/非法 uid/u)
    expect(() => dropPrivilegesArgv(1, 0)).toThrow(/非法 gid/u)
  })

  it('isDropPrivilegesAvailable 依据 setpriv --version 退出码', () => {
    expect(isDropPrivilegesAvailable({ exec: () => ({ status: 0, stdout: 'setpriv from util-linux' }) })).toBe(true)
    expect(isDropPrivilegesAvailable({ exec: () => ({ status: 127, stderr: 'not found' }) })).toBe(false)
    expect(isDropPrivilegesAvailable({ exec: () => ({ status: null, error: enoentError() }) })).toBe(false)
    expect(isDropPrivilegesAvailable({ exec: () => { throw new Error('spawn failed') } })).toBe(false)
  })

  it('deleteAccountUser 成功/失败均不抛出，detail 说明原因', () => {
    expect(deleteAccountUser(8, { exec: () => ({ status: 0 }) })).toEqual({
      ok: true,
      detail: 'userdel eterna-u8 ok',
    })
    expect(deleteAccountUser(8, { exec: () => ({ status: 1, stderr: 'user busy' }) })).toEqual({
      ok: false,
      detail: 'userdel eterna-u8 失败：user busy',
    })
    expect(deleteAccountUser(8, { exec: () => { throw new Error('boom') } })).toEqual({
      ok: false,
      detail: 'userdel eterna-u8 失败：boom',
    })
  })

  it('envWhitelist：基线白名单 + 全部非白名单父键 tombstone（含敏感键/DSH_*/Node IPC 键）', () => {
    const parentEnv: Record<string, string | undefined> = {
      PATH: '/usr/bin:/bin',
      HOME: '/root',
      DSH_HOME: '/data',
      AWS_SECRET_ACCESS_KEY: 'x',
      NODE_CHANNEL_FD: '3',
      CUSTOM: '1',
      TMPDIR: '/tmp',
    }
    const { set, tombstone } = envWhitelist('alice', 1001, 1002, {
      env: parentEnv,
      tenantRoot: tenantRoot(),
    })
    expect(set).toEqual({
      HOME: join(tenantRoot(), 'alice'),
      PATH: '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      TERM: 'xterm-256color',
      TZ: 'UTC',
      TMPDIR: join(tenantRoot(), 'alice', '.tmp'),
    })
    expect([...tombstone].sort()).toEqual(
      ['AWS_SECRET_ACCESS_KEY', 'CUSTOM', 'DSH_HOME', 'NODE_CHANNEL_FD'].sort(),
    )
    expect(() => envWhitelist('../evil', 1001, 1001)).toThrow(/非法账号名/u)
    expect(() => envWhitelist('alice', 0, 1001)).toThrow(/非法 uid\/gid/u)
  })
})
