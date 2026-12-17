/**
 * 包入口。
 *
 * ## 为什么必须有 default export 实例
 * DSH bundle loader 按 `default` 取插件实例(硬性规范 1:漏写 = **静默不装载**,
 * 不报错、不提示,表现为"插件装了但什么都没发生")。故此处不能只导出工厂,
 * 必须 `export default definePresencePlugin()`。
 *
 * ## 导出面
 * - `definePresencePlugin(config)` — 工厂(测试与自定义装配用);
 * - 服务/工具/section 常量 — access 守卫路由、prompt registry、E2E 脚本共用;
 * - 类型 — 客户端半边复用。
 */
export {
  definePresencePlugin,
  assemblePresence,
  PRESENCE_PLUGIN_NAME,
  PRESENCE_SERVICE_ID,
  REPLAY_INTERVAL_MS,
  type PresenceAssembly,
} from './plugin.ts'
export {
  PresenceService,
  PresenceFailure,
  resolveConfig,
  resolveMessageSource,
  PRESENCE_MESSAGE_SOURCE_ENV,
} from './service.ts'
export { agentMessage } from './host.ts'
export { createSessionProbe, isSafeAccountName, type SessionProbe, type TargetProjection } from './session-probe.ts'
export { PRESENCE_SECTION_NAME, PRESENCE_SECTION_ORDER, createPresenceSection } from './section.ts'
export { TOOL_NAMES, registerPresenceTools } from './tools.ts'
export { authorizeDelivery, visibleInRoster, looksLikeAdviserSession, ADVISER_PRESET_ID, ADVISER_SESSION_SUFFIX } from './authorize.ts'
export { findOverlaps, overlapScore, topicSimilarity, pathOverlap } from './overlap.ts'
export { PresenceRealmRouter } from './store/realm.ts'
export { PresenceStore, presenceDbPath, defaultTenantRoot } from './store/store.ts'

import { definePresencePlugin } from './plugin.ts'

/** DSH loader 取 `default`(漏写即静默不装载)。 */
export default definePresencePlugin()
