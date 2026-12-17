/**
 * T6 装载器单测(2026-11-18):装载契约 fail-closed 矩阵/受限 ctx(命名空间+
 * when 归属可见性)/生命周期(mount-unmount-bootScan)/撞名拒绝。
 * 真文件夹具(动态 import 走真实 Node ESM 管线);tools 服务用记录器假件。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTenantPluginLoader, type TenantPluginToolDefinition, type TenantPluginToolRegistry, type TenantPluginToolsFace } from '../src/tenant-plugins.ts'

/** 真实工具插件夹具:package.json(main+type module)+ index.js(apply 内注册工具)。 */
function writeToolPlugin(dir: string, toolName: string, body = ''): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `fixture-${toolName}`, version: '0.0.0', type: 'module', main: 'index.js' }))
  writeFileSync(join(dir, 'index.js'), [
    'export const inject = ["tools"]',
    'export function apply(ctx) {',
    '  ctx.tools.register({',
    `    name: ${JSON.stringify(toolName)},`,
    '    description: "fixture tool",',
    '    parameters: {},',
    '    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },',
    '    execute() { return "ok" },',
    '  })',
    body,
    '}',
  ].join('\n'))
  return dir
}

function writeManifestOnly(dir: string, manifest: Record<string, unknown>): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-x', version: '0.0.0', ...manifest }))
  return dir
}

/** rc.2 tools include 记录器假件:保存作用域源快照;disposer 标记注销。 */
interface RecordedTool {
  name: string
  parameters: unknown
  definition: TenantPluginToolDefinition
}
interface RecordedInclude {
  registry: TenantPluginToolRegistry
  disposed: boolean
}
function recorderTools(): {
  face: TenantPluginToolsFace
  registered: RecordedTool[]
  included: RecordedInclude[]
} {
  const registered: RecordedTool[] = []
  const included: RecordedInclude[] = []
  return {
    registered,
    included,
    face: {
      include(registry) {
        const row = { registry, disposed: false }
        included.push(row)
        for (const definition of registry.getAll()) {
          registered.push({ name: String(definition.name), parameters: definition.parameters, definition })
        }
        return () => { row.disposed = true }
      },
    },
  }
}

describe('T6 装载器:契约 fail-closed', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'eterna-tpl-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function mkLoader(): ReturnType<typeof createTenantPluginLoader> {
    const { face } = recorderTools()
    return createTenantPluginLoader({
      store: { allEnabledUserPlugins: () => [], sharedPlugins: () => [], getUserById: () => undefined },
      sessionOwnerOf: () => undefined,
      readTools: () => face,
      readAgentPresets: () => undefined,
      audit: () => {},
    })
  }

  it('缺 package.json / 入口缺失 / main 非 JS / UI 工件不全 / bundle manifest 全部拒载', async () => {
    const loader = mkLoader()
    const noManifest = join(dir, 'p1'); mkdirSync(noManifest)
    expect((await loader.mount('x1', { dir: noManifest })).ok).toBe(false)
    const noEntry = writeManifestOnly(join(dir, 'p2'), { main: 'index.js' })
    const r2 = await loader.mount('x2', { dir: noEntry })
    expect(r2.ok).toBe(false); expect(r2.error).toContain('入口文件不存在')
    const tsMain = writeManifestOnly(join(dir, 'p3'), { main: 'index.ts' })
    const r3 = await loader.mount('x3', { dir: tsMain })
    expect(r3.ok).toBe(false); expect(r3.error).toContain('纯 JS')
    // UI 半边自 2026-11-30 起可装载;声明了但工件契约不全仍 fail-closed。
    const uiNoExport = writeManifestOnly(join(dir, 'p4'), { dsh: { client: { platform: 'web' } } })
    const r4 = await loader.mount('x4', { dir: uiNoExport })
    expect(r4.ok).toBe(false); expect(r4.error).toContain('exports["./client"]')
    const uiBadPlatform = writeManifestOnly(join(dir, 'p4b'), { dsh: { client: { platform: 'node' } } })
    const r4b = await loader.mount('x4b', { dir: uiBadPlatform })
    expect(r4b.ok).toBe(false); expect(r4b.error).toContain('platform')
    const uiBadInject = writeManifestOnly(join(dir, 'p4c'), { dsh: { client: { platform: 'web', inject: 'slots' } } })
    const r4c = await loader.mount('x4c', { dir: uiBadInject })
    expect(r4c.ok).toBe(false); expect(r4c.error).toContain('inject')
    const bundle = writeManifestOnly(join(dir, 'p5'), { dsh: { bundle: { patch: './cordis.patch.yml' } } })
    const r5 = await loader.mount('x5', { dir: bundle })
    expect(r5.ok).toBe(false); expect(r5.error).toContain('dsh.bundle')
    const noApply = join(dir, 'p6'); mkdirSync(noApply)
    writeFileSync(join(noApply, 'package.json'), JSON.stringify({ name: 'f', type: 'module', main: 'index.js' }))
    writeFileSync(join(noApply, 'index.js'), 'export const value = 1')
    const r6 = await loader.mount('x6', { dir: noApply })
    expect(r6.ok).toBe(false); expect(r6.error).toContain('apply')
  })

  it('inject 越权拒载(仅允许 tools/http 子集)', async () => {
    const loader = mkLoader()
    const bad = join(dir, 'bad'); mkdirSync(bad)
    writeFileSync(join(bad, 'package.json'), JSON.stringify({ name: 'f', type: 'module', main: 'index.js' }))
    writeFileSync(join(bad, 'index.js'), 'export const inject = ["tools", "webServer"]\nexport function apply() {}')
    const r = await loader.mount('xb', { dir: bad })
    expect(r.ok).toBe(false); expect(r.error).toContain('inject 越权')
    // 合法:tools/http 任意子集
    const ok = join(dir, 'ok'); mkdirSync(ok)
    writeFileSync(join(ok, 'package.json'), JSON.stringify({ name: 'ok', type: 'module', main: 'index.js' }))
    writeFileSync(join(ok, 'index.js'), 'export const inject = ["tools", "http"]\nexport function apply() {}')
    const rok = await loader.mount('xok', { dir: ok })
    expect(rok.ok).toBe(true)
    // 重复项也按越权拒(不静默归一)
    const dup = join(dir, 'dup'); mkdirSync(dup)
    writeFileSync(join(dup, 'package.json'), JSON.stringify({ name: 'dup', type: 'module', main: 'index.js' }))
    writeFileSync(join(dup, 'index.js'), 'export const inject = ["tools", "tools"]\nexport function apply() {}')
    const rdup = await loader.mount('xdup', { dir: dup })
    expect(rdup.ok).toBe(false); expect(rdup.error).toContain('inject 越权')
  })

  it('tools 服务未就绪 = 装载器惰性(明确报错不炸)', async () => {
    const loader = createTenantPluginLoader({
      store: { allEnabledUserPlugins: () => [], sharedPlugins: () => [], getUserById: () => undefined },
      sessionOwnerOf: () => undefined,
      readTools: () => undefined,
      readAgentPresets: () => undefined,
      audit: () => {},
    })
    const plugin = writeToolPlugin(join(dir, 'hello'), 'greet')
    const r = await loader.mount('x', { dir: plugin })
    expect(r.ok).toBe(false); expect(r.error).toContain('未就绪')
    await expect(loader.bootScan()).resolves.toBeUndefined()
  })
})

describe('T6 装载器:受限 ctx 与生命周期', () => {
  let dir: string
  let registered: RecordedTool[]
  let included: RecordedInclude[]
  let owners: Map<string, number>
  let loader: ReturnType<typeof createTenantPluginLoader>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-tpl2-'))
    owners = new Map()
    const rec = recorderTools()
    registered = rec.registered
    included = rec.included
    loader = createTenantPluginLoader({
      store: {
        allEnabledUserPlugins: () => [],
        sharedPlugins: () => [],
        getUserById: id => (id === 1
          ? { id: 1, account: 'alice', nickname: 'alice', role: 'user' as const, passwordVersion: 1 }
          : id === 2
            ? { id: 2, account: 'bob', nickname: 'bob', role: 'user' as const, passwordVersion: 1 }
            : undefined),
      },
      sessionOwnerOf: sessionId => owners.get(sessionId),
      readTools: () => rec.face,
      readAgentPresets: () => undefined,
      audit: () => {},
    })
  })
  afterEach(() => { loader.dispose(); rmSync(dir, { recursive: true, force: true }) })

  it('正常 mount:工具名命名空间 user_<账号>_<原名>;作用域可见性按归属过滤', async () => {
    const plugin = writeToolPlugin(join(dir, 'hello'), 'greet')
    const r = await loader.mount('user:alice:hello', { dir: plugin, ownerUserId: 1 })
    expect(r.ok).toBe(true)
    expect(r.tools).toEqual(['user_alice_greet'])
    const personal = included[0]?.registry
    expect(personal).toBeDefined()
    const aliceSession = { session: { id: 's-owner' } }
    const aliceAgent = { id: 's-owner' }
    // 未登记归属 = 不可见(fail-closed),登记后本人会话可见(session.id 与 agent.id 两条取径)
    expect(personal?.get('user_alice_greet', aliceSession)).toBeUndefined()
    expect(personal?.getAll(aliceSession)).toEqual([])
    owners.set('s-owner', 1)
    const visible = personal?.get('user_alice_greet', aliceSession)
    expect(visible).toBeDefined()
    expect(personal?.get('user_alice_greet', aliceAgent)).toBe(visible)
    // 他人会话/无主/缺 agent 不可见(fail-closed)
    owners.set('s-other', 2)
    expect(personal?.get('user_alice_greet', { session: { id: 's-other' } })).toBeUndefined()
    expect(personal?.get('user_alice_greet', { session: { id: 's-unknown' } })).toBeUndefined()
    expect(personal?.get('user_alice_greet', {})).toBeUndefined()
    expect(personal?.getAll({ session: { id: 's-other' } })).toEqual([])
    // 未限定 scope 是目录/冲突检查视图:保留定义名称;execute 仍按真实 agent 复核
    expect(personal?.getAll().map(definition => definition.name)).toEqual(['user_alice_greet'])
    await expect((visible?.execute as (args: unknown, exec: unknown) => Promise<unknown>)({}, { agent: { session: { id: 's-other' } } }))
      .rejects.toThrow('当前会话不可用')
    await expect((visible?.execute as (args: unknown, exec: unknown) => Promise<unknown>)({}, {}))
      .rejects.toThrow('当前会话不可用')
    await expect((visible?.execute as (args: unknown, exec: unknown) => Promise<unknown>)({}, { agent: aliceSession }))
      .resolves.toBe('ok')
    // 共享 mount(无 owner)= 恒可见;命名空间段=shared(无账号归属)
    const shared = writeToolPlugin(join(dir, 'shared'), 'wave')
    const rs = await loader.mount('user:alice:shared', { dir: shared })
    expect(rs.ok).toBe(true)
    expect(rs.tools).toEqual(['shared_wave'])
    const sharedRegistry = included[1]?.registry
    expect(sharedRegistry?.get('shared_wave', { id: 'any-session' })).toBeDefined()
    expect(sharedRegistry?.get('shared_wave', {})).toBeDefined()
  })

  it('参数 schema 归一化:个人插件裸 properties 映射收敛为 JSON Schema(2026-11-19 MiMo 400)', async () => {
    const plugin = join(dir, 'bare')
    mkdirSync(plugin, { recursive: true })
    writeFileSync(join(plugin, 'package.json'), JSON.stringify({ name: 'f', version: '0.0.0', type: 'module', main: 'index.js' }))
    writeFileSync(join(plugin, 'index.js'), [
      'export const inject = ["tools"]',
      'export function apply(ctx) {',
      '  ctx.tools.register({',
      '    name: "bare",',
      '    description: "bare schema fixture",',
      '    parameters: {',
      '      title: { type: "string", description: "标题" },',
      '      description: { type: "string", description: "描述" },',
      '      dir: { type: "string", required: true, description: "目录" },',
      '    },',
      '    output: { schema: { type: "string" }, render: (_a, v) => [{ type: "text", text: String(v) }] },',
      '    execute() { return "ok" },',
      '  })',
      '}',
    ].join('\n'))
    const r = await loader.mount('user:alice:bare', { dir: plugin, ownerUserId: 1 })
    expect(r.ok).toBe(true)
    const params = registered[0]?.parameters as Record<string, unknown>
    expect(params.type).toBe('object')
    // 裸映射的顶层 title/description 是参数名,不能被 provider 当 schema 注解
    expect(params.title).toBeUndefined()
    expect(params.description).toBeUndefined()
    expect(Object.keys(params.properties as Record<string, unknown>).sort()).toEqual(['description', 'dir', 'title'])
    expect(params.required).toEqual(['dir'])
    const dirSchema = (params.properties as Record<string, Record<string, unknown>>).dir
    expect(dirSchema?.required).toBeUndefined()
  })

  it('个人副本与共享副本共存:同 pluginId 双层独立挂载,停个人不拆共享', async () => {
    const plugin = writeToolPlugin(join(dir, 'hello'), 'greet')
    const rp = await loader.mount('user:alice:hello', { dir: plugin, ownerUserId: 1 })
    expect(rp.ok).toBe(true)
    expect(rp.tools).toEqual(['user_alice_greet'])
    // 转内置副本:同 pluginId、无 owner → 共享层,工具名与个人副本不撞
    const rs = await loader.mount('user:alice:hello', { dir: plugin })
    expect(rs.ok).toBe(true)
    expect(rs.tools).toEqual(['shared_greet'])
    expect(loader.stateOf('user:alice:hello', 'personal').mounted).toBe(true)
    expect(loader.stateOf('user:alice:hello', 'shared').mounted).toBe(true)
    // 停用个人行 → 只拆个人层(曾因单键控把共享一并拆掉)
    loader.unmount('user:alice:hello', 'personal')
    expect(loader.stateOf('user:alice:hello', 'personal').mounted).toBe(false)
    expect(loader.stateOf('user:alice:hello', 'shared').mounted).toBe(true)
    // 停用共享 → 只拆共享层
    loader.unmount('user:alice:hello', 'shared')
    expect(loader.stateOf('user:alice:hello', 'shared').mounted).toBe(false)
    expect(included.filter(row => !row.disposed)).toHaveLength(0)
    expect(included.every(row => row.registry.getAll().length === 0)).toBe(true)
  })

  it('unmount 回收:disposer 执行、名字释放、再装不撞名', async () => {
    const plugin = writeToolPlugin(join(dir, 'hello'), 'greet')
    await loader.mount('user:alice:hello', { dir: plugin, ownerUserId: 1 })
    expect(included[0]?.disposed).toBe(false)
    loader.unmount('user:alice:hello')
    expect(included[0]?.disposed).toBe(true)
    expect(included[0]?.registry.getAll()).toEqual([])
    const again = await loader.mount('user:alice:hello', { dir: plugin, ownerUserId: 1 })
    expect(again.ok).toBe(true)
    expect(again.tools).toEqual(['user_alice_greet'])
  })

  it('同账号两插件同名工具 = 撞名拒载;卸载前者后可装', async () => {
    const a = writeToolPlugin(join(dir, 'a'), 'greet')
    const b = writeToolPlugin(join(dir, 'b'), 'greet')
    const ra = await loader.mount('user:alice:a', { dir: a, ownerUserId: 1 })
    expect(ra.ok).toBe(true)
    const rb = await loader.mount('user:alice:b', { dir: b, ownerUserId: 1 })
    expect(rb.ok).toBe(false); expect(rb.error).toContain('撞名')
    expect(loader.stateOf('user:alice:b').mounted).toBe(false)
    loader.unmount('user:alice:a')
    const rb2 = await loader.mount('user:alice:b', { dir: b, ownerUserId: 1 })
    expect(rb2.ok).toBe(true)
  })

  it('apply 抛错 = mount 拒载且零残留(已注册工具回收)', async () => {
    const broken = writeToolPlugin(join(dir, 'broken'), 'greet', '  throw new Error("boom")')
    const r = await loader.mount('user:alice:broken', { dir: broken, ownerUserId: 1 })
    expect(r.ok).toBe(false); expect(r.error).toContain('boom')
    expect(included.filter(row => !row.disposed)).toHaveLength(0)
    expect(loader.stateOf('user:alice:broken').mounted).toBe(false)
    // 名字已释放:同名工具换合法插件后可装
    const good = writeToolPlugin(join(dir, 'broken-good'), 'greet')
    const retry = await loader.mount('user:alice:broken', { dir: good, ownerUserId: 1 })
    expect(retry.ok, retry.error ?? '').toBe(true)
  })

  it('同一键并发 mount 串行化:两次都成功、不留撞名残留(2026-11-30 缺陷回归)', async () => {
    // 事故形态:bootScan 在 agentPresets 就绪时被复位重跑(plugin.ts),与上一次
    // 仍在 await import() 的 mount 并发;两者都先 unmountKey 清账 → 后到者撞名,
    // failMount 又用「失败记录(names 空)」覆盖成功记录 → 工具名永久泄漏
    // (卸载/重装/重启都救不回来;本地实例实测)。
    const plugin = writeToolPlugin(join(dir, 'hello'), 'greet')
    const [r1, r2] = await Promise.all([
      loader.mount('user:alice:hello', { dir: plugin, ownerUserId: 1 }),
      loader.mount('user:alice:hello', { dir: plugin, ownerUserId: 1 }),
    ])
    expect(r1.ok, r1.error ?? '').toBe(true)
    expect(r2.ok, r2.error ?? '').toBe(true)
    // 只留一份活装载;旧记录的 include 已被注销(不泄漏)
    expect(included.filter(row => !row.disposed)).toHaveLength(1)
    expect(included.find(row => !row.disposed)?.registry.getAll().map(definition => definition.name)).toEqual(['user_alice_greet'])
    expect(loader.stateOf('user:alice:hello').mounted).toBe(true)
    // 泄漏会让后续 mount 恒撞名——这里必须能继续卸载与重装
    loader.unmount('user:alice:hello')
    expect(included.filter(row => !row.disposed)).toHaveLength(0)
    const again = await loader.mount('user:alice:hello', { dir: plugin, ownerUserId: 1 })
    expect(again.ok, again.error ?? '').toBe(true)
  })

  it('失败状态覆盖旧装载时先还账:不泄漏 takenNames(2026-11-30 回归)', async () => {
    // 先成功装一次,再让同键 mount 因契约不合法失败——失败记录必须先把旧装载
    // 完整回收,否则工具名永久占位,后续任何 mount 都撞名。
    const good = writeToolPlugin(join(dir, 'good'), 'greet')
    const first = await loader.mount('user:alice:hello', { dir: good, ownerUserId: 1 })
    expect(first.ok, first.error ?? '').toBe(true)
    const noManifest = join(dir, 'empty'); mkdirSync(noManifest)
    const failed = await loader.mount('user:alice:hello', { dir: noManifest, ownerUserId: 1 })
    expect(failed.ok).toBe(false)
    // 旧装载已回收(include disposer 执行),名字释放 → 再装合法目录可成功
    expect(included.every(row => row.disposed)).toBe(true)
    const retry = await loader.mount('user:alice:hello', { dir: good, ownerUserId: 1 })
    expect(retry.ok, retry.error ?? '').toBe(true)
  })

  it('双账号隔离回归:alice 个人工具对 bob 会话不可见且不可执行,共享工具双方可见;卸载即消失', async () => {
    owners.set('alice-session', 1)
    owners.set('bob-session', 2)
    const personalPlugin = writeToolPlugin(join(dir, 'alice-tool'), 'secret')
    const sharedPlugin = writeToolPlugin(join(dir, 'shared-tool'), 'public')
    const personal = await loader.mount('user:alice:secret', { dir: personalPlugin, ownerUserId: 1 })
    const shared = await loader.mount('shared:public', { dir: sharedPlugin })
    expect(personal.ok, personal.error ?? '').toBe(true)
    expect(shared.ok, shared.error ?? '').toBe(true)
    const personalRegistry = included[0]!.registry
    const sharedRegistry = included[1]!.registry
    const aliceAgent = { session: { id: 'alice-session' } }
    const bobAgent = { session: { id: 'bob-session' } }
    const bobTool = personalRegistry.get('user_alice_secret', bobAgent)
    expect(bobTool).toBeUndefined()
    expect(personalRegistry.getAll(bobAgent)).toEqual([])
    expect(personalRegistry.getAll(aliceAgent).map(definition => definition.name)).toEqual(['user_alice_secret'])
    expect(sharedRegistry.get('shared_public', bobAgent)).toBeDefined()
    expect(sharedRegistry.getAll(aliceAgent).map(definition => definition.name)).toEqual(['shared_public'])
    // 即使绕过作用域过滤拿到定义对象,execute 仍按 exec.agent fail-closed
    const aliceTool = personalRegistry.get('user_alice_secret', aliceAgent)
    expect(aliceTool).toBeDefined()
    await expect((aliceTool?.execute as (args: unknown, exec: unknown) => Promise<unknown>)({}, { agent: bobAgent }))
      .rejects.toThrow('当前会话不可用')
    await expect((aliceTool?.execute as (args: unknown, exec: unknown) => Promise<unknown>)({}, {}))
      .rejects.toThrow('当前会话不可用')
    await expect((aliceTool?.execute as (args: unknown, exec: unknown) => Promise<unknown>)({}, { agent: aliceAgent }))
      .resolves.toBe('ok')
    loader.unmount('user:alice:secret')
    expect(personalRegistry.getAll(aliceAgent)).toEqual([])
    expect(sharedRegistry.getAll(bobAgent).map(definition => definition.name)).toEqual(['shared_public'])
  })

  it('bootScan:个人 enabled 行按 owner 挂、共享 enabled 行全局挂;单插件失败不炸', async () => {
    const good = writeToolPlugin(join(dir, 'good'), 'greet')
    const bad = join(dir, 'bad'); mkdirSync(bad)
    const scanLoader = createTenantPluginLoader({
      store: {
        allEnabledUserPlugins: () => [{ pluginId: 'user:alice:good', dir: good, userId: 1 }, { pluginId: 'user:alice:bad', dir: bad, userId: 1 }],
        sharedPlugins: () => [{ pluginId: 'user:alice:good', dir: good, enabled: true }],
        getUserById: id => (id === 1 ? { id: 1, account: 'alice', nickname: 'alice', role: 'user' as const, passwordVersion: 1 } : undefined),
      },
      sessionOwnerOf: () => undefined,
      readTools: () => recorderTools().face,
      readAgentPresets: () => undefined,
      audit: () => {},
    })
    await expect(scanLoader.bootScan()).resolves.toBeUndefined()
    expect(scanLoader.stateOf('user:alice:good').mounted).toBe(true)
    expect(scanLoader.stateOf('user:alice:bad').mounted).toBe(false)
    scanLoader.dispose()
  })

  it('工具名非法(宿主保留字符)拒载', async () => {
    const weird = join(dir, 'weird'); mkdirSync(weird)
    writeFileSync(join(weird, 'package.json'), JSON.stringify({ name: 'f', type: 'module', main: 'index.js' }))
    writeFileSync(join(weird, 'index.js'), 'export function apply(ctx) { ctx.tools.register({ name: "bad name!", execute() {} }) }')
    const r = await loader.mount('user:alice:weird', { dir: weird, ownerUserId: 1 })
    expect(r.ok).toBe(false); expect(r.error).toContain('工具名非法')
  })
})

// ── UI 半边 + 数据面(2026-11-30)─────────────────────────────────────────────

const MODULE_TOKEN = '__ETERNA_TENANT_MODULE_ID__'

/** UI 插件夹具:合法客户端工件(含注册键占位符)+ 工具 + ctx.http 数据面。 */
function writeUiPlugin(root: string, name: string, options?: {
  clientCode?: string
  applyBody?: string
  manifest?: Record<string, unknown>
}): string {
  const dir = join(root, name)
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name,
    version: '0.0.0',
    type: 'module',
    main: 'index.js',
    exports: { '.': './index.js', './client': './lib/client.js' },
    dsh: { client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-slots'] } },
    ...options?.manifest,
  }))
  writeFileSync(join(dir, 'index.js'), [
    'export const inject = ["tools", "http"]',
    'export function apply(ctx) {',
    '  ctx.tools.register({ name: "hello", execute: () => "ok" })',
    options?.applyBody ?? '  ctx.http.register("items", async ({ args }) => ({ echo: args }))',
    '}',
  ].join('\n'))
  writeFileSync(join(dir, 'lib', 'client.js'),
    options?.clientCode ?? `window.__ModuleLoader__.load({ id: "${MODULE_TOKEN}", factory: (require) => ({ apply() {} }) })`)
  return dir
}

describe('装载器:UI 半边与 ctx.http 数据面', () => {
  let dir: string
  let loader: ReturnType<typeof createTenantPluginLoader>

  const store = {
    allEnabledUserPlugins: () => [],
    sharedPlugins: () => [],
    getUserById: (id: number) => (id === 1
      ? { id: 1, account: 'alice', nickname: 'alice', role: 'user' as const, passwordVersion: 1 }
      : id === 2
        ? { id: 2, account: 'bob', nickname: 'bob', role: 'user' as const, passwordVersion: 1 }
        : undefined),
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-tpl-ui-'))
    loader = createTenantPluginLoader({
      store, sessionOwnerOf: () => undefined, readTools: () => recorderTools().face,
      readAgentPresets: () => undefined, audit: () => {},
    })
  })
  afterEach(() => { loader.dispose(); rmSync(dir, { recursive: true, force: true }) })

  it('合法 UI 插件挂载:state.ui.rev / uiOf 返回工件路径', async () => {
    const plugin = writeUiPlugin(dir, 'hello')
    const r = await loader.mount('user:alice:hello', { dir: plugin, ownerUserId: 1 })
    expect(r.ok).toBe(true)
    expect(r.ui?.rev).toMatch(/^[0-9a-f]{12}$/u)
    expect(loader.stateOf('user:alice:hello').ui?.rev).toBe(r.ui?.rev)
    const ui = loader.uiOf('user:alice:hello')
    expect(ui?.clientPath).toBe(join(plugin, 'lib', 'client.js'))
    expect(ui?.layer).toBe('personal')
    expect(loader.uiOf('user:alice:hello', 'shared')).toBeUndefined()
  })

  it('UI 工件缺注册键占位符 / 路径逃逸 → 拒载', async () => {
    const noToken = writeUiPlugin(dir, 'no-token', { clientCode: 'window.__ModuleLoader__.load({ id: "hello", factory: () => ({}) })' })
    const r1 = await loader.mount('user:alice:no-token', { dir: noToken, ownerUserId: 1 })
    expect(r1.ok).toBe(false); expect(r1.error).toContain(MODULE_TOKEN)

    const escape = writeUiPlugin(dir, 'escape', { manifest: { exports: { '.': './index.js', './client': '../outside.js' } } })
    writeFileSync(join(dir, 'outside.js'), `window.__ModuleLoader__.load({ id: "${MODULE_TOKEN}", factory: () => ({}) })`)
    const r2 = await loader.mount('user:alice:escape', { dir: escape, ownerUserId: 1 })
    expect(r2.ok).toBe(false); expect(r2.error).toContain('插件目录内')
  })

  it('数据面:属主可用、他人按不存在、共享层全员可用、卸载即 404', async () => {
    const plugin = writeUiPlugin(dir, 'hello')
    await loader.mount('user:alice:hello', { dir: plugin, ownerUserId: 1 })
    const owner = { id: 1, account: 'alice' }
    const other = { id: 2, account: 'bob' }

    const mine = await loader.dispatchHttp('user:alice:hello', 'items', { a: 1 }, owner)
    expect(mine).toEqual({ ok: true, value: { echo: { a: 1 } } })
    expect(await loader.dispatchHttp('user:alice:hello', 'items', {}, other))
      .toEqual({ ok: false, code: 'tenant/not-found', message: '插件未装载' })
    expect((await loader.dispatchHttp('user:alice:hello', 'missing', {}, owner)).ok).toBe(false)
    expect((await loader.dispatchHttp('user:alice:hello', 'items', {}, other)).ok).toBe(false)

    // 转内置共享副本:任何登录用户可调
    await loader.mount('user:alice:hello', { dir: plugin })
    expect(await loader.dispatchHttp('user:alice:hello', 'items', { b: 2 }, other))
      .toEqual({ ok: true, value: { echo: { b: 2 } } })

    loader.unmount('user:alice:hello', 'shared')
    loader.unmount('user:alice:hello', 'personal')
    expect((await loader.dispatchHttp('user:alice:hello', 'items', {}, owner)).ok).toBe(false)
  })

  it('数据面:重复/非法路径与 handler 抛错都有明确结果', async () => {
    const dup = writeUiPlugin(dir, 'dup', {
      applyBody: '  ctx.http.register("items", () => 1)\n  ctx.http.register("items", () => 2)',
    })
    const rd = await loader.mount('user:alice:dup', { dir: dup, ownerUserId: 1 })
    expect(rd.ok).toBe(false); expect(rd.error).toContain('重复注册')

    const badPath = writeUiPlugin(dir, 'bad-path', { applyBody: '  ctx.http.register("../escape", () => 1)' })
    const rb = await loader.mount('user:alice:bad-path', { dir: badPath, ownerUserId: 1 })
    expect(rb.ok).toBe(false); expect(rb.error).toContain('路径非法')

    const thrower = writeUiPlugin(dir, 'thrower', {
      applyBody: '  ctx.http.register("boom", () => { throw new Error("kaboom") })',
    })
    expect((await loader.mount('user:alice:thrower', { dir: thrower, ownerUserId: 1 })).ok).toBe(true)
    expect(await loader.dispatchHttp('user:alice:thrower', 'boom', {}, { id: 1, account: 'alice' }))
      .toEqual({ ok: false, code: 'tenant/internal', message: 'kaboom' })
  })
})
