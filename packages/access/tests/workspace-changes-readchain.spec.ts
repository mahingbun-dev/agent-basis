/**
 * B-4 真实回放（设计 83 §6.2 / 开发 84 §2.2）：changes.diff 完整读链——
 * 上游 TurnRecorder/GitRunner 发起 git 子进程 → subprocess-drop 以账号 uid 包装并收拢
 * scratch 权限 → 真实 git 在私有 objects/index 写入快照 → root 侧从 0700 captures
 * 与私有快照对象读取并产出正常文本 diff。此前只有符号链接拒绝与 argv 形状断言，
 * 本条真正调用 diff 读接口断言输出内容。
 */
import { spawn as spawnChild, spawnSync } from 'node:child_process'
import { fstatSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installSubprocessDrop } from '../src/subprocess-drop.ts'
import { TurnRecorder } from '../../../node_modules/.pnpm/node_modules/@deepseek-ai/dsh-workspace-changes/src/recorder.ts'
import { GitRunner } from '../../../node_modules/.pnpm/node_modules/@deepseek-ai/dsh-workspace-changes/src/git.ts'

interface SpawnSpec {
  argv: string[]
  cwd?: string
  env?: Record<string, string | undefined>
  stdio?: { stdin?: 'ignore' | 'pipe' | { data: string }; stdout?: unknown; stderr?: unknown }
}

describe('workspace-changes changes.diff 读链真实回归（B-4）', () => {
  let dir: string
  let tenantRoot: string
  let aliceRoot: string
  let repo: string
  let gitPath: string
  let scratchRoot: string | undefined
  let disposed: Array<() => void>
  let recorder: TurnRecorder | undefined
  let warnings: string[]
  let wrappedSpecs: SpawnSpec[]
  let chowns: Array<{ ino: number; uid: number; gid: number }>
  let service: { spawn: (this: unknown, spec: SpawnSpec) => unknown; spawnTerminal?: (...args: unknown[]) => unknown }

  const runGit = (cwd: string, ...args: string[]): void => {
    const result = spawnSync(gitPath, args, { cwd, encoding: 'utf8' })
    expect(result.status, `git ${args.join(' ')}: ${result.stderr}`).toBe(0)
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-changes-diff-')))
    tenantRoot = join(dir, 'workspaces')
    aliceRoot = join(tenantRoot, 'alice')
    repo = join(aliceRoot, 'repo')
    mkdirSync(join(aliceRoot, '.tmp'), { recursive: true })
    mkdirSync(repo, { recursive: true })
    gitPath = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim()
    expect(gitPath.startsWith('/')).toBe(true)
    warnings = []
    wrappedSpecs = []
    chowns = []
    disposed = []
    scratchRoot = undefined
    recorder = undefined
    runGit(repo, 'init', '-q')
    runGit(repo, 'config', 'user.email', 'alice@example.test')
    runGit(repo, 'config', 'user.name', 'Alice')
    writeFileSync(join(repo, 'notes.txt'), 'alpha\nbeta\n')
    writeFileSync(join(repo, '.gitignore'), '*.log\n')
    runGit(repo, 'add', '.')
    runGit(repo, 'commit', '-q', '-m', 'baseline')
  })

  afterEach(async () => {
    await recorder?.dispose()
    for (const fn of disposed.reverse()) fn()
    rmSync(dir, { recursive: true, force: true })
  })

  it('真实 git 子进程写私有 objects/index，root 侧读快照与 captures 产出正常 changes.diff', async () => {
    const log: string[] = []
    const launcher = join(dir, 'landlock-run')
    const resolveAccountForPath = (path: string): { account: string; uid: number; gid: number } | undefined =>
      path === aliceRoot || path.startsWith(`${aliceRoot}/`)
        ? { account: 'alice', uid: 1001, gid: 1001 }
        : undefined

    service = {
      spawn(rawSpec: unknown): unknown {
        const spec = rawSpec as SpawnSpec
        wrappedSpecs.push(spec)
        const argv = spec.argv
        expect(argv.slice(0, 5)).toEqual(['setpriv', '--reuid=1001', '--regid=1001', '--clear-groups', '--'])
        expect(argv[5]).toBe(launcher)
        const launcherIndex = argv.indexOf(launcher)
        const separator = argv.indexOf('--', launcherIndex)
        expect(separator).toBeGreaterThan(launcherIndex)
        const grants = argv.slice(launcherIndex + 1, separator)
        expect(grants.slice(0, 6)).toEqual(['--ro', '/', '--rw', '/dev/null', '--rw', aliceRoot])
        if (grants.length > 6) {
          expect(grants[6]).toBe('--rw')
          const grantedScratch = grants[7]
          expect(grantedScratch).toBeDefined()
          expect(grantedScratch?.startsWith(join(dir, 'tmp', 'dsh-workspace-changes-'))).toBe(true)
          scratchRoot = grantedScratch
        }
        const gitArgv = argv.slice(separator + 1)
        expect(gitArgv[0]).toBe(gitPath)
        expect(spec.cwd).toBe(repo)
        const env: Record<string, string> = {}
        for (const [key, value] of Object.entries(spec.env ?? {})) {
          if (typeof value === 'string') env[key] = value
        }
        expect(env['HOME']).toBe(aliceRoot)
        expect(env['GIT_DIR']).toBeUndefined()
        expect(env['SECRET_TOKEN']).toBeUndefined()
        const child = spawnChild(gitArgv[0] as string, gitArgv.slice(1), { cwd: spec.cwd, env })
        let stdout = Buffer.alloc(0)
        let stderr = Buffer.alloc(0)
        child.stdout.on('data', (chunk: Buffer) => { stdout = Buffer.concat([stdout, chunk]) })
        child.stderr.on('data', (chunk: Buffer) => { stderr = Buffer.concat([stderr, chunk]) })
        const stdin = spec.stdio?.stdin
        if (stdin !== undefined && typeof stdin === 'object' && typeof stdin.data === 'string') child.stdin.end(stdin.data)
        else child.stdin.end()
        const done = new Promise<{ exitCode: number | null }>((resolveDone, rejectDone) => {
          child.on('error', rejectDone)
          child.on('close', (code) => { resolveDone({ exitCode: code }) })
        })
        return {
          pid: child.pid,
          done,
          collected: {
            stdout: {
              readFrom: (from: number) => ({ text: stdout.subarray(from).toString('utf8'), lossy: false }),
            },
            stderr: {
              readFrom: (from: number) => ({ text: stderr.subarray(from).toString('utf8'), lossy: false }),
            },
          },
        }
      },
    }
    const disposeDrop = installSubprocessDrop(
      { reflect: { get: (name: string): unknown => (name === 'subprocess' ? service : undefined) } },
      {
        tenantRoot,
        sessionOwner: () => undefined,
        accountOf: () => undefined,
        identityOf: () => undefined,
        resolveAccountForPath,
        fchown: (fd, uid, gid) => { chowns.push({ ino: fstatSync(fd).ino, uid, gid }) },
        landlockLauncher: launcher,
        env: { ETERNA_DEGRADED_MODE: '0' },
        parentEnv: {
          PATH: '/usr/bin:/bin',
          LANG: 'zh_CN.UTF-8',
          TZ: 'Asia/Shanghai',
          DSH_HOME: '/data',
          FOO: 'from-root',
          SECRET_TOKEN: 'should-not-leak',
        },
        log: (message) => { log.push(message) },
      },
    )
    if (disposeDrop !== undefined) disposed.push(disposeDrop)

    const tempRoot = join(dir, 'tmp')
    mkdirSync(tempRoot, { recursive: true })
    let nextSeq = 10
    const appended: Array<{ seq: number; type: string }> = []
    const fakeSession = {
      append(type: string, data: unknown) {
        const event = { seq: nextSeq++, type, data }
        appended.push(event)
        return event
      },
    }
    const runner = new GitRunner(
      service as unknown as ConstructorParameters<typeof GitRunner>[0],
      gitPath,
      { timeoutMs: 15_000, outputMaxBytes: 1024 * 1024 },
    )
    recorder = new TurnRecorder(
      fakeSession as unknown as ConstructorParameters<typeof TurnRecorder>[0],
      repo,
      {
        git: Promise.resolve(runner),
        tempRoot,
        maxFiles: 64,
        maxFileBytes: 1024 * 1024,
        diffTimeoutMs: 5_000,
        warn: (message) => { warnings.push(message) },
      },
    )

    // 1) 回合开始的基线快照（真实 git rev-parse/add/write-tree）
    recorder.start(1)
    await recorder.settled()

    // 2) 普通快照路径：修改已跟踪文件、新增未跟踪文件
    writeFileSync(join(repo, 'notes.txt'), 'alpha\nGAMMA\n')
    writeFileSync(join(repo, 'created.txt'), 'fresh\n')

    // 3) captures 路径：被 .gitignore 忽略的文件由文件工具修改，快照不覆盖，前后端均从 0700 captures 读取
    const ignoredFile = join(repo, 'build.log')
    writeFileSync(ignoredFile, 'before log\n')
    recorder.capture(ignoredFile)
    await recorder.settled()
    writeFileSync(ignoredFile, 'after log\n')

    recorder.observe({ seq: 5, data: { turn: 1 } } as unknown as Parameters<TurnRecorder['observe']>[0])
    await recorder.stopping(1)
    expect(warnings).toEqual([])

    const event = appended[0]
    expect(event?.type).toBe('workspace/changes')
    const summary = recorder.summary(event?.seq ?? -1)
    expect(summary?.snapshot).toBeDefined()
    const paths = (summary?.files ?? []).map(file => file.path)
    expect(paths).toEqual(expect.arrayContaining(['notes.txt', 'created.txt', 'build.log']))
    expect(summary?.total).toBe(3)

    const diffOf = async (path: string) => {
      const index = (summary?.files ?? []).findIndex(file => file.path === path)
      expect(index).toBeGreaterThanOrEqual(0)
      return recorder?.diff(event?.seq ?? -1, index, AbortSignal.timeout(5_000))
    }

    // 4) 通过 changes.diff 读接口断言普通快照内容
    const notesDiff = await diffOf('notes.txt')
    expect(notesDiff?.kind).toBe('text')
    if (notesDiff?.kind === 'text') {
      const lines = notesDiff.hunks.flatMap(hunk => hunk.lines)
      expect(lines).toContain('-beta')
      expect(lines).toContain('+GAMMA')
      expect(notesDiff.before).toBe(true)
      expect(notesDiff.after).toBe(true)
    }
    const createdDiff = await diffOf('created.txt')
    expect(createdDiff?.kind).toBe('text')
    if (createdDiff?.kind === 'text') {
      expect(createdDiff.before).toBe(false)
      expect(createdDiff.after).toBe(true)
      expect(createdDiff.hunks.flatMap(hunk => hunk.lines)).toContain('+fresh')
    }

    // 5) captures 路径：diff 从 root 私有 captures 目录读出修改前后内容
    const logDiff = await diffOf('build.log')
    expect(logDiff?.kind).toBe('text')
    if (logDiff?.kind === 'text') {
      const lines = logDiff.hunks.flatMap(hunk => hunk.lines)
      expect(lines).toContain('-before log')
      expect(lines).toContain('+after log')
    }

    // 6) 权限与写入身份：scratch 根 root 属主 0711，objects/index 交租户，captures root 私有 0700 且未 chown
    expect(scratchRoot).toBeDefined()
    const scratch = scratchRoot as string
    expect(statSync(scratch).mode & 0o777).toBe(0o711)
    const objects = join(scratch, 'objects')
    const captures = join(scratch, 'captures')
    expect(statSync(objects).mode & 0o777).toBe(0o700)
    expect(statSync(captures).mode & 0o777).toBe(0o700)
    expect(readdirSync(captures).length).toBeGreaterThanOrEqual(2)
    expect(chowns.some(row => row.ino === lstatSync(objects).ino && row.uid === 1001 && row.gid === 1001)).toBe(true)
    expect(chowns.some(row => row.ino === lstatSync(scratch).ino)).toBe(false)
    expect(chowns.some(row => row.ino === lstatSync(captures).ino)).toBe(false)
    expect(chowns.every(row => row.uid === 1001 && row.gid === 1001)).toBe(true)
    const subcommands = wrappedSpecs.map((spec) => {
      const launcherIndex = spec.argv.indexOf(launcher)
      const separator = spec.argv.indexOf('--', launcherIndex)
      return spec.argv[separator + 2]
    })
    expect(subcommands).toEqual(expect.arrayContaining(['rev-parse', 'add', 'write-tree', 'diff-tree', 'check-ignore', 'ls-tree', 'cat-file']))
    expect(log.join('\n')).toContain('workspace-changes-git account=alice')
  })
})
