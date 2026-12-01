/**
 * 产物路径点开右栏预览(2026-12-01)。
 *
 * ## 为什么要 DOM 委托
 * 文生图/视频生成的产物路径以行内代码出现在助手回复里(形如 `<会话工作区>/.eterna/images/x.png`)。
 * 老会话的历史消息早已按纯文本渲染——上游 markdown 不会把绝对路径当文件链接
 * (`AssistantMarkdown` 的 file-link 只认 markdown link 目标),而这些消息的历史
 * 已经定型,无法靠改渲染逻辑补上。因此用 capture-phase 委托把「看起来是产物的
 * 行内代码」接成可点入口。
 *
 * 新消息走另一条更稳的路:`adapter.ts` 把产物行写成 markdown 链接,由上游原生
 * 文件链接直达右栏。两条路径共用同一个右栏地址格式,本文件是历史消息的兜底。
 *
 * ## 判定规则(保守,只在明确是产物时拦截)
 * 1. 目标是 `<code>`,不是 `<pre>` 里的代码块,也不在链接里;
 * 2. 文本 trim 后是**绝对路径**(`/…` 或盘符 `C:/…`),无换行/控制字符;
 * 3. 扩展名在产物白名单里(图片 png/jpg/jpeg/webp/gif、视频 mp4/mov/webm/m4v);
 * 4. 最近的 `[data-conversation-session]` 给出会话 id;
 * 5. 不在输入框区域(那里用户可能在编辑自己的草稿文本)。
 * 任一不满足即原样放行,绝不 preventDefault。
 */
import { sessionFileAddress } from './file-address.ts'

/** 可点开的产物扩展名(小写,无前导点)。 */
export const ARTIFACT_EXTENSIONS: readonly string[] = [
  'png', 'jpg', 'jpeg', 'webp', 'gif',
  'mp4', 'mov', 'webm', 'm4v',
]

/**
 * 输入框区域锚点。
 *
 * 2026-12-01 实测:`[data-slot="conversation.input"]` **不存在**——上游 composer
 * 的稳定属性是 `data-composer-card`(hero 态与对话态共用,`pages.ts` 的落座兜底
 * 也用它)。用错的槽名会让这条守卫恒不命中,输入框里用户自己写的路径文本
 * 也会被劫持去开右栏。
 */
const COMPOSER_SCOPE = '[data-composer-card]'

/** 会话归属锚点(上游 ConversationContent 输出)。 */
const SESSION_SCOPE = '[data-conversation-session]'

/** 供测试钉住:守卫用的选择器必须是真实存在的锚点。 */
export const ARTIFACT_SCOPES = {
  composer: COMPOSER_SCOPE,
  session: SESSION_SCOPE,
} as const

/** 右栏导航服务的最小面(ctx.sidebarRight)。 */
export interface SidebarRightFace {
  /**
   * 打开一个资源地址。
   *
   * `destination:'sidebar'` 是必要的:不带它时上游走 `place()` 每次新开一个页签;
   * 带上后同一文档复用同一页签(与附件预览、文件树行为一致)。
   */
  openResource(address: string, options?: { readonly destination?: 'sidebar' | 'float' }): void
}

/**
 * 判断一段行内代码文本是否是可预览的产物绝对路径。
 * @param text - 行内代码的文本内容。
 * @returns 是产物路径=true。
 */
export function isArtifactPath(text: string): boolean {
  const value = text.trim()
  if (value === '' || value.length > 1024) return false
  // 控制字符/换行/空白:多行代码块被误当行内代码时在这里拦住。
  // `\s` 覆盖 09-0D/20,再补 00-08、0E-1F 与 DEL(合并写会被 lint 判为重段)。
  if (/[\u0000-\u0008\u000e-\u001f\u007f]/.test(value) || /\s/.test(value)) return false
  // 绝对路径:POSIX `/…`,或 Windows 盘符 `C:/…`、`C:\…`。
  const normalized = value.replace(/\\/g, '/')
  if (!normalized.startsWith('/') && !/^[A-Za-z]:\//.test(normalized)) return false
  const name = normalized.slice(normalized.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return false
  const extension = name.slice(dot + 1).toLowerCase()
  return ARTIFACT_EXTENSIONS.includes(extension)
}

/** 鸭子类型的元素判定(跨 realm 时 instanceof 会给出错误答案)。 */
function asElement(target: EventTarget | null): Element | null {
  if (typeof target !== 'object' || target === null) return null
  const candidate = target as Partial<Element>
  if (typeof candidate.closest !== 'function') return null
  if (typeof candidate.getAttribute !== 'function') return null
  return candidate as Element
}

/**
 * 从事件目标解析出「该打开哪个产物」。
 * @param target - 事件目标。
 * @returns 会话 id + 绝对路径;不构成产物行内代码时 null。
 */
export function artifactTargetOf(target: EventTarget | null): {
  readonly sessionId: string
  readonly path: string
} | null {
  const element = asElement(target)
  if (element === null) return null
  // 链接与按钮有自己的语义(原生 markdown 链接已由上游处理)。
  if (element.closest('a') !== null || element.closest('button') !== null) return null
  if (element.closest('pre') !== null) return null
  if (element.closest(COMPOSER_SCOPE) !== null) return null
  const code = element.closest('code')
  if (code === null) return null
  const text = code.textContent
  if (!isArtifactPath(text)) return null
  const owner = code.closest(SESSION_SCOPE)
  const sessionId = owner?.getAttribute('data-conversation-session') ?? null
  if (sessionId === null || sessionId === '') return null
  return { sessionId, path: text.trim() }
}

/**
 * 安装 capture-phase 点击与键盘委托。
 *
 * 用 capture 是必要的:行内代码可能落在可选中文本容器里,冒泡阶段到达时上游
 * 可能已经开始处理选区;先拿到事件才能稳定接管。只有真的命中产物路径才
 * `preventDefault` + `stopPropagation`,其余事件原样透传。
 *
 * @param sidebarRight - 右栏导航服务。
 * @returns 卸载函数。
 */
export function installArtifactLinks(sidebarRight: SidebarRightFace): () => void {
  const open = (target: EventTarget | null): boolean => {
    const hit = artifactTargetOf(target)
    if (hit === null) return false
    try {
      sidebarRight.openResource(sessionFileAddress(hit.sessionId, hit.path), { destination: 'sidebar' })
      return true
    } catch {
      // 地址不被任何类型认领时上游抛错:放行原事件,不制造「点了没反应」。
      return false
    }
  }
  const onClick = (event: MouseEvent): void => {
    if (event.defaultPrevented) return
    // 带修饰键是「在别处打开」的意图,交回浏览器/上游。
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (artifactTargetOf(event.target) === null) return
    if (!open(event.target)) return
    event.preventDefault()
    event.stopPropagation()
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter') return
    if (artifactTargetOf(event.target) === null) return
    if (!open(event.target)) return
    event.preventDefault()
    event.stopPropagation()
  }
  document.addEventListener('click', onClick, true)
  document.addEventListener('keydown', onKeyDown, true)
  return () => {
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('keydown', onKeyDown, true)
  }
}
