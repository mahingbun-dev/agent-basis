/**
 * P0-1 工作区权限/属主归一（开发 84 §2.4）：路径门禁、模式规则、符号链接跳过、
 * 降级 no-op、`isInsideTenantWorkdir` 原始 `..` 拒绝；
 * B-1：中间目录/目标在 lstat→open 窗口被替换为符号链接时不触碰链接目标；
 * M-2：tenantRoot 本身为符号链接时按规范根归一；m-5：目标缺失仍归一已打开祖先；
 * m-7：uid≠gid 时使用完整身份（不硬编码 gid=uid）。
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  canonicalizeTenantRoot,
  isInsideTenantWorkdir,
  normalizeWorkspaceEntry,
  normalizeWorkspaceTree,
  resolveTenantPath,
} from '../src/workspace-permissions.ts'

const modeOf = (path: string): number => lstatSync(path).mode & 0o777

describe('P0-1 workspace-permissions', () => {
  let dir: string
  let tenantRoot: string
  let accountRoot: string

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-ws-perms-')))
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

  it('降级模式整体 no-op（不打开目录、不调用 fchmod/fchown）', () => {
    const env = { ETERNA_DEGRADED_MODE: '1' }
    let touched = 0
    const opts = {
      tenantRoot,
      env,
      beforeOpen: () => { touched += 1 },
      fchmod: () => { touched += 1 },
      fchown: () => { touched += 1 },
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

    const chownCalls: Array<{ path: string; uid: number; gid: number }> = []
    const opts = {
      tenantRoot,
      env,
      uid: (process.getuid?.() ?? 0) + 12345,
      gid: (process.getgid?.() ?? 0) + 12345,
      fchown: (_fd: number, uid: number, gid: number, path: string): void => {
        chownCalls.push({ path, uid, gid })
      },
    }
    normalizeWorkspaceEntry(real, opts)
    expect(chownCalls).toEqual([{
      path: real,
      uid: (process.getuid?.() ?? 0) + 12345,
      gid: (process.getgid?.() ?? 0) + 12345,
    }])
  })

  it('错误只记日志不抛出（打开/ fchmod / fchown 失败）', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const logs: string[] = []
    const eacces = Object.assign(new Error('denied'), { code: 'EACCES' })
    expect(normalizeWorkspaceEntry(join(accountRoot, 'x'), {
      tenantRoot,
      env,
      beforeOpen: () => { throw eacces },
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
      fchmod: () => { throw new Error('chmod boom') },
      fchown: () => { throw new Error('chown boom') },
      log: message => logs2.push(message),
    })).toEqual({ changed: false })
    expect(logs2.some(line => line.includes('chmod 失败'))).toBe(true)
    expect(logs2.some(line => line.includes('chown 失败'))).toBe(true)
  })

  it('B-1：中间目录在 lstat→open 窗口被替换为符号链接 → 不触碰链接目标且记日志', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const outsideDir = join(dir, 'outside-dir')
    mkdirSync(outsideDir, { mode: 0o777 })
    chmodSync(outsideDir, 0o777)
    const outsideTarget = join(outsideDir, 'secret.txt')
    writeFileSync(outsideTarget, 'top-secret', { mode: 0o666 })
    chmodSync(outsideTarget, 0o666)

    const innerDir = join(accountRoot, 'inner')
    mkdirSync(innerDir, { mode: 0o755 })
    chmodSync(accountRoot, 0o755)
    const realTarget = join(innerDir, 'notes.txt')
    writeFileSync(realTarget, 'x', { mode: 0o600 })
    chmodSync(realTarget, 0o600)

    const logs: string[] = []
    const chmods: string[] = []
    const chowns: string[] = []
    const result = normalizeWorkspaceEntry(realTarget, {
      tenantRoot,
      env,
      uid: 12345,
      gid: 23456,
      includeAncestors: true,
      log: message => logs.push(message),
      beforeOpen: (event, path) => {
        if (event === 'open-child' && path === innerDir) {
          // 模拟竞态：lstat 之后、open 之前把真实中间目录换成指向工作区外的符号链接。
          renameSync(innerDir, `${innerDir}-real`)
          symlinkSync(outsideDir, innerDir)
        }
      },
      fchmod: (_fd, _mode, path) => { chmods.push(path) },
      fchown: (_fd, _uid, _gid, path) => { chowns.push(path) },
    })
    expect(result).toEqual({ changed: true })
    // 仅已成功打开的祖先（账号根）被归一；被替换目录及其外部目标均不触碰。
    expect(chmods).toEqual([accountRoot])
    expect(chowns).toEqual([accountRoot])
    // 工作区外真实目录与目标原模式未被改动。
    expect(modeOf(outsideDir)).toBe(0o777)
    expect(modeOf(outsideTarget)).toBe(0o666)
    // 真实原目录（被移走）未被继续深入。
    expect(modeOf(join(`${innerDir}-real`, 'notes.txt'))).toBe(0o600)
    expect(logs.some(line => line.includes('跳过符号链接') || line.includes('不是目录'))).toBe(true)
  })

  it('B-1：目标文件在 lstat→open 窗口被替换为符号链接 → 不 chmod/chown 外部目标', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const outside = join(dir, 'outside.txt')
    writeFileSync(outside, 'outside', { mode: 0o666 })
    chmodSync(outside, 0o666)
    const target = join(accountRoot, 'target.txt')
    writeFileSync(target, 'inside', { mode: 0o600 })
    chmodSync(target, 0o600)

    const chmods: string[] = []
    const chowns: string[] = []
    const result = normalizeWorkspaceEntry(target, {
      tenantRoot,
      env,
      uid: 12345,
      gid: 23456,
      beforeOpen: (event, path) => {
        if (event === 'open-child' && path === target) {
          rmSync(target)
          symlinkSync(outside, target)
        }
      },
      fchmod: (_fd, _mode, path) => { chmods.push(path) },
      fchown: (_fd, _uid, _gid, path) => { chowns.push(path) },
    })
    expect(result).toEqual({ changed: false })
    expect(chmods).toEqual([])
    expect(chowns).toEqual([])
    expect(modeOf(outside)).toBe(0o666)
  })

  it('m-5/m-7：includeAncestors=true 归一已存在祖先；目标缺失不报错；uid≠gid 原样传给 fchown', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    chmodSync(accountRoot, 0o755)
    const newDir = join(accountRoot, 'newdir')
    mkdirSync(newDir, { mode: 0o700 })
    chmodSync(newDir, 0o700)
    const chownCalls: Array<{ path: string; uid: number; gid: number }> = []
    const result = normalizeWorkspaceEntry(join(newDir, 'missing.txt'), {
      tenantRoot,
      env,
      uid: 1001,
      gid: 2002,
      includeAncestors: true,
      fchown: (_fd, uid, gid, path) => { chownCalls.push({ path, uid, gid }) },
    })
    expect(result).toEqual({ changed: true })
    expect(modeOf(accountRoot)).toBe(0o700)
    expect(modeOf(newDir)).toBe(0o755)
    expect(chownCalls).toEqual([
      { path: accountRoot, uid: 1001, gid: 2002 },
      { path: newDir, uid: 1001, gid: 2002 },
    ])
  })

  it('M-2：tenantRoot 本身是符号链接时按规范根归一目标与祖先（alias 路径同样生效）', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const realTenant = join(dir, 'real-workspaces')
    const aliasTenant = join(dir, 'link-workspaces')
    const realAlice = join(realTenant, 'alice')
    const realSub = join(realAlice, 'sub')
    mkdirSync(realSub, { recursive: true, mode: 0o755 })
    chmodSync(realAlice, 0o755)
    chmodSync(realSub, 0o700)
    const realFile = join(realSub, 'note.txt')
    writeFileSync(realFile, 'x', { mode: 0o600 })
    chmodSync(realFile, 0o600)
    symlinkSync(realTenant, aliasTenant)

    const canonicalRoot = canonicalizeTenantRoot(aliasTenant)
    expect(canonicalRoot).toBe(realpathSync(realTenant))
    expect(resolveTenantPath(join(aliasTenant, 'alice', 'sub', 'note.txt'), aliasTenant)).toMatchObject({
      tenantRoot: canonicalRoot,
      absPath: realFile,
      account: 'alice',
    })
    expect(resolveTenantPath(realFile, aliasTenant)).toMatchObject({
      tenantRoot: canonicalRoot,
      absPath: realFile,
      account: 'alice',
    })

    const chownCalls: Array<{ path: string; uid: number; gid: number }> = []
    const result = normalizeWorkspaceEntry(join(aliasTenant, 'alice', 'sub', 'note.txt'), {
      tenantRoot: aliasTenant,
      env,
      uid: 1001,
      gid: 2002,
      includeAncestors: true,
      fchown: (_fd, uid, gid, path) => { chownCalls.push({ path, uid, gid }) },
    })
    expect(result).toEqual({ changed: true })
    expect(modeOf(realAlice)).toBe(0o700)
    expect(modeOf(realSub)).toBe(0o755)
    expect(modeOf(realFile)).toBe(0o644)
    expect(chownCalls).toEqual([
      { path: realAlice, uid: 1001, gid: 2002 },
      { path: realSub, uid: 1001, gid: 2002 },
      { path: realFile, uid: 1001, gid: 2002 },
    ])

    // 规范根 + 规范目标路径（上游 targetKey 已 realpath 的形态）同样生效。
    const tree = normalizeWorkspaceTree(join(aliasTenant, 'alice'), {
      tenantRoot: aliasTenant,
      env,
      uid: 1001,
      gid: 2002,
      reportChown: true,
      fchown: () => {},
    })
    expect(tree.scanned).toBe(3)
    expect(tree.changed).toBeGreaterThan(0)
    expect(tree.chown?.changed).toBe(3)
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

  it('B-1：树遍历时目录在 lstat→open 窗口被替换为符号链接 → 不深入/不改外部目标', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const outsideDir = join(dir, 'outside-tree-dir')
    mkdirSync(outsideDir, { mode: 0o777 })
    chmodSync(outsideDir, 0o777)
    const outsideFile = join(outsideDir, 'secret.txt')
    writeFileSync(outsideFile, 's', { mode: 0o666 })
    chmodSync(outsideFile, 0o666)
    const replaced = join(accountRoot, 'replaced-dir')
    mkdirSync(replaced, { mode: 0o755 })
    writeFileSync(join(replaced, 'inner.txt'), 'i', { mode: 0o600 })
    chmodSync(join(replaced, 'inner.txt'), 0o600)

    const chmods: string[] = []
    const chowns: string[] = []
    let swapped = false
    const result = normalizeWorkspaceTree(accountRoot, {
      tenantRoot,
      env,
      uid: 1001,
      gid: 2002,
      beforeOpen: (event, path) => {
        if (!swapped && event === 'open-child' && path === replaced) {
          swapped = true
          renameSync(replaced, `${replaced}-real`)
          symlinkSync(outsideDir, replaced)
        }
      },
      fchmod: (_fd, _mode, path) => { chmods.push(path) },
      fchown: (_fd, _uid, _gid, path) => { chowns.push(path) },
    })
    expect(result.skipped).toBeGreaterThanOrEqual(1)
    expect(chmods).not.toContain(outsideFile)
    expect(chowns).not.toContain(outsideFile)
    expect(modeOf(outsideDir)).toBe(0o777)
    expect(modeOf(outsideFile)).toBe(0o666)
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

    const chownCalls: Array<{ path: string; uid: number; gid: number }> = []
    const chmodCalls: string[] = []
    const first = normalizeWorkspaceTree(accountRoot, {
      tenantRoot,
      env,
      uid: 1001,
      gid: 1002,
      fchown: (_fd, uid, gid, path) => { chownCalls.push({ path, uid, gid }) },
      fchmod: (_fd, _mode, path) => { chmodCalls.push(path) },
      reportChown: true,
    })
    expect(first.chown).toBeDefined()
    expect(first.chown?.errors).toEqual([])
    // .tmp 自身 chown+chmod 0700；默认 chownTmpSubtree=false → 内部文件不 chown
    expect(chownCalls.map(call => call.path)).toContain(tmpDir)
    expect(chownCalls.map(call => call.path)).not.toContain(join(tmpDir, 'inner.txt'))
    expect(chownCalls.map(call => call.path)).not.toContain(join(outsideDir, 'secret.txt'))
    expect(chmodCalls).not.toContain(join(outsideDir, 'secret.txt'))
    expect(chownCalls.every(call => call.uid === 1001 && call.gid === 1002)).toBe(true)
    expect(first.skipped).toBe(1)

    const chownCalls2: string[] = []
    const chmodCalls2: string[] = []
    normalizeWorkspaceTree(accountRoot, {
      tenantRoot,
      env,
      uid: 1001,
      gid: 1002,
      fchown: (_fd, _uid, _gid, path) => { chownCalls2.push(path) },
      fchmod: (_fd, _mode, path) => { chmodCalls2.push(path) },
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

  it('dryRun：统计将发生的模式/属主变更，不调用 fchmod/fchown、不改实际文件', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const tmpDir = join(accountRoot, '.tmp')
    mkdirSync(tmpDir, { recursive: true })
    const file = join(accountRoot, 'dry.txt')
    writeFileSync(file, 'x')
    chmodSync(accountRoot, 0o755)
    chmodSync(tmpDir, 0o755)
    chmodSync(file, 0o600)
    const fakeUid = (process.getuid?.() ?? 0) + 20001
    const fakeGid = (process.getgid?.() ?? 0) + 20002
    const calls: string[] = []
    const opts = {
      tenantRoot,
      env,
      uid: fakeUid,
      gid: fakeGid,
      dryRun: true,
      includeAncestors: true,
      reportChown: true,
      chownTmpSubtree: true,
      fchmod: (_fd: number, _mode: number, path: string): void => { calls.push(`chmod:${path}`) },
      fchown: (_fd: number, _uid: number, _gid: number, path: string): void => { calls.push(`chown:${path}`) },
    }
    expect(normalizeWorkspaceEntry(file, opts)).toEqual({ changed: true })
    expect(modeOf(accountRoot)).toBe(0o755)
    expect(modeOf(file)).toBe(0o600)

    const tree = normalizeWorkspaceTree(accountRoot, opts)
    expect(tree.changed).toBeGreaterThan(0)
    expect(tree.chown?.changed).toBeGreaterThan(0)
    expect(tree.chown?.errors).toEqual([])
    expect(calls).toEqual([])
    expect(modeOf(accountRoot)).toBe(0o755)
    expect(modeOf(tmpDir)).toBe(0o755)
    expect(modeOf(file)).toBe(0o600)
  })

  it('chownOnly：仅遍历 chown，不应用任何模式变更', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const tmpDir = join(accountRoot, '.tmp')
    const sub = join(accountRoot, 'sub')
    mkdirSync(tmpDir, { recursive: true })
    mkdirSync(sub, { recursive: true })
    const file = join(accountRoot, 'only.txt')
    writeFileSync(file, 'x')
    chmodSync(accountRoot, 0o755)
    chmodSync(tmpDir, 0o755)
    chmodSync(sub, 0o700)
    chmodSync(file, 0o600)
    const fakeUid = (process.getuid?.() ?? 0) + 20001
    const fakeGid = (process.getgid?.() ?? 0) + 20002
    const chowns: string[] = []
    const chmods: string[] = []
    const result = normalizeWorkspaceTree(accountRoot, {
      tenantRoot,
      env,
      uid: fakeUid,
      gid: fakeGid,
      chownOnly: true,
      chownTmpSubtree: true,
      reportChown: true,
      fchown: (_fd: number, _uid: number, _gid: number, path: string): void => { chowns.push(path) },
      fchmod: (_fd: number, _mode: number, path: string): void => { chmods.push(path) },
    })
    expect(chmods).toEqual([])
    expect(result.chown?.errors).toEqual([])
    expect(chowns).toEqual(expect.arrayContaining([accountRoot, tmpDir, sub, file]))
    expect(chowns.every(path => !path.includes(join(accountRoot, 'outside')))).toBe(true)
    expect(modeOf(accountRoot)).toBe(0o755)
    expect(modeOf(tmpDir)).toBe(0o755)
    expect(modeOf(sub)).toBe(0o700)
    expect(modeOf(file)).toBe(0o600)
    expect(result.changed).toBeGreaterThan(0)
  })

  it('rootAndTmpModesOnly：仅账号根与 .tmp 应用 0700，其余模式不动并输出 rootMode/tmpMode', () => {
    const env = { ETERNA_DEGRADED_MODE: '0' }
    const tmpDir = join(accountRoot, '.tmp')
    const sub = join(accountRoot, 'sub')
    mkdirSync(tmpDir, { recursive: true })
    mkdirSync(sub, { recursive: true })
    const file = join(accountRoot, 'keep.txt')
    writeFileSync(file, 'x')
    chmodSync(accountRoot, 0o755)
    chmodSync(tmpDir, 0o755)
    chmodSync(sub, 0o700)
    chmodSync(file, 0o600)
    const chmods: string[] = []
    const result = normalizeWorkspaceTree(accountRoot, {
      tenantRoot,
      env,
      rootAndTmpModesOnly: true,
      reportChown: true,
      fchmod: (_fd: number, _mode: number, path: string): void => { chmods.push(path) },
    })
    expect(chmods.sort()).toEqual([accountRoot, tmpDir].sort())
    expect(result.rootMode).toEqual({ mode: 0o700, changed: true })
    expect(result.tmpMode).toEqual({ mode: 0o700, changed: true })
    // 注入 fchmod 记录路径（未实际落盘）：其余模式保持不动。
    expect(modeOf(accountRoot)).toBe(0o755)
    expect(modeOf(tmpDir)).toBe(0o755)
    expect(modeOf(sub)).toBe(0o700)
    expect(modeOf(file)).toBe(0o600)
  })

})
