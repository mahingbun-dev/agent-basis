/**
 * 浏览器半边的结构面类型(不 import dsh 客户端包)。
 *
 * ## 为什么本地声明
 * 浏览器里运行的 cordis 服务面比本仓库安装的类型宽(宿主注入的 slots 有更多成员),
 * 跨包 import 会把 dsh 客户端包拖进本包的构建期依赖。运行时鸭子一致即可——
 * adviser / panel / sessions-eval / attachments 全是这一套做法。
 */
import type { ReactElement } from 'react'

/** slot 注册表的结构面(只认本包用到的 register + inject)。 */
export interface PresenceSlotRegistry {
  register(registration: Record<string, unknown>, component: unknown): () => void
  inject(name: string, register: () => () => void): () => void
}

/** 浏览器插件上下文(只声明本包消费的服务)。 */
export interface PresenceClientContext {
  readonly slots: PresenceSlotRegistry
}

/** 组件签名(slot 表的组件面;宿主按 slot 名传不同 props)。 */
export type SlotComponent = (props: never) => ReactElement
