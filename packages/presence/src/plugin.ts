/**
 * @eterna/presence 插件装配(唯一装配点)。
 *
 * ## 职责边界(铁律 T2)
 * 本包**不注册任何 Web/fetch/RPC 路由**(`packctl tenant-scan` CI 强制)。
 * HTTP 面全部由 eterna-access 的 `/access/api/presence/*` 守卫路由登记,
 * 两端经结构面相遇:`ctx.provide('eternaPresence', service)` + access 侧
 * `ctx.reflect.get('eternaPresence', false)` 现读(adviser host.ts 同款配方,
 * 两个包互不 import)。
 *
 * ## 装配的四件事
 * 1. **provide 服务面**(`ctx.eternaPresence`):工具面、access 路由、P2 UI 的
 *    数据端点共用同一实例——一处判定,三处同答案。
 * 2. **注册 7 个工具**:根 ctx 注册 ⇒ 全局可见(预设 isolate 读不到根服务,
 *    故不能挂 preset;adviser 54 号实机定谳)。
 * 3. **挂提示词纪律**:`ctx.systemPrompt.section`(装配期文本唯一合法入口)。
 * 4. **补投轮次**:宿主重启后把上次没送到的消息补上;新 Agent 起来时立刻补一轮
 *    (冷会话被打开后以秒级收到积压),另有 60 秒定时器兜底。
 *
 * ## 为什么每件事都 try/catch + 降级
 * presence 是**增强面**:它挂掉不该让会话起不来。故每一件装配失败都只记日志
 * 并继续(`inject` 不声明硬依赖,工具注册失败就只少工具)。
 * 这与 audit 缺席降级纪律同款(PLUGIN-AUTHORING §1.1-5)。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createPresenceSection } from './section.ts'
import { createSessionProbe, type SessionProbe } from './session-probe.ts'
import { PresenceRealmRouter } from './store/realm.ts'
import { PresenceService, resolveConfig, type PresenceServiceDeps } from './service.ts'
import { registerPresenceTools } from './tools.ts'
import type { PresenceConfig } from './types.ts'

/** 服务 id(access 侧 reflect 键;唯一事实源)。 */
export const PRESENCE_SERVICE_ID = 'eternaPresence'

/** 插件名(与 plugin-meta / TOGGLEABLE_PLUGINS 的 id 对账)。 */
export const PRESENCE_PLUGIN_NAME = 'eterna-presence'

/** 补投定时器周期(60 秒:冷会话被打开后最多一分钟收到积压消息)。 */
export const REPLAY_INTERVAL_MS = 60_000

/** 启动补投延迟(让 agents/sessionController 先完成装配,避免整轮空转)。 */
const STARTUP_REPLAY_DELAY_MS = 3_000

/** 结构面:systemPrompt.section(不 import 上游类型包;adviser/memory 同款)。 */
interface SystemPromptFace {
  section(section: unknown): () => void
}

/** 结构面:tools.register(收 ToolDefinition,返回 disposer)。 */
interface ToolsFace {
  register(definition: ToolDefinition): () => void
}

/** 结构面:events.on(返回 disposer)。 */
type OnFace = (event: string, listener: (...args: unknown[]) => void) => () => void

/** 结构面:ctx.provide。 */
type ProvideFace = (id: string, value: unknown) => () => void

/** 精简的宿主 logger 面(可缺席)。 */
interface LoggerFace {
  info?(message: string): void
  warn?(message: string): void
}

/** 读宿主 logger(缺席返回 undefined,不抛)。 */
function hostLogger(ctx: Context): LoggerFace | undefined {
  const logger = (ctx as unknown as { readonly logger?: unknown }).logger
  return typeof logger === 'object' && logger !== null ? logger : undefined
}

/** 异常文本(空消息给类型名;不泄露堆栈)。 */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message === '' ? error.name : error.message
  return String(error)
}

/** 装配产物(供测试直接驱动服务面)。 */
export interface PresenceAssembly {
  readonly service: PresenceService
  readonly router: PresenceRealmRouter
  readonly probe: SessionProbe
  /** 补投一轮(定时器与事件面共用)。 */
  replay(): void
  /** 撤销全部资源(幂等)。 */
  dispose(): void
}

/**
 * 装配服务面(不依赖 apply 生命周期,便于测试直接构造)。
 *
 * @param ctx - 插件上下文。
 * @param input.config - 部署配置。
 * @param input.now - 时钟(测试注入)。
 * @returns 装配产物。
 */
export function assemblePresence(
  ctx: Context,
  input: { readonly config: PresenceConfig; readonly now?: () => number },
): PresenceAssembly {
  const now = input.now ?? (() => Date.now())
  // 租户根与 tasks/memory 同口径:$ETERNA_TENANT_ROOT → $DSH_HOME/workspaces → cwd/workspaces。
  const tenantRoot = process.env.ETERNA_TENANT_ROOT ?? `${process.env.DSH_HOME ?? process.cwd()}/workspaces`
  const probe = createSessionProbe(ctx, { tenantRoot, now })
  const config = resolveConfig(input.config)

  const router = new PresenceRealmRouter({
    dirOf: (account): string | undefined => {
      // 目录解析失败 ⇒ 没有库 ⇒ 服务面 fail-closed(账号目录未开通)。
      const dir = probe.workspaceDirFor(account)
      return dir === undefined ? undefined : dir
    },
    now,
  })

  const deps: PresenceServiceDeps = {
    router,
    ports: probe.ports,
    accountOfSession: sessionId => probe.accountOfSession(sessionId),
    factsOf: sessionId => probe.factsOf(sessionId),
    // 相对投影走探针的 targetFor:sameTree 按**两边**树根比,不在单会话投影里写死。
    projectTarget: (callerSessionId, targetSessionId) => probe.targetFor(callerSessionId, targetSessionId),
    knownSessions: account => probe.knownSessions(account),
    config,
    now,
  }
  const service = new PresenceService(deps)

  /**
   * 一轮维护:先回填冷会话(让花名册有东西可列),再补投待送达消息。
   *
   * 两件事放同一轮是因为它们同频(都是"每 60 秒一次的后台维护"),分成两个定时器
   * 只会多一个要清的资源。回填**必须在补投之前 await**:补投选通道依赖目标事实,
   * 冷会话的事实只有回填后才有——先补投等于对着空缓存判定,启动轮会白跑一遍。
   */
  const replay = (): void => {
    const runReplay = (): void => {
      for (const account of probe.accountsNow()) {
        void service.replayAccount(account).then((summary) => {
          if (summary.attempted > 0) {
            probe.ports.log(
              'info',
              `[eterna-presence] 补投 ${account}: 尝试 ${summary.attempted},送达 ${summary.delivered},过期 ${summary.expired},仍待送 ${summary.stillPending}`,
            )
          }
        }).catch((error: unknown) => {
          probe.ports.log('warn', `[eterna-presence] 补投异常:${errorText(error)}`)
        })
      }
    }
    void probe.backfill().then((added) => {
      if (added > 0) probe.ports.log('info', `[eterna-presence] 冷会话回填 +${added}`)
    }).catch(() => {
      // 回填失败(库被锁/服务缺席)不影响补投:补投只看活 Agent 也照样能工作。
    }).finally(runReplay)
  }

  let disposed = false
  return {
    service,
    router,
    probe,
    replay,
    dispose() {
      if (disposed) return
      disposed = true
      router.dispose()
    },
  }
}

/**
 * 插件定义。
 *
 * @param config - 部署配置(缺省全默认)。
 */
export function definePresencePlugin(config: PresenceConfig = {}) {
  return {
    name: PRESENCE_PLUGIN_NAME,
    // 服务面声明(软依赖语义:inject 只决定「何时可访问」,不阻止加载)。
    // 缺这条时 cordis 会**拦截属性访问并抛** `cannot get property "tools" without
    // inject`——不是静默 undefined。真容器实测:插件整行 disable(7 个 presence_*
    // 工具不注册、systemPrompt 纪律段不挂),而日志只有一行 warning,极易漏看。
    // 列在这里的服务都是「有则用、无则降级」(读取点各自判 undefined)。
    inject: ['tools', 'systemPrompt', 'agents', 'subagents', 'sessionQuery', 'sessionController'],
    apply(ctx: Context, rowConfig?: PresenceConfig): () => void {
      const log = hostLogger(ctx)
      const disposers: Array<() => void> = []
      // 行配置(rc.2 插件 apply 第二参)覆写工厂缺省;环境变量在 resolveConfig 内再优先。
      const effective: PresenceConfig = { ...config, ...(rowConfig ?? {}) }

      let assembly: PresenceAssembly
      try {
        assembly = assemblePresence(ctx, { config: effective })
      } catch (error) {
        // 装配失败只降级:会话不该因为协作面起不来而不可用。
        log?.warn?.(`[eterna-presence] 服务装配失败,会话协作不可用:${errorText(error)}`)
        return () => {}
      }
      const { service, probe } = assembly
      disposers.push(() => { assembly.dispose() })

      // ── ① provide 服务面(access 守卫路由经 reflect 现读)──────────────
      try {
        const provide = (ctx as unknown as { provide?: ProvideFace }).provide
        if (typeof provide === 'function') {
          disposers.push(provide.call(ctx, PRESENCE_SERVICE_ID, service))
        } else {
          log?.warn?.('[eterna-presence] 宿主无 provide 面,access 路由将读不到服务面')
        }
      } catch (error) {
        log?.warn?.(`[eterna-presence] provide 失败:${errorText(error)}`)
      }

      // ── ② 注册 7 个工具(根 ctx ⇒ 全局可见;预设 isolate 读不到根服务)────
      try {
        const tools = (ctx as unknown as { readonly tools?: ToolsFace }).tools
        if (tools !== undefined && typeof tools.register === 'function') {
          disposers.push(registerPresenceTools(
            definition => tools.register(definition),
            service,
            exec => probe.sessionIdOf(exec.agent),
          ))
        } else {
          log?.warn?.('[eterna-presence] tools 服务缺席,跳过工具注册(面板仍可用)')
        }
      } catch (error) {
        log?.warn?.(`[eterna-presence] 工具注册失败:${errorText(error)}`)
      }

      // ── ③ 提示词纪律(systemPrompt.section 是装配期文本唯一合法入口)──────
      try {
        const systemPrompt = (ctx as unknown as { readonly systemPrompt?: SystemPromptFace }).systemPrompt
        if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
          disposers.push(systemPrompt.section(createPresenceSection(resolveConfig(effective))))
        }
      } catch (error) {
        log?.warn?.(`[eterna-presence] 纪律段注册失败:${errorText(error)}`)
      }

      // ── ④ 补投:启动延迟一轮 + 定时器 + 新 Agent 即时一轮 ──────────────
      const runReplay = (): void => { assembly.replay() }
      const startupTimer = setTimeout(runReplay, STARTUP_REPLAY_DELAY_MS)
      const interval = setInterval(runReplay, REPLAY_INTERVAL_MS)
      disposers.push(() => {
        clearTimeout(startupTimer)
        clearInterval(interval)
      })

      try {
        const on = (ctx as unknown as { readonly on?: OnFace }).on
        if (typeof on === 'function') {
          disposers.push(on('agent/created', (...args: unknown[]) => {
            // 新 Agent 起来 = 可能有积压消息正等着它。只补该账号一轮(不全区扫)。
            const payload = args[0] as { readonly agent?: unknown } | undefined
            const sessionId = probe.sessionIdOf(payload?.agent)
            if (sessionId === '') return
            runReplay()
          }))
        }
      } catch (error) {
        log?.warn?.(`[eterna-presence] agent/created 订阅失败:${errorText(error)}(定时器仍在)`)
      }

      return () => {
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch {
            // 单个配逆失败不掩盖其它配逆(卸载零残留优先)。
          }
        }
      }
    },
  }
}

/** DSH bundle loader 取 default export 实例(硬性规范 1:漏写 = 静默不装载)。 */
export default definePresencePlugin()
