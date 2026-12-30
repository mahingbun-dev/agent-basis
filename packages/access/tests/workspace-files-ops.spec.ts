/**
 * workspace-files-ops 单元测试(78 号 §4.1 U01–U28):路径/文件名纯函数 + 临时目录上的
 * copy/move/delete/upload、锁串行、符号链接策略与临时文件清理。
 */
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  MAX_TREE_DEPTH, openRootDir, prepareRoots, removeEntryLenient,
} from '../src/workspace-files-fs.ts'
import {
  copyEntry, deleteEntry, moveEntry, parseRelPath, resolveWorkspaceRoot, sanitizeFileName,
  uploadInto, withWorkspaceLock, DEFAULT_MAX_ENTRIES, type OpsOptions,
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
    const bad: unknown[] = ['', '.', '..', '.eterna', '.eterna-upload-abc', 'CON', 'con.txt', 'PRN.md', 'AUX', 'NUL', 'COM1', 'com9.log', 'LPT1', 'lpt9.txt', 'a<b', 'a>b', 'a:b', 'a"b', 'a|b', 'a?b', 'a*b', 'x.', 'x ', 'dir/', 'a\u0000b', 'a\u0001b', '中'.repeat(86), 'a'.repeat(256), 42]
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
    const failCopy = (): Promise<void> => Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }))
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
    // 目标目录在 .eterna 内拒绝(403 forbidden;契约决策 #2:与 upload 一致)
    writeFileSync(join(root, 'x.txt'), 'x')
    expect(await copyEntry(root, 'x.txt', '.eterna', opts)).toMatchObject({ ok: false, code: 'forbidden', httpStatus: 403 })
    expect(await moveEntry(root, 'x.txt', '.eterna', opts)).toMatchObject({ ok: false, code: 'forbidden', httpStatus: 403 })
    expect(existsSync(join(root, '.eterna/x.txt'))).toBe(false)
    // OS 层解析后等于根的路径不可删(此处仅以合法相对路径无法构造,直接断言根保护已覆盖)
  })

  it('U19 delete 不存在', async () => {
    expect(await deleteEntry(root, 'nope', opts)).toMatchObject({ ok: false, code: 'not-found', httpStatus: 404 })
  })

  it('U20 delete 源符号链接一律 403 outside-workspace(A7);目录内符号链接只删链接本身', async () => {
    writeFileSync(join(root, 'target.txt'), 'keep')
    writeFileSync(join(base, 'outside.txt'), 'outside')
    symlinkSync(join(root, 'target.txt'), join(root, 'in-link'))
    symlinkSync(join(base, 'outside.txt'), join(root, 'out-link'))
    mkdirSync(join(root, 'dir'))
    symlinkSync(join(base, 'outside.txt'), join(root, 'dir/nested-link'))
    symlinkSync(join(root, 'target.txt'), join(root, 'dir/nested-in-link'))
    // 源 path 本身是符号链接:指向工作区内/外均 403,链接与目标都不动
    expect(await deleteEntry(root, 'in-link', opts)).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(await deleteEntry(root, 'out-link', opts)).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(lstatSync(join(root, 'in-link')).isSymbolicLink()).toBe(true)
    expect(lstatSync(join(root, 'out-link')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(root, 'target.txt'), 'utf8')).toBe('keep')
    expect(readFileSync(join(base, 'outside.txt'), 'utf8')).toBe('outside')
    // 删除目录时目录内符号链接只 unlink 链接本身,目标保留
    expect(await deleteEntry(root, 'dir', opts)).toMatchObject({ ok: true, path: 'dir' })
    expect(existsSync(join(root, 'dir'))).toBe(false)
    expect(readFileSync(join(root, 'target.txt'), 'utf8')).toBe('keep')
    expect(readFileSync(join(base, 'outside.txt'), 'utf8')).toBe('outside')
  })

  it('U20b copy/move/delete 对源符号链接一致 403 outside-workspace(指向内/外)', async () => {
    mkdirSync(join(root, 'dest'))
    writeFileSync(join(root, 'target.txt'), 'keep')
    writeFileSync(join(base, 'outside.txt'), 'outside')
    symlinkSync(join(root, 'target.txt'), join(root, 'in-link.txt'))
    symlinkSync(join(base, 'outside.txt'), join(root, 'out-link.txt'))
    for (const name of ['in-link.txt', 'out-link.txt']) {
      expect(await copyEntry(root, name, 'dest', opts)).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
      expect(await moveEntry(root, name, 'dest', opts)).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
      expect(await deleteEntry(root, name, opts)).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
      expect(lstatSync(join(root, name)).isSymbolicLink()).toBe(true)
    }
    expect(readdirSync(join(root, 'dest'))).toEqual([])
    expect(readFileSync(join(root, 'target.txt'), 'utf8')).toBe('keep')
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
    expect(await uploadInto(root, '.eterna', 'a.txt', temp, opts)).toMatchObject({ ok: false, code: 'forbidden', httpStatus: 403 })
    expect(await uploadInto(root, '.eterna/sub', 'a.txt', temp, opts)).toMatchObject({ ok: false, code: 'forbidden', httpStatus: 403 })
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

  it('U30 临时文件 0o600 → 最终权限(copy 保留源 mode / upload 0o644),无临时残留', async () => {
    mkdirSync(join(root, 'dest'))
    writeFileSync(join(root, 's.sh'), '#!/bin/sh\n')
    chmodSync(join(root, 's.sh'), 0o755)
    const seen: Array<{ event: string; path: string; mode: number | undefined }> = []
    const hook = (event: string, path: string): void => {
      if (event === 'chmod-final' || event === 'link' || event === 'create-temp') {
        let mode: number | undefined
        try { mode = lstatSync(path).mode & 0o777 } catch { mode = undefined }
        seen.push({ event, path, mode })
      }
    }
    expect(await copyEntry(root, 's.sh', 'dest', { ...opts, hook })).toMatchObject({ ok: true, path: 'dest/s.sh' })
    expect(statSync(join(root, 'dest/s.sh')).mode & 0o777).toBe(0o755)
    const tempCreated = seen.find(e => e.event === 'create-temp')
    expect(tempCreated?.path).toContain('.eterna-upload-')
    // create-temp 之后临时文件为 0o600(chmod-final 钩子触发时仍是 0o600,随后才 chmod)
    expect(seen.find(e => e.event === 'chmod-final')?.mode).toBe(0o600)
    expect(seen.some(e => e.event === 'link')).toBe(true)

    seen.length = 0
    const temp = join(base, 'tmp-up-mode')
    writeFileSync(temp, 'data')
    expect(await uploadInto(root, 'dest', 'u.txt', temp, { ...opts, hook })).toMatchObject({ ok: true, path: 'dest/u.txt' })
    expect(statSync(join(root, 'dest/u.txt')).mode & 0o777).toBe(0o644)
    expect(seen.find(e => e.event === 'chmod-final')?.mode).toBe(0o600)
    expect(readdirSync(join(root, 'dest')).filter(n => n.startsWith('.eterna-upload-'))).toEqual([])
  })

  it('U31 maxEntries:copy/move/delete 目录超限 → 413 too-large(默认 10000;含目录自身)', async () => {
    expect(DEFAULT_MAX_ENTRIES).toBe(10_000)
    mkdirSync(join(root, 'big/sub'), { recursive: true })
    writeFileSync(join(root, 'big/a.txt'), 'a')
    writeFileSync(join(root, 'big/sub/b.txt'), 'b')
    mkdirSync(join(root, 'dest'))
    const limit = { ...opts, maxEntries: 3 }
    // big 含 4 条目(big/sub/a.txt/b.txt)
    expect(await copyEntry(root, 'big', 'dest', limit)).toMatchObject({ ok: false, code: 'too-large', httpStatus: 413 })
    expect(existsSync(join(root, 'dest/big'))).toBe(false)
    expect(await moveEntry(root, 'big', 'dest', limit)).toMatchObject({ ok: false, code: 'too-large', httpStatus: 413 })
    expect(existsSync(join(root, 'big/a.txt'))).toBe(true)
    expect(existsSync(join(root, 'dest/big'))).toBe(false)
    // 4 条目上限时成功
    expect(await copyEntry(root, 'big', 'dest', { ...opts, maxEntries: 4 })).toMatchObject({ ok: true, path: 'dest/big', entries: 4 })
    // delete 超限:先计数再删除 → 413 too-large 且目录内容完全不变
    mkdirSync(join(root, 'bigdel/sub'), { recursive: true })
    writeFileSync(join(root, 'bigdel/a.txt'), 'a')
    writeFileSync(join(root, 'bigdel/sub/b.txt'), 'b')
    expect(await deleteEntry(root, 'bigdel', limit)).toMatchObject({ ok: false, code: 'too-large', httpStatus: 413 })
    expect(readdirSync(join(root, 'bigdel')).sort()).toEqual(['a.txt', 'sub'])
    expect(readFileSync(join(root, 'bigdel/a.txt'), 'utf8')).toBe('a')
    expect(readdirSync(join(root, 'bigdel/sub'))).toEqual(['b.txt'])
    expect(readFileSync(join(root, 'bigdel/sub/b.txt'), 'utf8')).toBe('b')
    // 4 条目上限时成功删除
    expect(await deleteEntry(root, 'bigdel', { ...opts, maxEntries: 4 })).toMatchObject({ ok: true, path: 'bigdel', entries: 4 })
    expect(existsSync(join(root, 'bigdel'))).toBe(false)
  })

  it('U31b 删除先计数:10 个文件的目录 maxEntries=5 → 413 且 10 个文件全部保留;符号链接子项同样计数', async () => {
    mkdirSync(join(root, 'many'))
    for (let i = 0; i < 10; i += 1) writeFileSync(join(root, 'many', `f${i}.txt`), 'x')
    const limit = { ...opts, maxEntries: 5 }
    expect(await deleteEntry(root, 'many', limit)).toMatchObject({ ok: false, code: 'too-large', httpStatus: 413 })
    expect(readdirSync(join(root, 'many')).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `f${i}.txt`).sort())
    expect(await deleteEntry(root, 'many', { ...opts, maxEntries: 11 })).toMatchObject({ ok: true, path: 'many', entries: 11 })
    expect(existsSync(join(root, 'many'))).toBe(false)
    // 目录内符号链接也计入(与删除时 unlink 实际条目同口径):链接自身 + 2 文件 = 3 条目(链接目标不计入)
    mkdirSync(join(root, 'withlink/sub'), { recursive: true })
    writeFileSync(join(root, 'withlink/a.txt'), 'a')
    writeFileSync(join(root, 'withlink/sub/b.txt'), 'b')
    symlinkSync(join(base, 'outside-target.txt'), join(root, 'withlink/lnk'))
    expect(await deleteEntry(root, 'withlink', { ...opts, maxEntries: 4 })).toMatchObject({ ok: false, code: 'too-large', httpStatus: 413 })
    expect(readdirSync(join(root, 'withlink')).sort()).toEqual(['a.txt', 'lnk', 'sub'])
    expect(lstatSync(join(root, 'withlink/lnk')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(root, 'withlink/a.txt'), 'utf8')).toBe('a')
    expect(await deleteEntry(root, 'withlink', { ...opts, maxEntries: 5 })).toMatchObject({ ok: true, path: 'withlink', entries: 5 })
  })

  it('U46 目录树内部深度上限:128 层合法、129 层 → 413 too-large;move 注入 EXDEV 走回退路径同样无目标残留、不改动源', async () => {
    expect(MAX_TREE_DEPTH).toBe(128)
    const buildTree = (top: string, childDirs: number): void => {
      mkdirSync(join(root, top))
      const old = process.cwd()
      process.chdir(join(root, top))
      try {
        for (let i = 0; i < childDirs; i += 1) {
          mkdirSync('d')
          process.chdir('d')
        }
        writeFileSync('leaf.txt', 'leaf')
      } finally {
        process.chdir(old)
      }
    }
    const treeRoot = (top: string, dirs: number): string => {
      let p = join(root, top)
      for (let i = 0; i < dirs; i += 1) p = join(p, 'd')
      return p
    }
    // 注入 rename 跨设备失败(EXDEV),强制 move 走 copy+删源回退路径;用例结束在 finally 恢复 mock
    let exdevCalls = 0
    const exdevRename = (): Promise<void> => {
      exdevCalls += 1
      return Promise.reject(Object.assign(new Error('EXDEV'), { code: 'EXDEV' }))
    }
    const originalOpts = opts
    opts = { ...opts, rename: exdevRename }
    try {
      // ok128:顶层 gen(深度 0)+ 128 层嵌套 d(d#127 深度 128)+ leaf.txt(继承深度 128)
      buildTree('gen', MAX_TREE_DEPTH)
      mkdirSync(join(root, 'dest'))
      // gen 含 1 个顶层目录 + 128 个嵌套目录 + 1 个 leaf = 130 条目
      expect(await copyEntry(root, 'gen', 'dest', opts)).toMatchObject({ ok: true, path: 'dest/gen', entries: 2 + MAX_TREE_DEPTH })
      expect(await moveEntry(root, 'gen', 'dest', opts)).toMatchObject({ ok: false, code: 'already-exists', httpStatus: 409 })
      expect(await deleteEntry(root, 'dest/gen', opts)).toMatchObject({ ok: true, path: 'dest/gen', entries: 2 + MAX_TREE_DEPTH })
      expect(existsSync(join(root, 'dest/gen'))).toBe(false)
      // 128 层目录 move:rename 注入 EXDEV → 经回退 copy+删源移动成功,源消失,目标 128 层结构与内容完整一致
      expect(await moveEntry(root, 'gen', 'dest', opts)).toMatchObject({ ok: true, path: 'dest/gen', entries: 2 + MAX_TREE_DEPTH })
      expect(exdevCalls).toBe(1)
      expect(existsSync(join(root, 'gen'))).toBe(false)
      const movedLeafDir = treeRoot('dest/gen', MAX_TREE_DEPTH)
      expect(statSync(movedLeafDir).isDirectory()).toBe(true)
      expect(readdirSync(movedLeafDir)).toEqual(['leaf.txt'])
      expect(readFileSync(join(movedLeafDir, 'leaf.txt'), 'utf8')).toBe('leaf')
      expect(await deleteEntry(root, 'dest/gen', opts)).toMatchObject({ ok: true, path: 'dest/gen', entries: 2 + MAX_TREE_DEPTH })
      expect(existsSync(join(root, 'dest/gen'))).toBe(false)

      // over129:顶层 gen2(深度 0)+ 129 层嵌套 d(d#128 深度 129)+ leaf.txt
      buildTree('gen2', MAX_TREE_DEPTH + 1)
      expect(await copyEntry(root, 'gen2', 'dest', opts)).toMatchObject({ ok: false, code: 'too-large', httpStatus: 413 })
      expect(existsSync(join(root, 'dest/gen2'))).toBe(false)
      // 129 层目录 move:计数预检先于 rename 拒绝(未触发 EXDEV 注入),源完整保留、目标无残留
      expect(await moveEntry(root, 'gen2', 'dest', opts)).toMatchObject({ ok: false, code: 'too-large', httpStatus: 413 })
      expect(exdevCalls).toBe(1)
      expect(readdirSync(join(root, 'dest'))).toEqual([])
      expect(existsSync(join(root, 'gen2'))).toBe(true)
      const preservedLeafDir = treeRoot('gen2', MAX_TREE_DEPTH + 1)
      expect(statSync(preservedLeafDir).isDirectory()).toBe(true)
      expect(readFileSync(join(preservedLeafDir, 'leaf.txt'), 'utf8')).toBe('leaf')
      expect(await deleteEntry(root, 'gen2', opts)).toMatchObject({ ok: false, code: 'too-large', httpStatus: 413 })
      // 深度超限时删除不改动任何内容:顶层目录、逐层目录与 leaf 全部保留
      expect(existsSync(join(root, 'gen2'))).toBe(true)
      let probe = join(root, 'gen2')
      for (let i = 0; i < MAX_TREE_DEPTH + 1; i += 1) {
        probe = join(probe, 'd')
        expect(existsSync(probe)).toBe(true)
      }
      expect(readFileSync(join(probe, 'leaf.txt'), 'utf8')).toBe('leaf')
    } finally {
      opts = originalOpts
    }
    // mock 已恢复:opts 回到注入前的对象,rename 注入字段为 undefined
    expect(opts).toBe(originalOpts)
    expect(opts.rename).toBeUndefined()
  }, 30_000)

  it('U47 清理递归深度上限:removeEntryLenient 对超过 128 层的深层树停止下探且不抛错', async () => {
    // victim 深度 0;d#127 为深度 128 的目录:其直接子文件 boundary.txt 被清理,
    // d#128 为深度 129 的目录:不打开/不下探,其子项 deeper.txt 与更深 leaf 均保留;不抛错、不越界
    mkdirSync(join(root, 'victim'))
    const old = process.cwd()
    process.chdir(join(root, 'victim'))
    try {
      for (let i = 0; i < 135; i += 1) {
        mkdirSync('d')
        process.chdir('d')
        if (i === 127) writeFileSync('boundary.txt', 'boundary')
        if (i === 128) writeFileSync('deeper.txt', 'deeper')
      }
      writeFileSync('leaf.txt', 'leaf')
    } finally {
      process.chdir(old)
    }
    const roots = await prepareRoots(root, opts.accountRoot)
    const rootHandle = await openRootDir(roots.workspaceRoot, roots)
    try {
      await removeEntryLenient(rootHandle, 'victim', roots)
    } finally {
      await rootHandle.close()
    }
    let at128 = join(root, 'victim')
    for (let i = 0; i < 128; i += 1) at128 = join(at128, 'd')
    // d#127(深度 128)内的直接子文件被清理
    expect(existsSync(join(at128, 'boundary.txt'))).toBe(false)
    // d#128(深度 129)不打开/不下探,其子项与更深 leaf 均保留
    const at129 = join(at128, 'd')
    expect(existsSync(join(at129, 'deeper.txt'))).toBe(true)
    let probe = at129
    for (let i = 0; i < 6; i += 1) probe = join(probe, 'd')
    expect(readFileSync(join(probe, 'leaf.txt'), 'utf8')).toBe('leaf')
  })

  it('U32 锁按账号根(accountRoot)串行:同账号不同 workspaceRoot 也串行,不同账号并行', async () => {
    const otherRoot = join(accountRoot, 'ws2')
    mkdirSync(otherRoot)
    const events: string[] = []
    let release!: () => void
    const slow = withWorkspaceLock(accountRoot, () => new Promise<void>((r) => { release = r }))
    const sameAccount = withWorkspaceLock(accountRoot, async () => { events.push('same-account') })
    const bobAccount = join(base, 'bob-ws')
    mkdirSync(bobAccount)
    const otherAccount = withWorkspaceLock(bobAccount, async () => { events.push('other-account') })
    await otherAccount
    expect(events).toEqual(['other-account'])
    // 同账号第二个操作排队等待,不因 workspaceRoot 不同而并行
    await new Promise(r => setTimeout(r, 10))
    expect(events).toEqual(['other-account'])
    release()
    await Promise.all([slow, sameAccount])
    expect(events).toEqual(['other-account', 'same-account'])
    // 同账号不同会话目录经 ops 调用同样串行(一个先完成)
    writeFileSync(join(root, 'a.txt'), 'a')
    mkdirSync(join(otherRoot, 'dest'))
    writeFileSync(join(otherRoot, 'b.txt'), 'b')
    mkdirSync(join(root, 'dest'))
    const [r1, r2] = await Promise.all([
      copyEntry(root, 'a.txt', 'dest', opts),
      copyEntry(otherRoot, 'b.txt', 'dest', opts),
    ])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
  })

  it('U33 竞争窗口:校验后替换目标目录为指向账号外目录的符号链接 → 零账号外写入/读出/删除', async () => {
    const bobDir = join(base, 'bob')
    mkdirSync(bobDir)
    writeFileSync(join(bobDir, 'secret.txt'), 'bob-secret')
    mkdirSync(join(root, 'target'))
    writeFileSync(join(root, 'src.txt'), 'alice-src')
    const swapToOutside = (): void => {
      try {
        rmSync(join(root, 'target'), { recursive: true, force: true })
        symlinkSync(bobDir, join(root, 'target'))
      } catch {
        // 已在本轮注入过
      }
    }
    // 1) copy 文件:在目标目录创建临时文件钩子处替换 target → 句柄失效/外指,必须拒绝且不写 bob
    let injected = false
    const copyRes = await copyEntry(root, 'src.txt', 'target', {
      ...opts,
      hook: (event) => {
        if (!injected && event === 'create-temp') { injected = true; swapToOutside() }
      },
    })
    expect(injected).toBe(true)
    expect(copyRes).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(readdirSync(bobDir)).toEqual(['secret.txt'])

    // 2) move 文件:在 rename 钩子处替换目标目录 → 拒绝,源/目标/账号外均不变
    rmSync(join(root, 'target'), { recursive: true, force: true })
    mkdirSync(join(root, 'target'))
    writeFileSync(join(root, 'm.txt'), 'move-me')
    let moveInjected = false
    const moveRes = await moveEntry(root, 'm.txt', 'target', {
      ...opts,
      hook: (event) => {
        if (!moveInjected && event === 'rename') { moveInjected = true; swapToOutside() }
      },
    })
    expect(moveInjected).toBe(true)
    expect(moveRes).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(readdirSync(bobDir)).toEqual(['secret.txt'])
    // 源仍在原处(未被执行 rename)
    expect(readFileSync(join(root, 'm.txt'), 'utf8')).toBe('move-me')
    expect(existsSync(join(bobDir, 'm.txt'))).toBe(false)
  })

  it('U34 竞争窗口:源文件/源目录子项在校验后被替换为越界符号链接 → 不读出账号外内容', async () => {
    const bobDir = join(base, 'bob')
    mkdirSync(bobDir)
    writeFileSync(join(bobDir, 'secret.txt'), 'bob-secret')
    mkdirSync(join(root, 'dest'))
    writeFileSync(join(root, 'src.txt'), 'alice')
    // 校验后、打开源文件前替换源为指向 bob 的符号链接
    const swapSrc = (): void => {
      try {
        rmSync(join(root, 'src.txt'), { force: true })
        symlinkSync(join(bobDir, 'secret.txt'), join(root, 'src.txt'))
      } catch {
        // ignore
      }
    }
    let injected = false
    const res = await copyEntry(root, 'src.txt', 'dest', {
      ...opts,
      hook: (event) => {
        if (!injected && event === 'open-file') { injected = true; swapSrc() }
      },
    })
    expect(injected).toBe(true)
    // 校验后源被替换为指向账号外的符号链接 → O_NOFOLLOW 拒绝,且未读出 bob 内容
    expect(res).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(readdirSync(join(root, 'dest'))).toEqual([])
    expect(readdirSync(join(bobDir))).toEqual(['secret.txt'])
  })

  it('U35 竞争窗口:目录复制/删除在子目录层替换子项为越界符号链接 → 零账号外读写删', async () => {
    const bobDir = join(base, 'bob')
    mkdirSync(bobDir)
    writeFileSync(join(bobDir, 'secret.txt'), 'bob-secret')
    mkdirSync(join(bobDir, 'sub'))
    writeFileSync(join(bobDir, 'sub/x.txt'), 'bob-x')
    // 目录复制:进入源子目录后把子项替换成指向 bob 的目录链接 → 跳过或以句柄拒绝,不读 bob
    mkdirSync(join(root, 'srcdir/subdir'), { recursive: true })
    writeFileSync(join(root, 'srcdir/subdir/inner.txt'), 'inner')
    mkdirSync(join(root, 'dest'))
    let injected = false
    const copyRes = await copyEntry(root, 'srcdir', 'dest', {
      ...opts,
      hook: (event, path) => {
        if (!injected && event === 'lstat' && path.includes('inner.txt')) {
          injected = true
          rmSync(join(root, 'srcdir/subdir/inner.txt'), { force: true })
          symlinkSync(join(bobDir, 'secret.txt'), join(root, 'srcdir/subdir/inner.txt'))
        }
      },
    })
    expect(injected).toBe(true)
    // 目录内符号链接按策略跳过并计数,不读取 bob 内容
    expect(copyRes).toMatchObject({ ok: true, path: 'dest/srcdir', skippedLinks: 1 })
    expect(existsSync(join(root, 'dest/srcdir/subdir/inner.txt'))).toBe(false)
    expect(readdirSync(join(bobDir)).sort()).toEqual(['secret.txt', 'sub'])

    // 目录删除:删除子目录内条目时把子目录替换为指向 bob/sub 的符号链接 → 不删 bob
    mkdirSync(join(root, 'deldir/child'), { recursive: true })
    writeFileSync(join(root, 'deldir/child/data.txt'), 'data')
    let delInjected = false
    const delRes = await deleteEntry(root, 'deldir', {
      ...opts,
      hook: (event) => {
        if (!delInjected && event === 'unlink') {
          delInjected = true
          rmSync(join(root, 'deldir/child'), { recursive: true, force: true })
          symlinkSync(join(bobDir, 'sub'), join(root, 'deldir/child'))
        }
      },
    })
    expect(delInjected).toBe(true)
    // 句柄复核发现路径被替换(fd realpath 变化)→ fail-closed outside-workspace,绝不跟随符号链接删除 bob 内容
    expect(delRes).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(readFileSync(join(bobDir, 'sub/x.txt'), 'utf8')).toBe('bob-x')
    expect(readdirSync(join(bobDir, 'sub'))).toEqual(['x.txt'])
  })

  it('U36 竞争窗口:删除目录后目标目录被替换为指向账号外的符号链接 → 不删除 bob 内容', async () => {
    const bobDir = join(base, 'bob')
    mkdirSync(join(bobDir, 'victim'), { recursive: true })
    writeFileSync(join(bobDir, 'victim/keep.txt'), 'keep')
    mkdirSync(join(root, 'victim/sub'), { recursive: true })
    writeFileSync(join(root, 'victim/sub/a.txt'), 'a')
    let injected = false
    const res = await deleteEntry(root, 'victim', {
      ...opts,
      hook: (event) => {
        if (!injected && event === 'delete-open-dir') {
          injected = true
          rmSync(join(root, 'victim'), { recursive: true, force: true })
          symlinkSync(join(bobDir, 'victim'), join(root, 'victim'))
        }
      },
    })
    expect(injected).toBe(true)
    expect(res).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(readFileSync(join(bobDir, 'victim/keep.txt'), 'utf8')).toBe('keep')
    expect(lstatSync(join(root, 'victim')).isSymbolicLink()).toBe(true)
  })

  it('U37 竞争窗口:upload 目标目录在创建临时文件后被替换为越界符号链接 → 拒绝且不写账号外', async () => {
    const bobDir = join(base, 'bob')
    mkdirSync(bobDir)
    mkdirSync(join(root, 'docs'))
    const temp = join(base, 'tmp-up-race')
    writeFileSync(temp, 'payload')
    let injected = false
    const res = await uploadInto(root, 'docs', 'up.txt', temp, {
      ...opts,
      hook: (event) => {
        if (!injected && event === 'create-temp') {
          injected = true
          rmSync(join(root, 'docs'), { recursive: true, force: true })
          symlinkSync(bobDir, join(root, 'docs'))
        }
      },
    })
    expect(injected).toBe(true)
    expect(res).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(readdirSync(bobDir)).toEqual([])
    expect(existsSync(temp)).toBe(false)
  })

  it('U38 竞争窗口:目录 copy 在写入子文件前替换目标子目录/父目录 → 拒绝且不写账号外', async () => {
    const bobDir = join(base, 'bob')
    mkdirSync(bobDir)
    mkdirSync(join(root, 'srcdir/sub'), { recursive: true })
    writeFileSync(join(root, 'srcdir/sub/a.txt'), 'a')
    mkdirSync(join(root, 'dest'))
    // 复制进入子目录后、写子文件前,把 dest 整体替换为指向 bob 的符号链接
    let injected = false
    const res = await copyEntry(root, 'srcdir', 'dest', {
      ...opts,
      hook: (event) => {
        if (!injected && event === 'create-temp') {
          injected = true
          rmSync(join(root, 'dest'), { recursive: true, force: true })
          symlinkSync(bobDir, join(root, 'dest'))
        }
      },
    })
    expect(injected).toBe(true)
    expect(res).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(readdirSync(bobDir)).toEqual([])
  })

  it('U39 竞争窗口:删除目录时在更深子目录层替换子目录为越界符号链接 → 不删账号外内容', async () => {
    const bobDir = join(base, 'bob')
    mkdirSync(join(bobDir, 'deep/child'), { recursive: true })
    writeFileSync(join(bobDir, 'deep/child/keep.txt'), 'keep')
    mkdirSync(join(root, 'tree/level/deep'), { recursive: true })
    writeFileSync(join(root, 'tree/level/deep/x.txt'), 'x')
    let injected = false
    const res = await deleteEntry(root, 'tree', {
      ...opts,
      hook: (event) => {
        if (!injected && event === 'unlink') {
          injected = true
          rmSync(join(root, 'tree/level/deep'), { recursive: true, force: true })
          symlinkSync(join(bobDir, 'deep'), join(root, 'tree/level/deep'))
        }
      },
    })
    expect(injected).toBe(true)
    expect(readFileSync(join(bobDir, 'deep/child/keep.txt'), 'utf8')).toBe('keep')
    expect(res).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(existsSync(join(root, 'tree/level/deep'))).toBe(true)
    expect(lstatSync(join(root, 'tree/level/deep')).isSymbolicLink()).toBe(true)
  })

  it('U40 回归:chmod 前临时文件被替换为指向账号外的符号链接 → fchmod 拒绝,账号外权限/内容不变,无残留', async () => {
    const bobDir = join(base, 'bob')
    mkdirSync(bobDir)
    const bobFile = join(bobDir, 'secret.txt')
    writeFileSync(bobFile, 'bob-secret')
    chmodSync(bobFile, 0o600)
    mkdirSync(join(root, 'docs'))
    writeFileSync(join(root, 'src777.txt'), 'alice')
    chmodSync(join(root, 'src777.txt'), 0o777)
    // copy 文件:chmod-final 钩子处把临时名替换成指向 bob 文件的符号链接
    let injected = false
    const res = await copyEntry(root, 'src777.txt', 'docs', {
      ...opts,
      hook: (event, path) => {
        if (!injected && event === 'chmod-final' && path.endsWith('.tmp')) {
          injected = true
          rmSync(path, { force: true })
          symlinkSync(bobFile, path)
        }
      },
    })
    expect(injected).toBe(true)
    expect(res).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(statSync(bobFile).mode & 0o777).toBe(0o600)
    expect(readFileSync(bobFile, 'utf8')).toBe('bob-secret')
    expect(existsSync(join(root, 'docs/src777.txt'))).toBe(false)
    expect(readdirSync(join(root, 'docs')).filter(n => n.startsWith('.eterna-upload-'))).toEqual([])

    // upload:同一替换场景同样拒绝
    const temp = join(base, 'tmp-up-chmod')
    writeFileSync(temp, 'payload')
    let upInjected = false
    const up = await uploadInto(root, 'docs', 'up.txt', temp, {
      ...opts,
      hook: (event, path) => {
        if (!upInjected && event === 'chmod-final' && path.endsWith('.tmp')) {
          upInjected = true
          rmSync(path, { force: true })
          symlinkSync(bobFile, path)
        }
      },
    })
    expect(upInjected).toBe(true)
    expect(up).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(statSync(bobFile).mode & 0o777).toBe(0o600)
    expect(readFileSync(bobFile, 'utf8')).toBe('bob-secret')
    expect(existsSync(join(root, 'docs/up.txt'))).toBe(false)
    expect(existsSync(temp)).toBe(false)
    expect(readdirSync(join(root, 'docs')).filter(n => n.startsWith('.eterna-upload-'))).toEqual([])
  })

  it('U41 回归:目录 copy 的 chmod 前目标目录被替换为符号链接 → 拒绝并清理,账号外目录权限/内容不变,目标无残留', async () => {
    const bobVictim = join(base, 'bob', 'victimdir')
    mkdirSync(bobVictim, { recursive: true })
    writeFileSync(join(bobVictim, 'keep.txt'), 'keep')
    chmodSync(bobVictim, 0o700)
    mkdirSync(join(root, 'docs'))
    mkdirSync(join(root, 'srcdir777'), { recursive: true })
    writeFileSync(join(root, 'srcdir777/a.txt'), 'a')
    chmodSync(join(root, 'srcdir777'), 0o777)
    let injected = false
    const res = await copyEntry(root, 'srcdir777', 'docs', {
      ...opts,
      hook: (event, path) => {
        if (!injected && event === 'chmod-final' && path.endsWith('/srcdir777')) {
          injected = true
          renameSync(join(root, 'docs/srcdir777'), join(root, 'docs/srcdir777.away'))
          symlinkSync(bobVictim, path)
        }
      },
    })
    expect(injected).toBe(true)
    expect(res).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(statSync(bobVictim).mode & 0o777).toBe(0o700)
    expect(readFileSync(join(bobVictim, 'keep.txt'), 'utf8')).toBe('keep')
    expect(readdirSync(bobVictim)).toEqual(['keep.txt'])
    // 目标名残留的符号链接被清理(只 unlink 链接本身,不跟随)
    expect(existsSync(join(root, 'docs/srcdir777'))).toBe(false)
    expect(readdirSync(join(root, 'docs')).filter(n => n.startsWith('.eterna-upload-'))).toEqual([])
    rmSync(join(root, 'docs/srcdir777.away'), { recursive: true, force: true })
  })

  it('U42 回归:清理已复制目录时目标目录被替换为符号链接 → 句柄递归拒绝跟随,账号外内容不变,无残留', async () => {
    const bobDir = join(base, 'bob')
    mkdirSync(join(bobDir, 'sub'), { recursive: true })
    writeFileSync(join(bobDir, 'keep.txt'), 'bob-keep')
    writeFileSync(join(bobDir, 'sub/x.txt'), 'bob-x')
    const bobBefore = readdirSync(bobDir).sort()
    mkdirSync(join(root, 'src/sub'), { recursive: true })
    writeFileSync(join(root, 'src/a.txt'), 'a')
    writeFileSync(join(root, 'src/sub/c.txt'), 'c')
    mkdirSync(join(root, 'dest'))
    let injected = false
    // maxEntries=2:复制 src/a.txt 后子目录超限 → 触发清理 dest/src;清理打开目标目录前替换为符号链接
    const res = await copyEntry(root, 'src', 'dest', {
      ...opts,
      maxEntries: 2,
      hook: (event) => {
        if (!injected && event === 'remove-open-dir') {
          injected = true
          renameSync(join(root, 'dest/src'), join(root, 'dest/src.away'))
          symlinkSync(bobDir, join(root, 'dest/src'))
        }
      },
    })
    expect(injected).toBe(true)
    expect(res).toMatchObject({ ok: false, code: 'too-large', httpStatus: 413 })
    expect(readdirSync(bobDir).sort()).toEqual(bobBefore)
    expect(readFileSync(join(bobDir, 'keep.txt'), 'utf8')).toBe('bob-keep')
    expect(readFileSync(join(bobDir, 'sub/x.txt'), 'utf8')).toBe('bob-x')
    // 目标名残留的符号链接被清理
    expect(existsSync(join(root, 'dest/src'))).toBe(false)
    expect(readdirSync(join(root, 'dest')).filter(n => n.startsWith('.eterna-upload-'))).toEqual([])
    rmSync(join(root, 'dest/src.away'), { recursive: true, force: true })
  })

  it('U42b 回归:removeEntryLenient 清理期间目标目录被整体换为符号链接 → 句柄递归只清理原目录,绝不越界删他账号', async () => {
    const bobDir = join(base, 'bob')
    mkdirSync(join(bobDir, 'sub'), { recursive: true })
    writeFileSync(join(bobDir, 'keep.txt'), 'bob-keep')
    writeFileSync(join(bobDir, 'sub/x.txt'), 'bob-x')
    mkdirSync(join(root, 'victim/sub'), { recursive: true })
    writeFileSync(join(root, 'victim/a.txt'), 'a')
    writeFileSync(join(root, 'victim/sub/c.txt'), 'c')
    const roots = await prepareRoots(root, opts.accountRoot)
    const rootHandle = await openRootDir(roots.workspaceRoot, roots)
    let injected = false
    try {
      await removeEntryLenient(rootHandle, 'victim', roots, (event, path) => {
        if (!injected && event === 'remove-lstat' && path.endsWith('/sub')) {
          injected = true
          renameSync(join(root, 'victim'), join(root, 'victim.away'))
          symlinkSync(bobDir, join(root, 'victim'))
        }
      })
    } finally {
      await rootHandle.close()
    }
    expect(injected).toBe(true)
    expect(readdirSync(bobDir).sort()).toEqual(['keep.txt', 'sub'])
    expect(readFileSync(join(bobDir, 'keep.txt'), 'utf8')).toBe('bob-keep')
    expect(readFileSync(join(bobDir, 'sub/x.txt'), 'utf8')).toBe('bob-x')
    // 目标名残留的符号链接被清理;原目录对象(被外部重命名为 victim.away)部分清理后由测试移除
    expect(existsSync(join(root, 'victim'))).toBe(false)
    rmSync(join(root, 'victim.away'), { recursive: true, force: true })
  })

  it('U43 回归:.eterna 真实路径保护:根内符号链接 alias → .eterna 的 upload/copy/move/delete 全部拒绝', async () => {
    mkdirSync(join(root, '.eterna/sub'), { recursive: true })
    writeFileSync(join(root, '.eterna/state.db'), 'STATE')
    mkdirSync(join(root, 'docs'))
    writeFileSync(join(root, 'f.txt'), 'f')
    symlinkSync(join(root, '.eterna'), join(root, 'alias'))
    // upload 目标目录 alias → 403 forbidden,临时文件删除,不落 .eterna
    const temp = join(base, 'tmp-eterna-alias')
    writeFileSync(temp, 'payload')
    expect(await uploadInto(root, 'alias', 'x.txt', temp, opts)).toMatchObject({ ok: false, code: 'forbidden', httpStatus: 403 })
    expect(existsSync(temp)).toBe(false)
    expect(existsSync(join(root, '.eterna/x.txt'))).toBe(false)
    // upload 子目录 alias/sub → 403 forbidden
    const temp2 = join(base, 'tmp-eterna-alias2')
    writeFileSync(temp2, 'payload')
    expect(await uploadInto(root, 'alias/sub', 'x.txt', temp2, opts)).toMatchObject({ ok: false, code: 'forbidden', httpStatus: 403 })
    expect(existsSync(join(root, '.eterna/sub/x.txt'))).toBe(false)
    // copy 目标目录 alias → 403 forbidden
    expect(await copyEntry(root, 'f.txt', 'alias', opts)).toMatchObject({ ok: false, code: 'forbidden', httpStatus: 403 })
    expect(existsSync(join(root, '.eterna/f.txt'))).toBe(false)
    // copy 源 alias/state.db → 403 forbidden
    expect(await copyEntry(root, 'alias/state.db', 'docs', opts)).toMatchObject({ ok: false, code: 'forbidden', httpStatus: 403 })
    expect(existsSync(join(root, 'docs/state.db'))).toBe(false)
    // move 源 alias/state.db → 403 forbidden
    expect(await moveEntry(root, 'alias/state.db', 'docs', opts)).toMatchObject({ ok: false, code: 'forbidden', httpStatus: 403 })
    expect(existsSync(join(root, 'docs/state.db'))).toBe(false)
    // delete alias/state.db → 400 invalid-delete
    expect(await deleteEntry(root, 'alias/state.db', opts)).toMatchObject({ ok: false, code: 'invalid-delete', httpStatus: 400 })
    // 删除 alias 链接本身仍按 A7 拒绝 403 outside-workspace
    expect(await deleteEntry(root, 'alias', opts)).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(lstatSync(join(root, 'alias')).isSymbolicLink()).toBe(true)
    // .eterna 内容完好
    expect(readFileSync(join(root, '.eterna/state.db'), 'utf8')).toBe('STATE')
    expect(existsSync(join(root, '.eterna/sub'))).toBe(true)
  })

  it('U44 回归:upload 临时文件是符号链接/非普通文件 → 拒绝且不读出目标内容', async () => {
    mkdirSync(join(root, 'docs'))
    const bobFile = join(base, 'bob-secret.txt')
    writeFileSync(bobFile, 'BOB')
    const tmpLink = join(base, 'tmp-link')
    symlinkSync(bobFile, tmpLink)
    const res = await uploadInto(root, 'docs', 'l.txt', tmpLink, opts)
    expect(res).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(readFileSync(bobFile, 'utf8')).toBe('BOB')
    expect(readdirSync(join(root, 'docs'))).toEqual([])
    // 临时路径为目录 → 同样拒绝
    const tmpDir = join(base, 'tmp-dir')
    mkdirSync(tmpDir)
    const dirRes = await uploadInto(root, 'docs', 'd.txt', tmpDir, opts)
    expect(dirRes).toMatchObject({ ok: false, code: 'outside-workspace', httpStatus: 403 })
    expect(readdirSync(join(root, 'docs'))).toEqual([])
  })

  it('U45 路径段数上限:128 段合法、129 段 invalid-path', () => {
    const segs128 = Array.from({ length: 128 }, (_, i) => `d${i}`)
    expect(parseRelPath(segs128.join('/'))).toMatchObject({ ok: true })
    const segs129 = Array.from({ length: 129 }, (_, i) => `d${i}`)
    expect(parseRelPath(segs129.join('/'))).toEqual({ ok: false, code: 'invalid-path' })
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
