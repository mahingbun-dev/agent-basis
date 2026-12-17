/**
 * @eterna/attachments 浏览器半边(WP2.2 薄插件)。
 *
 * 唯一贡献:输入框工具行「附件」按钮(官方席位 conversation.input.left)。
 * 点击打开原生文件选择,经 conversation.createDrafts 注册草稿附件,再由
 * inputActions.addAttachments 挂进当前输入草稿。上传、草稿附件栏、失败重试与
 * 图片预览全部由上游 file-upload / ui-attachment 接管;本插件不自建上传管线,
 * 也不再做附件卡点击预览/DOM 观测/Toast 宿主(2026-12-16 D8 收敛为薄按钮)。
 *
 * 类型采用本地结构面(client-types.ts):浏览器运行的 cordis 服务面比本仓库
 * 安装类型宽,跨包类型导入会引入 dsh 客户端包依赖;运行时鸭子一致,构建期
 * 零外部类型依赖(@eterna/panel 同款纪律)。
 */
import { AttachButton } from './AttachButton.tsx'
import { NS, en, zh } from './locales.ts'
import { injectAttachStyles } from './styles.ts'
import type { AttachmentsClientContext } from './client-types.ts'

/** 依赖服务:slot 注册表、语言、会话控制器(草稿附件入口;注入名 'conversation'
 * = dsh-client-ui-conversation 的 ConversationController,'uiConversation' 是
 * 另一个目标无关注册表服务,不可混用)。 */
export const inject = ['slots', 'locale', 'conversation']

/** 附件入口插件体:注册字典与工具行按钮。
 * @param ctx - 浏览器插件上下文。
 * @returns 撤销全部注册的 disposer。 */
export function apply(ctx: AttachmentsClientContext): () => void {
  injectAttachStyles()
  const disposeLocale = ctx.locale.register(NS, { zh, en })
  const t = ctx.locale.bind(NS)

  const disposeSlot = ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left',
    id: 'eterna-attachments-trigger',
    locale: NS,
    inject: () => ({ t, conversation: ctx.conversation }),
  }, AttachButton))

  return () => {
    disposeSlot()
    disposeLocale()
  }
}
