/**
 * P1-T3 单测:工具参数钳制路径提取 + 沙箱边界 wrap 语义。
 * 2026-12-30 扩展(设计文档 85 / 83 §10.11 / 84 §2.1.E):读文件工具路径限制。
 */
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HOME_PREFIX_DENIED_REASON,
  READ_ONLY_ALLOWED_DIRS,
  READ_ONLY_TOOLS,
  extractClampPaths,
  hasHomePrefix,
  installSandboxBoundary,
  installToolClamp,
  type SandboxDeps,
} from '../src/sandbox.ts'
import { UserStore } from '../src/store.ts'

describe('T3:extractClampPaths', () => {
  it('bash/pwsh.workdir 提取(含相对路径,由钳制按会话 cwd 解析)', () => {
    expect(extractClampPaths('bash', { command: 'ls', workdir: '/etc' })).toEqual(['/etc'])
    expect(extractClampPaths('pwsh', { command: 'ls', workdir: '/etc' })).toEqual(['/etc'])
    expect(extractClampPaths('bash', { command: 'ls', workdir: 'relative/dir' })).toEqual(['relative/dir'])
    expect(extractClampPaths('bash', { command: 'ls' })).toEqual([])
    expect(extractClampPaths('pwsh', { command: 'ls' })).toEqual([])
  })
  it('terminal_open.cwd 提取(含相对路径;缺省空)', () => {
    expect(extractClampPaths('terminal_open', { type: 'shell', cwd: '/var' })).toEqual(['/var'])
    expect(extractClampPaths('terminal_open', { type: 'shell', cwd: 'relative/dir' })).toEqual(['relative/dir'])
    expect(extractClampPaths('terminal_open', { type: 'shell' })).toEqual([])
  })
  it('write/edit/read/read_image.file_path 与 glob/grep.path 提取;缺省/空串不提取', () => {
    expect(extractClampPaths('write', { file_path: '/etc/passwd', content: 'x' })).toEqual(['/etc/passwd'])
    expect(extractClampPaths('edit', { file_path: '/tmp/a', old_string: 'a', new_string: 'b' })).toEqual(['/tmp/a'])
    expect(extractClampPaths('read', { file_path: '/etc/passwd' })).toEqual(['/etc/passwd'])
    expect(extractClampPaths('read', { file_path: 'sub/a.txt' })).toEqual(['sub/a.txt'])
    expect(extractClampPaths('read_image', { file_path: '/etc/a.png' })).toEqual(['/etc/a.png'])
    expect(extractClampPaths('glob', { pattern: '**/*.ts', path: '/etc' })).toEqual(['/etc'])
    expect(extractClampPaths('grep', { pattern: 'secret', path: 'src' })).toEqual(['src'])
    expect(extractClampPaths('glob', { pattern: '**/*.ts' })).toEqual([])
    expect(extractClampPaths('grep', { pattern: 'secret', path: '' })).toEqual([])
    expect(extractClampPaths('read', { file_path: '' })).toEqual([])
    expect(extractClampPaths('read', {})).toEqual([])
    expect(extractClampPaths('bash', 'not-object')).toEqual([])
    expect(extractClampPaths('bash', null)).toEqual([])
    expect(extractClampPaths('document_render', { input: '/data/a.pdf' })).toEqual(['/data/a.pdf'])
    expect(extractClampPaths('document_convert', { input: 'sub/a.docx', format: 'pdf' })).toEqual(['sub/a.docx'])
    expect(extractClampPaths('document_recalculate', { input: '/data/b.xlsx', format: 'xlsx' })).toEqual(['/data/b.xlsx'])
    expect(extractClampPaths('document_render', { input: '' })).toEqual([])
    expect(extractClampPaths('document_render', {})).toEqual([])
    expect(extractClampPaths('unknown_tool', { file_path: '/etc/passwd' })).toEqual([])
  })
  it('rc.2 回归:全部可带路径的工具形态均被钳制(无漏钳)', () => {
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
      ['bash', { command: 'x', workdir: '/outside' }, '/outside'],
      ['pwsh', { command: 'x', workdir: '/outside' }, '/outside'],
      ['write', { file_path: '/outside/f', content: '' }, '/outside/f'],
      ['edit', { file_path: '/outside/f', old_string: 'a', new_string: 'b' }, '/outside/f'],
      ['read', { file_path: '/outside/f' }, '/outside/f'],
      ['read_image', { file_path: '/outside/a.png' }, '/outside/a.png'],
      ['glob', { pattern: '**/*', path: '/outside' }, '/outside'],
      ['grep', { pattern: 'x', path: '/outside' }, '/outside'],
      ['document_render', { input: '/outside/a.pdf' }, '/outside/a.pdf'],
      ['document_convert', { input: '/outside/a.docx', format: 'pdf' }, '/outside/a.docx'],
      ['document_recalculate', { input: '/outside/a.xlsx', format: 'xlsx' }, '/outside/a.xlsx'],
      ['terminal_open', { type: 'shell', cwd: '/outside' }, '/outside'],
    ]
    for (const [tool, args, expected] of cases) {
      expect(extractClampPaths(tool, args)).toEqual([expected])
    }
  })
})

describe('读文件工具路径限制:只读目录常量(设计文档 85 / 83 §10.11.4)', () => {
  it('清单固定为代码推导核实的两项,只读工具集合为 read/read_image/glob/grep', () => {
    expect([...READ_ONLY_TOOLS].sort()).toEqual(['document_convert', 'document_recalculate', 'document_render', 'glob', 'grep', 'read', 'read_image'])
    expect(READ_ONLY_ALLOWED_DIRS).toEqual([
      '/repo/packages/brand/skills/dsh-doc',
      '/usr/local/lib/node_modules/@deepseek-ai/dsh',
    ])
  })
})

type Exec = {
  name: string
  arguments?: unknown
  agent?: { session?: { id?: string; header?: { cwd?: string } } }
}
type Listener = (exec: Exec, next: () => Promise<{ kind: 'allow' }>) => Promise<unknown>

describe('T3:installToolClamp', () => {
  let dir: string
  let store: UserStore
  let deps: SandboxDeps
  let aliceSessionId: string
  let aliceRoot: string
  let bobRoot: string
  let readOnlyDir: string
  let audit: ReturnType<typeof vi.fn<(detail: Record<string, unknown>) => void>>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-clamp-'))
    store = new UserStore(join(dir, 'users.db'))
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' })
    aliceSessionId = 's-clamp'
    store.recordSession(aliceSessionId, alice.user.id, null)
    store.recordSession('s-bob', bob.user.id, null)
    const tenantRoot = join(dir, 'workspaces')
    aliceRoot = join(tenantRoot, 'alice')
    bobRoot = join(tenantRoot, 'bob')
    mkdirSync(aliceRoot, { recursive: true })
    mkdirSync(bobRoot, { recursive: true })
    readOnlyDir = join(dir, 'ro-resource')
    mkdirSync(join(readOnlyDir, 'references'), { recursive: true })
    writeFileSync(join(readOnlyDir, 'SKILL.md'), 'doc')
    writeFileSync(join(readOnlyDir, 'references', 'ref.md'), 'ref')
    deps = {
      sessionOwner: id => store.sessionOwner(id),
      accountOf: id => store.getUserById(id)?.account,
      tenantRoot,
      readOnlyDirs: [readOnlyDir],
    }
    audit = vi.fn<(detail: Record<string, unknown>) => void>()
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })

  function makeOn() {
    const listeners: Listener[] = []
    const on = (_event: string, listener: Listener) => { listeners.push(listener); return () => {} }
    return { on, listeners }
  }

  function setup(override?: Partial<SandboxDeps>) {
    const { on, listeners } = makeOn()
    installToolClamp(override === undefined ? deps : { ...deps, ...override }, on, audit)
    const listener = listeners[0]
    if (listener === undefined) throw new Error('clamp listener missing')
    const next = async () => ({ kind: 'allow' as const })
    const call = (tool: string, args: unknown, opts: { sessionId?: string; cwd?: string } = {}): Promise<unknown> => {
      const session: { id?: string; header?: { cwd?: string } } = {}
      if (opts.sessionId !== undefined) session.id = opts.sessionId
      if (opts.cwd !== undefined) session.header = { cwd: opts.cwd }
      return listener({ name: tool, arguments: args, agent: { session } }, next)
    }
    return { call, listener, next }
  }

  function denyReason(result: unknown): string {
    expect(result).toMatchObject({ kind: 'deny' })
    return (result as { reason: string }).reason
  }

  it('越界 pwsh/bash/terminal_open/write → deny(中文文案);根内 → 放行;未归属会话放行', async () => {
    const { call } = setup()
    const deny1 = await call('pwsh', { command: 'ls', workdir: '/var' }, { sessionId: aliceSessionId })
    expect(denyReason(deny1)).toContain('必须在你的目录')
    const deny2 = await call('bash', { command: 'ls', workdir: '/etc' }, { sessionId: aliceSessionId })
    expect(deny2).toMatchObject({ kind: 'deny' })
    const deny3 = await call('terminal_open', { type: 'shell', cwd: '/var' }, { sessionId: aliceSessionId })
    expect(deny3).toMatchObject({ kind: 'deny' })
    const deny4 = await call('write', { file_path: '/etc/passwd' }, { sessionId: aliceSessionId })
    expect(deny4).toMatchObject({ kind: 'deny' })
    const ok1 = await call('write', { file_path: join(aliceRoot, 'ok.txt') }, { sessionId: aliceSessionId })
    expect(ok1).toEqual({ kind: 'allow' })
    const ok2 = await call('terminal_open', { type: 'shell', cwd: aliceRoot }, { sessionId: aliceSessionId })
    expect(ok2).toEqual({ kind: 'allow' })
    const ok3 = await call('bash', { command: 'x', workdir: '/somewhere' }, { sessionId: 's-unknown' })
    expect(ok3).toEqual({ kind: 'allow' })
    expect(audit).toHaveBeenCalledTimes(4)
  })

  it('read/read_image/glob/grep:账号内放行;账号外(他账号/平台目录)拒绝并审计', async () => {
    const { call } = setup()
    const insideFile = join(aliceRoot, 'note.txt')
    writeFileSync(insideFile, 'hi')
    expect(await call('read', { file_path: insideFile }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('read_image', { file_path: join(aliceRoot, 'pic.png') }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('glob', { pattern: '**/*', path: join(aliceRoot, 'sub') }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('grep', { pattern: 'x', path: aliceRoot }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })

    const outsideCases: Array<[string, Record<string, unknown>, string]> = [
      ['read', { file_path: '/data/access/users.db' }, '/data/access/users.db'],
      ['read_image', { file_path: join(bobRoot, 'secret.png') }, join(bobRoot, 'secret.png')],
      ['glob', { pattern: '**/*', path: '/data/access' }, '/data/access'],
      ['grep', { pattern: 'secret', path: bobRoot }, bobRoot],
      ['read', { file_path: `${aliceRoot}/../bob/secret.txt` }, `${aliceRoot}/../bob/secret.txt`],
    ]
    audit.mockClear()
    for (const [tool, args, raw] of outsideCases) {
      const result = await call(tool, args, { sessionId: aliceSessionId })
      expect(denyReason(result), `${tool} ${raw}`).toContain(`必须在你的目录 ${aliceRoot} 之内`)
      expect(denyReason(result)).toContain(tool)
    }
    expect(audit).toHaveBeenCalledTimes(outsideCases.length)
    for (const [index, [tool, , raw]] of outsideCases.entries()) {
      expect(audit).toHaveBeenNthCalledWith(index + 1, { tool, path: raw, decision: 'deny' })
    }
  })

  it('document_render/convert/recalculate.input 同类钳制:账号内放行;账号外拒绝并审计', async () => {
    const { call } = setup()
    expect(await call('document_render', { input: join(aliceRoot, 'a.pdf') }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('document_convert', { input: join(aliceRoot, 'a.docx'), format: 'pdf' }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('document_recalculate', { input: join(aliceRoot, 'a.xlsx'), format: 'xlsx' }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('document_render', { input: 'sub/a.pdf' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toEqual({ kind: 'allow' })
    audit.mockClear()
    const outsideCases: Array<[string, Record<string, unknown>, string]> = [
      ['document_render', { input: join(bobRoot, 'secret.pdf') }, join(bobRoot, 'secret.pdf')],
      ['document_convert', { input: '/data/access/users.db', format: 'pdf' }, '/data/access/users.db'],
      ['document_recalculate', { input: `${aliceRoot}/../bob/a.xlsx`, format: 'xlsx' }, `${aliceRoot}/../bob/a.xlsx`],
      ['document_render', { input: '../bob/a.pdf' }, '../bob/a.pdf'],
    ]
    for (const [tool, args, raw] of outsideCases) {
      const result = await call(tool, args, { sessionId: aliceSessionId, cwd: aliceRoot })
      expect(denyReason(result), `${tool} ${raw}`).toContain('只读资源目录')
      expect(audit).toHaveBeenCalledWith({ tool, path: raw, decision: 'deny' })
    }
    // 相对路径缺会话 cwd 同样拒绝
    expect(await call('document_render', { input: 'a.pdf' }, { sessionId: aliceSessionId })).toMatchObject({ kind: 'deny' })
  })

  it('glob/grep 省略 path(或空串)放行(上游默认会话工作区);未知工具放行', async () => {
    const { call } = setup()
    expect(await call('glob', { pattern: '**/*.ts' }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('grep', { pattern: 'secret' }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('grep', { pattern: 'secret', path: '' }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('unknown_tool', { path: '/etc' }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
  })

  it('相对路径按会话 cwd 解析:根内 allow;../越界 deny;cwd 缺失/非绝对/在根外 deny并审计', async () => {
    const { call } = setup()
    // header.cwd 基准
    expect(await call('read', { file_path: 'sub/file.txt' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toEqual({ kind: 'allow' })
    expect(await call('glob', { pattern: '*', path: '.' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toEqual({ kind: 'allow' })
    expect(await call('grep', { pattern: 'x', path: 'sub' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toEqual({ kind: 'allow' })
    audit.mockClear()
    const escapeRead = await call('read', { file_path: '../bob/secret.txt' }, { sessionId: aliceSessionId, cwd: aliceRoot })
    expect(denyReason(escapeRead)).toContain('必须在你的目录')
    const escapeGlob = await call('glob', { pattern: '**/*', path: '../..' }, { sessionId: aliceSessionId, cwd: aliceRoot })
    expect(escapeGlob).toMatchObject({ kind: 'deny' })
    const escapeGrep = await call('grep', { pattern: 'x', path: '../bob' }, { sessionId: aliceSessionId, cwd: aliceRoot })
    expect(escapeGrep).toMatchObject({ kind: 'deny' })
    const escapeImage = await call('read_image', { file_path: '../../etc/passwd' }, { sessionId: aliceSessionId, cwd: aliceRoot })
    expect(escapeImage).toMatchObject({ kind: 'deny' })
    // cwd 缺失(只有 session.id,无 header.cwd)→ deny
    const noCwd = await call('read', { file_path: 'sub/file.txt' }, { sessionId: aliceSessionId })
    expect(denyReason(noCwd)).toContain('无法解析会话工作目录')
    // cwd 非绝对 → deny
    const relCwd = await call('read', { file_path: 'sub/file.txt' }, { sessionId: aliceSessionId, cwd: 'relative/cwd' })
    expect(denyReason(relCwd)).toContain('无法解析会话工作目录')
    // cwd 在账号根外 → deny(相对路径不得借根外 cwd 逃逸)
    const outsideCwd = await call('read', { file_path: 'file.txt' }, { sessionId: aliceSessionId, cwd: bobRoot })
    expect(denyReason(outsideCwd)).toContain('必须在你的目录')
    const outsideCwd2 = await call('glob', { pattern: '*', path: '.' }, { sessionId: aliceSessionId, cwd: '/etc' })
    expect(outsideCwd2).toMatchObject({ kind: 'deny' })
    expect(audit).toHaveBeenCalledTimes(8)
    expect(audit).toHaveBeenCalledWith({ tool: 'read', path: 'sub/file.txt', decision: 'deny' })
  })

  it('相对路径:bash workdir / terminal_open cwd 同样按 cwd 解析并校验', async () => {
    const { call } = setup()
    expect(await call('bash', { command: 'x', workdir: 'sub' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toEqual({ kind: 'allow' })
    expect(await call('bash', { command: 'x', workdir: '../bob' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toMatchObject({ kind: 'deny' })
    expect(await call('terminal_open', { type: 'shell', cwd: 'sub' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toEqual({ kind: 'allow' })
    expect(await call('terminal_open', { type: 'shell', cwd: '../bob' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toMatchObject({ kind: 'deny' })
    expect(await call('write', { file_path: 'sub/a.txt' }, { sessionId: aliceSessionId })).toMatchObject({ kind: 'deny' })
  })

  it('deps.sessionCwd 优先于 header.cwd(workingDirectory projection 注入点)', async () => {
    const seen: string[] = []
    const { call } = setup({
      sessionCwd: (exec) => {
        seen.push(exec.name)
        return exec.name === 'read' ? aliceRoot : undefined
      },
    })
    // header.cwd 缺失,但 sessionCwd 给出账号根 → 放行
    expect(await call('read', { file_path: 'sub/file.txt' }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    // sessionCwd 返回 undefined:即使 header.cwd 存在也不回退(由注入方负责完整解析)
    expect(await call('glob', { pattern: '*', path: '.' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toMatchObject({ kind: 'deny' })
    expect(seen).toEqual(['read', 'glob'])
  })

  it('符号链接:路径本身指向根外 deny;父目录 symlink 指向根外 deny;指向根内 allow', async () => {
    const { call } = setup()
    const outside = join(dir, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    writeFileSync(join(aliceRoot, 'real.txt'), 'real')
    symlinkSync(join(outside, 'secret.txt'), join(aliceRoot, 'link-file.txt'))
    symlinkSync(outside, join(aliceRoot, 'escape'))
    symlinkSync(join(aliceRoot, 'real.txt'), join(aliceRoot, 'link-inside.txt'))
    // 路径本身是 symlink 指向根外
    for (const tool of ['read', 'read_image']) {
      const r = await call(tool, { file_path: join(aliceRoot, 'link-file.txt') }, { sessionId: aliceSessionId })
      expect(denyReason(r)).toContain('必须在你的目录')
    }
    expect(await call('document_render', { input: join(aliceRoot, 'link-file.txt') }, { sessionId: aliceSessionId })).toMatchObject({ kind: 'deny' })
    expect(await call('document_render', { input: join(aliceRoot, 'escape', 'secret.txt') }, { sessionId: aliceSessionId })).toMatchObject({ kind: 'deny' })
    // 父目录是 symlink 指向根外
    expect(await call('read', { file_path: join(aliceRoot, 'escape', 'secret.txt') }, { sessionId: aliceSessionId })).toMatchObject({ kind: 'deny' })
    expect(await call('glob', { pattern: '**/*', path: join(aliceRoot, 'escape') }, { sessionId: aliceSessionId })).toMatchObject({ kind: 'deny' })
    expect(await call('grep', { pattern: 'x', path: join(aliceRoot, 'escape', 'secret.txt') }, { sessionId: aliceSessionId })).toMatchObject({ kind: 'deny' })
    // 经 symlink 相对路径越界也 deny
    expect(await call('read', { file_path: 'escape/secret.txt' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toMatchObject({ kind: 'deny' })
    // 指向根内的 symlink 无害 → 放行
    expect(await call('read', { file_path: join(aliceRoot, 'link-inside.txt') }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
  })

  it('只读资源目录:read/read_image/glob/grep 放行;其内 symlink 越界 deny;write/edit/其他工具拒绝', async () => {
    const { call } = setup()
    expect(await call('read', { file_path: join(readOnlyDir, 'SKILL.md') }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('read', { file_path: join(readOnlyDir, 'references', 'ref.md') }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('read_image', { file_path: join(readOnlyDir, 'pic.png') }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('glob', { pattern: '**/*.md', path: readOnlyDir }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('grep', { pattern: 'doc', path: join(readOnlyDir, 'references') }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
    expect(await call('document_convert', { input: join(readOnlyDir, 'SKILL.md'), format: 'pdf' }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })

    // 只读目录内符号链接指向根外 → deny
    const outside = join(dir, 'ro-outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    symlinkSync(join(outside, 'secret.txt'), join(readOnlyDir, 'leak.md'))
    expect(await call('read', { file_path: join(readOnlyDir, 'leak.md') }, { sessionId: aliceSessionId })).toMatchObject({ kind: 'deny' })
    expect(await call('grep', { pattern: 'x', path: join(readOnlyDir, 'leak.md') }, { sessionId: aliceSessionId })).toMatchObject({ kind: 'deny' })

    // 只读目录只对读类工具放行:write/edit/bash/terminal_open 均按账号根判定 deny
    for (const [tool, args] of [
      ['write', { file_path: join(readOnlyDir, 'SKILL.md'), content: 'x' }],
      ['edit', { file_path: join(readOnlyDir, 'SKILL.md'), old_string: 'a', new_string: 'b' }],
      ['bash', { command: 'x', workdir: readOnlyDir }],
      ['terminal_open', { type: 'shell', cwd: readOnlyDir }],
    ] as const) {
      const r = await call(tool, args, { sessionId: aliceSessionId })
      expect(denyReason(r), tool).toContain('必须在你的目录')
      expect(denyReason(r)).not.toContain('只读资源目录')
    }
    // 读类工具越界文案提示只读资源目录
    const deniedRead = await call('read', { file_path: '/data/access/users.db' }, { sessionId: aliceSessionId })
    expect(denyReason(deniedRead)).toContain('只读资源目录')
  })

  it('无 session / 无 owner / 无账号:保持放行(登记残留风险,不放宽不收紧)', async () => {
    const { call } = setup()
    expect(await call('read', { file_path: '/etc/passwd' })).toEqual({ kind: 'allow' })
    expect(await call('read', { file_path: '/etc/passwd' }, { sessionId: 's-unknown' })).toEqual({ kind: 'allow' })
    const noAccount = setup({ accountOf: () => undefined })
    expect(await noAccount.call('read', { file_path: '/etc/passwd' }, { sessionId: aliceSessionId })).toEqual({ kind: 'allow' })
  })

  it('三种权限档 + 降级模式结果一致(同一钩子,不读档位/降级开关/完全访问开关)', async () => {
    const scenarios: Array<[string, Record<string, unknown>]> = [
      ['read', { file_path: join(aliceRoot, 'a.txt') }],
      ['read', { file_path: '/data/access/users.db' }],
      ['read', { file_path: join(readOnlyDir, 'SKILL.md') }],
      ['read', { file_path: '../bob/x' }],
      ['glob', { pattern: '*', path: bobRoot }],
      ['write', { file_path: join(readOnlyDir, 'SKILL.md') }],
    ]
    const runAll = async (mode: string): Promise<string[]> => {
      vi.stubEnv('ETERNA_ALLOW_FULL_ACCESS', mode === 'danger-full-access' ? '1' : '0')
      vi.stubEnv('ETERNA_DEGRADED_MODE', mode === 'degraded' || mode === 'danger-full-access' ? '1' : '0')
      const { call } = setup()
      const out: string[] = []
      for (const [tool, args] of scenarios) {
        const result = await call(tool, args, { sessionId: aliceSessionId, cwd: aliceRoot })
        out.push(result && typeof result === 'object' && 'kind' in result ? (result as { kind: string }).kind : 'unknown')
      }
      return out
    }
    const baseline = await runAll('workspace-write')
    expect(baseline).toEqual(['allow', 'deny', 'allow', 'deny', 'deny', 'deny'])
    for (const mode of ['read-only', 'danger-full-access', 'degraded']) {
      expect(await runAll(mode), mode).toEqual(baseline)
    }
  })

  it('A1:`~` 家目录前缀路径一律拒绝(read/read_image/document_*/write/edit/bash/pwsh/terminal_open/glob/grep,含 ~user),普通相对路径不回归', async () => {
    expect(hasHomePrefix('~')).toBe(true)
    expect(hasHomePrefix('~/x')).toBe(true)
    expect(hasHomePrefix('~\\..')).toBe(true)
    expect(hasHomePrefix('~root/.ssh/id_rsa')).toBe(true)
    expect(hasHomePrefix('/tmp/a')).toBe(false)
    expect(HOME_PREFIX_DENIED_REASON).toContain('~')
    const { call } = setup()
    const inputs: Array<[string, Record<string, unknown>, string]> = [
      ['read', { file_path: '~' }, '~'],
      ['read', { file_path: '~/../data/access/users.db' }, '~/../data/access/users.db'],
      ['read', { file_path: '~/x' }, '~/x'],
      ['read', { file_path: '~\\..' }, '~\\..'],
      ['read', { file_path: '~root/secret' }, '~root/secret'],
      ['read_image', { file_path: '~/../data/a.png' }, '~/../data/a.png'],
      ['read_image', { file_path: '~root/a.png' }, '~root/a.png'],
      ['document_render', { input: '~/../data/a.pdf' }, '~/../data/a.pdf'],
      ['document_convert', { input: '~/a.docx', format: 'pdf' }, '~/a.docx'],
      ['document_recalculate', { input: '~\\..\\b.xlsx', format: 'xlsx' }, '~\\..\\b.xlsx'],
      ['write', { file_path: '~/../data/x', content: 'x' }, '~/../data/x'],
      ['edit', { file_path: '~/x', old_string: 'a', new_string: 'b' }, '~/x'],
      ['bash', { command: 'x', workdir: '~/../x' }, '~/../x'],
      ['bash', { command: 'x', workdir: '~root' }, '~root'],
      ['pwsh', { command: 'x', workdir: '~\\..\\x' }, '~\\..\\x'],
      ['terminal_open', { type: 'shell', cwd: '~/x' }, '~/x'],
      ['terminal_open', { type: 'shell', cwd: '~root' }, '~root'],
      ['glob', { pattern: '**/*', path: '~/x' }, '~/x'],
      ['grep', { pattern: 'x', path: '~root/secret' }, '~root/secret'],
    ]
    audit.mockClear()
    for (const [tool, args, raw] of inputs) {
      const result = await call(tool, args, { sessionId: aliceSessionId, cwd: aliceRoot })
      expect(denyReason(result), `${tool} ${raw}`).toContain(HOME_PREFIX_DENIED_REASON)
      expect(denyReason(result)).toContain(tool)
      expect(denyReason(result)).not.toContain('必须在你的目录')
      expect(audit).toHaveBeenCalledWith({ tool, path: raw, decision: 'deny' })
    }
    expect(audit).toHaveBeenCalledTimes(inputs.length)
    // 回归:普通相对路径(含 `..` 未越界)照常放行;越界仍由 withinRoot 拒绝
    audit.mockClear()
    expect(await call('read', { file_path: 'sub/file.txt' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toEqual({ kind: 'allow' })
    expect(await call('write', { file_path: 'sub/a.txt' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toEqual({ kind: 'allow' })
    expect(await call('edit', { file_path: 'sub/a.txt' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toEqual({ kind: 'allow' })
    expect(await call('bash', { command: 'x', workdir: 'sub' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toEqual({ kind: 'allow' })
    expect(await call('glob', { pattern: '*', path: 'sub' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toEqual({ kind: 'allow' })
    expect(await call('document_render', { input: 'sub/a.pdf' }, { sessionId: aliceSessionId, cwd: aliceRoot })).toEqual({ kind: 'allow' })
    expect(audit).not.toHaveBeenCalled()
  })

  it('A1:根内 symlink 指根外 + `/..` → deny(物理语义,旧词法折叠会误放行),并记录审计字段', async () => {
    const { call } = setup()
    const outside = join(dir, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(dir, 'outside-secret.txt'), 'secret')
    symlinkSync(outside, join(aliceRoot, 'escape'))
    audit.mockClear()
    const cases = [
      ['read', { file_path: `${aliceRoot}/escape/../outside-secret.txt` }, `${aliceRoot}/escape/../outside-secret.txt`],
      ['write', { file_path: `${aliceRoot}/escape/../outside-secret.txt`, content: 'x' }, `${aliceRoot}/escape/../outside-secret.txt`],
      ['document_render', { input: `${aliceRoot}/escape/../outside-secret.txt` }, `${aliceRoot}/escape/../outside-secret.txt`],
      ['glob', { pattern: '*', path: `${aliceRoot}/escape/../outside` }, `${aliceRoot}/escape/../outside`],
      ['grep', { pattern: 'x', path: `${aliceRoot}/escape/../outside` }, `${aliceRoot}/escape/../outside`],
      ['bash', { command: 'x', workdir: `${aliceRoot}/escape/../outside` }, `${aliceRoot}/escape/../outside`],
      ['terminal_open', { type: 'shell', cwd: `${aliceRoot}/escape/../outside` }, `${aliceRoot}/escape/../outside`],
    ] as const
    for (const [tool, args, raw] of cases) {
      const r = await call(tool, args, { sessionId: aliceSessionId })
      expect(r, tool).toMatchObject({ kind: 'deny' })
      expect(denyReason(r), tool).toContain('必须在你的目录')
      expect(audit, tool).toHaveBeenCalledWith({ tool, path: raw, decision: 'deny' })
    }
    expect(audit).toHaveBeenCalledTimes(cases.length)
  })

  it('B-1:省略 path 的 glob/grep 以上游会话工作区(header.cwd)为 cwd——cwd 若逃出根外钳制按设计放行,故必须由 session/create 拒绝根外 cwd', async () => {
    const { call } = setup()
    const outside = join(dir, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    // 上游 search-core 以 header.cwd 为 rg cwd;钳制 extractClampPaths 对缺省 path 返回 []
    expect(extractClampPaths('glob', { pattern: '**/*' })).toEqual([])
    expect(extractClampPaths('grep', { pattern: 'secret' })).toEqual([])
    audit.mockClear()
    // 若 session/create 的 cwd 校验被绕过写入根外 header.cwd,省略 path 的 glob/grep 会原样放行
    // (无法从工具参数侧兜底)——B-1 的修复点即 session/create 用物理语义校验原始 cwd 并拒绝。
    expect(await call('glob', { pattern: '**/*' }, { sessionId: aliceSessionId, cwd: outside })).toEqual({ kind: 'allow' })
    expect(await call('grep', { pattern: 'secret' }, { sessionId: aliceSessionId, cwd: outside })).toEqual({ kind: 'allow' })
    expect(audit).not.toHaveBeenCalled()
    // 对照:显式传根外 path(即使 cwd 在根内)必拒并审计
    expect(await call('glob', { pattern: '**/*', path: outside }, { sessionId: aliceSessionId, cwd: aliceRoot })).toMatchObject({ kind: 'deny' })
    expect(audit).toHaveBeenCalledWith({ tool: 'glob', path: outside, decision: 'deny' })
  })

  it('根内 symlink 指根外 → deny(realpath 实解析,write/edit 回归)', async () => {
    const { call } = setup()
    const outside = join(dir, 'outside')
    mkdirSync(outside, { recursive: true })
    symlinkSync(outside, join(aliceRoot, 'escape'))
    const r = await call('write', { file_path: join(aliceRoot, 'escape', 'x.txt') }, { sessionId: aliceSessionId })
    expect(r).toMatchObject({ kind: 'deny' })
  })
})

describe('T3:installSandboxBoundary', () => {
  let dir: string
  let store: UserStore
  let deps: SandboxDeps

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-boundary-'))
    store = new UserStore(join(dir, 'users.db'))
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    store.recordSession('s-b1', alice.user.id, null)
    deps = {
      sessionOwner: id => store.sessionOwner(id),
      accountOf: id => store.getUserById(id)?.account,
      tenantRoot: join(dir, 'workspaces'),
    }
    mkdirSync(join(deps.tenantRoot, 'alice'), { recursive: true })
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('边界越出账号根 → 钳回账号根;边界在根内 → 保持;未归属 → 原样', () => {
    const original = vi.fn((request?: unknown) => ({
      mode: 'workspace-write',
      workspaceRoot: (request as { session?: { header?: { cwd?: string } } })?.session?.header?.cwd ?? '/data',
      sessionId: (request as { session?: { id?: string } })?.session?.id,
    }))
    const svc = { resolve: original }
    const dispose = installSandboxBoundary(deps, svc)
    expect(dispose).toBeDefined()
    const root = join(deps.tenantRoot, 'alice')
    const live = (id: string, cwd: string) => ({ id, header: { cwd }, snapshotEvents: () => [] })
    // cwd 漂移到根外 → 钳回账号根
    const drifted = (svc.resolve as (r?: unknown) => { workspaceRoot: string })({ session: live('s-b1', '/var') })
    expect(drifted.workspaceRoot).toBe(root)
    // cwd 在账号根内 → 保持
    const inside = (svc.resolve as (r?: unknown) => { workspaceRoot: string })({ session: live('s-b1', join(root, 'proj')) })
    expect(inside.workspaceRoot).toBe(join(root, 'proj'))
    // 未归属会话 → 原样
    const orphan = (svc.resolve as (r?: unknown) => { workspaceRoot: string })({ session: live('s-none', '/var') })
    expect(orphan.workspaceRoot).toBe('/var')
    dispose?.()
    // 行为断言:dispose 后不再钳回(漂移边界原样返回)
    const after = (svc.resolve as (r?: unknown) => { workspaceRoot: string })({ session: live('s-b1', '/var') })
    expect(after.workspaceRoot).toBe('/var')
  })

  it('TERM-006 伪会话({id} 无 snapshotEvents)→ 剥 session 解析并直接钳账号根,不把伪对象喂给上游', () => {
    // 回归锚:terminal 旧 T4 wrapper 传 {session:{id}} → 上游 overrideOf →
    // sessionProjections.cellFor 调 session.snapshotEvents() → TypeError。
    const original = vi.fn((request?: unknown) => {
      const session = (request as { session?: { snapshotEvents?: unknown } } | undefined)?.session
      // 断言:伪会话绝不透传(否则真实上游在这里就会崩)
      expect(session).toBeUndefined()
      return { mode: 'workspace-write', workspaceRoot: '/data' }
    })
    const svc = { resolve: original }
    const dispose = installSandboxBoundary(deps, svc)
    const root = join(deps.tenantRoot, 'alice')
    const resolved = (svc.resolve as (r?: unknown) => { workspaceRoot: string; sessionId?: string })({ session: { id: 's-b1' } })
    expect(resolved.workspaceRoot).toBe(root)
    expect(resolved.sessionId).toBe('s-b1')
    expect(original).toHaveBeenCalledTimes(1)
    dispose?.()
  })
})
