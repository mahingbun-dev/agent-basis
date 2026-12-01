/**
 * 账号模型策略的持久化与内存快照——60 号 §7.1/§10.3 的存储半边。
 *
 * 真值文件:`<账号工作区>/.eterna/model-policy.json`(60 号 §7.1)。
 * 为什么不是 tasks 的 SQLite:策略同时被 Tier2 tasks(选执行模型)与 Tier1 imagegen
 * (选生成模型)消费,放在 tasks 库里会让 imagegen 反向依赖 tasks;放在账号工作区,
 * 两者经结构化端口现读,互不 import(60 号 §7.1 的原文理由)。
 *
 * 三条纪律(对应 §7/§10.3):
 * - **原子写 + CAS**:保存按 `revision` 比较并交换,冲突报 409 类原因,绝不后写覆盖前写;
 * - **落盘前完整校验**:整份文档过 `ModelPolicyDocumentSchema`,失败给可定位的角色原因;
 * - **文件坏 = 不动**:解析失败不返回空策略(那会让热改悄悄清空账号配置),而是显式
 *   报错并让调用方拒绝;空策略只由第一次显式保存产生。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isWorkType, type ExecutionModelSnapshot } from '../core/model.ts'
import {
  ModelPolicyDocumentSchema, emptyModelPolicy, resolveExecutionModel,
  type ModelCatalogPort, type ModelPolicyDocument,
} from './model-policy.ts'

/** 账号策略文件在账号工作区内的位置(60 号 §9.1 目录契约)。 */
export const MODEL_POLICY_FILE = join('.eterna', 'model-policy.json')
/** 策略文件路径(账号工作区 → `.eterna/model-policy.json`)。 */
export const modelPolicyPath = (workspaceRoot: string): string => join(workspaceRoot, MODEL_POLICY_FILE)

/** 保存结果:成功带新文档;冲突带当前修订;校验失败带可定位原因(§10.3)。 */
export type ModelPolicySaveResult =
  | { readonly ok: true; readonly document: ModelPolicyDocument }
  /** 客户端 revision 与磁盘不一致(409):不给文档,让客户端重新加载。 */
  | { readonly ok: false; readonly reason: 'conflict'; readonly currentRevision: number }
  /** 合并后的文档不合法(400):`detail` 指明角色与原因。 */
  | { readonly ok: false; readonly reason: 'invalid'; readonly detail: string }
  /** 磁盘上的文件损坏或不兼容(拒绝覆盖,交由人处理)。 */
  | { readonly ok: false; readonly reason: 'corrupt'; readonly detail: string }

/**
 * 读策略文件。
 *
 * - 文件不存在 = 尚未配置 → 返回 `emptyModelPolicy()`(所有 primary 为 null);
 * - 文件存在但解析失败 → 抛错(调用方据此拒绝本次读写,不静默当成空策略)。
 */
export function readModelPolicy(workspaceRoot: string): ModelPolicyDocument {
  const path = modelPolicyPath(workspaceRoot)
  let text: string
  try { text = readFileSync(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyModelPolicy()
    throw error
  }
  let raw: unknown
  try { raw = JSON.parse(text) }
  catch (error) { throw new Error(`模型策略文件不是合法 JSON:${path}`, { cause: error }) }
  const parsed = ModelPolicyDocumentSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new Error(`模型策略文件不合法(${path}):${issue ? `${issue.path.join('.')}: ${issue.message}` : '未知原因'}`)
  }
  return parsed.data
}

/** 读策略文件但把损坏转成结果(读面用:面板若遇到损坏应显示「需修复」而不是空白表单)。 */
export function loadModelPolicy(workspaceRoot: string): { readonly ok: true; readonly document: ModelPolicyDocument }
  | { readonly ok: false; readonly reason: 'corrupt'; readonly detail: string } {
  try { return { ok: true, document: readModelPolicy(workspaceRoot) } }
  catch (error) { return { ok: false, reason: 'corrupt', detail: error instanceof Error ? error.message : String(error) } }
}

/**
 * 保存策略(整份替换 + CAS)。
 *
 * 写盘顺序:`revision + 1` → 校验 → 写临时文件 → rename(原子)。同目录 rename 在
 * POSIX 上是原子的,读者永远看到旧文档或新文档,不会看到半个 JSON。
 */
export function saveModelPolicy(workspaceRoot: string, patch: {
  /** 客户端读到的 revision;不匹配即冲突(§10.3 的乐观并发)。 */
  readonly revision: number
  /** 只提交脏角色的新值,服务端合并后整份校验。 */
  readonly changes: Partial<Record<string, unknown>>
}): ModelPolicySaveResult {
  const current = loadModelPolicy(workspaceRoot)
  if (!current.ok) return { ok: false, reason: 'corrupt', detail: current.detail }
  if (current.document.revision !== patch.revision) {
    return { ok: false, reason: 'conflict', currentRevision: current.document.revision }
  }
  // 合并脏字段 → revision+1 → 整份校验(strict schema 会拒绝拼错的键)。
  const merged = { ...current.document, ...patch.changes, revision: current.document.revision + 1 }
  const parsed = ModelPolicyDocumentSchema.safeParse(merged)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, reason: 'invalid', detail: issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : '未知原因' }
  }
  const path = modelPolicyPath(workspaceRoot)
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(parsed.data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(temp, path)
  return { ok: true, document: parsed.data }
}

/**
 * 内存快照(60 号 §7.1 的同步执行约束):Engine 的 `decide` 是同步事务,不能在其中读
 * JSON 或等网络。所以解析器只吃本类持有的文档,载入由装配面在 runtime 就绪前完成。
 *
 * 语义:
 * - 构造即载入(坏文件抛错——装配面据此把账号标成「配置需修复」,而不是带病上岗);
 * - `save` 成功后就地换新文档(热改对新工单立即生效,老工单靠自己的 Execution 快照);
 * - `reload` 供外部写入面(另一个进程/面板)之后刷新。
 */
export class AccountModelPolicy {
  readonly #workspaceRoot: string
  #document: ModelPolicyDocument

  constructor(workspaceRoot: string, document?: ModelPolicyDocument) {
    this.#workspaceRoot = workspaceRoot
    // 不给文档才读盘(损坏文件时装配面传空文档:账号其余功能照常,解析端口恒报可行动
    // 原因;修复文件后账号回收重建即恢复)。
    this.#document = document ?? readModelPolicy(workspaceRoot)
  }

  /** 当前文档(只读;解析器直接消费)。 */
  get document(): ModelPolicyDocument { return this.#document }
  get revision(): number { return this.#document.revision }

  /** 保存并热换;失败原样返回原因,不改内存文档。 */
  save(patch: Parameters<typeof saveModelPolicy>[1]): ModelPolicySaveResult {
    const result = saveModelPolicy(this.#workspaceRoot, patch)
    if (result.ok) this.#document = result.document
    return result
  }

  /** 外部写入后重载;损坏时抛错并保留旧文档(不让一个坏文件把运行中的解析面清空)。 */
  reload(): void {
    this.#document = readModelPolicy(this.#workspaceRoot)
  }
}

/**
 * ★60 号 WP5:装配面端口的现成实现——策略快照 + 模型目录 → `resolveExecutionModel`。
 *
 * 由装配面(`TasksOptions.resolveExecutionModel`)注入;`now` 可注入以保持测试可重放。
 * 失败只返回 `{ error }`(60 §13 的可行动文案),**不抛**——executor 把它记在
 * `Execution.modelError` 上,launch 时再显式失败,决策不会在 accept 事务里炸掉整单。
 */
export function executionModelResolver(policy: AccountModelPolicy, catalog: ModelCatalogPort,
  now: () => string = () => new Date().toISOString()): (
  workType: string, effort: string | undefined,
) => ExecutionModelSnapshot | { readonly error: string } {
  return (workType, effort) => {
    // 未知工作类型先在这里挡住(它没有策略角色,落下去只会得到无意义的 undefined 崩溃)。
    if (!isWorkType(workType)) return { error: `未知工作类型「${workType}」:无法解析执行模型` }
    // 目录/文档坏了也只让这张工单失败,不让 Engine 事务抛错(策略文档已在构造时校验过)。
    const resolved = resolveExecutionModel(policy.document, workType, effort, { catalog, selectedAt: now() })
    return resolved.ok ? resolved.snapshot : { error: resolved.message }
  }
}
