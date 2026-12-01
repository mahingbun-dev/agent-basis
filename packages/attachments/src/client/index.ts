/**
 * @eterna/attachments 浏览器半边。
 *
 * 三块贡献:
 * 1. 输入框工具行「附件」按钮(官方席位 conversation.input.left):经
 *    conversation.createDrafts 注册草稿附件;附件栏(预览/上传/重试)由上游
 *    ui-attachment 占位的 conversation.input.attachments 席位渲染,本插件不自建
 *    上传管线与附件 UI。
 * 2. 附件卡「点开右侧预览」(2026-12-01):聊天消息卡与 composer 草稿卡都是上游
 *    写死的纯展示节点(Factory 不可重注册 / single 槽已被占用),只能在外层用
 *    capture-phase 委托接管点击;寻址与打开见 file-preview.ts 头注。
 * 3. 预览失败提示:常驻 shell.overlay 的 Toast 宿主(无提示时渲染 null)。
 *
 * 类型采用本地结构面(client-types.ts):浏览器运行的 cordis 服务面比本仓库
 * 安装类型宽,跨包类型导入会引入 dsh 客户端包依赖;运行时鸭子一致,构建期
 * 零外部类型依赖(@eterna/panel 同款纪律)。
 */
import { AttachButton } from './AttachButton.tsx'
import { installCardAffordance } from './card-affordance.ts'
import { createAttachmentOpener, installAttachmentCardClicks } from './file-preview.ts'
import { NS, en, zh } from './locales.ts'
import { AttachmentNoticeOverlay, notifyPreviewFailure } from './notice.tsx'
import { installPreviewRecovery } from './preview-recovery.ts'
import { postRpc } from './rpc.ts'
import { injectAttachStyles } from './styles.ts'
import type { AttachmentsClientContext } from './client-types.ts'

/** 依赖服务:slot 注册表、语言、会话控制器(草稿附件入口;注入名 'conversation'
 * = dsh-client-ui-conversation 的 ConversationController,'uiConversation' 是
 * 另一个目标无关注册表服务,不可混用)、右栏导航(附件卡预览)。 */
export const inject = ['slots', 'locale', 'conversation', 'sidebarRight']

/** 附件入口插件体:注册字典、工具行按钮、提示宿主,并安装附件卡预览委托。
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

  // 提示宿主:list/root 框级浮层槽,无提示时不占位。
  const disposeOverlay = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: `${NS}.notice`,
    order: 90,
    locale: NS,
  }, AttachmentNoticeOverlay))

  const opener = createAttachmentOpener({
    sidebarRight: ctx.sidebarRight,
    post: postRpc,
    notify: (_level, text) => { notifyPreviewFailure(text) },
    copy: {
      denied: t('preview.denied'),
      notFound: t('preview.notFound'),
      unavailable: t('preview.unavailable'),
      failed: t('preview.failed'),
      draftPending: t('preview.draftPending'),
      tooLarge: (name, size, limit) => t('preview.tooLarge', { name, size, limit }),
      previewFailed: t('preview.openFailed'),
    },
  })
  const disposeClicks = installAttachmentCardClicks(opener)
  const disposeAffordance = installCardAffordance()
  // 右栏 Office 预览的「连接已断开」恢复：上游把远程调用失败说成「主机未启用
  // 文档预览服务」（服务端部署/重启后旧标签页必现），这里把失败行改成可操作的
  // 「连接已断开 + 刷新页面」。见 preview-recovery.ts 头注。
  const disposeRecovery = installPreviewRecovery({
    connectionLost: t('preview.connectionLost'),
    refresh: t('preview.refresh'),
  })

  return () => {
    disposeRecovery()
    disposeAffordance()
    disposeClicks()
    disposeOverlay()
    disposeSlot()
    disposeLocale()
  }
}
