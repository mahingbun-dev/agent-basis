/**
 * 第三轮复核真实上游回归(不用手写 resolve / 假 upstream):
 * - B-1a: WorkspaceFiles.readBytes(baseFile) 反斜杠相对路径(真实 relativePath/locateFile)
 * - B-1b/B-1c/M-4/m-9: symlink + `..` 物理语义(read/readBytes/stat/list/changes 与 read 工具)
 * - B-2a/M-6: 字面 `~` / `$HOME` 符号链接(read/read_image/grep/glob/workdir/终端引号与转义)
 * - M-1: 续行断点(绝对/`$DSH_HOME`/`~/`/双引号内)
 *
 * 布局模拟生产 Docker:HOME=/root-style 独立目录,DSH_HOME=<dir>/data,
 * store=<data>/attachments/v1,tenantRoot=<data>/workspaces。
 */
import { spawnSync } from 'node:child_process'
import {
  mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import { buildGlobCommand, buildGrepCommand, resolveRgPath } from '@deepseek-ai/dsh-tool-fs-search'
import { validatedUserRoot } from '../src/account-root.ts'
import {
  DEFAULT_ATTACHMENT_ISOLATION_CONFIG,
  installAttachmentIsolation,
  installAttachmentServiceWraps,
  type AttachmentIsolationConfig,
  type AttachmentIsolationDeps,
  type AttachmentToolExec,
  type AttachmentPreExecListener,
  type WorkspaceFilesFace,
} from '../src/attachment-guard.ts'
import {
  READ_DENY_REASON,
  TERMINAL_DENY_REASON,
  extractTerminalPaths,
} from '../src/attachment-isolation.ts'
import { UserStore } from '../src/store.ts'

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const idOf = (sha: string): string => `sha256:${sha}`
const SECRET_STORE = 'STORE-SECRET-ALICE'
const SECRET_ALICE = 'ALICE-SECRET-TEXT'

type AuditRecord = Record<string, unknown>

interface RealCtx {
  dir: string
  dshHome: string
  homeRoot: string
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
  roots: { store: string; cache: string }
  objectA: string
  objectB: string
  aliceSecret: string
  outsideFile: string
}

function cfg(partial: Partial<AttachmentIsolationConfig> = {}): AttachmentIsolationConfig {
  return { ...DEFAULT_ATTACHMENT_ISOLATION_CONFIG, ...partial }
}

function execOf(name: string, args: unknown, sessionId?: string): AttachmentToolExec {
  return sessionId === undefined
    ? { name, arguments: args }
    : { name, arguments: args, agent: { session: { id: sessionId } } }
}

function makeDeps(ctx: RealCtx, overrides: Partial<AttachmentIsolationDeps> = {}): AttachmentIsolationDeps {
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
    env: { DSH_HOME: ctx.dshHome, HOME: ctx.homeRoot },
    config: cfg(),
    logger: { warn: () => {}, error: () => {} },
    accountRootOf: account => validatedUserRoot(ctx.tenantRoot, account),
    tenantRoot: ctx.tenantRoot,
    ...overrides,
  }
}

interface RealWorkspaceFiles {
  root: Context
  fs: LocalFileSystem
  wf: WorkspaceFiles
  dispose: () => Promise<void>
}

function createRealWorkspaceFiles(cwd: string): RealWorkspaceFiles & { fs: LocalFileSystem } {
  const root = new Context()
  const fs = new LocalFileSystem(root, { cwd, diffBasisMaxBytes: 1024 * 1024 })
  const wf = new WorkspaceFiles(root, WorkspaceFiles.Config({
    maxBytes: 2 * 1024 * 1024,
    maxFileBytes: 32 * 1024 * 1024,
    maxLines: 5000,
    maxEntries: 2000,
    search: { maxResults: 512, maxEntries: 100000, graceMs: 3000, timeoutMs: 30000, stderrMaxBytes: 65536 },
  }))
  return {
    root,
    fs,
    wf,
    dispose: async () => { await root.fiber.dispose() },
  }
}

function receiverFor<T extends object>(service: T, root: Context, userId: number): T {
  const ext = root.extend({
    invocation: { peer: { principal: { kind: 'eterna-user', userId } } },
  })
  const recv = Object.create(service) as T
  Object.defineProperty(recv, 'ctx', { value: ext, enumerable: false })
  return recv
}

async function expectDenied(run: () => unknown, audits: AuditRecord[]): Promise<AuditRecord> {
  try {
    const value = run()
    if (value !== null && typeof (value as { then?: unknown }).then === 'function') {
      await value
    }
  } catch (error) {
    expect(error).toMatchObject({ name: 'RemoteError', code: 'tenant/denied' })
    return audits.at(-1) as AuditRecord
  }
  throw new Error('expected throw')
}

async function nextFrame(frames: AsyncIterable<unknown>): Promise<unknown> {
  const iterator = frames[Symbol.asyncIterator]()
  const result = await iterator.next()
  await iterator.return?.()
  return result.value
}

describe('第三轮复核真实上游回归', () => {
  let ctx: RealCtx
  let oldHome: string | undefined
  let oldDshHome: string | undefined

  beforeEach(() => {
    oldHome = process.env.HOME
    oldDshHome = process.env.DSH_HOME
    const dir = mkdtempSync(join(tmpdir(), 'eterna-upstream-reg-'))
    const dshHome = join(dir, 'data')
    const homeRoot = join(dir, 'root-home')
    const storeRoot = join(dshHome, 'attachments', 'v1')
    const cacheRoot = join(dshHome, 'cache', 'attachments')
    const tenantRoot = join(dshHome, 'workspaces')
    const aliceRoot = join(tenantRoot, 'alice')
    const bobRoot = join(tenantRoot, 'bob')
    const adminRoot = join(tenantRoot, 'admin')
    for (const path of [
      join(storeRoot, 'objects', SHA_A.slice(0, 2)),
      join(storeRoot, 'objects', SHA_B.slice(0, 2)),
      join(storeRoot, 'file-objects'),
      join(storeRoot, 'files'),
      join(cacheRoot, 'request-images'),
      aliceRoot, bobRoot, adminRoot, homeRoot,
    ]) {
      mkdirSync(path, { recursive: true })
    }
    const objectA = join(storeRoot, 'objects', SHA_A.slice(0, 2), SHA_A)
    const objectB = join(storeRoot, 'objects', SHA_B.slice(0, 2), SHA_B)
    writeFileSync(objectA, SECRET_STORE)
    writeFileSync(objectB, `store-secret-${SHA_B}`)
    const aliceSecret = join(aliceRoot, 'secret.txt')
    writeFileSync(aliceSecret, SECRET_ALICE)
    const outsideFile = join(dir, 'outside.txt')
    writeFileSync(outsideFile, 'OUTSIDE-SECRET')

    const dbPath = join(dir, 'users.db')
    const store = new UserStore(dbPath)
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' })
    const admin = store.createUserWithSuffix({ account: 'admin', password: 'password8', role: 'admin' })
    store.recordSession('s-alice', alice.user.id, null)
    store.recordSession('s-bob', bob.user.id, null)
    store.recordSession('s-admin', admin.user.id, null)
    store.recordAttachmentOwner({
      attachmentId: idOf(SHA_A),
      kind: 'image',
      account: 'alice',
      sessionId: null,
      name: null,
    })
    store.recordAttachmentOwner({
      attachmentId: idOf(SHA_B),
      kind: 'image',
      account: 'alice',
      sessionId: null,
      name: null,
    })
    ctx = {
      dir, dshHome, homeRoot, storeRoot, cacheRoot, tenantRoot,
      aliceRoot, bobRoot, adminRoot, dbPath, store,
      aliceId: alice.user.id, bobId: bob.user.id, adminId: admin.user.id,
      roots: { store: storeRoot, cache: cacheRoot },
      objectA, objectB, aliceSecret, outsideFile,
    }
    process.env.HOME = homeRoot
    process.env.DSH_HOME = dshHome
  })

  afterEach(() => {
    ctx.store.close()
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    if (oldDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldDshHome
    rmSync(ctx.dir, { recursive: true, force: true })
  })

  it('B-1a:真实 readBytes(baseFile) 反斜杠相对路径读取库对象，包装按上游语义拒绝并审计', async () => {
    writeFileSync(join(ctx.bobRoot, 'README.md'), 'bob readme')
    symlinkSync('../../attachments/v1', join(ctx.bobRoot, 'linkStore'))
    const { root, wf, dispose } = createRealWorkspaceFiles(ctx.bobRoot)
    const scope: Parameters<WorkspaceFiles['read']>[0] = {
      sessionId: 's-bob' as Parameters<WorkspaceFiles['read']>[0]['sessionId'],
      workspaceRoot: ctx.bobRoot,
    }
    const backslashPath = '..\\..\\attachments\\v1\\objects\\' + SHA_A.slice(0, 2) + '\\' + SHA_A
    const controller = new AbortController()
    try {
      // 真实上游 relativePath 把反斜杠替换为 / 后按 baseFile 目录解析,读到库内对象
      const raw = await wf.readBytes(scope, backslashPath, { baseFile: 'README.md' }, controller.signal)
      expect(Buffer.from(raw.data).toString('utf8')).toBe(SECRET_STORE)

      const audits: AuditRecord[] = []
      const deps = makeDeps(ctx, { workspaceFiles: wf as unknown as WorkspaceFilesFace })
      const wraps = installAttachmentServiceWraps(deps, (record) => { audits.push(record) })
      try {
        const bob = receiverFor(wf, root, ctx.bobId)
        const audit = await expectDenied(
          () => bob.readBytes(scope, backslashPath, { baseFile: 'README.md' }, controller.signal),
          audits,
        )
        expect(audit).toMatchObject({
          account: 'bob',
          surface: 'host',
          tool: 'workspaceFiles.readBytes',
          decision: 'deny',
          reason: 'attachment-store',
          objectId: idOf(SHA_A),
          ownerAccounts: ['alice'],
        })
      } finally {
        wraps.dispose()
      }
      // dispose 后恢复真实上游方法
      const after = await wf.readBytes(scope, backslashPath, { baseFile: 'README.md' }, controller.signal)
      expect(Buffer.from(after.data).toString('utf8')).toBe(SECRET_STORE)
    } finally {
      await dispose()
    }
  })

  it('B-1b/M-4/m-9:真实 WorkspaceFiles symlink+.. 的 read/readBytes/stat/list/changes 物理语义均被包装拦截', async () => {
    writeFileSync(join(ctx.bobRoot, 'README.md'), 'bob readme')
    symlinkSync('/', join(ctx.bobRoot, 'linkRoot'))
    symlinkSync('../alice', join(ctx.bobRoot, 'linkAlice'))
    symlinkSync('../../attachments/v1', join(ctx.bobRoot, 'linkStore'))
    symlinkSync('../alice', join(ctx.adminRoot, 'linkAlice'))
    symlinkSync('../../attachments/v1', join(ctx.adminRoot, 'linkStore'))
    const { root, wf, dispose } = createRealWorkspaceFiles(ctx.bobRoot)
    const scope: Parameters<WorkspaceFiles['read']>[0] = {
      sessionId: 's-bob' as Parameters<WorkspaceFiles['read']>[0]['sessionId'],
      workspaceRoot: ctx.bobRoot,
    }
    const adminScope: Parameters<WorkspaceFiles['read']>[0] = {
      sessionId: 's-admin' as Parameters<WorkspaceFiles['read']>[0]['sessionId'],
      workspaceRoot: ctx.adminRoot,
    }
    const controller = new AbortController()
    try {
      // 真实上游物理语义:linkRoot/../etc/hosts 与 linkAlice/../alice/secret.txt
      const hostsTarget = await root.fs.resolve('linkRoot/../etc/hosts', { cwd: ctx.bobRoot })
      expect((root.fs as LocalFileSystem).processPath(hostsTarget)).toMatch(/\/etc\/hosts$/)
      const aliceRaw = await wf.read(scope, 'linkAlice/../alice/secret.txt', {}, controller.signal)
      expect(aliceRaw.text).toBe(SECRET_ALICE)
      const storeTarget = await root.fs.resolve(`linkStore/../v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`, { cwd: ctx.bobRoot })
      expect((root.fs as LocalFileSystem).processPath(storeTarget))
        .toBe(realpathSync(ctx.objectA))
      const rawBytes = await wf.readBytes(scope, `linkStore/../v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`, {}, controller.signal)
      expect(Buffer.from(rawBytes.data).toString('utf8')).toBe(SECRET_STORE)

      // list 真实语义:linkStore 可列出附件库目录、linkAlice 可列 alice 工作区、linkRoot 可列 /
      const rawList = await wf.list(scope, 'linkStore', controller.signal)
      expect(rawList.entries.length).toBeGreaterThan(0)
      const rawRootList = await wf.list(scope, 'linkRoot', controller.signal)
      expect(rawRootList.entries.length).toBeGreaterThan(0)

      // changes 真实语义:对 linkStore 下文件建 watch 并收到 ready
      const watch = new AbortController()
      try {
        const frame = await nextFrame(
          wf.changes(scope, `linkStore/../v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`, watch.signal),
        )
        expect(frame).toEqual({ kind: 'ready' })
      } finally {
        watch.abort()
      }

      const audits: AuditRecord[] = []
      const deps = makeDeps(ctx, { workspaceFiles: wf as unknown as WorkspaceFilesFace })
      const wraps = installAttachmentServiceWraps(deps, (record) => { audits.push(record) })
      try {
        const bob = receiverFor(wf, root, ctx.bobId)
        const storeRel = `linkStore/../v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`
        // read:越租户与库内均拒绝
        expect(await expectDenied(
          () => bob.read(scope, 'linkAlice/../alice/secret.txt', {}, controller.signal),
          audits,
        )).toMatchObject({
          tool: 'workspaceFiles.read', reason: 'outside-tenant', path: 'linkAlice/../alice/secret.txt',
        })
        expect(await expectDenied(
          () => bob.read(scope, 'linkRoot/../etc/hosts', {}, controller.signal),
          audits,
        )).toMatchObject({ tool: 'workspaceFiles.read', reason: 'outside-tenant', path: 'linkRoot/../etc/hosts' })
        expect(await expectDenied(
          () => bob.read(scope, storeRel, {}, controller.signal),
          audits,
        )).toMatchObject({
          tool: 'workspaceFiles.read', reason: 'attachment-store', path: storeRel,
          objectId: idOf(SHA_A), ownerAccounts: ['alice'],
        })
        // readBytes:直接路径与 baseFile 指向外部/库内
        expect(await expectDenied(
          () => bob.readBytes(scope, storeRel, {}, controller.signal),
          audits,
        )).toMatchObject({
          tool: 'workspaceFiles.readBytes', reason: 'attachment-store', path: storeRel, objectId: idOf(SHA_A),
        })
        expect(await expectDenied(
          () => bob.readBytes(scope, 'secret.txt', { baseFile: 'linkAlice/../alice/secret.txt' }, controller.signal),
          audits,
        )).toMatchObject({ tool: 'workspaceFiles.readBytes', reason: 'outside-tenant' })
        expect(await expectDenied(
          () => bob.readBytes(scope, SHA_B, { baseFile: storeRel }, controller.signal),
          audits,
        )).toMatchObject({
          tool: 'workspaceFiles.readBytes', reason: 'attachment-store',
          path: storeRel, objectId: idOf(SHA_A),
        })
        // baseFile 在普通工作区、反斜杠相对路径落到另一库对象:按物理目标拦截
        const escapeRel = `..\\..\\attachments\\v1\\objects\\${SHA_B.slice(0, 2)}\\${SHA_B}`
        expect(await expectDenied(
          () => bob.readBytes(scope, escapeRel, { baseFile: 'README.md' }, controller.signal),
          audits,
        )).toMatchObject({
          tool: 'workspaceFiles.readBytes', reason: 'attachment-store', objectId: idOf(SHA_B),
        })
        // stat
        expect(await expectDenied(
          () => bob.stat(scope, 'linkRoot/../etc/hosts', controller.signal),
          audits,
        )).toMatchObject({ tool: 'workspaceFiles.stat', reason: 'outside-tenant' })
        expect(await expectDenied(
          () => bob.stat(scope, storeRel, controller.signal),
          audits,
        )).toMatchObject({ tool: 'workspaceFiles.stat', reason: 'attachment-store', objectId: idOf(SHA_A) })
        // list(M-4)
        expect(await expectDenied(
          () => bob.list(scope, 'linkStore', controller.signal),
          audits,
        )).toMatchObject({ tool: 'workspaceFiles.list', reason: 'attachment-store', path: 'linkStore' })
        expect(await expectDenied(
          () => bob.list(scope, 'linkAlice', controller.signal),
          audits,
        )).toMatchObject({ tool: 'workspaceFiles.list', reason: 'outside-tenant', path: 'linkAlice' })
        expect(await expectDenied(
          () => bob.list(scope, 'linkRoot', controller.signal),
          audits,
        )).toMatchObject({ tool: 'workspaceFiles.list', reason: 'outside-tenant', path: 'linkRoot' })
        // changes(m-9):包装调用同步/异步拒绝并审计
        expect(await expectDenied(
          () => bob.changes(scope, storeRel, controller.signal),
          audits,
        )).toMatchObject({
          tool: 'workspaceFiles.changes', reason: 'attachment-store', path: storeRel, objectId: idOf(SHA_A),
        })
        expect(await expectDenied(
          () => bob.changes(scope, 'linkAlice/../alice/secret.txt', controller.signal),
          audits,
        )).toMatchObject({ tool: 'workspaceFiles.changes', reason: 'outside-tenant' })

        // 本人工作区内文件放行(不审计)
        const before = audits.length
        const ok = await bob.read(scope, 'README.md', {}, controller.signal)
        expect(ok.text).toBe('bob readme')
        expect(audits).toHaveLength(before)

        // admin:真实 wf 每次调用写 allow+admin 审计
        const adminReceiver = receiverFor(wf, root, ctx.adminId)
        const adminRead = await adminReceiver.read(adminScope, storeRel, {}, controller.signal)
        expect(adminRead.text).toBe(SECRET_STORE)
        expect(audits.at(-1)).toMatchObject({
          account: 'admin', surface: 'host', tool: 'workspaceFiles.read', decision: 'allow', admin: true,
          path: storeRel, objectId: idOf(SHA_A),
        })
        await adminReceiver.list(adminScope, 'linkAlice', controller.signal)
        expect(audits.at(-1)).toMatchObject({
          account: 'admin', tool: 'workspaceFiles.list', decision: 'allow', admin: true, path: 'linkAlice',
        })
      } finally {
        wraps.dispose()
      }
    } finally {
      await dispose()
    }
  })

  it('B-1c:真实 fs.resolve 证明 read/read_image 的 symlink+.. 解析到库对象，守卫按物理解析拒绝', async () => {
    symlinkSync('/', join(ctx.bobRoot, 'linkRoot'))
    symlinkSync('../alice', join(ctx.bobRoot, 'linkAlice'))
    symlinkSync('../../attachments/v1', join(ctx.bobRoot, 'linkStore'))
    const { fs, dispose } = createRealWorkspaceFiles(ctx.bobRoot)
    const relPath = `linkStore/../v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`
    const absPath = `${ctx.bobRoot}/${relPath}`
    try {
      // 上游 LocalFileSystem.resolve 物理解析 = 库对象 realpath(词法折叠会落在 <bob>/v1/...)
      const target = await fs.resolve(relPath, { cwd: ctx.bobRoot })
      expect(fs.processPath(target)).toBe(realpathSync(ctx.objectA))
      const absTarget = await fs.resolve(absPath, { cwd: ctx.bobRoot })
      expect(fs.processPath(absTarget)).toBe(realpathSync(ctx.objectA))

      const audits: AuditRecord[] = []
      let listener: AttachmentPreExecListener | undefined
      const deps = makeDeps(ctx)
      const disposeGuard = installAttachmentIsolation(deps, (_event, fn) => {
        listener = fn
        return () => {}
      }, (record) => { audits.push(record) })
      const call = async (exec: AttachmentToolExec): Promise<unknown> => {
        if (listener === undefined) throw new Error('listener missing')
        return listener(exec, async () => ({ kind: 'allow' }))
      }
      try {
        for (const [tool, path] of [
          ['read', relPath],
          ['read', absPath],
          ['read_image', relPath],
          ['read_image', absPath],
        ] as const) {
          const result = await call(execOf(tool, { file_path: path }, 's-bob'))
          expect(result, `${tool} ${path}`).toEqual({ kind: 'deny', reason: READ_DENY_REASON(tool) })
          expect(audits.at(-1)).toMatchObject({
            account: 'bob', decision: 'deny', tool, path, reason: 'other-account',
            objectId: idOf(SHA_A), ownerAccounts: ['alice'],
          })
        }
        // 本人读取同一库对象按 own 放行(读工具侧;宿主 workspaceFiles 对本人库对象仍一律拒绝)
        const own = await call(execOf('read', { file_path: absPath }, 's-alice'))
        expect(own).toEqual({ kind: 'allow' })
      } finally {
        disposeGuard()
      }
    } finally {
      await dispose()
    }
  })

  it('B-2a/M-6:字面 ~/$HOME 符号链接在 read/read_image/grep/glob/workdir 与引号/转义下均不漏检', async () => {
    // 模拟 Docker 布局: HOME=root-home 与 DSH_HOME=data 分离;bob 工作区内建字面符号链接
    symlinkSync('../..', join(ctx.bobRoot, '$HOME'))
    symlinkSync('../..', join(ctx.bobRoot, '~'))
    // 额外: HOME 下 attachments 符号链接指向库(上游 read 展开 ~/ 时也会进库)
    symlinkSync(join(ctx.dshHome, 'attachments'), join(ctx.homeRoot, 'attachments'))
    const { fs, dispose } = createRealWorkspaceFiles(ctx.bobRoot)
    const ctrl = new AbortController()
    try {
      // 真实上游: $HOME 不展开,经 bob 工作区 $HOME 符号链接进入 data
      const dollarTarget = await fs.resolve(`$HOME/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`, { cwd: ctx.bobRoot })
      expect(fs.processPath(dollarTarget)).toBe(realpathSync(ctx.objectA))
      const tildeTarget = await fs.resolve(`~/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`, { cwd: ctx.bobRoot })
      expect(fs.processPath(tildeTarget)).toBe(realpathSync(ctx.objectA))

      // 真实打包 ripgrep: rg 不展开 ~ 与 $HOME,沿字面符号链接命中库对象
      const rg = await resolveRgPath()
      for (const literalPath of [
        `$HOME/attachments/v1/objects/${SHA_A.slice(0, 2)}`,
        `~/attachments/v1/objects/${SHA_A.slice(0, 2)}`,
      ]) {
        const grep = spawnSync(rg, buildGrepCommand({ pattern: '.', path: literalPath }), {
          cwd: ctx.bobRoot, encoding: 'utf8',
        })
        expect(grep.status, `grep ${literalPath}`).toBe(0)
        expect(grep.stdout).toContain(SECRET_STORE)
        const glob = spawnSync(rg, buildGlobCommand({ pattern: '*', path: literalPath }), {
          cwd: ctx.bobRoot, encoding: 'utf8',
        })
        expect(glob.status, `glob ${literalPath}`).toBe(0)
        expect(glob.stdout).toContain(SHA_A)
      }

      // 守卫:read/read_image $HOME 与 ~/、grep/glob 字面 ~ 与 $HOME、workdir/terminal_open
      const audits: AuditRecord[] = []
      let listener: AttachmentPreExecListener | undefined
      const deps = makeDeps(ctx)
      const disposeGuard = installAttachmentIsolation(deps, (_event, fn) => {
        listener = fn
        return () => {}
      }, (record) => { audits.push(record) })
      const call = async (exec: AttachmentToolExec): Promise<unknown> => {
        if (listener === undefined) throw new Error('listener missing')
        return listener(exec, async () => ({ kind: 'allow' }))
      }
      try {
        const literalDollar = `$HOME/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`
        const literalTilde = `~/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`
        for (const [tool, path] of [
          ['read', literalDollar],
          ['read_image', literalDollar],
          ['read', literalTilde],
          ['read_image', literalTilde],
          ['grep', literalTilde],
          ['grep', literalDollar],
          ['glob', literalTilde],
          ['glob', literalDollar],
        ] as const) {
          const args = tool === 'grep' ? { pattern: '.', path } : tool === 'glob' ? { pattern: '*', path } : { file_path: path }
          const result = await call(execOf(tool, args, 's-bob'))
          expect(result, `${tool} ${path}`).toMatchObject({ kind: 'deny' })
          expect(audits.at(-1), `${tool} ${path}`).toMatchObject({
            account: 'bob', decision: 'deny', tool, objectId: idOf(SHA_A), ownerAccounts: ['alice'],
          })
        }
        // 终端 workdir/cwd:字面 $HOME / ~ 解析进库
        for (const [tool, args] of [
          ['bash', { command: 'ls', workdir: '$HOME/attachments/v1/objects' }],
          ['pwsh', { command: 'ls', workdir: '~/attachments/v1/objects' }],
          ['terminal_open', { cwd: '$HOME/attachments/v1/objects' }],
          ['terminal_open', { cwd: '~/attachments/v1/objects' }],
        ] as const) {
          const result = await call(execOf(tool, args, 's-bob'))
          expect(result, `${tool} ${JSON.stringify(args)}`).toMatchObject({ kind: 'deny' })
          expect(audits.at(-1), `${tool} ${JSON.stringify(args)}`).toMatchObject({
            account: 'bob', decision: 'deny', tool, cwdTarget: true,
          })
        }
        // M-6:终端单引号/双引号转义/反斜杠转义内的字面 ~/$HOME 经符号链接命中库
        for (const command of [
          `cat '$HOME/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}'`,
          `cat '~/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}'`,
          `cat \\$HOME/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`,
          `cat \\~/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`,
          `cat "\\$HOME/attachments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}"`,
        ]) {
          const extracted = extractTerminalPaths(command, ctx.bobRoot, { DSH_HOME: ctx.dshHome, HOME: ctx.homeRoot }, ctx.roots)
          expect(extracted.length, command).toBeGreaterThan(0)
          const result = await call(execOf('bash', { command }, 's-bob'))
          expect(result, command).toMatchObject({ kind: 'deny' })
          expect(audits.at(-1), command).toMatchObject({
            account: 'bob', decision: 'deny', tool: 'bash', objectId: idOf(SHA_A), ownerAccounts: ['alice'],
          })
        }
      } finally {
        disposeGuard()
      }
    } finally {
      ctrl.abort()
      await dispose()
    }
  })

  it('M-1:续行断点(绝对/$DSH_HOME/~/双引号内)连接同一 token 并拒绝', async () => {
    const imagePath = ctx.objectA
    const cut = Math.min(imagePath.indexOf('/objects') + 4, imagePath.length - 1)
    const commands = [
      // 绝对路径在库根前缀处断行
      `cat ${imagePath.slice(0, cut)}\\\n${imagePath.slice(cut)}`,
      // $DSH_HOME 路径断行
      `cat $DSH_HOME/attach\\\nments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`,
      // ~/ 路径断行(本用例把 HOME 指向 DSH_HOME 父目录)
      `cat ~/data/attach\\\nments/v1/objects/${SHA_A.slice(0, 2)}/${SHA_A}`,
      // 双引号内断行
      `python3 -c "open('${imagePath.slice(0, cut)}\\\n${imagePath.slice(cut)}').read()"`,
    ]
    for (const command of commands) {
      expect(command).toContain('\\\n')
    }
    const homeParentEnv = { DSH_HOME: ctx.dshHome, HOME: ctx.dir }
    const audits: AuditRecord[] = []
    let listener: AttachmentPreExecListener | undefined
    const deps = makeDeps(ctx, { env: homeParentEnv })
    const disposeGuard = installAttachmentIsolation(deps, (_event, fn) => {
      listener = fn
      return () => {}
    }, (record) => { audits.push(record) })
    try {
      for (const command of commands) {
        const extracted = extractTerminalPaths(command, ctx.bobRoot, homeParentEnv, ctx.roots)
        expect(extracted.length, command).toBeGreaterThan(0)
        if (listener === undefined) throw new Error('listener missing')
        const result = await listener(execOf('bash', { command }, 's-bob'), async () => ({ kind: 'allow' }))
        expect(result, command).toMatchObject({ kind: 'deny', reason: TERMINAL_DENY_REASON('bash') })
        expect(audits.at(-1), command).toMatchObject({
          account: 'bob', decision: 'deny', tool: 'bash',
          reason: 'other-account', objectId: idOf(SHA_A), ownerAccounts: ['alice'],
        })
      }
      // 断行后的非库路径不误拒
      if (listener === undefined) throw new Error('listener missing')
      const allow = await listener(execOf('bash', { command: 'cat /tmp/read\\\nme.txt' }, 's-bob'), async () => ({ kind: 'allow' }))
      expect(allow).toEqual({ kind: 'allow' })
    } finally {
      disposeGuard()
    }
  })
})
