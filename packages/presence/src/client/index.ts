/**
 * @eterna/presence 浏览器半边:侧栏「会话协作」入口(`sidebar.panellist`)+
 * 宿主 `main` keyed 页 + 设置弹窗「会话间协作」分区。
 *
 * ## 注册面(三处原生扩展点,无独立页面入口)
 * 1. `main` keyed 页(id = {@link PRESENCE_PANEL_ID}):花名册/重叠/收件箱。
 * 2. `sidebar.panellist` 入口(同 id):侧栏图标 + 标签。
 * 3. `settings.section` 分区(只读配置面)。
 *
 * ## 为什么不用 right-pane tab
 * 协作信息是**跨会话**的(它要看别人的会话),而右栏 tab 的 props 是"当前打开的
 * 这个会话"。放进右栏会把语义压成"这个会话的协作",而花名册恰恰是它之外的会话。
 * 故挂侧栏页 —— 与技能/MCP/评测总览同一形态。
 *
 * 类型走本地结构面(client-types.ts):浏览器运行的 cordis 服务面比本仓库安装类型宽,
 * 跨包类型导入会引入 dsh 客户端包依赖。运行时鸭子一致,构建期零外部类型依赖。
 */
import { PresencePage } from './PresencePage.tsx'
import { PresenceSettingsSection } from './PresenceSettings.tsx'
import { injectPresenceSettingsStyles } from './settings-styles.ts'
import { injectPresenceStyles } from './styles.ts'
import type { PresenceClientContext } from './client-types.ts'
import { PresenceNavIcon } from './nav-icon.tsx'

/** 页面身份(`sidebar.panellist` 条目 id = `main` keyed 槽 key;同一值)。 */
export const PRESENCE_PANEL_ID = '@eterna/presence/page'

/** 设置分区身份(id 唯一)。 */
export const PRESENCE_SECTION_ID = '@eterna/presence/settings'

/** 依赖服务:slot 注册表。 */
export const inject = ['slots']

/**
 * 浏览器半边插件体:注入样式、注册侧栏入口 + 页面 + 设置分区。
 *
 * @param ctx - 浏览器插件上下文。
 * @returns disposer(注册随插件 fiber 自撤)。
 */
export function apply(ctx: PresenceClientContext): () => void {
  const disposeStyles = injectPresenceStyles()
  const disposeSettingsStyles = injectPresenceSettingsStyles()

  // 侧栏入口(order 27:25/26 被技能与 MCP 占用,不挪别人的序)。
  const disposeEntry = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PRESENCE_PANEL_ID,
    order: 27,
    label: () => '会话协作',
  }, PresenceNavIcon as never))

  // keyed 页面(组件自拉数据;幂等贡献闸由宿主 slot 表保证)。
  const disposePage = ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PRESENCE_PANEL_ID,
    inject: () => ({}),
  }, PresencePage as never))

  // 设置分区(order 49:48 是评测;不挪别人的序)。
  const disposeSection = ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: PRESENCE_SECTION_ID,
    order: 49,
    label: () => '会话间协作',
  }, PresenceSettingsSection as never))

  return () => {
    disposeSection()
    disposePage()
    disposeEntry()
    disposeSettingsStyles()
    disposeStyles()
  }
}
