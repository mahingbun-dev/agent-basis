/**
 * 纪律段:告诉模型"什么时候该用任务看板工具"。
 *
 * ## 为什么必须有
 * 工具注册了不等于模型会用:预设里已有 `todo_write`(模型自己的步骤清单)、
 * `schedule_*`(宿主定时任务)、tasks 工单面。三套"任务"语义并存时,不给判据
 * 模型会把用户的任务写进自己的 todo,或者反过来把步骤清单塞进看板。
 *
 * ## 为什么是装配期文本
 * `ctx.systemPrompt.section` 是装配期文本的唯一合法入口(PLUGIN-AUTHORING §1.2);
 * 本段必须登记进 prompt-studio 的 PROMPT_REGISTRY_ENTRIES,否则 prompt-scan 红。
 */
import { TOOL_NAMES } from './tools.ts'

/** 段名(唯一;registry 里按这个名字对账)。 */
export const BOARD_SECTION_NAME = 'eterna-board:discipline'

/** 段序(与 presence 9070 / tasks 9050 同段位,组内按序)。 */
export const BOARD_SECTION_ORDER = 9080

/** 纪律段文本(纯函数,便于测试与登记)。 */
export function boardDisciplineText(): string {
  return [
    '## 任务看板(board_*)',
    `用户说"记一下/提醒我/加个任务/排一下/建个日程/共享给某人"时,用 ${TOOL_NAMES.capture} 把原话落成任务或日程;`,
    `回答"我今天/这周有什么"之前先调 ${TOOL_NAMES.list} 现读,不要凭上下文记忆复述。`,
    `改一条用 ${TOOL_NAMES.update},拖列/改期用 ${TOOL_NAMES.move},批量填空闲日用 ${TOOL_NAMES.schedule}(规则排期,不是你的判断),日程用 ${TOOL_NAMES.event}。`,
    `不确定看板 id、或用户问"我有哪些看板/谁邀请了我"时,先用 ${TOOL_NAMES.boards} 列一遍;邀请走 ${TOOL_NAMES.share}(仅所有者)。`,
    '边界:',
    '- 这是**用户的任务与日程**,跨账号共享以看板为边界;不要把自己的执行步骤写进去——那用 todo_write。',
    '- 默认只到日期;用户说了时刻(「晚上」「三点」「15:00」)就落成 HH:MM,没把握时如实说明只记到日期。',
    '- 重复任务永远只有一条:标记完成即自动滚到下一次(代码完成,不要手动新建下一条);逾期完成直接跳到今天之后的下一个周期,不补历史。',
    '- 拿不准日期就不要替用户填:让任务留在「无日期」,并在回复里问一句。',
    '- 邀请/成员管理只有看板所有者能做;被拒时如实转述,不要重试同一动作。',
  ].join('\n')
}

/** systemPrompt.section 的入参形态(结构面;不 import 上游类型包)。 */
export interface BoardPromptSection {
  readonly name: string
  readonly order: number
  readonly interpolate: false
  readonly text: string
}

/** 构造段对象。 */
export function createBoardSection(): BoardPromptSection {
  return {
    name: BOARD_SECTION_NAME,
    order: BOARD_SECTION_ORDER,
    interpolate: false,
    text: boardDisciplineText(),
  }
}
