/**
 * 浏览器半边的结构面类型(不 import dsh 客户端包;运行时鸭子一致即可,
 * adviser / presence / board 全是这一套做法)。
 */
import type { ReactNode } from 'react'

/** 子槽位规格。 */
export interface SlotSpecFace {
  readonly kind: 'single' | 'list' | 'keyed' | 'chain' | 'hoc'
  readonly scope: 'root' | 'session-maybe' | 'session'
}

/** 槽位注册选项(本包用到的字段子集)。 */
export interface SlotRegisterOptions {
  readonly name: string
  readonly key?: string
  readonly id?: string
  readonly order?: number
  readonly children?: Record<string, SlotSpecFace>
  readonly inject?: () => Record<string, unknown>
}

/** slot 注册表消费面。 */
export interface SlotsFace {
  inject(name: string, contribute: () => () => void): () => void
  register(options: SlotRegisterOptions, component: (props: never) => ReactNode): () => void
}

/** 布局面(rc.5 ILayout 真名 selectPanel;key=null 回会话)。 */
export interface LayoutFace {
  selectPanel(key: string | null): void
}

/** 会话引用。 */
export interface SessionRefFace {
  readonly sessionId: string
  release(): void
}

/** 会话服务消费面(retain + 刷新父会话投影)。 */
export interface SessionsFace {
  retain(target: string, options: {
    readonly source: string
    readonly signal?: AbortSignal
    /**
     * 声明要保留计算的能力面。`conversation: true` 必须显式给:上游会话装配的折叠
     * 只在有引用保留 conversation facet 时才运行(ui-conversation assembly.ts
     * retainedConversation)——不给则消息列表恒为空。
     */
    readonly facets?: Readonly<Record<string, true>>
  }): SessionRefFace
  refreshProjections(sessionId: string): Promise<void>
}

/** 右侧栏导航面(全屏预览切换)。 */
export interface SidebarRightFace {
  readonly mounted?: { getSnapshot(): string | undefined }
  enterFullscreen(): void
  exitFullscreen(): void
}

/** 一次分页读的返回值(remote.workspaceFiles.read)。 */
export interface WorkspaceFileTextFace {
  readonly offset: number
  readonly text: string
  readonly lines: number
  readonly eof: boolean
  /** 文件新鲜度令牌(上游 WorkspaceFileText 继承 WorkspaceFileStat.version)。 */
  readonly version?: string
}

/** Remote 结果(判别联合)。 */
export type RemoteResultFace<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown }

/** 文件元数据(workspaceFiles.stat 的返回子集)。 */
export interface WorkspaceFileStatFace {
  readonly absolutePath: string
  readonly version: string
  readonly bytes?: number
}

/** 文件字节窗口(workspaceFiles.readBytes 的返回子集)。 */
export interface WorkspaceFileBytesFace {
  readonly offset: number
  readonly data: Uint8Array
  readonly eof: boolean
}

/** workspaceFiles Remote 消费面。 */
export interface WorkspaceFilesFace {
  read(
    sessionId: string,
    path: string,
    range: { readonly offset?: number; readonly limit?: number },
    signal?: AbortSignal,
  ): Promise<RemoteResultFace<WorkspaceFileTextFace>>
  stat?(sessionId: string, path: string, signal?: AbortSignal): Promise<RemoteResultFace<WorkspaceFileStatFace>>
  readBytes?(
    sessionId: string,
    path: string,
    range: { readonly offset?: number; readonly limit?: number },
    signal?: AbortSignal,
  ): Promise<RemoteResultFace<WorkspaceFileBytesFace>>
}

/** `ctx.remote` 消费面。 */
export interface RemoteFace {
  readonly workspaceFiles: WorkspaceFilesFace
}

/** 浏览器插件上下文(只声明本包消费的服务)。 */
export interface ReaderClientContext {
  readonly slots: SlotsFace
  readonly layout: LayoutFace
  readonly sessions: SessionsFace
  readonly sidebarRight: SidebarRightFace
  readonly remote?: RemoteFace
}

/** 标准会话 props(本包用到的子集)。 */
export interface ReaderSessionStandardProps {
  readonly sessionId?: string | undefined
  readonly useSession?: <T>(selector: (s: {
    readonly blank: boolean
    readonly running: boolean
    readonly awaitingFirstTurn: boolean
    readonly promptAttempted: boolean
    readonly openState: string
  }) => T) => T
  readonly useConversation?: <T>(selector: (s: { readonly activeTargets: ReadonlySet<unknown> }) => T) => T
  readonly useInput?: <T>(selector: (s: { readonly draft: string; readonly phase: string }) => T) => T
  readonly inputActions?: {
    setDraft(text: string): void
    submit(): void
    focus?(): void
  }
  readonly renderSlot?: (key: string, owner: object, opts?: { readonly hookContext?: unknown }) => ReactNode
  readonly renderFactorySlot?: (
    name: string,
    props: object,
    options?: { readonly slots?: Record<string, (props: never) => ReactNode> },
  ) => ReactNode
  readonly SessionProvider?: (props: {
    readonly session: SessionRefFace | undefined
    readonly empty?: () => ReactNode
    readonly children: ReactNode
  }) => ReactNode
}
