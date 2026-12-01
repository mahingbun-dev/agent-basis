/**
 * ArtifactResolver——产物目录的账号域解析(60 号 WP3/§9.2)。
 *
 * ## 为什么需要它
 * 媒体/文件工具的产物落点此前靠 `agent.options.cwd` 或进程 cwd——多账号下这两者
 * 都不代表账号身份(§9.2 明令「不能继续依赖 agent.options.cwd」)。产物一旦落到共享
 * 目录,账号 A 的图就出现在 B 的机器上(FS-03 失败用例)。
 *
 * ## 解析顺序(§9.2 原文,逐条落点)
 * 1. worker session → 新 realm 命名空间/兼容反查映射 → 当前 AccountRuntime Ticket →
 *    `Execution.directory`;
 * 2. media 子代理 → 父 worker/显式子代理绑定 → 同一 Ticket directory;
 * 3. 非 tasks 的独立媒体会话 → access session/workspace 归属 → 该会话账号工作区;
 * 4. 任一环节失败:**拒绝生成并返回可见错误,不写文件**。
 *
 * 本文件只做 1/2/4 的纯逻辑(3 由装配面经 `sessionWorkspace` 端口给出);归属与目录
 * 存在性都不在这里猜——端口说不清就 fail-closed。
 *
 * ## 与路径鉴权的分工
 * 解析出目录只是「写到哪里」;读写时的越权防护(owner + withinRoot、`../`、软链)
 * 在 artifacts.ts(`assertWithinRoot`)。两者都必过:解析给根,断言守边界。
 */
import { isAbsolute, join, resolve, sep } from 'node:path'
import { workerSessionOwner } from '../executor/dsh.ts'

/** 产物类别(§9.1 目录契约的两棵子树)。 */
export type ArtifactKind = 'images' | 'videos'

/** 解析失败的结构化原因(§9.2 第 4 条「拒绝生成并返回可见错误」)。 */
export type ArtifactResolutionFailure =
  /** 无法从 agent 解析出会话(非模型工具调用/宿主内部)。 */
  | { readonly code: 'noSession' }
  /** worker 会话的工单在本账号 runtime 里不存在(已结束/被删/跨账号猜 id)。 */
  | { readonly code: 'unknownTicket'; readonly realm: string; readonly ticketId: string }
  /** 工单存在但没有执行目录(未 accept 出票/Execution 缺失)。 */
  | { readonly code: 'noExecutionDirectory'; readonly ticketId: string }
  /** 会话不属于任何账号(tasks 之外的独立会话且无 access 归属)。 */
  | { readonly code: 'noAccount'; readonly sessionId: string }
  /** 解析出的目录不在账号工作区内(纵深防御:端口返回了越界路径)。 */
  | { readonly code: 'outsideWorkspace'; readonly realm: string; readonly path: string }

export type ArtifactResolution =
  | { readonly ok: true; readonly realm: string; readonly directory: string; readonly kind: ArtifactKind }
  | { readonly ok: false; readonly failure: ArtifactResolutionFailure }

/** 解析失败的中文可行动提示(工具回包/HTTP 错误体直接展示)。 */
export function artifactFailureMessage(failure: ArtifactResolutionFailure): string {
  switch (failure.code) {
    case 'noSession': return '无法确定产物归属:这次调用没有可识别的会话身份'
    case 'unknownTicket': return `账号 ${failure.realm} 下没有工单 ${failure.ticketId},无法写出产物`
    case 'noExecutionDirectory': return `工单 ${failure.ticketId} 还没有执行目录,请先受理为工单`
    case 'noAccount': return '当前会话没有对应账号,无法确定产物落点'
    case 'outsideWorkspace': return `产物目录不在账号 ${failure.realm} 的工作区内,已拒绝写入`
  }
}

/** 解析所需的账号域事实(端口形状;本包不 import access)。 */
export interface ArtifactPorts {
  /**
   * 会话 → 账号工作区(§9.2 第 3 条;access 会话归属面)。
   * 返回 undefined = 该会话不属于任何账号(fail-closed,不回落 cwd)。
   */
  sessionWorkspace(sessionId: string): { readonly realm: string; readonly workspaceRoot: string } | undefined
  /**
   * worker 会话 → 其工单的执行目录(§9.2 第 1 条;装配面按账号 runtime 的 store 实现)。
   *
   * 注意入参已由本文件按 realm 命名空间解析过(owner/realm + ticketId),实现方只需
   * 在**该 realm 的** store 里取票,不得跨账号查。
   */
  ticketDirectory(realm: string, ticketId: string): string | undefined
  /**
   * media 子代理 → 其父 worker 的会话 id(§9.2 第 2 条;宿主 subagent 路由)。
   * 返回 undefined = 不是子代理或父绑定不可解析。
   */
  parentSession?(sessionId: string): string | undefined
}

/** 会话 id 的取法(宿主 Agent 与测试桩同一读法;multi-account-wiring 同款)。 */
function sessionIdOf(agent: unknown): string | undefined {
  const id = (agent as { readonly id?: unknown } | null | undefined)?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/** 目录是否在根内(不解析软链——软链由读写的 withinRoot 断言按 realpath 再判)。 */
function within(root: string, candidate: string): boolean {
  const base = resolve(root)
  const target = resolve(candidate)
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
}

/**
 * 产物目录解析器(§9.2 的纯逻辑实现)。
 *
 * 解析成功返回**账号工作区内的**目录绝对路径;任何一步说不清即失败——
 * 调用方必须把失败转成可见错误并**不写文件**(§9.2 第 4 条)。
 */
export class ArtifactResolver {
  readonly #ports: ArtifactPorts
  constructor(ports: ArtifactPorts) {
    this.#ports = ports
  }

  /**
   * 为这次工具调用解析产物目录。
   *
   * worker 会话走 §9.2-1(工单执行目录),子代理走 §9.2-2(父 worker 同一 Ticket),
   * 其余会话走 §9.2-3(会话账号工作区的 `.artifacts/<kind>`)。三类结果都必须落在
   * 该账号工作区内,否则 `outsideWorkspace`。
   */
  resolve(agent: unknown, kind: ArtifactKind): ArtifactResolution {
    const sessionId = sessionIdOf(agent)
    if (sessionId === undefined) return { ok: false, failure: { code: 'noSession' } }
    // §9.2-1:worker 会话(带 realm 命名空间或旧形态兼容反查)。
    const worker = workerSessionOwner(sessionId)
    if (worker !== undefined) {
      // 旧形态 `worker-<ticketId>` 没有 realm:交给账号解析补(§14.1 兼容层语义)。
      let realm = worker.realm
      let workspaceRoot: string | undefined
      if (realm === undefined) {
        const account = this.#ports.sessionWorkspace(sessionId)
        if (account === undefined) return { ok: false, failure: { code: 'noAccount', sessionId } }
        realm = account.realm
        workspaceRoot = account.workspaceRoot
      }
      const directory = this.#ports.ticketDirectory(realm, worker.ticketId)
      if (directory === undefined) return { ok: false, failure: { code: 'unknownTicket', realm, ticketId: worker.ticketId } }
      if (workspaceRoot === undefined) {
        // 新形态(带 realm)未在会话归属里出现(worker 会话往往不在 access 会话表):
        // 用 realm 的确定性主会话探工作区(§5.3 masterSessionId 派生),仍由端口给真值。
        workspaceRoot = this.#workspaceOfRealm(realm)
      }
      if (workspaceRoot === undefined) return { ok: false, failure: { code: 'noAccount', sessionId } }
      return within(workspaceRoot, directory)
        ? { ok: true, realm, directory: join(directory, '.eterna', kind), kind }
        : { ok: false, failure: { code: 'outsideWorkspace', realm, path: directory } }
    }
    // §9.2-2:media 子代理 —— 父会话若是 worker,落同一 Ticket。
    const parent = this.#ports.parentSession?.(sessionId)
    if (parent !== undefined) {
      const parentWorker = workerSessionOwner(parent)
      if (parentWorker !== undefined) return this.resolve({ id: parent }, kind)
    }
    // §9.2-3:独立会话 —— 该账号工作区的固定产物目录。
    const account = this.#ports.sessionWorkspace(sessionId)
    if (account === undefined) return { ok: false, failure: { code: 'noAccount', sessionId } }
    const directory = join(account.workspaceRoot, '.artifacts', kind)
    return within(account.workspaceRoot, directory)
      ? { ok: true, realm: account.realm, directory, kind }
      : { ok: false, failure: { code: 'outsideWorkspace', realm: account.realm, path: directory } }
  }

  /**
   * realm → 工作区根(worker 会话的工单目录校验用)。
   *
   * worker 会话不在 access 会话表里(它们由 tasks 自建),所以归属只能经确定性主会话
   * `orchestrator-<realm>` 探(§5.3 的同款派生;端口给真值,本层不拼路径)。
   * 端口缺席或该 realm 无主会话时返回 undefined——不猜路径(§9.2 第 4 条)。
   */
  #workspaceOfRealm(realm: string): string | undefined {
    const probe = this.#ports.sessionWorkspace(`orchestrator-${realm}`)
    return probe?.realm === realm ? probe.workspaceRoot : undefined
  }
}

/** 目录绝对路径断言(纯函数;装配面/工具面共用,便于单测)。 */
export function isAbsoluteArtifactPath(path: string): boolean {
  return isAbsolute(path)
}
