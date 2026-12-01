/**
 * 预览失败行的「连接已断开」恢复(2026-12-01)。
 *
 * ## 为什么需要这一层
 * 上游 office 预览在客户端把 `gateway/invocation-unavailable` /
 * `gateway/service-unavailable`（**这一次远程调用没打到服务**，典型场景是服务端
 * 部署/重启后旧标签页的远程通道失效）统一映射成「Office 预览不可用。请在运行
 * …的主机上启用文档预览服务」——文案把客户端连接问题说成服务端没启用，用户会
 * 被引去改服务端配置。失败行挂在 `[data-textpreview-failed]` 节点上，节点里只有
 * 一段说明和一个「重试」按钮，没有可用的扩展槽位，只能在 DOM 上修正。
 *
 * ## 做法
 * - 只改**这一种**失败：`data-textpreview-failed` 存在且说明文案命中
 *   `isOfficeUnavailableText`；转换失败（文件损坏/超大/格式不支持）的文案是准确的，
 *   原样保留。
 * - 说明改成「连接已断开，请刷新页面后重试」，行内按钮改成「刷新页面」并接管点击
 *   （capture 阶段 `stopImmediatePropagation`，不让上游的「重试」也跟着跑）。
 * - React 重渲染会整块重建节点，所以用 MutationObserver 幂等重打（先比对再写）。
 */

/** 恢复后的标记属性（幂等判断 + 便于验收脚本断言）。 */
const MARK = 'data-eterna-preview-recovered'

/** 「刷新页面」按钮的接管标记（React 复用节点时不重复挂监听）。 */
const REFRESH_MARK = 'data-eterna-preview-refresh'

/** 失败行的稳定锚点：上游 OfficeBody 在失败态输出该属性（值 = 失败 code）。 */
const FAILURE_SCOPE = '[data-textpreview-failed]'

/**
 * 文案是否是「Office 预览不可用」那句误导文案。
 *
 * 认前缀而不是整句：品牌层会把 `DeepSeek Harness` 运行期改写成 `EternaAgent`
 * （packages/brand 文本观察器），整句匹配会被改写打断。中英两套都认。
 * @param text - 失败行文案。
 * @returns 命中时 true。
 */
export function isOfficeUnavailableText(text: string): boolean {
  return /office\s*预览不可用|office previews? (?:is|are) unavailable/i.test(text)
}

/** 恢复后的文案（由调用方从 locale 注入，便于中英切换）。 */
export interface PreviewRecoveryCopy {
  readonly connectionLost: string
  readonly refresh: string
}

/** 点「刷新页面」：接管原生按钮，硬刷新后才能重新建立远程通道。 */
function reloadPage(event: Event): void {
  // 上游按钮自己的 onClick 是 request.reload（重新读一次），连接没恢复时必然再失败；
  // capture 阶段直接掐掉，避免「刷新」二字跑的是重试语义。
  event.preventDefault()
  event.stopImmediatePropagation()
  window.location.reload()
}

/**
 * 就地修正一条失败行（幂等）。
 *
 * 命中条件：该节点还没被标记 **或** React 重渲染把文案改回去了；两种情况都要求
 * 当前文案仍是那句「Office 预览不可用」。
 * @param node - `[data-textpreview-failed]` 节点。
 * @param copy - 本地化文案。
 * @returns 是否做了写入。
 */
function patchFailure(node: Element, copy: PreviewRecoveryCopy): boolean {
  const message = node.querySelector('p')
  if (message === null) return false
  const text = message.textContent
  if (node.getAttribute(MARK) === 'true' && text === copy.connectionLost) return false
  if (!isOfficeUnavailableText(text)) return false
  node.setAttribute(MARK, 'true')
  message.textContent = copy.connectionLost
  const button = node.querySelector('button')
  if (button === null) return true
  button.textContent = copy.refresh
  button.setAttribute('aria-label', copy.refresh)
  if (button.getAttribute(REFRESH_MARK) !== 'true') {
    button.setAttribute(REFRESH_MARK, 'true')
    button.addEventListener('click', reloadPage, true)
  }
  return true
}

/**
 * 扫描并修正文档内所有「Office 预览不可用」失败行。
 * @param copy - 本地化文案。
 * @param root - 扫描根，默认 document。
 */
export function markPreviewFailures(copy: PreviewRecoveryCopy, root: ParentNode = document): void {
  for (const node of root.querySelectorAll(FAILURE_SCOPE)) {
    patchFailure(node, copy)
  }
}

/**
 * 安装观察器，持续修正新增/重建的失败行。
 * @param copy - 本地化文案。
 * @param doc - 目标文档，默认全局 document。
 * @returns 卸载函数（断开观察器）。
 */
export function installPreviewRecovery(copy: PreviewRecoveryCopy, doc: Document = document): () => void {
  markPreviewFailures(copy, doc)
  const observer = new MutationObserver(() => {
    // React 重渲染会替换节点或改回文案；每次变动整树补扫一遍（幂等写入，不自激）。
    markPreviewFailures(copy, doc)
  })
  observer.observe(doc.body, { childList: true, subtree: true })
  return () => { observer.disconnect() }
}
