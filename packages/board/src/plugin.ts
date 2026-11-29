/**
 * @eterna/board 插件装配(唯一装配点)。
 *
 * ## 职责边界(铁律 T2)
 * 本包**不注册任何 Web/fetch/RPC 路由**(`packctl tenant-scan` 强制)。
 * HTTP 面全部由 eterna-access 的 `/access/api/board/*` 守卫路由登记,两端经
 * 结构面相遇:`ctx.provide('eternaBoard', service)` + access 侧
 * `ctx.reflect.get('eternaBoard', false)` 现读(与 presence/adviser 同款)。
 *
 * ## 装配的三件事
 * 1. **provide 服务面**:工具面与 access 路由共用同一实例——一处判定,两处同答案。
 * 2. **注册 8 个工具**:根 ctx 注册(预设 isolate 读不到根服务)。
 * 3. **挂纪律段**:`ctx.systemPrompt.section`(装配期文本唯一合法入口)。
 *
 * ## 为什么每件事都 try/catch + 降级
 * 看板是增强面:它挂掉不该让会话起不来。每件装配失败只记日志并继续,
 * 与 audit 缺席降级纪律同款(PLUGIN-AUTHORING §1.1-5)。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createHostPorts } from './host.ts'
import { createBoardSection } from './section.ts'
import { BoardService, type BoardServiceDeps } from './service.ts'
import { registerBoardTools } from './tools.ts'

/** 服务 id(access 侧 reflect 键;唯一事实源)。 */
export const BOARD_SERVICE_ID = 'eternaBoard'

/** 插件名(与 TOGGLEABLE_PLUGINS 的 id 对账)。 */
export const BOARD_PLUGIN_NAME = 'eterna-board'

/** 插件配置。 */
export interface BoardConfig {
  /** 共享池路径(测试注入;生产走 cwd 基默认)。 */
  readonly sharedPath?: string
}

/** systemPrompt.section 的结构面。 */
interface SystemPromptFace {
  section(section: unknown): () => void
}

/** tools.register 的结构面。 */
interface ToolsFace {
  register(definition: ToolDefinition): () => void
}

/** provide 的结构面。 */
type ProvideFace = (id: string, value: unknown) => () => void

/** 宿主 logger 的收窄面(可缺席)。 */
interface LoggerFace {
  info?(message: string): void
  warn?(message: string): void
}

/** 读宿主 logger(缺席不抛)。 */
function hostLogger(ctx: Context): LoggerFace | undefined {
  const logger = (ctx as unknown as { readonly logger?: unknown }).logger
  return typeof logger === 'object' && logger !== null ? logger : undefined
}

/** 异常文本(空消息给类型名;不泄露堆栈)。 */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message === '' ? error.name : error.message
  return String(error)
}

/** 装配产物(测试可直接驱动服务面)。 */
export interface BoardAssembly {
  readonly service: BoardService
  readonly host: ReturnType<typeof createHostPorts>
  dispose(): void
}

/**
 * 装配服务面(不依赖 apply 生命周期,便于测试直接构造)。
 *
 * @param ctx - 插件上下文。
 * @param input.config - 部署配置。
 */
export function assembleBoard(ctx: Context, input: { readonly config: BoardConfig }): BoardAssembly {
  const host = createHostPorts(ctx)
  const deps: BoardServiceDeps = {
    ...input.config.sharedPath === undefined ? {} : { sharedPath: input.config.sharedPath },
    accountExists: account => host.accountExists(account),
    notify: (account, kind, message) => { host.notify(account, kind, message) },
  }
  const service = new BoardService(deps)
  let disposed = false
  return {
    service,
    host,
    dispose() {
      if (disposed) return
      disposed = true
      service.dispose()
    },
  }
}

/**
 * 插件定义。
 *
 * @param config - 部署配置(缺省全默认)。
 */
export function defineBoardPlugin(config: BoardConfig = {}) {
  return {
    name: BOARD_PLUGIN_NAME,
    // 缺声明时 cordis 会**拦截属性访问并抛**(不是静默 undefined),插件整行
    // disable 而日志只有一行 warning(真容器实证)。只列真正用到的服务。
    inject: ['tools', 'systemPrompt'],
    apply(ctx: Context): () => void {
      const log = hostLogger(ctx)
      const disposers: Array<() => void> = []

      let assembly: BoardAssembly
      try {
        assembly = assembleBoard(ctx, { config })
      } catch (error) {
        // 装配失败只降级:会话不该因为看板起不来而不可用。
        log?.warn?.(`[eterna-board] 服务装配失败,任务看板不可用:${errorText(error)}`)
        return () => {}
      }
      const { service, host } = assembly
      disposers.push(() => { assembly.dispose() })

      // ── ① provide 服务面(access 守卫路由经 reflect 现读)────────────────
      try {
        const provide = (ctx as unknown as { provide?: ProvideFace }).provide
        if (typeof provide === 'function') {
          disposers.push(provide.call(ctx, BOARD_SERVICE_ID, service))
        } else {
          log?.warn?.('[eterna-board] 宿主无 provide 面,/access/api/board/* 将回 503')
        }
      } catch (error) {
        log?.warn?.(`[eterna-board] provide 失败:${errorText(error)}`)
      }

      // ── ② 注册 8 个工具(根 ctx ⇒ 全局可见)──────────────────────────
      try {
        const tools = (ctx as unknown as { readonly tools?: ToolsFace }).tools
        if (tools !== undefined && typeof tools.register === 'function') {
          disposers.push(registerBoardTools(definition => tools.register(definition), service, host))
        } else {
          log?.warn?.('[eterna-board] tools 服务缺席,跳过工具注册(页面仍可用)')
        }
      } catch (error) {
        log?.warn?.(`[eterna-board] 工具注册失败:${errorText(error)}`)
      }

      // ── ③ 纪律段(systemPrompt.section)───────────────────────────────
      try {
        const systemPrompt = (ctx as unknown as { readonly systemPrompt?: SystemPromptFace }).systemPrompt
        if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
          disposers.push(systemPrompt.section(createBoardSection()))
        }
      } catch (error) {
        log?.warn?.(`[eterna-board] 纪律段注册失败:${errorText(error)}`)
      }

      return () => {
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch {
            // 单个配逆失败不掩盖其它(卸载零残留优先)
          }
        }
      }
    },
  }
}
