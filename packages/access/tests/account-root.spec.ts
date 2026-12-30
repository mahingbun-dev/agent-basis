import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { validatedUserRoot, WorkspaceRootError } from '../src/account-root.ts'

describe('validatedUserRoot(A3/B-1 统一账号工作区根校验)', () => {
  let root = ''
  let tenantRoot = ''

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'eterna-validated-root-'))
    tenantRoot = join(root, 'workspaces')
    mkdirSync(tenantRoot, { recursive: true })
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('合法账号:返回 <tenantRoot>/<account> 且不创建目录(纯校验)', () => {
    for (const account of ['Mr.Ma', 'a.b-c_1']) {
      expect(validatedUserRoot(tenantRoot, account)).toBe(join(resolve(tenantRoot), account))
      expect(() => validatedUserRoot(tenantRoot, account)).not.toThrow()
    }
  })

  it('非法账号(.. / _x / .x / -x / 路径穿越)一律抛 WorkspaceRootError 且不建目录', () => {
    for (const account of ['..', '.', '_x', '.x', '-x', '../../etc', 'a/../b', '', 'a'.repeat(33)]) {
      expect(() => validatedUserRoot(tenantRoot, account), account).toThrow(WorkspaceRootError)
    }
    expect(() => validatedUserRoot(tenantRoot, '..')).toThrow(/账号不符合规范白名单/)
  })

  it('符号链接逃逸:tenantRoot 内指向外部的链接解析后越界拒绝', () => {
    const outside = join(root, 'outside')
    mkdirSync(outside, { recursive: true })
    mkdirSync(tenantRoot, { recursive: true })
    // 创建链接作为账号目录,resolve 后 withinRoot(realpath) 必须拒绝
    symlinkSync(outside, join(tenantRoot, 'evil'))
    expect(() => validatedUserRoot(tenantRoot, 'evil')).toThrow(WorkspaceRootError)
  })

  it('M-4/m-10:账号根是同级兄弟符号链接(bob -> alice)也必须拒绝', () => {
    mkdirSync(join(tenantRoot, 'alice'))
    symlinkSync(join(tenantRoot, 'alice'), join(tenantRoot, 'bob'))
    expect(() => validatedUserRoot(tenantRoot, 'bob')).toThrow(WorkspaceRootError)
    expect(() => validatedUserRoot(tenantRoot, 'bob')).toThrow(/不是真实目录/)
    // 指向自身根内其它目录的符号链接同样不是真实账号根
    symlinkSync(join(tenantRoot, 'alice'), join(tenantRoot, 'carol'))
    expect(() => validatedUserRoot(tenantRoot, 'carol')).toThrow(/不是真实目录/)
    // 真实目录正常返回;普通文件不是目录拒绝
    expect(validatedUserRoot(tenantRoot, 'alice')).toBe(join(resolve(tenantRoot), 'alice'))
    writeFileSync(join(tenantRoot, 'notdir'), 'x')
    expect(() => validatedUserRoot(tenantRoot, 'notdir')).toThrow(/不是真实目录/)
  })

  it('m-C:大小写不敏感文件系统(macOS APFS)上 alice/ALICE 别名必须拒绝', () => {
    mkdirSync(join(tenantRoot, 'alice'))
    expect(validatedUserRoot(tenantRoot, 'alice')).toBe(join(resolve(tenantRoot), 'alice'))
    // Linux ext4 等大小写敏感文件系统上 ALICE 是独立路径(不存在→放行),
    // 仅在文件系统实际把 ALICE 解析到既有 alice 目录时断言拒绝。
    if (!existsSync(join(tenantRoot, 'ALICE'))) return
    expect(() => validatedUserRoot(tenantRoot, 'ALICE')).toThrow(WorkspaceRootError)
    expect(() => validatedUserRoot(tenantRoot, 'Alice')).toThrow(/账号根真实路径不一致/)
  })
})
