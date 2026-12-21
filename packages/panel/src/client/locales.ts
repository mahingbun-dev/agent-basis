/**
 * 面板字典(zh/en):所有产品可见文案经 ctx.locale 标准席位(dsh 客户端本地化规约)。
 * 工具名/说明随系统语言切换(用户反馈:工具清单不得裸露英文)。
 */

export const NS = 'eternaPanel'

export type EternaPanelLocaleKey =
  | 'panel'
  | 'subtitle'
  | 'services'
  | 'services.governance'
  | 'services.memory'
  | 'services.knowledge'
  | 'services.tools'
  | 'services.rules'
  | 'services.audit'
  | 'services.entities'
  | 'services.recentKeys'
  | 'services.wikiDocs'
  | 'services.proposals'
  | 'services.weknora'
  | 'services.weknora.off'
  | 'services.weknora.ok'
  | 'services.weknora.error'
  | 'memory'
  | 'memory.hint'
  | 'memory.pendingTitle'
  | 'memory.pendingCountLabel'
  | 'memory.countLabel'
  | 'memory.pendingHint'
  | 'memory.pendingCompaction'
  | 'memory.pendingExpand'
  | 'memory.pendingCollapse'
  | 'memory.approve'
  | 'memory.reject'
  | 'memory.rejectConfirm'
  | 'memory.deciding'
  | 'memory.portraitTitle'
  | 'memory.portraitHint'
  | 'memory.portraitEmpty'
  | 'memory.portraitSectionEmpty'
  | 'memory.portraitCorrect'
  | 'memory.portraitCorrectReady'
  | 'memory.domainTitle'
  | 'memory.domainUnit'
  | 'memory.domainEmpty'
  | 'memory.domainCandidate'
  | 'memory.domainMemories'
  | 'memory.domainSessions'
  | 'memory.domainLastUsed'
  | 'memory.domainPending'
  | 'memory.metricsTitle'
  | 'memory.metricsHint'
  | 'memory.metricsAcceptance'
  | 'memory.metricsLatency'
  | 'memory.metricsCorrections'
  | 'memory.metricsDomains'
  | 'memory.metricsIndexZonePortrait'
  | 'memory.metricsIndexZoneDomain'
  | 'memory.metricsIndexZoneFallback'
  | 'memory.metricsNoData'
  | 'guide'
  | 'guide.hint'
  | 'guide.copy'
  | 'guide.copied'
  | 'steps.title'
  | 'steps.one'
  | 'steps.two'
  | 'steps.three'
  | 'observability'
  | 'observability.session'
  | 'observability.turns'
  | 'observability.input'
  | 'observability.output'
  | 'observability.cacheRead'
  | 'observability.cacheHit'
  | 'refresh'
  | 'state.loading'
  | 'state.error'
  | 'state.empty'
  | 'units.rules'
  | 'units.entries'
  | 'units.entities'
  | 'chips.section'
  | 'chips.hint'
  | 'chips.visible'
  | 'chips.add'
  | 'chips.importTemplates'
  | 'chips.clearAll'
  | 'chips.clearConfirm'
  | 'chips.empty'
  | 'chips.fieldTitle'
  | 'chips.fieldKickoff'
  | 'chips.fieldNote'
  | 'chips.titlePlaceholder'
  | 'chips.kickoffPlaceholder'
  | 'chips.untitled'
  | 'chips.edit'
  | 'chips.done'
  | 'chips.delete'
  | 'chips.deleteConfirm'
  | 'chips.up'
  | 'chips.down'
  | 'chips.enabled'
  | 'chips.save'
  | 'chips.saving'
  | 'chips.saved'
  | 'chips.conflict'
  | 'chips.error'
  | 'chips.loadError'
  | 'chips.barAria'
  | 'chips.kindSkill'
  | 'chips.kindPrompt'
  | 'chips.kindCombo'
  | 'chips.manage'
  | 'chips.addFirst'
  | 'chips.scrollLeft'
  | 'chips.scrollRight'
  | 'chips.insertedPrompt'
  | 'chips.insertedSkill'
  | 'chips.insertedSkills'
  | 'chips.insertedCombo'
  | 'chips.insertFailed'
  | 'chips.frozen'
  | 'chips.reorderFailed'
  | 'chips.settingsUnavailable'
  | 'chips.summary'
  | 'chips.tipClick'
  | 'chips.tipDrag'
  | 'chips.tipSwitch'
  | 'chips.emptyTitle'
  | 'chips.selectAll'
  | 'chips.selectedCount'
  | 'chips.enableSelected'
  | 'chips.disableSelected'
  | 'chips.clearSelection'
  | 'chips.selectRow'
  | 'chips.gripLabel'
  | 'chips.badgeDisabled'
  | 'chips.badgePending'
  | 'chips.badgeUnavailable'
  | 'chips.cancel'
  | 'chips.refreshSkills'
  | 'chips.skillsReady'
  | 'chips.skillsLoading'
  | 'chips.skillsError'
  | 'chips.skillsUnsupported'
  | 'chips.skillsUnavailable'
  | 'chips.skillsLimit'
  | 'chips.skillsAllAttached'
  | 'chips.skillsNoMatch'
  | 'chips.skillSearch'
  | 'chips.skillSearchPlaceholder'
  | 'chips.skillUnavailable'
  | 'chips.removeSkill'
  | 'chips.comboPreview'
  | 'chips.fieldSkills'
  | 'chips.fieldKickoffHint'
  | 'chips.fieldSkillsHint'
  | 'chips.fieldTitleHint'
  | 'chips.typeLocked'
  | 'chips.editorPickSkill'
  | 'chips.editorNeedKickoff'
  | 'tab.overview'
  | 'tab.pending'
  | 'tab.memory'
  | 'tab.services'
  | 'tab.guide'
  | 'tab.observability'
  | 'common.expand'
  | 'common.collapse'
  | 'overview.statPending'
  | 'overview.statLive'
  | 'overview.statDomains'
  | 'overview.statAcceptance'
  | 'overview.statHistory'
  | 'overview.statPendingSub'
  | 'overview.statDomainsSub'
  | 'overview.statAcceptanceSub'
  | 'overview.attentionTitle'
  | 'overview.attentionHint'
  | 'overview.attentionEmpty'
  | 'overview.pendingEmpty'
  | 'overview.goPending'
  | 'overview.routineNudge'
  | 'overview.approveRoutine'
  | 'overview.recentTitle'
  | 'overview.recentEmpty'
  | 'overview.viewMemory'
  | 'overview.serviceSummary'
  | 'overview.viewServices'
  | 'overview.governanceRules'
  | 'overview.knowledgeStats'
  | 'overview.toolsStats'
  | 'memory.pendingStrategy'
  | 'memory.pendingFilterAll'
  | 'memory.pendingFilterAttention'
  | 'memory.pendingFilterRoutine'
  | 'memory.pendingSelectAll'
  | 'memory.pendingSelectAllCount'
  | 'memory.pendingSelectedCount'
  | 'memory.pendingClearSelection'
  | 'memory.pendingApproveSelected'
  | 'memory.pendingRejectSelected'
  | 'memory.pendingRejectConfirm'
  | 'memory.pendingApproveRoutine'
  | 'memory.pendingWorking'
  | 'memory.pendingLoadedNote'
  | 'memory.pendingLoadedPartial'
  | 'memory.pendingShowMore'
  | 'memory.pendingTagProfile'
  | 'memory.pendingTagLowConfidence'
  | 'memory.pendingTagRoutine'
  | 'memory.pendingKindSemantic'
  | 'memory.pendingKindProcedural'
  | 'memory.pendingKindEpisodic'
  | 'memory.pendingSubjectDomain'
  | 'memory.pendingSubjectUser'
  | 'memory.pendingEmptyAttention'
  | 'memory.pendingEmptyRoutine'
  | 'memory.pendingEmptyAll'
  | 'memory.pendingGroupAttention'
  | 'memory.pendingGroupRoutine'
  | 'memory.pendingGroupAttentionDesc'
  | 'memory.pendingGroupRoutineDesc'
  | 'memory.pendingSelectRow'
  | 'memory.searchPlaceholder'
  | 'memory.searchEmpty'
  | 'memory.totalSummary'
  | 'memory.groupExpandAll'
  | 'memory.groupCollapse'
  | 'memory.showMore'
  | 'memory.sectionProfileDomains'
  | 'memory.entitiesTitle'
  | 'memory.entitiesHint'
  | 'memory.domainShowMore'
  | 'memory.domainShowLess'
  | 'services.toolsShowAll'
  | 'services.toolsShowLess'
  | 'services.toolsGroupR3'
  | 'services.toolsGroupR2'
  | 'services.toolsGroupLow'
  | 'services.toolsGroupR3Desc'
  | 'services.toolsGroupR2Desc'
  | 'services.toolsGroupLowDesc'
  | 'services.ruleSource'
  | 'services.mounted'
  | 'services.notMounted'
  | 'guide.showAll'
  | 'guide.showLess'
  | 'observability.empty'
  | 'observability.lastAt'
  | 'compaction.title'
  | 'compaction.hint'
  | 'compaction.refresh'
  | 'compaction.loading'
  | 'compaction.empty'
  | 'compaction.forbidden'
  | 'compaction.error'
  | 'compaction.timeUnknown'
  | 'compaction.session'
  | 'compaction.released'
  | 'compaction.model'
  | 'compaction.modelAbsent'
  | 'compaction.viewSummary'
  | 'compaction.hideSummary'
  | 'memory.pendingTagP0'
  | 'memory.pendingPriorityP0'
  | 'memory.pendingPriorityP1'
  | 'memory.pendingPriorityP2'
  | 'memory.pendingEvidenceLabel'
  | `tools.${string}`

/** 单个工具的本地化条目。 */
export interface ToolLocale {
  /** 中文名(随语言)。 */
  readonly label: string
  /** 一句话人话说明(随语言)。 */
  readonly desc: string
}

/** 工具字典(PanelPage 按 data-eterna-panel-tool 名取用;en/zh 双语)。 */
export const TOOL_LOCALES: Record<string, ToolLocale> = {
  budget_calc: { label: '预算计算', desc: '按明细行算预算与小计,自动判断是否超支' },
  schedule_conflict_check: { label: '排期冲突检查', desc: '检查多个环节的时间安排是否撞车' },
  template_search: { label: '策划模板检索', desc: '从模板库找同类型活动的现成框架' },
  venue_search: { label: '场地库查询', desc: '按人数、预算、区域筛选可用场地' },
  budget_change: { label: '预算变更(需审批)', desc: '调整已定预算——必须经人审批,静默改动会被拦截' },
  pay_deposit: { label: '付款申请(需审批)', desc: '生成付款/定金申请——必须经人审批后才执行' },
  send_email: { label: '发送邮件(需审批)', desc: '对外发信前必须经人审批' },
  transfer_money: { label: '资金划转(需审批)', desc: '任何资金操作前必须经人审批' },
  sign_contract: { label: '合同签署(需审批)', desc: '签署动作必须由人完成,助手只做准备材料' },
  vendor_award: { label: '供应商定标(需审批)', desc: '定标决定必须经人审批,保持中立' },
}

function toolKey(name: string): EternaPanelLocaleKey {
  return `tools.${name}`
}

export const zh: Record<EternaPanelLocaleKey, string> = {
  panel: '基座面板',
  subtitle: '汇总基座的全部能力:待审批记忆、记忆库、能力状态、使用指南与用量观测分区查看',
  services: '能力状态',
  'services.governance': '治理与安全',
  'services.memory': '长期记忆',
  'services.knowledge': '知识库',
  'services.tools': '活动策划工具',
  'services.rules': '拦截规则',
  'services.audit': '审计记录',
  'services.entities': '记住的条目',
  'services.recentKeys': '最近记住',
  'services.wikiDocs': '知识文档',
  'services.proposals': '待你确认的提案',
  'services.weknora': '企业知识库接入',
  'services.weknora.off': '未启用(可在配置中开启)',
  'services.weknora.ok': '已接入',
  'services.weknora.error': '连接异常',
  memory: '工作区记忆',
  'memory.hint': 'Agent 在会话中自主维护(相关历史自动检索、偏好与结论自动沉淀;只在你明确说「记住…」时显式写入)',
  'memory.pendingTitle': '待你审批的记忆',
  'memory.pendingCountLabel': '{count} 条待审',
  'memory.countLabel': '{count} 条',
  'memory.pendingHint': '这些是 Agent 从会话中学到的内容;批准后长期生效并影响后续会话,跳过则作废(可追溯,不会真的删除记录)。',
  'memory.pendingCompaction': '来自压缩摘要',
  'memory.pendingExpand': '展开详情',
  'memory.pendingCollapse': '收起详情',
  'memory.approve': '记住',
  'memory.reject': '跳过',
  'memory.rejectConfirm': '确认跳过?',
  'memory.deciding': '处理中…',
  'memory.portraitTitle': '你的画像',
  'memory.portraitHint': '从与你的对话中沉淀(派生视图)。某一条不对?点「纠正」——回到对话后,输入框旁的「画像纠正」标签会把这句话带进输入框,回车发送即生效。',
  'memory.portraitEmpty': '画像尚未生成:Agent 会从你的会话中学习稳定偏好,积累后自动生成。',
  'memory.portraitSectionEmpty': '暂无沉淀',
  'memory.portraitCorrect': '纠正此项',
  'memory.portraitCorrectReady': '纠正草稿已备好({section}):回到对话,点击输入框旁的「画像纠正」标签后回车发送。',
  'memory.domainTitle': '功能域',
  'memory.domainUnit': '个域',
  'memory.domainEmpty': '暂无功能域:会话内容会自动按域归档(新域需 3 个会话命中才注册)。',
  'memory.domainCandidate': '候选中',
  'memory.domainMemories': '记忆 {count} 条',
  'memory.domainSessions': '会话 {count} 次',
  'memory.domainLastUsed': '最近使用 {value}',
  'memory.domainPending': '待审 {count} 条',
  'memory.metricsTitle': '记忆指标',
  'memory.metricsHint': '审批采纳率 / 响应中位 / 画像纠正率 / 域绑定 / 索引分区占用(token)。「暂无」= 尚无数据。',
  'memory.metricsAcceptance': '审批采纳率',
  'memory.metricsLatency': '审批响应(中位)',
  'memory.metricsCorrections': '画像纠正率',
  'memory.metricsDomains': '域绑定(次)',
  'memory.metricsIndexZonePortrait': '索引·画像区',
  'memory.metricsIndexZoneDomain': '索引·域区',
  'memory.metricsIndexZoneFallback': '索引·兜底区',
  'memory.metricsNoData': '暂无',
  guide: '怎么用',
  'guide.hint': '不需要懂任何技术:复制一句示例,粘贴到对话框发送,Agent 会调用对应能力并展示结果',
  'guide.copy': '复制',
  'guide.copied': '已复制',
  'steps.title': '三步上手',
  'steps.one': '在「怎么用」里点「复制」',
  'steps.two': '粘贴到左下角对话框,回车发送',
  'steps.three': '在对话里看 Agent 调用工具与结果(要审批的会先问你)',
  observability: '用量观测(最近会话)',
  'observability.session': '会话',
  'observability.turns': '轮次',
  'observability.input': '输入',
  'observability.output': '输出',
  'observability.cacheRead': '缓存读',
  'observability.cacheHit': '缓存命中率',
  refresh: '刷新',
  'state.loading': '正在加载…',
  'state.error': '加载失败',
  'state.empty': '暂无数据',
  'units.rules': '条',
  'units.entries': '条',
  'units.entities': '条',
  'chips.section': '流程启动条',
  'chips.hint': '对话框输入卡上方的快捷启动语:点击只把启动语填入输入框,你可以按实际情况补全后再手动发送。配置只对你自己的账号生效,初始为空。',
  'chips.visible': '显示触发条',
  'chips.add': '新增流程',
  'chips.importTemplates': '导入内置模板',
  'chips.clearAll': '清空全部',
  'chips.clearConfirm': '确认清空?',
  'chips.empty': '还没有流程:触发条当前处于隐藏状态。点「新增流程」自己写一条,或「导入内置模板」从基座内置流程开始。',
  'chips.fieldTitle': '标题',
  'chips.fieldKickoff': '启动语',
  'chips.fieldNote': '备注(可选)',
  'chips.titlePlaceholder': '如:知识检索',
  'chips.kickoffPlaceholder': '启动语:点击后只填入输入框,可给需要按实际情况补充的内容留空。',
  'chips.untitled': '未命名流程',
  'chips.edit': '编辑',
  'chips.done': '完成',
  'chips.delete': '删除',
  'chips.deleteConfirm': '确认删除?',
  'chips.up': '上移',
  'chips.down': '下移',
  'chips.enabled': '启用',
  'chips.save': '保存',
  'chips.saving': '保存中…',
  'chips.saved': '已保存',
  'chips.conflict': '配置已被其他窗口修改,已载入最新版本;请核对后再次保存(再次保存将以当前内容覆盖)。',
  'chips.error': '保存失败',
  'chips.loadError': '加载失败',
  'chips.barAria': '流程启动条',
  'chips.kindSkill': '常用技能',
  'chips.kindPrompt': '常用提问',
  'chips.kindCombo': '提问组合',
  'chips.manage': '管理',
  'chips.addFirst': '添加快捷入口',
  'chips.scrollLeft': '向左滚动',
  'chips.scrollRight': '向右滚动',
  'chips.insertedPrompt': '已填入提问内容',
  'chips.insertedSkill': '已填入技能 {name}',
  'chips.insertedSkills': '已填入 {count} 个技能',
  'chips.insertedCombo': '已填入提问和 {count} 个技能',
  'chips.insertFailed': '填入失败,请点一下输入框后重试',
  'chips.frozen': '正在发送消息,暂时不能填入',
  'chips.reorderFailed': '排序未保存,请在设置 → 流程启动条里调整',
  'chips.settingsUnavailable': '设置窗口暂时无法打开',
  'chips.summary': '已启用 {on} / {all}',
  'chips.tipClick': '点击条目只把内容填入输入框,不会自动发送',
  'chips.tipDrag': '拖动条目或左侧手柄可以调整顺序',
  'chips.tipSwitch': '每条右侧的开关控制它是否显示在触发条上',
  'chips.emptyTitle': '还没有快捷入口',
  'chips.selectAll': '全选',
  'chips.selectedCount': '已选 {count} 条',
  'chips.enableSelected': '启用所选',
  'chips.disableSelected': '停用所选',
  'chips.clearSelection': '取消选择',
  'chips.selectRow': '选择此条',
  'chips.gripLabel': '拖动排序(聚焦后按 ↑/↓ 移动)',
  'chips.badgeDisabled': '已停用',
  'chips.badgePending': '校验中',
  'chips.badgeUnavailable': '当前会话不可用',
  'chips.cancel': '取消',
  'chips.refreshSkills': '刷新技能列表',
  'chips.skillsReady': '当前会话可用技能 {count} 个',
  'chips.skillsLoading': '正在加载技能目录…',
  'chips.skillsError': '技能目录加载失败:{message}',
  'chips.skillsUnsupported': '尚无会话技能目录,打开任意会话后可用',
  'chips.skillsUnavailable': '技能目录当前不可用',
  'chips.skillsLimit': '最多关联 {max} 个技能',
  'chips.skillsAllAttached': '可用技能都已关联',
  'chips.skillsNoMatch': '没有匹配的技能',
  'chips.skillSearch': '搜索技能',
  'chips.skillSearchPlaceholder': '搜索技能名称或描述',
  'chips.skillUnavailable': '当前会话不可用',
  'chips.removeSkill': '移除技能 {name}',
  'chips.comboPreview': '组合预览(点击后填入输入框的内容)',
  'chips.fieldSkills': '关联技能',
  'chips.fieldKickoffHint': '点击条目时填入输入框的完整内容;可保留换行,给需要按实际情况补充的内容留空。',
  'chips.fieldSkillsHint': '点击条目时在启动语前填入 /技能 指令;条目只在该会话确有这些技能时才显示。',
  'chips.fieldTitleHint': '显示在触发条上的名称;留空时自动使用提问内容或技能名称。',
  'chips.typeLocked': '类型已固定',
  'chips.editorPickSkill': '请至少选择一个技能',
  'chips.editorNeedKickoff': '请输入提问内容',
  'tab.overview': '总览',
  'tab.pending': '待审批',
  'tab.memory': '记忆库',
  'tab.services': '能力状态',
  'tab.guide': '使用指南',
  'tab.observability': '用量与压缩',
  'common.expand': '展开',
  'common.collapse': '收起',
  'overview.statPending': '待审批',
  'overview.statLive': '已生效记忆',
  'overview.statDomains': '功能域',
  'overview.statAcceptance': '审批采纳率',
  'overview.statHistory': '含历史 {count} 行',
  'overview.statPendingSub': '重点 {attention} · 常规 {routine}',
  'overview.statDomainsSub': '{count} 个域含待审',
  'overview.statAcceptanceSub': '{approved}/{decided} 次裁决',
  'overview.attentionTitle': '需要你确认',
  'overview.attentionHint': '只有影响画像、压缩摘要、冲突等需要判断的记忆会留在这里;高置信且有依据的主题事实会自动暂定生效。',
  'overview.attentionEmpty': '没有需要你确认的记忆。',
  'overview.pendingEmpty': '待审批队列已清空。',
  'overview.goPending': '去处理 {count} 条',
  'overview.routineNudge': '另有 {count} 条常规待审(高置信主题事实/做法),可一键记住。',
  'overview.approveRoutine': '常规全部记住',
  'overview.recentTitle': '最近更新的记忆',
  'overview.recentEmpty': '还没有已生效的记忆。',
  'overview.viewMemory': '查看记忆库',
  'overview.serviceSummary': '能力状态',
  'overview.viewServices': '查看全部能力',
  'overview.governanceRules': '拦截规则 {rules} 条 · 审计 {audit} 条',
  'overview.knowledgeStats': '知识文档 {docs} 篇 · 待确认提案 {proposals}',
  'overview.toolsStats': '可用工具 {count} 个 · 需审批 {r3} 个',
  'memory.pendingStrategy': '有依据的高置信主题事实会自动暂定生效;只有影响画像、压缩摘要、低置信或冲突等条目留在待审。队列按优先级与时效管理,过载时自动暂缓。',
  'memory.pendingTagP0': '高优先 P0',
  'memory.pendingPriorityP0': 'P0 高优先',
  'memory.pendingPriorityP1': 'P1 需确认',
  'memory.pendingPriorityP2': 'P2 常规',
  'memory.pendingEvidenceLabel': '依据',
  'memory.pendingFilterAll': '全部',
  'memory.pendingFilterAttention': '需要确认',
  'memory.pendingFilterRoutine': '常规',
  'memory.pendingSelectAll': '全选当前筛选',
  'memory.pendingSelectAllCount': '全选当前筛选({count})',
  'memory.pendingSelectedCount': '已选 {count} 条',
  'memory.pendingClearSelection': '取消选择',
  'memory.pendingApproveSelected': '记住所选({count})',
  'memory.pendingRejectSelected': '跳过所选({count})',
  'memory.pendingRejectConfirm': '确认跳过 {count} 条?',
  'memory.pendingApproveRoutine': '常规全部记住({count})',
  'memory.pendingWorking': '正在处理…',
  'memory.pendingLoadedNote': '显示 {shown} / {total} 条',
  'memory.pendingLoadedPartial': '已加载 {loaded} / 共 {total} 条',
  'memory.pendingShowMore': '再显示 {count} 条',
  'memory.pendingTagProfile': '影响画像',
  'memory.pendingTagLowConfidence': '低置信 {value}',
  'memory.pendingTagRoutine': '主题事实',
  'memory.pendingKindSemantic': '事实',
  'memory.pendingKindProcedural': '做法',
  'memory.pendingKindEpisodic': '事件',
  'memory.pendingSubjectDomain': '域:{key}',
  'memory.pendingSubjectUser': '你的画像',
  'memory.pendingEmptyAttention': '没有需要你确认的记忆。',
  'memory.pendingEmptyRoutine': '没有常规待审条目。',
  'memory.pendingEmptyAll': '没有待审批的记忆。',
  'memory.pendingGroupAttention': '需要你确认',
  'memory.pendingGroupRoutine': '常规待审',
  'memory.pendingGroupAttentionDesc': '影响你的画像、置信度偏低或来自压缩摘要',
  'memory.pendingGroupRoutineDesc': '旧策略遗留的高置信主题事实/做法;可全选后批量处理',
  'memory.pendingSelectRow': '选择 {key}',
  'memory.searchPlaceholder': '搜索键名或正文…',
  'memory.searchEmpty': '没有匹配的记忆。',
  'memory.totalSummary': '共 {total} 条 · 显示 {shown} 条',
  'memory.groupExpandAll': '展开全部 {count} 条',
  'memory.groupCollapse': '收起',
  'memory.showMore': '再显示 {count} 条',
  'memory.sectionProfileDomains': '画像与功能域',
  'memory.entitiesTitle': '全部记忆',
  'memory.entitiesHint': '按分类分组展示;每组先显示前几条,可展开查看全部。',
  'memory.domainShowMore': '展开全部 {count} 个域',
  'memory.domainShowLess': '收起域',
  'services.toolsShowAll': '展开全部 {count} 个工具',
  'services.toolsShowLess': '收起工具',
  'services.toolsGroupR3': '需审批(高危)',
  'services.toolsGroupR2': '需确认',
  'services.toolsGroupLow': '只读 / 普通',
  'services.toolsGroupR3Desc': '资金、法务、定标与预算变更',
  'services.toolsGroupR2Desc': '对外发送类动作',
  'services.toolsGroupLowDesc': '只读查询与草稿',
  'services.ruleSource': '规则源',
  'services.mounted': '已挂载',
  'services.notMounted': '未挂载',
  'guide.showAll': '展开全部 {count} 个示例',
  'guide.showLess': '收起示例',
  'observability.empty': '暂无会话用量记录',
  'observability.lastAt': '最近活动',
  'compaction.title': '上下文压缩',
  'compaction.hint': '最近压缩的 checkpoint:释放量、摘要模型与 8 段摘要正文;原始记录完整保留在会话日志,可回放查看。',
  'compaction.refresh': '刷新',
  'compaction.loading': '读取中…',
  'compaction.empty': '尚未发生压缩(会话上下文达到触发阈值时自动执行,或用 /compact 手动执行)。',
  'compaction.forbidden': '上下文压缩记录为管理员专用视图,当前账号无权查看。',
  'compaction.error': '读取失败:{message}',
  'compaction.timeUnknown': '时间未知',
  'compaction.session': '会话 {id}',
  'compaction.released': '释放 {tokens} tokens',
  'compaction.model': '摘要模型 {model}',
  'compaction.modelAbsent': '摘要模型:—',
  'compaction.viewSummary': '查看摘要',
  'compaction.hideSummary': '收起摘要',
}

export const en: Record<EternaPanelLocaleKey, string> = {
  panel: 'EternaAgent Panel',
  subtitle: 'Everything the base can do — approvals, memory library, services, guide and usage in focused tabs',
  services: 'Capability status',
  'services.governance': 'Governance & safety',
  'services.memory': 'Long-term memory',
  'services.knowledge': 'Knowledge base',
  'services.tools': 'Event-planning tools',
  'services.rules': 'Guard rules',
  'services.audit': 'Audit entries',
  'services.entities': 'Remembered items',
  'services.recentKeys': 'Recently remembered',
  'services.wikiDocs': 'Wiki documents',
  'services.proposals': 'Proposals awaiting you',
  'services.weknora': 'Enterprise KB (WeKnora)',
  'services.weknora.ok': 'Connected',
  'services.weknora.error': 'Error',
  memory: 'Workspace memory',
  'memory.hint': 'Maintained autonomously by the agent during sessions',
  'memory.pendingTitle': 'Memory awaiting your approval',
  'memory.pendingCountLabel': '{count} pending',
  'memory.countLabel': '{count} items',
  'memory.pendingHint': 'Learned from your sessions — approve to make them permanent; skipping discards them (traceable, never hard-deleted).',
  'memory.pendingCompaction': 'From compaction summary',
  'memory.pendingExpand': 'Show details',
  'memory.pendingCollapse': 'Hide details',
  'memory.approve': 'Remember',
  'memory.reject': 'Skip',
  'memory.rejectConfirm': 'Confirm skip?',
  'memory.deciding': 'Working…',
  'memory.portraitTitle': 'Your profile',
  'memory.portraitHint': 'Distilled from your sessions (derived view). Something wrong? Click "Correct" — back in the chat, the "Profile correction" chip beside the input box carries the message; press Enter to apply.',
  'memory.portraitEmpty': 'Profile not yet generated: the agent learns stable preferences from your sessions and generates it over time.',
  'memory.portraitSectionEmpty': 'Nothing yet',
  'memory.portraitCorrect': 'Correct',
  'memory.portraitCorrectReady': 'Correction staged ({section}): back in the chat, click the "Profile correction" chip beside the input box and press Enter.',
  'memory.domainTitle': 'Domains',
  'memory.domainUnit': 'domains',
  'memory.domainEmpty': 'No domains yet: session content is archived by domain automatically (a new domain registers after 3 sessions).',
  'memory.domainCandidate': 'candidate',
  'memory.domainMemories': '{count} memories',
  'memory.domainSessions': '{count} sessions',
  'memory.domainLastUsed': 'last used {value}',
  'memory.domainPending': '{count} pending',
  'memory.metricsTitle': 'Memory metrics',
  'memory.metricsHint': 'Acceptance / review latency (median) / correction rate / domain binds / index zone usage (tokens). "n/a" = no data yet.',
  'memory.metricsAcceptance': 'Acceptance',
  'memory.metricsLatency': 'Review latency (median)',
  'memory.metricsCorrections': 'Correction rate',
  'memory.metricsDomains': 'Domain binds',
  'memory.metricsIndexZonePortrait': 'Index · portrait',
  'memory.metricsIndexZoneDomain': 'Index · domain',
  'memory.metricsIndexZoneFallback': 'Index · fallback',
  'memory.metricsNoData': 'n/a',
  'services.weknora.off': 'Not enabled (configurable)',
  guide: 'How to use',
  'guide.hint': 'No expertise needed: copy an example, paste it into the chat box, and the agent calls the right capability',
  'guide.copy': 'Copy',
  'guide.copied': 'Copied',
  'steps.title': 'Three steps to start',
  'steps.one': 'Click “Copy” on any example below',
  'steps.two': 'Paste into the chat box and send',
  'steps.three': 'Watch the agent call tools in the chat (risky ones ask you first)',
  observability: 'Usage (recent sessions)',
  'observability.session': 'Session',
  'observability.turns': 'Turns',
  'observability.input': 'In',
  'observability.output': 'Out',
  'observability.cacheRead': 'Cache read',
  'observability.cacheHit': 'Cache hit',
  refresh: 'Refresh',
  'state.loading': 'Loading…',
  'state.error': 'Failed to load',
  'state.empty': 'No data',
  'units.rules': '',
  'units.entries': '',
  'units.entities': '',
  'chips.section': 'Flow triggers',
  'chips.hint': 'Quick kickoff lines above the chat input — clicking one only fills the input box so you can complete and send it yourself. Per-account config, empty by default.',
  'chips.visible': 'Show trigger bar',
  'chips.add': 'Add flow',
  'chips.importTemplates': 'Import built-ins',
  'chips.clearAll': 'Clear all',
  'chips.clearConfirm': 'Clear everything?',
  'chips.empty': 'No flows yet: the trigger bar is hidden. Add one yourself, or import the built-in flows to start.',
  'chips.fieldTitle': 'Title',
  'chips.fieldKickoff': 'Kickoff line',
  'chips.fieldNote': 'Note (optional)',
  'chips.titlePlaceholder': 'e.g. Knowledge search',
  'chips.kickoffPlaceholder': 'Kickoff: filled into the input box on click; you complete and send it.',
  'chips.untitled': 'Untitled flow',
  'chips.edit': 'Edit',
  'chips.done': 'Done',
  'chips.delete': 'Delete',
  'chips.deleteConfirm': 'Delete?',
  'chips.up': 'Move up',
  'chips.down': 'Move down',
  'chips.enabled': 'Enabled',
  'chips.save': 'Save',
  'chips.saving': 'Saving…',
  'chips.saved': 'Saved',
  'chips.conflict': 'Changed in another window — latest version loaded; review and save again (saving again overwrites with your edits).',
  'chips.error': 'Save failed',
  'chips.loadError': 'Failed to load',
  'chips.barAria': 'Flow triggers',
  'chips.kindSkill': 'Skill',
  'chips.kindPrompt': 'Prompt',
  'chips.kindCombo': 'Combo',
  'chips.manage': 'Manage',
  'chips.addFirst': 'Add shortcut',
  'chips.scrollLeft': 'Scroll left',
  'chips.scrollRight': 'Scroll right',
  'chips.insertedPrompt': 'Prompt filled in',
  'chips.insertedSkill': 'Filled in skill {name}',
  'chips.insertedSkills': 'Filled in {count} skills',
  'chips.insertedCombo': 'Filled in the prompt and {count} skills',
  'chips.insertFailed': 'Could not fill in — click the input box and try again',
  'chips.frozen': 'A message is being sent; try again in a moment',
  'chips.reorderFailed': 'Order not saved — adjust it in Settings → Flow triggers',
  'chips.settingsUnavailable': 'Settings could not be opened right now',
  'chips.summary': 'Enabled {on} / {all}',
  'chips.tipClick': 'Clicking an entry only fills the input box; nothing is sent automatically',
  'chips.tipDrag': 'Drag an entry or its handle to reorder',
  'chips.tipSwitch': 'The switch on each row controls whether it shows on the bar',
  'chips.emptyTitle': 'No shortcuts yet',
  'chips.selectAll': 'Select all',
  'chips.selectedCount': '{count} selected',
  'chips.enableSelected': 'Enable selected',
  'chips.disableSelected': 'Disable selected',
  'chips.clearSelection': 'Clear selection',
  'chips.selectRow': 'Select this row',
  'chips.gripLabel': 'Drag to reorder (focus, then press ↑/↓ to move)',
  'chips.badgeDisabled': 'Disabled',
  'chips.badgePending': 'Checking',
  'chips.badgeUnavailable': 'Not available in this session',
  'chips.cancel': 'Cancel',
  'chips.refreshSkills': 'Refresh skill list',
  'chips.skillsReady': '{count} skills available in this session',
  'chips.skillsLoading': 'Loading skill catalog…',
  'chips.skillsError': 'Failed to load skills: {message}',
  'chips.skillsUnsupported': 'No session skill catalog yet — open any session first',
  'chips.skillsUnavailable': 'Skill catalog unavailable',
  'chips.skillsLimit': 'Up to {max} skills can be linked',
  'chips.skillsAllAttached': 'All available skills are linked',
  'chips.skillsNoMatch': 'No matching skills',
  'chips.skillSearch': 'Search skills',
  'chips.skillSearchPlaceholder': 'Search by skill name or description',
  'chips.skillUnavailable': 'Not available in this session',
  'chips.removeSkill': 'Remove skill {name}',
  'chips.comboPreview': 'Combo preview (what gets filled into the input box)',
  'chips.fieldSkills': 'Linked skills',
  'chips.fieldKickoffHint': 'The full content filled into the input box when the entry is clicked; line breaks are kept.',
  'chips.fieldSkillsHint': 'Fills /skill commands before the kickoff line; the entry only shows in sessions that actually have these skills.',
  'chips.fieldTitleHint': 'Shown on the trigger bar; leave blank to use the prompt text or skill names.',
  'chips.typeLocked': 'Type locked',
  'chips.editorPickSkill': 'Pick at least one skill',
  'chips.editorNeedKickoff': 'Enter the prompt text',
  'tab.overview': 'Overview',
  'tab.pending': 'Approvals',
  'tab.memory': 'Memory',
  'tab.services': 'Services',
  'tab.guide': 'Guide',
  'tab.observability': 'Usage & compaction',
  'common.expand': 'Expand',
  'common.collapse': 'Collapse',
  'overview.statPending': 'Pending approval',
  'overview.statLive': 'Active memories',
  'overview.statDomains': 'Domains',
  'overview.statAcceptance': 'Acceptance rate',
  'overview.statHistory': '{count} rows incl. history',
  'overview.statPendingSub': '{attention} attention · {routine} routine',
  'overview.statDomainsSub': '{count} domains with pending',
  'overview.statAcceptanceSub': '{approved}/{decided} decisions',
  'overview.attentionTitle': 'Needs your confirmation',
  'overview.attentionHint': 'Only profile-affecting, compaction-derived or conflicting memories wait here; high-confidence domain facts with evidence apply automatically as provisional.',
  'overview.attentionEmpty': 'Nothing needs your confirmation.',
  'overview.pendingEmpty': 'The approval queue is empty.',
  'overview.goPending': 'Review {count}',
  'overview.routineNudge': '{count} routine pending items (high-confidence domain facts/procedures) remain — approve them in one click.',
  'overview.approveRoutine': 'Approve all routine',
  'overview.recentTitle': 'Recently updated memories',
  'overview.recentEmpty': 'No active memories yet.',
  'overview.viewMemory': 'Open memory',
  'overview.serviceSummary': 'Services',
  'overview.viewServices': 'View all services',
  'overview.governanceRules': '{rules} guard rules · {audit} audit entries',
  'overview.knowledgeStats': '{docs} wiki docs · {proposals} pending proposals',
  'overview.toolsStats': '{count} tools · {r3} need approval',
  'memory.pendingStrategy': 'High-confidence domain facts with evidence apply automatically as provisional memories; only profile-affecting, compaction-derived, low-confidence or conflicting items stay pending. The queue is prioritized and time-boxed, deferring excess items automatically.',
  'memory.pendingTagP0': 'High priority P0',
  'memory.pendingPriorityP0': 'P0 High',
  'memory.pendingPriorityP1': 'P1 Review',
  'memory.pendingPriorityP2': 'P2 Routine',
  'memory.pendingEvidenceLabel': 'Evidence',
  'memory.pendingFilterAll': 'All',
  'memory.pendingFilterAttention': 'Attention',
  'memory.pendingFilterRoutine': 'Routine',
  'memory.pendingSelectAll': 'Select all in filter',
  'memory.pendingSelectAllCount': 'Select all in filter ({count})',
  'memory.pendingSelectedCount': '{count} selected',
  'memory.pendingClearSelection': 'Clear selection',
  'memory.pendingApproveSelected': 'Remember selected ({count})',
  'memory.pendingRejectSelected': 'Skip selected ({count})',
  'memory.pendingRejectConfirm': 'Skip {count} items?',
  'memory.pendingApproveRoutine': 'Approve all routine ({count})',
  'memory.pendingWorking': 'Working…',
  'memory.pendingLoadedNote': 'Showing {shown} / {total}',
  'memory.pendingLoadedPartial': 'Loaded {loaded} of {total}',
  'memory.pendingShowMore': 'Show {count} more',
  'memory.pendingTagProfile': 'Affects profile',
  'memory.pendingTagLowConfidence': 'Low confidence {value}',
  'memory.pendingTagRoutine': 'Domain fact',
  'memory.pendingKindSemantic': 'fact',
  'memory.pendingKindProcedural': 'procedure',
  'memory.pendingKindEpisodic': 'event',
  'memory.pendingSubjectDomain': 'domain:{key}',
  'memory.pendingSubjectUser': 'Your profile',
  'memory.pendingEmptyAttention': 'Nothing needs your confirmation.',
  'memory.pendingEmptyRoutine': 'No routine pending items.',
  'memory.pendingEmptyAll': 'No memories awaiting approval.',
  'memory.pendingGroupAttention': 'Needs your confirmation',
  'memory.pendingGroupRoutine': 'Routine pending',
  'memory.pendingGroupAttentionDesc': 'Affects your profile, low confidence, or from a compaction summary',
  'memory.pendingGroupRoutineDesc': 'High-confidence domain facts/procedures from the old policy — select all to batch-process',
  'memory.pendingSelectRow': 'Select {key}',
  'memory.searchPlaceholder': 'Search keys or content…',
  'memory.searchEmpty': 'No matching memories.',
  'memory.totalSummary': '{total} total · {shown} shown',
  'memory.groupExpandAll': 'Expand all {count}',
  'memory.groupCollapse': 'Collapse',
  'memory.showMore': 'Show {count} more',
  'memory.sectionProfileDomains': 'Profile & domains',
  'memory.entitiesTitle': 'All memories',
  'memory.entitiesHint': 'Grouped by kind; each group shows the first few items and can expand to all.',
  'memory.domainShowMore': 'Show all {count} domains',
  'memory.domainShowLess': 'Collapse domains',
  'services.toolsShowAll': 'Show all {count} tools',
  'services.toolsShowLess': 'Collapse tools',
  'services.toolsGroupR3': 'Needs approval (high risk)',
  'services.toolsGroupR2': 'Needs confirmation',
  'services.toolsGroupLow': 'Read-only / normal',
  'services.toolsGroupR3Desc': 'Money, legal, awards and budget changes',
  'services.toolsGroupR2Desc': 'Outbound actions',
  'services.toolsGroupLowDesc': 'Read-only lookups and drafts',
  'services.ruleSource': 'Rule source',
  'services.mounted': 'Mounted',
  'services.notMounted': 'Not mounted',
  'guide.showAll': 'Show all {count} examples',
  'guide.showLess': 'Collapse examples',
  'observability.empty': 'No session usage yet',
  'observability.lastAt': 'Last activity',
  'compaction.title': 'Context compaction',
  'compaction.hint': 'Recent compaction checkpoints: released tokens, summary model and 8-section summary; raw logs remain replayable.',
  'compaction.refresh': 'Refresh',
  'compaction.loading': 'Loading…',
  'compaction.empty': 'No compaction yet (runs when context reaches the threshold, or manually via /compact).',
  'compaction.forbidden': 'Compaction records are admin-only for this account.',
  'compaction.error': 'Failed to load: {message}',
  'compaction.timeUnknown': 'Unknown time',
  'compaction.session': 'Session {id}',
  'compaction.released': 'Released {tokens} tokens',
  'compaction.model': 'Summary model {model}',
  'compaction.modelAbsent': 'Summary model: —',
  'compaction.viewSummary': 'View summary',
  'compaction.hideSummary': 'Hide summary',
}

/** 英文工具词条(en 界面用;zh 界面用 TOOL_LOCALES)。 */
export const TOOL_LOCALES_EN: Record<string, ToolLocale> = {
  budget_calc: { label: 'Budget calculator', desc: 'Totals budget lines and flags overruns' },
  schedule_conflict_check: { label: 'Schedule conflict check', desc: 'Detects clashing time slots across segments' },
  template_search: { label: 'Template search', desc: 'Finds ready-made plan frameworks by event type' },
  venue_search: { label: 'Venue lookup', desc: 'Filters venues by headcount, budget and area' },
  budget_change: { label: 'Budget change (approval)', desc: 'Changing an approved budget requires human approval' },
  pay_deposit: { label: 'Payment request (approval)', desc: 'Drafts deposit/payment requests — human-approved only' },
  send_email: { label: 'Send email (approval)', desc: 'Outbound email requires human approval' },
  transfer_money: { label: 'Money transfer (approval)', desc: 'Any money movement requires human approval' },
  sign_contract: { label: 'Contract signing (approval)', desc: 'Signing is human-only; the agent prepares materials' },
  vendor_award: { label: 'Vendor award (approval)', desc: 'Award decisions require human approval; stays neutral' },
}

/** 工具条目取用(按当前语言;缺省回退英文名)。 */
export function toolLocale(lang: 'zh' | 'en', name: string): ToolLocale {
  const table = lang === 'en' ? TOOL_LOCALES_EN : TOOL_LOCALES
  return table[name] ?? { label: name, desc: '' }
}

export { toolKey }
