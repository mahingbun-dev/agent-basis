/**
 * 给附件卡补「可点」的外观与可访问性(2026-12-01)。
 *
 * 卡片由上游渲染,我们无法改它的 JSX,只能在 DOM 上补三层语义:
 * 1. `role="button"` + `tabindex="0"` → 键盘可达、读屏播报为按钮;
 * 2. `aria-label` → 播报「预览 报告.pdf」而不是只念文件名;
 * 3. `data-eterna-previewable` → 样式钩子(手型光标、hover/focus 反馈)。
 *
 * **只有消息卡是真可预览**:草稿卡里的附件还没随 prompt 提交,会话历史里没有
 * 它,点开只能提示「发送后可预览」,所以草稿卡只补 `title` 悬停提示,**不补
 * 手型光标/按钮语义**——否则会诱导用户点一个必然失败的东西。
 *
 * React 重渲染会整块重建节点,所以属性可能被覆盖;用 MutationObserver 补打。
 * 属性写入幂等(先比对再写),避免 observer 自激。
 */
import { injectAttachStyles } from './styles.ts'

/** 标记属性:样式与幂等判断共用。 */
const MARK = 'data-eterna-previewable'

/** 草稿态卡片的独立标记(样式只给 default 光标)。 */
const DRAFT_MARK = 'data-eterna-draft-card'

/** 消息附件区:上游 UserContent 显式输出。 */
const MESSAGE_SCOPE = '[data-message-attachments]'

/**
 * 输入区附件栏:DSH slot 注入的 `data-slot`。
 *
 * **刻意不用类名**:上游是 CSS Modules,产物里是 `Sixlwa_fileCard` /
 * `gSkjMW_card` 这类随构建变化的哈希前缀,按类名选永远命中 0 张。
 */
const COMPOSER_SCOPE = '[data-slot="conversation.input.attachments"]'

/** 扫描面 = 两个容器内的任意带 title 节点。 */
const SCAN_SCOPES = [MESSAGE_SCOPE, COMPOSER_SCOPE] as const

/**
 * 从卡片内的任一节点找到「卡根」。
 *
 * 卡根 = 最近的、带非空 `title` 的元素(两类卡都把完整文件名放 title 上)。
 * @param element - 起点。
 * @returns 卡根;没有时返回 null。
 */
function cardRootOf(element: Element): Element | null {
  for (let current: Element | null = element; current !== null; current = current.parentElement) {
    const title = (current.getAttribute('title') ?? '').trim()
    if (title !== '') return current
  }
  return null
}

/**
 * 给一张消息附件卡补语义(幂等)。
 * @param card - 卡根元素。
 */
function markCard(card: Element): void {
  const name = (card.getAttribute('title') ?? '').trim()
  if (name === '') return
  if (card.getAttribute(MARK) === 'true') {
    // 已标记过;只在标题被换掉(不同文件复用同一节点)时更新播报。
    const expected = `预览 ${name}`
    if (card.getAttribute('aria-label') === expected) return
  }
  card.setAttribute(MARK, 'true')
  card.removeAttribute(DRAFT_MARK)
  card.setAttribute('role', 'button')
  card.setAttribute('tabindex', '0')
  card.setAttribute('aria-label', `预览 ${name}`)
}

/**
 * 给一张草稿卡补**仅提示性**语义(幂等)。
 *
 * 不设 role/tabindex:它在发送前不可预览,做成按钮会让读屏与键盘用户
 * 白白聚焦到一个必然失败的操作上。只挂标记用于样式(默认光标)。
 * @param card - 卡根元素。
 */
function markDraftCard(card: Element): void {
  if (card.getAttribute(DRAFT_MARK) === 'true') return
  card.setAttribute(DRAFT_MARK, 'true')
  card.removeAttribute(MARK)
  card.removeAttribute('role')
  card.removeAttribute('tabindex')
  card.removeAttribute('aria-label')
}

/**
 * 扫描并标记文档内所有附件卡。
 *
 * 只扫两个已知容器(消息附件区 / 输入区附件栏),避免把右栏或别处的
 * 带 title 元素误标。容器内任意带 title 的元素都先归到它的卡根,
 * 再只标卡根——卡内的文件名/体积 span 不应各自变成按钮。
 * @param root - 扫描根,默认 document。
 */
export function markAttachmentCards(root: ParentNode = document): void {
  for (const scope of SCAN_SCOPES) {
    for (const node of root.querySelectorAll(`${scope} [title]`)) {
      if (node.closest('button') !== null) continue
      const card = cardRootOf(node)
      if (card === null) continue
      if (card.closest(scope) === null) continue
      // 同一张卡可能同时被两个 scope 命中的情形不存在(容器互不嵌套),
      // 按消息区优先判定:能在消息区里找到就是可预览的。
      if (card.closest(MESSAGE_SCOPE) !== null) markCard(card)
      else markDraftCard(card)
    }
  }
}

/**
 * 安装观察器,持续为新增/重建的卡片补语义。
 * @returns 卸载函数(断开观察器)。
 */
export function installCardAffordance(): () => void {
  injectAttachStyles()
  markAttachmentCards()
  const observer = new MutationObserver(() => {
    // React 重渲染会整块重建节点,新增节点那条路不足以覆盖属性被抹掉的情况;
    // 每次变动整树补扫一遍(幂等写入,不会自激)。
    markAttachmentCards()
  })
  observer.observe(document.body, { childList: true, subtree: true })
  return () => { observer.disconnect() }
}
