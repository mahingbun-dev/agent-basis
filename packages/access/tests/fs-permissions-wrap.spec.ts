/**
 * P0-1 写路径权限归一包装（开发 84 §2.4）：ctx.fs 主路径、tools/execute 退路、
 * 降级模式不安装、两路不可用显式报错、disposer 还原。
 */
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { installFsPermissions } from '../src/fs-permissions-wrap.ts'
import type { NormalizeWorkspaceOptions } from '../src/workspace-permissions.ts'

const tenantRoot = '/srv/eterna/workspaces'
const aliceDir = `${tenantRoot}/alice`
const aliceFile = `${tenantRoot}/alice/notes.txt`

interface NormalizeCall {
  absPath: string
  opts: NormalizeWorkspaceOptions
}

function makeSpyNormalize(): { calls: NormalizeCall[]; fn: (absPath: string, opts: NormalizeWorkspaceOptions) => { changed: boolean } } {
  const calls: NormalizeCall[] = []
  return {
    calls,
    fn: (absPath: string, opts: NormalizeWorkspaceOptions): { changed: boolean } => {
      calls.push({ absPath, opts })
      return { changed: true }
    },
  }
}

type ToolListener = (exec: { name?: string; arguments?: unknown }, next: () => Promise<unknown>) => Promise<unknown>

describe('fs-permissions-wrap', () => {
  it('降级模式不安装、不触碰服务并写日志', () => {
    const log: string[] = []
    const writeText = vi.fn()
    const service = { writeText }
    const dispose = installFsPermissions(
      { reflect: { get: (name: string): unknown => (name === 'fs' ? service : undefined) } },
      { tenantRoot, env: { ETERNA_DEGRADED_MODE: '1' }, log: (m: string) => { log.push(m) } },
    )
    expect(dispose).toBeUndefined()
    expect(service.writeText).toBe(writeText)
    expect(log.join('\n')).toContain('降级模式')
  })

  it('ctx.fs 主路径：同步/异步写入成功后归一，失败不归一，越界/相对不归一，uid/gid 透传', async () => {
    const { calls, fn } = makeSpyNormalize()
    const service: Record<string, unknown> = {
      writeText: vi.fn(function (this: unknown, ...args: unknown[]): unknown {
        return { args, receiver: this }
      }),
      writeBytes: vi.fn((): Promise<string> => Promise.resolve('bytes-ok')),
      editText: vi.fn((): Promise<string> => Promise.reject(new Error('edit boom'))),
      moveFile: vi.fn((): string => 'moved'),
      processPath: vi.fn((target: unknown): string => {
        const record = target as { abs?: string }
        if (typeof record.abs === 'string') return record.abs
        throw new Error('no abs')
      }),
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

    const result = await (service['writeText'] as (...args: unknown[]) => unknown).call(service, aliceFile, 'hello')
    expect(result).toEqual({ args: [aliceFile, 'hello'], receiver: service })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.absPath).toBe(aliceFile)
    expect(calls[0]?.opts.uid).toBe(1001)
    expect(calls[0]?.opts.gid).toBe(1001)

    // processPath 抛错时回退 targetKey / path 字段
    await (service['writeText'] as (...args: unknown[]) => unknown)({ targetKey: `${aliceDir}/b.txt` }, 'x')
    // processPath 返回值优先于 targetKey
    await (service['writeText'] as (...args: unknown[]) => unknown)({ abs: `${aliceDir}/c.txt`, targetKey: '/elsewhere' }, 'x')
    // 相对路径和租户外路径不归一
    await (service['writeText'] as (...args: unknown[]) => unknown)({ path: 'relative.txt' }, 'x')
    await (service['writeText'] as (...args: unknown[]) => unknown)('/etc/passwd', 'x')
    expect(calls.map(c => c.absPath)).toEqual([
      aliceFile,
      `${aliceDir}/b.txt`,
      `${aliceDir}/c.txt`,
    ])
    expect(calls[1]?.opts.uid).toBe(1001)

    // 异步成功：等 Promise 结束后才归一
    const before = calls.length
    const bytesResult = await (service['writeBytes'] as (...args: unknown[]) => Promise<string>)({ abs: aliceFile })
    expect(bytesResult).toBe('bytes-ok')
    expect(calls).toHaveLength(before + 1)

    // 异步失败：传播异常且不归一
    const beforeFail = calls.length
    await expect(
      (service['editText'] as (...args: unknown[]) => Promise<string>)({ abs: aliceFile }),
    ).rejects.toThrow('edit boom')
    expect(calls).toHaveLength(beforeFail)

    // moveFile 归一目标路径（第二个参数）
    await (service['moveFile'] as (...args: unknown[]) => string)(
      { abs: `${aliceDir}/src.txt` },
      { abs: `${aliceDir}/dst.txt` },
    )
    expect(calls[calls.length - 1]?.absPath).toBe(`${aliceDir}/dst.txt`)

    // uidForPath 缺席时不携带 uid/gid
    dispose?.()
  })

  it('没有 uidForPath 时不传 uid；归一异常只记日志不抛出', () => {
    const log: string[] = []
    const service = {
      writeText: vi.fn((): string => 'ok'),
    }
    const calls: NormalizeCall[] = []
    installFsPermissions(
      { reflect: { get: (): unknown => service } },
      {
        tenantRoot,
        env: { ETERNA_DEGRADED_MODE: '0' },
        log: (m: string) => { log.push(m) },
        normalize: (absPath, opts): { changed: boolean } => {
          calls.push({ absPath, opts })
          throw new Error('normalize boom')
        },
      },
    )
    expect((service.writeText as (...args: unknown[]) => string)(aliceFile)).toBe('ok')
    expect(calls[0]?.opts.uid).toBeUndefined()
    expect(log.join('\n')).toContain('归一失败')
    expect(log.join('\n')).toContain('normalize boom')
  })

  it('disposer 还原自有属性与原型继承方法', () => {
    const originalWrite = vi.fn((): string => 'ok')
    const proto = { writeText: originalWrite }
    const service: Record<string, unknown> = Object.create(proto) as Record<string, unknown>
    service['writeBytes'] = vi.fn((): string => 'bytes')
    const ownWriteBytes = service['writeBytes']
    const dispose = installFsPermissions(
      { reflect: { get: (): unknown => service } },
      { tenantRoot, env: { ETERNA_DEGRADED_MODE: '0' }, normalize: makeSpyNormalize().fn },
    )
    expect(Object.prototype.hasOwnProperty.call(service, 'writeText')).toBe(true)
    expect(service['writeText']).not.toBe(originalWrite)
    expect(service['writeBytes']).not.toBe(ownWriteBytes)
    dispose?.()
    expect(Object.prototype.hasOwnProperty.call(service, 'writeText')).toBe(false)
    expect(service['writeText']).toBe(originalWrite)
    expect(service['writeBytes']).toBe(ownWriteBytes)
  })

  it('ctx.fs 无写方法时退路 tools/execute：write/edit/apply_patch 归一、异常传播', async () => {
    const { calls, fn } = makeSpyNormalize()
    let listener: ToolListener | undefined
    const disposeSpy = vi.fn()
    const dispose = installFsPermissions(
      {
        reflect: { get: (name: string): unknown => (name === 'fs' ? {} : undefined) },
        on: (event: 'tools/execute', cb: ToolListener): () => void => {
          expect(event).toBe('tools/execute')
          listener = cb
          return disposeSpy
        },
      },
      { tenantRoot, env: { ETERNA_DEGRADED_MODE: '0' }, normalize: fn },
    )
    expect(typeof listener).toBe('function')
    const run = (exec: { name?: string; arguments?: unknown }, next: () => Promise<unknown>): Promise<unknown> =>
      (listener as ToolListener)(exec, next)

    await expect(run({ name: 'write', arguments: { file_path: `${aliceDir}/a.txt` } }, async () => 'written'))
      .resolves.toBe('written')
    expect(calls.map(c => c.absPath)).toEqual([`${aliceDir}/a.txt`])

    await run({ name: 'edit', arguments: { file_path: `${aliceDir}/b.txt` } }, async () => 'edited')
    expect(calls[calls.length - 1]?.absPath).toBe(`${aliceDir}/b.txt`)

    const patch = [
      '*** Begin Patch',
      `*** Add File: ${aliceDir}/new.txt`,
      '+hello',
      `*** Update File: ${aliceDir}/old.txt`,
      `*** Move to: ${aliceDir}/moved.txt`,
      `*** Delete File: ${aliceDir}/gone.txt`,
      '*** End Patch',
    ].join('\n')
    await run({ name: 'apply_patch', arguments: { input: patch } }, async () => 'patched')
    expect(calls.slice(-4).map(c => c.absPath)).toEqual([
      `${aliceDir}/new.txt`,
      `${aliceDir}/old.txt`,
      `${aliceDir}/moved.txt`,
      `${aliceDir}/gone.txt`,
    ])

    // 相对路径、未知工具、非对象参数不归一但 next 正常执行
    const before = calls.length
    await run({ name: 'write', arguments: { file_path: 'relative.txt' } }, async () => 'r')
    await run({ name: 'read', arguments: { file_path: `${aliceDir}/read.txt` } }, async () => 'r')
    await run({ name: 'write', arguments: null }, async () => 'r')
    expect(calls).toHaveLength(before)

    // next 抛错时不归一
    await expect(run({ name: 'write', arguments: { file_path: `${aliceDir}/x.txt` } }, async () => {
      throw new Error('next boom')
    })).rejects.toThrow('next boom')
    expect(calls).toHaveLength(before)

    dispose?.()
    expect(disposeSpy).toHaveBeenCalledTimes(1)
  })

  it('显式 registerToolExecute 优先于 ctx.on；返回非 disposer 时报错', () => {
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

  it('租户根拼接不越界（trailing slash 兼容）', () => {
    const { calls, fn } = makeSpyNormalize()
    const service = { writeText: vi.fn((): string => 'ok') }
    const dispose = installFsPermissions(
      { reflect: { get: (): unknown => service } },
      { tenantRoot: `${tenantRoot}/`, env: { ETERNA_DEGRADED_MODE: '0' }, normalize: fn },
    )
    expect(typeof dispose).toBe('function')
    Reflect.apply(service.writeText, service, [join(aliceDir, 'x.txt')])
    dispose?.()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.opts.tenantRoot).toBe(`${tenantRoot}/`)
  })
})
