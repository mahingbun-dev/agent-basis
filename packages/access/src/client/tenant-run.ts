/**
 * 个人/共享插件 UI 半边的「在对话里执行」桥(2026-12-02)。
 *
 * 背景(生产会话 session-6e950042 的 83 轮答复把错误认知说成了平台事实):
 * 「个性化页面是纯前端,无法调用插件的工具,想点一下就跑只能转内置」——不成立。
 * 个人插件的 UI 半边是**完整客户端 cordis 插件**(tenant-ui-host 用 loader.create
 * 装进根上下文,不裁剪服务面),它缺的只是**一条成型的通路与配方**。本模块就是
 * 那条通路:
 *
 * - 通路 A(本桥):把一段文本当作**用户消息**发进当前对话(`session.prompt`,
 *   与输入框发送同一条上游 RPC,`session/prompt` 在 mux 里按会话资源授权),
 *   模型随即调用真工具。产物在对话里可见、可审计,权限就是这个人自己的权限。
 * - 通路 B(既有):插件自己的 `ctx.http` 数据面直接读写(`/access/api/my-plugins/http`,
 *   属主鉴权),不经过模型。
 *
 * 转内置只改变「谁看得见」,不改变「能不能执行」——把这点写进 UI 半边模板与
 * 品牌技能,Creator 才不会继续产出「只会复制剪贴板」的页面。
 *
 * 归属纪律:
 * - 目标会话优先取**会话桥**(会话探针写入的、真正渲染主对话的 id;子会话不写),
 *   回退 localStorage 导航快照;两者都解析不出/都是子会话 → fail-closed 返回
 *   `no-session`,由调用页面提示「先打开一个对话」。
 * - 显式 `sessionId` 只在不是子会话时接受(参谋面板/子代理聊天不是执行面)。
 * - 真正的租户边界仍在服务端:上游 mux 策略按会话归属判定 `session/prompt`,
 *   本桥不自行解释身份,也无权越过该门。
 */
import { activeSessionId } from './session-bridge.ts'

/** 服务 id:个人/共享 UI 插件经 `ctx.eternaTenantRun`(或 `ctx.get`)取桥。 */
export const TENANT_RUN_SERVICE_ID = 'eternaTenantRun'

/** 桥的失败码(页面据此选文案,不解析 message)。 */
export type TenantRunFailureCode = 'empty' | 'no-session' | 'subagent' | 'prompt-failed'

/** 一次执行请求的结果。 */
export interface TenantRunResult {
  readonly ok: boolean
  /** 失败码(ok=true 时缺席)。 */
  readonly code?: TenantRunFailureCode
  /** 人话原因(prompt-failed 时带服务端/传输层文案)。 */
  readonly message?: string
  /** 指令实际进入的会话(ok=true 时存在)。 */
  readonly sessionId?: string
}

/** 单条指令的最大长度(与输入框的宽容口径一致;超过即拒,避免误把整篇文章塞进一轮)。 */
export const TENANT_RUN_MAX_CHARS = 32_000

/** 桥的依赖面(纯逻辑单测用假件;接线版在 {@link createTenantRunPorts} 组装)。 */
export interface TenantRunPorts {
  /** 会话桥里最近一次渲染的主对话 id(子会话不写入);缺席 null。 */
  bridgedSessionId(): string | null
  /** localStorage 导航快照回退(`dsh.sessions.current` 的 sessionId)。 */
  storedSessionId(): string | null
  /** 该会话是否是 subagent 子会话(参谋/子代理);解析服务缺席时 false。 */
  isSubagent(sessionId: string): boolean
  /** 作为一条用户消息发进会话(queue 模式,等同输入框发送)。 */
  send(sessionId: string, text: string): Promise<{ readonly ok: boolean; readonly message?: string }>
  /** 回到对话视图(ok 后调用;失败不影响结果)。 */
  reveal(sessionId: string): void
}

/** 暴露给个人/共享 UI 插件的桥面。 */
export interface TenantRunBridge {
  /**
   * 把一条指令作为用户消息发进对话。
   * @param text - 指令正文(纯文本;页面通常是一句「读第 16 份文档」)。
   * @param options - 显式会话与是否切回对话视图(默认 true)。
   * @returns 执行结果;永不 reject。
   */
  run(text: string, options?: {
    readonly sessionId?: string
    readonly reveal?: boolean
  }): Promise<TenantRunResult>
}

/**
 * 建桥(纯逻辑;端口注入便于单测)。
 * @param ports - 依赖面。
 * @returns 桥面。
 */
export function createTenantRunBridge(ports: TenantRunPorts): TenantRunBridge {
  /** 解析目标会话:显式 > 会话桥 > localStorage;子会话一律不算执行面。 */
  const resolveTarget = (explicit: string | undefined): { readonly id?: string; readonly code?: TenantRunFailureCode } => {
    if (explicit !== undefined && explicit !== '') {
      if (ports.isSubagent(explicit)) return { code: 'subagent' }
      return { id: explicit }
    }
    for (const candidate of [ports.bridgedSessionId(), ports.storedSessionId()]) {
      if (candidate === null || candidate === '') continue
      if (ports.isSubagent(candidate)) continue
      return { id: candidate }
    }
    return { code: 'no-session' }
  }

  return {
    async run(text, options) {
      const body = typeof text === 'string' ? text.trim() : ''
      if (body === '') return { ok: false, code: 'empty', message: '指令为空' }
      if (body.length > TENANT_RUN_MAX_CHARS) {
        return { ok: false, code: 'empty', message: `指令过长(上限 ${String(TENANT_RUN_MAX_CHARS)} 字符)` }
      }
      const target = resolveTarget(options?.sessionId)
      if (target.id === undefined) {
        return {
          ok: false,
          code: target.code ?? 'no-session',
          message: target.code === 'subagent' ? '子会话不是执行面' : '先打开一个对话再执行',
        }
      }
      const sent = await ports.send(target.id, body).catch((error: unknown) => ({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      }))
      if (!sent.ok) {
        return { ok: false, code: 'prompt-failed', message: sent.message ?? '发送失败' }
      }
      if (options?.reveal !== false) {
        try {
          ports.reveal(target.id)
        } catch {
          // 切视图失败不影响「已发送」事实:消息已经在会话里。
        }
      }
      return { ok: true, sessionId: target.id }
    },
  }
}

// ── 接线版:真实浏览器 ctx 适配。以下只在页面里被调用,单测走上面的工厂。 ──

/** 发送结果(内部形态;握手层再折成 {@link TenantRunResult})。 */
interface TenantRunSendOutcome {
  readonly ok: boolean
  readonly message?: string
}

/** 会话行为面(prompt 一个动词;结构子集避免 access import 上游客户端包)。 */
export interface TenantRunSessionFace {
  prompt(
    content: readonly { readonly type: 'text'; readonly text: string }[],
    mode: 'queue',
  ): Promise<{ readonly ok: boolean; readonly error?: { readonly message?: string } }>
}

/** 会话引用(上游 SessionReference 的结构子集:行为面在 binding.session 上)。 */
export interface TenantRunReferenceFace {
  readonly sessionId: string
  readonly binding: { readonly session: TenantRunSessionFace }
  readonly ready: Promise<unknown>
  release(): void
}

/** 会话服务面(ClientSessions 的结构子集)。 */
export interface TenantRunSessionsFace {
  using?<T>(
    target: string,
    options: { readonly source: string },
    operation: (reference: TenantRunReferenceFace) => Promise<T>,
  ): Promise<T>
  retain?(target: string, options: { readonly source: string }): TenantRunReferenceFace
  subagentAddress?(sessionId: string): unknown
}

/** 桥接线所需的客户端上下文(结构子集;缺席一律降级)。 */
export interface TenantRunContext {
  readonly sessions?: TenantRunSessionsFace
  /** 会话导航面(ui-workspace):openSession 同时切回对话视图。 */
  readonly uiWorkspace?: { openSession?(sessionId: string): void }
  /** 主面板切换面(layout):uiWorkspace 缺席时用它回对话。 */
  readonly layout?: { selectPanel(key: string | null): void }
}

/** localStorage 导航快照(`dsh.sessions.current`,与模型菜单同一读法)。 */
function storedSessionId(): string | null {
  try {
    // 测试/纯逻辑环境没有 localStorage:类型面按存在处理,运行时按存在性判。
    const storage = (globalThis as { localStorage?: Storage }).localStorage
    const raw = storage === undefined ? null : storage.getItem('dsh.sessions.current')
    const parsed = raw === null ? null : JSON.parse(raw) as { sessionId?: unknown }
    return typeof parsed?.sessionId === 'string' && parsed.sessionId !== '' ? parsed.sessionId : null
  } catch {
    return null
  }
}

/**
 * 组装真实端口。
 * @param ctx - access 客户端上下文。
 * @returns 端口面(sessions 服务缺席时仍返回——`send` 走 `prompt-failed`)。
 */
export function createTenantRunPorts(ctx: TenantRunContext): TenantRunPorts {
  const sessions = ctx.sessions
  return {
    bridgedSessionId: () => activeSessionId(),
    storedSessionId,
    isSubagent: (sessionId) => {
      try {
        return sessions?.subagentAddress?.(sessionId) !== undefined
      } catch {
        return false
      }
    },
    async send(sessionId, text) {
      const content = [{ type: 'text', text }] as const
      /** 复用会话引用发一条 queue 消息(与输入框发送同一条上游 RPC)。 */
      const call = async (reference: TenantRunReferenceFace): Promise<TenantRunSendOutcome> => {
        const result = await reference.binding.session.prompt(content, 'queue')
        return result.ok ? { ok: true } : { ok: false, message: result.error?.message ?? '发送失败' }
      }
      if (sessions !== undefined && typeof sessions.using === 'function') {
        return await sessions.using(sessionId, { source: 'tenantRun' }, call)
      }
      if (sessions !== undefined && typeof sessions.retain === 'function') {
        const reference = sessions.retain(sessionId, { source: 'tenantRun' })
        try {
          await reference.ready
          return await call(reference)
        } finally {
          reference.release()
        }
      }
      return { ok: false, message: '会话服务未就绪,无法在对话里执行' }
    },
    reveal(sessionId) {
      if (typeof ctx.uiWorkspace?.openSession === 'function') {
        ctx.uiWorkspace.openSession(sessionId)
        return
      }
      ctx.layout?.selectPanel(null)
    },
  }
}

/**
 * 建接线版桥。
 * @param ctx - access 客户端上下文。
 * @returns 桥面(可直接 `ctx.provide('eternaTenantRun', …)`)。
 */
export function createTenantRunBridgeFor(ctx: TenantRunContext): TenantRunBridge {
  return createTenantRunBridge(createTenantRunPorts(ctx))
}
