/**
 * 包入口。
 *
 * ## 为什么必须有 default export 实例
 * DSH bundle loader 按 `default` 取插件实例(硬性规范 1:漏写 = **静默不装载**)。
 */
export {
  defineBoardPlugin,
  assembleBoard,
  BOARD_PLUGIN_NAME,
  BOARD_SERVICE_ID,
  type BoardAssembly,
  type BoardConfig,
} from './plugin.ts'
export { BoardService, failureOf, SNAPSHOT_WINDOW_DAYS, BOARD_NAME_MAX, type BoardServiceDeps } from './service.ts'
export { createHostPorts, type HostPorts } from './host.ts'
export { BOARD_SECTION_NAME, BOARD_SECTION_ORDER, boardDisciplineText, createBoardSection } from './section.ts'
export { TOOL_NAMES, registerBoardTools } from './tools.ts'
export { parseQuickAdd, ymd, parseYmd, addDays, startOfWeek, endOfMonth, diffDays, isValidYmd, isValidTime, describeDay } from './parse.ts'
export { occurrenceDates, nextOccurrence, describeRepeat, dueReminders, buildMonthGrid, eventCoversDay } from './recurring.ts'
export { BoardFailure, type Actor, type Board, type BoardEvent, type BoardMember, type BoardSnapshot, type Task } from './types.ts'
export { personalDbPath, sharedDbPath, defaultTenantRoot, assertAccountName } from './store/paths.ts'
export { openBoardDb, migrateV1ToV2, SCHEMA_VERSION, OLDEST_SCHEMA } from './store/schema.ts'
export { SharedStore, INVITE_TTL_MS, newInviteToken } from './store/shared.ts'
export { TaskStore } from './store/tasks.ts'

import { defineBoardPlugin } from './plugin.ts'

/** DSH loader 取 `default`(漏写即静默不装载)。 */
export default defineBoardPlugin()
