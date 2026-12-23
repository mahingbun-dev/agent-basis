/**
 * 共读的**工具面守门**(preset 最后一行 `@eterna/reader/tool-guard`)。
 *
 * ## 两层保证
 * 1. **全局工具动态 deny**(同 adviser 的 tool-guard):上游 ToolsService 的可见集 =
 *    全局层 ∪ 作用域链层;预设「不挂某行」挡不住根 ctx 注册的全局工具(glue 的
 *    knowledge_propose / memory_write / memory_forget、access 的
 *    install_personal_plugin 等)。取当前全局工具全集 − 只读白名单,任何新增全局
 *    工具默认被挡(fail-closed);订阅 tools/change 追捕晚注册(异步,避免自递归爆栈)。
 * 2. **按会话的修改开关**(tools/pre-execute):共读 preset 为支持修改而挂了
 *    write/edit/bash —— 不能靠「工具面缺失」保证只读,改由 pre-execute 按**子会话**
 *    读修改开关(`state.ts` 进程内表,宿主 open/setModify 写入):
 *
 *    | 工具 | 修改关 | 修改开 |
 *    |---|---|---|
 *    | read / read_image / glob / grep / skill / 白名单全局只读 | 放行 | 放行 |
 *    | write / edit | 拒绝 | 放行(路径边界由 access 的 sandbox pre-execute 钳制) |
 *    | bash / pwsh | 拒绝 | 仅当前文件是 Office 类型时放行(文本文件用 write/edit) |
 *    | 其它任何工具 | 拒绝 | 拒绝(fail-closed) |
 *
 * 表里没有的子会话(进程重启后旧子会话尚未重新 open)→ 拒绝一切写操作(默认只读)。
 *
 * 放行时一律 `next()` 透传:下游 governance/egress 的 deny 规则与规则 ask 仍须生效。
 * 子会话没有审批卡(ask × approval never 会被自动拒绝),因此部署的 governance.rules.yml
 * 必须对允许族显式 allow(默认 allow + allow-fs / allow-shell);规则外本守门显式
 * deny,不依赖审批。拒绝信息一律中文并提示用户如何操作(开启修改开关)。
 */

import { isOfficeKind, kindOf } from './file-kind.ts'
import { readerStateOf } from './state.ts'
import { snapshotBeforeTool } from './backup.ts'

/** 共读允许使用的全局只读工具名(glue 全局注册的知识库只读三件;同 adviser)。 */
export const READER_ALLOWED_GLOBAL_TOOLS: readonly string[] = [
  'knowledge_search',
  'knowledge_read',
  'knowledge_status',
]

/** 修改开关关闭时也永远放行的只读工具名。 */
export const READER_READONLY_TOOLS: readonly string[] = [
  'read',
  'read_image',
  'glob',
  'grep',
  'skill',
]

/** 需要修改开关放行的写文件工具。 */
export const READER_WRITE_TOOLS: readonly string[] = ['write', 'edit']

/** 仅 Office 文件放行的命令执行工具。 */
export const READER_SHELL_TOOLS: readonly string[] = ['bash', 'pwsh']

/** 宿主 tools 服务的最小消费面(结构面,不 import 上游类型包)。 */
interface ToolsFace {
  getAll(): readonly { readonly name?: unknown }[]
  restrict(filter: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }): () => void
}

/** pre-execute 的 ToolExecution 结构子集。 */
export interface GuardExecLike {
  readonly name: string
  readonly arguments?: unknown
  readonly agent?: { readonly session?: { readonly id?: string } }
}

export type GuardDecision = { readonly kind: 'deny'; readonly reason: string } | { readonly kind: 'allow' }
type GuardNext = () => Promise<GuardDecision>

/** 宿主 ctx 的最小消费面。 */
export interface GuardContext {
  readonly tools?: ToolsFace
  readonly on?: (event: string, listener: (...args: never[]) => unknown) => () => void
}

/** 守门装置:返回 disposer(撤销订阅与 pre-execute 监听;restrict 的 disposer 由 scope 关停回收)。 */
export interface ReaderToolGuard {
  /** 立即重算一次全局 deny 面(供测试与诊断)。 */
  sync(reason?: string): void
  /** 撤销全部监听。 */
  dispose(): void
}

/**
 * 造一个共读工具守门装置。
 * @param ctx - 预设内的插件上下文(scope 链的父节点,作用于所有绑定此预设的共读会话)。
 * @returns 守卫装置;`ctx.tools` 缺席时返回空实现(不炸预设挂载)。
 */
export function createReaderToolGuard(ctx: GuardContext): ReaderToolGuard {
  const allowedGlobal = new Set(READER_ALLOWED_GLOBAL_TOOLS)
  const readonly = new Set(READER_READONLY_TOOLS)
  const writes = new Set(READER_WRITE_TOOLS)
  const shells = new Set(READER_SHELL_TOOLS)
  const denied = new Set<string>()
  let disposed = false
  let pending = false
  let stopChange: (() => void) | undefined
  let stopPreExecute: (() => void) | undefined

  const globalNames = (tools: ToolsFace): readonly string[] => {
    try {
      return tools.getAll().flatMap(definition =>
        typeof definition.name === 'string' ? [definition.name] : [])
    } catch {
      return []
    }
  }

  const sync = (_reason = 'manual'): void => {
    const tools = ctx.tools
    if (disposed || tools === undefined) return
    try {
      const target = globalNames(tools).filter(name => !allowedGlobal.has(name) && !denied.has(name))
      if (target.length === 0) return
      tools.restrict({ deny: target })
      for (const name of target) denied.add(name)
    } catch {
      // restrict 的拒绝(无 scope / 未知工具名)静默降级:守门失效时共读可能多看到
      // 几个全局工具,但 pre-execute 层仍会按白名单拒绝(第二道防线)。
    }
  }

  const schedule = (): void => {
    if (pending) return
    pending = true
    queueMicrotask(() => {
      pending = false
      sync('change')
    })
  }

  const onPreExecute = async (exec: GuardExecLike, next: GuardNext): Promise<GuardDecision> => {
    if (disposed) return next()
    const sessionId = typeof exec.agent?.session?.id === 'string' ? exec.agent.session.id : ''
    const name = exec.name
    // 没有会话标识的调用(理论上不进此 scope)透传,不越权干预。
    if (sessionId === '') return next()
    const state = readerStateOf(sessionId)
    if (state === undefined) {
      // 本 scope 只挂共读子会话;命中本 scope 却没有状态(进程重启后旧会话尚未重新 open):
      // 只读工具照常,写与命令一律拒绝(fail-closed,默认只读)。
      if (readonly.has(name) || allowedGlobal.has(name)) return next()
      if (writes.has(name) || shells.has(name)) {
        return deny('共读会话尚未就绪,现在是只读模式。请告诉用户重新打开文件后再修改')
      }
      return deny(`共读会话不能使用工具 ${name}`)
    }
    // 放行时一律 next() 透传:下游 governance/egress 的 deny 规则(凭据面隔离、
    // 出网白名单)与规则 ask 仍须生效(governance-plugin 头注的透传规则)。部署的
    // governance.rules.yml 对允许族显式 allow(默认 allow),子会话即可静默放行;
    // 「ask × 子会话 approval never」只会在规则文件缺失时出现(环境配置问题)。
    if (readonly.has(name) || allowedGlobal.has(name)) return next()
    if (writes.has(name)) {
      if (!state.modify) {
        return deny('修改开关尚未开启。请告诉用户:现在是只读模式,需要先打开输入条上的「可修改」开关')
      }
      // 修改前自动备份(失败不阻断工具;备份目录在 <workspace>/.eterna/reader-backups/)。
      try { await snapshotBeforeTool(state, name, exec.arguments) } catch { /* 备份失败不阻断 */ }
      return next()
    }
    if (shells.has(name)) {
      if (!state.modify) {
        return deny('修改开关尚未开启,不能执行命令。请告诉用户先打开输入条上的「可修改」开关')
      }
      if (!isOfficeKind(kindOf(state.filePath))) {
        return deny('只有 Excel / Word / PPT 等 Office 文件才允许运行命令修改;当前文件请直接用写文件或编辑工具')
      }
      try { await snapshotBeforeTool(state, name, exec.arguments) } catch { /* 备份失败不阻断 */ }
      return next()
    }
    return deny(`共读会话不能使用工具 ${name}`)
  }

  if (ctx.tools !== undefined) {
    sync('mount')
    try {
      stopChange = ctx.on?.('tools/change', schedule)
    } catch {
      stopChange = undefined
    }
  }
  try {
    // tools/pre-execute 在 agent 作用域下派发;挂在 preset scope 的监听随作用域链收到
    // 所有绑定此预设的子会话调用(events.ts「Scope-filtered dispatch」)。
    stopPreExecute = ctx.on?.('tools/pre-execute', (exec: GuardExecLike, next: GuardNext) => onPreExecute(exec, next))
  } catch {
    stopPreExecute = undefined
  }

  return {
    sync: (reason?: string) => { sync(reason) },
    dispose: () => {
      if (disposed) return
      disposed = true
      try { stopPreExecute?.() } catch { /* 已随 scope 回收 */ }
      stopPreExecute = undefined
      try { stopChange?.() } catch { /* 已随 scope 回收 */ }
      stopChange = undefined
    },
  }
}

function deny(reason: string): GuardDecision {
  return { kind: 'deny', reason }
}
