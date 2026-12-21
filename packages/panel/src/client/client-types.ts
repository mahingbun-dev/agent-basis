/**
 * 浏览器半边的本地结构类型:仅声明本插件消费的服务面(slots / locale /
 * connection),与 dsh 客户端壳的运行时形状鸭子一致。不导入跨包类型,
 * 客户端 bundle 因此零运行时依赖(基线外部模块除外:react)。
 */
import type { ChipsConfig } from '../chips.ts'

/** 流程启动条配置的客户端快照(每用户各自一套;loading=首拉未归)。 */
export type ChipsClientState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly config: ChipsConfig }
  | { readonly status: 'error'; readonly message: string }

/** 技能目录条目(上游 SkillListValue.skills 的结构子集;守卫 /api/skills/list 返回)。 */
export interface SkillCatalogEntry {
  readonly name: string
  readonly description: string
}

/** 会话技能目录的客户端快照(按会话缓存;无目录服务的旧宿主 = unsupported)。 */
export type SkillCatalogClientState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly skills: readonly SkillCatalogEntry[] }
  | { readonly status: 'error'; readonly message: string }
  | { readonly status: 'unsupported' }

/** 裸 observable 源(main 槽 hooks.snapshot 同式:手写 getSnapshot/subscribe)。 */
export interface ExternalSource<S> {
  getSnapshot(): S
  subscribe(listener: () => void): () => void
}

/** 槽位注册选项(list / keyed 两用的运行时字段)。 */
export interface SlotRegisterOptions {
  readonly name: string
  /** list 槽条目 id(sidebar.panellist 用)。 */
  readonly id?: string
  /** keyed 槽单元格 key(main 用)。 */
  readonly key?: string
  readonly order?: number
  readonly locale?: string
  /** 语言感知标签(侧栏行文案,随活跃语言重解)。 */
  readonly label?: () => string
  /** 注入面:hooks 份额(裸 observable 源)+ 普通值/回调。 */
  readonly inject?: () => Record<string, unknown>
}

/** React 组件(结构面:可调用、接收 props)。 */
export type SlotComponent = (props: never) => unknown

/** 槽位贡献 API(ctx.slots 的消费面)。 */
export interface SlotsFace {
  /** 向已声明槽位贡献一个条目;声明缺席时等待,声明坍塌即撤销。 */
  inject(name: string, contribute: () => (() => void) | Generator<() => void>): () => void
  /** 注册一个条目到槽位(选项字段由槽位 kind 决定)。 */
  register(options: SlotRegisterOptions, component: SlotComponent): () => void
  /** 读取某槽位当前的条目(设置壳跳转用:sidebar.settings 席位上的 store)。 */
  entries?(slot: string): readonly { readonly store?: unknown }[]
}

/** 语言服务消费面。 */
export interface LocaleFace {
  /** 注册命名空间字典;返回撤销函数。 */
  register(ns: string, dictionaries: Record<string, Record<string, string>>): () => void
  /** 绑定命名空间的翻译函数。 */
  bind(ns: string): (key: string) => string
}

/** 宿主 RPC 结果封套(Connection RpcResult 形状)。 */
export interface RpcResult<T> {
  readonly ok: boolean
  readonly value?: T
  readonly error?: { readonly message?: string; readonly code?: string }
}

/** 连接服务消费面(浏览器↔宿主官方 RPC 通道)。 */
export interface ConnectionFace {
  readonly rpc: {
    /** 经 /api 通道调用宿主端点(unary 载荷形状 { args: 命名参数对象 })。 */
    call(channel: string, endpoint: string, payload: unknown): Promise<RpcResult<unknown>>
  }
}

/** 草稿选区(宿主 TokenSpan:起止偏移 + 捕获时的草稿版本号,版本不符即拒写)。 */
export interface DraftSpan {
  readonly start: number
  readonly end: number
  readonly draftRev: number
}

/**
 * 官方注入的输入动作面(宿主 conversation.input.dock 的 inputActions 结构子集;
 * 运行时鸭子一致)。填草稿走 captureInsertion + insertText 两步:后者在草稿已被
 * 改动或编辑器提交锁期间返回 false,是比 setDraft 多出的并发保护。
 */
export interface InputActionsFace {
  /** 捕获当前草稿版本与光标选区(整段替换时只用它的 draftRev)。 */
  captureInsertion(): DraftSpan
  /** 按选区写入文本;草稿版本不符/提交锁中 → false。 */
  insertText(text: string, span: DraftSpan): boolean
}

/** 宿主 Toast 原子(@deepseek-ai/dsh-client-ui-primitives 的结构子集;经 portal 渲染)。 */
export interface ToastProps {
  readonly text: string
  readonly tone?: 'success'
  readonly holdMs?: number
  readonly onDone: () => void
}

/** 浏览器插件上下文(本插件消费的最小服务面)。 */
export interface PanelClientContext {
  readonly slots: SlotsFace
  readonly locale: LocaleFace
  readonly connection: ConnectionFace
}
