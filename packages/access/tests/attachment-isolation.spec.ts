/**
 * 81/82 全局附件库租户隔离:单元 + 集成(不依赖上游服务实例;按 82 §4 的 U/I 编号)。
 *
 * 覆盖:store 迁移/归属索引(U1-U5)、路径分类与判定(U6-U13、U19-U20、U31-U35)、
 * 参数抽取(U14-U18)、服务包装与读/终端守卫(U21-U30、U36、U40-U41、U46)、
 * 83 钳制替身与顺序无关性(U37-U39)、回填脚本(U42-U45、I25)、
 * 集成场景(I1-I15、I21-I24)以及架构设计师补充的账号目录限制(81 §2.6)。
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  ACCOUNT_ROOT_DENY_REASON,
  ACCOUNT_SCOPED_TOOL_NAMES,
  READ_DENY_REASON,
  READ_TOOL_NAMES,
  RPC_DENY_REASON,
  TERMINAL_DENY_REASON,
  TerminalLimitExceededError,
  attachmentPathDecision,
  classifyAttachmentPath,
  decideAttachmentAccess,
  expandHomePrefix,
  extractReadToolPaths,
  extractTerminalPaths,
  isAttachmentId,
  type AttachmentRoots,
  type OwnershipLookup,
} from '../src/attachment-isolation.ts'
import {
  DEFAULT_ATTACHMENT_ISOLATION_CONFIG,
  activePromptSession,
  createAttachmentWrapManager,
  createSessionScopeManager,
  installAttachmentIsolation,
  installAttachmentServiceWraps,
  installPromptSessionScope,
  installSessionScopes,
  runWithInternalHostCall,
  resolveAttachmentIsolationConfig,
  runWithPromptSession,
  type AttachmentIsolationConfig,
  type AttachmentIsolationDeps,
  type AttachmentOn,
  type AttachmentToolExec,
  type PromptSessionServiceFace,
  type WorkspaceFilesFace,
  type OfficeKitFace,
  type DesktopFilesFace,
} from '../src/attachment-guard.ts'
import * as storeModule from '../src/store.ts'
import { UserStore } from '../src/store.ts'
import { withinRoot } from '../src/within-root.ts'

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const SHA_C = 'c'.repeat(64)
const SHA_D = 'd'.repeat(64)
const SHA_E = 'e'.repeat(64)
const SHA_F = 'f'.repeat(64)
const SHA_1 = '1'.repeat(64)

const idOf = (sha: string): string => `sha256:${sha}`

type AuditRecord = Record<string, unknown>
type Listener = (exec: AttachmentToolExec, next: () => Promise<unknown>) => unknown

interface TestCtx {
  dir: string
  dshHome: string
  storeRoot: string
  cacheRoot: string
  tenantRoot: string
  aliceRoot: string
  bobRoot: string
  adminRoot: string
  dbPath: string
  store: UserStore
  aliceId: number
  bobId: number
  adminId: number
  roots: AttachmentRoots
}

function makeOn(): { on: AttachmentOn; listeners: Listener[]; unsubs: Array<ReturnType<typeof vi.fn>> } {
  const listeners: Listener[] = []
  const unsubs: Array<ReturnType<typeof vi.fn>> = []
  const onFn = (event: string, listener: Listener): (() => void) => {
    expect(event).toBe('tools/pre-execute')
    listeners.push(listener)
    const unsub = vi.fn()
    unsubs.push(unsub)
    return unsub
  }
  return { on: onFn, listeners, unsubs }
}

async function runPipeline(listeners: readonly Listener[], exec: AttachmentToolExec): Promise<unknown> {
  let index = 0
  const next = async (): Promise<unknown> => {
    const listener = listeners[index]
    index += 1
    if (listener === undefined) return { kind: 'allow' }
    return listener(exec, next)
  }
  return next()
}

function cfg(partial: Partial<AttachmentIsolationConfig> = {}): AttachmentIsolationConfig {
  return { ...DEFAULT_ATTACHMENT_ISOLATION_CONFIG, ...partial }
}

function execOf(name: string, args: unknown, sessionId?: string): AttachmentToolExec {
  return sessionId === undefined
    ? { name, arguments: args }
    : { name, arguments: args, agent: { session: { id: sessionId } } }
}

function writeObject(ctx: TestCtx, sha: string, kind: 'image' | 'file' | 'request-image', name = 'sample.txt'): string {
  if (kind === 'image') {
    const path = join(ctx.storeRoot, 'objects', sha.slice(0, 2), sha)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `image-${sha}`)
    return path
  }
  if (kind === 'file') {
    const objectPath = join(ctx.storeRoot, 'file-objects', sha.slice(0, 2), sha)
    mkdirSync(dirname(objectPath), { recursive: true })
    writeFileSync(objectPath, `file-object-${sha}`)
    const aliasPath = join(ctx.storeRoot, 'files', sha.slice(0, 2), sha, name)
    mkdirSync(dirname(aliasPath), { recursive: true })
    writeFileSync(aliasPath, `file-alias-${sha}`)
    return aliasPath
  }
  const path = join(ctx.cacheRoot, 'request-images', sha.slice(0, 2), sha)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `request-image-${sha}`)
  return path
}

function own(ctx: TestCtx, sha: string, account: string, kind: 'image' | 'file' | 'request-image' = 'image'): void {
  const ok = ctx.store.recordAttachmentOwner({
    attachmentId: idOf(sha),
    kind,
    account,
    sessionId: null,
    name: null,
  })
  expect(ok).toBe(true)
}

function makeDeps(ctx: TestCtx, overrides: Partial<AttachmentIsolationDeps> = {}): AttachmentIsolationDeps {
  return {
    store: ctx.store,
    sessionOwner: id => ctx.store.sessionOwner(id),
    accountOf: id => ctx.store.getUserById(id)?.account,
    roots: ctx.roots,
    cwdOf: (id) => {
      if (id === 's-alice') return ctx.aliceRoot
      if (id === 's-bob') return ctx.bobRoot
      if (id === 's-admin') return ctx.adminRoot
      return undefined
    },
    currentSessionId: () => undefined,
    env: { DSH_HOME: ctx.dshHome, HOME: ctx.dir },
    config: cfg(),
    logger: { warn: () => {}, error: () => {} },
    accountRootOf: account => join(ctx.tenantRoot, account),
    ...overrides,
  }
}

function readDbOwnerRows(
  dbPath: string,
  attachmentId: string,
): Array<{ kind: string; account: string; session_id: string | null; name: string | null }> {
  const db = new DatabaseSync(dbPath)
  try {
    return db.prepare(
      'SELECT kind, account, session_id, name FROM attachment_owners WHERE attachment_id = ? ORDER BY account, kind',
    ).all(attachmentId) as Array<{ kind: string; account: string; session_id: string | null; name: string | null }>
  } finally {
    db.close()
  }
}

function guardHarness(
  ctx: TestCtx,
  options: { config?: Partial<AttachmentIsolationConfig>; deps?: Partial<AttachmentIsolationDeps> } = {},
): {
  deps: AttachmentIsolationDeps
  audits: AuditRecord[]
  call: (exec: AttachmentToolExec) => Promise<{ result: unknown; nextCalled: boolean }>
  dispose: () => void
  listeners: Listener[]
  unsubs: Array<ReturnType<typeof vi.fn>>
} {
  const { on, listeners, unsubs } = makeOn()
  const audits: AuditRecord[] = []
  const deps = makeDeps(ctx, { config: cfg(options.config), ...options.deps })
  const dispose = installAttachmentIsolation(deps, on, (record) => { audits.push(record) })
  const listener = listeners[0]
  const call = async (exec: AttachmentToolExec): Promise<{ result: unknown; nextCalled: boolean }> => {
    if (listener === undefined) throw new Error('listener missing')
    let nextCalled = false
    const next = async (): Promise<unknown> => {
      nextCalled = true
      return { kind: 'allow' }
    }
    const result = await listener(exec, next)
    return { result, nextCalled }
  }
  return { deps, audits, call, dispose, listeners, unsubs }
}

describe('81/82 附件库租户隔离', () => {
  let ctx: TestCtx

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), 'eterna-attiso-'))
    const dshHome = join(dir, 'data')
    const storeRoot = join(dshHome, 'attachments', 'v1')
    const cacheRoot = join(dshHome, 'cache', 'attachments')
    const tenantRoot = join(dir, 'workspaces')
    const aliceRoot = join(tenantRoot, 'alice')
    const bobRoot = join(tenantRoot, 'bob')
    const adminRoot = join(tenantRoot, 'admin')
    for (const path of [join(storeRoot, 'objects'), join(storeRoot, 'file-objects'), join(storeRoot, 'files'), join(cacheRoot, 'request-images'), aliceRoot, bobRoot, adminRoot]) {
      mkdirSync(path, { recursive: true })
    }
    const dbPath = join(dir, 'users.db')
    const store = new UserStore(dbPath)
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' })
    const admin = store.createUserWithSuffix({ account: 'admin', password: 'password8', role: 'admin' })
    store.recordSession('s-alice', alice.user.id, null)
    store.recordSession('s-bob', bob.user.id, null)
    store.recordSession('s-admin', admin.user.id, null)
    ctx = {
      dir,
      dshHome,
      storeRoot,
      cacheRoot,
      tenantRoot,
      aliceRoot,
      bobRoot,
      adminRoot,
      dbPath,
      store,
      aliceId: alice.user.id,
      bobId: bob.user.id,
      adminId: admin.user.id,
      roots: { store: storeRoot, cache: cacheRoot },
    }
  })

  afterEach(() => {
    ctx.store.close()
    rmSync(ctx.dir, { recursive: true, force: true })
  })

  // ─────────────────────────── U1-U5 归属索引 ───────────────────────────

  it('U1:旧库(无 attachment_owners)打开 UserStore 后完成迁移', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eterna-attiso-old-'))
    const dbPath = join(dir, 'users.db')
    try {
      const seed = new DatabaseSync(dbPath)
      seed.exec('PRAGMA user_version = 0')
      seed.close()
      const oldStore = new UserStore(dbPath)
      oldStore.close()
      const db = new DatabaseSync(dbPath)
      try {
        const version = db.prepare('PRAGMA user_version').get() as { user_version: number }
        expect(version.user_version).toBe(2)
        const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='attachment_owners'").get()
        expect(table).toBeDefined()
        const index = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_attachment_owners_account'").get()
        expect(index).toBeDefined()
        const mcp = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mcp_personal_server'").get()
        expect(mcp).toBeDefined()
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('U2:user_version=1 库只升级 attachment_owners 且重复执行幂等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eterna-attiso-v1-'))
    const dbPath = join(dir, 'users.db')
    try {
      const db = new DatabaseSync(dbPath)
      db.exec('PRAGMA user_version = 1')
      db.exec('CREATE TABLE marker (id INTEGER PRIMARY KEY)')
      const { migrateAttachmentOwnersSchema } = storeModule
      migrateAttachmentOwnersSchema(db)
      const v1 = db.prepare('PRAGMA user_version').get() as { user_version: number }
      expect(v1.user_version).toBe(2)
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='attachment_owners'").get()
      expect(table).toBeDefined()
      migrateAttachmentOwnersSchema(db)
      const v2 = db.prepare('PRAGMA user_version').get() as { user_version: number }
      expect(v2.user_version).toBe(2)
      const marker = db.prepare('SELECT COUNT(*) AS n FROM marker').get() as { n: number }
      expect(marker.n).toBe(0)
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('U3:recordAttachmentOwner 幂等且支持多 owner', () => {
    expect(ctx.store.recordAttachmentOwner({ attachmentId: idOf(SHA_A), kind: 'image', account: 'alice', sessionId: 's-alice', name: 'a.png' })).toBe(true)
    expect(ctx.store.recordAttachmentOwner({ attachmentId: idOf(SHA_A), kind: 'image', account: 'alice', sessionId: 's-alice', name: 'a2.png' })).toBe(true)
    expect(ctx.store.recordAttachmentOwner({ attachmentId: idOf(SHA_A), kind: 'image', account: 'bob', sessionId: 's-bob', name: null })).toBe(true)
    const rows = readDbOwnerRows(ctx.dbPath, idOf(SHA_A))
    expect(rows).toHaveLength(2)
    expect(rows.map(row => row.account)).toEqual(['alice', 'bob'])
    expect(rows[0]?.name).toBe('a.png')
  })

  it('U4:attachmentOwners 排序去重;accountOwnsAttachment 精确;未知 id 为空/false', () => {
    own(ctx, SHA_A, 'bob')
    own(ctx, SHA_A, 'alice')
    expect(ctx.store.attachmentOwners(idOf(SHA_A))).toEqual(['alice', 'bob'])
    expect(ctx.store.accountOwnsAttachment('alice', idOf(SHA_A))).toBe(true)
    expect(ctx.store.accountOwnsAttachment('bob', idOf(SHA_A))).toBe(true)
    expect(ctx.store.accountOwnsAttachment('admin', idOf(SHA_A))).toBe(false)
    expect(ctx.store.attachmentOwners(idOf(SHA_B))).toEqual([])
    expect(ctx.store.accountOwnsAttachment('alice', idOf(SHA_B))).toBe(false)
  })

  it('U5:索引写入失败不抛且写 ok:false 审计,原方法返回值不受影响', async () => {
    const closed = new UserStore(join(ctx.dir, 'closed.db'))
    closed.close()
    expect(closed.recordAttachmentOwner({ attachmentId: idOf(SHA_A), kind: 'file', account: 'alice', sessionId: null, name: null })).toBe(false)

    const spy = vi.spyOn(ctx.store, 'recordAttachmentOwner').mockReturnValue(false)
    const deps = makeDeps(ctx, {
      currentSessionId: () => 's-alice',
      attachments: {
        saveFile: () => ({ attachmentId: idOf(SHA_F), name: 'f.txt' }),
      },
    })
    const audits: AuditRecord[] = []
    const wraps = installAttachmentServiceWraps(deps, (record) => { audits.push(record) })
    try {
      const attachments = deps.attachments
      if (attachments === undefined) throw new Error('attachments missing')
      const returned = attachments.saveFile?.({})
      expect(returned).toEqual({ attachmentId: idOf(SHA_F), name: 'f.txt' })
      expect(spy).toHaveBeenCalledWith({
        attachmentId: idOf(SHA_F),
        kind: 'file',
        account: 'alice',
        sessionId: 's-alice',
        name: 'f.txt',
      })
      expect(audits).toEqual([
        {
          account: 'alice',
          ok: false,
          decision: 'record-owner',
          surface: 'index',
          objectId: idOf(SHA_F),
          sessionId: 's-alice',
        },
      ])
    } finally {
      wraps.dispose()
      spy.mockRestore()
    }
  })

  // ─────────────────────────── U6-U13 路径分类 ───────────────────────────

  it('U6-U8:objects/file-objects/files/request-images 四形态均解析出 objectId 与 rootKind', () => {
    const imagePath = writeObject(ctx, SHA_A, 'image')
    const fileObjectPath = join(ctx.storeRoot, 'file-objects', SHA_B.slice(0, 2), SHA_B)
    const fileAliasPath = writeObject(ctx, SHA_B, 'file', '报告.txt')
    const reqPath = writeObject(ctx, SHA_C, 'request-image')

    expect(classifyAttachmentPath(imagePath, '/', ctx.roots)).toEqual({
      kind: 'in-store', objectId: idOf(SHA_A), rootKind: 'store', subpath: `objects/${SHA_A.slice(0, 2)}/${SHA_A}`,
    })
    expect(classifyAttachmentPath(fileObjectPath, '/', ctx.roots)).toMatchObject({
      kind: 'in-store', objectId: idOf(SHA_B), rootKind: 'store',
    })
    expect(classifyAttachmentPath(fileAliasPath, '/', ctx.roots)).toMatchObject({
      kind: 'in-store', objectId: idOf(SHA_B), rootKind: 'store',
    })
    expect(classifyAttachmentPath(reqPath, '/', ctx.roots)).toEqual({
      kind: 'in-store', objectId: idOf(SHA_C), rootKind: 'cache', subpath: `request-images/${SHA_C.slice(0, 2)}/${SHA_C}`,
    })
  })

  it('U9:相对路径按 cwd 解析,.. 穿越由 resolve 处理', () => {
    const imagePath = writeObject(ctx, SHA_A, 'image')
    const rel = relative(join(ctx.tenantRoot, 'bob'), imagePath)
    expect(classifyAttachmentPath(rel, join(ctx.tenantRoot, 'bob'), ctx.roots)).toMatchObject({ kind: 'in-store', objectId: idOf(SHA_A) })
    const viaDots = `../../data/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`
    expect(classifyAttachmentPath(viaDots, ctx.bobRoot, ctx.roots)).toMatchObject({ kind: 'in-store', objectId: idOf(SHA_A) })
    expect(classifyAttachmentPath('../../data/attachments/v1/objects/../../etc/passwd', ctx.bobRoot, ctx.roots)).toEqual({ kind: 'not-in-store' })
  })

  it('U10:符号链接指向库内/库外/其他账号根/循环', () => {
    const imagePath = writeObject(ctx, SHA_A, 'image')
    const outside = join(ctx.dir, 'outside.txt')
    writeFileSync(outside, 'outside')
    const otherAccountFile = join(ctx.aliceRoot, 'alice-secret.txt')
    writeFileSync(otherAccountFile, 'secret')
    symlinkSync(imagePath, join(ctx.bobRoot, 'to-store'))
    symlinkSync(outside, join(ctx.bobRoot, 'to-outside'))
    symlinkSync(otherAccountFile, join(ctx.bobRoot, 'to-alice-root'))
    symlinkSync(join(ctx.bobRoot, 'loop-b'), join(ctx.bobRoot, 'loop-a'))
    symlinkSync(join(ctx.bobRoot, 'loop-a'), join(ctx.bobRoot, 'loop-b'))

    expect(classifyAttachmentPath(join(ctx.bobRoot, 'to-store'), ctx.bobRoot, ctx.roots)).toMatchObject({
      kind: 'in-store', objectId: idOf(SHA_A),
    })
    expect(classifyAttachmentPath(join(ctx.bobRoot, 'to-outside'), ctx.bobRoot, ctx.roots)).toEqual({ kind: 'not-in-store' })
    expect(classifyAttachmentPath(join(ctx.bobRoot, 'to-alice-root'), ctx.bobRoot, ctx.roots)).toEqual({ kind: 'not-in-store' })
    expect(classifyAttachmentPath(join(ctx.bobRoot, 'loop-a'), ctx.bobRoot, ctx.roots)).toEqual({ kind: 'suspicious', reason: 'unresolvable' })
  })

  it('U11:库根与目录列举 in-store 且 directory:true;files/<2>/<64> 目录带 objectId', () => {
    const cases = [
      ctx.storeRoot,
      join(ctx.storeRoot, 'objects'),
      join(ctx.storeRoot, 'files', SHA_A.slice(0, 2)),
      join(ctx.cacheRoot, 'request-images'),
    ]
    for (const path of cases) {
      const verdict = classifyAttachmentPath(path, '/', ctx.roots)
      expect(verdict.kind, path).toBe('in-store')
      if (verdict.kind === 'in-store') {
        expect(verdict.objectId, path).toBeUndefined()
        expect(verdict.directory, path).toBe(true)
      }
    }
    // m-5:files/<2>/<64> 是对象目录,可归属到具体 objectId 但仍按目录拒绝
    const dirPath = join(ctx.storeRoot, 'files', SHA_A.slice(0, 2), SHA_A)
    const dirVerdict = classifyAttachmentPath(dirPath, '/', ctx.roots)
    expect(dirVerdict).toMatchObject({
      kind: 'in-store', objectId: idOf(SHA_A), directory: true,
    })
  })

  it('U12:库外路径 not-in-store', () => {
    expect(classifyAttachmentPath('/etc/passwd', '/', ctx.roots)).toEqual({ kind: 'not-in-store' })
    expect(classifyAttachmentPath(join(ctx.aliceRoot, 'x.txt'), '/', ctx.roots)).toEqual({ kind: 'not-in-store' })
  })

  it('U13:尾斜杠/重复斜杠规范化;空/非字符串为 unresolvable', () => {
    const imagePath = writeObject(ctx, SHA_A, 'image')
    const messy = `${ctx.storeRoot}//objects//${SHA_A.slice(0, 2)}//${SHA_A}/`
    expect(classifyAttachmentPath(messy, '/', ctx.roots)).toMatchObject({ kind: 'in-store', objectId: idOf(SHA_A) })
    expect(classifyAttachmentPath(imagePath, '/', ctx.roots)).toMatchObject({ kind: 'in-store' })
    expect(classifyAttachmentPath('', '/', ctx.roots)).toEqual({ kind: 'suspicious', reason: 'unresolvable' })
    expect(classifyAttachmentPath('   ', '/', ctx.roots)).toEqual({ kind: 'suspicious', reason: 'unresolvable' })
    expect(classifyAttachmentPath(123 as unknown as string, '/', ctx.roots)).toEqual({ kind: 'suspicious', reason: 'unresolvable' })
  })

  // ─────────────────────────── U14-U18 参数抽取 ───────────────────────────

  it('U14:extractReadToolPaths 覆盖全部读工具映射与异常参数', () => {
    const mapping: ReadonlyArray<readonly [string, string]> = [
      ['read', 'file_path'],
      ['read_image', 'file_path'],
      ['glob', 'path'],
      ['grep', 'path'],
      ['document_render', 'input'],
      ['document_convert', 'input'],
      ['document_recalculate', 'input'],
      ['office_render', 'input'],
      ['office_convert', 'input'],
      ['office_recalculate', 'input'],
    ]
    for (const [tool, field] of mapping) {
      expect(extractReadToolPaths(tool, { [field]: `/tmp/${tool}` })).toEqual([{ path: `/tmp/${tool}`, arg: field }])
      expect(extractReadToolPaths(tool, {})).toEqual([])
      expect(extractReadToolPaths(tool, { [field]: 42 })).toEqual([])
    }
    expect(extractReadToolPaths('unknown_tool', { input: '/x' })).toEqual([])
    expect(extractReadToolPaths('read', null)).toEqual([])
    expect(extractReadToolPaths('read', [])).toEqual([])
    expect(extractReadToolPaths('read', '/x')).toEqual([])
    expect(READ_TOOL_NAMES).toHaveLength(11)
    expect(ACCOUNT_SCOPED_TOOL_NAMES).toEqual([
      'document_render', 'document_convert', 'document_recalculate',
      'office_render', 'office_convert', 'office_recalculate', 'present',
    ])
  })

  it('U15:present files 数组多项,缺 path 的项跳过', () => {
    expect(extractReadToolPaths('present', {
      files: [{ path: '/a.md' }, { title: 'no path' }, { path: '' }, { path: '/b.pdf' }],
    })).toEqual([
      { path: '/a.md', arg: 'files[].path' },
      { path: '/b.pdf', arg: 'files[].path' },
    ])
    expect(extractReadToolPaths('present', { files: 'bad' })).toEqual([])
  })

  it('U16:extractTerminalPaths 绝对/~/ $HOME ${HOME} $DSH_HOME/相对/引号/多命令', () => {
    const imagePath = writeObject(ctx, SHA_A, 'image')
    const realImagePath = realpathSync(imagePath)
    const env = { DSH_HOME: ctx.dshHome, HOME: ctx.dir }
    const cwd = ctx.bobRoot
    const shaPath = `objects/${SHA_A.slice(0, 2)}/${SHA_A}`
    const rel = relative(cwd, imagePath)
    const relDots = `../../data/attachments/v1/${shaPath}`
    const forms = [
      `cat ${imagePath}`,
      `cat "${imagePath}"`,
      `cat '${imagePath}' ; echo done`,
      `cat ~/data/attachments/v1/${shaPath}`,
      `cat "$HOME/data/attachments/v1/${shaPath}"`,
      `cat \${HOME}/data/attachments/v1/${shaPath}`,
      `cat $DSH_HOME/attachments/v1/${shaPath}`,
      `cat \${DSH_HOME}/attachments/v1/${shaPath}`,
      `cat ${rel}`,
      `cat ${relDots}`,
    ]
    for (const command of forms) {
      const hits = extractTerminalPaths(command, cwd, env)
      expect(hits, command).toEqual([{ path: realImagePath, arg: 'command' }])
    }
    // 同一条命令中重复引用同一对象去重
    const multi = extractTerminalPaths(`${forms[0]} | cat ${rel}`, cwd, env)
    expect(multi).toHaveLength(1)
    // 库外路径不收
    expect(extractTerminalPaths('echo /etc/passwd', cwd, env)).toEqual([])
    // 无 DSH_HOME/HOME 时不解析
    expect(extractTerminalPaths(`cat ${imagePath}`, cwd, {})).toEqual([])
  })

  it('U17:超长命令与大量 token 受上限约束,超限抛 TerminalLimitExceededError', () => {
    const started = Date.now()
    // 单个巨型 token 不超 token 数上限,仍在 5s 内完成且不命中
    expect(extractTerminalPaths(`cat ${'x'.repeat(200_000)}`, '/', { DSH_HOME: ctx.dshHome })).toEqual([])
    const many = Array.from({ length: 3000 }, (_, i) => `/nonexistent/path/${i}`).join(' ')
    expect(() => extractTerminalPaths(many, '/', { DSH_HOME: ctx.dshHome })).toThrow(TerminalLimitExceededError)
    // 512 个 token 以内不抛;第 513 个抛
    const exact = Array.from({ length: 512 }, (_, i) => `t${i}`).join(' ')
    expect(extractTerminalPaths(exact, '/', { DSH_HOME: ctx.dshHome })).toEqual([])
    const over = Array.from({ length: 513 }, (_, i) => `t${i}`).join(' ')
    expect(() => extractTerminalPaths(over, '/', { DSH_HOME: ctx.dshHome })).toThrow(TerminalLimitExceededError)
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('m-2:终端命中超过 64 个不重复库内路径抛 TerminalLimitExceededError', () => {
    const env = { DSH_HOME: ctx.dshHome, HOME: ctx.dir }
    const sha = (i: number): string => i.toString(16).padStart(64, 'a')
    const paths64 = Array.from({ length: 64 }, (_, i) => `${ctx.storeRoot}/objects/aa/${sha(i)}`)
    expect(extractTerminalPaths(`cat ${paths64.join(' ')}`, ctx.bobRoot, env)).toHaveLength(64)
    const paths65 = [...paths64, `${ctx.storeRoot}/objects/aa/${sha(64)}`]
    expect(() => extractTerminalPaths(`cat ${paths65.join(' ')}`, ctx.bobRoot, env)).toThrow(TerminalLimitExceededError)
  })

  it('m-6:转义引号/注释/换行/raw 预扫均能检出库内路径,不误报库外文本', () => {
    const imagePath = writeObject(ctx, SHA_A, 'image')
    const realImagePath = realpathSync(imagePath)
    const env = { DSH_HOME: ctx.dshHome, HOME: ctx.dir }
    // 转义引号:双引号内 \" 不再提前结束 token
    const escaped = `python3 -c \\"print(open(\\"${imagePath}\\").read())\\"`
    expect(extractTerminalPaths(escaped, ctx.bobRoot, env)).toEqual([{ path: realImagePath, arg: 'command' }])
    // 单引号内反斜杠不是转义(引号正常闭合,后续 token 单独解析)
    expect(extractTerminalPaths(`echo '\\\\' ; cat ${imagePath}`, ctx.bobRoot, env)).toEqual([{ path: realImagePath, arg: 'command' }])
    // 行首 # 注释被跳过,不吞掉后续行
    const comment = `# don't run\ncat ${imagePath}\necho ok`
    expect(extractTerminalPaths(comment, ctx.bobRoot, env)).toEqual([{ path: realImagePath, arg: 'command' }])
    // 未闭合引号在换行处重置,后续行仍可解析
    const reset = `echo "unclosed\ncat ${imagePath}`
    expect(extractTerminalPaths(reset, ctx.bobRoot, env)).toEqual([{ path: realImagePath, arg: 'command' }])
    // 续行 \$ + 换行
    expect(extractTerminalPaths(`cat ${imagePath.slice(0, 20)}\\\n${imagePath.slice(20)}`, ctx.bobRoot, env)).toEqual([{ path: realImagePath, arg: 'command' }])
    // 库外 python -c 不误报
    expect(extractTerminalPaths('python3 -c "print(open(\'/etc/passwd\').read())"', ctx.bobRoot, env)).toEqual([])
  })

  it('m-8:rootsOverride 优先于 env 推导', () => {
    const imagePath = writeObject(ctx, SHA_A, 'image')
    const realImagePath = realpathSync(imagePath)
    expect(extractTerminalPaths(`cat ${imagePath}`, ctx.bobRoot, { DSH_HOME: '/nonexistent-dsh' }, ctx.roots))
      .toEqual([{ path: realImagePath, arg: 'command' }])
    // env 推导出的库根与 override 不同,不命中 override 之外路径
    expect(extractTerminalPaths(`cat ${join(ctx.dshHome, 'other', SHA_A)}`, ctx.bobRoot, {}, ctx.roots)).toEqual([])
  })

  it('U18:已知不拦截形态(变量拼接/base64/命令替换/proc fd)不误报;python -c 字面量库路径现由 raw 预扫检出', () => {
    const imagePath = writeObject(ctx, SHA_A, 'image')
    const realImagePath = realpathSync(imagePath)
    const env = { DSH_HOME: ctx.dshHome, HOME: ctx.dir }
    // m-6:python -c 字符串中的库路径字面量按 raw 前缀预扫检出(m-2 由守卫拒绝)
    expect(extractTerminalPaths(`python3 -c "print(open('${imagePath}').read())"`, ctx.bobRoot, env))
      .toEqual([{ path: realImagePath, arg: 'command' }])
    const commands = [
      `p=/data/att; cat $p/achments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`,
      `cat $p/achments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`,
      'echo aGVsbG8= | base64 -d',
      `cat $(printf '%s' ${relative(ctx.bobRoot, imagePath).replace(/\//g, '_')})`,
      'cat /proc/self/fd/3',
    ]
    for (const command of commands) {
      const hits = extractTerminalPaths(command, ctx.bobRoot, env)
      expect(hits.some(hit => hit.path === realImagePath || hit.path === imagePath), command).toBe(false)
    }
    // 变量拼接中非变量字面量部分即使被抽出也只是库外/不完整路径,不解析成完整对象路径
    expect(extractTerminalPaths(`cat $p/achments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`, ctx.bobRoot, env)).toEqual([])
  })

  it('U53(S1):终端 --opt=/path 拆分与 suspicious(symlink-escape/unresolvable) token 拒绝', async () => {
    const alicePath = writeObject(ctx, SHA_A, 'image')
    const realAlicePath = realpathSync(alicePath)
    own(ctx, SHA_A, 'alice', 'image')
    const env = { DSH_HOME: ctx.dshHome, HOME: ctx.dir }
    expect(extractTerminalPaths(`cat --file=${alicePath}`, ctx.bobRoot, env)).toEqual([{ path: realAlicePath, arg: 'command' }])
    expect(extractTerminalPaths(`curl -o=${alicePath}`, ctx.bobRoot, env)).toEqual([{ path: realAlicePath, arg: 'command' }])
    expect(extractTerminalPaths(`cat --file=${relative(ctx.bobRoot, alicePath)}`, ctx.bobRoot, env))
      .toEqual([{ path: realAlicePath, arg: 'command' }])
    expect(extractTerminalPaths('cat --file=', ctx.bobRoot, env)).toEqual([])
    expect(extractTerminalPaths('cat --file', ctx.bobRoot, env)).toEqual([])

    const objectsDir = join(ctx.storeRoot, 'objects')
    const escapeLink = join(objectsDir, 'escape-link')
    writeFileSync(join(ctx.dir, 'outside-secret.txt'), 'secret')
    symlinkSync(join(ctx.dir, 'outside-secret.txt'), escapeLink)
    const loopA = join(objectsDir, 'loop-a')
    const loopB = join(objectsDir, 'loop-b')
    symlinkSync(loopB, loopA)
    symlinkSync(loopA, loopB)
    expect(extractTerminalPaths(`cat ${escapeLink}`, ctx.bobRoot, env)).toEqual([{ path: escapeLink, arg: 'command' }])
    expect(extractTerminalPaths(`cat ${loopA}`, ctx.bobRoot, env)).toEqual([{ path: loopA, arg: 'command' }])

    const h = guardHarness(ctx)
    try {
      const optDenied = await h.call(execOf('bash', { command: `cat --file=${alicePath}` }, 's-bob'))
      expect(optDenied).toEqual({ result: { kind: 'deny', reason: TERMINAL_DENY_REASON('bash') }, nextCalled: false })
      expect(h.audits.at(-1)).toMatchObject({ reason: 'other-account' })
      const escapeDenied = await h.call(execOf('bash', { command: `cat ${escapeLink}` }, 's-bob'))
      expect(escapeDenied).toEqual({ result: { kind: 'deny', reason: TERMINAL_DENY_REASON('bash') }, nextCalled: false })
      expect(h.audits.at(-1)).toMatchObject({ reason: 'symlink-escape' })
      const loopDenied = await h.call(execOf('bash', { command: `cat ${loopA}` }, 's-bob'))
      expect(loopDenied).toEqual({ result: { kind: 'deny', reason: TERMINAL_DENY_REASON('bash') }, nextCalled: false })
      expect(h.audits.at(-1)).toMatchObject({ reason: 'unresolvable' })
    } finally {
      h.dispose()
    }
  })

  it('M-1:终端 in-store hitPath/dedupKey 使用物理解析 real——symlink+.. 跨账号拒绝、库内目录拒绝、本人上传同名叶不误放行', async () => {
    const alicePath = writeObject(ctx, SHA_A, 'image')
    const realAlicePath = realpathSync(alicePath)
    own(ctx, SHA_A, 'alice', 'image')
    // bob 自己的 file 对象,alias 叶名为 alice 的 SHA_A(叶名相同但对象 SHA_B 属于 bob)
    writeObject(ctx, SHA_B, 'file', SHA_A)
    own(ctx, SHA_B, 'bob', 'file')
    const bobFileDir = join(ctx.storeRoot, 'files', SHA_B.slice(0, 2), SHA_B)
    const bobStoreObjects = join(ctx.storeRoot, 'objects', SHA_A.slice(0, 2))
    symlinkSync(bobStoreObjects, join(ctx.bobRoot, 's'))
    symlinkSync(bobFileDir, join(ctx.bobRoot, 'aa'))
    // 根 symlink + .. 到 alice 库对象(词法拼写落在 bobRoot,物理落在库内)
    symlinkSync('/', join(ctx.bobRoot, 'rootlink'))
    const env = { DSH_HOME: ctx.dshHome, HOME: ctx.dir }

    // (a) symlink 指向 objects/aa,再 `..` 回 objects,再进 aa/alice-SHA:词法像 bobRoot/aa/...,
    // 物理为 alice 对象 → hitPath 必须是 real alice 路径
    const cross = `cat s/../${SHA_A.slice(0, 2)}/${SHA_A}`
    expect(extractTerminalPaths(cross, ctx.bobRoot, env)).toEqual([{ path: realAlicePath, arg: 'command' }])

    // (b) 本人上传的 alias 叶名恰为 SHA_A(对象 SHA_B):物理指向 bob 自己 alias → 放行,不被叶名误导
    const ownLeaf = `cat aa/${SHA_A}`
    expect(extractTerminalPaths(ownLeaf, ctx.bobRoot, env)).toEqual([{ path: realpathSync(join(bobFileDir, SHA_A)), arg: 'command' }])

    // (c) 反向 symlink+..:rootlink/.. 落到 /,再后接绝对库路径(词法仍在 bobRoot 下)
    const reverse = `cat rootlink/..${realAlicePath}`
    expect(extractTerminalPaths(reverse, ctx.bobRoot, env)).toEqual([{ path: realAlicePath, arg: 'command' }])

    // (d) 库内目录(store objects/aa)物理命中 → 抽取为目录 real 路径,守卫按目录拒绝
    const dirHit = `cat s/../${SHA_A.slice(0, 2)}`
    expect(extractTerminalPaths(dirHit, ctx.bobRoot, env)).toEqual([{ path: realpathSync(bobStoreObjects), arg: 'command' }])

    const h = guardHarness(ctx)
    try {
      const denied = await h.call(execOf('bash', { command: cross }, 's-bob'))
      expect(denied).toEqual({ result: { kind: 'deny', reason: TERMINAL_DENY_REASON('bash') }, nextCalled: false })
      expect(h.audits.at(-1)).toMatchObject({
        reason: 'other-account', objectId: idOf(SHA_A), ownerAccounts: ['alice'], path: realAlicePath,
      })

      const reverseDenied = await h.call(execOf('bash', { command: reverse }, 's-bob'))
      expect(reverseDenied).toEqual({ result: { kind: 'deny', reason: TERMINAL_DENY_REASON('bash') }, nextCalled: false })
      expect(h.audits.at(-1)).toMatchObject({
        reason: 'other-account', objectId: idOf(SHA_A), ownerAccounts: ['alice'], path: realAlicePath,
      })

      // 本人对象(alias 叶名与 alice SHA 相同)放行,不因叶名相同被误拒
      const allowed = await h.call(execOf('bash', { command: ownLeaf }, 's-bob'))
      expect(allowed).toEqual({ result: { kind: 'allow' }, nextCalled: true })

      // 库内目录拒绝
      const dirDenied = await h.call(execOf('bash', { command: dirHit }, 's-bob'))
      expect(dirDenied).toEqual({ result: { kind: 'deny', reason: TERMINAL_DENY_REASON('bash') }, nextCalled: false })
      expect(h.audits.at(-1)).toMatchObject({ reason: 'unresolvable', path: realpathSync(bobStoreObjects) })
    } finally {
      h.dispose()
    }
  })

  it('M-2:终端 HOME=/export HOME=/DSH_HOME= 赋值维护 env 视图,~ 与 $HOME 在两套视图下命中即拒', async () => {
    const alicePath = writeObject(ctx, SHA_A, 'image')
    const realAlicePath = realpathSync(alicePath)
    own(ctx, SHA_A, 'alice', 'image')
    const env = { DSH_HOME: ctx.dshHome, HOME: ctx.dir }
    const relStore = `attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`
    const commands = [
      `HOME=${ctx.dshHome}; cat ~/${relStore}`,
      `HOME=${ctx.dshHome}; cat $HOME/${relStore}`,
      `export HOME=${ctx.dshHome}; cat ~/${relStore}`,
      `DSH_HOME=${ctx.dshHome}; cat $DSH_HOME/${relStore}`,
      `HOME=${ctx.dshHome}; cd ~; cat ${relStore}`,
    ]
    for (const command of commands) {
      const hits = extractTerminalPaths(command, ctx.bobRoot, env)
      expect(hits, command).toContainEqual({ path: realAlicePath, arg: 'command' })
    }
    // 静态 env(HOME=ctx.dir)下不含库内命中:确认命中的是赋值后的视图
    expect(extractTerminalPaths(`cat ~/${relStore}`, ctx.bobRoot, env)).toEqual([])

    const h = guardHarness(ctx)
    try {
      for (const command of commands) {
        const denied = await h.call(execOf('bash', { command }, 's-bob'))
        expect(denied, command).toEqual({ result: { kind: 'deny', reason: TERMINAL_DENY_REASON('bash') }, nextCalled: false })
        expect(h.audits.at(-1), command).toMatchObject({
          reason: 'other-account', objectId: idOf(SHA_A), ownerAccounts: ['alice'],
        })
      }
    } finally {
      h.dispose()
    }
  })

  // ─────────────────────────── U19-U20 判定与文案 ───────────────────────────

  it('U19:decideAttachmentAccess 覆盖全部四态与配置', () => {
    const lookup: OwnershipLookup = id => ({ owners: id === idOf(SHA_A) ? ['alice'] : [], known: true })
    const policyDeny = { unknownOwner: 'deny' as const }
    const policyAllow = { unknownOwner: 'allow' as const }
    const inStore = (objectId?: string) => ({
      kind: 'in-store' as const,
      ...(objectId === undefined ? {} : { objectId }),
      rootKind: 'store' as const,
      subpath: 'objects/aa/aa',
    })
    expect(decideAttachmentAccess({ kind: 'not-in-store' }, 'bob', lookup, policyDeny)).toEqual({ allow: true })
    expect(decideAttachmentAccess({ kind: 'suspicious', reason: 'unresolvable' }, 'bob', lookup, policyDeny)).toEqual({ allow: false, reason: 'unresolvable' })
    expect(decideAttachmentAccess({ kind: 'suspicious', reason: 'symlink-escape' }, 'bob', lookup, policyDeny)).toEqual({ allow: false, reason: 'symlink-escape' })
    expect(decideAttachmentAccess(inStore(), 'bob', lookup, policyDeny)).toEqual({ allow: false, reason: 'unresolvable' })
    expect(decideAttachmentAccess(inStore(idOf(SHA_A)), 'alice', lookup, policyDeny)).toEqual({ allow: true })
    expect(decideAttachmentAccess(inStore(idOf(SHA_A)), 'bob', lookup, policyDeny)).toEqual({ allow: false, reason: 'other-account' })
    expect(decideAttachmentAccess(inStore(idOf(SHA_B)), 'bob', lookup, policyDeny)).toEqual({ allow: false, reason: 'unknown-owner' })
    expect(decideAttachmentAccess(inStore(idOf(SHA_B)), 'bob', lookup, policyAllow)).toEqual({ allow: true })
    // m-3:lookup 抛错/非数组 → lookup-failed(不能按 unknownOwner allow 放行)
    expect(decideAttachmentAccess(inStore(idOf(SHA_B)), 'bob', () => { throw new Error('boom') }, policyDeny))
      .toEqual({ allow: false, reason: 'lookup-failed' })
    expect(decideAttachmentAccess(inStore(idOf(SHA_B)), 'bob', () => { throw new Error('boom') }, policyAllow))
      .toEqual({ allow: false, reason: 'lookup-failed' })
    expect(decideAttachmentAccess(inStore(idOf(SHA_B)), 'bob', () => ({ owners: null as unknown as string[], known: true }), policyAllow))
      .toEqual({ allow: false, reason: 'lookup-failed' })
    // m-5:目录 in-store 判定为 unresolvable
    expect(decideAttachmentAccess({ ...inStore(idOf(SHA_A)), directory: true }, 'alice', lookup, policyDeny))
      .toEqual({ allow: false, reason: 'unresolvable' })
    expect(decideAttachmentAccess({ ...inStore(), directory: true }, 'bob', lookup, policyDeny))
      .toEqual({ allow: false, reason: 'unresolvable' })
  })

  it('U20:文案常量与设计一致(中性文案+下一步)且不泄露账号名', () => {
    expect(READ_DENY_REASON('read')).toBe('该路径不可读取：可能是其他账号的附件、尚未登记归属的附件或附件库目录；请改用会话上传或选择的文件，或联系管理员处理（read）')
    expect(READ_DENY_REASON('document_render')).toBe('该路径不可读取：可能是其他账号的附件、尚未登记归属的附件或附件库目录；请改用会话上传或选择的文件，或联系管理员处理（document_render）')
    expect(READ_DENY_REASON('read')).not.toContain('alice')
    expect(ACCOUNT_ROOT_DENY_REASON('present')).toBe('路径必须在你的账号目录之内，不能读取；请将文件放入你的工作区目录后重试（present）')
    expect(TERMINAL_DENY_REASON('bash')).toBe('命令中引用了不可访问的附件路径或超出检查上限，已拒绝；请改用工作区内的文件，或通过上传接口重新上传（bash）')
    expect(RPC_DENY_REASON).toBe('附件不存在或不属于你')
    expect(DEFAULT_ATTACHMENT_ISOLATION_CONFIG).toEqual({
      enabled: true,
      unknownOwner: 'deny',
      interceptTerminal: true,
      hideForeignHandlePaths: true,
      guardAttachmentRpc: true,
    })
    expect(resolveAttachmentIsolationConfig(undefined)).toEqual(DEFAULT_ATTACHMENT_ISOLATION_CONFIG)
    expect(resolveAttachmentIsolationConfig({ enabled: false, unknownOwner: 'allow', interceptTerminal: false, hideForeignHandlePaths: false, guardAttachmentRpc: false })).toEqual({
      enabled: false, unknownOwner: 'allow', interceptTerminal: false, hideForeignHandlePaths: false, guardAttachmentRpc: false,
    })
    expect(resolveAttachmentIsolationConfig({ unknownOwner: 'bogus', enabled: 'yes' })).toEqual(DEFAULT_ATTACHMENT_ISOLATION_CONFIG)
  })

  // ─────────────────────────── U31-U35 attachmentPathDecision ───────────────────────────

  it('U31-U35:attachmentPathDecision 四态/目录/符号链接/相对路径', () => {
    const aliceImage = writeObject(ctx, SHA_A, 'image')
    const aliceFile = writeObject(ctx, SHA_B, 'file', 'a.txt')
    const aliceReq = writeObject(ctx, SHA_C, 'request-image')
    const unknownPath = writeObject(ctx, SHA_D, 'image')
    own(ctx, SHA_A, 'alice', 'image')
    own(ctx, SHA_B, 'alice', 'file')
    own(ctx, SHA_C, 'alice', 'request-image')
    const lookup: OwnershipLookup = id => ({ owners: ctx.store.attachmentOwners(id), known: true })
    const deps = { roots: ctx.roots, lookup }
    for (const path of [aliceImage, aliceFile, aliceReq]) {
      expect(attachmentPathDecision('alice', path, deps)).toBe('own')
      expect(attachmentPathDecision('bob', path, deps)).toBe('other')
    }
    expect(attachmentPathDecision('bob', unknownPath, deps)).toBe('unknown')
    expect(attachmentPathDecision('bob', join(ctx.storeRoot, 'objects'), deps)).toBe('directory')
    expect(attachmentPathDecision('bob', ctx.storeRoot, deps)).toBe('directory')
    expect(attachmentPathDecision('bob', join(ctx.storeRoot, 'files', SHA_A.slice(0, 2), SHA_A), deps)).toBe('directory')
    expect(attachmentPathDecision('bob', '/etc/passwd', deps)).toBe('not-in-store')
    expect(attachmentPathDecision('bob', relative(ctx.bobRoot, aliceImage), deps)).toBe('not-in-store')
    expect(attachmentPathDecision('bob', '', deps)).toBe('not-in-store')
    // m-3:lookup 抛错/非数组 → lookup-failed
    expect(attachmentPathDecision('bob', aliceImage, { roots: ctx.roots, lookup: () => { throw new Error('boom') } })).toBe('lookup-failed')
    expect(attachmentPathDecision('bob', aliceImage, {
      roots: ctx.roots,
      lookup: () => ({ owners: null as unknown as string[], known: true }),
    })).toBe('lookup-failed')

    const outside = join(ctx.dir, 'outside.txt')
    writeFileSync(outside, 'outside')
    symlinkSync(aliceImage, join(ctx.bobRoot, 'link-own-for-alice'))
    symlinkSync(unknownPath, join(ctx.bobRoot, 'link-unknown'))
    symlinkSync(outside, join(ctx.bobRoot, 'link-out'))
    symlinkSync(join(ctx.bobRoot, 'loop-b'), join(ctx.bobRoot, 'loop-a'))
    symlinkSync(join(ctx.bobRoot, 'loop-a'), join(ctx.bobRoot, 'loop-b'))
    expect(attachmentPathDecision('alice', join(ctx.bobRoot, 'link-own-for-alice'), deps)).toBe('own')
    expect(attachmentPathDecision('bob', join(ctx.bobRoot, 'link-own-for-alice'), deps)).toBe('other')
    expect(attachmentPathDecision('bob', join(ctx.bobRoot, 'link-unknown'), deps)).toBe('unknown')
    expect(attachmentPathDecision('bob', join(ctx.bobRoot, 'link-out'), deps)).toBe('not-in-store')
    expect(attachmentPathDecision('bob', join(ctx.bobRoot, 'loop-a'), deps)).toBe('other')
  })

  it('isAttachmentId 只接受规范 sha256:<64hex>', () => {
    expect(isAttachmentId(idOf(SHA_A))).toBe(true)
    expect(isAttachmentId('sha256:' + 'A'.repeat(64))).toBe(false)
    expect(isAttachmentId('sha256:' + 'a'.repeat(63))).toBe(false)
    expect(isAttachmentId('abc')).toBe(false)
    expect(isAttachmentId(undefined)).toBe(false)
  })

  // ─────────────────────────── U21-U24 服务包装 ───────────────────────────

  it('U21:AttachmentStore save* / readImageRequest 包装按 initiator 记录归属;无 initiator 不记录', async () => {
    const recordedCalls: unknown[] = []
    const storeService = {
      saveImage(inputRaw: unknown) { recordedCalls.push(inputRaw); return { attachmentId: idOf(SHA_A), name: 'a.png' } },
      saveImages(inputsRaw: unknown) { recordedCalls.push(inputsRaw); return [{ attachmentId: idOf(SHA_A), name: 'a.png' }, { attachmentId: idOf(SHA_B), name: 'b.png' }] },
      saveFile(inputRaw: unknown) { recordedCalls.push(inputRaw); return { attachmentId: idOf(SHA_C), name: 'c.txt' } },
      saveFileStream(inputRaw: unknown) { recordedCalls.push(inputRaw); return Promise.resolve({ attachmentId: idOf(SHA_D), name: 'd.txt' }) },
      readImageRequest(refRaw: unknown) { recordedCalls.push(refRaw); return Promise.resolve({ variantId: idOf(SHA_E), attachment: { attachmentId: idOf(SHA_A), name: 'req.png' } }) },
    }
    const deps = makeDeps(ctx, { currentSessionId: () => 's-alice', attachments: storeService })
    const wraps = installAttachmentServiceWraps(deps, () => {})
    try {
      expect(storeService.saveImage({})).toEqual({ attachmentId: idOf(SHA_A), name: 'a.png' })
      expect(storeService.saveImages([{}, {}])).toHaveLength(2)
      expect(storeService.saveFile({})).toEqual({ attachmentId: idOf(SHA_C), name: 'c.txt' })
      expect(await storeService.saveFileStream({})).toEqual({ attachmentId: idOf(SHA_D), name: 'd.txt' })
      expect(await storeService.readImageRequest({})).toEqual({ variantId: idOf(SHA_E), attachment: { attachmentId: idOf(SHA_A), name: 'req.png' } })
      expect(recordedCalls).toHaveLength(5)
      for (const sha of [SHA_A, SHA_B, SHA_C, SHA_D, SHA_E]) {
        expect(ctx.store.attachmentOwners(idOf(sha))).toEqual(['alice'])
      }
      expect(readDbOwnerRows(ctx.dbPath, idOf(SHA_E))[0]).toMatchObject({ kind: 'request-image', account: 'alice', name: 'req.png', session_id: 's-alice' })
    } finally {
      wraps.dispose()
    }

    // 无 initiator 且无 promptSession → 不记录
    const noInitStore = {
      saveImage: () => ({ attachmentId: idOf(SHA_1), name: 'z.png' }),
    }
    const noInitDeps = makeDeps(ctx, { currentSessionId: () => undefined, attachments: noInitStore })
    const wraps2 = installAttachmentServiceWraps(noInitDeps, () => {})
    try {
      expect(noInitStore.saveImage()).toEqual({ attachmentId: idOf(SHA_1), name: 'z.png' })
      expect(ctx.store.attachmentOwners(idOf(SHA_1))).toEqual([])
    } finally {
      wraps2.dispose()
    }
  })

  it('U22/I11:FileUploads upload/uploadStream/uploadImageStream 用显式会话记录归属,返回结构不变', async () => {
    const uploads = {
      upload(agent: unknown, request: unknown) {
        void agent; void request
        return { receiptId: 'r1', file: { attachmentId: idOf(SHA_A), name: 'u.txt' } }
      },
      uploadStream(request: unknown) {
        void request
        // 上游 rc.2 L127-140:uploadStream 返回 {receiptId, file}(与 upload 同构)
        return { receiptId: 'r3', file: { attachmentId: idOf(SHA_B), name: 'stream.txt' } }
      },
      uploadImageStream(request: unknown) {
        void request
        return { receiptId: 'r2', image: { attachmentId: idOf(SHA_C), name: 'p.png' } }
      },
    }
    const deps = makeDeps(ctx, { currentSessionId: () => undefined, fileUploads: uploads })
    const wraps = installAttachmentServiceWraps(deps, () => {})
    try {
      const up = uploads.upload({ session: { id: 's-alice' } }, { sessionId: 's-bob' })
      expect(up).toEqual({ receiptId: 'r1', file: { attachmentId: idOf(SHA_A), name: 'u.txt' } })
      expect(uploads.uploadStream({ sessionId: 's-bob' })).toEqual({ receiptId: 'r3', file: { attachmentId: idOf(SHA_B), name: 'stream.txt' } })
      expect(uploads.uploadImageStream({ sessionId: 's-alice' })).toEqual({ receiptId: 'r2', image: { attachmentId: idOf(SHA_C), name: 'p.png' } })
      expect(ctx.store.attachmentOwners(idOf(SHA_A))).toEqual(['alice'])
      expect(ctx.store.attachmentOwners(idOf(SHA_B))).toEqual(['bob'])
      expect(ctx.store.attachmentOwners(idOf(SHA_C))).toEqual(['alice'])
      expect(readDbOwnerRows(ctx.dbPath, idOf(SHA_B))[0]).toMatchObject({ kind: 'file', account: 'bob', session_id: 's-bob' })
    } finally {
      wraps.dispose()
    }

    // 兼容形态:直接返回文件 ref(保留兼容断言,返回结构不变)
    const directUploads = {
      uploadStream(request: unknown) {
        void request
        return { attachmentId: idOf(SHA_D), name: 'direct.txt' }
      },
    }
    const directDeps = makeDeps(ctx, { currentSessionId: () => undefined, fileUploads: directUploads })
    const directWraps = installAttachmentServiceWraps(directDeps, () => {})
    try {
      expect(directUploads.uploadStream({ sessionId: 's-bob' })).toEqual({ attachmentId: idOf(SHA_D), name: 'direct.txt' })
      expect(ctx.store.attachmentOwners(idOf(SHA_D))).toEqual(['bob'])
    } finally {
      directWraps.dispose()
    }

    // I11:bob 上传的对象,alice 读被拒(经工具守卫)
    own(ctx, SHA_A, 'alice', 'file')
    const h = guardHarness(ctx)
    const bobPath = writeObject(ctx, SHA_B, 'file', 'stream.txt')
    // 此时 bob 拥有 SHA_B(file),alice 读它应被拒
    expect(ctx.store.accountOwnsAttachment('bob', idOf(SHA_B))).toBe(true)
    const denied = await h.call(execOf('read', { file_path: bobPath }, 's-alice'))
    expect(denied.result).toEqual({ kind: 'deny', reason: READ_DENY_REASON('read') })
    h.dispose()
  })

  it('U23/U24:fileHostPath/imageHostPath 本人/他人/未知/无会话/hideForeignHandlePaths:false', () => {
    own(ctx, SHA_A, 'alice', 'image')
    own(ctx, SHA_B, 'alice', 'file')
    own(ctx, SHA_C, 'bob', 'image')
    const service = {
      fileHostPath(refRaw: unknown) {
        const ref = refRaw as { attachmentId?: string }
        return `/handles/file/${ref.attachmentId ?? 'none'}`
      },
      imageHostPath(refRaw: unknown) {
        const ref = refRaw as { attachmentId?: string }
        return `/handles/image/${ref.attachmentId ?? 'none'}`
      },
    }
    const aliceFileRef = { attachmentId: idOf(SHA_B) }
    const aliceImageRef = { attachmentId: idOf(SHA_A) }
    const bobImageRef = { attachmentId: idOf(SHA_C) }
    const unknownRef = { attachmentId: idOf(SHA_D) }

    const bobDeps = makeDeps(ctx, { currentSessionId: () => 's-bob', attachments: service })
    const wraps = installAttachmentServiceWraps(bobDeps, () => {})
    try {
      expect(service.fileHostPath(aliceFileRef)).toBeUndefined()
      expect(service.imageHostPath(aliceImageRef)).toBeUndefined()
      expect(service.fileHostPath(unknownRef)).toBeUndefined()
      expect(service.imageHostPath(bobImageRef)).toBe(`/handles/image/${idOf(SHA_C)}`)
    } finally {
      wraps.dispose()
    }

    const noSessionDeps = makeDeps(ctx, { currentSessionId: () => undefined, attachments: service })
    const wraps2 = installAttachmentServiceWraps(noSessionDeps, () => {})
    try {
      expect(service.fileHostPath(aliceFileRef)).toBe(`/handles/file/${idOf(SHA_B)}`)
    } finally {
      wraps2.dispose()
    }

    const passDeps = makeDeps(ctx, { currentSessionId: () => 's-bob', config: cfg({ hideForeignHandlePaths: false }), attachments: service })
    const wraps3 = installAttachmentServiceWraps(passDeps, () => {})
    try {
      expect(service.imageHostPath(aliceImageRef)).toBe(`/handles/image/${idOf(SHA_A)}`)
    } finally {
      wraps3.dispose()
    }
  })

  it('U20/I20:79 工作区副本叠加——原包装返回账号根内且库外路径时放行', () => {
    own(ctx, SHA_A, 'alice', 'file')
    const workspaceCopy = join(ctx.bobRoot, 'copies', 'report.txt')
    mkdirSync(dirname(workspaceCopy), { recursive: true })
    writeFileSync(workspaceCopy, 'copy')
    const service = {
      fileHostPath(): string { return workspaceCopy },
      imageHostPath(refRaw: unknown): string {
        const ref = refRaw as { attachmentId?: string }
        return `/handles/${ref.attachmentId ?? ''}`
      },
    }
    const deps = makeDeps(ctx, { currentSessionId: () => 's-bob', attachments: service })
    const wraps = installAttachmentServiceWraps(deps, () => {})
    try {
      expect(service.fileHostPath()).toBe(workspaceCopy)
      expect(service.imageHostPath({ attachmentId: idOf(SHA_A) })).toBeUndefined()
    } finally {
      wraps.dispose()
    }
  })

  it('U28:dispose 恢复原方法(含先被其他插件包装、重复装配),监听注销', () => {
    const original = (refRaw: unknown): string => {
      const ref = refRaw as { attachmentId?: string }
      return `/orig/${ref.attachmentId ?? ''}`
    }
    const otherWrapper = (refRaw: unknown): string => `/other/${original(refRaw)}`
    const service = { fileHostPath: otherWrapper }
    const deps = makeDeps(ctx, { currentSessionId: () => 's-bob', attachments: service })
    const wraps = installAttachmentServiceWraps(deps, () => {})
    expect(service.fileHostPath).not.toBe(otherWrapper)
    wraps.dispose()
    expect(service.fileHostPath).toBe(otherWrapper)

    // 重复装配:后一个 dispose 恢复到前一个包装,再 dispose 恢复原始。
    const base = (): string => '/base'
    const service2 = { fileHostPath: base }
    const deps2 = makeDeps(ctx, { attachments: service2 })
    const wrapsA = installAttachmentServiceWraps(deps2, () => {})
    const afterA = service2.fileHostPath
    const wrapsB = installAttachmentServiceWraps(deps2, () => {})
    expect(service2.fileHostPath).not.toBe(afterA)
    wrapsB.dispose()
    expect(service2.fileHostPath).toBe(afterA)
    wrapsA.dispose()
    expect(service2.fileHostPath).toBe(base)

    // 工具监听 dispose 调用 on 返回的注销函数
    const { on, unsubs, listeners } = makeOn()
    const dispose = installAttachmentIsolation(makeDeps(ctx), on, () => {})
    expect(listeners).toHaveLength(1)
    dispose()
    expect(unsubs[0]).toHaveBeenCalledTimes(1)
  })

  it('M-5:栈式 restore 支持乱序 dispose——移除底层包装后上层仍生效且随后可完整还原', () => {
    own(ctx, SHA_A, 'alice', 'image')
    own(ctx, SHA_C, 'bob', 'image')
    const baseCalls: string[] = []
    const service = {
      fileHostPath: (refRaw: unknown): string => {
        const ref = refRaw as { attachmentId?: string }
        baseCalls.push(ref.attachmentId ?? '')
        return `/handles/${ref.attachmentId ?? ''}`
      },
    }
    const original = service.fileHostPath
    const passDeps = makeDeps(ctx, {
      currentSessionId: () => 's-bob',
      config: cfg({ hideForeignHandlePaths: false }),
      attachments: service,
    })
    const hideDeps = makeDeps(ctx, {
      currentSessionId: () => 's-bob',
      config: cfg({ hideForeignHandlePaths: true }),
      attachments: service,
    })
    const wrapsA = installAttachmentServiceWraps(passDeps, () => {})
    const afterA = service.fileHostPath
    const wrapsB = installAttachmentServiceWraps(hideDeps, () => {})
    expect(service.fileHostPath).not.toBe(afterA)
    try {
      // 顶层 B 隐藏 alice 句柄;bob 自己的对象穿透到下层 A 再到 base(B 先调原方法再判定隐藏)
      expect(service.fileHostPath({ attachmentId: idOf(SHA_A) })).toBeUndefined()
      expect(service.fileHostPath({ attachmentId: idOf(SHA_C) })).toBe(`/handles/${idOf(SHA_C)}`)
      expect(baseCalls).toEqual([idOf(SHA_A), idOf(SHA_C)])

      // 乱序 dispose 底层 A:顶层 B 仍为当前方法且继续隐藏/放行
      const topB = service.fileHostPath
      wrapsA.dispose()
      expect(service.fileHostPath).toBe(topB)
      expect(service.fileHostPath({ attachmentId: idOf(SHA_A) })).toBeUndefined()
      expect(service.fileHostPath({ attachmentId: idOf(SHA_C) })).toBe(`/handles/${idOf(SHA_C)}`)
      expect(baseCalls).toEqual([idOf(SHA_A), idOf(SHA_C), idOf(SHA_A), idOf(SHA_C)])

      // B 再 dispose 后恢复到原始实现(而非 stale A)
      wrapsB.dispose()
      expect(service.fileHostPath).toBe(original)
      expect(service.fileHostPath({ attachmentId: idOf(SHA_A) })).toBe(`/handles/${idOf(SHA_A)}`)
      expect(baseCalls).toEqual([idOf(SHA_A), idOf(SHA_C), idOf(SHA_A), idOf(SHA_C), idOf(SHA_A)])
      // 重复 dispose 幂等
      wrapsA.dispose()
      wrapsB.dispose()
      expect(service.fileHostPath).toBe(original)
    } finally {
      wrapsA.dispose()
      wrapsB.dispose()
    }
  })

  it('m-G:wrapHostPath 先校验账号根再走管理员分支——账号根异常时管理员也拒绝并审计', () => {
    own(ctx, SHA_A, 'alice', 'image')
    let originalCalls = 0
    const service = {
      fileHostPath(refRaw: unknown): string {
        originalCalls += 1
        return `/handles/${(refRaw as { attachmentId?: string }).attachmentId ?? ''}`
      },
    }
    const audits: AuditRecord[] = []
    const deps = makeDeps(ctx, {
      currentSessionId: () => 's-admin',
      attachments: service,
      // 模拟 admin 账号根校验失败(validatedUserRoot 抛错 → accountRootFor 返回 undefined)
      accountRootOf: (account) => {
        if (account === 'admin') throw new Error('account root invalid')
        return join(ctx.tenantRoot, account)
      },
    })
    const wraps = installAttachmentServiceWraps(deps, (record) => { audits.push(record) })
    try {
      expect(service.fileHostPath({ attachmentId: idOf(SHA_A) })).toBeUndefined()
      expect(originalCalls).toBe(0)
      expect(audits.at(-1)).toMatchObject({
        account: 'admin',
        ok: false,
        decision: 'deny',
        surface: 'handle',
        tool: 'fileHostPath',
        objectId: idOf(SHA_A),
        sessionId: 's-admin',
        reason: 'outside-account-root',
      })
    } finally {
      wraps.dispose()
    }
  })

  it('m-H:wrapHostPath 归属查询 DB 异常时记日志+lookup-failed 审计并 fail-closed 隐藏句柄', () => {
    own(ctx, SHA_A, 'bob', 'image')
    let originalCalls = 0
    const service = {
      fileHostPath(refRaw: unknown): string {
        originalCalls += 1
        return `/handles/${(refRaw as { attachmentId?: string }).attachmentId ?? ''}`
      },
    }
    const audits: AuditRecord[] = []
    const warn = vi.fn()
    const spy = vi.spyOn(ctx.store, 'accountOwnsAttachment').mockImplementation(() => {
      throw new Error('db busy')
    })
    const deps = makeDeps(ctx, {
      currentSessionId: () => 's-bob',
      attachments: service,
      logger: { warn, error: () => {} },
    })
    const wraps = installAttachmentServiceWraps(deps, (record) => { audits.push(record) })
    try {
      expect(service.fileHostPath({ attachmentId: idOf(SHA_A) })).toBeUndefined()
      expect(originalCalls).toBe(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('归属查询失败'))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('fileHostPath'))
      expect(audits.at(-1)).toMatchObject({
        account: 'bob',
        ok: false,
        decision: 'deny',
        surface: 'handle',
        tool: 'fileHostPath',
        objectId: idOf(SHA_A),
        sessionId: 's-bob',
        reason: 'lookup-failed',
      })
    } finally {
      wraps.dispose()
      spy.mockRestore()
    }
  })

  it('U28(B1):真实 Cordis Service 代理下 dispose 恢复、先装后卸再重装、#257 样式叠加逆序 dispose、prompt 包装还原', async () => {
    own(ctx, SHA_A, 'bob', 'image')
    own(ctx, SHA_B, 'bob', 'file')
    const seenPromptSessions: Array<string | undefined> = []
    class AttachmentSvc extends Service {
      constructor(ctx: Context) { super(ctx, 'attachments') }
      fileHostPath(refRaw: unknown): string {
        const ref = refRaw as { attachmentId?: string }
        return `/orig/${ref.attachmentId ?? ''}`
      }
      imageHostPath(refRaw: unknown): string {
        const ref = refRaw as { attachmentId?: string }
        return `/img/${ref.attachmentId ?? ''}`
      }
      saveFile(): { attachmentId: string; name: string } {
        return { attachmentId: idOf(SHA_F), name: 'f.txt' }
      }
    }
    class PromptSvc extends Service {
      constructor(ctx: Context) { super(ctx, 'sessionController') }
      prompt(request: unknown): string {
        void request
        seenPromptSessions.push(activePromptSession())
        return 'prompt-ok'
      }
    }
    const root = new Context()
    const fiber = root.plugin({
      name: 'u28-cordis-provider',
      apply(pluginCtx: Context) {
        new AttachmentSvc(pluginCtx)
        new PromptSvc(pluginCtx)
      },
    })
    await fiber.await()
    try {
      const proxy = root.reflect.get('attachments', false) as AttachmentSvc
      const raw = Reflect.get(proxy, Symbol.for('cordis.original')) as Record<string, unknown>
      expect(raw).toBeInstanceOf(AttachmentSvc)
      const origFileHostPath = raw.fileHostPath
      const deps = makeDeps(ctx, {
        currentSessionId: () => 's-bob',
        attachments: proxy as unknown as AttachmentIsolationDeps['attachments'],
      })

      // 包装在代理上生效;dispose 后原始方法恢复(修复前 === wrapped 恒 false)
      const wraps = installAttachmentServiceWraps(deps, () => {})
      expect(wraps.wrapped).toContain('fileHostPath')
      expect(raw.fileHostPath).not.toBe(origFileHostPath)
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_A) })).toBe(`/orig/${idOf(SHA_A)}`)
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_C) })).toBeUndefined()
      wraps.dispose()
      expect(raw.fileHostPath).toBe(origFileHostPath)
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_C) })).toBe(`/orig/${idOf(SHA_C)}`)

      // 先装后卸再重装:第二次装配仍可生效且可恢复
      const wrapsAgain = installAttachmentServiceWraps(deps, () => {})
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_C) })).toBeUndefined()
      wrapsAgain.dispose()
      expect(raw.fileHostPath).toBe(origFileHostPath)
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_C) })).toBe(`/orig/${idOf(SHA_C)}`)

      // 模拟 #257(attachment-workspace.ts)样式包装:解包原始实例并基于 raw 还原
      const install257 = (): (() => void) => {
        const rawTarget = Reflect.get(proxy, Symbol.for('cordis.original')) as Record<string, unknown>
        const original = rawTarget.fileHostPath as (...args: unknown[]) => unknown
        const wrapped257 = function (this: unknown, ...args: unknown[]): unknown {
          const value = original.apply(this, args)
          return typeof value === 'string' ? `ws:${value}` : value
        }
        rawTarget.fileHostPath = wrapped257
        return () => {
          if (rawTarget.fileHostPath === wrapped257) rawTarget.fileHostPath = original
        }
      }

      // 顺序一:#257 先装、本模块后装(本模块外层),逆序 dispose(本模块→#257)
      const dispose257First = install257()
      const wrapsOuter = installAttachmentServiceWraps(deps, () => {})
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_A) })).toBe(`ws:/orig/${idOf(SHA_A)}`)
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_C) })).toBeUndefined()
      wrapsOuter.dispose()
      expect(raw.fileHostPath).toBeTypeOf('function')
      expect(raw.fileHostPath).not.toBe(origFileHostPath)
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_A) })).toBe(`ws:/orig/${idOf(SHA_A)}`)
      dispose257First()
      expect(raw.fileHostPath).toBe(origFileHostPath)
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_A) })).toBe(`/orig/${idOf(SHA_A)}`)

      // 顺序二:本模块先装(#257 外层)、逆序 dispose(#257→本模块)
      const wrapsInner = installAttachmentServiceWraps(deps, () => {})
      const dispose257Outer = install257()
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_A) })).toBe(`ws:/orig/${idOf(SHA_A)}`)
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_C) })).toBeUndefined()
      dispose257Outer()
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_A) })).toBe(`/orig/${idOf(SHA_A)}`)
      wrapsInner.dispose()
      expect(raw.fileHostPath).toBe(origFileHostPath)
      expect(proxy.fileHostPath({ attachmentId: idOf(SHA_C) })).toBe(`/orig/${idOf(SHA_C)}`)

      // promptSession ALS 包装在真实 Cordis 代理下同样可还原
      const promptProxy = root.reflect.get('sessionController', false) as unknown as PromptSessionServiceFace
      const promptRaw = Reflect.get(promptProxy, Symbol.for('cordis.original')) as Record<string, unknown>
      const origPrompt = promptRaw.prompt
      const scope = installPromptSessionScope(promptProxy)
      expect(scope).toBeDefined()
      expect(promptProxy.prompt?.({ sessionId: 's-alice' })).toBe('prompt-ok')
      expect(seenPromptSessions.at(-1)).toBe('s-alice')
      scope?.dispose()
      expect(promptRaw.prompt).toBe(origPrompt)
      expect(promptProxy.prompt?.({ sessionId: 's-bob' })).toBe('prompt-ok')
      expect(seenPromptSessions.at(-1)).toBeUndefined()
    } finally {
      await fiber.dispose()
    }
  })

  it('U52(F4):守卫内部异常 fail-closed——白名单读/终端工具拒绝并写 guard-error 审计,非白名单工具仍放行', async () => {
    const throwingArgs = new Proxy({}, {
      get() { throw new Error('arguments boom') },
    })

    const h = guardHarness(ctx)
    try {
      // 读白名单工具:extractReadToolPaths 访问参数抛错 → deny + guard-error
      const readDenied = await h.call(execOf('read', throwingArgs, 's-bob'))
      expect(readDenied).toEqual({ result: { kind: 'deny', reason: READ_DENY_REASON('read') }, nextCalled: false })
      expect(h.audits.at(-1)).toMatchObject({
        account: 'bob', ok: false, decision: 'deny', surface: 'tool', tool: 'read', reason: 'guard-error', sessionId: 's-bob',
      })
      // 非白名单工具不经过抽参,仍 next()
      const other = await h.call(execOf('custom_tool', throwingArgs, 's-bob'))
      expect(other).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    } finally {
      h.dispose()
    }

    // 终端:extractTerminalPaths 读取 env 抛错 → deny + guard-error
    const throwingEnv = new Proxy({}, {
      get() { throw new Error('env boom') },
    }) as { DSH_HOME?: string; HOME?: string }
    const t = guardHarness(ctx, { deps: { env: throwingEnv } })
    try {
      const termDenied = await t.call(execOf('bash', { command: 'ls' }, 's-bob'))
      expect(termDenied).toEqual({ result: { kind: 'deny', reason: TERMINAL_DENY_REASON('bash') }, nextCalled: false })
      expect(t.audits.at(-1)).toMatchObject({
        account: 'bob', ok: false, decision: 'deny', surface: 'tool', tool: 'bash', reason: 'guard-error', sessionId: 's-bob',
      })
    } finally {
      t.dispose()
    }
  })

  it('U29/U30:方法缺失跳过并告警;enabled:false 不包装不监听', () => {
    const warn = vi.fn()
    const service = {
      saveFile: (): { attachmentId: string; name: string } => ({ attachmentId: idOf(SHA_A), name: 'a.txt' }),
    }
    const deps = makeDeps(ctx, {
      logger: { warn, error: () => {} },
      attachments: service,
    })
    const result = installAttachmentServiceWraps(deps, () => {})
    expect(result.skipped).toContain('fileHostPath')
    expect(result.skipped).toContain('imageHostPath')
    expect(result.wrapped).toContain('saveFile')
    expect(warn).toHaveBeenCalled()
    expect(() => { result.dispose() }).not.toThrow()

    const { on, listeners } = makeOn()
    const disabledDeps = makeDeps(ctx, { config: cfg({ enabled: false }), attachments: service })
    const before = Object.getOwnPropertyDescriptor(service, 'saveFile')?.value as unknown
    const dispose = installAttachmentIsolation(disabledDeps, on, () => {})
    expect(listeners).toHaveLength(0)
    expect(Object.getOwnPropertyDescriptor(service, 'saveFile')?.value).toBe(before)
    expect(installAttachmentServiceWraps(disabledDeps, () => {}).wrapped).toEqual([])
    dispose()
  })

  it('I12:promptSession ALS 包装 sessionController.prompt,同步/异步内嵌保存均归属会话账号', async () => {
    const service = {
      saveFile(input: unknown): { attachmentId: string; name: string } {
        void input
        return { attachmentId: idOf(SHA_A), name: 'inline.png' }
      },
    }
    const deps = makeDeps(ctx, { currentSessionId: () => undefined, attachments: service })
    const wraps = installAttachmentServiceWraps(deps, () => {})
    const controller: PromptSessionServiceFace = {
      prompt: (...args: unknown[]): Promise<unknown> => {
        const request = args[0] as { sessionId: string }
        expect(activePromptSession()).toBe(request.sessionId)
        service.saveFile({})
        return Promise.resolve().then(() => {
          expect(activePromptSession()).toBe(request.sessionId)
          return 'done'
        })
      },
    }
    const scope = installPromptSessionScope(controller)
    try {
      expect(scope).toBeDefined()
      expect(await controller.prompt?.({ sessionId: 's-alice' })).toBe('done')
      expect(activePromptSession()).toBeUndefined()
      expect(ctx.store.attachmentOwners(idOf(SHA_A))).toEqual(['alice'])
      // 显式 runWithPromptSession 作用域
      runWithPromptSession('s-bob', () => {
        expect(activePromptSession()).toBe('s-bob')
      })
    } finally {
      scope?.dispose()
      wraps.dispose()
    }
    expect(installPromptSessionScope(undefined)).toBeUndefined()
    expect(installPromptSessionScope({})).toBeUndefined()
  })

  // ─────────────────────────── 读工具守卫 U25-U26/U36/U46/I1-I4/I21-I23 ───────────────────────────

  it('U25/U36/I1/I21/I22:read/read_image 他人对象拒绝(绝对/相对/symlink),本人/库外/无会话放行', async () => {
    const aliceImage = writeObject(ctx, SHA_A, 'image')
    const aliceFile = writeObject(ctx, SHA_B, 'file', 'secret.txt')
    own(ctx, SHA_A, 'alice', 'image')
    own(ctx, SHA_B, 'alice', 'file')
    const h = guardHarness(ctx)

    const deniedRead = await h.call(execOf('read', { file_path: aliceFile }, 's-bob'))
    expect(deniedRead).toEqual({ result: { kind: 'deny', reason: READ_DENY_REASON('read') }, nextCalled: false })
    expect(h.audits.at(-1)).toMatchObject({
      account: 'bob', ok: false, decision: 'deny', surface: 'tool', tool: 'read',
      reason: 'other-account', objectId: idOf(SHA_B), ownerAccounts: ['alice'], sessionId: 's-bob',
    })
    expect(READ_DENY_REASON('read')).toBe('该路径不可读取：可能是其他账号的附件、尚未登记归属的附件或附件库目录；请改用会话上传或选择的文件，或联系管理员处理（read）')

    const deniedImage = await h.call(execOf('read_image', { file_path: aliceImage }, 's-bob'))
    expect(deniedImage.result).toEqual({ kind: 'deny', reason: READ_DENY_REASON('read_image') })

    const rel = relative(ctx.bobRoot, aliceFile)
    const deniedRelative = await h.call(execOf('read', { file_path: rel }, 's-bob'))
    expect(deniedRelative.result).toMatchObject({ kind: 'deny' })
    symlinkSync(aliceFile, join(ctx.bobRoot, 'symlink-alice.txt'))
    const deniedSymlink = await h.call(execOf('read', { file_path: join(ctx.bobRoot, 'symlink-alice.txt') }, 's-bob'))
    expect(deniedSymlink.result).toMatchObject({ kind: 'deny' })

    const auditCount = h.audits.length
    // 本人对象:绝对、相对、symlink 均放行
    expect(await h.call(execOf('read', { file_path: aliceFile }, 's-alice'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(await h.call(execOf('read_image', { file_path: aliceImage }, 's-alice'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    symlinkSync(aliceFile, join(ctx.aliceRoot, 'own-link.txt'))
    expect(await h.call(execOf('read', { file_path: join(ctx.aliceRoot, 'own-link.txt') }, 's-alice'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    // 库外路径 / 无会话 / 未归属会话:81 不处理
    expect(await h.call(execOf('read', { file_path: '/etc/passwd' }, 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(await h.call(execOf('read', { file_path: aliceFile }))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(await h.call(execOf('read', { file_path: aliceFile }, 's-unknown'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(h.audits).toHaveLength(auditCount)

    // 架构师补充:read 的账号目录限制仍归 83,81 不重复拦截
    writeFileSync(join(ctx.aliceRoot, 'root-file.txt'), 'x')
    expect(await h.call(execOf('read', { file_path: join(ctx.aliceRoot, 'root-file.txt') }, 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(await h.call(execOf('glob', { path: ctx.aliceRoot }, 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(await h.call(execOf('grep', { path: ctx.aliceRoot, pattern: 'x' }, 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(h.audits).toHaveLength(auditCount)
  })

  it('I3/I22:glob/grep 库根/对象目录/他人对象路径判定', async () => {
    const aliceImage = writeObject(ctx, SHA_A, 'image')
    own(ctx, SHA_A, 'alice', 'image')
    const h = guardHarness(ctx)
    const rootDir = await h.call(execOf('glob', { path: join(ctx.storeRoot, 'objects') }, 's-bob'))
    expect(rootDir.result).toEqual({ kind: 'deny', reason: READ_DENY_REASON('glob') })
    expect(h.audits.at(-1)).toMatchObject({ reason: 'unresolvable', tool: 'glob' })
    const storeDir = await h.call(execOf('grep', { path: ctx.storeRoot, pattern: 'x' }, 's-bob'))
    expect(storeDir.result).toEqual({ kind: 'deny', reason: READ_DENY_REASON('grep') })
    const objectPath = await h.call(execOf('glob', { path: aliceImage }, 's-bob'))
    expect(objectPath.result).toEqual({ kind: 'deny', reason: READ_DENY_REASON('glob') })
    expect(h.audits.at(-1)).toMatchObject({ reason: 'other-account', objectId: idOf(SHA_A) })
    // 本人对象路径放行
    expect(await h.call(execOf('grep', { path: aliceImage, pattern: 'x' }, 's-alice'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
  })

  it('I23:无归属对象按 unknownOwner(allow 仍拒他人);管理员放行并写 allow+admin 审计;无会话不审计', async () => {
    const aliceImage = writeObject(ctx, SHA_A, 'image')
    const unknownImage = writeObject(ctx, SHA_D, 'image')
    own(ctx, SHA_A, 'alice', 'image')

    const denyH = guardHarness(ctx, { config: { unknownOwner: 'deny' } })
    expect((await denyH.call(execOf('read', { file_path: unknownImage }, 's-bob'))).result).toEqual({
      kind: 'deny', reason: READ_DENY_REASON('read'),
    })
    expect(denyH.audits.at(-1)).toMatchObject({ reason: 'unknown-owner', decision: 'deny' })

    const allowH = guardHarness(ctx, { config: { unknownOwner: 'allow' } })
    expect(await allowH.call(execOf('read', { file_path: unknownImage }, 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(allowH.audits).toHaveLength(0)
    // 配置只管无归属:他人对象仍拒
    expect((await allowH.call(execOf('read', { file_path: aliceImage }, 's-bob'))).result).toEqual({
      kind: 'deny', reason: READ_DENY_REASON('read'),
    })

    // 管理员:他人对象与无归属对象均放行,并逐次写 allow+admin 审计
    const adminH = guardHarness(ctx)
    expect(await adminH.call(execOf('read', { file_path: aliceImage }, 's-admin'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(await adminH.call(execOf('read', { file_path: unknownImage }, 's-admin'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(adminH.audits).toHaveLength(2)
    expect(adminH.audits[0]).toMatchObject({
      account: 'admin', ok: true, decision: 'allow', admin: true, surface: 'tool', tool: 'read', objectId: idOf(SHA_A),
    })
    expect(adminH.audits[1]).toMatchObject({ decision: 'allow', admin: true, objectId: idOf(SHA_D) })

    // 无会话系统内部调用:不拦截不审计
    const anonymousH = guardHarness(ctx)
    expect(await anonymousH.call(execOf('read', { file_path: aliceImage }))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(anonymousH.audits).toHaveLength(0)
  })

  it('I10:同一内容被两账号先后保存(多 owner),两账号均可读', async () => {
    const image = writeObject(ctx, SHA_A, 'image')
    own(ctx, SHA_A, 'alice', 'image')
    own(ctx, SHA_A, 'bob', 'image')
    expect(ctx.store.attachmentOwners(idOf(SHA_A))).toEqual(['alice', 'bob'])
    const h = guardHarness(ctx)
    expect(await h.call(execOf('read_image', { file_path: image }, 's-alice'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(await h.call(execOf('read_image', { file_path: image }, 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(h.audits).toHaveLength(0)
  })

  // ─────────────────────────── I4 + 架构师补充:document_*/office_*/present ───────────────────────────

  it('I4/I22:document_*/office_*/present 读库内他人对象拒绝、本人对象放行', async () => {
    const aliceImage = writeObject(ctx, SHA_A, 'image')
    own(ctx, SHA_A, 'alice', 'image')
    const h = guardHarness(ctx)
    const scopedTools = ACCOUNT_SCOPED_TOOL_NAMES
    for (const tool of scopedTools) {
      const args = tool === 'present' ? { files: [{ path: aliceImage }] } : { input: aliceImage }
      const bobResult = await h.call(execOf(tool, args, 's-bob'))
      expect(bobResult.result).toEqual({ kind: 'deny', reason: READ_DENY_REASON(tool) })
      expect(h.audits.at(-1)).toMatchObject({
        tool, reason: 'other-account', objectId: idOf(SHA_A), decision: 'deny', surface: 'tool',
      })
      const aliceResult = await h.call(execOf(tool, args, 's-alice'))
      expect(aliceResult).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    }
  })

  it('架构师补充:document_*/office_*/present 账号目录外非库路径拒绝并审计,自己账号目录内放行', async () => {
    const aliceDoc = join(ctx.aliceRoot, 'alice-doc.md')
    const bobDoc = join(ctx.bobRoot, 'bob-doc.md')
    writeFileSync(aliceDoc, '# alice')
    writeFileSync(bobDoc, '# bob')
    const outside = join(ctx.dir, 'outside.md')
    writeFileSync(outside, '# outside')
    const h = guardHarness(ctx)

    symlinkSync(ctx.aliceRoot, join(ctx.bobRoot, 'link-to-alice'))
    symlinkSync(bobDoc, join(ctx.bobRoot, 'link-own-doc'))
    for (const tool of ACCOUNT_SCOPED_TOOL_NAMES) {
      const makeArgs = (path: string) => (tool === 'present' ? { files: [{ path }] } : { input: path })

      // 他人账号根内、根外文件:拒绝 + outside-account-root 审计 + 固定中文文案
      for (const path of [aliceDoc, outside]) {
        const before = h.audits.length
        const denied = await h.call(execOf(tool, makeArgs(path), 's-bob'))
        expect(denied).toEqual({
          result: { kind: 'deny', reason: ACCOUNT_ROOT_DENY_REASON(tool) },
          nextCalled: false,
        })
        expect(h.audits).toHaveLength(before + 1)
        expect(h.audits.at(-1)).toMatchObject({
          account: 'bob', ok: false, decision: 'deny', surface: 'tool', tool,
          reason: 'outside-account-root', path, sessionId: 's-bob',
        })
        expect(h.audits.at(-1)?.objectId).toBeUndefined()
      }
      expect(ACCOUNT_ROOT_DENY_REASON(tool)).toBe(`路径必须在你的账号目录之内，不能读取；请将文件放入你的工作区目录后重试（${tool}）`)

      // 自己账号目录内:放行且不写审计
      const beforeAllowed = h.audits.length
      expect(await h.call(execOf(tool, makeArgs(bobDoc), 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
      expect(h.audits).toHaveLength(beforeAllowed)

      // 相对路径按会话工作目录解析:.bob 下 ../alice/alice-doc.md → 他人根
      const relToAlice = '../alice/alice-doc.md'
      const relDenied = await h.call(execOf(tool, makeArgs(relToAlice), 's-bob'))
      expect(relDenied.result).toMatchObject({ kind: 'deny' })
      expect(h.audits.at(-1)).toMatchObject({ reason: 'outside-account-root', path: relToAlice })

      // 符号链接按真实路径判断:bob 根内链接指向 alice 根 → 拒绝;指向自己根内 → 放行
      const symlinkDenied = await h.call(execOf(tool, makeArgs(join(ctx.bobRoot, 'link-to-alice', 'alice-doc.md')), 's-bob'))
      expect(symlinkDenied.result).toMatchObject({ kind: 'deny' })
      expect(h.audits.at(-1)).toMatchObject({ reason: 'outside-account-root' })
      expect(await h.call(execOf(tool, makeArgs(join(ctx.bobRoot, 'link-own-doc')), 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    }

    // present 多文件任一越界即拒绝整个调用
    const presentDenied = await h.call(execOf('present', { files: [{ path: bobDoc }, { path: aliceDoc }] }, 's-bob'))
    expect(presentDenied.result).toMatchObject({ kind: 'deny' })
    expect(h.audits.at(-1)).toMatchObject({ tool: 'present', reason: 'outside-account-root' })

    // unknownOwner:'allow' 不放过账号根外路径
    const allowH = guardHarness(ctx, { config: { unknownOwner: 'allow' } })
    const stillDenied = await allowH.call(execOf('document_render', { input: aliceDoc }, 's-bob'))
    expect(stillDenied.result).toMatchObject({ kind: 'deny' })

    // alice 读自己账号根内文件放行
    expect(await h.call(execOf('document_render', { input: aliceDoc }, 's-alice'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })

    // 管理员不拦截账号根外路径,并写 allow+admin 审计
    const adminH = guardHarness(ctx)
    expect(await adminH.call(execOf('document_render', { input: aliceDoc }, 's-admin'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(adminH.audits.at(-1)).toMatchObject({
      account: 'admin', ok: true, decision: 'allow', admin: true, surface: 'tool', tool: 'document_render',
    })
  })

  // ─────────────────────────── U27/U40/U41/I5/I24 终端 ───────────────────────────

  it('U27/U40/U41/I5/I24:终端命令字面量命中他人路径拒绝;未命中/自己对象/禁用放行', async () => {
    const aliceFile = writeObject(ctx, SHA_A, 'file', 'alice.txt')
    const bobFile = writeObject(ctx, SHA_B, 'file', 'bob.txt')
    own(ctx, SHA_A, 'alice', 'file')
    own(ctx, SHA_B, 'bob', 'file')
    const h = guardHarness(ctx)

    for (const [tool, args] of [
      ['bash', { command: `cat ${aliceFile}` }],
      ['pwsh', { command: `cat ${aliceFile}` }],
      ['terminal_send', { text: `cat ${aliceFile}` }],
    ] as const) {
      const denied = await h.call(execOf(tool, args, 's-bob'))
      expect(denied).toEqual({ result: { kind: 'deny', reason: TERMINAL_DENY_REASON(tool) }, nextCalled: false })
      expect(h.audits.at(-1)).toMatchObject({
        decision: 'deny', surface: 'tool', tool, account: 'bob', ok: false,
        reason: 'other-account', objectId: idOf(SHA_A), ownerAccounts: ['alice'],
      })
    }

    // 绝对/~/ $HOME/ $DSH_HOME/ 相对路径
    const shaPath = `objects/${SHA_A.slice(0, 2)}/${SHA_A}`
    for (const command of [
      `cat $DSH_HOME/attachments/v1/${shaPath}`,
      `cat "~/data/attachments/v1/${shaPath}"`,
      `cat $HOME/data/attachments/v1/${shaPath}`,
      `cat ${relative(ctx.bobRoot, aliceFile)}`,
    ]) {
      const denied = await h.call(execOf('bash', { command }, 's-bob'))
      expect(denied.result).toMatchObject({ kind: 'deny' })
      expect(h.audits.at(-1)).toMatchObject({ tool: 'bash', reason: 'other-account' })
    }

    // 未命中:普通命令 / 库外路径 / 自己对象
    const before = h.audits.length
    for (const command of ['echo hello', 'cat /etc/passwd', `cat ${bobFile}`, 'ls']) {
      expect(await h.call(execOf('bash', { command }, 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    }
    expect(h.audits).toHaveLength(before)

    // interceptTerminal:false 时命中也不拦
    const offH = guardHarness(ctx, { config: { interceptTerminal: false } })
    expect(await offH.call(execOf('bash', { command: `cat ${aliceFile}` }, 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(offH.audits).toHaveLength(0)

    // 管理员命中:放行 + allow+admin 审计
    const adminH = guardHarness(ctx)
    expect(await adminH.call(execOf('bash', { command: `cat ${aliceFile}` }, 's-admin'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    expect(adminH.audits.at(-1)).toMatchObject({ decision: 'allow', admin: true, surface: 'tool', tool: 'bash' })
  })

  // ─────────────────────────── U37-U39 与 83 钳制替身 ───────────────────────────

  it('U37-U39:与 83 钳制替身联合,注册顺序无关;unknownOwner 两态;省略路径放行', async () => {
    const aliceImage = writeObject(ctx, SHA_A, 'image')
    const unknownImage = writeObject(ctx, SHA_D, 'image')
    own(ctx, SHA_A, 'alice', 'image')
    const outside = join(ctx.dir, 'outside.txt')
    writeFileSync(outside, 'outside')
    const aliceRootFile = join(ctx.aliceRoot, 'a.txt')
    writeFileSync(aliceRootFile, 'a')
    const bobRootFile = join(ctx.bobRoot, 'b.txt')
    writeFileSync(bobRootFile, 'b')

    const makeClampStandIn = (deps: AttachmentIsolationDeps): Listener => (exec, next) => {
      const tool = typeof exec.name === 'string' ? exec.name : ''
      if (!['read', 'read_image', 'glob', 'grep'].includes(tool)) return next()
      const sessionId = exec.agent?.session?.id
      if (typeof sessionId !== 'string') return next()
      const owner = deps.sessionOwner(sessionId)
      const account = owner === undefined ? undefined : deps.accountOf(owner)
      if (account === undefined) return next()
      const paths = extractReadToolPaths(tool, exec.arguments)
      if (paths.length === 0) return next()
      const cwd = deps.cwdOf(sessionId) ?? '/'
      for (const item of paths) {
        const abs = resolveFrom(cwd, item.path)
        const decision = attachmentPathDecision(account, abs, {
          roots: deps.roots,
          lookup: id => ({ owners: deps.store.attachmentOwners(id), known: true }),
        })
        if (decision === 'own' || decision === 'unknown') continue
        if (decision === 'other') return { kind: 'deny', reason: '钳制拒绝' }
        if (!withinRoot(abs, deps.accountRootOf?.(account) ?? '')) return { kind: 'deny', reason: '路径必须在你的账号目录内' }
      }
      return next()
    }

    const runWithOrder = async (guardFirst: boolean, unknownOwner: 'deny' | 'allow', exec: AttachmentToolExec): Promise<unknown> => {
      const { on, listeners } = makeOn()
      const deps = makeDeps(ctx, { config: cfg({ unknownOwner }) })
      const audits: AuditRecord[] = []
      const registerGuard = (): void => {
        installAttachmentIsolation(deps, on, (record) => { audits.push(record) })
      }
      const registerClamp = (): void => {
        const clamp = makeClampStandIn(deps)
        const original = on
        void original
        listeners.push(clamp)
      }
      if (guardFirst) { registerGuard(); registerClamp() } else { registerClamp(); registerGuard() }
      const result = await runPipeline(listeners, exec)
      return { result, audits }
    }

    for (const guardFirst of [true, false]) {
      // 本人对象可读
      expect(await runWithOrder(guardFirst, 'deny', execOf('read', { file_path: aliceImage }, 's-alice'))).toMatchObject({ result: { kind: 'allow' } })
      // 他人对象被拒
      expect(await runWithOrder(guardFirst, 'deny', execOf('read', { file_path: aliceImage }, 's-bob'))).toMatchObject({ result: { kind: 'deny' } })
      // 账号根内非库放行
      expect(await runWithOrder(guardFirst, 'deny', execOf('read', { file_path: bobRootFile }, 's-bob'))).toMatchObject({ result: { kind: 'allow' } })
      expect(await runWithOrder(guardFirst, 'deny', execOf('read', { file_path: aliceRootFile }, 's-bob'))).toMatchObject({ result: { kind: 'deny' } })
      // 账号根外非库路径:83 钳制拒绝
      expect(await runWithOrder(guardFirst, 'deny', execOf('read', { file_path: outside }, 's-bob'))).toMatchObject({ result: { kind: 'deny' } })
      // unknownOwner allow/deny
      expect(await runWithOrder(guardFirst, 'allow', execOf('read', { file_path: unknownImage }, 's-bob'))).toMatchObject({ result: { kind: 'allow' } })
      const deniedUnknown = await runWithOrder(guardFirst, 'deny', execOf('read', { file_path: unknownImage }, 's-bob'))
      expect(deniedUnknown).toMatchObject({ result: { kind: 'deny' } })
    }
  })

  // ─────────────────────────── U42-U45 / I25 回填脚本 ───────────────────────────

  it('U42-U45/I25:回填脚本(dry-run、zstd 多帧/明文、子会话父链、幂等、异常路径、端到端可读性)', async () => {
    const script = fileURLToPath(new URL('../../../scripts/backfill-attachment-owners.mjs', import.meta.url))
    const root = mkdtempSync(join(tmpdir(), 'eterna-backfill-'))
    try {
      const dbPath = join(root, 'users.db')
      const sessionsRoot = join(root, 'sessions')
      const objectsRoot = join(root, 'attachments', 'v1')
      mkdirSync(objectsRoot, { recursive: true })
      const objectMarker = join(objectsRoot, 'marker-object')
      writeFileSync(objectMarker, 'keep-me')
      const objectBefore = readFileSync(objectMarker, 'utf8')

      const store = new UserStore(dbPath)
      const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
      const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' })
      store.recordSession('s-alice', alice.user.id, null)
      store.recordSession('s-bob', bob.user.id, null)
      store.recordChildSession('s-child', 's-alice')

      const header = (id: string) => JSON.stringify({
        type: 'session', version: 4, id, createdAt: 1, isSeeded: false, delegationDepth: 0, cwd: '/x',
      })
      const fileBlock = (sha: string, name: string) => ({
        type: 'file', attachment: { attachmentId: idOf(sha), name, mediaType: 'text/plain', size: 1 },
      })
      const imageBlock = (sha: string, name: string) => ({
        type: 'image', attachment: { attachmentId: idOf(sha), name, mediaType: 'image/png' },
      })
      const event = (content: unknown[]) => JSON.stringify({
        type: 'message', data: { message: { role: 'user', content } },
      })
      const secretMarker = 'TOP-SECRET-CONTENT-MARKER'

      // alice 的 zstd 多帧日志(两帧拼接)
      const aliceDir = join(sessionsRoot, '--data-workspaces-alice--', 's-alice')
      mkdirSync(aliceDir, { recursive: true })
      const part1 = Buffer.from([
        header('s-alice'),
        event([fileBlock(SHA_A, 'old.txt'), imageBlock(SHA_B, 'old.png')]),
        '',
      ].join('\n'))
      const part2 = Buffer.from([
        event([{ type: 'text', text: secretMarker }]),
        '',
      ].join('\n'))
      writeFileSync(join(aliceDir, 'session.v4.jsonl.zstd'), Buffer.concat([zstdCompressSync(part1), zstdCompressSync(part2)]))

      // bob 的明文 jsonl(验证文档写法的 sessionId 字段兼容/或官方 id)
      const bobDir = join(sessionsRoot, '--data-workspaces-bob--', 's-bob')
      mkdirSync(bobDir, { recursive: true })
      writeFileSync(
        join(bobDir, 'gen.jsonl'),
        `${JSON.stringify({ type: 'session', version: 4, id: 's-bob', createdAt: 1, isSeeded: false, delegationDepth: 0 })}\n` +
        `${event([fileBlock(SHA_C, 'bob.txt')])}\n`,
      )

      // 子会话(父链到 alice)
      const childDir = join(sessionsRoot, '--x--', 's-child')
      mkdirSync(childDir, { recursive: true })
      writeFileSync(
        join(childDir, 'gen.jsonl'),
        `${JSON.stringify({ type: 'session', version: 4, id: 's-child', createdAt: 1, isSeeded: false, delegationDepth: 0 })}\n` +
        `${event([imageBlock(SHA_D, 'child.png')])}\n`,
      )

      // 无 sessionOwner 的会话
      const orphanDir = join(sessionsRoot, '--x--', 's-orphan')
      mkdirSync(orphanDir, { recursive: true })
      writeFileSync(
        join(orphanDir, 'gen.jsonl'),
        `${JSON.stringify({ type: 'session', version: 4, id: 's-orphan', createdAt: 1, isSeeded: false, delegationDepth: 0 })}\n` +
        `${event([fileBlock(SHA_E, 'orphan.txt')])}\n`,
      )

      // 损坏日志(无法解压 / JSON 损坏)
      const corruptDir = join(sessionsRoot, '--x--', 's-corrupt')
      mkdirSync(corruptDir, { recursive: true })
      writeFileSync(join(corruptDir, 'bad.jsonl.zstd'), Buffer.from('not-zstd-data'))
      const badJsonDir = join(sessionsRoot, '--x--', 's-badjson')
      mkdirSync(badJsonDir, { recursive: true })
      writeFileSync(join(badJsonDir, 'gen.jsonl'), `${header('s-badjson')}\n{not-json\n${event([fileBlock(SHA_F, 'x.txt')])}\n`)

      // 预置已有行(bob 拥有 SHA_A)——回填不得修改已有行
      store.recordAttachmentOwner({ attachmentId: idOf(SHA_A), kind: 'file', account: 'bob', sessionId: 's-bob', name: 'keep.txt' })

      const run = (extra: string[] = []): { status: number | null; stdout: string; stderr: string } => {
        const result = spawnSync(process.execPath, [script, '--db', dbPath, '--sessions', sessionsRoot, ...extra], { encoding: 'utf8' })
        return { status: result.status, stdout: result.stdout, stderr: result.stderr }
      }

      // U43:--dry-run 不写库,只打印统计
      const dry = run(['--dry-run'])
      expect(dry.status).toBe(0)
      expect(dry.stdout).toContain('dry-run')
      for (const label of ['扫描会话数', '解析失败会话数', '已有归属的 attachmentId 数', '发现的 attachmentId 数', '新增归属行数', '跳过已有行数', '无会话归属的 attachmentId 数']) {
        expect(dry.stdout).toContain(label)
      }
      expect(dry.stdout).toContain('扫描会话数: 4')
      expect(dry.stdout).toContain('解析失败会话数: 2')
      expect(dry.stdout).toContain('已有归属的 attachmentId 数: 4')
      expect(dry.stdout).toContain('发现的 attachmentId 数: 5')
      expect(dry.stdout).toContain('新增归属行数: 4')
      expect(dry.stdout).toContain('跳过已有行数: 0')
      expect(dry.stdout).toContain('无会话归属的 attachmentId 数: 1')
      expect(dry.stdout).not.toContain(secretMarker)
      expect(readDbOwnerRows(dbPath, idOf(SHA_A)).map(row => row.account)).toEqual(['bob'])

      // U42:实际回填
      const first = run()
      expect(first.status, first.stderr).toBe(0)
      expect(first.stdout).not.toContain(secretMarker)
      expect(first.stdout).not.toContain('old.txt')
      expect(first.stdout).toContain('新增归属行数: 4')
      expect(first.stdout).toContain('跳过已有行数: 0')
      expect(readDbOwnerRows(dbPath, idOf(SHA_A))).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'file', account: 'alice', session_id: 's-alice', name: 'old.txt' }),
        expect.objectContaining({ kind: 'file', account: 'bob', session_id: 's-bob', name: 'keep.txt' }),
      ]))
      expect(readDbOwnerRows(dbPath, idOf(SHA_B))[0]).toMatchObject({ kind: 'image', account: 'alice', session_id: 's-alice', name: 'old.png' })
      expect(readDbOwnerRows(dbPath, idOf(SHA_C))[0]).toMatchObject({ kind: 'file', account: 'bob', session_id: 's-bob', name: 'bob.txt' })
      expect(readDbOwnerRows(dbPath, idOf(SHA_D))[0]).toMatchObject({ kind: 'image', account: 'alice', session_id: 's-child', name: 'child.png' })
      expect(readDbOwnerRows(dbPath, idOf(SHA_E))).toEqual([])
      // 损坏会话中的 SHA_F 不得写入错误归属
      expect(readDbOwnerRows(dbPath, idOf(SHA_F))).toEqual([])
      // 既有 bob 行未被修改
      expect(readDbOwnerRows(dbPath, idOf(SHA_A)).find(row => row.account === 'bob')).toMatchObject({ name: 'keep.txt', session_id: 's-bob' })

      // U44:重复运行幂等
      const second = run()
      expect(second.status).toBe(0)
      expect(second.stdout).toContain('已有归属的 attachmentId 数: 4')
      expect(second.stdout).toContain('发现的 attachmentId 数: 5')
      expect(second.stdout).toContain('新增归属行数: 0')
      expect(second.stdout).toContain('跳过已有行数: 4')
      expect(readDbOwnerRows(dbPath, idOf(SHA_A))).toHaveLength(2)

      // U45:--db 不存在 → 退出码 1,不建空库
      const missingDb = join(root, 'missing', 'users.db')
      const missing = spawnSync(process.execPath, [script, '--db', missingDb, '--sessions', sessionsRoot], { encoding: 'utf8' })
      expect(missing.status).toBe(1)
      expect(existsSync(missingDb)).toBe(false)
      expect(missing.stderr).toContain('users.db 不存在')

      // S4:--db= / --sessions= 空串 → 用法报错(退出码 2),不回落默认路径
      const emptyDb = spawnSync(process.execPath, [script, '--db=', '--sessions', sessionsRoot], { encoding: 'utf8' })
      expect(emptyDb.status).toBe(2)
      expect(emptyDb.stderr).toContain('缺少 --db 的参数')
      const emptySessions = spawnSync(process.execPath, [script, '--db', dbPath, '--sessions='], { encoding: 'utf8' })
      expect(emptySessions.status).toBe(2)
      expect(emptySessions.stderr).toContain('缺少 --sessions 的参数')

      // 不修改/删除库对象
      expect(readFileSync(objectMarker, 'utf8')).toBe(objectBefore)
      expect(statSync(objectMarker).isFile()).toBe(true)

      // I25:回填后端到端可读性:alice 可读旧对象,bob 被拒,无归属仍按 unknownOwner 拒绝
      const reopened = new UserStore(dbPath)
      try {
        const imagePath = writeObject(ctx, SHA_B, 'image')
        const orphanPath = writeObject(ctx, SHA_E, 'image')
        const guardCtx: TestCtx = { ...ctx, store: reopened, dbPath }
        const h = guardHarness(guardCtx)
        expect(reopened.attachmentOwners(idOf(SHA_B))).toEqual(['alice'])
        expect(await h.call(execOf('read_image', { file_path: imagePath }, 's-alice'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
        expect((await h.call(execOf('read_image', { file_path: imagePath }, 's-bob'))).result).toEqual({
          kind: 'deny', reason: READ_DENY_REASON('read_image'),
        })
        expect(h.audits.at(-1)).toMatchObject({ reason: 'other-account', ownerAccounts: ['alice'] })
        expect((await h.call(execOf('read_image', { file_path: orphanPath }, 's-bob'))).result).toEqual({
          kind: 'deny', reason: READ_DENY_REASON('read_image'),
        })
        expect(h.audits.at(-1)).toMatchObject({ reason: 'unknown-owner' })
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  // ─────────────────────────── 第二轮复核回归 B-1/B-2/M-1/M-2/m-2..m-8 ───────────────────────────

  it('B-1:宿主 workspaceFiles/officeKit/desktopFiles 服务包装对 eterna-user 强制租户边界,缺身份 fail-closed、内部白名单显式放行', async () => {
    const aliceImage = writeObject(ctx, SHA_A, 'image')
    own(ctx, SHA_A, 'alice', 'image')
    const bobWs = join(ctx.bobRoot, 'ws')
    mkdirSync(bobWs, { recursive: true })
    const bobWsFile = join(bobWs, 'ok.txt')
    writeFileSync(bobWsFile, 'ok')
    const bobRootFile = join(ctx.bobRoot, 'root.txt')
    writeFileSync(bobRootFile, 'ok')
    const outside = join(ctx.dir, 'outside-b1.txt')
    writeFileSync(outside, 'out')

    const calls: unknown[][] = []
    const workspaceFiles: WorkspaceFilesFace = {
      read(...args: unknown[]) { calls.push(['read', ...args]); return 'ok' },
      readBytes(...args: unknown[]) { calls.push(['readBytes', ...args]); return Buffer.from('ok') },
      stat(...args: unknown[]) { calls.push(['stat', ...args]); return { size: 1 } },
    }
    const officeKit: OfficeKitFace = {
      render(...args: unknown[]) { calls.push(['render', ...args]); return Buffer.from('pdf') },
    }
    const desktopFiles: DesktopFilesFace = {
      canOpen(...args: unknown[]) { calls.push(['canOpen', ...args]); return true },
      open(...args: unknown[]) { calls.push(['open', ...args]); return true },
      applications(...args: unknown[]) { calls.push(['applications', ...args]); return [] },
    }
    const audits: AuditRecord[] = []
    const deps = makeDeps(ctx, {
      tenantRoot: ctx.tenantRoot,
      workspaceRootsOfOwner: userId => (userId === ctx.bobId ? [bobWs] : []),
      workspaceFiles,
      officeKit,
      desktopFiles,
    })
    const wraps = installAttachmentServiceWraps(deps, (record) => { audits.push(record) })
    const bobCtx = { ctx: { invocation: { peer: { principal: { kind: 'eterna-user', userId: ctx.bobId } } } } }
    const adminCtx = { ctx: { invocation: { peer: { principal: { kind: 'eterna-user', userId: ctx.adminId } } } } }
    const denyOf = (run: () => unknown): AuditRecord => {
      try {
        run()
      } catch (error) {
        expect(error).toMatchObject({ name: 'RemoteError', code: 'tenant/denied' })
        return audits.at(-1) as AuditRecord
      }
      throw new Error('expected throw')
    }
    try {
      const scope = { workspaceRoot: bobWs }
      // 库内路径(即使本人)一律拒绝
      expect(denyOf(() => workspaceFiles.read?.call(bobCtx, scope, aliceImage))).toMatchObject({
        surface: 'host', tool: 'workspaceFiles.read', decision: 'deny', reason: 'attachment-store', objectId: idOf(SHA_A), ownerAccounts: ['alice'],
      })
      expect(denyOf(() => workspaceFiles.readBytes?.call(bobCtx, scope, aliceImage))).toMatchObject({
        surface: 'host', tool: 'workspaceFiles.readBytes', reason: 'attachment-store',
      })
      expect(denyOf(() => workspaceFiles.stat?.call(bobCtx, scope, join(ctx.storeRoot, 'objects')))).toMatchObject({
        surface: 'host', tool: 'workspaceFiles.stat', reason: 'attachment-store',
      })
      // readBytes baseFile 相对解析落到库内也拒绝
      expect(denyOf(() => workspaceFiles.readBytes?.call(bobCtx, scope, `../../../data/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`, { baseFile: bobWsFile }))).toMatchObject({
        tool: 'workspaceFiles.readBytes', reason: 'attachment-store',
      })
      // 租户根/账号根/工作区之外拒绝
      expect(denyOf(() => workspaceFiles.read?.call(bobCtx, scope, outside))).toMatchObject({
        tool: 'workspaceFiles.read', reason: 'outside-tenant', path: outside,
      })
      expect(denyOf(() => workspaceFiles.read?.call(bobCtx, scope, join(ctx.aliceRoot, 'x.txt')))).toMatchObject({
        reason: 'outside-tenant',
      })
      // 本人工作区/账号根放行,不审计
      const auditBefore = audits.length
      expect(workspaceFiles.read?.call(bobCtx, scope, bobWsFile)).toBe('ok')
      expect(workspaceFiles.read?.call(bobCtx, scope, 'ok.txt')).toBe('ok')
      expect(workspaceFiles.read?.call(bobCtx, scope, bobRootFile)).toBe('ok')
      expect(audits).toHaveLength(auditBefore)
      // B-1:无 invocation 的插件 ctx / 非 eterna-user principal(含 owner)一律 fail-closed,
      // 不再以 product:false 直通;仅显式内部白名单 runWithInternalHostCall 放行。
      expect(denyOf(() => workspaceFiles.read?.call({ ctx: { invocation: { peer: { principal: { kind: 'owner' } } } } }, scope, aliceImage))).toMatchObject({
        surface: 'host', tool: 'workspaceFiles.read', decision: 'deny', reason: 'guard-error',
      })
      expect(denyOf(() => workspaceFiles.read?.call(undefined, scope, aliceImage))).toMatchObject({
        surface: 'host', tool: 'workspaceFiles.read', decision: 'deny', reason: 'guard-error',
      })
      expect(runWithInternalHostCall(() => workspaceFiles.read?.call(undefined, scope, aliceImage))).toBe('ok')
      expect(runWithInternalHostCall(() => officeKit.render?.call(undefined, {}, aliceImage))).toEqual(Buffer.from('pdf'))
      // admin:库路径放行并写 allow+admin 审计;租户外路径不拦截
      expect(workspaceFiles.read?.call(adminCtx, scope, aliceImage)).toBe('ok')
      expect(audits.at(-1)).toMatchObject({
        surface: 'host', tool: 'workspaceFiles.read', decision: 'allow', admin: true, account: 'admin', objectId: idOf(SHA_A),
      })
      expect(workspaceFiles.read?.call(adminCtx, scope, outside)).toBe('ok')

      // M-5:officeKit.render 普通用户预览本人工作区文件放行(不审计);库内/跨租户仍拒绝
      expect(officeKit.render?.call(bobCtx, {}, bobWsFile)).toEqual(Buffer.from('pdf'))
      expect(denyOf(() => officeKit.render?.call(bobCtx, {}, aliceImage))).toMatchObject({
        surface: 'host', tool: 'officeKit.render', decision: 'deny', reason: 'attachment-store', path: aliceImage,
      })
      expect(denyOf(() => officeKit.render?.call(bobCtx, {}, join(ctx.aliceRoot, 'x.txt')))).toMatchObject({
        surface: 'host', tool: 'officeKit.render', decision: 'deny', reason: 'outside-tenant',
      })
      expect(officeKit.render?.call(adminCtx, {}, bobWsFile)).toEqual(Buffer.from('pdf'))
      expect(audits.at(-1)).toMatchObject({
        surface: 'host', tool: 'officeKit.render', decision: 'allow', admin: true, account: 'admin', path: bobWsFile,
      })
      // desktopFiles 三方法非 admin 拒绝;admin 放行并写 allow+admin 审计(M-3)
      for (const method of ['canOpen', 'open', 'applications'] as const) {
        expect(denyOf(() => desktopFiles[method]?.call(bobCtx, bobWsFile))).toMatchObject({
          surface: 'host', tool: `desktopFiles.${method}`, decision: 'deny', reason: 'admin-only',
        })
        expect(desktopFiles[method]?.call(adminCtx, bobWsFile)).toBeDefined()
        expect(audits.at(-1)).toMatchObject({
          surface: 'host', tool: `desktopFiles.${method}`, decision: 'allow', admin: true, account: 'admin', path: bobWsFile,
        })
      }
      expect(calls.length).toBeGreaterThan(0)
    } finally {
      wraps.dispose()
    }
    // dispose 后恢复原方法
    expect(() => workspaceFiles.read?.call(bobCtx, { workspaceRoot: bobWs }, aliceImage)).not.toThrow()
  })

  it('B-2:读工具 ~/、$HOME/、${HOME}/ 先展开再分类,阻止绕过且审计 homeExpanded', async () => {
    const aliceImage = writeObject(ctx, SHA_A, 'image')
    own(ctx, SHA_A, 'alice', 'image')
    const relHome = `~/data/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`
    const relHomeDollar = `$HOME/data/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`
    const relHomeBraced = `\${HOME}/data/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`
    expect(expandHomePrefix('~/x', '/h')).toEqual({ path: '/h/x', expanded: true })
    expect(expandHomePrefix('~', '/h')).toEqual({ path: '/h', expanded: true })
    // B-2a:上游只展开 ~/ 与 ~,不展开 $HOME/${HOME}(保留字面交调用方)
    expect(expandHomePrefix('$HOME/x', '/h')).toEqual({ path: '$HOME/x', expanded: false })
    expect(expandHomePrefix('\${HOME}/x', '/h')).toEqual({ path: '\${HOME}/x', expanded: false })
    expect(expandHomePrefix('/abs', '/h')).toEqual({ path: '/abs', expanded: false })
    expect(expandHomePrefix('~\\x', '/h', 'win32')).toEqual({ path: '/h\\x', expanded: true })

    const h = guardHarness(ctx)
    try {
      const denied = await h.call(execOf('read', { file_path: relHome }, 's-bob'))
      expect(denied).toEqual({ result: { kind: 'deny', reason: READ_DENY_REASON('read') }, nextCalled: false })
      expect(h.audits.at(-1)).toMatchObject({
        reason: 'other-account', objectId: idOf(SHA_A), ownerAccounts: ['alice'], homeExpanded: true,
      })
      // B-2a:$HOME/${HOME} 不展开,按字面相对 cwd 解析(此处不存在,放行不误拒)
      for (const path of [relHomeDollar, relHomeBraced]) {
        const result = await h.call(execOf('read_image', { file_path: path }, 's-bob'))
        expect(result).toEqual({ result: { kind: 'allow' }, nextCalled: true })
      }
      // 本人:放行并写 allow 审计(homeExpanded:true)
      expect(await h.call(execOf('read', { file_path: relHome }, 's-alice'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
      expect(h.audits.at(-1)).toMatchObject({
        account: 'alice', decision: 'allow', ok: true, homeExpanded: true, objectId: idOf(SHA_A),
      })
      // m-4:普通路径实际调用后的 allow 审计不含 homeExpanded 字段(而不是仅检查存在性)
      const plainDenied = await h.call(execOf('read', { file_path: aliceImage }, 's-bob'))
      expect(plainDenied).toEqual({ result: { kind: 'deny', reason: READ_DENY_REASON('read') }, nextCalled: false })
      expect(h.audits.at(-1)).toMatchObject({ account: 'bob', decision: 'deny', reason: 'other-account', objectId: idOf(SHA_A) })
      expect(h.audits.at(-1)).not.toHaveProperty('homeExpanded')
    } finally {
      h.dispose()
    }
  })

  it('m-2:终端超 token/超命中上限由守卫整条拒绝并审计 terminal-limit', async () => {
    const aliceImage = writeObject(ctx, SHA_A, 'image')
    own(ctx, SHA_A, 'alice', 'image')
    const h = guardHarness(ctx)
    try {
      const many = Array.from({ length: 600 }, (_, i) => `t${i}`).join(' ')
      const tokenDenied = await h.call(execOf('bash', { command: many }, 's-bob'))
      expect(tokenDenied).toEqual({ result: { kind: 'deny', reason: TERMINAL_DENY_REASON('bash') }, nextCalled: false })
      expect(h.audits.at(-1)).toMatchObject({ reason: 'terminal-limit', decision: 'deny', tool: 'bash', account: 'bob' })

      const paths = Array.from({ length: 65 }, (_, i) => `${ctx.storeRoot}/objects/aa/${i.toString(16).padStart(64, 'a')}`)
      const hitDenied = await h.call(execOf('bash', { command: `cat ${paths.join(' ')}` }, 's-bob'))
      expect(hitDenied).toEqual({ result: { kind: 'deny', reason: TERMINAL_DENY_REASON('bash') }, nextCalled: false })
      expect(h.audits.at(-1)).toMatchObject({ reason: 'terminal-limit', decision: 'deny', tool: 'bash' })
      // 非库内长命令(未超 token)不误拒
      const ok = await h.call(execOf('bash', { command: `echo ${aliceImage.slice(0, 1)}` }, 's-bob'))
      expect(ok).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    } finally {
      h.dispose()
    }
  })

  it('m-3:真实 UserStore 故障注入(破坏 attachment_owners 表)后 read/终端 fail-closed 审计 lookup-failed(unknownOwner allow/deny 均不放)', async () => {
    const aliceImage = writeObject(ctx, SHA_A, 'image')
    own(ctx, SHA_A, 'alice', 'image')
    // 真实故障注入:直接 drop 归属表,不用 spy;store 其余查询(用户/会话)仍正常
    const db = new DatabaseSync(ctx.dbPath)
    try {
      db.exec('DROP TABLE attachment_owners')
    } finally {
      db.close()
    }
    expect(() => ctx.store.attachmentOwners(idOf(SHA_A))).toThrow()
    expect(() => ctx.store.accountOwnsAttachment('bob', idOf(SHA_A))).toThrow()
    expect(ctx.store.getUserById(ctx.bobId)?.account).toBe('bob')
    for (const unknownOwner of ['allow', 'deny'] as const) {
      const h = guardHarness(ctx, { config: { unknownOwner } })
      try {
        const denied = await h.call(execOf('read', { file_path: aliceImage }, 's-bob'))
        expect(denied, unknownOwner).toEqual({ result: { kind: 'deny', reason: READ_DENY_REASON('read') }, nextCalled: false })
        expect(h.audits.at(-1), unknownOwner).toMatchObject({ reason: 'lookup-failed', decision: 'deny', objectId: idOf(SHA_A) })
        expect(h.audits.at(-1), unknownOwner).not.toMatchObject({ reason: 'unknown-owner' })
        const termDenied = await h.call(execOf('bash', { command: `cat ${aliceImage}` }, 's-bob'))
        expect(termDenied, unknownOwner).toEqual({ result: { kind: 'deny', reason: TERMINAL_DENY_REASON('bash') }, nextCalled: false })
        expect(h.audits.at(-1), unknownOwner).toMatchObject({ reason: 'lookup-failed', decision: 'deny', tool: 'bash' })
      } finally {
        h.dispose()
      }
    }
  })

  it('m-4:bash/pwsh workdir 与 terminal_open cwd 进库(含本人对象/目录/~/形态)一律拒绝', async () => {
    const aliceImage = writeObject(ctx, SHA_A, 'image')
    own(ctx, SHA_A, 'alice', 'image')
    const h = guardHarness(ctx)
    try {
      const storeDir = join(ctx.storeRoot, 'objects')
      for (const [tool, args] of [
        ['bash', { command: 'ls', workdir: storeDir }],
        ['pwsh', { command: 'ls', workdir: storeDir }],
        ['bash', { command: 'ls', workdir: join(ctx.storeRoot, 'objects', SHA_A.slice(0, 2), SHA_A) }],
        ['terminal_open', { cwd: storeDir }],
        ['terminal_open', { cwd: ctx.storeRoot }],
      ] as const) {
        for (const account of ['s-bob', 's-alice']) {
          const denied = await h.call(execOf(tool, args, account))
          expect(denied.result, `${tool} ${account}`).toMatchObject({ kind: 'deny' })
          expect(h.audits.at(-1)).toMatchObject({ cwdTarget: true, decision: 'deny', tool })
        }
      }
      // B-2a:workdir 不展开 ~,字面相对解析到非库路径放行(非上游语义的旧断言已修正)
      expect(await h.call(execOf('bash', { command: 'ls', workdir: '~/data/attachments/v1' }, 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
      // 正常 workdir 放行;相对命令按 workdir 解析
      expect(await h.call(execOf('bash', { command: 'ls', workdir: ctx.bobRoot }, 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
      const rel = relative(ctx.bobRoot, aliceImage)
      const relDenied = await h.call(execOf('bash', { command: `cat ${rel}`, workdir: ctx.bobRoot }, 's-bob'))
      expect(relDenied.result).toMatchObject({ kind: 'deny' })
      expect(h.audits.at(-1)).toMatchObject({ reason: 'other-account', objectId: idOf(SHA_A) })
      // 相对 workdir 解析后进库
      const relWorkdir = relative(ctx.bobRoot, ctx.storeRoot)
      const relWorkdirDenied = await h.call(execOf('bash', { command: 'ls', workdir: relWorkdir }, 's-bob'))
      expect(relWorkdirDenied.result).toMatchObject({ kind: 'deny' })
      expect(h.audits.at(-1)).toMatchObject({ cwdTarget: true })
      // terminal_open 正常 cwd 放行;无命令无 cwd 跳过
      expect(await h.call(execOf('terminal_open', { cwd: ctx.bobRoot }, 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
      expect(await h.call(execOf('terminal_send', { text: 'ls' }, 's-bob'))).toEqual({ result: { kind: 'allow' }, nextCalled: true })
    } finally {
      h.dispose()
    }
  })

  it('m-5:本人 files/<2>/<64> 目录读取拒绝并审计 unresolvable(带 objectId),文案中性', async () => {
    writeObject(ctx, SHA_A, 'image')
    own(ctx, SHA_A, 'alice', 'image')
    const dirPath = join(ctx.storeRoot, 'files', SHA_A.slice(0, 2), SHA_A)
    mkdirSync(dirPath, { recursive: true })
    const h = guardHarness(ctx)
    try {
      for (const session of ['s-alice', 's-bob']) {
        const denied = await h.call(execOf('read', { file_path: dirPath }, session))
        expect(denied).toEqual({ result: { kind: 'deny', reason: READ_DENY_REASON('read') }, nextCalled: false })
        expect(h.audits.at(-1)).toMatchObject({ reason: 'unresolvable', objectId: idOf(SHA_A), decision: 'deny' })
        expect(String(denied.result)).not.toContain('alice')
      }
      const termDenied = await h.call(execOf('bash', { command: `ls ${dirPath}` }, 's-alice'))
      expect(termDenied.result).toMatchObject({ kind: 'deny' })
      expect(h.audits.at(-1)).toMatchObject({ reason: 'unresolvable', objectId: idOf(SHA_A), tool: 'bash' })
    } finally {
      h.dispose()
    }
  })

  it('m-10:非 admin 访问库内本人对象一律拒绝 attachment-store(workspaceFiles 五方法 + officeKit.render);admin 放行并审计', () => {
    const bobOwn = writeObject(ctx, SHA_B, 'image')
    own(ctx, SHA_B, 'bob', 'image')
    const bobWs = join(ctx.bobRoot, 'ws')
    mkdirSync(bobWs, { recursive: true })
    const calls: unknown[][] = []
    const workspaceFiles: WorkspaceFilesFace = {
      read(...args: unknown[]) { calls.push(['read', ...args]); return 'ok' },
      readBytes(...args: unknown[]) { calls.push(['readBytes', ...args]); return Buffer.from('ok') },
      stat(...args: unknown[]) { calls.push(['stat', ...args]); return { size: 1 } },
      list(...args: unknown[]) { calls.push(['list', ...args]); return [] },
      changes(...args: unknown[]) { calls.push(['changes', ...args]); return [] },
    }
    const officeKit: OfficeKitFace = {
      render(...args: unknown[]) { calls.push(['render', ...args]); return Buffer.from('pdf') },
    }
    const audits: AuditRecord[] = []
    const deps = makeDeps(ctx, {
      tenantRoot: ctx.tenantRoot,
      workspaceRootsOfOwner: userId => (userId === ctx.bobId ? [bobWs] : []),
      workspaceFiles,
      officeKit,
    })
    const wraps = installAttachmentServiceWraps(deps, (record) => { audits.push(record) })
    const bobCtx = { ctx: { invocation: { peer: { principal: { kind: 'eterna-user', userId: ctx.bobId } } } } }
    const adminCtx = { ctx: { invocation: { peer: { principal: { kind: 'eterna-user', userId: ctx.adminId } } } } }
    const denyOf = (run: () => unknown): AuditRecord => {
      try {
        run()
      } catch (error) {
        expect(error).toMatchObject({ name: 'RemoteError', code: 'tenant/denied' })
        return audits.at(-1) as AuditRecord
      }
      throw new Error('expected throw')
    }
    try {
      const scope = { workspaceRoot: bobWs }
      for (const method of ['read', 'readBytes', 'stat', 'list', 'changes'] as const) {
        expect(denyOf(() => workspaceFiles[method]?.call(bobCtx, scope, bobOwn))).toMatchObject({
          surface: 'host',
          tool: `workspaceFiles.${method}`,
          decision: 'deny',
          account: 'bob',
          reason: 'attachment-store',
          objectId: idOf(SHA_B),
          ownerAccounts: ['bob'],
          path: bobOwn,
        })
        expect(workspaceFiles[method]?.call(adminCtx, scope, bobOwn)).toBeDefined()
        expect(audits.at(-1)).toMatchObject({
          surface: 'host',
          tool: `workspaceFiles.${method}`,
          decision: 'allow',
          admin: true,
          account: 'admin',
          objectId: idOf(SHA_B),
        })
      }
      expect(denyOf(() => officeKit.render?.call(bobCtx, scope, bobOwn))).toMatchObject({
        surface: 'host',
        tool: 'officeKit.render',
        decision: 'deny',
        account: 'bob',
        reason: 'attachment-store',
        objectId: idOf(SHA_B),
        ownerAccounts: ['bob'],
        path: bobOwn,
      })
      expect(officeKit.render?.call(adminCtx, scope, bobOwn)).toEqual(Buffer.from('pdf'))
      expect(audits.at(-1)).toMatchObject({
        surface: 'host', tool: 'officeKit.render', decision: 'allow', admin: true, account: 'admin', objectId: idOf(SHA_B),
      })
      expect(calls.length).toBeGreaterThan(0)
    } finally {
      wraps.dispose()
    }
  })

  it('M-1:createAttachmentWrapManager 按原始实例跟踪,实例变更先 dispose 旧包装再包装新实例', () => {
    const makeSvc = () => ({
      fileHostPath: (refRaw: unknown): string => {
        const ref = refRaw as { attachmentId?: string }
        return `/orig/${ref.attachmentId ?? ''}`
      },
      imageHostPath: (refRaw: unknown): string => {
        const ref = refRaw as { attachmentId?: string }
        return `/img/${ref.attachmentId ?? ''}`
      },
    })
    const svc1 = makeSvc()
    const orig1 = svc1.fileHostPath
    const svc2 = makeSvc()
    const orig2 = svc2.fileHostPath
    const deps1 = makeDeps(ctx, { currentSessionId: () => 's-bob', attachments: svc1 })
    const deps2 = makeDeps(ctx, { currentSessionId: () => 's-bob', attachments: svc2 })
    const manager = createAttachmentWrapManager(['attachments'])
    const infos: string[] = []
    const logger = { warn: () => {}, error: () => {}, info: (msg: string) => { infos.push(msg) } }
    const first = manager.sync(deps1, () => {}, logger)
    expect(first).toMatchObject({ changed: true, disposedOld: false, wrappedInstances: ['attachments'] })
    expect(first.wrapped).toContain('attachments.fileHostPath')
    expect(svc1.fileHostPath).not.toBe(orig1)
    expect(infos.some(line => line.includes('attachments'))).toBe(true)
    // 同一实例重复 sync 跳过
    const same = manager.sync(deps1, () => {}, logger)
    expect(same).toMatchObject({ changed: false, wrapped: [], wrappedInstances: [] })
    expect(svc1.fileHostPath).not.toBe(orig1)
    // 实例变更:旧实例恢复原方法,新实例被包装
    const second = manager.sync(deps2, () => {}, logger)
    expect(second).toMatchObject({ changed: true, disposedOld: true, wrappedInstances: ['attachments'] })
    expect(svc1.fileHostPath).toBe(orig1)
    expect(svc2.fileHostPath).not.toBe(orig2)
    expect(manager.instances().get('attachments')).toBe(svc2)
    // 服务变为 undefined:旧包装释放
    const removed = manager.sync(makeDeps(ctx), () => {}, logger)
    expect(removed).toMatchObject({ changed: true, disposedOld: true })
    expect(svc2.fileHostPath).toBe(orig2)
    // 重新装配后 dispose 恢复
    manager.sync(deps2, () => {}, logger)
    manager.dispose()
    expect(svc2.fileHostPath).toBe(orig2)
    expect(manager.instances().size).toBe(0)
  })

  it('S5(c):Cordis Service provider dispose/重挂两次 + 手动 manager.sync,服务代理下包装与还原正确(插件级 reload 见 plugin-inject.spec.ts)', async () => {
    class ReloadAttachments extends Service {
      constructor(ctx: Context) { super(ctx, 'attachments') }
      fileHostPath(refRaw: unknown): string {
        const ref = refRaw as { attachmentId?: string }
        return `/orig/${ref.attachmentId ?? ''}`
      }
      imageHostPath(refRaw: unknown): string {
        const ref = refRaw as { attachmentId?: string }
        return `/img/${ref.attachmentId ?? ''}`
      }
    }
    const root = new Context()
    const manager = createAttachmentWrapManager(['attachments'])
    const origs: Array<() => unknown> = []
    const mountProvider = (): ReturnType<Context['plugin']> => root.plugin({
      name: 's5c-attachments-provider',
      apply(pluginCtx: Context) { new ReloadAttachments(pluginCtx) },
    })
    const syncCurrent = (): ReturnType<typeof manager.sync> => {
      const proxy = root.reflect.get('attachments', false) as unknown
      return manager.sync(makeDeps(ctx, { attachments: proxy as AttachmentIsolationDeps['attachments'] }), () => {})
    }
    try {
      // 第一次 apply
      const fiber1 = mountProvider()
      await fiber1.await()
      const proxy1 = root.reflect.get('attachments', false) as unknown as { fileHostPath: (ref: unknown) => unknown }
      const raw1 = Reflect.get(proxy1, Symbol.for('cordis.original')) as unknown as Record<string, unknown>
      const orig1 = raw1.fileHostPath as () => unknown
      origs.push(orig1)
      const first = syncCurrent()
      expect(first.wrappedInstances).toEqual(['attachments'])
      expect(raw1.fileHostPath).not.toBe(orig1)
      expect(proxy1.fileHostPath({ attachmentId: idOf(SHA_A) })).toBe(`/orig/${idOf(SHA_A)}`)
      // reload:旧 fiber dispose → 重新 apply 得到新实例
      await fiber1.dispose()
      // 旧实例包装在 manager.dispose/sync 前仍在,reload 由 manager 观察到新实例后释放
      expect(raw1.fileHostPath).not.toBe(orig1)
      const fiber2 = mountProvider()
      await fiber2.await()
      const proxy2 = root.reflect.get('attachments', false) as unknown as { fileHostPath: (ref: unknown) => unknown }
      const raw2 = Reflect.get(proxy2, Symbol.for('cordis.original')) as unknown as Record<string, unknown>
      const orig2 = raw2.fileHostPath as () => unknown
      expect(raw2).not.toBe(raw1)
      const second = syncCurrent()
      expect(second).toMatchObject({ changed: true, disposedOld: true, wrappedInstances: ['attachments'] })
      expect(raw1.fileHostPath).toBe(orig1)
      expect(raw2.fileHostPath).not.toBe(orig2)
      expect(proxy2.fileHostPath({ attachmentId: idOf(SHA_B) })).toBe(`/orig/${idOf(SHA_B)}`)
      // dispose 后再次 sync(重新 apply 等价):可再次包装
      manager.dispose()
      expect(raw2.fileHostPath).toBe(orig2)
      const third = syncCurrent()
      expect(third.wrappedInstances).toEqual(['attachments'])
      expect(raw2.fileHostPath).not.toBe(orig2)
      manager.dispose()
      expect(raw2.fileHostPath).toBe(orig2)
      // 同一实例再 sync 跳过(不会叠加多层包装)
      const fourth = syncCurrent()
      expect(fourth.changed).toBe(true)
      const fifth = syncCurrent()
      expect(fifth).toMatchObject({ changed: false, wrapped: [] })
      manager.dispose()
      expect(raw2.fileHostPath).toBe(orig2)
      await fiber2.dispose()
    } finally {
      manager.dispose()
    }
  })

  it('M-2:createSessionScopeManager 包装 sessionController.prompt/commands.execute/subagents.prompt 并记录归属(含实例替换)', async () => {
    ctx.store.recordSession('s-cmd', ctx.aliceId, null)
    ctx.store.recordSession('s-child', ctx.aliceId, null)
    const seen: Record<string, string | undefined> = {}
    let inlineSave: (() => void) | undefined
    const makeServices = () => ({
      sessionController: {
        prompt: async (request: unknown) => {
          seen.prompt = activePromptSession()
          void request
          return 'ok'
        },
      },
      commands: {
        execute: async (agent: unknown, line: string) => {
          seen.execute = activePromptSession()
          void agent
          void line
          inlineSave?.()
          await Promise.resolve()
          // 异步回调内 ALS 仍有效
          seen.executeAfterAwait = activePromptSession()
          return 'cmd-ok'
        },
      },
      subagents: {
        prompt: async (request: unknown) => {
          seen.subagents = activePromptSession()
          void request
          return 'sub-ok'
        },
      },
    })
    const svc1 = makeServices()
    const origExec1 = svc1.commands.execute
    const storeSvc = {
      saveFile(input: unknown) {
        void input
        return { attachmentId: idOf(SHA_A), name: 'cmd.png' }
      },
    }
    const deps = makeDeps(ctx, { attachments: storeSvc, currentSessionId: () => undefined })
    const wrapManager = createAttachmentWrapManager(['attachments'])
    const scopeManager = createSessionScopeManager()
    const warns: string[] = []
    const logger = { warn: (msg: string) => { warns.push(msg) }, error: () => {} }
    try {
      wrapManager.sync(deps, () => {}, logger)
      const sync1 = scopeManager.sync(svc1, logger)
      expect(sync1.wrapped).toEqual(expect.arrayContaining([
        'sessionController.prompt', 'commands.execute', 'subagents.prompt',
      ]))
      expect(await svc1.sessionController.prompt({ sessionId: 's-alice' })).toBe('ok')
      expect(seen.prompt).toBe('s-alice')
      expect(await svc1.commands.execute({ session: { id: 's-cmd' } }, 'run')).toBe('cmd-ok')
      expect(seen.execute).toBe('s-cmd')
      expect(seen.executeAfterAwait).toBe('s-cmd')
      expect(await svc1.subagents.prompt({ childSessionId: 's-child' })).toBe('sub-ok')
      expect(seen.subagents).toBe('s-child')
      expect(activePromptSession()).toBeUndefined()
      // 内嵌 base64 saveFile 归属命令会话
      inlineSave = () => { storeSvc.saveFile({}) }
      await svc1.commands.execute({ session: { id: 's-cmd' } }, 'run')
      expect(ctx.store.attachmentOwners(idOf(SHA_A))).toEqual(['alice'])

      // 无会话 id 时直通不包作用域
      const noSession = {
        execute: async () => activePromptSession(),
      }
      const directScope = installSessionScopes(noSession, [{ method: 'execute', sessionIdOf: () => undefined }])
      expect(await noSession.execute()).toBeUndefined()
      directScope?.dispose()

      // 实例替换:旧实例恢复原方法,新实例重新包装
      const svc2 = makeServices()
      const origExec2 = svc2.commands.execute
      const sync2 = scopeManager.sync(svc2, logger)
      expect(sync2.disposedOld).toBe(true)
      expect(svc1.commands.execute).toBe(origExec1)
      expect(svc2.commands.execute).not.toBe(origExec2)
      seen.execute = undefined
      await svc2.commands.execute({ sessionId: 's-cmd' }, 'run')
      expect(seen.execute).toBe('s-cmd')
      // 缺方法告警
      scopeManager.sync({ subagents: {} }, logger)
      expect(warns.some(line => line.includes('subagents.prompt'))).toBe(true)
    } finally {
      scopeManager.dispose()
      wrapManager.dispose()
    }
    expect(svc1.commands.execute).toBe(origExec1)
  })
})

function resolveFrom(cwd: string, raw: string): string {
  // 测试内替身与 guard 一致:相对路径按 cwd 解析
  return raw.startsWith('/') ? raw : join(cwd, raw)
}
