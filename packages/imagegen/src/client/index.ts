/**
 * @eterna/imagegen 浏览器半边装配,三块贡献:
 * 1. 官方 `settings.section` 槽注册「多模态生成」分区(模型目录/预设说明);
 * 2. 右侧栏文档预览的**视频渲染器**(mp4/mov/webm/m4v)——上游把这四个后缀列为
 *    「无渲染器」空态,本包注册实现后自动接管(见 video-preview.tsx 头注);
 * 3. 助手回复里产物路径的点开委托——历史消息里的行内代码路径直达右栏
 *    (见 artifact-links.ts 头注;新消息由 adapter 写成 markdown 链接走原生通路)。
 *
 * 不另造独立页面(AGENTS.md:功能一律做成原生扩展点)。
 */
import { ImageGenSection } from './ImageGenSection.tsx'
import type { SidebarRightFace } from './artifact-links.ts'
import { installArtifactLinks } from './artifact-links.ts'
import { installImageGenStyles } from './styles.ts'
import { VIDEO_BODY_ID, VIDEO_PREVIEW_DEFINITION, VideoBody } from './video-preview.tsx'

export const inject = ['slots', 'connection']

/** 本插件的分区 id(宿主按它去重/排序)。 */
export const SECTION_ID = 'eterna-imagegen.settings'

/** 文档预览注册表消费面(上游 `ctx.documentPreviews` 的结构子集)。 */
interface DocumentPreviewsFace {
  register(definition: unknown): () => void
}

interface SlotsFace {
  inject(name: string, fn: () => () => void): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

/** 浏览器 rpc 面(设置分区数据面:imagegen/state|updateConfig|discover)。 */
interface ConnectionFace {
  readonly rpc: {
    call(scope: string, endpoint: string, payload: { args: Record<string, unknown> }): Promise<unknown>
  }
}

/** 延迟注入所需的最小上下文面。 */
interface LateInjectContext {
  readonly slots?: SlotsFace
  readonly connection?: ConnectionFace
  inject?(deps: readonly string[], cb: (scope: LateInjectContext) => void): unknown
  readonly documentPreviews?: DocumentPreviewsFace
  readonly sidebarRight?: SidebarRightFace
}

/** 取消函数(disposer)。 */
type Disposer = () => void

/**
 * 浏览器插件体:设置分区 + 视频预览渲染器 + 产物路径委托。
 * @param ctx - 浏览器插件上下文。
 * @returns 撤销函数(注册随插件 fiber 自撤)。
 */
export function apply(ctx: LateInjectContext): () => void {
  installImageGenStyles()
  const slots = ctx.slots as SlotsFace
  const connection = ctx.connection
  const disposeSection = slots.inject('settings.section', () => slots.register({
    name: 'settings.section',
    id: SECTION_ID,
    order: 60,
    inject: () => ({ connection }),
    label: () => '多模态生成',
  }, ImageGenSection))

  // 视频渲染器与产物委托都依赖「可能晚于本插件装载」的上游服务。
  // 用 ctx.inject 子 fiber 等它们就绪,而不是把服务名写进静态 inject——
  // 静态 inject 缺席会让整个插件一直待激活(设置分区也会跟着消失,
  // 见 access/src/client/tenant-ui-host.ts 的 L10 教训)。
  const disposers: Disposer[] = []

  // body 槽**不依赖** documentPreviews,只是被它的 renderSlot 按 entryKey 取用。
  // 因此在这里同步注册:若也塞进下面的子 fiber,「右栏恢复了上次的视频页签但插件
  // 还没注册 body」的启动窗口里,上游会先渲染 fallback「预览器 视频预览 不可用」
  // (2026-12-01 实测到该瞬态)。同步注册把窗口压到插件 apply 之前。
  disposers.push(slots.inject('sidebar.right.tab.document', () => slots.register({
    name: 'sidebar.right.tab.document',
    key: VIDEO_BODY_ID,
  }, VideoBody)))

  // 定义(后缀认领 + 渲染器选择)才需要 documentPreviews 服务。
  ctx.inject?.(['documentPreviews'], (scope: LateInjectContext) => {
    const previews = scope.documentPreviews
    if (previews === undefined) return
    disposers.push(previews.register({
      ...VIDEO_PREVIEW_DEFINITION,
      title: () => '视频预览',
    }))
  })

  ctx.inject?.(['sidebarRight'], (scope: LateInjectContext) => {
    const sidebarRight = scope.sidebarRight
    if (sidebarRight === undefined) return
    disposers.push(installArtifactLinks(sidebarRight))
  })

  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* 卸载尽力而为 */ }
    }
    disposeSection()
  }
}
