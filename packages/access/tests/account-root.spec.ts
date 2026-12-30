import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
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
})
