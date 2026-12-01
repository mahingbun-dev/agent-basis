/**
 * 附件入口字典(zh/en):产品可见文案经 ctx.locale 标准席位(dsh 客户端本地化规约)。
 */

export const NS = 'eternaAttachments'

export type AttachmentsLocaleKey =
  | 'attach'
  | 'attach.hint'
  | 'preview.denied'
  | 'preview.notFound'
  | 'preview.unavailable'
  | 'preview.failed'
  | 'preview.draftPending'
  | 'preview.tooLarge'
  | 'preview.openFailed'
  | 'preview.openFailedHint'
  | 'preview.connectionLost'
  | 'preview.refresh'

export const zh: Record<AttachmentsLocaleKey, string> = {
  attach: '附件',
  'attach.hint': '添加图片或文件,发送后 Agent 可直接读取处理',
  'preview.denied': '无法预览:该附件不属于当前会话',
  'preview.notFound': '无法预览:会话里找不到这个附件,或文件已被清理',
  'preview.unavailable': '预览服务未就绪,请稍后重试',
  'preview.failed': '预览失败,请重试',
  'preview.draftPending': '草稿附件发送后就能在右侧预览',
  'preview.tooLarge': '{name} 有 {size},超过预览上限 {limit}',
  'preview.openFailed': '无法在右侧打开该附件',
  'preview.openFailedHint': '该类型的预览器未装载',
  'preview.connectionLost': '连接已断开，刷新页面后重试',
  'preview.refresh': '刷新页面',
}

export const en: Record<AttachmentsLocaleKey, string> = {
  attach: 'Attach',
  'attach.hint': 'Add images or files; the agent can read them after you send',
  'preview.denied': 'Cannot preview: this attachment is not part of the current session',
  'preview.notFound': 'Cannot preview: the attachment is not in this session, or the file was cleaned up',
  'preview.unavailable': 'Preview service is not ready; try again shortly',
  'preview.failed': 'Preview failed; try again',
  'preview.draftPending': 'Send the draft to preview this attachment in the side panel',
  'preview.tooLarge': '{name} is {size}, above the {limit} preview limit',
  'preview.openFailed': 'Cannot open this attachment in the side panel',
  'preview.openFailedHint': 'No preview renderer is installed for this file type',
  'preview.connectionLost': 'Connection lost; refresh the page and try again',
  'preview.refresh': 'Refresh page',
}
