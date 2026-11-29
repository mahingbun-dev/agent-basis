/**
 * [presence] 主会话/子会话提示词纪律(order 9070,紧随顾问纪律 9060)。
 *
 * ## 为什么必须有这一段
 * 工具在根 ctx 注册 ⇒ 全局可见(`ToolsService.view` = 全局层 ∪ 作用域链层,
 * 参谋 54 号实机定谳)。也就是说**不声明**的话,模型会看到 7 个 presence_* 工具
 * 却不知道何时该用,后果是三种具体伤害:
 *
 * 1. **每开一个会话就 declare 一遍**——把声明变成噪音,查重失去意义;
 * 2. **把 presence_send 当成"问问别的会话好了"**——本仓 27 号 §2.1 纪律二明确
 *    「跨工单协调走工单交接,不走 agent 互聊」,互聊只用于**发现与去重**,不是
 *    决策通道;
 * 3. **给参谋/子会话乱发消息**——参谋是用户私人旁注(adviser 纪律硬约束),代码层
 *    已硬拒,但提示词同时要说清"别尝试",免得模型反复失败重试。
 *
 * ## 措辞分寸
 * 这一段是**装配期文本**,按本仓惯例走 `ctx.systemPrompt.section`(memory/tasks/
 * adviser 同款 seam)。它是行为约束而非建议:用"必须/不要"而不是"建议/尽量"。
 * 同时**不写具体阈值与工具参数**(那些随配置变化,写死在提示词里会漂移)——
 * 只写什么时候该做、什么时候不该做。
 */
import type { PresenceConfig } from './types.ts'

/** section 注册名(唯一;与 PROMPT_REGISTRY_ENTRIES 的 `runtime.presence.discipline` 同源)。 */
export const PRESENCE_SECTION_NAME = 'eterna-presence:discipline'

/** 升序拼接中的位置:紧随 adviser 纪律(9060),仍在工具说明之前。 */
export const PRESENCE_SECTION_ORDER = 9070

/** 结构面声明(不 import 上游 system-prompt 类型包;adviser/memory 同款)。 */
export interface PresencePromptSection {
  readonly name: string
  readonly order: number
  readonly text: string
  readonly interpolate: boolean
}

/**
 * 生成纪律文本。
 *
 * @param config - 当前生效配置(只在**是否放开子→外部主**这一条上影响措辞:
 *   没放开时说"不要",放开了也说"仅在必要时"——不因为开了就鼓励)。
 * @returns section 对象。
 */
export function createPresenceSection(config: Required<PresenceConfig>): PresencePromptSection {
  const subToForeign = config.allowSubToForeignMain
    ? '子会话若要联系其它主会话,**先确认没有更短的路**:优先回给派你的父会话,由父会话去协调。'
    : '子会话**不得**联系其它主会话:你对外唯一的声音是派你的父会话,要汇报就回给它。'

  return {
    name: PRESENCE_SECTION_NAME,
    order: PRESENCE_SECTION_ORDER,
    interpolate: false,
    text: [
      '## 会话协作(presence)',
      '',
      '你可以看见同一账号下其它会话正在做什么,并与它们互相发消息。用途只有两件事:**避免重复劳动**、**传递对方确实需要的信息**。',
      '',
      '**开工前**:手上是要改代码/写文档的实活时,先 `presence_check` 用一句话主题 + 涉及路径查一遍,再 `presence_declare` 声明你正在做这件事。一次任务声明一次就够,不要每轮都声明;换任务时重声明一次(旧声明会被自动替换)。',
      '**发现重叠时**:先判断是不是**真同一件事**。只是碰巧改动同一模块的不同部分就不必沟通;确实是同一件事才 `presence_send` 问一句,并按结论决定谁停。',
      '**收到消息时**:`presence_inbox` 看到 pending/delivered 的消息就处理——要么 `presence_reply` 回一句结论,要么 `presence_ack` 确认收到无需回复。**不要无视它们**;也不要因为收到消息就中断手上正在做的事去处理,除非对方明确说紧急。',
      '',
      '**边界(硬约束)**:',
      '- 协作消息**不是**决策通道。需要别人干活时走工单/委派,不要用 `presence_send` 派活。',
      '- 不要给使用者的私人辅助会话(参谋)发消息,它们不参与协作;花名册里也不会出现它们。',
      '- 不要向其它账号的会话寻址,跨账号一律被拒。',
      `- ${subToForeign}`,
      '- 声明与消息都会被记录在案:写清"在做什么",不要写含糊或试探性的内容。',
    ].join('\n'),
  }
}
