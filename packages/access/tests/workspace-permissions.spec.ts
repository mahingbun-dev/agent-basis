/**
 * P0-1 工作区权限/属主归一（开发 84 §2.4）：路径门禁、模式规则、符号链接跳过、
 * 降级 no-op、`isInsideTenantWorkdir` 原始 `..` 拒绝。
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  isInsideTenantWorkdir,
  normalizeWorkspaceEntry,
  normalizeWorkspaceTree,
} from '../src/workspace-permissions.ts'

const modeOf = (path: string): number => lstatSync(path).mode & 0o777

describe('P0-1 workspace-permissions', () => {
  let dir: string
  let tenantRoot: string
  let accountRoot: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-ws-perms-'))
    tenantRoot = join(dir, 'workspaces')
    accountRoot = join(tenantRoot, 'alice')
    mkdirSync(accountRoot, { recursive: true })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('isInsideTenantWorkdir：账号目录内/根合法；根外/相对/原始 .. /非法账号名拒绝', () => {
    expect(isInsideTenantWorkdir(join(tenantRoot, 'alice', 'sub', 'a.txt'), tenantRoot)).toBe(true)
    expect(isInsideTenantWorkdir(join(tenantRoot, 'alice'), tenantRoot)).toBe(true)
    expect(isInsideTenantWorkdir(tenantRoot, tenantRoot)).toBe(false)
    expect(isInsideTenantWorkdir(`${tenantRoot}/alice/../bob/x`, tenantRoot)).toBe(false)
    expect(isInsideTenantWorkdir(join(tenantRoot, 'bob', 'x'), tenantRoot)).toBe(true)
    expect(isInsideTenantWorkdir(join(tenantRoot, 'a', 'x'), tenantRoot)).toBe(false)
    expect(isInsideTenantWorkdir('relative/alice/x', tenantRoot)).toBe(false)
    expect(isInsideTenantWorkdir(join(tenantRoot, 'alice', 'x') + '\0', tenantRoot)).toBe(false)
    expect(isInsideTenantWorkdir(join(dir, 'other', 'alice', 'x'), tenantRoot)).toBe(false)
  })

  it('降级模式整体 no-op（不触碰 lstat/chmod/chown）', () => {
    const env = { ETERNA_DEGRADED_MODE: '1' }
    let touched = 0
    const opts = {
      tenantRoot,
      env,
      lstat: () => { touched += 1; throw new Error('不应调用') },
      chmod: () => { touched += 1 },
      chown: () => { touched += 1 },
    }
    expect(normalizeWorkspaceEntry(join(accountRoot, 'x'), opts)).toEqual({ changed: false })
    expect(normalizeWorkspaceTree(accountRoot, opts)).toEqual({ scanned: 0, changed: 0, skipped: 0 })
    expect(touched).toBe(0)
  })

  it('单文件/目录模式规则：文件 0644、可执行文件 0755、目录 0755、账号根与 .tmp 0700', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const plain = join(accountRoot, 'plain.txt')
    const execFile = join(accountRoot, 'run.sh')
    const subdir = join(accountRoot, 'sub')
    const tmpDir = join(accountRoot, '.tmp')
    writeFileSync(plain, 'x', { mode: 0o600 })
    writeFileSync(execFile, '#!/bin/sh\n', { mode: 0o700 })
    mkdirSync(subdir, { mode: 0o700 })
    mkdirSync(tmpDir, { mode: 0o755 })
    writeFileSync(join(tmpDir, 'secret.txt'), 'x', { mode: 0o666 })
    chmodSync(plain, 0o600)
    chmodSync(execFile, 0o700)
    chmodSync(subdir, 0o700)
    chmodSync(tmpDir, 0o755)
    chmodSync(join(tmpDir, 'secret.txt'), 0o666)

    expect(normalizeWorkspaceEntry(plain, { tenantRoot, env })).toEqual({ changed: true })
    expect(normalizeWorkspaceEntry(execFile, { tenantRoot, env })).toEqual({ changed: true })
    expect(normalizeWorkspaceEntry(subdir, { tenantRoot, env })).toEqual({ changed: true })
    expect(normalizeWorkspaceEntry(accountRoot, { tenantRoot, env })).toEqual({ changed: true })
    expect(normalizeWorkspaceEntry(tmpDir, { tenantRoot, env })).toEqual({ changed: true })
    expect(normalizeWorkspaceEntry(join(tmpDir, 'secret.txt'), { tenantRoot, env })).toEqual({ changed: true })

    expect(modeOf(plain)).toBe(0o644)
    expect(modeOf(execFile)).toBe(0o755)
    expect(modeOf(subdir)).toBe(0o755)
    expect(modeOf(accountRoot)).toBe(0o700)
    expect(modeOf(tmpDir)).toBe(0o700)
    expect(modeOf(join(tmpDir, 'secret.txt'))).toBe(0o644)
    // 二次调用无变更（幂等）
    expect(normalizeWorkspaceEntry(plain, { tenantRoot, env })).toEqual({ changed: false })
  })

  it('工作区外路径/符号链接/不存在路径均不动；chown 仅在属主不一致时调用', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const outside = join(dir, 'outside.txt')
    writeFileSync(outside, 'x', { mode: 0o666 })
    chmodSync(outside, 0o666)
    const link = join(accountRoot, 'link')
    symlinkSync(outside, link)
    const real = join(accountRoot, 'real.txt')
    writeFileSync(real, 'x')
    chmodSync(real, 0o600)

    expect(normalizeWorkspaceEntry(outside, { tenantRoot, env })).toEqual({ changed: false })
    expect(normalizeWorkspaceEntry(link, { tenantRoot, env })).toEqual({ changed: false })
    expect(modeOf(outside)).toBe(0o666)
    expect(normalizeWorkspaceEntry(join(accountRoot, 'ghost.txt'), { tenantRoot, env })).toEqual({ changed: false })

    const chownCalls: Array<[string, number, number]> = []
    const opts = {
      tenantRoot,
      env,
      uid: (process.getuid?.() ?? 0) + 12345,
      gid: (process.getgid?.() ?? 0) + 12345,
      chown: (path: string, uid: number, gid: number): void => { chownCalls.push([path, uid, gid]) },
    }
    normalizeWorkspaceEntry(real, opts)
    expect(chownCalls).toEqual([[real, (process.getuid?.() ?? 0) + 12345, (process.getgid?.() ?? 0) + 12345]])
  })

  it('错误只记日志不抛出（lstat/chmod/chown 失败）', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const logs: string[] = []
    const eacces = Object.assign(new Error('denied'), { code: 'EACCES' })
    expect(normalizeWorkspaceEntry(join(accountRoot, 'x'), {
      tenantRoot,
      env,
      lstat: () => { throw eacces },
      log: message => logs.push(message),
    })).toEqual({ changed: false })
    expect(logs[0]).toContain('lstat 失败')

    const real = join(accountRoot, 'err.txt')
    writeFileSync(real, 'x')
    chmodSync(real, 0o600)
    const logs2: string[] = []
    expect(normalizeWorkspaceEntry(real, {
      tenantRoot,
      env,
      uid: 99999,
      gid: 99999,
      chmod: () => { throw new Error('chmod boom') },
      chown: () => { throw new Error('chown boom') },
      log: message => logs2.push(message),
    })).toEqual({ changed: false })
    expect(logs2.some(l => l.includes('chmod 失败'))).toBe(true)
    expect(logs2.some(l => l.includes('chown 失败'))).toBe(true)
  })

  it('normalizeWorkspaceTree：递归归一、跳过符号链接、.tmp 0700 且不递归、无 .eterna/attachments 例外', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const subdir = join(accountRoot, 'sub')
    const dotEterna = join(accountRoot, '.eterna')
    const attachments = join(accountRoot, 'attachments')
    const tmpDir = join(accountRoot, '.tmp')
    mkdirSync(subdir, { recursive: true })
    mkdirSync(dotEterna, { recursive: true })
    mkdirSync(attachments, { recursive: true })
    mkdirSync(tmpDir, { recursive: true })
    chmodSync(accountRoot, 0o755)
    chmodSync(subdir, 0o700)
    chmodSync(dotEterna, 0o700)
    chmodSync(attachments, 0o700)
    chmodSync(tmpDir, 0o755)
    writeFileSync(join(accountRoot, 'a.txt'), 'a', { mode: 0o600 })
    writeFileSync(join(subdir, 'b.sh'), 'b', { mode: 0o700 })
    writeFileSync(join(dotEterna, 'state.sqlite3'), 's', { mode: 0o600 })
    writeFileSync(join(attachments, 'file.bin'), 'f', { mode: 0o600 })
    writeFileSync(join(tmpDir, 'keep.txt'), 'k', { mode: 0o666 })
    chmodSync(join(accountRoot, 'a.txt'), 0o600)
    chmodSync(join(subdir, 'b.sh'), 0o700)
    chmodSync(join(dotEterna, 'state.sqlite3'), 0o600)
    chmodSync(join(attachments, 'file.bin'), 0o600)
    chmodSync(join(tmpDir, 'keep.txt'), 0o666)
    const link = join(accountRoot, 'link-out')
    writeFileSync(join(dir, 'outside'), 'x')
    symlinkSync(join(dir, 'outside'), link)

    const first = normalizeWorkspaceTree(accountRoot, { tenantRoot, env })
    expect(first.skipped).toBe(1)
    expect(first.changed).toBeGreaterThan(0)
    expect(modeOf(accountRoot)).toBe(0o700)
    expect(modeOf(subdir)).toBe(0o755)
    expect(modeOf(dotEterna)).toBe(0o755)
    expect(modeOf(attachments)).toBe(0o755)
    expect(modeOf(tmpDir)).toBe(0o700)
    expect(modeOf(join(accountRoot, 'a.txt'))).toBe(0o644)
    expect(modeOf(join(subdir, 'b.sh'))).toBe(0o755)
    expect(modeOf(join(dotEterna, 'state.sqlite3'))).toBe(0o644)
    expect(modeOf(join(attachments, 'file.bin'))).toBe(0o644)
    // .tmp 不向下递归：内部文件模式保持不变
    expect(modeOf(join(tmpDir, 'keep.txt'))).toBe(0o666)

    const second = normalizeWorkspaceTree(accountRoot, { tenantRoot, env })
    expect(second.changed).toBe(0)
    expect(existsSync(link)).toBe(true)
  })

  it('m-15：单次遍历合并 chown（reportChown/chownTmpSubtree）、跳过目录符号链接', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const tmpDir = join(accountRoot, '.tmp')
    mkdirSync(tmpDir, { recursive: true })
    writeFileSync(join(accountRoot, 'f.txt'), 'f')
    writeFileSync(join(tmpDir, 'inner.txt'), 'i')
    chmodSync(join(tmpDir, 'inner.txt'), 0o600)
    // 目录符号链接：不应被遍历，也不 chmod/chown
    const outsideDir = join(dir, 'outside-dir')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'secret.txt'), 's')
    symlinkSync(outsideDir, join(accountRoot, 'link-dir'))

    const chownCalls: string[] = []
    const chmodCalls: string[] = []
    const first = normalizeWorkspaceTree(accountRoot, {
      tenantRoot,
      env,
      uid: 1001,
      gid: 1002,
      // 全部条目均视为需要 chown：stats.uid/gid 缺省不等于目标
      chown: (path) => { chownCalls.push(path) },
      chmod: (path) => { chmodCalls.push(path) },
      reportChown: true,
    })
    expect(first.chown).toBeDefined()
    expect(first.chown?.errors).toEqual([])
    // .tmp 自身 chown+chmod 0700；默认 chownTmpSubtree=false → 内部文件不 chown
    expect(chownCalls).toContain(tmpDir)
    expect(chownCalls).not.toContain(join(tmpDir, 'inner.txt'))
    expect(chownCalls).not.toContain(join(outsideDir, 'secret.txt'))
    expect(chmodCalls).not.toContain(join(outsideDir, 'secret.txt'))
    expect(first.skipped).toBe(1)

    const chownCalls2: string[] = []
    const chmodCalls2: string[] = []
    normalizeWorkspaceTree(accountRoot, {
      tenantRoot,
      env,
      uid: 1001,
      gid: 1002,
      chown: (path) => { chownCalls2.push(path) },
      chmod: (path) => { chmodCalls2.push(path) },
      reportChown: true,
      chownTmpSubtree: true,
    })
    expect(chownCalls2).toContain(join(tmpDir, 'inner.txt'))
    // `.tmp` 子树只 chown 不改模式
    expect(chmodCalls2).not.toContain(join(tmpDir, 'inner.txt'))
    expect(modeOf(join(tmpDir, 'inner.txt'))).toBe(0o600)
  })

  it('normalizeWorkspaceTree：非账号路径 no-op', () => {
    writeFileSync(join(tenantRoot, 'stray.txt'), 'x')
    const result = normalizeWorkspaceTree(tenantRoot, { tenantRoot, env: { ETERNA_DEGRADED_MODE: '0' } })
    expect(result).toEqual({ scanned: 0, changed: 0, skipped: 0 })
  })
})
