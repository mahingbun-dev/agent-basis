/**
 * P0-1 写路径权限归一包装（开发 84 §2.4；PR #263 第三轮复盘 B-1/M-2/m-2..m-7）：
 * - 主路径 `ctx.fs`：真实 Cordis Context + 真实 LocalFileSystem（临时租户根）装配覆盖
 *   async/this、第二消费者可见、嵌套新父目录逐级归一、disposer 恢复；
 * - m-2：editText 成功、writeBytes/patchText 参数与路径断言、真实装配 moveFile/editText、
 *   至少一条全默认 normalizeWorkspaceEntry 成功用例；
 * - m-3：tools/execute 退路用真实 Cordis scope carrier（scopeTarget）验证 `{global:true}`，
 *   失败结果按真实 ToolExecutionFailure 形状（error+content、无 value）；
 * - m-4/m-6：identityForPath 未解析/非法/抛错 → 告警+onUidFailure+fail-closed（不 mode-only）；
 *   identityForPath/归一异常绝不使成功写入变 reject；
 * - m-5：同步 throw / Promise reject 也归一已建父目录，归一异常不覆盖原始写入错误；
 * - m-7：identityForPath 返回完整 {uid,gid}，uid≠gid 原样传给归一；
 * - M-2：tenantRoot 为符号链接 + 真实 LocalFileSystem 写入，目标与祖先正确归一。
 */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { describe, expect, it, onTestFinished } from 'vitest'
import { installFsPermissions, type FsPermissionsWrapDeps } from '../src/fs-permissions-wrap.ts'
import {
  isInsideTenantWorkdir,
  normalizeWorkspaceEntry,
  resolveTenantPath,
  type NormalizeWorkspaceOptions,
  type NormalizeWorkspaceResult,
} from '../src/workspace-permissions.ts'

const tenantRoot = '/srv/eterna/workspaces'
const aliceDir = `${tenantRoot}/alice`
const aliceFile = `${tenantRoot}/alice/notes.txt`
const ACCOUNT_UID = (process.getuid?.() ?? -1) === 4321 ? 4322 : 4321
const ACCOUNT_GID = ACCOUNT_UID + 1

interface NormalizeCall {
  absPath: string
  opts: NormalizeWorkspaceOptions
}

function makeSpyNormalize(): {
  calls: NormalizeCall[]
  fn: (absPath: string, opts: NormalizeWorkspaceOptions) => NormalizeWorkspaceResult
} {
  const calls: NormalizeCall[] = []
  return {
    calls,
    fn: (absPath, opts) => {
      calls.push({ absPath: resolve(absPath), opts })
      return { changed: true }
    },
  }
}

/** M-4 期望：目标自己 + 自 dirname 向上到账号根的父目录（不含租户根）。 */
function withAncestors(absPath: string, root = tenantRoot): string[] {
  const resolvedRoot = resolve(root)
  const out = [resolve(absPath)]
  let current = dirname(resolve(absPath))
  while (current !== resolvedRoot && isInsideTenantWorkdir(current, root)) {
    out.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return out
}

interface FsTarget {
  targetKey: string
  displayPath: string
}

interface ToolExec {
  name?: string
  arguments?: unknown
}

type ToolListener = (exec: ToolExec, next: () => Promise<unknown>) => Promise<unknown>

interface ToolRegisterOptions {
  global?: boolean
}

/** 真实上游 LocalFileSystem（未在 package.json 声明依赖，按 node_modules/.pnpm 扫描定位）。 */
interface RealFsLike {
  resolve(path: string, opts?: { cwd?: string }): Promise<FsTarget>
  processPath(target: FsTarget): string
  writeText(
    target: FsTarget,
    content: string,
    expected?: unknown,
    signal?: unknown,
    policy?: unknown,
  ): Promise<{ operation?: string }>
  writeBytes(target: FsTarget, data: Uint8Array, expected?: unknown, signal?: unknown): Promise<{ operation?: string }>
  editText(target: FsTarget, edit: unknown, expected?: unknown, signal?: unknown): Promise<unknown>
  patchText(target: FsTarget, hunks: unknown, expected?: unknown, signal?: unknown): Promise<unknown>
  readText(target: FsTarget, signal?: unknown): Promise<string>
  moveFile(source: FsTarget, destination: FsTarget, options?: unknown, signal?: unknown): Promise<unknown>
}

interface LocalFsModule {
  LocalFileSystem: new (ctx: Context, config: { cwd: string; diffBasisMaxBytes: number }) => RealFsLike
}

interface SandboxedFsModule {
  SandboxedFileSystem: new (ctx: Context, config: { cwd: string; diffBasisMaxBytes: number }) => RealFsLike
}

function findPnpmRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'node_modules', '.pnpm')
    try {
      if (readdirSync(candidate).length > 0) return candidate
    } catch {
      // 继续向上找。
    }
    dir = dirname(dir)
  }
  throw new Error('找不到 node_modules/.pnpm（上游包根）')
}

async function loadLocalFileSystem(): Promise<LocalFsModule> {
  const pnpmRoot = findPnpmRoot()
  const entry = readdirSync(pnpmRoot).find(name => name.startsWith('@deepseek-ai+dsh-fs-local@'))
  if (entry === undefined) throw new Error('找不到 @deepseek-ai/dsh-fs-local')
  const modulePath = join(pnpmRoot, entry, 'node_modules', '@deepseek-ai', 'dsh-fs-local', 'lib', 'index.js')
  return await import(/* @vite-ignore */ pathToFileURL(modulePath).href) as LocalFsModule
}

async function loadSandboxedFileSystem(): Promise<SandboxedFsModule> {
  const pnpmRoot = findPnpmRoot()
  const entry = readdirSync(pnpmRoot).find(name => name.startsWith('@deepseek-ai+dsh-fs-sandbox@'))
  if (entry === undefined) throw new Error('找不到 @deepseek-ai/dsh-fs-sandbox')
  const modulePath = join(pnpmRoot, entry, 'node_modules', '@deepseek-ai', 'dsh-fs-sandbox', 'lib', 'index.js')
  return await import(/* @vite-ignore */ pathToFileURL(modulePath).href) as SandboxedFsModule
}

function fsOf(ctx: Context): RealFsLike {
  return ctx.reflect.get('fs', false) as RealFsLike
}

function currentIdentity(): { uid: number; gid: number } {
  return { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 }
}

function makeTempTenant(prefix: string): { base: string; realTenant: string; alice: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const realTenant = join(base, 'workspaces')
  const alice = join(realTenant, 'alice')
  mkdirSync(alice, { recursive: true, mode: 0o700 })
  return { base, realTenant, alice }
}

describe('fs-permissions-wrap', () => {
  it('降级模式不安装、不触碰服务并写日志', () => {
    const log: string[] = []
    const writeText = async (): Promise<string> => 'ok'
    const service = { writeText }
    const dispose = installFsPermissions(
      { reflect: { get: (name: string): unknown => (name === 'fs' ? service : undefined) } },
      { tenantRoot, env: { ETERNA_DEGRADED_MODE: '1' }, log: (m: string) => { log.push(m) } },
    )
    expect(dispose).toBeUndefined()
    expect(service.writeText).toBe(writeText)
    expect(log.join('\n')).toContain('降级模式')
  })

  it('真实 Cordis Context + LocalFileSystem：async/this、第二消费者可见、嵌套新父目录 0755+账号 uid/gid、disposer 恢复', async () => {
    const { base, realTenant, alice } = makeTempTenant('eterna-fs-perm-')
    chmodSync(alice, 0o755) // 故意放宽：验证祖先归一会把账号根恢复为 0700。

    const ctx = new Context()
    const raw = new (await loadLocalFileSystem()).LocalFileSystem(ctx, {
      cwd: realTenant,
      diffBasisMaxBytes: 1024 * 1024,
    })
    const consumer = ctx.extend() // 包装安装前已存在的第二消费者也必须看到包装。
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      rmSync(base, { recursive: true, force: true })
    })

    const normalizeCalls: Array<{ absPath: string; uid: number | undefined; gid: number | undefined }> = []
    const chownCalls: Array<{ path: string; uid: number; gid: number }> = []
    const logs: string[] = []
    const deps: FsPermissionsWrapDeps = {
      tenantRoot: realTenant,
      env: { ETERNA_DEGRADED_MODE: '0' },
      identityForPath: (absPath: string): { uid: number; gid: number } | undefined => (
        absPath.startsWith(join(realTenant, 'alice')) ? { uid: ACCOUNT_UID, gid: ACCOUNT_GID } : undefined
      ),
      normalize: (absPath, opts): NormalizeWorkspaceResult => {
        normalizeCalls.push({ absPath: resolve(absPath), uid: opts.uid, gid: opts.gid })
        return normalizeWorkspaceEntry(absPath, {
          ...opts,
          // 拦截 chown 避免测试进程真实改属主；模式仍走真实 chmod。
          fchown: (_fd, uid, gid, path) => { chownCalls.push({ path: resolve(path), uid, gid }) },
        })
      },
      log: (message: string) => { logs.push(message) },
    }
    const dispose = installFsPermissions(ctx, deps)
    expect(typeof dispose).toBe('function')
    expect(dispose?.mode).toBe('fs')

    // 通过第二消费者读取 ctx.fs：应看到包装后的 async 方法。
    const target = await fsOf(consumer).resolve(join(alice, 'projects', 'deep', 'notes.txt'))
    const expectedFile = join(alice, 'projects', 'deep', 'notes.txt')
    expect(target.targetKey).toBe(expectedFile)

    // async：await 前尚未归一；且 LocalFileSystem 内部依赖 `this`（withLock/files）。
    const pending = fsOf(consumer).writeText(target, 'hello', undefined, undefined)
    expect(pending).toBeInstanceOf(Promise)
    expect(normalizeCalls).toHaveLength(0)
    const outcome = await pending
    expect(outcome.operation).toBe('create')

    const deep = join(alice, 'projects', 'deep')
    const projects = join(alice, 'projects')
    expect(await fsOf(consumer).readText(target)).toBe('hello')
    expect(statSync(expectedFile).mode & 0o777).toBe(0o644)
    expect(statSync(deep).mode & 0o777).toBe(0o755)
    expect(statSync(projects).mode & 0o777).toBe(0o755)
    expect(statSync(alice).mode & 0o777).toBe(0o700)
    expect(normalizeCalls.map(call => call.absPath)).toEqual(withAncestors(expectedFile, realTenant))
    expect(normalizeCalls.map(call => call.absPath)).not.toContain(realTenant)
    expect(normalizeCalls.every(call => call.uid === ACCOUNT_UID && call.gid === ACCOUNT_GID)).toBe(true)
    // 真实 publish 创建的新父目录与账号根都按账号 uid/gid 归一（m-7：uid≠gid）。
    expect(chownCalls).toEqual(withAncestors(expectedFile, realTenant).map(path => ({
      path,
      uid: ACCOUNT_UID,
      gid: ACCOUNT_GID,
    })))
    expect(logs).toEqual([])
    expect(Object.hasOwn(raw, 'writeText')).toBe(true)

    // disposer 还原原型方法；之后再写不再归一。
    dispose?.()
    dispose?.()
    expect(Object.hasOwn(raw, 'writeText')).toBe(false)
    const protoWrite = (Object.getPrototypeOf(raw) as { writeText: unknown }).writeText
    expect(Reflect.get(raw, 'writeText')).toBe(protoWrite)
    const before = normalizeCalls.length
    const afterTarget = await fsOf(consumer).resolve(join(alice, 'after.txt'))
    await fsOf(consumer).writeText(afterTarget, 'again', undefined, undefined)
    expect(normalizeCalls).toHaveLength(before)
  })

  it('真实装配：写入账号 .tmp 下新建嵌套目录时 .tmp 祖先归 0700、其下目录 0755', async () => {
    const { base, realTenant, alice } = makeTempTenant('eterna-fs-perm-tmp-')
    const ctx = new Context()
    new (await loadLocalFileSystem()).LocalFileSystem(ctx, { cwd: realTenant, diffBasisMaxBytes: 1024 * 1024 })
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      rmSync(base, { recursive: true, force: true })
    })
    const dispose = installFsPermissions(ctx, {
      tenantRoot: realTenant,
      env: { ETERNA_DEGRADED_MODE: '0' },
      identityForPath: (absPath: string): { uid: number; gid: number } | undefined => (
        absPath.startsWith(alice) ? { uid: ACCOUNT_UID, gid: ACCOUNT_GID } : undefined
      ),
      normalize: (absPath, opts): NormalizeWorkspaceResult => normalizeWorkspaceEntry(absPath, {
        ...opts,
        fchown: () => {},
      }),
    })
    expect(typeof dispose).toBe('function')
    const tmpFile = join(alice, '.tmp', 'job-1', 'scratch.txt')
    const target = await fsOf(ctx).resolve(tmpFile)
    await fsOf(ctx).writeText(target, 'tmp', undefined, undefined)
    expect(statSync(tmpFile).mode & 0o777).toBe(0o644)
    expect(statSync(join(alice, '.tmp')).mode & 0o777).toBe(0o700)
    expect(statSync(join(alice, '.tmp', 'job-1')).mode & 0o777).toBe(0o755)
    expect(statSync(alice).mode & 0o777).toBe(0o700)
    dispose?.()
  })

  it('真实 SandboxedFileSystem（Cordis Service + sandboxPolicy）：成功写入归一目标与父目录，策略拒绝不归一', async () => {
    const { base, realTenant, alice } = makeTempTenant('eterna-fs-perm-sbx-')
    const ctx = new Context()
    ctx.provide('sandboxPolicy', {
      defaultMode: 'danger-full-access',
      resolve: () => ({ mode: 'danger-full-access' }),
    })
    new (await loadSandboxedFileSystem()).SandboxedFileSystem(ctx, {
      cwd: realTenant,
      diffBasisMaxBytes: 1024 * 1024,
    })
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      rmSync(base, { recursive: true, force: true })
    })
    const { calls, fn } = makeSpyNormalize()
    const dispose = installFsPermissions(ctx, {
      tenantRoot: realTenant,
      env: { ETERNA_DEGRADED_MODE: '0' },
      identityForPath: (): { uid: number; gid: number } => ({ uid: ACCOUNT_UID, gid: ACCOUNT_GID }),
      normalize: fn,
    })
    expect(typeof dispose).toBe('function')
    const fs = fsOf(ctx)
    const target = await fs.resolve(join(alice, 'gen', 'deep', 'a.txt'))
    const outcome = await fs.writeText(target, 'x', undefined, undefined, { mode: 'danger-full-access' })
    expect(outcome.operation).toBe('create')
    expect(calls.map(call => call.absPath)).toEqual(withAncestors(target.targetKey, realTenant))
    expect(calls.every(call => call.opts.uid === ACCOUNT_UID && call.opts.gid === ACCOUNT_GID)).toBe(true)

    const beforeDenied = calls.length
    const deniedTarget = await fs.resolve(join(alice, 'denied.txt'))
    await expect(
      fs.writeText(deniedTarget, 'no', undefined, undefined, { mode: 'read-only' }),
    ).rejects.toThrow(/denied/u)
    // 策略拒绝在写入前抛错：包装仍会按 m-5 调用归一（上游未建文件，默认实现为空操作）；
    // 这里用 spy 确认失败路径也覆盖目标+祖先，且不改变拒绝错误。
    expect(calls.length).toBeGreaterThan(beforeDenied)
    dispose?.()
  })

  it('ctx.fs 主路径：异步方法真实签名（processPath→targetKey、moveFile 4 参）、editText 成功、参数/返回值透传', async () => {
    const { calls, fn } = makeSpyNormalize()
    const received: Array<{ method: string; args: unknown[] }> = []
    const service = {
      marker: 'svc',
      async writeText(this: { marker: string }, target: FsTarget, content: string): Promise<{ receiver: string; args: unknown[] }> {
        received.push({ method: 'writeText', args: [target, content] })
        return { receiver: this.marker, args: [target, content] }
      },
      async writeBytes(target: FsTarget, data: Uint8Array): Promise<{ target: string; bytes: number[] }> {
        received.push({ method: 'writeBytes', args: [target, data] })
        return { target: target.targetKey, bytes: [...data] }
      },
      async editText(target: FsTarget, edit: unknown): Promise<{ edited: string; edit: unknown }> {
        received.push({ method: 'editText', args: [target, edit] })
        return { edited: target.targetKey, edit }
      },
      async patchText(target: FsTarget, hunks: unknown): Promise<{ patched: string; hunks: unknown }> {
        received.push({ method: 'patchText', args: [target, hunks] })
        return { patched: target.targetKey, hunks }
      },
      async moveFile(
        source: FsTarget,
        destination: FsTarget,
        moveOptions: unknown,
        signal: unknown,
      ): Promise<{ source: string; destination: string; moveOptions: unknown; signal: unknown }> {
        received.push({ method: 'moveFile', args: [source, destination, moveOptions, signal] })
        return { source: source.targetKey, destination: destination.targetKey, moveOptions, signal }
      },
      processPath(target: FsTarget): string {
        return target.targetKey
      },
    }
    const dispose = installFsPermissions(
      { reflect: { get: (name: string): unknown => (name === 'fs' ? service : undefined) } },
      {
        tenantRoot,
        env: { ETERNA_DEGRADED_MODE: '0' },
        normalize: fn,
        identityForPath: (p: string): { uid: number; gid: number } | undefined => (
          p.startsWith(aliceDir) ? { uid: 1001, gid: 2002 } : undefined
        ),
      },
    )
    expect(typeof dispose).toBe('function')

    const target: FsTarget = { targetKey: aliceFile, displayPath: `${aliceDir}/alias.txt` }
    const writeResult = await service.writeText(target, 'hello')
    expect(writeResult).toEqual({ receiver: 'svc', args: [target, 'hello'] })
    expect(calls.map(c => c.absPath)).toEqual(withAncestors(aliceFile))
    expect(calls.every(c => c.opts.uid === 1001 && c.opts.gid === 2002)).toBe(true)

    const beforeBytes = calls.length
    const bytes = new Uint8Array([1, 2, 3])
    const bytesResult = await service.writeBytes(target, bytes)
    expect(bytesResult).toEqual({ target: aliceFile, bytes: [1, 2, 3] })
    expect(received.at(-1)?.args[1]).toBe(bytes)
    expect(calls.slice(beforeBytes).map(c => c.absPath)).toEqual(withAncestors(aliceFile))

    const beforeEdit = calls.length
    const edit = { oldString: 'a', newString: 'b', replaceAll: false }
    const editResult = await service.editText(target, edit)
    expect(editResult).toEqual({ edited: aliceFile, edit })
    expect(received.at(-1)?.args[1]).toBe(edit)
    expect(calls.slice(beforeEdit).map(c => c.absPath)).toEqual(withAncestors(aliceFile))

    const beforePatch = calls.length
    const hunks = [{ range: { start: 0, end: 1 }, lines: ['x'] }]
    const patchResult = await service.patchText(target, hunks)
    expect(patchResult).toEqual({ patched: aliceFile, hunks })
    expect(received.at(-1)?.args[1]).toBe(hunks)
    expect(calls.slice(beforePatch).map(c => c.absPath)).toEqual(withAncestors(aliceFile))

    const beforeMove = calls.length
    const source: FsTarget = { targetKey: `${aliceDir}/src.txt`, displayPath: `${aliceDir}/src.txt` }
    const nestedDest: FsTarget = {
      targetKey: `${aliceDir}/nested/dst.txt`,
      displayPath: `${aliceDir}/nested/dst.txt`,
    }
    const moveOptions = { expectedSource: { version: 'v1' } }
    const signal = new AbortController().signal
    const moveResult = await service.moveFile(source, nestedDest, moveOptions, signal)
    expect(moveResult).toEqual({
      source: source.targetKey,
      destination: nestedDest.targetKey,
      moveOptions,
      signal,
    })
    expect(calls.slice(beforeMove).map(c => c.absPath)).toEqual(withAncestors(nestedDest.targetKey))

    // 越界与相对路径不归一；租户根永不作为目标归一。
    const beforeInvalid = calls.length
    await service.writeText({ targetKey: '/etc/passwd', displayPath: '/etc/passwd' }, 'x')
    await service.writeText({ targetKey: 'relative.txt', displayPath: 'relative.txt' }, 'x')
    expect(calls).toHaveLength(beforeInvalid)
    expect(calls.map(c => c.absPath)).not.toContain(tenantRoot)
    dispose?.()
  })

  it('processPath 抛错或缺失时回退 targetKey/path；m-4 父目录归一失败仅记录并继续向上', async () => {
    const log: string[] = []
    const attempted: string[] = []
    const service = {
      async writeText(_target: unknown, _content: string): Promise<string> {
        return 'ok'
      },
      processPath(): string {
        throw new Error('processPath boom')
      },
    }
    installFsPermissions(
      { reflect: { get: (): unknown => service } },
      {
        tenantRoot,
        env: { ETERNA_DEGRADED_MODE: '0' },
        log: (m: string) => { log.push(m) },
        normalize: (absPath): NormalizeWorkspaceResult => {
          attempted.push(resolve(absPath))
          if (absPath.endsWith('/nested')) throw new Error('normalize dir boom')
          return { changed: true }
        },
      },
    )
    const deepFile = `${aliceDir}/nested/deep.txt`
    expect(await service.writeText({ targetKey: deepFile }, 'x')).toBe('ok')
    expect(attempted).toEqual(withAncestors(deepFile))
    expect(log.join('\n')).toContain('normalize dir boom')
    expect(log.filter(line => line.includes('归一失败'))).toHaveLength(1)

    // path 字段回退（无 processPath 方法）。
    const pathAttempted: string[] = []
    const pathService = {
      async writeText(_target: unknown): Promise<string> {
        return 'ok'
      },
    }
    installFsPermissions(
      { reflect: { get: (): unknown => pathService } },
      {
        tenantRoot,
        env: { ETERNA_DEGRADED_MODE: '0' },
        normalize: (absPath): NormalizeWorkspaceResult => {
          pathAttempted.push(resolve(absPath))
          return { changed: true }
        },
      },
    )
    await pathService.writeText({ path: aliceFile })
    expect(pathAttempted).toEqual(withAncestors(aliceFile))
  })

  it('m-4/m-6：identityForPath 未解析/非法/抛错时告警+onUidFailure+fail-closed，且成功写入不 reject', async () => {
    const service = {
      async writeText(_target: unknown): Promise<string> {
        return 'ok'
      },
      processPath(target: FsTarget): string {
        return target.targetKey
      },
    }
    const make = (
      identityForPath: FsPermissionsWrapDeps['identityForPath'],
      onUidFailure?: FsPermissionsWrapDeps['onUidFailure'],
    ): { normalizeCalls: string[]; log: string[] } => {
      const normalizeCalls: string[] = []
      const log: string[] = []
      installFsPermissions(
        { reflect: { get: (): unknown => service } },
        {
          tenantRoot,
          env: { ETERNA_DEGRADED_MODE: '0' },
          ...(identityForPath === undefined ? {} : { identityForPath }),
          ...(onUidFailure === undefined ? {} : { onUidFailure }),
          log: (m: string) => { log.push(m) },
          normalize: (absPath): NormalizeWorkspaceResult => {
            normalizeCalls.push(resolve(absPath))
            return { changed: true }
          },
        },
      )
      return { normalizeCalls, log }
    }

    // 未解析：不得 mode-only，必须不调用 normalize；onUidFailure 收到路径/账号/原因。
    const failures: Array<{ path: string; account?: string; reason: string }> = []
    const undefinedCase = make((): undefined => undefined, (detail) => { failures.push(detail) })
    expect(await service.writeText({ targetKey: aliceFile })).toBe('ok')
    expect(undefinedCase.normalizeCalls).toEqual([])
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ path: aliceFile, account: 'alice' })
    expect(failures[0]?.reason).toContain('未解析')
    expect(undefinedCase.log.join('\n')).toContain('跳过权限/属主归一')

    // 非法身份：同样 fail-closed。
    const invalidFailures: string[] = []
    const invalidCase = make(
      (): { uid: number; gid: number } => ({ uid: 0, gid: 0 }),
      (detail) => { invalidFailures.push(`${detail.path}:${detail.reason}`) },
    )
    expect(await service.writeText({ targetKey: aliceFile })).toBe('ok')
    expect(invalidCase.normalizeCalls).toEqual([])
    expect(invalidFailures).toHaveLength(1)
    expect(invalidFailures[0]).toContain('非法')

    // m-6：identityForPath 抛错（如热关闭后 store 抛错）不 reject 成功写入；audit 回调抛错也吞掉。
    const thrownFailures: string[] = []
    const thrownCase = make(
      (): { uid: number; gid: number } => { throw new Error('store closed') },
      (detail) => {
        thrownFailures.push(detail.reason)
        throw new Error('audit sink boom')
      },
    )
    expect(await service.writeText({ targetKey: aliceFile })).toBe('ok')
    expect(thrownCase.normalizeCalls).toEqual([])
    expect(thrownFailures[0]).toContain('store closed')
    expect(thrownCase.log.join('\n')).toContain('onUidFailure 回调异常')

    // 未提供 identityForPath（兼容旧装配/单测）时保持 mode-only 行为。
    const modeOnly = make(undefined)
    expect(await service.writeText({ targetKey: aliceFile })).toBe('ok')
    expect(modeOnly.normalizeCalls).toEqual(withAncestors(aliceFile))
  })

  it('没有 identityForPath 时不传 uid/gid；归一异常只记日志不抛出', async () => {
    const log: string[] = []
    const service = {
      async writeText(_target: unknown): Promise<string> {
        return 'ok'
      },
      processPath(target: FsTarget): string {
        return target.targetKey
      },
    }
    const calls: NormalizeCall[] = []
    installFsPermissions(
      { reflect: { get: (): unknown => service } },
      {
        tenantRoot,
        env: { ETERNA_DEGRADED_MODE: '0' },
        log: (m: string) => { log.push(m) },
        normalize: (absPath, opts): NormalizeWorkspaceResult => {
          calls.push({ absPath: resolve(absPath), opts })
          throw new Error('normalize boom')
        },
      },
    )
    expect(await service.writeText({ targetKey: aliceFile })).toBe('ok')
    expect(calls.map(c => c.absPath)).toEqual(withAncestors(aliceFile))
    expect(calls[0]?.opts.uid).toBeUndefined()
    expect(calls[0]?.opts.gid).toBeUndefined()
    expect(log.filter(line => line.includes('normalize boom'))).toHaveLength(withAncestors(aliceFile).length)
  })

  it('disposer 还原自有属性与原型继承方法', async () => {
    const originalWrite = async (): Promise<string> => 'ok'
    const proto = { writeText: originalWrite }
    const service: Record<string, unknown> = Object.create(proto) as Record<string, unknown>
    const ownWriteBytes = async (): Promise<string> => 'bytes'
    service['writeBytes'] = ownWriteBytes
    const dispose = installFsPermissions(
      { reflect: { get: (): unknown => service } },
      { tenantRoot, env: { ETERNA_DEGRADED_MODE: '0' }, normalize: makeSpyNormalize().fn },
    )
    expect(Object.prototype.hasOwnProperty.call(service, 'writeText')).toBe(true)
    expect(service['writeText']).not.toBe(originalWrite)
    expect(service['writeBytes']).not.toBe(ownWriteBytes)
    expect(typeof dispose).toBe('function')
    dispose?.()
    expect(Object.prototype.hasOwnProperty.call(service, 'writeText')).toBe(false)
    expect(service['writeText']).toBe(originalWrite)
    expect(service['writeBytes']).toBe(ownWriteBytes)
    // disposer 幂等。
    dispose?.()
    expect(service['writeText']).toBe(originalWrite)
  })

  it('m-5：同步 throw / Promise reject 仍归一已建父目录；归一异常不覆盖原始写入错误', async () => {
    const target = { targetKey: `${aliceDir}/nested/deep.txt`, displayPath: 'x' }
    const syncLog: string[] = []
    const syncCalls = makeSpyNormalize()
    const syncService = {
      processPath(t: FsTarget): string { return t.targetKey },
      writeText(_t: FsTarget): never {
        throw new Error('sync write boom')
      },
    }
    installFsPermissions(
      { reflect: { get: (): unknown => syncService } },
      {
        tenantRoot,
        env: { ETERNA_DEGRADED_MODE: '0' },
        normalize: syncCalls.fn,
        log: (m) => { syncLog.push(m) },
      },
    )
    expect(() => syncService.writeText(target)).toThrow('sync write boom')
    expect(syncCalls.calls.map(c => c.absPath)).toEqual(withAncestors(target.targetKey))

    const rejectCalls = makeSpyNormalize()
    const rejectService = {
      processPath(t: FsTarget): string { return t.targetKey },
      async writeText(_t: FsTarget): Promise<never> {
        throw new Error('async write boom')
      },
    }
    const logs: string[] = []
    installFsPermissions(
      { reflect: { get: (): unknown => rejectService } },
      {
        tenantRoot,
        env: { ETERNA_DEGRADED_MODE: '0' },
        normalize: rejectCalls.fn,
        log: (m) => { logs.push(m) },
      },
    )
    await expect(rejectService.writeText(target)).rejects.toThrow('async write boom')
    expect(rejectCalls.calls.map(c => c.absPath)).toEqual(withAncestors(target.targetKey))
    expect(logs).toEqual([])

    // 归一自身抛错：原始写入错误原样 reject，归一异常仅记录。
    const throwNormCalls: string[] = []
    const throwNormService = {
      processPath(t: FsTarget): string { return t.targetKey },
      async writeText(_t: FsTarget): Promise<never> {
        throw new Error('original write failure')
      },
    }
    const normLogs: string[] = []
    installFsPermissions(
      { reflect: { get: (): unknown => throwNormService } },
      {
        tenantRoot,
        env: { ETERNA_DEGRADED_MODE: '0' },
        normalize: (absPath): NormalizeWorkspaceResult => {
          throwNormCalls.push(resolve(absPath))
          throw new Error('normalize failed hard')
        },
        log: (m) => { normLogs.push(m) },
      },
    )
    await expect(throwNormService.writeText(target)).rejects.toThrow('original write failure')
    expect(throwNormCalls).toEqual(withAncestors(target.targetKey))
    expect(normLogs.some(line => line.includes('normalize failed hard'))).toBe(true)
  })

  it('m-5：真实 LocalFileSystem 创建父目录后写入失败，父目录仍被归一', async () => {
    const { base, realTenant, alice } = makeTempTenant('eterna-fs-perm-m5-')
    chmodSync(alice, 0o755)
    const ctx = new Context()
    new (await loadLocalFileSystem()).LocalFileSystem(ctx, { cwd: realTenant, diffBasisMaxBytes: 1024 * 1024 })
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      rmSync(base, { recursive: true, force: true })
    })
    const current = currentIdentity()
    const logs: string[] = []
    const dispose = installFsPermissions(ctx, {
      tenantRoot: realTenant,
      env: { ETERNA_DEGRADED_MODE: '0' },
      identityForPath: (absPath: string): { uid: number; gid: number } | undefined => (
        resolveTenantPath(absPath, realTenant)?.account === 'alice' ? current : undefined
      ),
      log: (m) => { logs.push(m) },
    })
    const parent = join(alice, 'new-parent')
    // 超长文件名：上游 publish 先递归 mkdir(parent)，随后 staging 路径超限抛 ENAMETOOLONG。
    const longName = `${'x'.repeat(240)}.txt`
    const target = await fsOf(ctx).resolve(join(parent, longName))
    await expect(fsOf(ctx).writeText(target, 'body', undefined, undefined)).rejects.toThrow()
    expect(statSync(parent).isDirectory()).toBe(true)
    expect(statSync(parent).mode & 0o777).toBe(0o755)
    expect(statSync(alice).mode & 0o777).toBe(0o700)
    expect(logs).toEqual([])
    dispose?.()
  })

  it('m-2：默认 normalizeWorkspaceEntry 成功路径 + 真实装配 editText/moveFile', async () => {
    const { base, realTenant, alice } = makeTempTenant('eterna-fs-perm-default-')
    chmodSync(alice, 0o755)
    const ctx = new Context()
    new (await loadLocalFileSystem()).LocalFileSystem(ctx, { cwd: realTenant, diffBasisMaxBytes: 1024 * 1024 })
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      rmSync(base, { recursive: true, force: true })
    })
    const current = currentIdentity()
    const logs: string[] = []
    const dispose = installFsPermissions(ctx, {
      tenantRoot: realTenant,
      env: { ETERNA_DEGRADED_MODE: '0' },
      identityForPath: (absPath: string): { uid: number; gid: number } | undefined => (
        resolveTenantPath(absPath, realTenant)?.account === 'alice' ? current : undefined
      ),
      log: (m) => { logs.push(m) },
    })
    expect(dispose?.mode).toBe('fs')

    const fs = fsOf(ctx)
    const file = join(alice, 'projects', 'note.txt')
    const target = await fs.resolve(file)
    await fs.writeText(target, 'hello', undefined, undefined)
    expect(statSync(file).mode & 0o777).toBe(0o644)
    expect(statSync(join(alice, 'projects')).mode & 0o777).toBe(0o755)
    expect(statSync(alice).mode & 0o777).toBe(0o700)

    // editText 成功路径：先把模式改宽，编辑后归一恢复 0644。
    chmodSync(file, 0o600)
    const edited = await fs.editText(target, { oldString: 'hello', newString: 'world', replaceAll: false }, undefined, undefined)
    expect(edited).toBeDefined()
    expect(await fs.readText(target)).toBe('world')
    expect(statSync(file).mode & 0o777).toBe(0o644)

    // moveFile 真实装配：目标新父目录与祖先被归一。
    const movedFile = join(alice, 'moved', 'deep', 'world.txt')
    const movedTarget = await fs.resolve(movedFile)
    const moved = await fs.moveFile(target, movedTarget, { hunks: [] }, undefined)
    expect(moved).toBeDefined()
    expect((await fs.readText(movedTarget)).trim()).toBe('world')
    expect(statSync(movedFile).mode & 0o777).toBe(0o644)
    expect(statSync(join(alice, 'moved')).mode & 0o777).toBe(0o755)
    expect(statSync(join(alice, 'moved', 'deep')).mode & 0o777).toBe(0o755)
    expect(statSync(alice).mode & 0o777).toBe(0o700)
    expect(logs).toEqual([])
    dispose?.()
  })

  it('M-2：tenantRoot 本身为符号链接 + 真实 LocalFileSystem 写入 → 目标与祖先正确 chmod/chown', async () => {
    const { base, realTenant, alice } = makeTempTenant('eterna-fs-perm-link-')
    const aliasTenant = join(base, 'link-workspaces')
    symlinkSync(realTenant, aliasTenant)
    chmodSync(alice, 0o755)
    const ctx = new Context()
    new (await loadLocalFileSystem()).LocalFileSystem(ctx, { cwd: aliasTenant, diffBasisMaxBytes: 1024 * 1024 })
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      rmSync(base, { recursive: true, force: true })
    })
    const chownCalls: Array<{ path: string; uid: number; gid: number }> = []
    const normalizeCalls: string[] = []
    const logs: string[] = []
    const dispose = installFsPermissions(ctx, {
      tenantRoot: aliasTenant,
      env: { ETERNA_DEGRADED_MODE: '0' },
      identityForPath: (absPath: string): { uid: number; gid: number } | undefined => (
        resolveTenantPath(absPath, aliasTenant)?.account === 'alice'
          ? { uid: ACCOUNT_UID, gid: ACCOUNT_GID }
          : undefined
      ),
      normalize: (absPath, opts): NormalizeWorkspaceResult => {
        normalizeCalls.push(resolve(absPath))
        return normalizeWorkspaceEntry(absPath, {
          ...opts,
          fchown: (_fd, uid, gid, path) => { chownCalls.push({ path, uid, gid }) },
        })
      },
      log: (m) => { logs.push(m) },
    })
    expect(typeof dispose).toBe('function')
    const fs = fsOf(ctx)
    const sub = join(realTenant, 'alice', 'sub')
    const file = join(sub, 'note.txt')
    const target = await fs.resolve(join(aliasTenant, 'alice', 'sub', 'note.txt'))
    await fs.writeText(target, 'through-link', undefined, undefined)
    expect(statSync(file).mode & 0o777).toBe(0o644)
    expect(statSync(sub).mode & 0o777).toBe(0o755)
    expect(statSync(alice).mode & 0o777).toBe(0o700)
    const expectedOrder = [
      join(realTenant, 'alice', 'sub', 'note.txt'),
      sub,
      alice,
    ]
    expect(normalizeCalls).toEqual(expectedOrder)
    expect(chownCalls).toEqual(expectedOrder.map(path => ({ path, uid: ACCOUNT_UID, gid: ACCOUNT_GID })))
    expect(logs).toEqual([])
    dispose?.()
  })

  it('m-3：tools/execute 退路真实 Cordis scope carrier 验证 {global:true}；成功结果归一、失败结果（error/content、无 value）跳过', async () => {
    const root = new Context()
    const wrapperKey = {}
    const otherKey = {}
    const wrapperScope = createScope(root, wrapperKey)
    const otherScope = createScope(root, otherKey)
    onTestFinished(async () => {
      await wrapperScope.dispose()
      await otherScope.dispose()
      await root.fiber.dispose()
    })
    let nonGlobalCalled = false
    // 同作用域非 global 监听：在 scopeTarget(otherScope) carrier 下必须被过滤，用于证明包装确实传了 global:true。
    ;(wrapperScope.ctx as unknown as {
      on(event: string, listener: ToolListener): () => void
    }).on('tools/execute', async (_exec, next) => {
      nonGlobalCalled = true
      return next()
    })
    const { calls, fn } = makeSpyNormalize()
    const dispose = installFsPermissions(wrapperScope.ctx, {
      tenantRoot,
      env: { ETERNA_DEGRADED_MODE: '0' },
      identityForPath: (): { uid: number; gid: number } => ({ uid: 1001, gid: 2002 }),
      normalize: fn,
    })
    expect(typeof dispose).toBe('function')
    expect(dispose?.mode).toBe('tools')

    const waterfall = (root as unknown as {
      waterfall(thisArg: unknown, name: string, exec: ToolExec, next: () => Promise<unknown>): Promise<unknown>
    }).waterfall.bind(root)
    const carrier = scopeTarget({}, otherKey)
    const run = (exec: ToolExec, next: () => Promise<unknown>): Promise<unknown> =>
      waterfall(carrier, 'tools/execute', exec, next)

    // write 成功：arguments 相对 file_path，结果 value.path 规范绝对 → 归一目标+祖先。
    const written = { isError: false, value: { path: `${aliceDir}/docs/a.txt` }, content: [] }
    await expect(run({ name: 'write', arguments: { file_path: 'docs/a.txt', content: 'x' } }, async () => written))
      .resolves.toBe(written)
    expect(nonGlobalCalled).toBe(false)
    expect(calls.map(c => c.absPath)).toEqual(withAncestors(`${aliceDir}/docs/a.txt`))
    expect(calls.every(c => c.opts.uid === 1001 && c.opts.gid === 2002)).toBe(true)

    // edit 成功。
    const edited = { isError: false, value: { path: `${aliceDir}/b.txt`, before: 'a', after: 'b' }, content: [] }
    await expect(run({ name: 'edit', arguments: { file_path: 'relative/b.txt' } }, async () => edited))
      .resolves.toBe(edited)
    expect(calls.slice(-2).map(c => c.absPath)).toEqual(withAncestors(`${aliceDir}/b.txt`))

    // apply_patch：从成功结果 affectedPaths 取全部实际改动路径（含移动目标）。
    const patchResult = {
      isError: false,
      value: {
        phase: 'commit',
        affectedPaths: [`${aliceDir}/new.txt`, `${aliceDir}/sub/moved.txt`, `${aliceDir}/gone.txt`],
        operations: [],
      },
      content: [],
    }
    const beforePatch = calls.length
    await run({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Add File: rel.txt\n*** End Patch' } }, async () => patchResult)
    expect(calls.slice(beforePatch).map(c => c.absPath)).toEqual([
      ...withAncestors(`${aliceDir}/new.txt`),
      ...withAncestors(`${aliceDir}/sub/moved.txt`),
      ...withAncestors(`${aliceDir}/gone.txt`),
    ])

    // 真实 ToolExecutionFailure 形状（isError:true + error/content，无 value）：不归一。
    const beforeError = calls.length
    const failed = { isError: true, error: { message: 'denied' }, content: [{ type: 'text', text: 'denied' }] }
    await expect(run({ name: 'write', arguments: { file_path: 'failed.txt' } }, async () => failed))
      .resolves.toBe(failed)
    const failedPatch = { isError: true, error: { message: 'patch denied' }, content: [] }
    await expect(run({ name: 'apply_patch', arguments: {} }, async () => failedPatch))
      .resolves.toBe(failedPatch)
    expect(calls).toHaveLength(beforeError)

    // 未知工具、非对象结果、非租户路径、相对结果路径都不归一但 next 正常执行。
    await run({ name: 'read', arguments: { file_path: 'x' } }, async () => ({
      isError: false,
      value: { path: `${aliceDir}/read.txt` },
      content: [],
    }))
    await run({ name: 'write', arguments: {} }, async () => 'plain')
    await run({ name: 'write', arguments: {} }, async () => ({ isError: false, value: { path: '/etc/passwd' }, content: [] }))
    await run({ name: 'write', arguments: {} }, async () => ({ isError: false, value: { path: 'relative.txt' }, content: [] }))
    expect(calls).toHaveLength(beforeError)

    // next 抛错：异常传播且不归一。
    await expect(run({ name: 'write', arguments: {} }, async () => {
      throw new Error('next boom')
    })).rejects.toThrow('next boom')
    expect(calls).toHaveLength(beforeError)

    // disposer 生效。
    dispose?.()
    await run({ name: 'write', arguments: {} }, async () => ({
      isError: false,
      value: { path: `${aliceDir}/after.txt` },
      content: [],
    }))
    expect(calls).toHaveLength(beforeError)
  })

  it('显式 registerToolExecute 优先于 ctx.on，并传入 {global:true}；返回非 disposer 时报错', async () => {
    const registered: ToolListener[] = []
    const options: ToolRegisterOptions[] = []
    let injectedUsed = false
    const dispose = installFsPermissions(
      {
        on: (): (() => void) => {
          throw new Error('不应走 ctx.on')
        },
      },
      {
        tenantRoot,
        env: { ETERNA_DEGRADED_MODE: '0' },
        registerToolExecute: (listener, registerOptions): (() => void) => {
          injectedUsed = true
          registered.push(listener)
          options.push(registerOptions)
          return () => {}
        },
      },
    )
    expect(injectedUsed).toBe(true)
    expect(registered).toHaveLength(1)
    expect(options).toEqual([{ global: true }])
    expect(typeof dispose).toBe('function')

    const { calls, fn } = makeSpyNormalize()
    const custom = installFsPermissions(
      { on: (): (() => void) => { throw new Error('不应走 ctx.on') } },
      {
        tenantRoot,
        env: { ETERNA_DEGRADED_MODE: '0' },
        normalize: fn,
        registerToolExecute: (listener): (() => void) => {
          registered.push(listener)
          return () => {}
        },
      },
    )
    const listener = registered[registered.length - 1] as ToolListener
    await listener(
      { name: 'write', arguments: { file_path: 'rel.txt' } },
      async () => ({ isError: false, value: { path: aliceFile }, content: [] }),
    )
    expect(calls.map(c => c.absPath)).toEqual(withAncestors(aliceFile))
    custom?.()

    expect(() => installFsPermissions({}, {
      tenantRoot,
      env: { ETERNA_DEGRADED_MODE: '0' },
      registerToolExecute: (): (() => void) => undefined as unknown as () => void,
    })).toThrow(/未返回 disposer/u)
  })

  it('ctx.fs 与 tools/execute 均不可用时抛出明确错误（不静默跳过）', () => {
    expect(() => installFsPermissions(
      { reflect: { get: (): unknown => undefined } },
      { tenantRoot, env: { ETERNA_DEGRADED_MODE: '0' } },
    )).toThrow(/拒绝静默跳过/u)

    expect(() => installFsPermissions(
      { reflect: { get: (): unknown => ({}) } },
      { tenantRoot },
    )).toThrow(/拒绝静默跳过/u)
  })

  it('租户根拼接不越界（trailing slash 兼容，且不归一租户根本身）', async () => {
    const { calls, fn } = makeSpyNormalize()
    const service = {
      async writeText(_target: unknown): Promise<string> {
        return 'ok'
      },
      processPath(target: FsTarget): string {
        return target.targetKey
      },
    }
    const dispose = installFsPermissions(
      { reflect: { get: (): unknown => service } },
      { tenantRoot: `${tenantRoot}/`, env: { ETERNA_DEGRADED_MODE: '0' }, normalize: fn },
    )
    expect(typeof dispose).toBe('function')
    await service.writeText({ targetKey: join(aliceDir, 'x.txt'), displayPath: 'x' })
    dispose?.()
    expect(calls.map(c => c.absPath)).toEqual(withAncestors(join(aliceDir, 'x.txt'), `${tenantRoot}/`))
    expect(calls.map(c => c.absPath)).not.toContain(tenantRoot)
    expect(calls[0]?.opts.tenantRoot).toBe(tenantRoot)
  })
})
