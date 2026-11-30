/**
 * 点击委托:把会话里的附件卡变成「打开右侧预览」的入口(2026-12-01)。
 *
 * ## 为什么用 DOM 委托而不是槽位
 * 上游把两种附件卡都写死在组件里,没有给三方留可挂点击的席位:
 * - 聊天消息卡:文件分支在 `UserContent.tsx` 里只是 `<span class="fileCard">`,
 *   而它所在的 `conversation.chat.user.content` 是 **Factory**,同名再注册直接抛
 *   「already has a definition」,既没有 chain 也没有 priority;
 * - 草稿卡:`FileCard.tsx` 纯展示,`conversation.input.attachments` 是 **single**
 *   槽且已被上游 ui-attachment 占用(单槽第二条会遮蔽它,等于整块附件栏消失)。
 * 因此只能在外层用 capture-phase 委托接管点击。`conversation.chat.user.before`
 * 虽然可注入,但它渲染在气泡**外面**,点不到那张卡,不解决问题。
 *
 * ## 定位规则
 * - 会话 id 一律取卡片最近的 `[data-conversation-session]`——同页可能嵌着第二段
 *   对话(参谋面板/子代理),不能依赖「当前会话」这类全局态;
 * - 聊天卡:祖先链上有 `[data-message-attachments]`;
 * - 草稿卡:祖先链上有 `[data-slot="conversation.input.attachments"]`;
 * - 卡片根:两类卡都把完整文件名放在根节点的 `title` 上,所以「最近的带
 *   `title` 的非按钮元素」即卡根——**不能用类名**(上游是 CSS Modules,
 *   产物里是 `Sixlwa_fileCard`/`gSkjMW_card` 这类随构建变化的哈希前缀);
 * - 卡里的 `button`(移除 / 重试)与图片缩略图一律放行,不劫持。
 *
 * ## 寻址
 * 卡片 DOM 只渲染文件名(`title` 属性即完整文件名),没有 attachmentId。因此按
 * **名字**向宿主解析(`POST /api/eterna/attachmentPath`),由服务端在「本人会话 ×
 * 该会话历史」双重门内取权威 ref 并给出宿主路径——客户端不猜路径,也不采信自己的
 * 文件名之外的信息。
 */
import { sessionFileAddress, PREVIEW_MAX_BYTES, formatBytes } from './file-address.ts'
import { postRpc } from './rpc.ts'

/** 右栏导航服务的最小面(ctx.sidebarRight)。 */
export interface SidebarRightFace {
  /**
   * 打开一个资源地址;地址没有类型认领时上游抛错。
   *
   * `destination:'sidebar'` 是必要的:不带它时上游走 `place()` 每次新开 tab,
   * 连点五个附件就堆出五个文档页签;带上后走 `placeIn()` → `findHostContentTab`,
   * 同一文档复用同一页签(与上游文件树的预览行为一致)。
   */
  openResource(address: string, options?: { readonly destination?: 'sidebar' | 'float' }): void
}

/** 宿主解析结果。 */
interface ResolvedAttachment {
  readonly path: string
  readonly name: string
  readonly bytes: number
}

/** 一次点击处理的文案(由 locales 提供,便于中英切换)。 */
export interface FilePreviewCopy {
  readonly denied: string
  readonly notFound: string
  readonly unavailable: string
  readonly failed: string
  readonly draftPending: string
  readonly tooLarge: (name: string, size: string, limit: string) => string
  readonly previewFailed: string
}

/**
 * 两个可预览容器的稳定锚点。
 *
 * - 消息附件区:`data-message-attachments`(上游 UserContent 显式输出);
 * - 输入区附件栏:DSH slot 系统注入的 `data-slot`(不是 CSS Modules 产物)。
 * 都不含哈希,可长期依赖。
 */
const MESSAGE_SCOPE = '[data-message-attachments]'
const COMPOSER_SCOPE = '[data-slot="conversation.input.attachments"]'

/**
 * 判断目标是否「像元素」。
 *
 * 用鸭子类型而不是 `instanceof Element`:跨 realm(iframe、测试环境的伪 DOM)
 * 时 instanceof 会给出错误答案,而这里只需要 closest/getAttribute 两个能力。
 * @param target - 事件目标。
 * @returns 具备元素查询能力时返回该目标。
 */
function asElement(target: EventTarget | null): Element | null {
  if (typeof target !== 'object' || target === null) return null
  const candidate = target as Partial<Element>
  if (typeof candidate.closest !== 'function') return null
  if (typeof candidate.getAttribute !== 'function') return null
  return candidate as Element
}

/**
 * 从卡片内的任一节点找到「卡根」。
 *
 * 卡根 = 最近的、带非空 `title` 的元素。两类卡的根节点都把完整文件名放在
 * `title` 上,而卡片内部没有别的 `title`;卡内按钮由调用方先行放行。
 * @param element - 起点(事件目标)。
 * @returns 卡根;链上没有带 title 的元素时返回 null。
 */
function cardRootOf(element: Element): Element | null {
  for (let current: Element | null = element; current !== null; current = current.parentElement) {
    const title = (current.getAttribute('title') ?? '').trim()
    if (title !== '') return current
  }
  return null
}

/**
 * 从事件目标解析出「该打开哪个附件」。
 *
 * 只认两种容器(消息附件区 / 输入区附件栏),且必须落在某个
 * `[data-conversation-session]` 内。按钮与图片缩略图不参与。
 * @param target - 事件目标。
 * @returns 会话 id、文件名与是否草稿态;不构成附件卡时返回 null。
 */
export function attachmentCardOf(target: EventTarget | null): {
  readonly sessionId: string
  readonly name: string
  readonly draft: boolean
} | null {
  const element = asElement(target)
  if (element === null) return null
  // 卡内的操作按钮(移除/重试)有自己的语义,一律放行。
  if (element.closest('button') !== null) return null
  const inMessage = element.closest(MESSAGE_SCOPE) !== null
  const inComposer = element.closest(COMPOSER_SCOPE) !== null
  if (!inMessage && !inComposer) return null
  // 卡根必须仍在该容器内,避免把容器本身或容器外的 title 当成卡。
  const card = cardRootOf(element)
  if (card === null) return null
  if (card.closest(MESSAGE_SCOPE) === null && card.closest(COMPOSER_SCOPE) === null) return null
  const owner = card.closest('[data-conversation-session]')
  const sessionId = owner?.getAttribute('data-conversation-session') ?? null
  if (sessionId === null || sessionId === '') return null
  const name = (card.getAttribute('title') ?? '').trim()
  if (name === '') return null
  // 草稿卡:附件还没随 prompt 提交,会话历史里必然没有它(见 opener 注释)。
  return { sessionId, name, draft: !inMessage && inComposer }
}

/** 打开器:解析 + 超限判断 + 右栏导航;返回是否成功打开。 */
export function createAttachmentOpener(deps: {
  readonly sidebarRight: SidebarRightFace
  readonly post: typeof postRpc
  readonly notify: (level: 'info' | 'error', text: string) => void
  readonly copy: FilePreviewCopy
}): (target: EventTarget | null) => Promise<boolean> {
  const { sidebarRight, post, notify, copy } = deps
  return async (target) => {
    const hit = attachmentCardOf(target)
    if (hit === null) return false
    // 草稿态不可预览:附件字节虽已落盘,但会话历史里还没有引用,宿主按
    // 「本人会话 × 该会话历史」定位必然找不到它;而 staged 回执是 Agent 私有
    // WeakMap、receiptId 又不出现在 DOM 里,没有可安全使用的寻址通道。
    // 所以这里直接给出准确提示,而不是把「还没发送」说成「找不到了」。
    if (hit.draft) {
      notify('info', copy.draftPending)
      return false
    }
    const result = await post<ResolvedAttachment>('/api/eterna/attachmentPath', {
      sessionId: hit.sessionId,
      name: hit.name,
    })
    if (!result.ok || result.value === undefined) {
      const message = result.error?.message ?? ''
      if (message.includes('不属于你') || message.includes('不存在或不属于')) notify('error', copy.denied)
      else if (message.includes('没有这个附件') || message.includes('已不在存储')) notify('error', copy.notFound)
      else if (message.includes('未就绪') || message.includes('形态不匹配')) notify('error', copy.unavailable)
      else notify('error', copy.failed)
      return false
    }
    const { path, name, bytes } = result.value
    if (bytes > PREVIEW_MAX_BYTES) {
      notify('error', copy.tooLarge(name, formatBytes(bytes), formatBytes(PREVIEW_MAX_BYTES)))
      return false
    }
    try {
      sidebarRight.openResource(sessionFileAddress(hit.sessionId, path), { destination: 'sidebar' })
      return true
    } catch {
      notify('error', copy.previewFailed)
      return false
    }
  }
}

/**
 * 安装 capture-phase 点击与键盘委托。
 *
 * 用 capture 是必要的:卡片本身没有点击处理器,但上游可能在冒泡阶段做选区/
 * 引用处理,先拿到事件才能稳定接管。只有真的命中附件卡才 `preventDefault` +
 * `stopPropagation`,其余事件原样透传。
 *
 * @param opener - 打开器。
 * @returns 卸载函数。
 */
export function installAttachmentCardClicks(opener: (target: EventTarget | null) => Promise<boolean>): () => void {
  const onClick = (event: MouseEvent): void => {
    if (event.defaultPrevented) return
    // 带修饰键的点击是"在别处打开"的意图,交回浏览器/上游。
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const target = event.target
    if (attachmentCardOf(target) === null) return
    event.preventDefault()
    event.stopPropagation()
    void opener(target)
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    const target = event.target
    if (attachmentCardOf(target) === null) return
    event.preventDefault()
    event.stopPropagation()
    void opener(target)
  }
  document.addEventListener('click', onClick, true)
  document.addEventListener('keydown', onKeyDown, true)
  return () => {
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('keydown', onKeyDown, true)
  }
}
