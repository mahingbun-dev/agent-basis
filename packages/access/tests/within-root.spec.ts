/**
 * T1(G4 修复):withinRoot symlink 越根矩阵——经 directoryPicker/list 守卫路由实测。
 * ≥5 例:根内 symlink→根外(拒)/根内 symlink→根内(放)/.. 串联(拒)/绝对路径逃逸(拒)/普通路径(放)。
 * realpath 双侧实解析:路径存在即解析,不存在退回 resolve 原判。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    const { withinRoot } = await import('../src/within-root.ts')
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
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('相对目标 symlink:相对根外逃逸拒绝;相对根内别名放行', async () => {
    const { withinRoot } = await import('../src/within-root.ts')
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
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('MAX_SYMLINKS 精确边界:40 层放行、41 层拒绝(链尾均在根内)', async () => {
    const { withinRoot } = await import('../src/within-root.ts')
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
      // 非 symlink 的实目录对照
      expect(withinRoot(join(root, 'real'), root)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('缺失祖先目录的 /.. 用例:字面回退不越根,再 ../ 越根拒绝', async () => {
    const { withinRoot } = await import('../src/within-root.ts')
    const dir = mkdtempSync(join(tmpdir(), 'eterna-within-missing-'))
    try {
      const root = join(dir, 'root')
      mkdirSync(join(root, 'alice'), { recursive: true })
      // 缺失段按字面接续:alice/missing/.. → alice,仍在根内
      expect(withinRoot(`${root}/alice/missing/..`, root)).toBe(true)
      expect(withinRoot(`${root}/alice/missing/../ok`, root)).toBe(true)
      // alice/missing/../../outside → root/outside,仍在根内
      expect(withinRoot(`${root}/alice/missing/../../outside`, root)).toBe(true)
      // alice/missing/../../../outside → dir/outside,越根拒绝
      expect(withinRoot(`${root}/alice/missing/../../../outside`, root)).toBe(false)
      // 根自身缺失段再 /.. 到父目录 → 拒绝
      expect(withinRoot(`${root}/missing/..`, root)).toBe(true)
      expect(withinRoot(`${root}/missing/../..`, root)).toBe(false)
      // 另一账号根不是本账号根的子路径:拒绝
      mkdirSync(join(root, 'bob'), { recursive: true })
      expect(withinRoot(join(root, 'bob'), join(root, 'alice'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
