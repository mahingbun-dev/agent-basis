/**
 * @eterna/board 浏览器半边:侧栏「任务」入口 + 宿主 `main` keyed 页 + 设置分区。
 *
 * ## 注册面(三处原生扩展点,无独立页面入口)
 * 1. `sidebar.panellist` 入口(order 28:25/26/27 被技能/MCP/会话协作占用,不挪别人的序);
 * 2. `main` keyed 页(key 与入口 id 同值);
 * 3. `settings.section` 分区(order 50:49 是会话协作)。
 *
 * ## 为什么挂侧栏页而不是右栏 tab
 * 任务看板是**全局**视图(要跨会话看自己的事),而右栏 tab 的 props 是"当前这个会话"。
 */
import { BoardPage } from './BoardPage.tsx'
import { BoardSettingsSection } from './SettingsSection.tsx'
import { injectBoardStyles } from './styles.ts'
import type { BoardClientContext } from './client-types.ts'
import { BoardNavIcon } from './nav-icon.tsx'

/** 页面身份(`sidebar.panellist` 条目 id = `main` keyed 槽 key;同一值)。 */
export const BOARD_PANEL_ID = '@eterna/board/page'

/** 设置分区身份(id 唯一)。 */
export const BOARD_SECTION_ID = '@eterna/board/settings'

/** 依赖服务:slot 注册表。 */
export const inject = ['slots']

/**
 * 浏览器半边插件体:注入样式、注册侧栏入口 + 页面 + 设置分区。
 *
 * @param ctx - 浏览器插件上下文。
 * @returns disposer(注册随插件 fiber 自撤)。
 */
export function apply(ctx: BoardClientContext): () => void {
  const disposeStyles = injectBoardStyles()

  const disposeEntry = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: BOARD_PANEL_ID,
    order: 28,
    label: () => '任务',
  }, BoardNavIcon as never))

  const disposePage = ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: BOARD_PANEL_ID,
    inject: () => ({}),
  }, BoardPage as never))

  const disposeSection = ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: BOARD_SECTION_ID,
    order: 50,
    label: () => '任务看板',
  }, BoardSettingsSection as never))

  return () => {
    disposeSection()
    disposePage()
    disposeEntry()
    disposeStyles()
  }
}
