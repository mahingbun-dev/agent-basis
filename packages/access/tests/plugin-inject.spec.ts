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

  it('真实 defineAccessPlugin apply:ctx.inject 包装 arrives/reload、旧包装释放、dispose 还原、重复 apply 重装', async () => {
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
    const webServer = webServerBox.value as WebServerSvc
    const connection = connectionBox.value as ConnectionSvc

    const pluginConfig = {
      attachmentIsolation: {
        enabled: true,
        unknownOwner: 'deny' as const,
        hideForeignHandlePaths: true,
      },
    }
    pluginFiber = root.plugin(defineAccessPlugin(pluginConfig))
    await pluginFiber.await()
    expect(webServer.routes).toEqual(expect.arrayContaining(['/login', '/logout', '/account', '/access/api']))
    expect(connection.fetchRoutes).toEqual(expect.arrayContaining([
      '/api/session/prompt',
      '/api/subagents/prompt',
      '/api/session/attachment',
    ]))
    const routeCount = webServer.routeDisposals.length
    expect(routeCount).toBeGreaterThan(0)

    // access 插件内部 UserStore 共用 users.db 种子:给句柄的 bob 一份附件归属,
    // 用于验证注入回调确实把真实 Service 实例包装生效(本人放行/非本人隐藏句柄)。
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

    // 第一次 provider 晚于 access 插件挂载:只靠 7 条 ctx.inject 回调触发包装。
    const mountProvider = (tag: string): ReturnType<Context['plugin']> => root.plugin({
      name: `plugin-inject-provider-${tag}`,
      apply(c: Context) {
        new AttachmentSvc(c, tag, join(dir, 'att-root'), join(dir, 'att-cache'))
        new CommandsSvc(c, tag)
        new SubagentsSvc(c, tag)
      },
    })
    const rawOf = (name: string): object => {
      const proxy: unknown = root.reflect.get(name, false)
      const raw: unknown = Reflect.get(proxy as object, Symbol.for('cordis.original'))
      return raw as object
    }

    providerFiber = mountProvider('v1')
    await providerFiber.await()
    const attachments1 = root.reflect.get('attachments', false) as unknown as AttachmentSvc
    const rawAtt1 = rawOf('attachments')
    const rawCmd1 = rawOf('commands')
    const rawSub1 = rawOf('subagents')
    expect(protectedProto(rawAtt1, 'fileHostPath')).not.toBe(protectedProto(AttachmentSvc.prototype, 'fileHostPath'))
    expect(protectedProto(rawAtt1, 'imageHostPath')).not.toBe(protectedProto(AttachmentSvc.prototype, 'imageHostPath'))
    expect(protectedProto(rawCmd1, 'execute')).not.toBe(protectedProto(CommandsSvc.prototype, 'execute'))
    expect(protectedProto(rawSub1, 'prompt')).not.toBe(protectedProto(SubagentsSvc.prototype, 'prompt'))
    expect(attachments1.fileHostPath({ attachmentId: idOf(SHA_OWN) }))
      .toBe(`v1:/orig/${idOf(SHA_OWN)}`)
    expect(attachments1.fileHostPath({ attachmentId: idOf(SHA_OTHER) })).toBeUndefined()
    expect(await (root.reflect.get('commands', false) as unknown as CommandsSvc)
      .execute({ session: { id: 's-cmd' } }, 'run')).toBe('v1:s-cmd')
    expect(await (root.reflect.get('subagents', false) as unknown as SubagentsSvc)
      .prompt({ childSessionId: 's-child' })).toBe('v1:s-child')
    expect(activePromptSession()).toBeUndefined()

    // provider reload:旧实例恢复原型方法,新实例重新包装(ctx.inject 回调重触发)。
    await providerFiber.dispose()
    providerFiber = mountProvider('v2')
    await providerFiber.await()
    const attachments2 = root.reflect.get('attachments', false) as unknown as AttachmentSvc
    const rawAtt2 = rawOf('attachments')
    const rawCmd2 = rawOf('commands')
    const rawSub2 = rawOf('subagents')
    expect(protectedProto(rawAtt1, 'fileHostPath')).toBe(protectedProto(AttachmentSvc.prototype, 'fileHostPath'))
    expect(protectedProto(rawCmd1, 'execute')).toBe(protectedProto(CommandsSvc.prototype, 'execute'))
    expect(protectedProto(rawSub1, 'prompt')).toBe(protectedProto(SubagentsSvc.prototype, 'prompt'))
    expect(protectedProto(rawAtt2, 'fileHostPath')).not.toBe(protectedProto(AttachmentSvc.prototype, 'fileHostPath'))
    expect(protectedProto(rawCmd2, 'execute')).not.toBe(protectedProto(CommandsSvc.prototype, 'execute'))
    expect(protectedProto(rawSub2, 'prompt')).not.toBe(protectedProto(SubagentsSvc.prototype, 'prompt'))
    expect(attachments2.fileHostPath({ attachmentId: idOf(SHA_OWN) }))
      .toBe(`v2:/orig/${idOf(SHA_OWN)}`)
    expect(attachments2.fileHostPath({ attachmentId: idOf(SHA_OTHER) })).toBeUndefined()
    expect(await (root.reflect.get('commands', false) as unknown as CommandsSvc)
      .execute({ session: { id: 's-cmd' } }, 'run')).toBe('v2:s-cmd')
    expect(await (root.reflect.get('subagents', false) as unknown as SubagentsSvc)
      .prompt({ childSessionId: 's-child' })).toBe('v2:s-child')

    // 插件 dispose:manager dispose 挂过 disposers,全部原始方法还原,路由 disposer 被执行。
    await pluginFiber.dispose()
    pluginFiber = undefined
    expect(protectedProto(rawAtt2, 'fileHostPath')).toBe(protectedProto(AttachmentSvc.prototype, 'fileHostPath'))
    expect(protectedProto(rawCmd2, 'execute')).toBe(protectedProto(CommandsSvc.prototype, 'execute'))
    expect(protectedProto(rawSub2, 'prompt')).toBe(protectedProto(SubagentsSvc.prototype, 'prompt'))
    for (const dispose of webServer.routeDisposals) expect(dispose).toHaveBeenCalledTimes(1)

    // 同一 provider 实例下重新 apply access 插件:apply 内初始 ensureAttachmentWraps 与
    // ctx.inject 回调都能重新包装(单层/幂等,行为恢复)。
    const routesBefore = webServer.routes.length
    pluginFiber = root.plugin(defineAccessPlugin(pluginConfig))
    await pluginFiber.await()
    expect(webServer.routes.length).toBeGreaterThan(routesBefore)
    expect(protectedProto(rawAtt2, 'fileHostPath')).not.toBe(protectedProto(AttachmentSvc.prototype, 'fileHostPath'))
    expect(protectedProto(rawCmd2, 'execute')).not.toBe(protectedProto(CommandsSvc.prototype, 'execute'))
    expect(protectedProto(rawSub2, 'prompt')).not.toBe(protectedProto(SubagentsSvc.prototype, 'prompt'))
    expect(attachments2.fileHostPath({ attachmentId: idOf(SHA_OWN) }))
      .toBe(`v2:/orig/${idOf(SHA_OWN)}`)
    expect(attachments2.fileHostPath({ attachmentId: idOf(SHA_OTHER) })).toBeUndefined()
    expect(await (root.reflect.get('commands', false) as unknown as CommandsSvc)
      .execute({ session: { id: 's-cmd' } }, 'run')).toBe('v2:s-cmd')
    expect(await (root.reflect.get('subagents', false) as unknown as SubagentsSvc)
      .prompt({ childSessionId: 's-child' })).toBe('v2:s-child')
    expect(activePromptSession()).toBeUndefined()

    await pluginFiber.dispose()
    pluginFiber = undefined
    expect(protectedProto(rawAtt2, 'fileHostPath')).toBe(protectedProto(AttachmentSvc.prototype, 'fileHostPath'))
    expect(protectedProto(rawCmd2, 'execute')).toBe(protectedProto(CommandsSvc.prototype, 'execute'))
    expect(protectedProto(rawSub2, 'prompt')).toBe(protectedProto(SubagentsSvc.prototype, 'prompt'))
  })
})
