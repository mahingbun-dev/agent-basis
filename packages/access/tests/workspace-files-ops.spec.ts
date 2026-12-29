/**
 * workspace-files-ops 单元测试(78 号 §4.1 U01–U28):路径/文件名纯函数 + 临时目录上的
 * copy/move/delete/upload、锁串行、符号链接策略与临时文件清理。
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  copyEntry, deleteEntry, moveEntry, parseRelPath, resolveWorkspaceRoot, sanitizeFileName,
  uploadInto, withWorkspaceLock, type OpsOptions,
} from '../src/workspace-files-ops.ts'

describe('parseRelPath(§7.1)', () => {
  it('U01 合法路径', () => {
    expect(parseRelPath('a/b.txt')).toEqual({ ok: true, rel: 'a/b.txt', segments: ['a', 'b.txt'] })
    expect(parseRelPath('src')).toEqual({ ok: true, rel: 'src', segments: ['src'] })
    expect(parseRelPath('')).toEqual({ ok: true, rel: '', segments: [] })
    expect(parseRelPath('中文/文件.md')).toMatchObject({ ok: true })
  })

  it('U02 非法路径', () => {
    const bad: unknown[] = [
      '/abs', 'a/', 'a//b', '.', '..', 'a/../b', 'a\\b', 'C:foo', 'c:/x',
      'a\u0000b', 'a\u0001b', 'x\u007fy',
      'a'.repeat(256),
      `${'a'.repeat(2000)}/${'b'.repeat(2000)}/${'c'.repeat(200)}`,
      123, null, undefined, {}, [],
    ]
    for (const input of bad) {
      expect(parseRelPath(input), String(input).slice(0, 40)).toEqual({ ok: false, code: 'invalid-path' })
    }
  })
})

describe('sanitizeFileName(§7.3)', () => {
  it('U03 合法文件名', () => {
    expect(sanitizeFileName('a.txt')).toEqual({ ok: true, name: 'a.txt' })
    expect(sanitizeFileName('中文 名.md')).toEqual({ ok: true, name: '中文 名.md' })
    expect(sanitizeFileName('C:\\fakepath\\a.txt')).toEqual({ ok: true, name: 'a.txt' })
    expect(sanitizeFileName('dir/sub/a.txt')).toEqual({ ok: true, name: 'a.txt' })
  })

  it('U04 非法文件名', () => {
    const bad: unknown[] = ['', '.', '..', 'CON', 'con.txt', 'PRN.md', 'AUX', 'NUL', 'COM1', 'com9.log', 'LPT1', 'lpt9.txt', 'a<b', 'a>b', 'a:b', 'a"b', 'a|b', 'a?b', 'a*b', 'x.', 'x ', 'dir/', 'a\u0000b', 'a\u0001b', '中'.repeat(86), 'a'.repeat(256), 42]
    for (const input of bad) {
      expect(sanitizeFileName(input), String(input).slice(0, 40)).toMatchObject({ ok: false, code: 'invalid-name' })
    }
  })
})

describe('ops(copy/move/delete/upload)', () => {
  let base: string
  let accountRoot: string
  let root: string
  let opts: OpsOptions

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'eterna-wsops-'))
    accountRoot = join(base, 'alice')
    root = join(accountRoot, 'workspace')
    mkdirSync(root, { recursive: true })
    opts = { accountRoot }
  })

  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it('U05 copy 文件到目录', async () => {
    mkdirSync(join(root, 'docs'))
    writeFileSync(join(root, 'a.txt'), 'hello')
    const result = await copyEntry(root, 'a.txt', 'docs', opts)
    expect(result).toMatchObject({ ok: true, path: 'docs/a.txt', entries: 1 })
    expect(readFileSync(join(root, 'docs/a.txt'), 'utf8')).toBe('hello')
    expect(existsSync(join(root, 'a.txt'))).toBe(true)
    // copy 子目录文件到根
    mkdirSync(join(root, 'sub'))
    writeFileSync(join(root, 'sub/b.txt'), 'b')
    const toRoot = await copyEntry(root, 'sub/b.txt', '', opts)
    expect(toRoot).toMatchObject({ ok: true, path: 'b.txt' })
    // copy 到原父目录(目标即源本身)视为目标已存在
    expect(await copyEntry(root, 'a.txt', '', opts)).toMatchObject({ ok: false, code: 'already-exists' })
  })

  it('U06 copy 目录递归且保留可执行位', async () => {
    mkdirSync(join(root, 'src/sub'), { recursive: true })
    writeFileSync(join(root, 'src/x.sh'), '#!/bin/sh\necho hi\n')
    chmodSync(join(root, 'src/x.sh'), 0o755)
    writeFileSync(join(root, 'src/sub/y.txt'), 'y')
    mkdirSync(join(root, 'out'))
    const result = await copyEntry(root, 'src', 'out', opts)
    expect(result).toMatchObject({ ok: true, path: 'out/src' })
    expect(readFileSync(join(root, 'out/src/x.sh'), 'utf8')).toContain('echo hi')
    expect(readFileSync(join(root, 'out/src/sub/y.txt'), 'utf8')).toBe('y')
    expect(statSync(join(root, 'out/src/x.sh')).mode & 0o111).toBe(0o111)
    expect(existsSync(join(root, 'src'))).toBe(true)
  })

  it('U07 copy 目标同名已存在(文件/目录/符号链接)', async () => {
    mkdirSync(join(root, 'dest'))
    writeFileSync(join(root, 'a.txt'), 'new')
    writeFileSync(join(root, 'dest/a.txt'), 'old')
    const fileRes = await copyEntry(root, 'a.txt', 'dest', opts)
    expect(fileRes).toMatchObject({ ok: false, code: 'already-exists', httpStatus: 409 })
    expect(readFileSync(join(root, 'dest/a.txt'), 'utf8')).toBe('old')

    mkdirSync(join(root, 'dir2/x'), { recursive: true })
    mkdirSync(join(root, 'dest/dir2'), { recursive: true })
    writeFileSync(join(root, 'dest/dir2/keep.txt'), 'keep')
    const dirRes = await copyEntry(root, 'dir2', 'dest', opts)
    expect(dirRes).toMatchObject({ ok: false, code: 'already-exists' })
    expect(readFileSync(join(root, 'dest/dir2/keep.txt'), 'utf8')).toBe('keep')

    writeFileSync(join(base, 'outside.txt'), 'out')
    symlinkSync(join(base, 'outside.txt'), join(root, 'link.txt'))
    writeFileSync(join(root, 'dest/link.txt'), 'existing')
    // 源链接被拒(outside-workspace);目标链接存在也视为已存在
    writeFileSync(join(root, 'b.txt'), 'b')
    unlinkSyncSafe(join(root, 'dest/link.txt'))
    symlinkSync(join(base, 'outside.txt'), join(root, 'dest/b.txt'))
    const linkRes = await copyEntry(root, 'b.txt', 'dest', opts)
    expect(linkRes).toMatchObject({ ok: false, code: 'already-exists' })
  })

  it('U08 copy 目录到自身或子目录', async () => {
    mkdirSync(join(root, 'd/child'), { recursive: true })
    expect(await copyEntry(root, 'd', '', opts)).toMatchObject({ ok: false, code: 'invalid-target' })
    expect(await copyEntry(root, 'd', 'd', opts)).toMatchObject({ ok: false, code: 'invalid-target' })
    expect(await copyEntry(root, 'd', 'd/child', opts)).toMatchObject({ ok: false, code: 'invalid-target' })
  })

  it('U09 copy 源不存在 / targetDir 不存在', async () => {
    expect(await copyEntry(root, 'nope.txt', '', opts)).toMatchObject({ ok: false, code: 'not-found', httpStatus: 404 })
    writeFileSync(join(root, 'a.txt'), 'a')
    expect(await copyEntry(root, 'a.txt', 'nodir', opts)).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('U10 copy targetDir 是文件', async () => {
    writeFileSync(join(root, 'a.txt'), 'a')
    writeFileSync(join(root, 'b.txt'), 'b')
    expect(await copyEntry(root, 'a.txt', 'b.txt', opts)).toMatchObject({ ok: false, code: 'not-directory', httpStatus: 400 })
  })

  it('U11 copy 源为符号链接(指向工作区内/外)拒绝且不跟随', async () => {
    mkdirSync(join(root, 'dest'))
    writeFileSync(join(root, 'target.txt'), 'inside')
    symlinkSync(join(root, 'target.txt'), join(root, 'in-link.txt'))
    symlinkSync(join(base, 'outside.txt'), join(root, 'out-link.txt'))
    expect(await copyEntry(root, 'in-link.txt', 'dest', opts)).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(await copyEntry(root, 'out-link.txt', 'dest', opts)).toMatchObject({ ok: false, code: 'outside-workspace' })
    expect(readdirSync(join(root, 'dest'))).toEqual([])
  })

  it('U12 copy 目录内含符号链接跳过并计数 skippedLinks', async () => {
    mkdirSync(join(root, 'dir'), { recursive: true })
    writeFileSync(join(root, 'dir/real.txt'), 'real')
    writeFileSync(join(base, 'secret.txt'), 'secret')
    symlinkSync(join(base, 'secret.txt'), join(root, 'dir/escape.txt'))
    symlinkSync(join(root, 'dir/real.txt'), join(root, 'dir/alias.txt'))
    mkdirSync(join(root, 'dest'))
    const result = await copyEntry(root, 'dir', 'dest', opts)
    expect(result).toMatchObject({ ok: true, path: 'dest/dir', skippedLinks: 2 })
    expect(existsSync(join(root, 'dest/dir/real.txt'))).toBe(true)
    expect(existsSync(join(root, 'dest/dir/escape.txt'))).toBe(false)
    expect(existsSync(join(root, 'dest/dir/alias.txt'))).toBe(false)
  })

  it('U13 move 文件/目录到另一目录', async () => {
    mkdirSync(join(root, 'src/sub'), { recursive: true })
    writeFileSync(join(root, 'a.txt'), 'a')
    writeFileSync(join(root, 'src/sub/n.txt'), 'n')
    mkdirSync(join(root, 'dest'))
    const fileRes = await moveEntry(root, 'a.txt', 'dest', opts)
    expect(fileRes).toMatchObject({ ok: true, path: 'dest/a.txt' })
    expect(existsSync(join(root, 'a.txt'))).toBe(false)
    expect(readFileSync(join(root, 'dest/a.txt'), 'utf8')).toBe('a')
    const dirRes = await moveEntry(root, 'src', 'dest', opts)
    expect(dirRes).toMatchObject({ ok: true, path: 'dest/src' })
    expect(existsSync(join(root, 'src'))).toBe(false)
    expect(readFileSync(join(root, 'dest/src/sub/n.txt'), 'utf8')).toBe('n')
  })

  it('U14 move 到原父目录 / 自身 / 子目录', async () => {
    mkdirSync(join(root, 'd/sub'), { recursive: true })
    writeFileSync(join(root, 'f.txt'), 'f')
    expect(await moveEntry(root, 'f.txt', '', opts)).toMatchObject({ ok: false, code: 'invalid-target' })
    expect(await moveEntry(root, 'd', 'd', opts)).toMatchObject({ ok: false, code: 'invalid-target' })
    expect(await moveEntry(root, 'd', 'd/sub', opts)).toMatchObject({ ok: false, code: 'invalid-target' })
    expect(await moveEntry(root, 'f.txt', 'd', opts)).toMatchObject({ ok: true, path: 'd/f.txt' })
    expect(await moveEntry(root, 'd/f.txt', 'd', opts)).toMatchObject({ ok: false, code: 'invalid-target' })
  })

  it('U15 move 目标已存在', async () => {
    mkdirSync(join(root, 'dest'))
    writeFileSync(join(root, 'a.txt'), 'new')
    writeFileSync(join(root, 'dest/a.txt'), 'old')
    const res = await moveEntry(root, 'a.txt', 'dest', opts)
    expect(res).toMatchObject({ ok: false, code: 'already-exists', httpStatus: 409 })
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('new')
    expect(readFileSync(join(root, 'dest/a.txt'), 'utf8')).toBe('old')
  })

  it('U16 move 跨设备 EXDEV 回退 copy+删源;回退失败保留源无半成品', async () => {
    mkdirSync(join(root, 'src/sub'), { recursive: true })
    writeFileSync(join(root, 'src/x.txt'), 'x')
    writeFileSync(join(root, 'src/sub/y.txt'), 'y')
    mkdirSync(join(root, 'dest'))
    const exdev = (): Promise<void> => Promise.reject(Object.assign(new Error('EXDEV'), { code: 'EXDEV' }))
    const okRes = await moveEntry(root, 'src', 'dest', { ...opts, rename: exdev })
    expect(okRes).toMatchObject({ ok: true, path: 'dest/src' })
    expect(existsSync(join(root, 'src'))).toBe(false)
    expect(readFileSync(join(root, 'dest/src/sub/y.txt'), 'utf8')).toBe('y')

    // 回退 copy 失败:源保留、目标无半成品
    mkdirSync(join(root, 'src2'), { recursive: true })
    writeFileSync(join(root, 'src2/z.txt'), 'z')
    const failCopy = (src: string, dest: string): Promise<void> => {
      if (src.endsWith('z.txt')) return Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }))
      return Promise.resolve().then(() => { writeFileSync(dest, 'partial') })
    }
    const failRes = await moveEntry(root, 'src2', 'dest', { ...opts, rename: exdev, copyFile: failCopy })
    expect(failRes).toMatchObject({ ok: false, code: 'io-error', httpStatus: 500 })
    expect(existsSync(join(root, 'src2/z.txt'))).toBe(true)
    expect(existsSync(join(root, 'dest/src2'))).toBe(false)
  })

  it('U17 delete 文件 / 空目录 / 非空目录(递归)', async () => {
    writeFileSync(join(root, 'a.txt'), 'a')
    mkdirSync(join(root, 'empty'))
    mkdirSync(join(root, 'tree/sub'), { recursive: true })
    writeFileSync(join(root, 'tree/sub/f.txt'), 'f')
    expect(await deleteEntry(root, 'a.txt', opts)).toMatchObject({ ok: true, path: 'a.txt', entries: 1 })
    expect(await deleteEntry(root, 'empty', opts)).toMatchObject({ ok: true, path: 'empty' })
    const treeRes = await deleteEntry(root, 'tree', opts)
    expect(treeRes).toMatchObject({ ok: true, path: 'tree' })
    expect(existsSync(join(root, 'tree'))).toBe(false)
    expect(existsSync(join(root, 'a.txt'))).toBe(false)
  })

  it('U18 delete "" / 根 / .eterna 及其下', async () => {
    mkdirSync(join(root, '.eterna/reader-backups'), { recursive: true })
    writeFileSync(join(root, '.eterna/board.sqlite3'), 'db')
    expect(await deleteEntry(root, '', opts)).toMatchObject({ ok: false, code: 'invalid-delete', httpStatus: 400 })
    expect(await deleteEntry(root, '.eterna', opts)).toMatchObject({ ok: false, code: 'invalid-delete' })
    expect(await deleteEntry(root, '.eterna/board.sqlite3', opts)).toMatchObject({ ok: false, code: 'invalid-delete' })
    expect(await deleteEntry(root, '.eterna/reader-backups', opts)).toMatchObject({ ok: false, code: 'invalid-delete' })
    expect(existsSync(join(root, '.eterna/board.sqlite3'))).toBe(true)
    // copy/move 源为 .eterna 拒绝
    mkdirSync(join(root, 'dest'))
    expect(await copyEntry(root, '.eterna', 'dest', opts)).toMatchObject({ ok: false })
    expect(await moveEntry(root, '.eterna', 'dest', opts)).toMatchObject({ ok: false })
    // 目标目录在 .eterna 内拒绝
    writeFileSync(join(root, 'x.txt'), 'x')
    expect(await copyEntry(root, 'x.txt', '.eterna', opts)).toMatchObject({ ok: false, code: 'invalid-target' })
    // OS 层解析后等于根的路径不可删(此处仅以合法相对路径无法构造,直接断言根保护已覆盖)
  })

  it('U19 delete 不存在', async () => {
    expect(await deleteEntry(root, 'nope', opts)).toMatchObject({ ok: false, code: 'not-found', httpStatus: 404 })
  })

  it('U20 delete 符号链接只删链接', async () => {
    writeFileSync(join(root, 'target.txt'), 'keep')
    writeFileSync(join(base, 'outside.txt'), 'outside')
    symlinkSync(join(root, 'target.txt'), join(root, 'in-link'))
    symlinkSync(join(base, 'outside.txt'), join(root, 'out-link'))
    mkdirSync(join(root, 'dir'))
    symlinkSync(join(base, 'outside.txt'), join(root, 'dir/nested-link'))
    expect(await deleteEntry(root, 'in-link', opts)).toMatchObject({ ok: true, path: 'in-link' })
    expect(existsSync(join(root, 'in-link'))).toBe(false)
    expect(readFileSync(join(root, 'target.txt'), 'utf8')).toBe('keep')
    expect(await deleteEntry(root, 'out-link', opts)).toMatchObject({ ok: true })
    expect(readFileSync(join(base, 'outside.txt'), 'utf8')).toBe('outside')
    expect(await deleteEntry(root, 'dir', opts)).toMatchObject({ ok: true })
    expect(readFileSync(join(base, 'outside.txt'), 'utf8')).toBe('outside')
  })

  it('U21 upload 到目录', async () => {
    mkdirSync(join(root, 'docs'))
    const temp = join(base, 'tmp-upload')
    writeFileSync(temp, 'payload')
    const res = await uploadInto(root, 'docs', '报告.md', temp, opts)
    expect(res).toMatchObject({ ok: true, path: 'docs/报告.md', bytes: 7 })
    expect(readFileSync(join(root, 'docs/报告.md'), 'utf8')).toBe('payload')
    expect(statSync(join(root, 'docs/报告.md')).mode & 0o777).toBe(0o644)
    expect(existsSync(temp)).toBe(false)
    // 根目录
    const temp2 = join(base, 'tmp-upload2')
    writeFileSync(temp2, 'root')
    expect(await uploadInto(root, '', 'r.txt', temp2, opts)).toMatchObject({ ok: true, path: 'r.txt' })
  })

  it('U22 upload 同名已存在', async () => {
    writeFileSync(join(root, 'a.txt'), 'old')
    const temp = join(base, 'tmp-upload')
    writeFileSync(temp, 'new')
    const res = await uploadInto(root, '', 'a.txt', temp, opts)
    expect(res).toMatchObject({ ok: false, code: 'already-exists', httpStatus: 409 })
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('old')
    expect(existsSync(temp)).toBe(false)
  })

  it('U23 upload 文件名非法', async () => {
    const temp = join(base, 'tmp-upload')
    writeFileSync(temp, 'x')
    expect(await uploadInto(root, '', 'CON', temp, opts)).toMatchObject({ ok: false, code: 'invalid-name', httpStatus: 400 })
    expect(existsSync(temp)).toBe(false)
  })

  it('U24 upload 超过上限(小上限注入)由调用方处理;这里验证名字非法/保护目录与临时清理', async () => {
    mkdirSync(join(root, '.eterna'))
    const temp = join(base, 'tmp-upload')
    writeFileSync(temp, 'x')
    expect(await uploadInto(root, '.eterna', 'a.txt', temp, opts)).toMatchObject({ ok: false, code: 'invalid-target' })
    expect(existsSync(temp)).toBe(false)
    // targetDir 不存在
    const temp2 = join(base, 'tmp-upload2')
    writeFileSync(temp2, 'x')
    expect(await uploadInto(root, 'nodir', 'a.txt', temp2, opts)).toMatchObject({ ok: false, code: 'not-found' })
    expect(existsSync(temp2)).toBe(false)
    // targetDir 是文件
    const temp3 = join(base, 'tmp-upload3')
    writeFileSync(temp3, 'x')
    writeFileSync(join(root, 'file.txt'), 'f')
    expect(await uploadInto(root, 'file.txt', 'a.txt', temp3, opts)).toMatchObject({ ok: false, code: 'not-directory' })
  })

  it('U25 并发两个 copy 到同一目标:恰好一个成功、一个 409,无临时残留', async () => {
    mkdirSync(join(root, 'dest'))
    writeFileSync(join(root, 'a.txt'), 'a')
    const [r1, r2] = await Promise.all([
      copyEntry(root, 'a.txt', 'dest', opts),
      copyEntry(root, 'a.txt', 'dest', opts),
    ])
    const results = [r1, r2]
    expect(results.filter(r => r.ok).length).toBe(1)
    expect(results.filter(r => !r.ok && r.code === 'already-exists').length).toBe(1)
    expect(readdirSync(join(root, 'dest'))).toEqual(['a.txt'])
  })

  it('U26 并发 move 与 delete 同一源:一个成功,另一个 404/409,无异常', async () => {
    mkdirSync(join(root, 'dest'))
    writeFileSync(join(root, 'a.txt'), 'a')
    const [m, d] = await Promise.all([
      moveEntry(root, 'a.txt', 'dest', opts),
      deleteEntry(root, 'a.txt', opts),
    ])
    const okCount = [m, d].filter(r => r.ok).length
    expect(okCount).toBe(1)
    const failed = [m, d].find(r => !r.ok)
    expect(failed).toMatchObject({ code: 'not-found' })
    expect(existsSync(join(root, 'dest/a.txt')) !== existsSync(join(root, 'a.txt'))).toBe(true)
  })

  it('U27 targetDir 路径中段为指向根外的符号链接 → outside-workspace', async () => {
    writeFileSync(join(base, 'outside.txt'), 'secret')
    mkdirSync(join(base, 'outside-dir'))
    symlinkSync(join(base, 'outside-dir'), join(root, 'escape-dir'))
    writeFileSync(join(root, 'a.txt'), 'a')
    expect(await copyEntry(root, 'a.txt', 'escape-dir', opts)).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(existsSync(join(base, 'outside-dir/a.txt'))).toBe(false)
    // 指向根内目录的符号链接允许
    mkdirSync(join(root, 'real-dir'))
    symlinkSync(join(root, 'real-dir'), join(root, 'alias-dir'))
    expect(await copyEntry(root, 'a.txt', 'alias-dir', opts)).toMatchObject({ ok: true, path: 'alias-dir/a.txt' })
    expect(existsSync(join(root, 'real-dir/a.txt'))).toBe(true)
  })

  it('U28 成功/失败/异常后目标目录无 .eterna-upload-* 残留', async () => {
    mkdirSync(join(root, 'dest'))
    writeFileSync(join(root, 'a.txt'), 'a')
    await copyEntry(root, 'a.txt', 'dest', opts)
    await copyEntry(root, 'a.txt', 'dest', opts)
    const temp = join(base, 'tmp-upload')
    writeFileSync(temp, 'u')
    await uploadInto(root, 'dest', 'u.txt', temp, opts)
    writeFileSync(temp, 'u2')
    await uploadInto(root, 'dest', 'u.txt', temp, opts)
    // 异常路径:copyFile 抛错
    const boom = (): Promise<void> => Promise.reject(Object.assign(new Error('boom'), { code: 'EIO' }))
    writeFileSync(join(root, 'b.txt'), 'b')
    await copyEntry(root, 'b.txt', 'dest', { ...opts, copyFile: boom })
    const left = readdirSync(join(root, 'dest')).filter(name => name.startsWith('.eterna-upload-'))
    expect(left).toEqual([])
    expect(existsSync(temp)).toBe(false)
  })

  it('resolveWorkspaceRoot: scopeOf 优先、越界夹取、回退 accountRoot', async () => {
    const accountRootPath = join(base, 'bob')
    const wsIn = join(accountRootPath, 'ws1')
    mkdirSync(wsIn, { recursive: true })
    const outside = join(base, 'other-account')
    mkdirSync(outside, { recursive: true })
    const tenantRoot = base
    const scope = (workspaceRoot: string) => ({
      reflect: { get: (name: string) => name === 'workspaceFiles' ? { scopeOf: async () => ({ sessionId: 's1', workspaceRoot }) } : undefined },
      tenantRoot,
    })
    expect(await resolveWorkspaceRoot(scope(wsIn), { account: 'bob' }, 's1')).toMatchObject({
      ok: true, workspaceRoot: wsIn, source: 'scopeOf', clamped: false,
    })
    expect(await resolveWorkspaceRoot(scope(outside), { account: 'bob' }, 's1')).toMatchObject({
      ok: true, workspaceRoot: accountRootPath, source: 'scopeOf', clamped: true,
    })
    expect(await resolveWorkspaceRoot({ tenantRoot }, { account: 'bob' }, 's1')).toMatchObject({
      ok: true, workspaceRoot: accountRootPath, source: 'account', clamped: false,
    })
    expect(await resolveWorkspaceRoot({ tenantRoot, reflect: { get: () => ({ scopeOf: async () => { throw new Error('x') } }) } }, { account: 'bob' }, 's1')).toMatchObject({
      ok: true, workspaceRoot: accountRootPath, source: 'account',
    })
    // 非绝对路径/含 NUL 的 scope 视为不可用,回退 accountRoot
    expect(await resolveWorkspaceRoot(scope('relative/path'), { account: 'bob' }, 's1')).toMatchObject({ source: 'account' })
    expect(await resolveWorkspaceRoot({}, { account: 'bob' }, 's1')).toMatchObject({ ok: false, code: 'internal' })
  })

  it('withWorkspaceLock 同根串行、异根并行', async () => {
    const events: string[] = []
    const p1 = withWorkspaceLock(root, async () => {
      events.push('a-start')
      await new Promise(r => setTimeout(r, 20))
      events.push('a-end')
    })
    const p2 = withWorkspaceLock(root, async () => {
      events.push('b-start')
      events.push('b-end')
    })
    await Promise.all([p1, p2])
    expect(events).toEqual(['a-start', 'a-end', 'b-start', 'b-end'])
    const events2: string[] = []
    const other = join(base, 'other-root')
    mkdirSync(other)
    let releaseA!: () => void
    const slow = withWorkspaceLock(root, () => new Promise<void>((r) => { releaseA = r }))
    const fast = withWorkspaceLock(other, async () => { events2.push('other') })
    await fast
    expect(events2).toEqual(['other'])
    releaseA()
    await slow
  })
})

function unlinkSyncSafe(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // ignore
  }
}
