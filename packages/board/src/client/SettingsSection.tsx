/**
 * 设置分区「任务看板」:只读说明面。
 *
 * 为什么只读:v1 没有可写配置(提醒策略与窗口是部署级常量)。写一个假开关比
 * 不写更糟——用户会以为关掉就不再提醒。启停走「插件」页的插件启停分区。
 */
import type { ReactElement } from 'react'

export function BoardSettingsSection(): ReactElement {
  return (
    <div data-eterna-board="settings">
      <p data-hint="">
        任务与日程在左侧「任务」页管理:看板管推进,日历管排期,清单管收口。
      </p>
      <div data-kv=""><span>提醒</span><span>到期当天、以及逾期后每天首次打开「任务」页时提醒一次;提醒落在站内通知。</span></div>
      <div data-kv=""><span>共享</span><span>共享看板可跨账号:所有者按账号邀请或生成 7 天有效的一次性邀请链接;被移除后立即失去访问。</span></div>
      <div data-kv=""><span>一句话</span><span>页面内只做确定性解析(日期/优先级/重复),不调用模型;拆分与批量排期请在对话里让助手完成。</span></div>
      <div data-kv=""><span>启停</span><span>停用「任务」插件后,侧栏入口、页面与 board_* 工具一并消失。</span></div>
    </div>
  )
}
