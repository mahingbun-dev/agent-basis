/**
 * @eterna/reader Host 半边:共读子会话的生命周期与修改开关。
 *
 * ## 职责
 * - **打开**:每个「主会话 + 文件」对应一个共读子会话(id 由父会话 id 与文件路径
 *   确定性推导),经 `ctx.subagents.startActivation` + **spawn provider** +
 *   `eterna-reader` preset 创建;child 继承父会话 cwd、独立上下文。
 * - **恢复**:不另建登记表——共读会话就在父会话的 subagent catalog 里,
 *   label 为 `reader`(重启后仍在);再次打开同一文件命中同一 childId 直接复用。
 * - **修改开关**:状态落在 `state.ts` 的进程内表(宿主与 preset 守门行共享);
 *   默认关闭(fail-closed)。
 *
 * ## 契约边界(为什么这里不开路由)
 * 铁律 T2:插件不得自注册 Web 路由/数据端点,必须经 eterna-access 租户守卫。
 * 本模块只提供进程内服务面(`ctx.eternaReader`),HTTP 面由 access 的
 * `/access/api/reader/*` 登记;父会话归属校验在 access 侧(store.sessionOwner)。
 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { registerReaderState, readerStateOf, setReaderModify } from './state.ts'
import { listBackups, restoreBackup, type ReaderBackupEntry } from './backup.ts'

/** 共读子会话在父会话 catalog 里的 durable 标签。 */
export const READER_LABEL = 'reader'

/** 共读会话的子代理 provider:spawn(独立 preset;理由同 adviser,见其 cordis.patch.yml)。 */
export const READER_PROVIDER = 'spawn'

/** 共读会话的 agent preset id(与 cordis.patch.yml 的 preset 段一致)。 */
export const READER_PRESET_ID = 'eterna-reader'

/** 失败码闭集(中文 message 面向用户)。 */
export type ReaderFailureCode =
  | 'forbidden'        // 目标会话不属于调用者 / 不是共读会话
  | 'parent-missing'   // 父会话不存在或未 live 且无法恢复
  | 'preset-missing'   // eterna-reader preset 未装配
  | 'unavailable'      // 依赖服务缺席 / 状态未恢复
  | 'invalid'          // 载荷非法

/** 起一个共读 subagent child 的调用形态(与 adviser 的 AdviserActivationSpec 同形)。 */
export interface ReaderActivationSpec {
  readonly provider: string
  readonly label: string
  readonly name: string
  readonly childId: string
  /**
   * `parent` / `prompt` / `agentPreset` 的中立容器:上游在不同 rc 线有顶层平铺与
   * request 装箱两种形态,本层不决定层级,由 host.ts 端口层双写(adviser 实测定谳)。
   */
  readonly request: {
    readonly parent: unknown
    readonly prompt: readonly { readonly type: 'text'; readonly text: string }[]
    readonly agentPreset: string
    /** 创建时继承的父会话当前模型(与会话页模型一致;此后各自独立)。 */
    readonly agentOptions?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  }
  readonly signal: AbortSignal
  readonly delivery: 'caller'
}

/** 共读会话模型选择(与 adviser 的 AdviserModelSelection 同形)。 */
export interface ReaderModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** 依赖的服务面(结构端口,便于单测注入假件)。 */
export interface ReaderPorts {
  /** 取活的 Agent(存在则返回,不创建)。 */
  getAgent(sessionId: string): { id: string } | undefined
  /** 建/恢复父 Agent(冷恢复用)。 */
  ensureAgent(sessionId: string): Promise<{ id: string } | undefined>
  /** 起一个 subagent child。 */
  startActivation(spec: ReaderActivationSpec): Promise<{ childId: string; messageId?: string }>
  /** 列父会话的 subagent catalog。 */
  listDescendants(parentSessionId: string): Promise<readonly { readonly id: string; readonly label?: string; readonly activity?: string }[]>
  /** 父会话当前模型(创建共读会话时继承;缺席=不覆盖上游默认)。 */
  parentModel(parentSessionId: string): ReaderModelSelection | undefined
  /** 父会话 cwd(工作区根;备份目录与相对路径解析用)。 */
  parentCwd?(parentSessionId: string): string | undefined
  /** 读共读会话当前模型(live 或冷会话投影)。 */
  readModel?(childSessionId: string): Promise<ReaderModelSelection | undefined>
  /** 写共读会话模型(live model.select 或冷会话持久化追加 model/selection)。 */
  writeModel?(childSessionId: string, selection: ReaderModelSelection): Promise<void>
}

/** 共读模型读/写结果。 */
export type ReaderModelOutcome =
  | { readonly ok: true; readonly selection: ReaderModelSelection | undefined }
  | { readonly ok: false; readonly code: ReaderFailureCode; readonly message: string }

/** 模型写入被端口层拒绝(可用性校验失败 / 冷会话被占用)。 */
export class ReaderModelRejection extends Error {
  readonly code: 'invalid' | 'unavailable'

  constructor(code: 'invalid' | 'unavailable', message: string) {
    super(message)
    this.name = 'ReaderModelRejection'
    this.code = code
  }
}

/** 备份列表视图(纯 JSON)。 */
export interface ReaderBackupView {
  readonly id: string
  readonly fileName: string
  readonly createdAt: number
  readonly bytes: number
  readonly reason: string
}

/** 备份列表结果。 */
export type ReaderBackupListResult =
  | { readonly ok: true; readonly backups: readonly ReaderBackupView[] }
  | { readonly ok: false; readonly code: ReaderFailureCode; readonly message: string }

/** 恢复备份结果。 */
export type ReaderRestoreResult =
  | { readonly ok: true; readonly fileName: string }
  | { readonly ok: false; readonly code: ReaderFailureCode; readonly message: string }

/** 打开共读的结果。 */
export type ReaderOpenResult =
  | { readonly ok: true; readonly sessionId: string; readonly modify: boolean; readonly workspaceRoot: string }
  | { readonly ok: false; readonly code: ReaderFailureCode; readonly message: string }

/** 修改开关读写结果。 */
export type ReaderModifyResult =
  | { readonly ok: true; readonly modify: boolean }
  | { readonly ok: false; readonly code: ReaderFailureCode; readonly message: string }

/**
 * 共读子会话 id:父会话 id + 文件路径的短哈希(确定性,重启后推导一致)。
 * @param parentSessionId - 主会话 id。
 * @param filePath - 文件绝对路径(同一文件大小写/分隔符归一前原样入哈希)。
 */
export function mintReaderSessionId(parentSessionId: string, filePath: string): string {
  const hash = createHash('sha1').update(filePath).digest('hex').slice(0, 10)
  return `${parentSessionId}--reader-${hash}`
}

/** 共读子会话首条消息:只做就绪确认,不主动总结或改动文件。 */
export function readerSeedText(filePath: string): string {
  return `你已进入共读,当前文件:${filePath}。请只用一句中文回复「已就绪」,等待用户提问或提出修改要求;不要主动总结,不要改动文件。`
}

/** 共读服务面(access 守卫路由的调用对象)。 */
export class ReaderService {
  // ⚠ 不得写成 TypeScript 参数属性(DSH strip-only TS 加载不支持参数属性,见 adviser service.ts 注)。
  private readonly ports: ReaderPorts

  constructor(ports: ReaderPorts) {
    this.ports = ports
  }

  /**
   * 打开(或恢复)某个「主会话 + 文件」的共读会话。
   * @param parentSessionId - 主会话 id(调用方须已校验归属)。
   * @param filePath - 文件路径(绝对路径或工作区相对路径;原样作为共读目标)。
   */
  async open(parentSessionId: string, filePath: string): Promise<ReaderOpenResult> {
    if (parentSessionId.trim() === '' || filePath.trim() === '') {
      return { ok: false, code: 'invalid', message: '参数不合法:缺少主会话 id 或文件路径' }
    }
    const childId = mintReaderSessionId(parentSessionId, filePath)
    let existing: { readonly id: string; readonly label?: string } | undefined
    try {
      const rows = await this.ports.listDescendants(parentSessionId)
      existing = rows.find(row => row.id === childId)
    } catch {
      existing = undefined
    }
    const parent = this.ports.getAgent(parentSessionId) ?? await this.ports.ensureAgent(parentSessionId)
    const workspaceRoot = parent === undefined ? '' : this.ports.parentCwd?.(parentSessionId) ?? ''
    if (existing !== undefined) {
      // 复用已有共读会话:保留修改开关(默认 false);文件路径不变(id 由路径决定)。
      // 进程重启后运行时状态缺失时,open 补登记(含 workspaceRoot,备份目录要用)。
      const state = registerReaderState({
        childSessionId: childId,
        parentSessionId,
        filePath,
        ...workspaceRoot === '' ? {} : { workspaceRoot },
      })
      return { ok: true, sessionId: childId, modify: state.modify, workspaceRoot: state.workspaceRoot }
    }
    if (parent === undefined) {
      return { ok: false, code: 'parent-missing', message: '主会话不存在或当前不可用' }
    }
    const inherited = this.ports.parentModel(parentSessionId)
    try {
      const activation = await this.ports.startActivation({
        provider: READER_PROVIDER,
        label: READER_LABEL,
        name: `reader-${childId.slice(-6)}`,
        childId,
        request: {
          parent,
          prompt: [{ type: 'text', text: readerSeedText(filePath) }],
          agentPreset: READER_PRESET_ID,
          ...inherited === undefined ? {} : { agentOptions: inherited },
        },
        signal: new AbortController().signal,
        delivery: 'caller',
      })
      const sessionId = activation.childId
      registerReaderState({
        childSessionId: sessionId,
        parentSessionId,
        filePath,
        ...workspaceRoot === '' ? {} : { workspaceRoot },
        modify: false,
      })
      return { ok: true, sessionId, modify: false, workspaceRoot }
    } catch (error) {
      return { ok: false, ...describeFailure(error) }
    }
  }

  /** 校验 child 确为本父会话下的共读子会话。 */
  private async isReaderChild(parentSessionId: string, childSessionId: string): Promise<boolean> {
    if (childSessionId.trim() === '') return false
    // 进程内登记表优先(父会话冷时 catalog 可能读不到;登记表由 open 写入,可信)。
    const state = readerStateOf(childSessionId)
    if (state !== undefined && state.parentSessionId === parentSessionId) return true
    try {
      const rows = await this.ports.listDescendants(parentSessionId)
      return rows.some(row => row.id === childSessionId && row.label === READER_LABEL)
    } catch {
      return false
    }
  }

  /**
   * 读修改开关(只读面)。
   * @param parentSessionId - 主会话 id。
   * @param childSessionId - 共读子会话 id。
   */
  async status(parentSessionId: string, childSessionId: string): Promise<ReaderModifyResult> {
    if (!(await this.isReaderChild(parentSessionId, childSessionId))) {
      return { ok: false, code: 'forbidden', message: '该会话不是本主会话的共读会话' }
    }
    const state = readerStateOf(childSessionId)
    return { ok: true, modify: state?.modify ?? false }
  }

  /**
   * 设置修改开关(写面;进程内状态,默认关闭)。
   * @param parentSessionId - 主会话 id。
   * @param childSessionId - 共读子会话 id。
   * @param modify - 是否允许修改。
   */
  async setModify(parentSessionId: string, childSessionId: string, modify: boolean): Promise<ReaderModifyResult> {
    if (!(await this.isReaderChild(parentSessionId, childSessionId))) {
      return { ok: false, code: 'forbidden', message: '该会话不是本主会话的共读会话' }
    }
    const next = setReaderModify(childSessionId, modify)
    if (next === undefined) {
      // 进程重启后的旧子会话:运行时状态未恢复 → 需要重新打开文件(由 open 补登记)。
      return { ok: false, code: 'unavailable', message: '共读会话尚未就绪,请重新打开文件后再开启修改' }
    }
    return { ok: true, modify: next.modify }
  }

  /**
   * 读/写共读会话的模型(2026-12-23 增补)。
   * 子父关系校验同 setModify;selection 省略=只读。
   */
  async model(
    parentSessionId: string,
    childSessionId: string,
    selection?: ReaderModelSelection,
  ): Promise<ReaderModelOutcome> {
    if (!(await this.isReaderChild(parentSessionId, childSessionId))) {
      return { ok: false, code: 'forbidden', message: '该会话不是本主会话的共读会话' }
    }
    if (selection === undefined) {
      try {
        return { ok: true, selection: await this.ports.readModel?.(childSessionId) }
      } catch (error) {
        return { ok: false, code: 'unavailable', message: `读取共读模型失败:${errorText(error)}` }
      }
    }
    const normalized = normalizeModelSelection(selection)
    if (normalized === undefined) {
      return { ok: false, code: 'invalid', message: '参数不合法:provider/model 不能为空' }
    }
    if (this.ports.writeModel === undefined) {
      return { ok: false, code: 'unavailable', message: '共读模型切换服务未就绪' }
    }
    try {
      await this.ports.writeModel(childSessionId, normalized)
    } catch (error) {
      const code = (error as { code?: unknown } | undefined)?.code
      if (code === 'invalid' || code === 'unavailable') {
        return { ok: false, code, message: errorText(error) }
      }
      return { ok: false, code: 'unavailable', message: `切换共读模型失败:${errorText(error)}` }
    }
    return { ok: true, selection: normalized }
  }

  /** 列出共读会话的自动备份(按时间倒序)。 */
  async backups(parentSessionId: string, childSessionId: string): Promise<ReaderBackupListResult> {
    if (!(await this.isReaderChild(parentSessionId, childSessionId))) {
      return { ok: false, code: 'forbidden', message: '该会话不是本主会话的共读会话' }
    }
    const state = readerStateOf(childSessionId)
    if (state === undefined) {
      return { ok: false, code: 'unavailable', message: '共读会话尚未就绪,请重新打开文件后再试' }
    }
    const entries = await listBackups(state)
    return {
      ok: true,
      backups: entries.map(toBackupView),
    }
  }

  /** 恢复某份自动备份到原文件。 */
  async restore(parentSessionId: string, childSessionId: string, backupId: string): Promise<ReaderRestoreResult> {
    if (!(await this.isReaderChild(parentSessionId, childSessionId))) {
      return { ok: false, code: 'forbidden', message: '该会话不是本主会话的共读会话' }
    }
    const state = readerStateOf(childSessionId)
    if (state === undefined) {
      return { ok: false, code: 'unavailable', message: '共读会话尚未就绪,请重新打开文件后再试' }
    }
    const outcome = await restoreBackup(state, backupId)
    if (!outcome.ok) {
      return {
        ok: false,
        code: outcome.code === 'not-found' ? 'invalid' : outcome.code === 'invalid' ? 'invalid' : 'unavailable',
        message: outcome.message,
      }
    }
    return { ok: true, fileName: outcome.entry.fileName }
  }
}

/** 备份条目 → 列表视图(隐藏宿主绝对路径)。 */
function toBackupView(entry: ReaderBackupEntry): ReaderBackupView {
  return { id: entry.id, fileName: entry.fileName, createdAt: entry.createdAt, bytes: entry.bytes, reason: entry.reason }
}

/** 异常文本(空消息兜一个可读类型名)。 */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message === '' ? error.name : error.message
  return String(error)
}

/**
 * 规范化模型选择(纯函数,单测可钉):provider/model 去空白后必须非空;
 * 档位空串视同省略。
 */
export function normalizeModelSelection(selection: {
  readonly provider?: unknown
  readonly model?: unknown
  readonly reasoningEffort?: unknown
}): ReaderModelSelection | undefined {
  const provider = typeof selection.provider === 'string' ? selection.provider.trim() : ''
  const model = typeof selection.model === 'string' ? selection.model.trim() : ''
  if (provider === '' || model === '') return undefined
  const effort = typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort.trim() : ''
  return { provider, model, ...effort === '' ? {} : { reasoningEffort: effort } }
}

/** 把异常映射为失败码与中文消息(失败码闭集,未知一律 unavailable)。 */
function describeFailure(error: unknown): { code: ReaderFailureCode; message: string } {
  const codeValue = (error as { code?: unknown } | undefined)?.code
  const code = typeof codeValue === 'string' ? codeValue : ''
  const raw = error instanceof Error ? error.message : String(error)
  if (code.includes('agent-preset') || raw.includes('agent-preset')) {
    return { code: 'preset-missing', message: `共读组合(agent preset)未装配:${raw}` }
  }
  if (code.includes('unauthorized') || raw.includes('unauthorized')) {
    return { code: 'forbidden', message: '无权在该会话上创建共读会话' }
  }
  return { code: 'unavailable', message: `共读会话创建失败:${raw}` }
}

/** DSH bundle loader 取 default export 插件实例。 */
export default {
  name: 'eterna-reader',
  apply(ctx: Context): () => void {
    void ctx
    return () => { /* 无资源需要撤销 */ }
  },
}
