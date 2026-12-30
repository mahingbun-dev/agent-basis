/**
 * m-1 / m-6:插件级装配接线集成测试——真实 Cordis Context 挂载 `defineAccessPlugin().apply`。
 *
 * 覆盖(不 mock apply、不手写 manager.sync):
 * - 5 个必需 inject 服务就绪后 access 插件正常 apply(路由/fetch 注册与 disposer 生效);
 * - `attachments` / `commands` / `subagents` 晚到或 reload 时 `ctx.inject` 回调触发
 *   `ensureAttachmentWraps()`,按原始 Cordis Service 实例装配包装;
 * - 实例替换释放旧包装并包装新实例;插件 dispose 还原全部原始方法;同实例再 apply 重新包装;
 * - M-2 的 commands.execute / subagents.prompt 走真实 Cordis Service(代理解包/还原),
 *   调用内 `activePromptSession()` 携带正确会话 id,调用外清空。
 *
 * n-A:每个用例独立重建 fixture;m-J 诚实边界:真实 provider 注入路径覆盖
 * `ensureAttachmentWraps` 8 个注入点中的 3 个(attachments/commands/subagents);
 * fileUploads/workspaceFiles/officeKit/desktopFiles 的包装行为由
 * attachment-isolation.spec.ts 单测覆盖,未在此逐点做真实 reload。
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { defineAccessPlugin } from '../src/plugin.ts'
import { activePromptSession } from '../src/attachment-guard.ts'
import { UserStore } from '../src/store.ts'

const SHA_OWN = 'a'.repeat(64)
const SHA_OTHER = 'b'.repeat(64)
const idOf = (sha: string): string => `sha256:${sha}`

class AuthSvc extends Service {
  constructor(ctx: Context) { super(ctx, 'connection.authentication') }
  authenticate() { return { rejection: 401 } }
}

class WebServerSvc extends Service {
  readonly routes: string[] = []
  readonly routeDisposals: Array<ReturnType<typeof vi.fn>> = []
  constructor(ctx: Context) { super(ctx, 'webServer') }
  register(route: { path?: unknown }) {
    this.routes.push(typeof route.path === 'string' ? route.path : '')
    const dispose = vi.fn()
    this.routeDisposals.push(dispose)
    return dispose
  }
  tapIndex() { return vi.fn() }
}

class ToolsSvc extends Service {
  constructor(ctx: Context) { super(ctx, 'tools') }
  register() { return vi.fn() }
  getAll() { return [] }
  get() { return undefined }
  setHosts() { return vi.fn() }
}

class LlmSvc extends Service {
  constructor(ctx: Context) { super(ctx, 'llm') }
}

class ConnectionSvc extends Service {
  readonly fetchRoutes: string[] = []
  readonly authentication: unknown
  admit = vi.fn(async () => ({ peer: 'owner' }))
  fetch = {
    register: (route: { path: string }) => {
      this.fetchRoutes.push(route.path)
      return vi.fn()
    },
  }
  createPeer = vi.fn((options: { principal: unknown }) => ({
    id: 'peer',
    principal: options.principal,
    dispose: vi.fn(),
  }))
  constructor(ctx: Context, authentication: unknown) {
    super(ctx, 'connection')
    this.authentication = authentication
  }
}

class AgentsSvc extends Service {
  constructor(ctx: Context) { super(ctx, 'agents') }
  currentInitiator() { return { session: { id: 's-bob' } } }
}

class AttachmentSvc extends Service {
  readonly root: string
  readonly cacheRoot: string
  constructor(ctx: Context, readonly tag: string, root: string, cacheRoot: string) {
    super(ctx, 'attachments')
    this.root = root
    this.cacheRoot = cacheRoot
  }
  fileHostPath(ref: { attachmentId?: string }) { return `${this.tag}:/orig/${ref.attachmentId ?? ''}` }
  imageHostPath(ref: { attachmentId?: string }) { return `${this.tag}:/img/${ref.attachmentId ?? ''}` }
}

class CommandsSvc extends Service {
  constructor(ctx: Context, readonly tag: string) { super(ctx, 'commands') }
  async execute(_agent: unknown, _line: string) { return `${this.tag}:${activePromptSession() ?? 'none'}` }
}

class SubagentsSvc extends Service {
  constructor(ctx: Context, readonly tag: string) { super(ctx, 'subagents') }
  async prompt(_request: unknown) { return `${this.tag}:${activePromptSession() ?? 'none'}` }
}

const protectedProto = (proto: object, method: string): unknown =>
  Object.getOwnPropertyDescriptor(proto, method)?.value

const pluginConfig = {
  attachmentIsolation: {
    enabled: true,
    unknownOwner: 'deny' as const,
    hideForeignHandlePaths: true,
  },
}

describe('插件级 ctx.inject 装配(reload / dispose)', () => {
  let dir: string
  let root: Context
  let baseFiber: ReturnType<Context['plugin']> | undefined
  let pluginFiber: ReturnType<Context['plugin']> | undefined
  let providerFiber: ReturnType<Context['plugin']> | undefined
  let sideStore: UserStore | undefined
  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    dir = mkdtempSync(join(realpathSync(tmpdir()), 'eterna-plugin-inject-'))
    for (const key of ['ETERNA_ACCESS_DIR', 'ETERNA_TENANT_ROOT', 'DSH_HOME']) {
      saved[key] = process.env[key]
    }
    process.env.ETERNA_ACCESS_DIR = join(dir, 'access')
    process.env.ETERNA_TENANT_ROOT = join(dir, 'tenants')
    process.env.DSH_HOME = join(dir, 'dsh')
    root = new Context()
  })

  afterEach(async () => {
    await providerFiber?.dispose()
    await pluginFiber?.dispose()
    await baseFiber?.dispose()
    sideStore?.close()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })

  async function mountBase(): Promise<{ webServer: WebServerSvc; connection: ConnectionSvc }> {
    const webServerBox: { value?: WebServerSvc } = {}
    const connectionBox: { value?: ConnectionSvc } = {}
    baseFiber = root.plugin({
      name: 'plugin-inject-base-stubs',
      apply(c: Context) {
        const auth = new AuthSvc(c)
        webServerBox.value = new WebServerSvc(c)
        new ToolsSvc(c)
        new LlmSvc(c)
        new AgentsSvc(c)
        connectionBox.value = new ConnectionSvc(c, auth)
      },
    })
    await baseFiber.await()
    return { webServer: webServerBox.value as WebServerSvc, connection: connectionBox.value as ConnectionSvc }
  }

  async function mountPlugin(): Promise<void> {
    pluginFiber = root.plugin(defineAccessPlugin(pluginConfig))
    await pluginFiber.await()
  }

  function seedStore(): UserStore {
    sideStore = new UserStore(join(dir, 'access', 'users.db'))
    const bob = sideStore.createUserWithSuffix({ account: 'bob', password: 'password8' })
    sideStore.recordSession('s-bob', bob.user.id, null)
    sideStore.recordAttachmentOwner({
      attachmentId: idOf(SHA_OWN),
      kind: 'image',
      account: 'bob',
      sessionId: 's-bob',
      name: null,
    })
    return sideStore
  }

  async function mountProvider(tag: string): Promise<void> {
    providerFiber = root.plugin({
      name: `plugin-inject-provider-${tag}`,
      apply(c: Context) {
        new AttachmentSvc(c, tag, join(dir, 'att-root'), join(dir, 'att-cache'))
        new CommandsSvc(c, tag)
        new SubagentsSvc(c, tag)
      },
    })
    await providerFiber.await()
  }

  function rawOf(name: string): object {
    const proxy: unknown = root.reflect.get(name, false)
    const raw: unknown = Reflect.get(proxy as object, Symbol.for('cordis.original'))
    return raw as object
  }

  function expectAllWrapped(rawAtt: object, rawCmd: object, rawSub: object): void {
    expect(protectedProto(rawAtt, 'fileHostPath')).not.toBe(protectedProto(AttachmentSvc.prototype, 'fileHostPath'))
    expect(protectedProto(rawAtt, 'imageHostPath')).not.toBe(protectedProto(AttachmentSvc.prototype, 'imageHostPath'))
    expect(protectedProto(rawCmd, 'execute')).not.toBe(protectedProto(CommandsSvc.prototype, 'execute'))
    expect(protectedProto(rawSub, 'prompt')).not.toBe(protectedProto(SubagentsSvc.prototype, 'prompt'))
  }

  function expectAllRestored(rawAtt: object, rawCmd: object, rawSub: object): void {
    expect(protectedProto(rawAtt, 'fileHostPath')).toBe(protectedProto(AttachmentSvc.prototype, 'fileHostPath'))
    expect(protectedProto(rawAtt, 'imageHostPath')).toBe(protectedProto(AttachmentSvc.prototype, 'imageHostPath'))
    expect(protectedProto(rawCmd, 'execute')).toBe(protectedProto(CommandsSvc.prototype, 'execute'))
    expect(protectedProto(rawSub, 'prompt')).toBe(protectedProto(SubagentsSvc.prototype, 'prompt'))
  }

  async function expectBehavior(tag: string): Promise<void> {
    const attachments = root.reflect.get('attachments', false) as unknown as AttachmentSvc
    expect(attachments.fileHostPath({ attachmentId: idOf(SHA_OWN) }))
      .toBe(`${tag}:/orig/${idOf(SHA_OWN)}`)
    expect(attachments.fileHostPath({ attachmentId: idOf(SHA_OTHER) })).toBeUndefined()
    expect(await (root.reflect.get('commands', false) as unknown as CommandsSvc)
      .execute({ session: { id: 's-cmd' } }, 'run')).toBe(`${tag}:s-cmd`)
    expect(await (root.reflect.get('subagents', false) as unknown as SubagentsSvc)
      .prompt({ childSessionId: 's-child' })).toBe(`${tag}:s-child`)
    expect(activePromptSession()).toBeUndefined()
  }

  it('基本 apply:路由/fetch 注册完成,dispose 时执行全部路由 disposer', async () => {
    const { webServer, connection } = await mountBase()
    await mountPlugin()
    expect(webServer.routes).toEqual(expect.arrayContaining(['/login', '/logout', '/account', '/access/api']))
    expect(connection.fetchRoutes).toEqual(expect.arrayContaining([
      '/api/session/prompt',
      '/api/subagents/prompt',
      '/api/session/attachment',
    ]))
    expect(webServer.routeDisposals.length).toBeGreaterThan(0)
    await pluginFiber?.dispose()
    pluginFiber = undefined
    for (const dispose of webServer.routeDisposals) expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('晚到 provider:attachments/commands/subagents 经 ctx.inject 包装生效(本人放行/非本人隐藏)', async () => {
    await mountBase()
    await mountPlugin()
    seedStore()
    await mountProvider('v1')
    const rawAtt = rawOf('attachments')
    const rawCmd = rawOf('commands')
    const rawSub = rawOf('subagents')
    expectAllWrapped(rawAtt, rawCmd, rawSub)
    await expectBehavior('v1')
  })

  it('provider reload:旧实例恢复原型方法,新实例重新包装并生效', async () => {
    await mountBase()
    await mountPlugin()
    seedStore()
    await mountProvider('v1')
    const rawAtt1 = rawOf('attachments')
    const rawCmd1 = rawOf('commands')
    const rawSub1 = rawOf('subagents')
    expectAllWrapped(rawAtt1, rawCmd1, rawSub1)
    await expectBehavior('v1')

    await providerFiber?.dispose()
    providerFiber = undefined

    // 新 provider 就绪触发 ctx.inject 回调 → manager.sync 发现实例更换,先释放旧包装再包装新实例
    await mountProvider('v2')
    const rawAtt2 = rawOf('attachments')
    const rawCmd2 = rawOf('commands')
    const rawSub2 = rawOf('subagents')
    expectAllRestored(rawAtt1, rawCmd1, rawSub1)
    expectAllWrapped(rawAtt2, rawCmd2, rawSub2)
    await expectBehavior('v2')
  })

  it('插件 dispose:还原全部原始方法并释放包装', async () => {
    await mountBase()
    await mountPlugin()
    seedStore()
    await mountProvider('v1')
    const rawAtt = rawOf('attachments')
    const rawCmd = rawOf('commands')
    const rawSub = rawOf('subagents')
    expectAllWrapped(rawAtt, rawCmd, rawSub)

    await pluginFiber?.dispose()
    pluginFiber = undefined
    expectAllRestored(rawAtt, rawCmd, rawSub)
  })

  it('同一 provider 实例重新 apply:重新包装、行为恢复,再次 dispose 还原', async () => {
    const { webServer } = await mountBase()
    await mountPlugin()
    seedStore()
    await mountProvider('v2')
    const rawAtt = rawOf('attachments')
    const rawCmd = rawOf('commands')
    const rawSub = rawOf('subagents')
    expectAllWrapped(rawAtt, rawCmd, rawSub)

    await pluginFiber?.dispose()
    pluginFiber = undefined
    expectAllRestored(rawAtt, rawCmd, rawSub)

    const routesBefore = webServer.routes.length
    await mountPlugin()
    expect(webServer.routes.length).toBeGreaterThan(routesBefore)
    expectAllWrapped(rawAtt, rawCmd, rawSub)
    await expectBehavior('v2')

    const fiber = pluginFiber as { dispose?: () => Promise<unknown> } | undefined
    await fiber?.dispose?.()
    pluginFiber = undefined
    expectAllRestored(rawAtt, rawCmd, rawSub)
  })
})
