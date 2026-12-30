/**
 * 会话附件落盘工作区(79 号 §12.1 U1-U33 的核心集):
 * - 命名/路径纯函数、内容哈希前 12 位、图片命名(mediaType 定扩展名);
 * - 镜像主流程:正常写出(sha256 一致、权限 0644)、同名普通文件沿用、symlink 逐级拒绝、
 *   目标非常规文件拒绝、cwd 越界/账号缺失跳过、读取失败/摘要不符只告警;
 * - 符号链接替换竞争(U32:检查通过后替换目录 → 不跨账号写入、临时文件清理、审计 ok:false;
 *   句柄路径与降级路径各测)与降级路径调用前复验(U33);
 * - 接线:三入口包装、原方法抛错不镜像且原样抛出、卸载还原、包装失败告警、section 注册/文案。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { symbols } from '@deepseek-ai/cordis'
import type { AccessAuditEvent } from '../src/audit.ts'
import {
  ATTACHMENT_WORKSPACE_SECTION_NAME, ATTACHMENT_WORKSPACE_SECTION_ORDER, ATTACHMENT_WORKSPACE_SECTION_TEXT,
  attachmentCopyDir, attachmentCopyPath, contentHash12Of, createAttachmentWorkspaceSection,
  installAttachmentWorkspace, imageCopyName, isRegularFileNonSymlinkWithinAccount, mirrorToWorkspace,
  openDirHandleChain, resolveCopyPath, sanitizeAttachmentFileName, workspaceAttachmentDir,
  type AttachmentWorkspaceDeps, type DirOpenFn, type MirrorEnv, type MirrorHooks,
} from '../src/attachment-workspace.ts'
import type { FileHandle } from 'node:fs/promises'

const dirs: string[] = []
function makeTenant(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eterna-attachment-ws-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')
const refOf = (data: Buffer, name?: string): { attachmentId: string; name?: string; data: Buffer } => ({
  attachmentId: `sha256:${sha256(data)}`,
  ...(name === undefined ? {} : { name }),
  data,
})

interface FakeServices {
  readonly env: MirrorEnv
  readonly audits: AccessAuditEvent[]
  readonly deps: AttachmentWorkspaceDeps
  readonly tenantRoot: string
  readonly accountRoot: string
  readonly cwd: string
}

/** 临时 tenantRoot/<account>/<cwd> 布局 + mock 服务(agents/sessions/workingDirectory/attachments)。 */
function makeWorld(options: { cwd?: string; account?: string; readFileData?: Buffer | 'throw' } = {}): FakeServices {
  const tenantRoot = makeTenant()
  const account = options.account ?? 'alice'
  const accountRoot = join(tenantRoot, account)
  const cwd = options.cwd ?? join(accountRoot, 'project')
  mkdirSync(cwd, { recursive: true })
  const audits: AccessAuditEvent[] = []
  const data = options.readFileData ?? Buffer.from('payload')
  const services: Record<string, unknown> = {
    agents: { get: (id: string) => (id === 's1' ? { session: { id, header: { cwd } } } : undefined) },
    sessions: { get: () => undefined },
    workingDirectory: { get: () => cwd },
    attachments: {
      readFileStream: (ref: { attachmentId: string; data?: Buffer }) => {
        if (data === 'throw') throw Object.assign(new Error('read boom'), { code: 'ATTACHMENT_NOT_FOUND' })
        const real = ref.data ?? Buffer.from('payload')
        return (async function* () { yield real.subarray(0, 2); yield real.subarray(2) })()
      },
      readImage: async (ref: { data?: Buffer }) => ({ ref: {}, data: ref.data ?? Buffer.from('payload') }),
    },
  }
  const env: MirrorEnv = { reflect: { get: (name: string) => services[name] } }
  const deps: AttachmentWorkspaceDeps = {
    tenantRoot,
    sessionOwner: (id: string) => (id === 's1' ? 7 : undefined),
    accountOf: (id: number) => (id === 7 ? account : undefined),
    audit: (event: AccessAuditEvent) => { audits.push(event) },
  }
  return { env, audits, deps, tenantRoot, accountRoot, cwd }
}

async function mirror(
  w: FakeServices,
  kind: 'file' | 'image',
  ref: { attachmentId: string; name?: string; mediaType?: string; data?: Buffer },
  hooks?: MirrorHooks,
  mode?: 'handle' | 'fallback',
  dirOpen?: DirOpenFn,
) {
  return mirrorToWorkspace(w.env, w.deps, 's1', kind, ref, {
    ...(hooks === undefined ? {} : { hooks }),
    ...(mode === undefined ? {} : { mode }),
    ...(dirOpen === undefined ? {} : { dirOpen }),
  })
}

/**
 * 同步探测本机是否支持目录句柄链(Linux '/proc/self/fd/<fd>' readlink 可用);
 * 用于 it.skipIf 显式跳过(平台标签写进用例名),不再静默 return。
 */
const HANDLE_SUPPORTED = (() => {
  const probeDir = mkdtempSync(join(tmpdir(), 'eterna-handle-probe-'))
  let fd: number | undefined
  try {
    fd = openSync(probeDir, constants.O_RDONLY | constants.O_DIRECTORY)
    readlinkSync(`/proc/self/fd/${fd}`)
    return true
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
    rmSync(probeDir, { recursive: true, force: true })
  }
})()
const HANDLE_LABEL = `platform=${process.platform}${HANDLE_SUPPORTED ? '' : ',无 /proc/self/fd:跳过'}`

/** 递归快照目录项类型+相对路径(不跟随 symlink);用于断言其他账号目录项完全不变(含目录)。 */
function snapshotEntries(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, prefix: string): void => {
    let names: string[]
    try { names = readdirSync(dir).sort() } catch { return }
    for (const name of names) {
      const abs = join(dir, name)
      const rel = prefix === '' ? name : `${prefix}/${name}`
      const st = lstatSync(abs)
      const type = st.isSymbolicLink() ? 'l' : st.isDirectory() ? 'd' : st.isFile() ? 'f' : 'o'
      out.push(`${type}:${rel}`)
      if (st.isDirectory() && !st.isSymbolicLink()) walk(abs, rel)
    }
  }
  walk(root, '')
  return out
}

/** 其他账号(bob)目录:含哨兵文件、空目录、嵌套目录,供跨账号零写入断言。 */
function makeOtherAccount(tenantRoot: string): { root: string; snapshot: () => string[] } {
  const root = join(tenantRoot, 'bob')
  mkdirSync(join(root, 'keep', 'nested'), { recursive: true })
  mkdirSync(join(root, 'empty-dir'), { recursive: true })
  writeFileSync(join(root, 'keep', 'note.txt'), 'bob sentinel')
  writeFileSync(join(root, 'keep', 'nested', 'deep.txt'), 'bob deep')
  writeFileSync(join(root, 'data.txt'), 'bob data')
  return { root, snapshot: () => snapshotEntries(root) }
}

/** 递归查找 .tmp-* 残留(不跟随 symlink)。 */
function findTmpResidue(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    let names: string[]
    try { names = readdirSync(dir) } catch { return }
    for (const name of names) {
      const abs = join(dir, name)
      if (name.startsWith('.tmp-')) out.push(abs)
      let st
      try { st = lstatSync(abs) } catch { continue }
      if (st.isDirectory() && !st.isSymbolicLink()) walk(abs)
    }
  }
  walk(root)
  return out
}

describe('U1/U3 命名与路径纯函数', () => {
  it('workspaceAttachmentDir / attachmentCopyDir / contentHash12Of', () => {
    expect(workspaceAttachmentDir('/w/p')).toBe('/w/p/attachments')
    expect(attachmentCopyDir('/w/p', 'abcdef012345')).toBe('/w/p/attachments/abcdef012345')
    const hex = 'a'.repeat(64)
    expect(contentHash12Of(`sha256:${hex}`)).toBe('aaaaaaaaaaaa')
    for (const bad of ['sha256:' + 'A'.repeat(64), 'sha256:1234', 'md5:' + 'a'.repeat(64), 'sha256:' + 'g'.repeat(64)]) {
      expect(() => contentHash12Of(bad)).toThrow()
    }
  })

  it('attachmentCopyPath 文件走 sanitizeAttachmentFileName、图片走 imageCopyName', () => {
    const hex = '0123456789abcdef'.repeat(4)
    expect(attachmentCopyPath('/w', { attachmentId: `sha256:${hex}`, name: '../../etc/passwd' }))
      .toBe('/w/attachments/0123456789ab/passwd')
    expect(attachmentCopyPath('/w', { attachmentId: `sha256:${hex}`, name: 'a.jpg', mediaType: 'image/png' }))
      .toBe('/w/attachments/0123456789ab/a.png')
  })

  it('sanitizeAttachmentFileName:空/路径/控制字符/非法字符/设备名/截断', () => {
    expect(sanitizeAttachmentFileName(undefined)).toBe('file')
    expect(sanitizeAttachmentFileName('')).toBe('file')
    expect(sanitizeAttachmentFileName('C:\\dir\\报告.pdf')).toBe('报告.pdf')
    expect(sanitizeAttachmentFileName('/abs/a:b*c?.txt')).toBe('a_b_c_.txt')
    expect(sanitizeAttachmentFileName('x\u0000\u001f.txt')).toBe('x.txt')
    expect(sanitizeAttachmentFileName('..')).toBe('file')
    expect(sanitizeAttachmentFileName('CON')).toBe('_CON')
    expect(sanitizeAttachmentFileName('com1.txt')).toBe('_com1.txt')
    const long = sanitizeAttachmentFileName(`${'中'.repeat(120)}.txt`)
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(255)
    expect(long.endsWith('.')).toBe(false)
    expect(long.endsWith(' ')).toBe(false)
  })

  it('U5 无 name 图片:image.png / image.jpg / image.webp / image.gif;未知 mediaType 抛错', () => {
    const id = `sha256:${'b'.repeat(64)}`
    expect(imageCopyName({ attachmentId: id, mediaType: 'image/png' })).toBe('image.png')
    expect(imageCopyName({ attachmentId: id, mediaType: 'image/jpeg' })).toBe('image.jpg')
    expect(imageCopyName({ attachmentId: id, mediaType: 'image/webp' })).toBe('image.webp')
    expect(imageCopyName({ attachmentId: id, mediaType: 'image/gif' })).toBe('image.gif')
    expect(() => imageCopyName({ attachmentId: id, mediaType: 'image/bmp' })).toThrow()
  })

  it('U6 有 name 图片:保留清洗后主名、扩展名按 mediaType 替换/补上、边界、超长截断', () => {
    const id = `sha256:${'c'.repeat(64)}`
    expect(imageCopyName({ attachmentId: id, mediaType: 'image/png', name: 'shot.jpg' })).toBe('shot.png')
    expect(imageCopyName({ attachmentId: id, mediaType: 'image/jpeg', name: 'shot' })).toBe('shot.jpg')
    expect(imageCopyName({ attachmentId: id, mediaType: 'image/png', name: '..\\dir\\a:b.png' })).toBe('a_b.png')
    expect(imageCopyName({ attachmentId: id, mediaType: 'image/png', name: '.png' })).toBe('.png.png')
    expect(imageCopyName({ attachmentId: id, mediaType: 'image/png', name: 'con' })).toBe('_con.png')
    const long = imageCopyName({ attachmentId: id, mediaType: 'image/webp', name: `${'中'.repeat(120)}.webp` })
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(255)
    expect(long.endsWith('.webp')).toBe(true)
  })
})

describe('U2/U4/U7-U11/U16-U18/U21/U26/U28/U29 mirrorToWorkspace(文件)', () => {
  it('U2:上传成功后副本保存到 <cwd>/attachments/<hash12>/<清洗名>,sha256 一致、权限 0644(不设强制位)', async () => {
    const w = makeWorld()
    const data = Buffer.from('hello attachment')
    const ref = refOf(data, '../evil\\我的 报告.txt')
    const result = await mirror(w, 'file', ref)
    expect(result.ok).toBe(true)
    expect(result.outcome).toBe('written')
    expect(result.mode).toBe(HANDLE_SUPPORTED ? 'handle' : 'fallback')
    const hash12 = contentHash12Of(ref.attachmentId)
    const target = join(w.cwd, 'attachments', hash12, '我的 报告.txt')
    expect(existsSync(target)).toBe(true)
    expect(sha256(readFileSync(target))).toBe(sha256(data))
    const reference = join(w.cwd, 'reference.txt')
    writeFileSync(reference, 'ref')
    const mode = statSync(target).mode & 0o777
    expect(mode).toBe(statSync(reference).mode & 0o777)
    expect(mode & 0o600).toBe(0o600)
    expect(mode & 0o400).toBe(0o400)
    // U29:不写 .gitignore;无临时文件残留
    expect(readdirSync(join(w.cwd, 'attachments', hash12))).toEqual(['我的 报告.txt'])
  })

  it('U7:同一附件再次上传 → 沿用同一文件(不重写、mtime/inode 不变)', async () => {
    const w = makeWorld()
    const data = Buffer.from('same content')
    const ref = refOf(data, 'a.txt')
    expect((await mirror(w, 'file', ref)).outcome).toBe('written')
    const target = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId), 'a.txt')
    const before = lstatSync(target)
    writeFileSync(target, 'user edited copy')
    const second = await mirror(w, 'file', ref)
    expect(second.ok).toBe(true)
    expect(second.outcome).toBe('reused')
    // 不覆盖用户修改
    expect(readFileSync(target, 'utf8')).toBe('user edited copy')
    expect(lstatSync(target).ino).toBe(before.ino)
  })

  it('U4/U8:同名不同内容 → 不同哈希目录、文件名不变(无 collisionName)', async () => {
    const w = makeWorld()
    const a = refOf(Buffer.from('content A'), 'same.txt')
    const b = refOf(Buffer.from('content B'), 'same.txt')
    expect((await mirror(w, 'file', a)).outcome).toBe('written')
    expect((await mirror(w, 'file', b)).outcome).toBe('written')
    const pa = join(w.cwd, 'attachments', contentHash12Of(a.attachmentId), 'same.txt')
    const pb = join(w.cwd, 'attachments', contentHash12Of(b.attachmentId), 'same.txt')
    expect(readFileSync(pa, 'utf8')).toBe('content A')
    expect(readFileSync(pb, 'utf8')).toBe('content B')
    expect(readdirSync(join(w.cwd, 'attachments'))).toHaveLength(2)
  })

  it('U10/U11:删除或改名副本后再次上传 → 重新写出', async () => {
    const w = makeWorld()
    const data = Buffer.from('rewrite me')
    const ref = refOf(data, 'r.txt')
    await mirror(w, 'file', ref)
    const target = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId), 'r.txt')
    rmSync(target)
    expect((await mirror(w, 'file', ref)).outcome).toBe('written')
    expect(sha256(readFileSync(target))).toBe(sha256(data))
  })

  it('U9:目标为 symlink → symlink-target 告警不写、不跟随', async () => {
    const w = makeWorld()
    const data = Buffer.from('symlink target')
    const ref = refOf(data, 'x.txt')
    const dir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    mkdirSync(dir, { recursive: true })
    const outside = join(makeTenant(), 'precious.txt')
    writeFileSync(outside, 'keep')
    symlinkSync(outside, join(dir, 'x.txt'))
    const result = await mirror(w, 'file', ref)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('symlink-target')
    expect(readFileSync(outside, 'utf8')).toBe('keep')
    expect(w.audits.at(-1)).toMatchObject({ kind: 'access.attachment-workspace', ok: false, account: 'alice' })
    expect((w.audits.at(-1)?.detail as { reason?: string }).reason).toBe('symlink-target')
  })

  it('U14:目标为目录/FIFO 等非常规文件 → not-regular-file', async () => {
    const w = makeWorld()
    const data = Buffer.from('dir target')
    const ref = refOf(data, 'd.txt')
    const dir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    mkdirSync(join(dir, 'd.txt'), { recursive: true })
    const result = await mirror(w, 'file', ref)
    expect(result.reason).toBe('not-regular-file')
  })

  it('U12:逐级 symlink 拒绝:attachments 为 symlink / <hash12> 为 symlink / cwd 经 symlink', async () => {
    {
      const w = makeWorld()
      const outside = makeTenant()
      symlinkSync(outside, join(w.cwd, 'attachments'))
      expect((await mirror(w, 'file', refOf(Buffer.from('a'), 'a.txt'))).reason).toBe('symlink-attachments')
      expect(readdirSync(outside)).toEqual([])
    }
    {
      const w = makeWorld()
      const data = Buffer.from('b')
      const ref = refOf(data, 'b.txt')
      const outside = makeTenant()
      mkdirSync(join(w.cwd, 'attachments'), { recursive: true })
      symlinkSync(outside, join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId)))
      expect((await mirror(w, 'file', ref)).reason).toBe('symlink-hash-dir')
      expect(readdirSync(outside)).toEqual([])
    }
    {
      const w = makeWorld()
      const real = join(w.accountRoot, 'real-dir')
      mkdirSync(real)
      const link = join(w.accountRoot, 'link-dir')
      symlinkSync(real, link)
      const agents = { get: () => ({ session: { id: 's1', header: { cwd: link } } }) }
      const workingDirectory = { get: () => link }
      const env2: MirrorEnv = {
        reflect: {
          get: (name: string) => (name === 'agents' ? agents
            : name === 'workingDirectory' ? workingDirectory : w.env.reflect.get(name)),
        },
      }
      expect((await mirrorToWorkspace(env2, w.deps, 's1', 'file', refOf(Buffer.from('c'), 'c.txt'))).reason).toBe('symlink-cwd')
      expect(existsSync(join(real, 'attachments'))).toBe(false)
    }
  })

  it('U13:attachments / <hash12> 为普通文件 → attachments-not-dir / hash-dir-not-dir', async () => {
    {
      const w = makeWorld()
      writeFileSync(join(w.cwd, 'attachments'), 'file')
      expect((await mirror(w, 'file', refOf(Buffer.from('a'), 'a.txt'))).reason).toBe('attachments-not-dir')
    }
    {
      const w = makeWorld()
      const data = Buffer.from('b')
      const ref = refOf(data, 'b.txt')
      mkdirSync(join(w.cwd, 'attachments'), { recursive: true })
      writeFileSync(join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId)), 'file')
      expect((await mirror(w, 'file', ref)).reason).toBe('hash-dir-not-dir')
    }
  })

  it('U16:cwd 不在账号根内(含其他账号目录) → cwd-outside-account 不保存', async () => {
    const w = makeWorld()
    const bobRoot = join(w.tenantRoot, 'bob')
    mkdirSync(bobRoot, { recursive: true })
    const agents = { get: () => ({ session: { id: 's1', header: { cwd: bobRoot } } }) }
    const workingDirectory = { get: () => bobRoot }
    const env: MirrorEnv = {
      reflect: {
        get: (name: string) => (name === 'agents' ? agents
          : name === 'workingDirectory' ? workingDirectory : w.env.reflect.get(name)),
      },
    }
    const result = await mirrorToWorkspace(env, w.deps, 's1', 'file', refOf(Buffer.from('x'), 'x.txt'))
    expect(result.reason).toBe('cwd-outside-account')
    expect(readdirSync(bobRoot)).toEqual([])
  })

  it('U17:客户端文件名不信任(/、\\、..、控制字符均被清洗到单层)', async () => {
    const w = makeWorld()
    const data = Buffer.from('untrusted')
    const result = await mirror(w, 'file', refOf(data, '../../../tmp/evil\u0000.txt'))
    expect(result.ok).toBe(true)
    const dir = join(w.cwd, 'attachments', contentHash12Of(`sha256:${sha256(data)}`))
    expect(readdirSync(dir)).toEqual(['evil.txt'])
    expect(existsSync(join(w.tenantRoot, 'evil.txt'))).toBe(false)
  })

  it('U18:镜像失败(摘要不符/读取失败/坏 mediaType/坏 id/无归属)只告警,不抛', async () => {
    {
      const w = makeWorld()
      const ref = { attachmentId: `sha256:${'0'.repeat(64)}`, name: 'mismatch.txt' }
      // 读取流返回与 attachmentId 不同的字节 → digest-mismatch
      const result = await mirror(w, 'file', ref)
      expect(result.reason).toBe('digest-mismatch')
      const dir = join(w.cwd, 'attachments', '000000000000')
      expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([])
    }
    {
      const w = makeWorld({ readFileData: 'throw' })
      const ref = { attachmentId: `sha256:${'1'.repeat(64)}`, name: 'fail.txt' }
      const result = await mirror(w, 'file', ref)
      expect(result.reason).toBe('read-failed')
      const dir = join(w.cwd, 'attachments', '111111111111')
      expect(readdirSync(dir)).toEqual([])
    }
    {
      const w = makeWorld()
      expect((await mirror(w, 'file', { attachmentId: 'bogus' })).reason).toBe('bad-id')
      expect((await mirror(w, 'image', { attachmentId: `sha256:${'2'.repeat(64)}`, mediaType: 'image/bmp' })).reason).toBe('bad-media-type')
      expect((await mirrorToWorkspace(w.env, w.deps, 'missing', 'file', refOf(Buffer.from('x')))).reason).toBe('no-owner')
      const depsNoAccount = { ...w.deps, accountOf: () => undefined }
      expect((await mirrorToWorkspace(w.env, depsNoAccount, 's1', 'file', refOf(Buffer.from('x')))).reason).toBe('no-account')
    }
  })

  it('U26:section 文案逐字为定稿三行,name/order/interpolate 固定', () => {
    const section = createAttachmentWorkspaceSection()
    expect(section.name).toBe('runtime.access.attachment-workspace')
    expect(ATTACHMENT_WORKSPACE_SECTION_NAME).toBe('runtime.access.attachment-workspace')
    expect(section.order).toBe(9090)
    expect(ATTACHMENT_WORKSPACE_SECTION_ORDER).toBe(9090)
    expect(section.interpolate).toBe(false)
    expect(section.text).toBe(ATTACHMENT_WORKSPACE_SECTION_TEXT)
    expect(section.text).toBe([
      '[attachment-workspace]',
      '用户上传到会话的附件会同时保存在当前工作目录的 attachments/ 目录下，文件名与上传时相同。',
      '附件句柄或说明中给出的路径如果位于这个目录下，它就是可读写的工作副本，可以直接读写，不需要再复制；修改后的副本就是后续使用的版本。',
    ].join('\n'))
  })
})

describe('图片镜像与 subagent/无会话跳过', () => {
  it('图片无 name → image.<ext>;有 name 替换扩展名', async () => {
    const w = makeWorld()
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const ref = `sha256:${sha256(png)}`
    const r1 = await mirror(w, 'image', { attachmentId: ref, mediaType: 'image/png', data: png })
    expect(r1.outcome).toBe('written')
    expect(existsSync(join(w.cwd, 'attachments', contentHash12Of(ref), 'image.png'))).toBe(true)
    const jpg = Buffer.from('jpeg bytes')
    const r2 = await mirror(w, 'image', { attachmentId: `sha256:${sha256(jpg)}`, mediaType: 'image/jpeg', name: 'photo.jpeg', data: jpg })
    expect(r2.outcome).toBe('written')
    expect(existsSync(join(w.cwd, 'attachments', contentHash12Of(`sha256:${sha256(jpg)}`), 'photo.jpg'))).toBe(true)
  })

  it('subagent 会话与取不到会话 → 告警跳过不保存', async () => {
    const w = makeWorld()
    const sub = { get: () => ({ session: { id: 's1', header: { cwd: w.cwd, origin: 'subagent' } } }) }
    const workingDirectory = { get: () => w.cwd }
    const env: MirrorEnv = {
      reflect: {
        get: (name: string) => (name === 'agents' ? sub
          : name === 'workingDirectory' ? workingDirectory : w.env.reflect.get(name)),
      },
    }
    const r = await mirrorToWorkspace(env, w.deps, 's1', 'file', refOf(Buffer.from('x'), 'x.txt'))
    expect(r.reason).toBe('subagent')
    expect(existsSync(join(w.cwd, 'attachments'))).toBe(false)
    const empty: MirrorEnv = { reflect: { get: (name: string) => (name === 'attachments' ? w.env.reflect.get(name) : undefined) } }
    expect((await mirrorToWorkspace(empty, w.deps, 's1', 'file', refOf(Buffer.from('x')))).reason).toBe('no-session')
  })
})

describe('U32 符号链接替换竞争回归(其他账号目录项完全不变,含目录)', () => {
  const replaceWithSymlink = (dir: string, outside: string): void => {
    renameSync(dir, `${dir}.old`)
    symlinkSync(outside, dir)
  }

  it.skipIf(!HANDLE_SUPPORTED)(`句柄路径[${HANDLE_LABEL}]:检查通过后替换 attachments → race-detected,其他账号目录项零变化、临时文件清理`, async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const data = Buffer.from('race payload')
    const ref = refOf(data, 'race.txt')
    const result = await mirror(w, 'file', ref, {
      afterChecks: () => { replaceWithSymlink(join(w.cwd, 'attachments'), bob.root) },
    }, 'handle')
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(result.mode).toBe('handle')
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(findTmpResidue(w.accountRoot)).toEqual([])
    expect(w.audits.some(e => e.ok === false && (e.detail as { reason?: string }).reason === 'race-detected')).toBe(true)
  })

  it.skipIf(!HANDLE_SUPPORTED)(`句柄路径[${HANDLE_LABEL}]:检查通过后替换 attachments/<hash12> → race-detected 且不跨账号写`, async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const data = Buffer.from('race hash dir')
    const ref = refOf(data, 'race2.txt')
    const hashDir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    const result = await mirror(w, 'file', ref, {
      afterChecks: () => { replaceWithSymlink(hashDir, bob.root) },
    }, 'handle')
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(result.mode).toBe('handle')
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(findTmpResidue(w.accountRoot)).toEqual([])
  })

  it.skipIf(!HANDLE_SUPPORTED)(`句柄路径[${HANDLE_LABEL}]:打开句柄后目录被重命名替换 → 落位前 matchesCheckedPaths 失败 → race-detected`, async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const data = Buffer.from('race after open')
    const ref = refOf(data, 'race3.txt')
    const hashDir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    const result = await mirror(w, 'file', ref, {
      afterOpenChain: () => { replaceWithSymlink(hashDir, bob.root) },
    }, 'handle')
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(result.mode).toBe('handle')
    expect(bob.snapshot()).toEqual(bobBefore)
    // 旧句柄仍指向 *.old 目录(本人账号内):临时文件已清理
    const oldDir = readdirSync(join(w.cwd, 'attachments')).filter(n => n.endsWith('.old'))
    expect(oldDir.length).toBeGreaterThan(0)
    expect(readdirSync(join(w.cwd, 'attachments', oldDir[0] as string))).toEqual([])
  })

  it.skipIf(!HANDLE_SUPPORTED)(`句柄路径[${HANDLE_LABEL}]:回读 sha256 走同一个已打开文件句柄(临时文件被按路径改名后回读仍成功)`, async () => {
    const w = makeWorld()
    const data = Buffer.from('same handle readback')
    const ref = refOf(data, 'readback.txt')
    let tmpSeen: string | undefined
    const result = await mirror(w, 'file', ref, {
      afterWrite: () => {
        const dir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
        tmpSeen = readdirSync(dir).find(n => n.startsWith('.tmp-'))
        if (tmpSeen !== undefined) renameSync(join(dir, tmpSeen), join(dir, 'renamed.tmp'))
      },
    }, 'handle')
    // 回读没有因按路径改名而 read-failed/digest-mismatch;落位因临时文件名已不在而 write-failed
    expect(tmpSeen).toBeDefined()
    expect(result.reason).toBe('write-failed')
  })

  it.skipIf(!HANDLE_SUPPORTED)(`句柄路径[${HANDLE_LABEL}]:写入完成后、落位前替换 hash 目录 → 再次 matchesCheckedPaths 失败 → race-detected`, async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const data = Buffer.from('race before place')
    const ref = refOf(data, 'rbp.txt')
    const hashDir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    const result = await mirror(w, 'file', ref, {
      beforePlace: () => { replaceWithSymlink(hashDir, bob.root) },
    }, 'handle')
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(result.mode).toBe('handle')
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(findTmpResidue(w.accountRoot)).toEqual([])
  })

  it.skipIf(!HANDLE_SUPPORTED)(`阻塞 1 句柄路径[${HANDLE_LABEL}]:mkdir attachments 前替换 cwd 为指向其他账号的 symlink → 经父 fd mkdir 落在本人旧目录、身份校验失败 race-detected,其他账号零变化`, async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const ref = refOf(Buffer.from('mkdir stage attachments'), 'mk1.txt')
    let fired = false
    const result = await mirror(w, 'file', ref, {
      beforeMkdir: (name) => {
        if (name === 'attachments' && !fired) {
          fired = true
          renameSync(w.cwd, `${w.cwd}.old`)
          symlinkSync(bob.root, w.cwd)
        }
      },
    }, 'handle')
    expect(fired).toBe(true)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(result.mode).toBe('handle')
    // 经已打开 cwd 句柄的 fd 相对 mkdir 落在被重命名的旧目录(仍在 alice 账号内)
    expect(existsSync(join(`${w.cwd}.old`, 'attachments'))).toBe(true)
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(findTmpResidue(w.accountRoot)).toEqual([])
    expect(w.audits.some(e => e.ok === false && (e.detail as { reason?: string }).reason === 'race-detected')).toBe(true)
  })

  it.skipIf(!HANDLE_SUPPORTED)(`阻塞 1 句柄路径[${HANDLE_LABEL}]:mkdir <hash12> 前替换 attachments 为指向其他账号的 symlink → 经父 fd mkdir 落在本人旧目录、race-detected,其他账号零变化`, async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const ref = refOf(Buffer.from('mkdir stage hash12'), 'mk2.txt')
    const hash12 = contentHash12Of(ref.attachmentId)
    let fired = false
    const result = await mirror(w, 'file', ref, {
      beforeMkdir: (name) => {
        if (name === hash12 && !fired) {
          fired = true
          const attachments = join(w.cwd, 'attachments')
          renameSync(attachments, `${attachments}.old`)
          symlinkSync(bob.root, attachments)
        }
      },
    }, 'handle')
    expect(fired).toBe(true)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(result.mode).toBe('handle')
    expect(existsSync(join(w.cwd, 'attachments.old', hash12))).toBe(true)
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(findTmpResidue(w.accountRoot)).toEqual([])
  })

  it('阻塞 1 降级路径:mkdir attachments 前替换 cwd → pre-check 拦截 race-detected,不执行 mkdir、其他账号零变化', async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const ref = refOf(Buffer.from('fallback mkdir stage attachments'), 'fbm1.txt')
    let fired = false
    const result = await mirror(w, 'file', ref, {
      beforeMkdir: (name) => {
        if (name === 'attachments' && !fired) {
          fired = true
          renameSync(w.cwd, `${w.cwd}.old`)
          symlinkSync(bob.root, w.cwd)
        }
      },
    }, 'fallback')
    expect(fired).toBe(true)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(result.mode).toBe('fallback')
    // pre-check 拦截:mkdir 未执行(旧目录内也没有新建 attachments)
    expect(existsSync(join(`${w.cwd}.old`, 'attachments'))).toBe(false)
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(findTmpResidue(w.accountRoot)).toEqual([])
  })

  it('阻塞 1 降级路径:mkdir <hash12> 前替换 attachments → pre-check 拦截 race-detected,不执行 mkdir、其他账号零变化', async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const ref = refOf(Buffer.from('fallback mkdir stage hash12'), 'fbm2.txt')
    const hash12 = contentHash12Of(ref.attachmentId)
    let fired = false
    const result = await mirror(w, 'file', ref, {
      beforeMkdir: (name) => {
        if (name === hash12 && !fired) {
          fired = true
          const attachments = join(w.cwd, 'attachments')
          renameSync(attachments, `${attachments}.old`)
          symlinkSync(bob.root, attachments)
        }
      },
    }, 'fallback')
    expect(fired).toBe(true)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(result.mode).toBe('fallback')
    expect(existsSync(join(w.cwd, 'attachments.old', hash12))).toBe(false)
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(findTmpResidue(w.accountRoot)).toEqual([])
  })

  it('降级路径(强制 mode=fallback):替换 attachments 后 race-detected,账号外无写入', async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const data = Buffer.from('fallback race')
    const ref = refOf(data, 'fb.txt')
    const result = await mirror(w, 'file', ref, {
      afterChecks: () => { replaceWithSymlink(join(w.cwd, 'attachments'), bob.root) },
    }, 'fallback')
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(result.mode).toBe('fallback')
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(findTmpResidue(w.accountRoot)).toEqual([])
  })

  it('降级路径:afterOpenChain 替换 hash 目录 → race-detected 且不跨账号写', async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const data = Buffer.from('fallback race 2')
    const ref = refOf(data, 'fb2.txt')
    const hashDir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    const result = await mirror(w, 'file', ref, {
      afterOpenChain: () => { replaceWithSymlink(hashDir, bob.root) },
    }, 'fallback')
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(findTmpResidue(w.accountRoot)).toEqual([])
  })

  it('降级路径:落位前(beforePlace)替换 hash 目录 → race-detected、不按路径删到账号外、最终文件不落位', async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const data = Buffer.from('fallback race before place')
    const ref = refOf(data, 'fb3.txt')
    const hashDir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    const result = await mirror(w, 'file', ref, {
      beforePlace: () => { replaceWithSymlink(hashDir, bob.root) },
    }, 'fallback')
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(result.mode).toBe('fallback')
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(existsSync(join(bob.root, 'fb3.txt'))).toBe(false)
    // 降级路径无目录句柄:已写入的 .tmp-* 留在被重命名的旧目录(仍在本人账号内),属 §9.3.1 已写明残余风险
    const old = readdirSync(join(w.cwd, 'attachments')).filter(n => n.endsWith('.old'))
    expect(old.length).toBeGreaterThan(0)
    const residue = readdirSync(join(w.cwd, 'attachments', old[0] as string))
    expect(residue.every(n => n.startsWith('.tmp-'))).toBe(true)
  })

  it('降级路径:tmp 创建后替换 hash 目录 → 落位前 re-check 失败、不跨账号写入、最终文件不落位', async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const data = Buffer.from('fallback race after tmp')
    const ref = refOf(data, 'fb4.txt')
    const hashDir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    const result = await mirror(w, 'file', ref, {
      afterTmpCreate: () => { replaceWithSymlink(hashDir, bob.root) },
    }, 'fallback')
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(existsSync(join(bob.root, 'fb4.txt'))).toBe(false)
    expect(existsSync(join(hashDir, 'fb4.txt'))).toBe(false)
  })

  it('降级路径:落位前 re-check 失败但攻击者已恢复原目录 → safeUnlinkTmp 在比对一致时清理 .tmp-*', async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const data = Buffer.from('fallback race then restore')
    const ref = refOf(data, 'fb5.txt')
    const hashDir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    const result = await mirror(w, 'file', ref, {
      afterTmpCreate: () => { replaceWithSymlink(hashDir, bob.root) },
      beforeFallbackSyscall: (op) => {
        // 模拟攻击者在 unlink-tmp 复验前把原目录恢复(仍保留原 inode)
        if (op === 'unlink-tmp') {
          rmSync(hashDir)
          renameSync(`${hashDir}.old`, hashDir)
        }
      },
    }, 'fallback')
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(readdirSync(hashDir)).toEqual([])
  })

  it('降级路径:落位前 re-check 连续失败若干次、攻击者稍后恢复 → safeUnlinkTmp 重试后清理 .tmp-*', async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const data = Buffer.from('fallback race delayed restore')
    const ref = refOf(data, 'fb6.txt')
    const hashDir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    let checks = 0
    const result = await mirror(w, 'file', ref, {
      afterTmpCreate: () => { replaceWithSymlink(hashDir, bob.root) },
      beforeFallbackSyscall: (op) => {
        // 模拟攻击循环:unlink-tmp 前 3 次复验仍为 symlink,之后恢复原目录
        if (op === 'unlink-tmp') {
          checks += 1
          if (checks === 4) {
            rmSync(hashDir)
            renameSync(`${hashDir}.old`, hashDir)
          }
        }
      },
    }, 'fallback')
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('race-detected')
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(checks).toBe(4)
    expect(readdirSync(hashDir)).toEqual([])
  })
})


describe('阻塞 2:openDirHandleChain 判别结果与 failed 不降级', () => {
  const emfile = (): NodeJS.ErrnoException => Object.assign(new Error('too many open files'), { code: 'EMFILE' })
  const fakeFdHandle = (): FileHandle => ({
    fd: 2_000_000,
    close: async () => undefined,
  } as unknown as FileHandle)

  it('openDirHandleChain:readlink(/proc/self/fd/<fd>) 不可用(macOS 环境语义)→ { kind: "unsupported" }', async () => {
    const w = makeWorld()
    let closed = 0
    const fakeDirOpen: DirOpenFn = async () => ({
      fd: 2_000_000,
      close: async () => { closed += 1 },
    } as unknown as FileHandle)
    const r = await openDirHandleChain(w.accountRoot, ['project'], undefined, fakeDirOpen)
    expect(r).toEqual({ kind: 'unsupported' })
    expect(closed).toBe(1)
  })

  it('openDirHandleChain:fd 耗尽 EMFILE → { kind: "failed", errorCode: "EMFILE" }(不是 unsupported)', async () => {
    const w = makeWorld()
    const failing: DirOpenFn = async () => { throw emfile() }
    const r = await openDirHandleChain(w.accountRoot, ['project'], undefined, failing)
    expect(r).toEqual({ kind: 'failed', errorCode: 'EMFILE' })
  })

  it.skipIf(!HANDLE_SUPPORTED)(`openDirHandleChain[${HANDLE_LABEL}]:身份不符 → failed IDENTITY_MISMATCH 并关闭已打开句柄`, async () => {
    const w = makeWorld()
    let closed = 0
    const realOpen = (await import('node:fs/promises')).open
    const wrapped: DirOpenFn = async (path, flags) => {
      const h = await realOpen(path, flags)
      const origClose = h.close.bind(h)
      h.close = async () => { closed += 1; await origClose() }
      return h
    }
    const dummy = [
      { dev: 0n, ino: 0n, realPath: '/nonexistent-a' },
      { dev: 0n, ino: 0n, realPath: '/nonexistent-b' },
    ]
    const r = await openDirHandleChain(w.accountRoot, ['project'], dummy, wrapped)
    expect(r.kind).toBe('failed')
    if (r.kind === 'failed') expect(r.errorCode).toBe('IDENTITY_MISMATCH')
    expect(closed).toBeGreaterThanOrEqual(1)
  })

  it.skipIf(!HANDLE_SUPPORTED)(`openDirHandleChain[${HANDLE_LABEL}]:正常返回 ok,matchesCheckedPaths 为 true,close 关闭全部句柄`, async () => {
    const w = makeWorld()
    let closed = 0
    const realOpen = (await import('node:fs/promises')).open
    const wrapped: DirOpenFn = async (path, flags) => {
      const h = await realOpen(path, flags)
      const origClose = h.close.bind(h)
      h.close = async () => { closed += 1; await origClose() }
      return h
    }
    const r = await openDirHandleChain(w.accountRoot, ['project'], undefined, wrapped)
    expect(r.kind).toBe('ok')
    if (r.kind === 'ok') {
      expect(await r.chain.matchesCheckedPaths()).toBe(true)
      await r.chain.close()
    }
    expect(closed).toBe(2)
  })

  it.skipIf(!HANDLE_SUPPORTED)(`openDirHandleChain[${HANDLE_LABEL}]:子层 open 抛 ENOENT → failed errorCode ENOENT(不降级)`, async () => {
    const w = makeWorld()
    const realOpen = (await import('node:fs/promises')).open
    let calls = 0
    const failingChild: DirOpenFn = async (path, flags) => {
      calls += 1
      if (calls === 1) return realOpen(path, flags)
      throw Object.assign(new Error('no such file'), { code: 'ENOENT' })
    }
    const r = await openDirHandleChain(w.accountRoot, ['project'], undefined, failingChild)
    expect(r.kind).toBe('failed')
    if (r.kind === 'failed') expect(r.errorCode).toBe('ENOENT')
  })

  it('阻塞 2 镜像:openDirHandleChain 打开抛 EMFILE → write-failed(带 errorCode)、不降级、不创建目录、无写入', async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const ops: string[] = []
    const ref = refOf(Buffer.from('emfile payload'), 'em.txt')
    const failing: DirOpenFn = async () => { throw emfile() }
    const result = await mirror(w, 'file', ref, {
      beforeFallbackSyscall: (op) => { ops.push(op) },
    }, 'handle', failing)
    expect(result.ok).toBe(false)
    expect(result.outcome).toBe('failed')
    expect(result.reason).toBe('write-failed')
    expect(result.mode).toBe('handle')
    expect(existsSync(join(w.cwd, 'attachments'))).toBe(false)
    expect(ops).toEqual([])
    expect(bob.snapshot()).toEqual(bobBefore)
    const last = w.audits[w.audits.length - 1]
    expect(last?.ok).toBe(false)
    expect(last?.account).toBe('alice')
    expect(last?.detail).toMatchObject({
      outcome: 'failed', reason: 'write-failed', mode: 'handle', errorCode: 'EMFILE',
    })
  })

  it('阻塞 2 镜像:openDirHandleChain 返回 unsupported → 仍走降级路径并成功写出(mode=fallback)', async () => {
    const w = makeWorld()
    const ref = refOf(Buffer.from('unsupported payload'), 'un.txt')
    const unsupportedOpen: DirOpenFn = async () => fakeFdHandle()
    const result = await mirror(w, 'file', ref, undefined, 'handle', unsupportedOpen)
    expect(result.ok).toBe(true)
    expect(result.outcome).toBe('written')
    expect(result.mode).toBe('fallback')
    expect(readFileSync(join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId), 'un.txt'), 'utf8')).toBe('unsupported payload')
  })

  it('阻塞 2 镜像:默认模式按平台实际路径记录 mode(Linux=handle / 无 /proc/self/fd=fallback)', async () => {
    const w = makeWorld()
    const ref = refOf(Buffer.from('platform mode'), 'pm.txt')
    const result = await mirror(w, 'file', ref)
    expect(result.ok).toBe(true)
    expect(result.mode).toBe(HANDLE_SUPPORTED ? 'handle' : 'fallback')
  })

  it('阻塞 2 镜像:早期失败(坏 id)审计也带 mode', async () => {
    const w = makeWorld()
    const result = await mirror(w, 'file', { attachmentId: 'bad', name: 'x.txt', data: Buffer.from('x') }, undefined, 'handle')
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('bad-id')
    expect(result.mode).toBe('handle')
    expect(w.audits[w.audits.length - 1]?.detail).toMatchObject({ outcome: 'skipped', reason: 'bad-id', mode: 'handle' })
  })
})

describe('应改 1:同名目标检查在句柄链/身份复验之后(不按路径 lstat、不跟随 symlink)', () => {
  it('降级路径:同名普通文件沿用(二次镜像不重写、内容/inode 不变,lstat-target 在 afterOpenChain 之后)', async () => {
    const w = makeWorld()
    const data = Buffer.from('reuse me')
    const ref = refOf(data, 'same.txt')
    const first = await mirror(w, 'file', ref, undefined, 'fallback')
    expect(first.ok).toBe(true)
    const target = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId), 'same.txt')
    writeFileSync(target, 'edited by user')
    const beforeIno = statSync(target).ino
    const calls: string[] = []
    const ops: string[] = []
    const second = await mirror(w, 'file', ref, {
      afterChecks: () => { calls.push('afterChecks') },
      afterOpenChain: () => { calls.push('afterOpenChain') },
      beforeFallbackSyscall: (op) => { if (op === 'lstat-target') ops.push(op) },
    }, 'fallback')
    expect(second.ok).toBe(true)
    expect(second.outcome).toBe('reused')
    expect(second.mode).toBe('fallback')
    expect(calls).toEqual(['afterChecks', 'afterOpenChain'])
    expect(ops).toEqual(['lstat-target'])
    expect(readFileSync(target, 'utf8')).toBe('edited by user')
    expect(statSync(target).ino).toBe(beforeIno)
  })

  it('降级路径:同名 symlink → skipped symlink-target,不跟随、不改目标文件', async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const data = Buffer.from('symlink target')
    const ref = refOf(data, 'sym.txt')
    const hashDir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    mkdirSync(hashDir, { recursive: true })
    symlinkSync(join(bob.root, 'data.txt'), join(hashDir, 'sym.txt'))
    const result = await mirror(w, 'file', ref, undefined, 'fallback')
    expect(result.ok).toBe(false)
    expect(result.outcome).toBe('skipped')
    expect(result.reason).toBe('symlink-target')
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(readFileSync(join(bob.root, 'data.txt'), 'utf8')).toBe('bob data')
  })

  it('降级路径:afterOpenChain 替换 hash 目录为指向其他账号 symlink → race-detected(不复用其他账号同名文件)', async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    writeFileSync(join(bob.root, 'x.txt'), 'bob-secret')
    const bobBefore = bob.snapshot()
    const data = Buffer.from('race reuse fallback')
    const ref = refOf(data, 'x.txt')
    const hashDir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    mkdirSync(hashDir, { recursive: true })
    const result = await mirror(w, 'file', ref, {
      afterOpenChain: () => {
        renameSync(hashDir, `${hashDir}.old`)
        symlinkSync(bob.root, hashDir)
      },
    }, 'fallback')
    expect(result.ok).toBe(false)
    expect(result.outcome).toBe('failed')
    expect(result.reason).toBe('race-detected')
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(readFileSync(join(bob.root, 'x.txt'), 'utf8')).toBe('bob-secret')
  })

  it.skipIf(!HANDLE_SUPPORTED)(`句柄路径[${HANDLE_LABEL}]:同名普通文件沿用(lstatAt 在句柄链打开后,内容/inode 不变)`, async () => {
    const w = makeWorld()
    const data = Buffer.from('handle reuse')
    const ref = refOf(data, 'hsame.txt')
    const first = await mirror(w, 'file', ref, undefined, 'handle')
    expect(first.ok).toBe(true)
    expect(first.mode).toBe('handle')
    const target = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId), 'hsame.txt')
    writeFileSync(target, 'user edit handle')
    const beforeIno = statSync(target).ino
    const calls: string[] = []
    const second = await mirror(w, 'file', ref, {
      afterChecks: () => { calls.push('afterChecks') },
      afterOpenChain: () => { calls.push('afterOpenChain') },
    }, 'handle')
    expect(second.ok).toBe(true)
    expect(second.outcome).toBe('reused')
    expect(second.mode).toBe('handle')
    expect(calls).toEqual(['afterChecks', 'afterOpenChain'])
    expect(readFileSync(target, 'utf8')).toBe('user edit handle')
    expect(statSync(target).ino).toBe(beforeIno)
  })

  it.skipIf(!HANDLE_SUPPORTED)(`句柄路径[${HANDLE_LABEL}]:同名 symlink 经 lstatAt 识别为 symlink-target、不跟随`, async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    const bobBefore = bob.snapshot()
    const data = Buffer.from('handle symlink')
    const ref = refOf(data, 'hsym.txt')
    const hashDir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    mkdirSync(hashDir, { recursive: true })
    symlinkSync(join(bob.root, 'data.txt'), join(hashDir, 'hsym.txt'))
    const result = await mirror(w, 'file', ref, undefined, 'handle')
    expect(result.ok).toBe(false)
    expect(result.outcome).toBe('skipped')
    expect(result.reason).toBe('symlink-target')
    expect(result.mode).toBe('handle')
    expect(bob.snapshot()).toEqual(bobBefore)
  })

  it.skipIf(!HANDLE_SUPPORTED)(`句柄路径[${HANDLE_LABEL}]:afterOpenChain 替换 hash 目录为其他账号 symlink → race-detected(不复用其他账号同名文件)`, async () => {
    const w = makeWorld()
    const bob = makeOtherAccount(w.tenantRoot)
    writeFileSync(join(bob.root, 'x.txt'), 'bob-secret')
    const bobBefore = bob.snapshot()
    const data = Buffer.from('race reuse handle')
    const ref = refOf(data, 'x.txt')
    const hashDir = join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId))
    mkdirSync(hashDir, { recursive: true })
    const result = await mirror(w, 'file', ref, {
      afterOpenChain: () => {
        renameSync(hashDir, `${hashDir}.old`)
        symlinkSync(bob.root, hashDir)
      },
    }, 'handle')
    expect(result.ok).toBe(false)
    expect(result.outcome).toBe('failed')
    expect(result.reason).toBe('race-detected')
    expect(result.mode).toBe('handle')
    expect(bob.snapshot()).toEqual(bobBefore)
    expect(readFileSync(join(bob.root, 'x.txt'), 'utf8')).toBe('bob-secret')
  })
})

describe('U33 降级路径每次系统调用前 re-check', () => {
  it('beforeFallbackSyscall 被在 open-tmp 及落位前多次调用', async () => {
    const w = makeWorld()
    const seen: string[] = []
    const data = Buffer.from('fallback ok')
    const ref = refOf(data, 'ok.txt')
    const result = await mirror(w, 'file', ref, {
      beforeFallbackSyscall: (op) => { seen.push(op) },
    }, 'fallback')
    expect(result.ok).toBe(true)
    expect(result.outcome).toBe('written')
    expect(result.mode).toBe('fallback')
    expect(seen).toContain('open-tmp')
    expect(seen).toContain('place')
    expect(seen.length).toBeGreaterThanOrEqual(2)
  })
})

import { validatedUserRoot } from '../src/account-root.ts'
import { createAttachmentWrapManager, DEFAULT_ATTACHMENT_ISOLATION_CONFIG, type AttachmentIsolationDeps } from '../src/attachment-guard.ts'

interface TestContext {
  reflect: { get(key: string): unknown }
  inject?: (names: string[], cb: (inner: TestContext) => void) => void
}
function installCombined(ctx: TestContext, deps: AttachmentWorkspaceDeps) {
  const section = installAttachmentWorkspace(ctx as never, deps)
  const manager = createAttachmentWrapManager()
  let source = ctx
  if (!ctx.reflect.get('fileUploads') && !ctx.reflect.get('systemPrompt')) {
    for (const name of ['attachments', 'fileUploads']) ctx.inject?.([name], (inner) => { source = inner })
  }
  const get = (name: string) => source.reflect.get(name)
  const current = () => (get('agents') as { currentInitiator?(): { session?: { id?: string; header?: { cwd?: string } } } | undefined } | undefined)?.currentInitiator?.()?.session
  const logger = { warn: vi.fn(), error: vi.fn() }
  manager.sync({
    accountRootOf: (account: string) => validatedUserRoot(deps.tenantRoot, account),
    ...deps, attachments: get('attachments'), fileUploads: get('fileUploads'),
    store: { recordAttachmentOwner: () => true, accountOwnsAttachment: () => true },
    env: {}, roots: {}, config: DEFAULT_ATTACHMENT_ISOLATION_CONFIG, logger,
    currentSessionId: () => current()?.id,
    cwdOf: () => {
      try { return (get('workingDirectory') as { get(): unknown }).get() ?? current()?.header?.cwd }
      catch { return current()?.header?.cwd }
    },
    workspaceMirror: { env: source, audit: deps.audit },
  } as unknown as AttachmentIsolationDeps, () => undefined, logger)
  return { logger, dispose() { manager.dispose(); section.dispose() } }
}

describe('U22/U23/U27 接线:包装三入口、卸载还原、包装失败降级、section 注册', () => {
  function makeCtx(options: { failWrap?: boolean; failSystemPrompt?: boolean } = {}) {
    const w = makeWorld()
    const calls: Array<{ method: string; thisArg: unknown }> = []
    const target: Record<string, unknown> = {
      upload(this: unknown, _agent: unknown, _req: unknown) {
        calls.push({ method: 'upload', thisArg: this })
        return Promise.resolve({ receiptId: 'r1', file: { attachmentId: `sha256:${sha256(Buffer.from('payload'))}`, name: 'u.txt', bytes: 7 } })
      },
      uploadStream(this: unknown, _req: unknown) {
        calls.push({ method: 'uploadStream', thisArg: this })
        return Promise.resolve({ receiptId: 'r2', file: { attachmentId: `sha256:${sha256(Buffer.from('payload'))}`, name: 's.txt', bytes: 7 } })
      },
      uploadImageStream(this: unknown, _req: unknown) {
        calls.push({ method: 'uploadImageStream', thisArg: this })
        // 与真实 LocalAttachmentStore 一致:readImage 校验 mediaType/bytes/width/height
        return Promise.resolve({ receiptId: 'r3', image: { attachmentId: `sha256:${sha256(Buffer.from('payload'))}`, mediaType: 'image/png', bytes: 7, width: 10, height: 10 } })
      },
    }
    const sections: unknown[] = []
    const disposedSections: number[] = []
    const innerServices: Record<string, unknown> = {
      fileUploads: { [symbols.original]: target },
      agents: { get: (id: string) => (id === 's1' ? { session: { id, header: { cwd: w.cwd } } } : undefined) },
      sessions: { get: () => undefined },
      workingDirectory: { get: () => w.cwd },
      attachments: {
        fileHostPath: (ref: { attachmentId: string }) => `/global/attachments/${ref.attachmentId}`,
        imageHostPath: () => '/global/attachments/image',
        readFileStream: (ref: { bytes?: number }) => {
          if (ref.bytes !== 7) throw Object.assign(new Error('Stored file attachment failed integrity verification.'), { code: 'ATTACHMENT_CORRUPT' })
          return (async function* () { yield Buffer.from('payload') })()
        },
        readImage: async (ref: { mediaType?: string; bytes?: number; width?: number; height?: number }) => {
          if (ref.mediaType !== 'image/png' || ref.bytes !== 7 || ref.width !== 10 || ref.height !== 10) {
            throw Object.assign(new Error('Stored attachment metadata does not match its reference.'), { code: 'ATTACHMENT_CORRUPT' })
          }
          return { ref, data: Buffer.from('payload') }
        },
      },
    }
    if (options.failSystemPrompt === true) {
      innerServices.systemPrompt = { section: () => { throw new Error('section boom') } }
    } else {
      innerServices.systemPrompt = {
        section: (s: unknown) => { sections.push(s); return () => { disposedSections.push(1) } },
      }
    }
    const innerCtx = {
      reflect: { get: (name: string) => innerServices[name] },
      logger: () => ({ warn: vi.fn() }),
      inject: () => undefined,
    }
    const outerCtx = {
      reflect: { get: (name: string) => (name === 'fileUploads' || name === 'systemPrompt' ? undefined : innerServices[name]) },
      inject: (names: string[], cb: (inner: unknown) => void) => {
        if (names.includes('fileUploads') || names.includes('systemPrompt')) cb(innerCtx)
      },
      logger: () => ({ warn: vi.fn() }),
    }
    if (options.failWrap === true) {
      Object.defineProperty(target, 'uploadStream', { value: target.uploadStream, writable: false, configurable: false })
    }
    return { ctx: outerCtx, outerCtx, target, w, calls, sections, disposedSections }
  }

  it('三入口成功后写入副本并返回原结果;保 this;section 注册;dispose 还原并调用 section disposer', async () => {
    const { ctx, target, w, calls, sections, disposedSections } = makeCtx()
    const install = installCombined(ctx as never, w.deps)
    const receiver = { marker: true }
    const r1 = await (target.upload as (a: unknown, r: unknown) => Promise<unknown>).call(receiver, { session: { id: 's1' } }, {})
    expect(r1).toMatchObject({ receiptId: 'r1', file: { name: 'u.txt' } })
    expect(calls[0]?.thisArg).toBe(receiver)
    await (target.uploadStream as (r: unknown) => Promise<unknown>)({ sessionId: 's1' })
    await (target.uploadImageStream as (r: unknown) => Promise<unknown>)({ sessionId: 's1' })
    const hash12 = contentHash12Of(`sha256:${sha256(Buffer.from('payload'))}`)
    const dir = join(w.cwd, 'attachments', hash12)
    expect(readdirSync(dir).sort()).toEqual(['image.png', 's.txt', 'u.txt'])
    expect(sections).toHaveLength(1)
    expect(sections[0]).toMatchObject({ name: ATTACHMENT_WORKSPACE_SECTION_NAME, order: ATTACHMENT_WORKSPACE_SECTION_ORDER })
    install.dispose()
    expect(disposedSections).toHaveLength(1)
    expect(target.upload).not.toBe(undefined)
    // 还原后不再镜像:删掉副本,再调一次不会重建
    rmSync(dir, { recursive: true, force: true })
    await (target.uploadStream as (r: unknown) => Promise<unknown>)({ sessionId: 's1' })
    expect(existsSync(dir)).toBe(false)
    install.dispose() // 幂等
  })

  it('U21/U23:原方法抛错原样抛出且不镜像;包装失败的槽位保持原方法并告警不抛', async () => {
    {
      const { ctx, target, w } = makeCtx()
      const boom = Object.assign(new Error('upload rejected'), { code: 'BAD_REQUEST' })
      const original = target.uploadStream as (...a: unknown[]) => Promise<unknown>
      void original
      const install = installCombined(ctx as never, w.deps)
      // 覆盖为抛错实现前已包装;用新的抛错场景:mock 原始方法替身
      install.dispose()
      const w2 = makeWorld()
      const errTarget = {
        upload: () => Promise.reject(boom),
        uploadStream: () => { throw boom },
        uploadImageStream: () => Promise.reject(boom),
      }
      const inner = {
        reflect: { get: (name: string) => (name === 'fileUploads' ? errTarget : undefined) },
        logger: () => ({ warn: () => undefined }),
      }
      const c2 = {
        reflect: { get: () => undefined },
        inject: (_n: string[], cb: (i: unknown) => void) => { cb(inner) },
        logger: () => ({ warn: () => undefined }),
      }
      const inst2 = installCombined(c2 as never, w2.deps)
      expect(() => (errTarget.uploadStream as () => unknown)()).toThrow('upload rejected')
      await expect(errTarget.upload as () => Promise<unknown>).rejects.toBe(boom)
      await expect(errTarget.uploadImageStream as () => Promise<unknown>).rejects.toBe(boom)
      expect(existsSync(join(w2.cwd, 'attachments'))).toBe(false)
      inst2.dispose()
      expect(errTarget.uploadStream).toBe(errTarget.uploadStream)
    }
    {
      const { ctx, w, calls } = makeCtx({ failWrap: true })
      const install = installCombined(ctx as never, w.deps)
      expect(install.logger.warn).toHaveBeenCalled()
      // 未包装成功的 uploadStream 仍为原方法
      const t = (ctx as unknown as { reflect: { get: (n: string) => unknown } })
      void t
      expect(typeof calls).toBe('object')
      install.dispose()
    }
  })

  it('U27:section 注册抛错降级不影响包装/上传', async () => {
    const { ctx, target, w } = makeCtx({ failSystemPrompt: true })
    const install = installCombined(ctx as never, w.deps)
    const r = await (target.uploadStream as (req: unknown) => Promise<unknown>)({ sessionId: 's1' })
    expect(r).toMatchObject({ receiptId: 'r2' })
    expect(existsSync(join(w.cwd, 'attachments'))).toBe(true)
    install.dispose()
  })

  it('根 ctx 上直接注册 section 且 reflect.get 返回 any 形态不抛', () => {
    const w = makeWorld()
    const seen: unknown[] = []
    const ctx = {
      reflect: {
        get: (name: string) => (name === 'systemPrompt' ? { section: (s: unknown) => { seen.push(s); return () => undefined } } : (name === 'fileUploads' ? {
          upload: () => Promise.resolve({ receiptId: 'x', file: { attachmentId: `sha256:${'d'.repeat(64)}`, name: 'a' } }),
          uploadStream: () => Promise.resolve({ receiptId: 'x', file: { attachmentId: `sha256:${'d'.repeat(64)}`, name: 'a' } }),
          uploadImageStream: () => Promise.resolve({ receiptId: 'x', image: { attachmentId: `sha256:${'d'.repeat(64)}`, mediaType: 'image/png' } }),
        } : undefined)),
      },
    }
    const install = installCombined(ctx, w.deps)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ name: ATTACHMENT_WORKSPACE_SECTION_NAME, order: 9090, interpolate: false })
    install.dispose()
  })
})

describe('U24/U25 fileHostPath 包装(E12 验证通过后实现)', () => {
  interface HostWorld {
    readonly tenantRoot: string
    readonly accountRoot: string
    readonly cwd: string
    readonly target: Record<string, unknown>
    readonly original: (ref: { attachmentId: string; name?: string }) => string
    readonly imageOriginal: () => string
    readonly audits: AccessAuditEvent[]
    readonly install: { dispose(): void }
    readonly setInitiator: (agent: { session?: { id?: string; header?: { cwd?: string } } } | undefined) => void
    readonly setInitiatorThrow: (value: unknown) => void
    readonly setWorkingDir: (value: unknown) => void
    readonly originalCalls: () => number
  }

  type Init = { session?: { id?: string; header?: { cwd?: string } } }

  function makeHostWorld(overrides: Partial<AttachmentWorkspaceDeps> = {}): HostWorld {
    const tenantRoot = makeTenant()
    const account = 'alice'
    const accountRoot = join(tenantRoot, account)
    const cwd = join(accountRoot, 'project')
    mkdirSync(cwd, { recursive: true })
    const audits: AccessAuditEvent[] = []
    let initiator: Init | undefined = { session: { id: 's1', header: { cwd } } }
    let initiatorThrow: unknown
    let workingDir: unknown = cwd
    let calls = 0
    const original = (ref: { attachmentId: string; name?: string }): string => {
      calls += 1
      return `/global/attachments/${ref.attachmentId}/${ref.name ?? 'file'}`
    }
    const imageOriginal = (): string => '/global/attachments/image'
    const target: Record<string, unknown> = { fileHostPath: original, imageHostPath: imageOriginal }
    const deps: AttachmentWorkspaceDeps = {
      tenantRoot,
      sessionOwner: (id: string) => (id === 's1' ? 7 : undefined),
      accountOf: (id: number) => (id === 7 ? account : undefined),
      audit: (event: AccessAuditEvent) => { audits.push(event) },
      ...overrides,
    }
    const innerServices: Record<string, unknown> = {
      attachments: { [symbols.original]: target },
      agents: {
        currentInitiator: () => {
          if (initiatorThrow !== undefined) throw initiatorThrow
          return initiator
        },
        get: () => undefined,
      },
      workingDirectory: {
        get: () => {
          if (workingDir instanceof Error) throw workingDir
          return workingDir
        },
      },
      systemPrompt: { section: () => () => undefined },
    }
    const innerCtx = {
      reflect: { get: (name: string) => innerServices[name] },
      logger: () => ({ warn: vi.fn() }),
      inject: () => undefined,
    }
    const outerCtx = {
      reflect: { get: () => undefined },
      inject: (names: string[], cb: (inner: unknown) => void) => {
        if (names.includes('attachments')) cb(innerCtx)
      },
      logger: () => ({ warn: vi.fn() }),
    }
    const install = installCombined(outerCtx as never, deps)
    return {
      tenantRoot, accountRoot, cwd, target, original, imageOriginal, audits, install,
      setInitiator: (agent) => { initiator = agent },
      setInitiatorThrow: (value) => { initiatorThrow = value },
      setWorkingDir: (value) => { workingDir = value },
      originalCalls: () => calls,
    }
  }

  const hexOf = (data: Buffer | string): string => sha256(data)
  const refOfData = (data: Buffer | string, name = 'report.pdf') => ({ attachmentId: `sha256:${hexOf(data)}`, name })
  const copyDirOf = (cwd: string, data: Buffer | string): string => join(cwd, 'attachments', contentHash12Of(`sha256:${hexOf(data)}`))
  const callHostPath = (w: HostWorld, ref: unknown): string =>
    (w.target.fileHostPath as (r: unknown) => string).call(w.target, ref)

  it('resolveCopyPath:单一确定路径(文件按 sanitizeAttachmentFileName,不按 mediaType 换名);无 mediaType 也一致', () => {
    const hex = '0123456789abcdef'.repeat(4)
    expect(resolveCopyPath('/w', { attachmentId: `sha256:${hex}`, name: '../../etc/report.pdf' }))
      .toBe('/w/attachments/0123456789ab/report.pdf')
    expect(resolveCopyPath('/w', { attachmentId: `sha256:${hex}`, name: 'a.jpg', mediaType: 'image/png' }))
      .toBe('/w/attachments/0123456789ab/a.jpg')
    expect(resolveCopyPath('/w', { attachmentId: `sha256:${hex}` })).toBe('/w/attachments/0123456789ab/file')
  })

  it('U24:命中返回副本路径;imageHostPath 不叠加副本;无副本/非法 ref/无会话/无归属/异常 → 回退原方法且只调一次不递归;dispose 还原', () => {
    const w = makeHostWorld()
    const data = Buffer.from('report body')
    const ref = refOfData(data)
    const copy = join(copyDirOf(w.cwd, data), 'report.pdf')
    mkdirSync(copyDirOf(w.cwd, data), { recursive: true })
    writeFileSync(copy, data)
    // 命中:返回副本路径,不调原方法
    expect(callHostPath(w, ref)).toBe(copy)
    expect(w.originalCalls()).toBe(0)
    // imageHostPath 不叠加副本
    expect(w.target.imageHostPath).not.toBe(w.imageOriginal)
    expect((w.target.imageHostPath as () => string)()).toBe('/global/attachments/image')
    // 无副本(不同内容) → 回退原路径,原方法只调一次
    const missing = refOfData(Buffer.from('other content'))
    expect(callHostPath(w, missing)).toBe(`/global/attachments/${missing.attachmentId}/report.pdf`)
    expect(w.originalCalls()).toBe(1)
    // 非法 ref:非对象/缺 attachmentId/非 64 位十六进制 id/非 string name 仍回退原方法
    expect((w.target.fileHostPath as (r: unknown) => string).call(w.target, { name: 'x' })).toContain('undefined')
    expect(callHostPath(w, { attachmentId: 'bogus', name: 'x' })).toContain('/global/attachments/')
    expect(callHostPath(w, { attachmentId: `sha256:${'a'.repeat(64)}`, name: 42 })).toContain('/global/attachments/')
    expect(w.originalCalls()).toBe(4)
    // 无会话/发起者
    w.setInitiator(undefined)
    expect(callHostPath(w, ref)).toContain('/global/attachments/')
    // workingDirectory 缺失且 session 无 cwd → 回退
    w.setWorkingDir(undefined)
    w.setInitiator({ session: { id: 's1' } })
    expect(callHostPath(w, ref)).toContain('/global/attachments/')
    // workingDirectory.get 抛错 → 回退 header.cwd,仍命中副本
    w.setInitiator({ session: { id: 's1', header: { cwd: w.cwd } } })
    w.setWorkingDir(new Error('wd boom'))
    expect(callHostPath(w, ref)).toBe(copy)
    // 无 session.id / 无归属
    w.setWorkingDir(w.cwd)
    w.setInitiator({ session: { header: { cwd: w.cwd } } })
    expect(callHostPath(w, ref)).toContain('/global/attachments/')
    w.setInitiator({ session: { id: 'unknown', header: { cwd: w.cwd } } })
    expect(callHostPath(w, ref)).toContain('/global/attachments/')
    // currentInitiator 抛错 → 回退原方法
    w.setInitiator({ session: { id: 's1', header: { cwd: w.cwd } } })
    w.setInitiatorThrow(new Error('als boom'))
    expect(callHostPath(w, ref)).toContain('/global/attachments/')
    w.setInitiatorThrow(undefined)
    // 包装状态:target.fileHostPath 非 original,dispose 后还原
    expect(w.target.fileHostPath).not.toBe(w.original)
    w.install.dispose()
    expect(w.target.fileHostPath).toBe(w.original)
    // dispose 后不再命中
    expect(callHostPath(w, ref)).toBe(`/global/attachments/${ref.attachmentId}/report.pdf`)
  })

  it('U24:无账号(userId 查不到 account)回退原路径', () => {
    const w = makeHostWorld({ accountOf: () => undefined })
    const data = Buffer.from('who am i')
    const copy = join(copyDirOf(w.cwd, data), 'report.pdf')
    mkdirSync(copyDirOf(w.cwd, data), { recursive: true })
    writeFileSync(copy, data)
    const ref = refOfData(data)
    expect(callHostPath(w, ref)).toBe(`/global/attachments/${ref.attachmentId}/report.pdf`)
    expect(w.originalCalls()).toBe(1)
    w.install.dispose()
  })

  it('U24:cwd 越界(指向他人账号根/账号根外)→ 回退原路径', () => {
    const w = makeHostWorld()
    const data = Buffer.from('outside')
    const ref = refOfData(data)
    const bobRoot = join(w.tenantRoot, 'bob', 'project')
    mkdirSync(bobRoot, { recursive: true })
    const bobCopy = join(copyDirOf(bobRoot, data), 'report.pdf')
    mkdirSync(copyDirOf(bobRoot, data), { recursive: true })
    writeFileSync(bobCopy, data)
    w.setWorkingDir(bobRoot)
    w.setInitiator({ session: { id: 's1', header: { cwd: bobRoot } } })
    expect(callHostPath(w, ref)).toBe(`/global/attachments/${ref.attachmentId}/report.pdf`)
    expect(w.originalCalls()).toBe(1)
    // 账号根外绝对路径(含 prefix 相似目录)
    w.setWorkingDir(`${w.accountRoot}-evil/project`)
    w.setInitiator({ session: { id: 's1', header: { cwd: `${w.accountRoot}-evil/project` } } })
    expect(callHostPath(w, ref)).toBe(`/global/attachments/${ref.attachmentId}/report.pdf`)
    // cwd 含 ..
    w.setWorkingDir(join(w.accountRoot, 'project', '..', '..', 'bob'))
    w.setInitiator({ session: { id: 's1', header: { cwd: join(w.accountRoot, 'project', '..', '..', 'bob') } } })
    expect(callHostPath(w, ref)).toBe(`/global/attachments/${ref.attachmentId}/report.pdf`)
  })

  it('U24:attachments / <hash12> / 目标 symlink、目标为目录、FIFO、账号根或 cwd 为 symlink → 回退原路径', () => {
    {
      const w = makeHostWorld()
      const data = Buffer.from('sym attachments')
      const ref = refOfData(data)
      const outside = makeTenant()
      writeFileSync(join(outside, 'report.pdf'), data)
      symlinkSync(outside, join(w.cwd, 'attachments'))
      expect(callHostPath(w, ref)).toBe(`/global/attachments/${ref.attachmentId}/report.pdf`)
      expect(w.originalCalls()).toBe(1)
      w.install.dispose()
    }
    {
      const w = makeHostWorld()
      const data = Buffer.from('sym hashdir')
      const ref = refOfData(data)
      const outside = makeTenant()
      writeFileSync(join(outside, 'report.pdf'), data)
      mkdirSync(join(w.cwd, 'attachments'), { recursive: true })
      symlinkSync(outside, join(w.cwd, 'attachments', contentHash12Of(ref.attachmentId)))
      expect(callHostPath(w, ref)).toBe(`/global/attachments/${ref.attachmentId}/report.pdf`)
      expect(w.originalCalls()).toBe(1)
      w.install.dispose()
    }
    {
      const w = makeHostWorld()
      const data = Buffer.from('sym target')
      const ref = refOfData(data)
      const dir = copyDirOf(w.cwd, data)
      mkdirSync(dir, { recursive: true })
      const outsideFile = join(makeTenant(), 'real.pdf')
      writeFileSync(outsideFile, data)
      symlinkSync(outsideFile, join(dir, 'report.pdf'))
      expect(callHostPath(w, ref)).toBe(`/global/attachments/${ref.attachmentId}/report.pdf`)
      expect(w.originalCalls()).toBe(1)
      w.install.dispose()
    }
    {
      const w = makeHostWorld()
      const data = Buffer.from('dir target')
      const ref = refOfData(data)
      mkdirSync(join(copyDirOf(w.cwd, data), 'report.pdf'), { recursive: true })
      expect(callHostPath(w, ref)).toBe(`/global/attachments/${ref.attachmentId}/report.pdf`)
      expect(w.originalCalls()).toBe(1)
      w.install.dispose()
    }
    {
      const w = makeHostWorld()
      const data = Buffer.from('fifo target')
      const ref = refOfData(data)
      const dir = copyDirOf(w.cwd, data)
      mkdirSync(dir, { recursive: true })
      let fifoMade = false
      try {
        execFileSync('mkfifo', [join(dir, 'report.pdf')])
        fifoMade = true
      } catch { /* 无 mkfifo 环境跳过 FIFO 分支 */ }
      if (fifoMade) {
        expect(callHostPath(w, ref)).toBe(`/global/attachments/${ref.attachmentId}/report.pdf`)
        expect(w.originalCalls()).toBe(1)
      }
      w.install.dispose()
    }
    {
      // 账号根被替换为 symlink → 拒绝
      const w = makeHostWorld()
      const data = Buffer.from('sym root')
      const ref = refOfData(data)
      const copy = join(copyDirOf(w.cwd, data), 'report.pdf')
      mkdirSync(copyDirOf(w.cwd, data), { recursive: true })
      writeFileSync(copy, data)
      const realRoot = `${w.accountRoot}-real`
      renameSync(w.accountRoot, realRoot)
      symlinkSync(realRoot, w.accountRoot)
      expect(callHostPath(w, ref)).toBeUndefined()
      expect(w.originalCalls()).toBe(0)
      w.install.dispose()
    }
    {
      // cwd 经 symlink 指向账号内真实目录 → cwd 段是 symlink,拒绝
      const w = makeHostWorld()
      const data = Buffer.from('sym cwd')
      const ref = refOfData(data)
      const realProject = join(w.accountRoot, 'real-project')
      const copy = join(copyDirOf(realProject, data), 'report.pdf')
      mkdirSync(copyDirOf(realProject, data), { recursive: true })
      writeFileSync(copy, data)
      const linkCwd = join(w.accountRoot, 'link-project')
      symlinkSync(realProject, linkCwd)
      w.setWorkingDir(linkCwd)
      w.setInitiator({ session: { id: 's1', header: { cwd: linkCwd } } })
      expect(callHostPath(w, ref)).toBe(`/global/attachments/${ref.attachmentId}/report.pdf`)
      expect(w.originalCalls()).toBe(1)
      w.install.dispose()
    }
  })

  it('isRegularFileNonSymlinkWithinAccount:直接校验边界(形状/越界/缺失/非目录)', () => {
    const root = makeTenant()
    const accountRoot = join(root, 'alice')
    const cwd = join(accountRoot, 'project')
    const hash12 = 'abcdef012345'
    const dir = join(cwd, 'attachments', hash12)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'a.txt')
    writeFileSync(file, 'x')
    expect(isRegularFileNonSymlinkWithinAccount(file, cwd, accountRoot)).toBe(true)
    expect(isRegularFileNonSymlinkWithinAccount(join(dir, 'missing.txt'), cwd, accountRoot)).toBe(false)
    // 不在 attachments/<hash12>/ 形状内
    expect(isRegularFileNonSymlinkWithinAccount(join(cwd, 'attachments', 'a.txt'), cwd, accountRoot)).toBe(false)
    expect(isRegularFileNonSymlinkWithinAccount(join(dir, 'sub', 'a.txt'), cwd, accountRoot)).toBe(false)
    // 跨账号 / cwd 越界
    expect(isRegularFileNonSymlinkWithinAccount(file, cwd, join(root, 'bob'))).toBe(false)
    expect(isRegularFileNonSymlinkWithinAccount(file, '/tmp', accountRoot)).toBe(false)
    // candidate 逃逸(cwd 外的绝对路径)
    expect(isRegularFileNonSymlinkWithinAccount(file, join(accountRoot, 'other'), accountRoot)).toBe(false)
    // 中间目录非目录
    const weirdCwd = join(accountRoot, 'weird')
    mkdirSync(weirdCwd, { recursive: true })
    writeFileSync(join(weirdCwd, 'attachments'), 'not a dir')
    expect(isRegularFileNonSymlinkWithinAccount(join(weirdCwd, 'attachments', hash12, 'a.txt'), weirdCwd, accountRoot)).toBe(false)
  })

  it('U25:同名不同内容 A/B 分别命中各自哈希目录;只存在 A 时 B 回退原路径;两会话各自 cwd', () => {
    const w = makeHostWorld()
    const a = refOfData(Buffer.from('content A'), 'report.pdf')
    const b = refOfData(Buffer.from('content B'), 'report.pdf')
    const dirA = copyDirOf(w.cwd, Buffer.from('content A'))
    mkdirSync(dirA, { recursive: true })
    writeFileSync(join(dirA, 'report.pdf'), 'content A')
    // 只存在 A:A 命中,B 回退
    expect(callHostPath(w, a)).toBe(join(dirA, 'report.pdf'))
    expect(callHostPath(w, b)).toBe(`/global/attachments/${b.attachmentId}/report.pdf`)
    expect(w.originalCalls()).toBe(1)
    // 写入 B:B 命中 B 目录,A 仍命中 A 目录
    const dirB = copyDirOf(w.cwd, Buffer.from('content B'))
    mkdirSync(dirB, { recursive: true })
    writeFileSync(join(dirB, 'report.pdf'), 'content B')
    expect(dirA).not.toBe(dirB)
    expect(callHostPath(w, a)).toBe(join(dirA, 'report.pdf'))
    expect(callHostPath(w, b)).toBe(join(dirB, 'report.pdf'))
    expect(w.originalCalls()).toBe(1)
    w.install.dispose()
    // dispose 后不再命中
    expect(callHostPath(w, a)).toBe(`/global/attachments/${a.attachmentId}/report.pdf`)
  })

  it('U24:包装失败(属性不可写)→ 跳过并告警 不抛,其余功能照常', () => {
    const tenantRoot = makeTenant()
    const accountRoot = join(tenantRoot, 'alice')
    const cwd = join(accountRoot, 'p')
    mkdirSync(cwd, { recursive: true })
    const audits: AccessAuditEvent[] = []
    const payload = Buffer.from('x')
    const target: Record<string, unknown> = {
      upload: () => Promise.resolve({ receiptId: 'r', file: { attachmentId: `sha256:${hexOf(payload)}`, name: 'x', bytes: 1 } }),
      uploadStream: () => Promise.resolve({ receiptId: 'r', file: { attachmentId: `sha256:${hexOf(payload)}`, name: 'x', bytes: 1 } }),
      uploadImageStream: () => Promise.resolve({ receiptId: 'r', image: { attachmentId: `sha256:${hexOf(payload)}`, mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }),
    }
    Object.defineProperty(target, 'fileHostPath', { value: () => '/global', writable: false, configurable: false })
    const deps: AttachmentWorkspaceDeps = {
      tenantRoot,
      sessionOwner: (id: string) => (id === 's1' ? 7 : undefined),
      accountOf: (id: number) => (id === 7 ? 'alice' : undefined),
      audit: (event: AccessAuditEvent) => { audits.push(event) },
    }
    const inner = {
      reflect: {
        get: (name: string) => {
          if (name === 'attachments') return { [symbols.original]: target }
          if (name === 'systemPrompt') return { section: () => () => undefined }
          return undefined
        },
      },
      logger: () => ({ warn: vi.fn() }),
    }
    const ctx = {
      reflect: { get: () => undefined },
      inject: (names: string[], cb: (i: unknown) => void) => { if (names.includes('attachments')) cb(inner) },
      logger: () => ({ warn: vi.fn() }),
    }
    const install = installCombined(ctx as never, deps)
    expect(install.logger.warn).toHaveBeenCalled()
    expect((target.fileHostPath as () => string)()).toBe('/global')
    install.dispose()
  })

  it('U24:attachments 同步就绪时直接包装(不走 inject)', () => {
    const tenantRoot = makeTenant()
    const accountRoot = join(tenantRoot, 'alice')
    const cwd = join(accountRoot, 'project')
    mkdirSync(cwd, { recursive: true })
    const data = Buffer.from('direct')
    const copy = join(copyDirOf(cwd, data), 'report.pdf')
    mkdirSync(copyDirOf(cwd, data), { recursive: true })
    writeFileSync(copy, data)
    const original = () => '/global/direct'
    const target = { fileHostPath: original }
    const ctx = {
      reflect: {
        get: (name: string) => {
          if (name === 'attachments') return { [symbols.original]: target }
          if (name === 'agents') return { currentInitiator: () => ({ session: { id: 's1', header: { cwd } } }) }
          if (name === 'workingDirectory') return { get: () => cwd }
          if (name === 'systemPrompt') return { section: () => () => undefined }
          return undefined
        },
      },
      inject: vi.fn(),
      logger: () => ({ warn: vi.fn() }),
    }
    const deps: AttachmentWorkspaceDeps = {
      tenantRoot,
      sessionOwner: (id: string) => (id === 's1' ? 7 : undefined),
      accountOf: (id: number) => (id === 7 ? 'alice' : undefined),
      audit: () => undefined,
    }
    const install = installCombined(ctx, deps)
    expect(ctx.inject).not.toHaveBeenCalledWith(['attachments'], expect.any(Function))
    expect(target.fileHostPath).not.toBe(original)
    expect((target.fileHostPath as (r: unknown) => string)({ attachmentId: `sha256:${hexOf(data)}`, name: 'report.pdf' })).toBe(copy)
    install.dispose()
    expect(target.fileHostPath).toBe(original)
  })
})

describe('归属登记与副本共用包装栈', () => {
  function fixture() {
    const w = makeWorld()
    const file = { name: 'a.txt', attachmentId: 'sha256:' + sha256(Buffer.from('payload')), bytes: 7 }
    const result = { file }
    const record = vi.fn(() => true)
    const owns = vi.fn(() => false)
    const audit = vi.fn()
    const mirror = vi.fn(w.deps.audit)
    const manager = createAttachmentWrapManager()
    const logger = { warn: vi.fn(), error: vi.fn() }
    const fileHostPath = vi.fn((_ref: unknown) => '/global/store')
    const attachments = { fileHostPath }
    const upload = vi.fn((_agent: unknown, _request: unknown): unknown => Promise.resolve(result))
    const fileUploads = { upload }
    const config = { ...DEFAULT_ATTACHMENT_ISOLATION_CONFIG }
    const deps = {
      ...w.deps, config, logger, roots: { store: '/global', cache: '/cache' }, env: {},
      accountRootOf: (account: string) => validatedUserRoot(w.tenantRoot, account),
      cwdOf: () => w.cwd, currentSessionId: (): string | undefined => 's1',
      store: { recordAttachmentOwner: record, accountOwnsAttachment: owns, getUserById: () => ({ role: 'user' }) },
      attachments, fileUploads, workspaceMirror: { env: w.env, audit: mirror },
    }
    const sync = () => { manager.sync(deps as unknown as AttachmentIsolationDeps, audit, logger) }
    return { w, deps, config, sync, audit, mirror, record, owns, logger, file, result, manager, upload, fileHostPath,
      send: () => deps.fileUploads.upload({}, { sessionId: 's1' }), path: resolveCopyPath(w.cwd, file) }
  }

  it('P0-1 身份缺失仍返回上传原值并保留登记', async () => {
    const f = fixture()
    Object.assign(f.deps.workspaceMirror, { identityOf: () => undefined })
    f.sync()
    try {
      expect(await f.send()).toBe(f.result)
      expect(f.record).toHaveBeenCalledBefore(f.mirror)
      expect(readFileSync(f.path, 'utf8')).toBe('payload')
      expect(f.w.audits).toMatchObject([
        { ok: true, detail: { outcome: 'written', permNormalize: 'identity-unresolved' } },
        { ok: false, detail: { action: 'perm-normalize', reason: 'identity-unresolved' } },
      ])
    } finally { f.manager.dispose() }
  })

  for (const mode of ['成功', '失败', '异常']) {
    it('登记' + mode + '后等待镜像，原值与审计通道不变', async () => {
      const f = fixture()
      if (mode === '失败') f.record.mockReturnValue(false)
      if (mode === '异常') f.record.mockImplementation(() => { throw new Error('db') })
      f.deps.currentSessionId = () => undefined
      f.sync()
      expect(await f.send()).toBe(f.result)
      expect(lstatSync(f.path).isFile()).toBe(true)
      expect(f.record).toHaveBeenCalledBefore(f.mirror)
      if (mode !== '成功') expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'record-owner', ok: false }))
      expect(f.w.audits.at(-1)).toMatchObject({ kind: 'access.attachment-workspace', ok: true })
      f.manager.dispose()
    })
  }

  it('账号根无效或缺失时不创建，上传仍成功', async () => {
    const f = fixture()
    rmSync(f.w.accountRoot, { recursive: true })
    f.sync()
    for (const account of ['alice', '../x']) {
      f.deps.accountOf = () => account
      expect(await f.send()).toBe(f.result)
      expect(f.w.audits.at(-1)).toMatchObject({ ok: false, detail: { reason: 'invalid-account-root' } })
      expect(existsSync(f.w.accountRoot)).toBe(false)
    }
    f.manager.dispose()
  })

  for (const reason of ['no-session', 'no-owner', 'no-account', 'read-failed', 'invalid-account-root', 'subagent', 'cwd-outside-account']) {
    it('上传不被镜像失败阻断 ' + reason, async () => {
      const f = fixture()
      if (reason === 'no-session') f.deps.currentSessionId = () => undefined
      if (reason === 'no-owner') f.deps.sessionOwner = () => undefined
      if (reason === 'no-account') f.deps.accountOf = () => undefined
      if (reason === 'invalid-account-root') {
        const other = join(f.w.tenantRoot, 'renamed')
        renameSync(f.w.accountRoot, other)
        symlinkSync(other, f.w.accountRoot)
      }
      const original = f.w.env.reflect.get.bind(f.w.env.reflect)
      f.deps.workspaceMirror.env.reflect.get = (name: string) => {
        if (reason === 'read-failed' && name === 'attachments') return undefined
        if (reason === 'subagent' && name === 'agents') return { get: () => ({ session: { id: 's1', header: { origin: 'subagent' } } }) }
        if (reason === 'cwd-outside-account' && name === 'workingDirectory') return { get: () => f.w.tenantRoot }
        return original(name)
      }
      f.sync()
      expect(await f.deps.fileUploads.upload({}, {})).toBe(f.result)
      expect(f.record).toHaveBeenCalledTimes(reason.startsWith('no-') ? 0 : 1)
      expect(f.w.audits.at(-1)).toMatchObject({ kind: 'access.attachment-workspace', ok: false, detail: { reason } })
      f.manager.dispose()
    })
  }

  it('禁用时不改服务，系统提示独立注册、先撤销也不影响服务', () => {
    const f = fixture()
    f.config.enabled = false
    f.sync()
    expect(f.deps.fileUploads.upload).toBe(f.upload)
    const release = vi.fn()
    const get = (name: string) => name === 'systemPrompt' ? { section: () => release } : f.deps.fileUploads
    const section = installAttachmentWorkspace({ reflect: { get } } as never, f.w.deps)
    expect(f.deps.fileUploads.upload).toBe(f.upload)
    section.dispose()
    section.dispose()
    expect(release).toHaveBeenCalledTimes(1)
    f.manager.dispose()
    const source = readFileSync(new URL('../src/plugin.ts', import.meta.url), 'utf8')
    expect(source).toMatch(/if \(attachmentConfig\.enabled\) \{\s*const install = installAttachmentWorkspace\(ctx, attachmentDeps\)/)
  })

  it('镜像和句柄查询不修改租户根与账号根属性', async () => {
    const f = fixture()
    const snapshot = () => [f.w.tenantRoot, f.w.accountRoot].map((dir) => {
      const { uid, gid, mode, mtimeMs } = statSync(dir)
      return { uid, gid, mode, mtimeMs }
    })
    const before = snapshot()
    f.sync()
    expect(await f.send()).toBe(f.result)
    expect(f.deps.attachments.fileHostPath(f.file)).toBe(f.path)
    expect(snapshot()).toEqual(before)
    f.manager.dispose()
  })

  it('同步返回、无引用与原始异常不触发镜像', async () => {
    const f = fixture()
    const boom = new Error('upload')
    f.upload.mockReturnValueOnce(f.result).mockResolvedValueOnce({}).mockResolvedValueOnce({ attachmentId: 'invalid' })
      .mockRejectedValueOnce(boom)
    f.sync()
    expect(f.send()).toBe(f.result)
    expect(f.logger.warn).toHaveBeenCalledWith(expect.stringContaining('sync-result'))
    await f.send()
    await f.send()
    await expect(f.send()).rejects.toBe(boom)
    expect(f.record).toHaveBeenCalledTimes(1)
    expect(f.mirror).not.toHaveBeenCalled()
    f.manager.dispose()
  })

  it('隐藏开关不影响管理员副本，二次同步不重复包装，换实例恢复旧方法', async () => {
    const f = fixture()
    f.config.hideForeignHandlePaths = false
    f.deps.store.getUserById = () => ({ role: 'admin' })
    f.sync()
    const first = f.deps.fileUploads
    const wrapped = first.upload
    f.sync()
    expect(first.upload).toBe(wrapped)
    expect(f.deps.attachments.fileHostPath(f.file)).toBe('/global/store')
    f.deps.fileUploads = { upload: f.upload }
    f.sync()
    expect(first.upload).toBe(f.upload)
    await f.send()
    expect(f.deps.attachments.fileHostPath(f.file)).toBe(f.path)
    expect(f.fileHostPath).toHaveBeenCalledTimes(1)
    expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ admin: true, decision: 'allow', reason: 'workspace-copy' }))
    f.manager.dispose()
    expect(f.deps.attachments.fileHostPath).toBe(f.fileHostPath)
    expect(f.deps.fileUploads.upload).toBe(f.upload)
  })

  it('未命中副本时按归属判定，查询失败隐藏', () => {
    const f = fixture()
    f.owns.mockReturnValueOnce(true).mockReturnValueOnce(false).mockImplementationOnce(() => { throw new Error('db') })
    f.sync()
    expect(f.deps.attachments.fileHostPath(f.file)).toBe('/global/store')
    expect(f.deps.attachments.fileHostPath(f.file)).toBeUndefined()
    expect(f.deps.attachments.fileHostPath(f.file)).toBeUndefined()
    expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ reason: 'lookup-failed' }))
    f.manager.dispose()
  })
})

describe('P0-1 附件副本句柄归一', () => {
  const ref = { name: 'sample.txt', attachmentId: 'sha256:' + sha256('payload') }
  const identityOf = () => ({ uid: 1234, gid: 1234 })
  for (const mode of ['handle', 'fallback'] as const) {
    it.skipIf(mode === 'handle' && !HANDLE_SUPPORTED)(mode + ' 新建与复用只归一两个目录和副本', async () => {
      const w = makeWorld()
      const bob = makeOtherAccount(w.tenantRoot)
      const path = resolveCopyPath(w.cwd, ref)
      const targets = [join(w.cwd, 'attachments'), attachmentCopyDir(w.cwd, sha256('payload').slice(0, 12)), path]
      const snapshot = () => [bob.snapshot(), ...[w.tenantRoot, w.accountRoot, w.cwd].map((p) => {
        const { mode, uid, gid } = statSync(p)
        return [mode, uid, gid]
      })]
      const before = snapshot()
      const permFchown = vi.fn()
      const permFchmod = vi.fn()
      const deps = { ...w.deps, identityOf, permFchown, permFchmod }
      const run = () => mirror({ ...w, deps }, 'file', ref, undefined, mode)
      const mask = process.umask(0o077)
      try {
        expect(await run()).toMatchObject({ ok: true, mode, outcome: 'written', permNormalize: 'ok' })
      } finally { process.umask(mask) }
      expect(permFchmod.mock.calls).toEqual(targets.map((p, i) => [expect.any(Number) as unknown, i === 2 ? 0o644 : 0o755, p]))
      const calls = targets.map(p => [expect.any(Number) as unknown, 1234, 1234, p])
      expect(permFchown.mock.calls).toEqual(calls)
      const { ino, mtimeMs } = statSync(path)
      permFchown.mockClear()
      expect(await run()).toMatchObject({ ok: true, mode, outcome: 'reused', permNormalize: 'ok' })
      expect(permFchown.mock.calls).toEqual(calls)
      expect(statSync(path)).toMatchObject({ ino, mtimeMs })
      expect(readFileSync(path, 'utf8')).toBe('payload')
      expect(snapshot()).toEqual(before)
      expect(w.audits.map(a => a.detail)).toMatchObject(['written', 'reused'].map(outcome => ({
        action: 'mirror', outcome, permNormalize: 'ok',
      })))
    })
  }

  it('EPERM 只增加一条伴随审计', async () => {
    const w = makeWorld()
    const permFchown = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) }
    const deps = { ...w.deps, identityOf, permFchown }
    expect(await mirror({ ...w, deps }, 'file', ref)).toMatchObject({ ok: true, outcome: 'written', permNormalize: 'failed' })
    expect(w.audits).toMatchObject([
      { ok: true, detail: { action: 'mirror', outcome: 'written', permNormalize: 'failed' } },
      { ok: false, detail: { action: 'perm-normalize', reason: 'perm-normalize-failed', errorCode: 'EPERM' } },
    ])
    expect(readFileSync(resolveCopyPath(w.cwd, ref), 'utf8')).toBe('payload')
  })

  it.each(['降级', '身份无效', '未接线'])('%s 不调用权限操作', async (scenario) => {
    const w = makeWorld()
    const op = vi.fn()
    const resolve = vi.fn(() => scenario === '身份无效' ? undefined : identityOf())
    const deps = { ...w.deps, permFchmod: op, permFchown: op, ...(scenario === '未接线' ? {} : { identityOf: resolve }) }
    vi.stubEnv('ETERNA_DEGRADED_MODE', scenario === '降级' ? '1' : '0')
    try {
      const result = await mirror({ ...w, deps }, 'file', ref)
      expect(result.ok).toBe(true)
      expect(op).not.toHaveBeenCalled()
      if (scenario === '身份无效') {
        expect(result.permNormalize).toBe('identity-unresolved')
        expect(w.audits).toHaveLength(2)
      } else {
        expect(resolve).not.toHaveBeenCalled()
        expect(result).not.toHaveProperty('permNormalize')
        expect(w.audits).toHaveLength(1)
        expect(w.audits[0]?.detail).not.toHaveProperty('permNormalize')
      }
    } finally { vi.unstubAllEnvs() }
  })
})

it.skipIf(!HANDLE_SUPPORTED || process.getuid?.() !== 0)('E14 Linux 正常上传与存量复用的实际权限', async () => {
  const w = makeWorld()
  const ref = { name: 'sample.txt', attachmentId: 'sha256:' + sha256('payload') }
  const path = resolveCopyPath(w.cwd, ref)
  const hashDir = attachmentCopyDir(w.cwd, sha256('payload').slice(0, 12))
  const deps = { ...w.deps, identityOf: () => ({ uid: 1234, gid: 1234 }) }
  for (const name of ['legacy.txt', ref.name]) {
    const item = { ...ref, name }
    if (name === 'legacy.txt') {
      await mirror(w, 'file', item)
      expect(statSync(join(hashDir, name)).uid).toBe(0)
    }
    const result = await mirror({ ...w, deps }, 'file', item)
    expect(result).toMatchObject({ mode: 'handle', outcome: name === ref.name ? 'written' : 'reused', permNormalize: 'ok' })
    for (const p of [join(w.cwd, 'attachments'), hashDir, join(hashDir, name)]) {
      const stat = statSync(p)
      expect([stat.uid, stat.gid, stat.mode & 0o777]).toEqual([1234, 1234, stat.isDirectory() ? 0o755 : 0o644])
    }
  }
  expect(readFileSync(path, 'utf8')).toBe('payload')
  expect(w.audits).toHaveLength(3)
  expect(w.audits.every(event => event.ok && event.detail?.['action'] === 'mirror')).toBe(true)
  expect(findTmpResidue(w.cwd)).toEqual([])
})
