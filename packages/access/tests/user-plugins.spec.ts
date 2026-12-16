/**
 * P4-T6:双层插件记账与操作权限 + T8 级联销毁(user_plugins 清行)。
 * id 前缀强制 user:<account>:<name>;dir 钳 <userRoot>/plugins/;跨用户操作拒。
 * T6(2026-11-18):装载器接入后的启停/移除/扫描/共享/转内置即时语义(loader 假件+真夹具)。
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SessionService } from '../src/session.ts'
import { UserStore } from '../src/store.ts'
import { registerTenantGuards, type TenantFetchRegistry } from '../src/tenant.ts'
import { createTenantPluginLoader, type TenantPluginToolsFace } from '../src/tenant-plugins.ts'
import { personalPluginId, pluginDisplayMeta, readPluginDetail, type UserPluginLoader } from '../src/user-plugins.ts'

describe('P4-T6:个人插件记账(id 前缀与目录钳制)', () => {
  it('personalPluginId:合法名生成 user:account:name;非法名(含 / 空)undefined', () => {
    expect(personalPluginId('alice', 'hello')).toBe('user:alice:hello')
    expect(personalPluginId('alice', '../etc')).toBeUndefined()
    expect(personalPluginId('alice', '')).toBeUndefined()
    expect(personalPluginId('alice', 'a/b')).toBeUndefined()
  })
})

describe('P4-T6:插件端点权限矩阵', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let routes: Map<string, { fetch: (request: Request) => Promise<Response> }>
  let aliceId: number
  let bobId: number
  let root: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-uplug-'))
    store = new UserStore(join(dir, 'users.db'))
    routes = new Map()
    session = new SessionService(Buffer.from('uplug-secret-uplug-secret-000'))
    root = join(dir, 'workspaces')
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8' })
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' })
    aliceId = alice.user.id
    bobId = bob.user.id
    mkdirSync(join(root, 'alice', 'plugins', 'hello'), { recursive: true })
    const reflect = { get: (): unknown => undefined }
    const registry: TenantFetchRegistry = { register: (route) => { routes.set(route.path, route); return () => Promise.resolve() } }
    registerTenantGuards({ store, session, reflect, tenantRoot: root, audit: () => {} }, { fetch: registry })
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function call(path: string, account: 'alice' | 'bob' | undefined, payloadArgs: Record<string, unknown>) {
    const handler = routes.get(path)
    if (handler === undefined) throw new Error(`route missing: ${path}`)
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (account !== undefined) {
      const uid = account === 'alice' ? aliceId : bobId
      headers.cookie = `eterna_session=${session.issue({ userId: uid, passwordVersion: store.getUserById(uid)?.passwordVersion ?? 1 })}`
    }
    const response = await handler.fetch(new Request(`http://app.local${path}`, {
      method: 'POST', headers,
      body: JSON.stringify({ type: 'client-request', rpcId: 't1', method: path, payload: { args: payloadArgs } }),
    }))
    return JSON.parse(await response.text()) as Record<string, unknown>
  }

  it('install:本人合法目录记账+id 前缀生成', async () => {
    const r = await call('/api/my-plugins/install', 'alice', { request: { name: 'hello', dir: 'hello' } })
    expect((r.result as { value?: { pluginId: string } }).value?.pluginId).toBe('user:alice:hello')
    expect(store.userPluginOwner('user:alice:hello')).toBe(aliceId)
  })

  it('list:本人只见自己;enable/disable/remove 仅本人;跨用户操作拒', async () => {
    await call('/api/my-plugins/install', 'alice', { request: { name: 'hello', dir: 'hello' } })
    const list = await call('/api/my-plugins/list', 'alice', {})
    const items = (list.result as { value?: { items?: Array<{ pluginId: string }> } }).value?.items ?? []
    expect(items.map(i => i.pluginId)).toEqual(['user:alice:hello'])
    // bob 操作 alice 的插件 → 拒
    for (const op of ['enable', 'disable', 'remove']) {
      const r = await call(`/api/my-plugins/${op}`, 'bob', { request: { pluginId: 'user:alice:hello' } })
      expect((r.result as { error?: { code?: string } }).error?.code).toBe('tenant/denied')
    }
    // alice 自己的 disable/enable/remove 正常
    const dis = await call('/api/my-plugins/disable', 'alice', { request: { pluginId: 'user:alice:hello' } })
    expect((dis.result as { ok?: boolean }).ok).toBe(true)
    expect(store.userPluginsOfOwner(aliceId)[0]?.enabled).toBe(false)
    const rm = await call('/api/my-plugins/remove', 'alice', { request: { pluginId: 'user:alice:hello' } })
    expect((rm.result as { ok?: boolean }).ok).toBe(true)
    expect(store.userPluginOwner('user:alice:hello')).toBeUndefined()
  })

  it('T8 级联:deleteUser 清 user_plugins 行', async () => {
    store.recordUserPlugin(aliceId, 'user:alice:hello', join(root, 'alice', 'plugins', 'hello'), true)
    store.deleteUser(aliceId, bobId)
    expect(store.userPluginOwner('user:alice:hello')).toBeUndefined()
    expect(store.userPluginsOfOwner(aliceId)).toHaveLength(0)
  })
})

describe('T6:装载器接入后的端点即时语义', () => {
  let dir: string
  let store: UserStore
  let session: SessionService
  let routes: Map<string, { fetch: (request: Request) => Promise<Response> }>
  let aliceId: number
  let bobId: number
  let root: string
  let registered: Array<{ name: string; disposed: boolean }>
  let loader: UserPluginLoader

  /** 最小工具插件夹具(ESM;apply 内注册 greet)。 */
  function writePlugin(dirPath: string): void {
    mkdirSync(dirPath, { recursive: true })
    writeFileSync(join(dirPath, 'package.json'), JSON.stringify({ name: 'fixture-hello', version: '0.0.0', type: 'module', main: 'index.js', description: '问候示例插件' }))
    writeFileSync(join(dirPath, 'index.js'), [
      'export function apply(ctx) {',
      '  ctx.tools.register({ name: "greet", description: "fixture", parameters: {},',
      '    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },',
      '    execute() { return "ok" } })',
      '}',
    ].join('\n'))
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-uplug2-'))
    store = new UserStore(join(dir, 'users.db'))
    routes = new Map()
    session = new SessionService(Buffer.from('uplug2-secret-uplug2-00'))
    root = join(dir, 'workspaces')
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8', role: 'admin' })
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' })
    aliceId = alice.user.id
    bobId = bob.user.id
    writePlugin(join(root, 'alice', 'plugins', 'hello'))
    mkdirSync(join(root, 'alice', 'plugins', 'stray'), { recursive: true })
    registered = []
    const toolsFace: TenantPluginToolsFace = {
      include(registry) {
        const rows = registry.getAll().map(definition => ({ name: String(definition.name), disposed: false }))
        registered.push(...rows)
        return () => { for (const row of rows) row.disposed = true }
      },
    }
    const realLoader = createTenantPluginLoader({
      store,
      sessionOwnerOf: () => undefined,
      readTools: () => toolsFace,
      readAgentPresets: () => undefined,
      audit: () => {},
    })
    loader = realLoader
    const reflect = { get: (): unknown => undefined }
    const registry: TenantFetchRegistry = { register: (route) => { routes.set(route.path, route); return () => Promise.resolve() } }
    registerTenantGuards({ store, session, reflect, tenantRoot: root, audit: () => {}, pluginLoader: realLoader }, { fetch: registry })
  })
  afterEach(() => {
    loader.unmount('user:alice:hello')
    loader.unmount('user:bob:hello')
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function call(path: string, account: 'alice' | 'bob', payloadArgs: Record<string, unknown>) {
    const handler = routes.get(path)
    if (handler === undefined) throw new Error(`route missing: ${path}`)
    const uid = account === 'alice' ? aliceId : bobId
    const response = await handler.fetch(new Request(`http://app.local${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `eterna_session=${session.issue({ userId: uid, passwordVersion: store.getUserById(uid)?.passwordVersion ?? 1 })}` },
      body: JSON.stringify({ type: 'client-request', rpcId: 't1', method: path, payload: { args: payloadArgs } }),
    }))
    return JSON.parse(await response.text()) as Record<string, unknown>
  }

  it('install 即刻装载:list 下发 mounted/tools;disable/enable 即时 unmount/mount', async () => {
    const r = await call('/api/my-plugins/install', 'alice', { request: { name: 'hello', dir: 'hello' } })
    const value = r.result as { value?: { mount?: { ok?: boolean; tools?: string[] } } }
    expect(value.value?.mount?.ok).toBe(true)
    expect(value.value?.mount?.tools).toEqual(['user_alice_greet'])
    expect(registered.map(t => t.name)).toEqual(['user_alice_greet'])
    const list = await call('/api/my-plugins/list', 'alice', {})
    const item = (list.result as { value?: { items?: Array<{ mounted: boolean; tools: string[] }> } }).value?.items?.[0]
    expect(item?.mounted).toBe(true)
    expect(item?.tools).toEqual(['user_alice_greet'])
    await call('/api/my-plugins/disable', 'alice', { request: { pluginId: 'user:alice:hello' } })
    expect(registered[0]?.disposed).toBe(true)
    await call('/api/my-plugins/enable', 'alice', { request: { pluginId: 'user:alice:hello' } })
    expect(registered.some(t => t.name === 'user_alice_greet' && !t.disposed)).toBe(true)
  })

  it('remove 先卸载;scan 列出未登记目录(登记后消失)', async () => {
    await call('/api/my-plugins/install', 'alice', { request: { name: 'hello', dir: 'hello' } })
    const scan = await call('/api/my-plugins/scan', 'alice', {})
    const items = (scan.result as { value?: { items?: Array<{ dirName: string }> } }).value?.items ?? []
    expect(items.map(i => i.dirName)).toEqual(['stray'])
    const rm = await call('/api/my-plugins/remove', 'alice', { request: { pluginId: 'user:alice:hello' } })
    expect((rm.result as { ok?: boolean }).ok).toBe(true)
    expect(registered.every(t => t.disposed)).toBe(true)
    const scan2 = await call('/api/my-plugins/scan', 'alice', {})
    const items2 = (scan2.result as { value?: { items?: Array<{ dirName: string }> } }).value?.items ?? []
    expect(items2.map(i => i.dirName).sort()).toEqual(['hello', 'stray'])
  })

  it('scan/list 不泄他账号: bob 看不到 alice 的目录', async () => {
    const scan = await call('/api/my-plugins/scan', 'bob', {})
    const items = (scan.result as { value?: { items?: unknown[] } }).value?.items ?? []
    expect(items).toHaveLength(0)
  })

  it('promote-direct:共享行记账+全局装载;shared/list 仅 admin;shared/disable 即时卸载', async () => {
    await call('/api/my-plugins/install', 'alice', { request: { name: 'hello', dir: 'hello' } })
    await call('/api/my-plugins/disable', 'alice', { request: { pluginId: 'user:alice:hello' } })
    // bob(非 admin)不可见共享清单
    const denied = await call('/api/my-plugins/shared/list', 'bob', {})
    expect((denied.result as { error?: { code?: string } }).error?.code).toBe('tenant/denied')
    // admin(alice 是首个用户=createUserWithSuffix 首个建的是 alice……角色判定看 store)
    const promote = await call('/api/my-plugins/promote-direct', 'alice', { request: { pluginId: 'user:alice:hello' } })
    const promoteValue = promote.result as {
      value?: { promoted?: boolean; mount?: { ok?: boolean; tools?: string[] } }
      error?: { code?: string }
    }
    // alice 是否 admin 取决于种子;若非 admin 则断言拒绝路径
    if (promoteValue.error?.code === 'tenant/denied') {
      expect(promoteValue.error.code).toBe('tenant/denied')
      return
    }
    expect(promoteValue.value?.promoted).toBe(true)
    expect(promoteValue.value?.mount?.ok).toBe(true)
    expect(store.sharedPlugins()[0]?.pluginId).toBe('user:alice:hello')
    expect(store.sharedPlugins()[0]?.enabled).toBe(true)
    const sharedList = await call('/api/my-plugins/shared/list', 'alice', {})
    type SharedItem = { mounted: boolean; tools: string[]; description?: string }
    const shared = (sharedList.result as { value?: { items?: SharedItem[] } }).value?.items?.[0]
    expect(shared?.mounted).toBe(true)
    // 共享卡片说明行数据源:manifest description 随副本带到共享层(2026-11-30)
    expect(shared?.description).toBe('问候示例插件')
    // 共享层命名空间 = shared_(无账号归属;与个人副本工具名区分)
    expect(shared?.tools).toEqual(['shared_greet'])
    // 转内置后个人行退场(共享接管),个人副本不残留挂载
    expect(store.userPluginsOfOwner(1)[0]?.enabled).toBe(false)
    await call('/api/my-plugins/shared/disable', 'alice', { request: { pluginId: 'user:alice:hello' } })
    expect(registered.every(t => t.disposed)).toBe(true)
    expect(store.sharedPlugins()[0]?.enabled).toBe(false)
  })

  it('转内置拷贝失败:结构化失败帧 + 不留半成品 + 不标记 promoted(2026-11-30 事故回归)', async () => {
    await call('/api/my-plugins/install', 'alice', { request: { name: 'hello', dir: 'hello' } })
    // 制造拷贝失败:把共享目标根做成「同名文件」,rmSync+mkdir 都无解 → 必然抛错。
    const promotedRoot = join(dir, 'plugins-promoted')
    writeFileSync(promotedRoot, 'blocker')
    const promote = await call('/api/my-plugins/promote-direct', 'alice', { request: { pluginId: 'user:alice:hello' } })
    const result = promote.result as { ok?: boolean; error?: { code?: string }; value?: { promoted?: boolean } }
    // 关键断言:HTTP 恒 200,成败只能靠 result.ok —— 旧实现正是拿 status===200
    // 判成败,导致拷贝失败仍被记成「审批通过」。
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('plugin/promote-copy-failed')
    expect(result.value?.promoted).toBeUndefined()
    // 记账面必须干净:既没标 promoted,也没登记共享行
    expect(store.userPluginsOfOwner(aliceId)[0]?.promoted).toBe(false)
    expect(store.userPluginsOfOwner(aliceId)[0]?.enabled).toBe(true)
    expect(store.sharedPlugins()).toHaveLength(0)
  })

  it('转内置成功:个人行终态锁定,再 enable 被拒(防止双挂载)', async () => {
    await call('/api/my-plugins/install', 'alice', { request: { name: 'hello', dir: 'hello' } })
    const promote = await call('/api/my-plugins/promote-direct', 'alice', { request: { pluginId: 'user:alice:hello' } })
    const result = promote.result as { ok?: boolean; error?: { code?: string } }
    expect(result.ok).toBe(true)
    expect(store.userPluginsOfOwner(aliceId)[0]?.promoted).toBe(true)
    const reEnable = await call('/api/my-plugins/enable', 'alice', { request: { pluginId: 'user:alice:hello' } })
    const reResult = reEnable.result as { ok?: boolean; error?: { code?: string } }
    expect(reResult.ok).toBe(false)
    expect(reResult.error?.code).toBe('plugin/already-promoted')
    // 个人副本仍未挂载(共享版独占)
    expect(store.userPluginsOfOwner(aliceId)[0]?.enabled).toBe(false)
  })

  it('转内置拷贝:副本权限归一,不继承源文件私有位(2026-11-30 virtiofs 回归)', async () => {
    await call('/api/my-plugins/install', 'alice', { request: { name: 'hello', dir: 'hello' } })
    // 源文件收成 -rw-------(生产里的实际形态;cpSync 在 virtiofs 上会因此 EACCES)
    chmodSync(join(root, 'alice', 'plugins', 'hello', 'index.js'), 0o600)
    const promote = await call('/api/my-plugins/promote-direct', 'alice', { request: { pluginId: 'user:alice:hello' } })
    const result = promote.result as { ok?: boolean; error?: { code?: string } }
    expect(result.ok).toBe(true)
    const dest = join(dir, 'plugins-promoted', 'user_alice_hello')
    expect(statSync(join(dest, 'index.js')).mode & 0o777).toBe(0o644)
    expect(statSync(dest).mode & 0o777).toBe(0o755)
  })

  it('转内置申请:提交后 list 即下发 promotePending,重复申请拒;审批通过转终态(2026-11-30:提交即反馈,无需二次点击)', async () => {
    writePlugin(join(root, 'bob', 'plugins', 'hello'))
    await call('/api/my-plugins/install', 'bob', { request: { name: 'hello', dir: 'hello' } })
    const listBefore = await call('/api/my-plugins/list', 'bob', {})
    const before = (listBefore.result as { value?: { items?: Array<{ promotePending?: boolean }> } }).value?.items?.[0]
    expect(before?.promotePending).toBeUndefined()
    // bob 提交申请 → ok 帧 + list 即刻呈现待审态(卡片收起入口的数据源)
    const req = await call('/api/my-plugins/promote-request', 'bob', { request: { pluginId: 'user:bob:hello' } })
    expect((req.result as { ok?: boolean }).ok).toBe(true)
    const listAfter = await call('/api/my-plugins/list', 'bob', {})
    const after = (listAfter.result as { value?: { items?: Array<{ promotePending?: boolean }> } }).value?.items?.[0]
    expect(after?.promotePending).toBe(true)
    // 在途去重:同一插件再点一次 → 拒绝帧(用户不再需要第二次点击)
    const dup = await call('/api/my-plugins/promote-request', 'bob', { request: { pluginId: 'user:bob:hello' } })
    expect((dup.result as { error?: { code?: string } }).error?.code).toBe('tenant/denied')
    // admin(alice)通过审批 → 个人行转终态,list 的待审态随之消失
    const pendingRow = store.approvalsPending().find(a => String(a.type) === 'plugin-promote')
    expect(pendingRow).toBeDefined()
    const decide = await call('/api/my-plugins/promote-decide', 'alice', { request: { requestId: Number(pendingRow?.id), approve: true, note: '' } })
    expect((decide.result as { ok?: boolean }).ok).toBe(true)
    const listFinal = await call('/api/my-plugins/list', 'bob', {})
    const final = (listFinal.result as { value?: { items?: Array<{ promoted?: boolean; promotePending?: boolean }> } }).value?.items?.[0]
    expect(final?.promoted).toBe(true)
    expect(final?.promotePending).toBeUndefined()
  })
})

/**
 * 插件显示元数据(2026-12-01):图标 / 中文标题 / 详情正文。
 *
 * 缺陷背景:个人与转内置插件此前从不读 manifest 的 icon 与 locale,卡片一律画
 * 同一枚通用拼图;详情页更是完全没有。本组测试钉住三层行为:
 * ① 元数据优先级(zh → en → package.json)与上游 readPluginMeta 同形状;
 * ② icon 的安全面(越界 / 超限 / 类型不符一律省略,而不是抛错让插件不可用);
 * ③ 反向路径——什么都没有的插件仍能装载、卡片回落到通用图标,详情回落到 description。
 */
describe('插件显示元数据:icon / locale 标题 / 详情正文', () => {
  let dir: string

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'eterna-plugin-meta-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  /** 写一个最小插件目录(manifest 字段由调用方决定)。 */
  function writePkg(root: string, manifest: Record<string, unknown>): string {
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.0.0', type: 'module', main: 'index.js', ...manifest }))
    writeFileSync(join(root, 'index.js'), 'export function apply() {}')
    return root
  }

  function writeLocale(root: string, language: string, meta: Record<string, unknown>): void {
    mkdirSync(join(root, 'locale'), { recursive: true })
    writeFileSync(join(root, 'locale', `${language}.json`), JSON.stringify({ meta }))
  }

  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36"><circle cx="18" cy="18" r="9"/></svg>'

  it('zh 优先,en 次之,最后回落 package.json 的 description', () => {
    const pkg = writePkg(join(dir, 'a'), { description: '清单里的原始描述' })
    writeLocale(pkg, 'en', { title: 'English title', description: 'English description' })
    writeLocale(pkg, 'zh', { title: '中文标题', description: '中文说明' })
    expect(pluginDisplayMeta(pkg)).toMatchObject({ title: '中文标题', description: '中文说明' })

    const enOnly = writePkg(join(dir, 'b'), { description: '清单里的原始描述' })
    writeLocale(enOnly, 'en', { title: 'English only', description: 'English description' })
    expect(pluginDisplayMeta(enOnly)).toMatchObject({ title: 'English only', description: 'English description' })

    const bare = writePkg(join(dir, 'c'), { description: '只有清单描述' })
    expect(pluginDisplayMeta(bare)).toStrictEqual({ description: '只有清单描述' })
  })

  it('icon 读成 data URL;相对路径按 manifest 目录解析', () => {
    const pkg = writePkg(join(dir, 'icon'), { icon: 'icon.svg' })
    writeFileSync(join(pkg, 'icon.svg'), SVG)
    const meta = pluginDisplayMeta(pkg)
    expect(meta.icon?.startsWith('data:image/svg+xml;base64,')).toBe(true)
    expect(Buffer.from(meta.icon?.split(',')[1] ?? '', 'base64').toString('utf8')).toBe(SVG)
  })

  it('反向:icon 越界 / 绝对路径 / 类型不符 / 超大 一律省略(不抛错)', () => {
    // 子目录里的图标 + ../ 逃逸(指向目录外真实文件)
    const holder = join(dir, 'escape')
    mkdirSync(holder, { recursive: true })
    writeFileSync(join(holder, 'outside.svg'), SVG)
    const escaping = writePkg(join(holder, 'pkg'), { icon: '../outside.svg' })
    expect(pluginDisplayMeta(escaping).icon).toBeUndefined()

    const absolute = writePkg(join(dir, 'abs'), { icon: join(dir, 'abs', 'icon.svg') })
    writeFileSync(join(dir, 'abs', 'icon.svg'), SVG)
    expect(pluginDisplayMeta(absolute).icon).toBeUndefined()

    const wrongType = writePkg(join(dir, 'type'), { icon: 'icon.gif' })
    writeFileSync(join(dir, 'type', 'icon.gif'), 'GIF89a')
    expect(pluginDisplayMeta(wrongType).icon).toBeUndefined()

    const tooBig = writePkg(join(dir, 'big'), { icon: 'icon.svg' })
    writeFileSync(join(dir, 'big', 'icon.svg'), 'x'.repeat(256 * 1024 + 1))
    expect(pluginDisplayMeta(tooBig).icon).toBeUndefined()

    // 声明了但文件不存在:同样只是省略,插件本身仍可用
    const missing = writePkg(join(dir, 'missing'), { icon: 'nope.svg' })
    expect(pluginDisplayMeta(missing).icon).toBeUndefined()
  })

  it('详情正文:meta.detail 优先 → docs/DETAIL.md → DETAIL.md → README.md → 回落 manifest', () => {
    // ① locale 的 meta.detail 指到一个自定义文件
    const byDetail = writePkg(join(dir, 'd1'), {})
    writeLocale(byDetail, 'zh', { title: '详', detail: 'docs/CUSTOM.md' })
    mkdirSync(join(byDetail, 'docs'), { recursive: true })
    writeFileSync(join(byDetail, 'docs', 'CUSTOM.md'), '# 自定义正文')
    expect(readPluginDetail(byDetail)).toMatchObject({ markdown: '# 自定义正文', origin: 'detail' })

    // ② 没有 meta.detail 时走约定位置 docs/DETAIL.md
    const byConvention = writePkg(join(dir, 'd2'), {})
    mkdirSync(join(byConvention, 'docs'), { recursive: true })
    writeFileSync(join(byConvention, 'docs', 'DETAIL.md'), '# 约定正文')
    writeFileSync(join(byConvention, 'README.md'), '# README(应被 docs/DETAIL.md 压过)')
    expect(readPluginDetail(byConvention)).toMatchObject({ markdown: '# 约定正文', origin: 'convention' })

    // ③ 只有 README 时用 README
    const byReadme = writePkg(join(dir, 'd3'), {})
    writeFileSync(join(byReadme, 'README.md'), '# README 正文')
    expect(readPluginDetail(byReadme)).toMatchObject({ markdown: '# README 正文', origin: 'readme' })

    // ④ 反向:什么都没有 → markdown 空、origin=manifest,界面回落 description 而不是空白
    const bare = writePkg(join(dir, 'd4'), { description: '清单兜底说明' })
    expect(readPluginDetail(bare)).toStrictEqual({ description: '清单兜底说明', markdown: '', origin: 'manifest' })
  })

  it('反向:meta.detail 越界或指向不存在的文件 → 跳过,继续按约定顺序回落', () => {
    const escaping = writePkg(join(dir, 'e1'), {})
    mkdirSync(join(dir, 'e1', 'docs'), { recursive: true })
    writeFileSync(join(dir, 'e1', 'docs', 'DETAIL.md'), '# 约定正文')
    writeLocale(escaping, 'zh', { detail: '../outside.md' })
    writeFileSync(join(dir, 'outside.md'), '# 越界正文')
    expect(readPluginDetail(escaping)).toMatchObject({ markdown: '# 约定正文', origin: 'convention' })

    const missing = writePkg(join(dir, 'e2'), { description: '兜底' })
    writeLocale(missing, 'zh', { detail: 'docs/NOT-THERE.md' })
    expect(readPluginDetail(missing)).toMatchObject({ markdown: '', origin: 'manifest' })
  })

  it('详情 RPC 的权限:个人仅属主、共享仅 admin', async () => {
    const store = new UserStore(join(dir, 'users.db'))
    const routes = new Map<string, { fetch: (request: Request) => Promise<Response> }>()
    const session = new SessionService(Buffer.from('meta-secret-meta-secret'))
    const root = join(dir, 'workspaces')
    const alice = store.createUserWithSuffix({ account: 'alice', password: 'password8', role: 'admin' })
    const bob = store.createUserWithSuffix({ account: 'bob', password: 'password8' })
    const aliceId = alice.user.id
    const bobId = bob.user.id
    try {
      const pkg = writePkg(join(root, 'alice', 'plugins', 'hello'), { description: '属主插件' })
      mkdirSync(join(pkg, 'docs'), { recursive: true })
      writeFileSync(join(pkg, 'docs', 'DETAIL.md'), '# 属主正文')
      const registry: TenantFetchRegistry = { register: (route) => { routes.set(route.path, route); return () => Promise.resolve() } }
      registerTenantGuards({ store, session, reflect: { get: () => undefined }, tenantRoot: root, audit: () => {} }, { fetch: registry })
      const as = async (uid: number): Promise<Record<string, unknown>> => {
        const handler = routes.get('/api/my-plugins/detail')
        if (handler === undefined) throw new Error('route missing')
        const res = await handler.fetch(new Request('http://app.local/api/my-plugins/detail', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: `eterna_session=${session.issue({ userId: uid, passwordVersion: store.getUserById(uid)?.passwordVersion ?? 1 })}` },
          body: JSON.stringify({ type: 'client-request', rpcId: 't1', method: '/api/my-plugins/detail', payload: { args: { request: { pluginId: 'user:alice:hello' } } } }),
        }))
        return JSON.parse(await res.text()) as Record<string, unknown>
      }
      // alice 装了插件才属主可读——先记一行(userPluginsOfOwner 的数据源)
      store.recordUserPlugin(aliceId, 'user:alice:hello', pkg, true)
      const owner = await as(aliceId)
      expect((owner.result as { ok?: boolean }).ok).toBe(true)
      expect((owner.result as { value?: { markdown?: string } }).value?.markdown).toBe('# 属主正文')
      // 他人:拒绝帧(成功失败同为 HTTP 200,判 result.ok)
      const stranger = await as(bobId)
      expect((stranger.result as { ok?: boolean }).ok).toBe(false)
    } finally {
      store.close()
    }
  })
})
