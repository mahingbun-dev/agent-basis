/**
 * 模型触发按钮识别(2026-12-01)。
 *
 * 上游 `dsh-client-ui-model-selection` 的触发按钮按是否已选模型切换 aria-label
 * (读 lib/client.js 文案表实证):
 * - 未选模型(新会话/空会话):`trigger.selectAria` = 「请选择模型」
 * - 已选模型:            `trigger.aria`       = 「选择模型，当前 {model}，推理等级 {effort}」
 * - 加载中:              `trigger.loading`    = 「正在加载模型…」
 *
 * 本仓库原先只匹配「选择模型」前缀(index.tsx 的劫持挂载、model-menu.tsx 的当前项
 * 回填各写了一遍),**空会话的「请选择模型」两个都不命中**:
 * - 劫持装不上 ⇒ 点按钮走的是上游原生菜单:它不带 agentPreset 调 modelCatalog,
 *   服务端按「空会话=普通对话」兜底 ⇒ 文生图预设下菜单里全是对话模型;
 * - 即便菜单以别的方式打开,当前项回填也定位不到按钮 aria。
 * 两处匹配字符串各自硬编码是这次漏网的直接原因,故收敛到本函数:只认前缀,
 * 加载态与"管理模型"等其它按钮不得命中。
 */

/** 触发按钮的两种前缀(已选/未选)。 */
const TRIGGER_PREFIXES = ['选择模型', '请选择模型'] as const

/**
 * 该按钮是否是模型选择触发器。
 * @param button - 候选元素。
 * @returns 是触发按钮=true。
 */
export function isModelTrigger(button: Element): boolean {
  const aria = button.getAttribute('aria-label') ?? ''
  return TRIGGER_PREFIXES.some(prefix => aria.startsWith(prefix))
}

/**
 * 在文档里找第一个模型触发按钮。
 * @param root - 搜索起点(缺省 document)。
 * @returns 命中的按钮;没有时 undefined。
 */
export function findModelTrigger(root: ParentNode = document): HTMLButtonElement | undefined {
  return [...root.querySelectorAll('button')].find(button => isModelTrigger(button))
}
