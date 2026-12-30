/**
 * T1(G4 修复):withinRoot symlink 越根矩阵——经 directoryPicker/list 守卫路由实测。
 * ≥5 例:根内 symlink→根外(拒)/根内 symlink→根内(放)/.. 串联(拒)/绝对路径逃逸(拒)/普通路径(放)。
 * 物理语义(#261 A1/#264 B-2 统一实现):逐段解析 symlink、`..` 作用于已解析真实父目录;
 * 路径不存在时缺失尾按字面接续(缺失段后出现 `..`/ENOTDIR 一律 fail-closed)。
 */
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { registerTenantGuards, type TenantFetchRegistry } from '../src/tenant.ts'

describe('T1(G4):symlink 越根矩阵', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let routes: Map<string, { fetch: (request: Request) => Promise<Response> }>
  let aliceId: number
  let root: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-symlink-'))
    store = new UserStore(join(dir, 'users.db'))
    routes = new Map()
    session = new SessionService(Buffer.from('tenant-secret-tenant-secret-000'))
    root = join(dir, 'workspaces')
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    aliceId = alice.user.id
    // 夹具树:
    //   root/alice/{inside-a, inside-b}          用户根内真实目录
    //   root/alice/escape-link → dir/outside     根内 symlink 指根外(逃逸面)
    //   root/alice/link-to-b → root/alice/inside-b  根内 symlink 指根内(无害)
    //   dir/outside/{secret.txt}                 根外目标
    mkdirSync(join(root, 'alice', 'inside-a'), { recursive: true })
    mkdirSync(join(root, 'alice', 'inside-b'), { recursive: true })
    mkdirSync(join(dir, 'outside'), { recursive: true })
    writeFileSync(join(dir, 'outside', 'secret.txt'), 'x')
    symlinkSync(join(dir, 'outside'), join(root, 'alice', 'escape-link'))
    symlinkSync(join(root, 'alice', 'inside-b'), join(root, 'alice', 'link-to-b'))
    const reflect = { get: (key: string): unknown => (key === 'directoryPickerController' ? { list: () => ({ entries: [] }) } : undefined) }
    const registry: TenantFetchRegistry = { register: (route) => { routes.set(route.path, route); return () => Promise.resolve() } }
    registerTenantGuards({ store, session, reflect, tenantRoot: root, audit: () => {} }, { fetch: registry })
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function pickerList(path: string) {
    const handler = routes.get('/api/directoryPicker/list')
    if (handler === undefined) throw new Error('route missing')
    const cookie = `eterna_session=${session.issue({ userId: aliceId, passwordVersion: store.getUserById(aliceId)?.passwordVersion ?? 1 })}`
    const response = await handler.fetch(new Request('http://app.local/api/directoryPicker/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: 't1', method: 'directoryPicker/list', payload: { args: { path } } }),
    }))
    const result = JSON.parse(await response.text()) as Record<string, unknown>
    return result
  }

  it('根内 symlink 指向根外 → 拒绝(逃逸面被 realpath 解析识破)', async () => {
    const r = await pickerList(join(root, 'alice', 'escape-link'))
    expect(JSON.stringify(r)).toContain('tenant/denied')
  })
  it('根内 symlink 指向根内子目录 → 放行(无害别名)', async () => {
    const r = await pickerList(join(root, 'alice', 'link-to-b'))
    expect(JSON.stringify(r)).not.toContain('tenant/denied')
  })
  it('.. 串联逃逸 → 拒绝', async () => {
    const r = await pickerList(join(root, 'alice', '..', '..', 'outside'))
    expect(JSON.stringify(r)).toContain('tenant/denied')
  })
  it('绝对路径逃逸 → 拒绝', async () => {
    const r = await pickerList(join(dir, 'outside'))
    expect(JSON.stringify(r)).toContain('tenant/denied')
  })
  it('普通根内路径 → 放行(对照)', async () => {
    const r = await pickerList(join(root, 'alice', 'inside-a'))
    expect(JSON.stringify(r)).not.toContain('tenant/denied')
  })
  it('不存在的根内路径仍按 resolve 判定放行(守卫只管边界,存在性归上游)', async () => {
    const r = await pickerList(join(root, 'alice', 'not-yet-created'))
    expect(JSON.stringify(r)).not.toContain('tenant/denied')
  })
})

describe('B-2:withinRoot / resolvePhysical / resolvePhysicalTarget 物理语义矩阵', () => {
  it('根内 symlink 指向根外 + ../ 拒绝;词法 resolve 不得折回根内', async () => {
    const { withinRoot } = await import('../src/within-root.ts')
    const dir = mkdtempSync(join(tmpdir(), 'eterna-within-root-'))
    try {
      const root = join(dir, 'workspaces')
      mkdirSync(join(root, 'alice'), { recursive: true })
      mkdirSync(join(dir, 'outside'), { recursive: true })
      writeFileSync(join(dir, 'secret.txt'), 'secret')
      symlinkSync(join(dir, 'outside'), join(root, 'alice', 'escape-link'))
      expect(withinRoot(`${root}/alice/escape-link/../secret.txt`, root)).toBe(false)
      expect(withinRoot(`${root}/alice/escape-link/../outside/secret.txt`, root)).toBe(false)
      symlinkSync('/', join(root, 'alice', 'link-to-root'))
      expect(withinRoot(`${root}/alice/link-to-root/../etc`, root)).toBe(false)
      expect(withinRoot(`${root}/alice/link-to-root/../etc/passwd`, root)).toBe(false)
      expect(withinRoot(`${root}/alice/../../outside`, root)).toBe(false)
      expect(withinRoot(join(root, 'alice', 'inside.txt'), root)).toBe(true)
      writeFileSync(join(root, 'alice', 'real.txt'), 'x')
      symlinkSync(join(root, 'alice', 'real.txt'), join(root, 'alice', 'link-inside.txt'))
      expect(withinRoot(join(root, 'alice', 'link-inside.txt'), root)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('符号链接环 → 拒绝(计数跨递归共享,不栈溢出)', async () => {
    const { withinRoot, resolvePhysical } = await import('../src/within-root.ts')
    const dir = mkdtempSync(join(tmpdir(), 'eterna-within-loop-'))
    try {
      const root = join(dir, 'root')
      mkdirSync(join(root, 'a'), { recursive: true })
      symlinkSync(join(root, 'a', 'b'), join(root, 'a', 'b'))
      expect(withinRoot(join(root, 'a', 'b', 'x'), root)).toBe(false)
      mkdirSync(join(root, 'loop'), { recursive: true })
      symlinkSync(join(root, 'loop', 'b'), join(root, 'loop', 'a'))
      symlinkSync(join(root, 'loop', 'a'), join(root, 'loop', 'b'))
      expect(withinRoot(join(root, 'loop', 'a', 'x'), root)).toBe(false)
      expect(resolvePhysical(join(root, 'a', 'b', 'x'))).toBeUndefined()
      expect(resolvePhysical(join(root, 'loop', 'a', 'x'))).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('相对目标 symlink:相对根外逃逸拒绝;相对根内别名放行', async () => {
    const { withinRoot, resolvePhysical } = await import('../src/within-root.ts')
    const dir = mkdtempSync(join(tmpdir(), 'eterna-within-rel-'))
    try {
      const root = join(dir, 'workspaces')
      mkdirSync(join(root, 'alice', 'inside-b'), { recursive: true })
      mkdirSync(join(dir, 'outside'), { recursive: true })
      writeFileSync(join(dir, 'secret.txt'), 'secret')
      symlinkSync('../../outside', join(root, 'alice', 'rel-escape'))
      symlinkSync('inside-b', join(root, 'alice', 'rel-inside'))
      expect(withinRoot(`${root}/alice/rel-escape/../secret.txt`, root)).toBe(false)
      expect(withinRoot(join(root, 'alice', 'rel-escape'), root)).toBe(false)
      expect(withinRoot(join(root, 'alice', 'rel-inside'), root)).toBe(true)
      expect(withinRoot(join(root, 'alice', 'rel-inside', 'nested.txt'), root)).toBe(true)
      expect(resolvePhysical(join(root, 'alice', 'rel-escape'))).toBe(realpathSync(join(dir, 'outside')))
      expect(resolvePhysical(`${root}/alice/rel-escape/../secret.txt`)).toBe(realpathSync(join(dir, 'secret.txt')))
      expect(resolvePhysical(join(root, 'alice', 'rel-inside'))).toBe(realpathSync(join(root, 'alice', 'inside-b')))
      expect(resolvePhysical(join(root, 'alice', 'rel-inside', 'nested.txt')))
        .toBe(join(realpathSync(join(root, 'alice', 'inside-b')), 'nested.txt'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('MAX_SYMLINKS 精确边界:40 层放行、41 层拒绝(链尾均在根内)', async () => {
    const { withinRoot, resolvePhysical } = await import('../src/within-root.ts')
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-within-max-')))
    try {
      const root = join(dir, 'root')
      mkdirSync(join(root, 'real'), { recursive: true })
      const build = (prefix: string, count: number): string => {
        let prev = join(root, 'real')
        let last = ''
        for (let i = 0; i < count; i++) {
          last = join(root, `${prefix}${i}`)
          symlinkSync(prev, last)
          prev = last
        }
        return last
      }
      const chain40 = build('c40-', 40)
      const chain41 = build('c41-', 41)
      expect(withinRoot(chain40, root)).toBe(true)
      expect(withinRoot(chain41, root)).toBe(false)
      expect(resolvePhysical(chain40)).toBe(join(root, 'real'))
      expect(resolvePhysical(chain41)).toBeUndefined()
      expect(withinRoot(join(root, 'real'), root)).toBe(true)
      expect(resolvePhysical(join(root, 'real'))).toBe(join(root, 'real'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('缺失祖先目录后跟 ../ 一律 fail-closed;纯缺失尾按字面接续放行', async () => {
    const { withinRoot, resolvePhysical } = await import('../src/within-root.ts')
    const dir = mkdtempSync(join(tmpdir(), 'eterna-within-missing-'))
    try {
      const root = join(dir, 'root')
      mkdirSync(join(root, 'alice'), { recursive: true })
      expect(withinRoot(`${root}/alice/missing/..`, root)).toBe(false)
      expect(withinRoot(`${root}/alice/missing/../ok`, root)).toBe(false)
      expect(withinRoot(`${root}/alice/missing/../../outside`, root)).toBe(false)
      expect(withinRoot(`${root}/alice/missing/../../../outside`, root)).toBe(false)
      expect(withinRoot(`${root}/missing/..`, root)).toBe(false)
      expect(withinRoot(`${root}/missing/../..`, root)).toBe(false)
      expect(withinRoot(`${root}/alice/missing`, root)).toBe(true)
      expect(withinRoot(`${root}/alice/missing/new-file.txt`, root)).toBe(true)
      expect(withinRoot(`${root}/alice/missing/sub/new-file.txt`, root)).toBe(true)
      expect(withinRoot(`${root}/alice/missing/sub/../new-file.txt`, root)).toBe(false)
      expect(withinRoot(`${root}/alice/missing/sub/../../outside`, root)).toBe(false)
      expect(resolvePhysical(`${root}/alice/missing`)).toBe(join(realpathSync(dir), 'root', 'alice', 'missing'))
      expect(resolvePhysical(`${root}/alice/missing/new-file.txt`))
        .toBe(join(realpathSync(dir), 'root', 'alice', 'missing', 'new-file.txt'))
      expect(resolvePhysical(`${root}/alice/missing/..`)).toBeUndefined()
      expect(resolvePhysical(`${root}/alice/missing/sub/../x`)).toBeUndefined()
      mkdirSync(join(root, 'bob'), { recursive: true })
      expect(withinRoot(join(root, 'bob'), join(root, 'alice'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('ENOTDIR(父段是普通文件)按 FS_NOT_FOUND fail-closed', async () => {
    const { withinRoot, resolvePhysical, resolvePhysicalTarget, PhysicalPathError } = await import('../src/within-root.ts')
    const dir = mkdtempSync(join(tmpdir(), 'eterna-within-enotdir-'))
    try {
      const root = join(dir, 'root')
      mkdirSync(join(root, 'alice'), { recursive: true })
      writeFileSync(join(root, 'alice', 'file.txt'), 'x')
      expect(withinRoot(`${root}/alice/file.txt/child`, root)).toBe(false)
      expect(resolvePhysical(`${root}/alice/file.txt/child`)).toBeUndefined()
      expect(() => resolvePhysicalTarget(root, 'alice/file.txt/child')).toThrow(PhysicalPathError)
      try {
        resolvePhysicalTarget(root, 'alice/file.txt/child')
      } catch (error) {
        expect((error as { code?: string }).code).toBe('FS_NOT_FOUND')
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('相对输入不先词法折叠:相对 symlink 指根外 + .. 拒绝,相对根内放行', async () => {
    const { withinRoot, resolvePhysical } = await import('../src/within-root.ts')
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-within-relative-')))
    try {
      const root = join(dir, 'workspaces')
      mkdirSync(join(root, 'alice'), { recursive: true })
      mkdirSync(join(dir, 'outside'), { recursive: true })
      symlinkSync('/', join(root, 'alice', 'escape'))
      const raw = `${root}/alice/escape/../etc`
      expect(withinRoot(raw, root)).toBe(false)
      const relRoot = relative(process.cwd(), root)
      const relRaw = `${relRoot}/alice/escape/../etc`
      expect(withinRoot(relRaw, root)).toBe(false)
      const relInside = relative(process.cwd(), join(root, 'alice'))
      expect(withinRoot(relInside, root)).toBe(true)
      symlinkSync('../../outside', join(root, 'alice', 'rel-escape'))
      expect(withinRoot(`${root}/alice/rel-escape/..`, root)).toBe(false)
      expect(withinRoot(`${relRoot}/alice/rel-escape/..`, root)).toBe(false)
      expect(resolvePhysical(raw)).toBe(realpathSync('/etc'))
      expect(resolvePhysical(relRaw)).toBe(realpathSync('/etc'))
      expect(resolvePhysical(join(root, 'alice', 'escape'))).toBe('/')
      expect(resolvePhysical(join(root, 'alice', 'missing'))).toBe(join(root, 'alice', 'missing'))
      expect(resolvePhysical(`${root}/alice/missing/..`)).toBeUndefined()
      // 显式 cwd 基准:相对路径按调用方 cwd 锚定
      expect(withinRoot('alice/escape/../etc', root, root)).toBe(false)
      expect(withinRoot('alice', root, root)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('root 为文件系统根或空/相对 "." 显式拒绝;m-A 回归', async () => {
    const { withinRoot } = await import('../src/within-root.ts')
    expect(withinRoot('/etc/passwd', '/')).toBe(false)
    expect(withinRoot('/etc/passwd', '.')).toBe(false)
    expect(withinRoot('/etc/passwd', '')).toBe(false)
    expect(withinRoot('', '/')).toBe(false)
  })

  it('根前缀按 sep 边界比较:同名兄弟前缀目录不算根内', async () => {
    const { withinRoot } = await import('../src/within-root.ts')
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-within-prefix-')))
    try {
      const root = join(dir, 'root')
      const sibling = join(dir, 'root-evil')
      mkdirSync(root, { recursive: true })
      mkdirSync(sibling, { recursive: true })
      expect(withinRoot(join(root, 'a.txt'), root)).toBe(true)
      expect(withinRoot(join(sibling, 'a.txt'), root)).toBe(false)
      expect(withinRoot(sibling, root)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('displayPathFor 与上游同口径:win32 drive-relative / 相对 cwd / 保留 .. 拼写', async () => {
    const { displayPathFor } = await import('../src/within-root.ts')
    expect(displayPathFor('C:\\tenant\\alice', 'sub\\file.txt', 'win32')).toBe('C:\\tenant\\alice\\sub\\file.txt')
    // drive-relative cwd:`C:sub` 相对当前盘,上游直接 win32.resolve 沿 env.cwd
    const driveRel = displayPathFor('C:sub', 'x.txt', 'win32')
    expect(/^[A-Za-z]:\\/.test(driveRel)).toBe(true)
    expect(driveRel.endsWith('sub\\x.txt')).toBe(true)
    // 相对 cwd 基于 process.cwd()
    const rel = displayPathFor('rel-dir', 'file.txt', 'posix')
    expect(rel.startsWith(process.cwd())).toBe(true)
    // 含 .. 段的 POSIX 路径保留物理拼写,不词法折叠
    expect(displayPathFor('/root/alice', 'link/../etc', 'posix')).toBe('/root/alice/link/../etc')
    expect(displayPathFor('/root/alice', 'sub/file.txt', 'posix')).toBe('/root/alice/sub/file.txt')
  })

  it('win32 前缀大小写与 resolvePhysicalTarget win32 分支纯函数单测', async () => {
    const { withinRootResolved, resolvePhysicalTarget, PhysicalPathError } = await import('../src/within-root.ts')
    // win32 前缀比较忽略大小写 + sep 边界
    expect(withinRootResolved('C:\\Root\\Sub\\File.txt', 'c:\\root', 'win32')).toBe(true)
    expect(withinRootResolved('C:\\RootEval\\File.txt', 'c:\\root', 'win32')).toBe(false)
    // 文件系统根显式拒绝(不会因前缀包含而放行)
    expect(withinRootResolved('C:\\outside.txt', 'C:\\', 'win32')).toBe(false)
    // posix 保持大小写敏感
    expect(withinRootResolved('/root/file.txt', '/root', 'posix')).toBe(true)
    expect(withinRootResolved('/Root/file.txt', '/root', 'posix')).toBe(false)
    expect(withinRootResolved('/root-evil/file.txt', '/root', 'posix')).toBe(false)
    // resolvePhysicalTarget win32 分支:词法 resolve(.. 先折叠),缺失尾返回 display
    expect(resolvePhysicalTarget('C:\\tenant\\alice', '..\\outside.txt', 'win32')).toEqual({
      display: 'C:\\tenant\\outside.txt',
      real: 'C:\\tenant\\outside.txt',
    })
    expect(() => resolvePhysicalTarget('C:\\tenant', '   ', 'win32')).toThrow(PhysicalPathError)
  })
})

describe('A1:withinRoot 物理语义(不先词法折叠 ..)', () => {
  it('根内 symlink 指向根外 + /.. → 拒绝(旧词法 resolve 会折回根内误放行)', async () => {
    // 复刻守卫路由实测:root/alice/escape-link -> dir/outside;
    // 路径 root/alice/escape-link/../secret.txt 物理上是 dir/secret.txt(根外),
    // 词法 resolve 却折成 root/alice/secret.txt(根内)。
    const { withinRoot } = await import('../src/within-root.ts')
    const dir = mkdtempSync(join(tmpdir(), 'eterna-within-root-'))
    try {
      const root = join(dir, 'workspaces')
      mkdirSync(join(root, 'alice'), { recursive: true })
      mkdirSync(join(dir, 'outside'), { recursive: true })
      writeFileSync(join(dir, 'secret.txt'), 'secret')
      symlinkSync(join(dir, 'outside'), join(root, 'alice', 'escape-link'))
      // 物理语义:escape-link(-> dir/outside)/.. -> dir/secret.txt → 越界
      expect(withinRoot(`${root}/alice/escape-link/../secret.txt`, root)).toBe(false)
      // escape-link/../outside/secret.txt → dir/outside/secret.txt 同样越界
      expect(withinRoot(`${root}/alice/escape-link/../outside/secret.txt`, root)).toBe(false)
      // B-1 字面形状:symlink 指向 / 时 `<根>/alice/link/../etc` 物理落到 /etc(根外)
      symlinkSync('/', join(root, 'alice', 'link-to-root'))
      expect(withinRoot(`${root}/alice/link-to-root/../etc`, root)).toBe(false)
      expect(withinRoot(`${root}/alice/link-to-root/../etc/passwd`, root)).toBe(false)
      // 纯词法 ../.. 越界仍拒
      expect(withinRoot(`${root}/alice/../../outside`, root)).toBe(false)
      // 根内普通路径与指向根内的 symlink 放行
      expect(withinRoot(join(root, 'alice', 'inside.txt'), root)).toBe(true)
      writeFileSync(join(root, 'alice', 'real.txt'), 'x')
      symlinkSync(join(root, 'alice', 'real.txt'), join(root, 'alice', 'link-inside.txt'))
      expect(withinRoot(join(root, 'alice', 'link-inside.txt'), root)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('符号链接环 → 拒绝(计数跨递归共享,不栈溢出)', async () => {
    const { withinRoot, resolvePhysical } = await import('../src/within-root.ts')
    const dir = mkdtempSync(join(tmpdir(), 'eterna-within-loop-'))
    try {
      const root = join(dir, 'root')
      mkdirSync(join(root, 'a'), { recursive: true })
      symlinkSync(join(root, 'a', 'b'), join(root, 'a', 'b'))
      expect(withinRoot(join(root, 'a', 'b', 'x'), root)).toBe(false)
      // 间接环 a→b、b→a 同样拒绝
      mkdirSync(join(root, 'loop'), { recursive: true })
      symlinkSync(join(root, 'loop', 'b'), join(root, 'loop', 'a'))
      symlinkSync(join(root, 'loop', 'a'), join(root, 'loop', 'b'))
      expect(withinRoot(join(root, 'loop', 'a', 'x'), root)).toBe(false)
      // resolvePhysical:解析失败(环)返回 undefined
      expect(resolvePhysical(join(root, 'a', 'b', 'x'))).toBeUndefined()
      expect(resolvePhysical(join(root, 'loop', 'a', 'x'))).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('相对目标 symlink:相对根外逃逸拒绝;相对根内别名放行', async () => {
    const { withinRoot, resolvePhysical } = await import('../src/within-root.ts')
    const dir = mkdtempSync(join(tmpdir(), 'eterna-within-rel-'))
    try {
      const root = join(dir, 'workspaces')
      mkdirSync(join(root, 'alice', 'inside-b'), { recursive: true })
      mkdirSync(join(dir, 'outside'), { recursive: true })
      writeFileSync(join(dir, 'secret.txt'), 'secret')
      // 相对目标 `../../outside` → dir/outside(根外)
      symlinkSync('../../outside', join(root, 'alice', 'rel-escape'))
      // 相对目标 `inside-b` → root/alice/inside-b(根内)
      symlinkSync('inside-b', join(root, 'alice', 'rel-inside'))
      expect(withinRoot(`${root}/alice/rel-escape/../secret.txt`, root)).toBe(false)
      expect(withinRoot(join(root, 'alice', 'rel-escape'), root)).toBe(false)
      expect(withinRoot(join(root, 'alice', 'rel-inside'), root)).toBe(true)
      expect(withinRoot(join(root, 'alice', 'rel-inside', 'nested.txt'), root)).toBe(true)
      // resolvePhysical 输出断言:相对目标按链接所在目录解析、不词法折叠
      expect(resolvePhysical(join(root, 'alice', 'rel-escape'))).toBe(realpathSync(join(dir, 'outside')))
      expect(resolvePhysical(`${root}/alice/rel-escape/../secret.txt`)).toBe(realpathSync(join(dir, 'secret.txt')))
      expect(resolvePhysical(join(root, 'alice', 'rel-inside'))).toBe(realpathSync(join(root, 'alice', 'inside-b')))
      expect(resolvePhysical(join(root, 'alice', 'rel-inside', 'nested.txt')))
        .toBe(join(realpathSync(join(root, 'alice', 'inside-b')), 'nested.txt'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('MAX_SYMLINKS 精确边界:40 层放行、41 层拒绝(链尾均在根内)', async () => {
    const { withinRoot, resolvePhysical } = await import('../src/within-root.ts')
    // macOS tmpdir(/var→/private/var)本身是 symlink,不先 realpath 会多计 1 层
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-within-max-')))
    try {
      const root = join(dir, 'root')
      mkdirSync(join(root, 'real'), { recursive: true })
      // 构造两条独立链:chain40 经 40 个 symlink 落到 real;chain41 经 41 个。
      const build = (prefix: string, count: number): string => {
        let prev = join(root, 'real')
        let last = ''
        for (let i = 0; i < count; i++) {
          last = join(root, `${prefix}${i}`)
          symlinkSync(prev, last)
          prev = last
        }
        return last
      }
      const chain40 = build('c40-', 40)
      const chain41 = build('c41-', 41)
      expect(withinRoot(chain40, root)).toBe(true)
      expect(withinRoot(chain41, root)).toBe(false)
      // resolvePhysical:40 层解析到链尾真实目录;41 层超限返回 undefined
      expect(resolvePhysical(chain40)).toBe(join(root, 'real'))
      expect(resolvePhysical(chain41)).toBeUndefined()
      // 非 symlink 的实目录对照
      expect(withinRoot(join(root, 'real'), root)).toBe(true)
      expect(resolvePhysical(join(root, 'real'))).toBe(join(root, 'real'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('B-1\':相对输入不先词法折叠:相对 symlink 指根外 + .. 拒绝,相对根内放行', async () => {
    const { withinRoot, resolvePhysical } = await import('../src/within-root.ts')
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-within-relative-')))
    try {
      const root = join(dir, 'workspaces')
      mkdirSync(join(root, 'alice'), { recursive: true })
      mkdirSync(join(dir, 'outside'), { recursive: true })
      symlinkSync('/', join(root, 'alice', 'escape'))
      const raw = `${root}/alice/escape/../etc`
      expect(withinRoot(raw, root)).toBe(false)
      // 相对输入:以 process.cwd() 锚定后逐段物理判定,不得词法折叠成根内。
      // 注意不能对 raw 调 path.relative——它自身会词法折叠 `escape/..`,必须手工拼接保留。
      const relRoot = relative(process.cwd(), root)
      const relRaw = `${relRoot}/alice/escape/../etc`
      expect(withinRoot(relRaw, root)).toBe(false)
      const relInside = relative(process.cwd(), join(root, 'alice'))
      expect(withinRoot(relInside, root)).toBe(true)
      // 相对 symlink 目标指向根外再挂 `..` 同样拒绝。
      symlinkSync('../../outside', join(root, 'alice', 'rel-escape'))
      expect(withinRoot(`${root}/alice/rel-escape/..`, root)).toBe(false)
      expect(withinRoot(`${relRoot}/alice/rel-escape/..`, root)).toBe(false)
      // resolvePhysical 输出与 withinRoot 同一物理语义(相对输入锚定在 cwd)。
      expect(resolvePhysical(raw)).toBe(realpathSync('/etc'))
      expect(resolvePhysical(relRaw)).toBe(realpathSync('/etc'))
      expect(resolvePhysical(join(root, 'alice', 'escape'))).toBe('/')
      expect(resolvePhysical(join(root, 'alice', 'missing'))).toBe(join(root, 'alice', 'missing'))
      expect(resolvePhysical(`${root}/alice/missing/..`)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('非 ENOENT/ENOTDIR 的 lstat 错误不当作不存在:抛错并按拒绝(fail-closed)处理', async () => {
    const { withinRoot, resolvePhysical } = await import('../src/within-root.ts')
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'eterna-within-errno-')))
    try {
      const root = join(dir, 'root')
      mkdirSync(join(root, 'alice'), { recursive: true })
      // 超长文件名在 lstat 时稳定返回 ENAMETOOLONG(非 ENOENT/ENOTDIR,跨平台且与 uid 无关)。
      // 若该错误被误当作「缺失尾」(ENOENT),withinRoot 会放行且 resolvePhysical 会返回字面路径；
      // 代码要求直接抛错 → withinRoot catch 返回 false、resolvePhysical 返回 undefined。
      const longName = 'a'.repeat(300)
      const target = join(root, 'alice', longName)
      expect(() => lstatSync(target)).toThrow()
      expect(withinRoot(target, root)).toBe(false)
      expect(resolvePhysical(target)).toBeUndefined()
      // 超长段之后即使跟普通名字(无 `..`)也不能被当作缺失尾放行
      expect(withinRoot(join(target, 'child.txt'), root)).toBe(false)
      expect(resolvePhysical(join(target, 'child.txt'))).toBeUndefined()
      // 对照:真正的缺失尾(ENOENT,普通名字)仍放行/按字面返回
      expect(withinRoot(join(root, 'alice', 'missing'), root)).toBe(true)
      expect(resolvePhysical(join(root, 'alice', 'missing'))).toBe(join(root, 'alice', 'missing'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
