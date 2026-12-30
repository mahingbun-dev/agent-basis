/**
 * P0-1 写路径权限归一包装（开发 84 §2.4）：
 * - 主路径 `ctx.fs`：真实 Cordis Context + 真实 LocalFileSystem（临时租户根）装配覆盖
 *   async/this、第二消费者可见、嵌套新父目录逐级归一、disposer 恢复；
 * - M-4：目标与新建父目录自 dirname 向上逐级归一（账号根/.tmp→0700，其余 0755），失败仅记录；
 * - M-16/M-17：tools/execute 退路只从成功结果（跳过 isError===true）取
 *   value.path（write/edit）或 value.affectedPaths（apply_patch）规范绝对路径归一；
 * - m-18：mock 与真实 API 签名一致（processPath 返回 targetKey，moveFile 4 参，全 async）。
 */
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import { installFsPermissions, type FsPermissionsWrapDeps } from '../src/fs-permissions-wrap.ts'
import {
  isInsideTenantWorkdir,
  normalizeWorkspaceEntry,
  type NormalizeWorkspaceOptions,
  type NormalizeWorkspaceResult,
} from '../src/workspace-permissions.ts'

const tenantRoot = '/srv/eterna/workspaces'
const aliceDir = `${tenantRoot}/alice`
const aliceFile = `${tenantRoot}/alice/notes.txt`
const ACCOUNT_UID = (process.getuid?.() ?? -1) === 4321 ? 4322 : 4321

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

  it('真实 Cordis Context + LocalFileSystem：async/this、第二消费者可见、嵌套新父目录 0755+账号 uid、disposer 恢复', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-fs-perm-')))
    const realTenant = join(base, 'workspaces')
    const alice = join(realTenant, 'alice')
    mkdirSync(alice, { recursive: true, mode: 0o700 })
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
      uidForPath: (absPath: string): number | undefined => (
        absPath.startsWith(join(realTenant, 'alice')) ? ACCOUNT_UID : undefined
      ),
      normalize: (absPath, opts): NormalizeWorkspaceResult => {
        normalizeCalls.push({ absPath: resolve(absPath), uid: opts.uid, gid: opts.gid })
        return normalizeWorkspaceEntry(absPath, {
          ...opts,
          // 拦截 chown 避免测试进程真实改属主；模式仍走真实 chmod。
          chown: (path, uid, gid) => { chownCalls.push({ path: resolve(path), uid, gid }) },
        })
      },
      log: (message: string) => { logs.push(message) },
    }
    const dispose = installFsPermissions(ctx, deps)
    expect(typeof dispose).toBe('function')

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
    expect(normalizeCalls.every(call => call.uid === ACCOUNT_UID && call.gid === ACCOUNT_UID)).toBe(true)
    // 真实 publish 创建的新父目录与账号根都按账号 uid 归一。
    expect(chownCalls).toEqual(withAncestors(expectedFile, realTenant).map(path => ({
      path,
      uid: ACCOUNT_UID,
      gid: ACCOUNT_UID,
    })))
    expect(logs).toEqual([])
    expect(Object.hasOwn(raw, 'writeText')).toBe(true)

    // disposer 还原原型方法；之后再写不再归一。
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
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-fs-perm-tmp-')))
    const realTenant = join(base, 'workspaces')
    const alice = join(realTenant, 'alice')
    mkdirSync(alice, { recursive: true, mode: 0o700 })

    const ctx = new Context()
    new (await loadLocalFileSystem()).LocalFileSystem(ctx, { cwd: realTenant, diffBasisMaxBytes: 1024 * 1024 })
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      rmSync(base, { recursive: true, force: true })
    })
    const dispose = installFsPermissions(ctx, {
      tenantRoot: realTenant,
      env: { ETERNA_DEGRADED_MODE: '0' },
      uidForPath: (absPath: string): number | undefined => (
        absPath.startsWith(alice) ? ACCOUNT_UID : undefined
      ),
      normalize: (absPath, opts): NormalizeWorkspaceResult => normalizeWorkspaceEntry(absPath, {
        ...opts,
        chown: () => {},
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
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-fs-perm-sbx-')))
    const realTenant = join(base, 'workspaces')
    const alice = join(realTenant, 'alice')
    mkdirSync(alice, { recursive: true, mode: 0o700 })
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
      uidForPath: (): number => ACCOUNT_UID,
      normalize: fn,
    })
    expect(typeof dispose).toBe('function')
    const fs = fsOf(ctx)
    const target = await fs.resolve(join(alice, 'gen', 'deep', 'a.txt'))
    const outcome = await fs.writeText(target, 'x', undefined, undefined, { mode: 'danger-full-access' })
    expect(outcome.operation).toBe('create')
    expect(calls.map(call => call.absPath)).toEqual(withAncestors(target.targetKey, realTenant))
    expect(calls.every(call => call.opts.uid === ACCOUNT_UID && call.opts.gid === ACCOUNT_UID)).toBe(true)

    const beforeDenied = calls.length
    const deniedTarget = await fs.resolve(join(alice, 'denied.txt'))
    await expect(
      fs.writeText(deniedTarget, 'no', undefined, undefined, { mode: 'read-only' }),
    ).rejects.toThrow(/denied/u)
    expect(calls).toHaveLength(beforeDenied)
    dispose?.()
  })

  it('ctx.fs 主路径：异步方法真实签名（processPath→targetKey、moveFile 4 参）、this/参数/返回值透传、失败不归一', async () => {
    const { calls, fn } = makeSpyNormalize()
    const service = {
      marker: 'svc',
      async writeText(this: { marker: string }, target: FsTarget, content: string): Promise<{ receiver: string; args: unknown[] }> {
        return { receiver: this.marker, args: [target, content] }
      },
      async writeBytes(_target: FsTarget, _data: Uint8Array): Promise<string> {
        return 'bytes-ok'
      },
      async editText(_target: FsTarget, _edit: unknown): Promise<never> {
        throw new Error('edit boom')
      },
      async patchText(target: FsTarget): Promise<{ patched: string }> {
        return { patched: target.targetKey }
      },
      async moveFile(
        source: FsTarget,
        destination: FsTarget,
        moveOptions: unknown,
        signal: unknown,
      ): Promise<{ source: string; destination: string; moveOptions: unknown; signal: unknown }> {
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
        uidForPath: (p: string): number | undefined => (p.startsWith(aliceDir) ? 1001 : undefined),
      },
    )
    expect(typeof dispose).toBe('function')

    const target: FsTarget = { targetKey: aliceFile, displayPath: `${aliceDir}/alias.txt` }
    const writeResult = await service.writeText(target, 'hello')
    expect(writeResult).toEqual({ receiver: 'svc', args: [target, 'hello'] })
    expect(calls.map(c => c.absPath)).toEqual(withAncestors(aliceFile))
    expect(calls.every(c => c.opts.uid === 1001 && c.opts.gid === 1001)).toBe(true)

    const beforeBytes = calls.length
    const bytesResult = await service.writeBytes(target, new Uint8Array([1]))
    expect(bytesResult).toBe('bytes-ok')
    expect(calls).toHaveLength(beforeBytes + 2)

    const beforeEdit = calls.length
    await expect(service.editText(target, 'x')).rejects.toThrow('edit boom')
    expect(calls).toHaveLength(beforeEdit)

    const beforePatch = calls.length
    expect(await service.patchText(target)).toEqual({ patched: aliceFile })
    expect(calls).toHaveLength(beforePatch + 2)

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

  it('processPath 抛错或缺失时回退 targetKey/path；M-4 父目录归一失败仅记录并继续向上', async () => {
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

  it('没有 uidForPath 时不传 uid；归一异常只记日志不抛出', async () => {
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
  })

  it('退路 tools/execute（真实 Cordis waterfall）：相对参数经结果 value.path/affectedPaths 归一、isError 跳过、异常传播、disposer 生效', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const { calls, fn } = makeSpyNormalize()
    const dispose = installFsPermissions(ctx, {
      tenantRoot,
      env: { ETERNA_DEGRADED_MODE: '0' },
      normalize: fn,
    })
    expect(typeof dispose).toBe('function')
    const waterfall = ctx.waterfall.bind(ctx) as unknown as (
      name: string,
      exec: ToolExec,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    const run = (exec: ToolExec, next: () => Promise<unknown>): Promise<unknown> =>
      waterfall('tools/execute', exec, next)

    // write：arguments 是相对 file_path，结果 value.path 为规范绝对路径 → 仍归一（含父目录）。
    const written = { isError: false, value: { path: `${aliceDir}/docs/a.txt` }, content: [] }
    await expect(run({ name: 'write', arguments: { file_path: 'docs/a.txt', content: 'x' } }, async () => written))
      .resolves.toBe(written)
    expect(calls.map(c => c.absPath)).toEqual(withAncestors(`${aliceDir}/docs/a.txt`))

    // edit：相对路径同理。
    const edited = { isError: false, value: { path: `${aliceDir}/b.txt`, before: 'a', after: 'b' } }
    await expect(run({ name: 'edit', arguments: { file_path: 'relative/b.txt' } }, async () => edited))
      .resolves.toBe(edited)
    expect(calls.slice(-2).map(c => c.absPath)).toEqual(withAncestors(`${aliceDir}/b.txt`))

    // apply_patch：从成功结果 affectedPaths 取全部实际改动路径（含移动目标），不解析 patch 文本。
    const patchResult = {
      isError: false,
      value: {
        phase: 'commit',
        affectedPaths: [`${aliceDir}/new.txt`, `${aliceDir}/sub/moved.txt`, `${aliceDir}/gone.txt`],
        operations: [],
      },
    }
    const beforePatch = calls.length
    await run({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Add File: rel.txt\n*** End Patch' } }, async () => patchResult)
    expect(calls.slice(beforePatch).map(c => c.absPath)).toEqual([
      ...withAncestors(`${aliceDir}/new.txt`),
      ...withAncestors(`${aliceDir}/sub/moved.txt`),
      ...withAncestors(`${aliceDir}/gone.txt`),
    ])

    // isError===true：即使带 value.path/affectedPaths 也不归一。
    const beforeError = calls.length
    const failed = {
      isError: true,
      error: { message: 'denied' },
      value: { path: `${aliceDir}/failed.txt`, affectedPaths: [`${aliceDir}/failed2.txt`] },
    }
    await expect(run({ name: 'write', arguments: { file_path: 'failed.txt' } }, async () => failed))
      .resolves.toBe(failed)
    await expect(run({ name: 'apply_patch', arguments: { input: '' } }, async () => ({
      isError: true,
      value: { affectedPaths: [`${aliceDir}/failed3.txt`] },
    }))).resolves.toBeDefined()
    expect(calls).toHaveLength(beforeError)

    // 未知工具、非对象结果、非租户路径、相对结果路径都不归一但 next 正常执行。
    const beforeIgnored = calls.length
    await run({ name: 'read', arguments: { file_path: 'x' } }, async () => ({
      isError: false,
      value: { path: `${aliceDir}/read.txt` },
    }))
    await run({ name: 'write', arguments: {} }, async () => 'plain')
    await run({ name: 'write', arguments: {} }, async () => ({ isError: false, value: { path: '/etc/passwd' } }))
    await run({ name: 'write', arguments: {} }, async () => ({ isError: false, value: { path: 'relative.txt' } }))
    expect(calls).toHaveLength(beforeIgnored)

    // next 抛错：传播异常且不归一。
    await expect(run({ name: 'write', arguments: {} }, async () => {
      throw new Error('next boom')
    })).rejects.toThrow('next boom')
    expect(calls).toHaveLength(beforeIgnored)

    dispose?.()
    await run({ name: 'write', arguments: {} }, async () => ({ isError: false, value: { path: `${aliceDir}/after.txt` } }))
    expect(calls).toHaveLength(beforeIgnored)
  })

  it('显式 registerToolExecute 优先于 ctx.on；返回非 disposer 时报错', async () => {
    const registered: ToolListener[] = []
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
        registerToolExecute: (listener): (() => void) => {
          injectedUsed = true
          registered.push(listener)
          return () => {}
        },
      },
    )
    expect(injectedUsed).toBe(true)
    expect(registered).toHaveLength(1)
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
      async () => ({ isError: false, value: { path: aliceFile } }),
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
    expect(calls[0]?.opts.tenantRoot).toBe(`${tenantRoot}/`)
  })
})
