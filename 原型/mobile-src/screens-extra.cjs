'use strict'
/**
 * 阶段 2 追加屏幕:全量界面(面板五页 / 右栏三页 / 定时任务 / 插件两页 / 设置其余十分区 /
 * 离线态 / 平板工作台)。文案取自真实截图与源码 locale;样例数据处已标注。
 * ctx = { composer, threadHead, sidebar, chip, settingsShell }
 */
function extraScreens(b, ctx) {
  const { ic, up, frame, app, topbar, iconBtn } = b
  const { composer, threadHead, sidebar, chip, settingsShell } = ctx
  const screens = []

  /* ─── 面板页 ─────────────────────────────────────────── */

  /* 24 工作台·看板(仅 super 形态挂载) */
  screens.push({
    id: 'workbench', label: '24 工作台·看板', group: '工作台',
    html: frame(app({
      main: `${topbar({ title: '工作台', right: false })}
<div class="m-wb-state"><span class="m-dot-ok"></span>实时连接正常</div>
<div class="m-banner"><strong>需要你拍板</strong><span>发起人：主控 · 渠道：会话内 · 已等待：4 分钟</span><button type="button" class="m-chip">批准</button></div>
<p class="m-wb-desc">工单按状态分列：等人、进行中、排队、空闲。你只能看到自己有权查看的工单。</p>
<div class="m-kanban">
<div class="m-kcol"><div class="m-kcol-head">等人<span class="m-meta">1</span></div>
<div class="m-ticket"><strong>季度成本拆分</strong><span class="m-meta">主控 · 已等待 4 分钟</span></div></div>
<div class="m-kcol"><div class="m-kcol-head">进行中<span class="m-meta">2</span></div>
<div class="m-ticket"><strong>知识库批量导入</strong><span class="m-meta">执行 · 12 步</span></div>
<div class="m-ticket"><strong>周报草稿：Q4 复盘</strong><span class="m-meta">主控 · 3 步</span></div></div>
<div class="m-kcol"><div class="m-kcol-head">排队<span class="m-meta">1</span></div>
<div class="m-ticket"><strong>终端权限收紧评审</strong><span class="m-meta">执行 · 排队中</span></div></div>
<div class="m-kcol"><div class="m-kcol-head">空闲<span class="m-meta">1</span></div>
<div class="m-ticket"><strong>面板启动条配置</strong><span class="m-meta">主控 · 空闲</span></div></div>
</div>
<p class="m-meta" style="padding:0 var(--et-space-4) var(--et-space-2)">工单名称为样例数据；横幅与四列语义取自工作台 locale。</p>`,
      side: sidebar(), sidebar: 'closed', nav: 'panels',
    }), { title: '工作台' }),
  })

  /* 25 知识库 */
  screens.push({
    id: 'knowledge', label: '25 知识库', group: '面板',
    html: frame(app({
      main: `${topbar({ title: '知识库', back: true, backTo: 'panels', right: false })}
<div class="m-dock"><button type="button" class="m-picker">${ic('knowledge', 20)}当前账号：全局知识库${ic('chevron-down', 16)}</button><button type="button" class="m-chip">${ic('replay', 16)}刷新</button></div>
<div class="m-tabs" role="tablist" aria-label="知识库分区">
<button type="button" role="tab" class="m-tab" aria-selected="true">文档</button>
<button type="button" role="tab" class="m-tab">问答</button>
<button type="button" role="tab" class="m-tab">待审提案</button>
<button type="button" role="tab" class="m-tab">导入</button>
<button type="button" role="tab" class="m-tab">成员权限</button>
<button type="button" role="tab" class="m-tab">审计</button>
</div>
<div class="m-thread" style="gap:var(--et-space-3)">
<div class="m-card">
<div class="m-card-title-row"><h3>文档</h3><span class="m-meta">12 条 · 待审提案 1</span></div>
<button type="button" class="m-btn m-btn--primary m-btn--block">新建文档</button>
<div class="m-field" style="margin-top:var(--et-space-3)"><label for="p-knq">检索</label><div class="m-field-box"><input id="p-knq" placeholder="输入关键词，回车检索" /></div></div>
<div class="m-actions"><button type="button" class="m-btn m-btn--secondary">检索</button></div>
<p class="m-small" style="margin-top:var(--et-space-2)">结果只来自当前账号的分库；废弃/被取代/未过审的页不会出现</p>
</div>
<div class="m-card"><div class="m-card-title-row"><h3>财务规范</h3>${chip('v3 · 已生效')}</div><p class="m-small">报销口径、跨部门材料数字精度与脱敏要求。更新于 11-20。</p></div>
<div class="m-card"><div class="m-card-title-row"><h3>预算口径</h3>${chip('v1 · 已生效')}</div><p class="m-small">部门预算的统计口径与分摊规则。更新于 11-12。</p></div>
<div class="m-card"><div class="m-card-title-row"><h3>入职指南</h3>${chip('v2 · 待审', {})}</div><p class="m-small">待审提案 1 条：补充终端权限申请流程。</p></div>
</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '知识库' }),
  })

  /* 26 提示词工坊 */
  screens.push({
    id: 'prompt-studio', label: '26 提示词工坊', group: '面板',
    html: frame(app({
      main: `${topbar({ title: '提示词工坊', back: true, backTo: 'panels', right: false })}
<div class="m-thread" style="gap:var(--et-space-3)">
<p class="m-meta" style="color:var(--et-accent);letter-spacing:.08em">治理工具</p>
<h2 class="m-display" style="font-size:28px">提示词工坊</h2>
<p class="m-small">提示词全景:preset 预设 / 领域包 / 运行时注入 / 元提示词。条目可查可改(保存走 R3 审批,对新会话生效、无需重启),版本可回滚。</p>
<div class="m-stats">
<div class="m-stat"><span class="m-num">18</span><span class="m-meta">提示词条目</span></div>
<div class="m-stat"><span class="m-num">1</span><span class="m-meta">最近会话</span></div>
<div class="m-stat"><span class="m-num">0</span><span class="m-meta">在途审批</span></div>
</div>
<button type="button" class="m-chip">${ic('replay', 16)}刷新</button>
<div class="m-card">
<div class="m-card-title-row"><h3>提示词库</h3><span class="m-meta">18</span></div>
<div class="m-field"><div class="m-field-box"><input placeholder="搜索 id、说明或内容" aria-label="搜索 id、说明或内容" /></div></div>
<div style="display:flex;flex-wrap:wrap;gap:var(--et-space-2);margin-top:var(--et-space-3)">
${chip('全部')}${chip('preset 层', { cls: 'is-soft' })}${chip('领域层', { cls: 'is-soft' })}${chip('运行时层', { cls: 'is-soft' })}${chip('元提示词层', { cls: 'is-soft' })}
</div></div>
<div class="m-card"><div class="m-card-title-row"><h3>preset.standard.persona</h3></div>
<p class="m-meta">patch 值型 · 1 个版本 · 1,108 字节</p>
<div style="display:flex;flex-wrap:wrap;gap:var(--et-space-2);margin-top:var(--et-space-2)">${chip('可编辑')}${chip('升级可能覆盖')}</div></div>
<div class="m-card"><div class="m-card-title-row"><h3>preset.standard.plan-mode.section</h3></div>
<p class="m-meta">patch 值型 · 1 个版本 · 2,299 字节</p>
<div style="display:flex;flex-wrap:wrap;gap:var(--et-space-2);margin-top:var(--et-space-2)">${chip('可编辑')}${chip('升级可能覆盖')}</div></div>
</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '提示词工坊' }),
  })

  /* 27 用量统计 */
  screens.push({
    id: 'usage-stats', label: '27 用量统计', group: '面板',
    html: frame(app({
      main: `${topbar({ title: '用量统计', back: true, backTo: 'panels', right: false })}
<div class="m-thread" style="gap:var(--et-space-3)">
<div class="m-stats">
<div class="m-stat"><span class="m-num" style="font-size:24px">1.24M</span><span class="m-meta">累计 Token</span></div>
<div class="m-stat"><span class="m-num" style="font-size:24px">63%</span><span class="m-meta">缓存命中率</span></div>
<div class="m-stat"><span class="m-num" style="font-size:24px">214</span><span class="m-meta">请求数</span></div>
</div>
<p class="m-meta">按模型分布</p>
<div class="m-card">
<div class="m-card-title-row"><h3>deepseek-v4</h3><span class="m-meta">68%</span></div>
<div class="m-dist"><i style="width:68%"></i></div>
<div class="m-card-title-row" style="margin-top:var(--et-space-3)"><h3>glm-5.4</h3><span class="m-meta">32%</span></div>
<div class="m-dist"><i style="width:32%"></i></div>
</div>
<p class="m-small">样例数据:新实例为空态,文案为「还没有会话用量数据」;真实数值来自会话用量统计。</p>
</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '用量统计' }),
  })

  /* 28 循环轨迹 */
  screens.push({
    id: 'trace', label: '28 循环轨迹', group: '面板',
    html: frame(app({
      main: `${topbar({ title: '循环轨迹', back: true, backTo: 'panels', right: false })}
<div class="m-thread" style="gap:var(--et-space-3)">
<p class="m-small">最近会话的 agent loop 分析:时间去向、成本与上下文、行为复盘——只用日志里可确定的量,每条结论附判据</p>
<p class="m-meta">数据管线: v0-disk-log · 会话目录</p>
<div class="m-card"><div class="m-card-title-row"><h3 style="overflow-wrap:anywhere">周报草稿：Q4 复盘</h3></div>
<p class="m-meta">12 轮 · 入 34,120 · 出 8,902 · 缓存 71%</p>
<p class="m-meta">11/24 23:12</p></div>
<div class="m-card"><div class="m-card-title-row"><h3 style="overflow-wrap:anywhere">知识库导入脚本排查</h3></div>
<p class="m-meta">3 轮 · 入 9,410 · 出 1,204 · 缓存 58%</p>
<p class="m-meta">11/24 21:47</p></div>
<p class="m-small">会话名与数字为样例;空态显示会话 id 与 0 轮 0 入 0 出 0 缓存。</p>
</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '循环轨迹' }),
  })

  /* ─── 右栏三页 ───────────────────────────────────────── */

  /* 29 文件页·右栏 */
  screens.push({
    id: 'files-pane', label: '29 文件页·右栏', group: '右栏',
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘', right: false })}${threadHead}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed', right: 'fullscreen',
      rightHtml: `<div class="m-rp-head">${iconBtn('收起右侧栏', ic('panel-right', 22), 'data-toggle="right"')}<span class="m-rp-title">工作区文件</span>${iconBtn('刷新', ic('replay', 20))}</div>
<div class="m-rp-body">
<p class="m-meta">mobile-baseline /</p>
<button type="button" class="m-rowitem">${ic('folder', 20)}<span class="m-rowitem-label">scripts/</span><small>3 项</small></button>
<button type="button" class="m-rowitem">${ic('folder', 20)}<span class="m-rowitem-label">data/</span><small>5 项</small></button>
<button type="button" class="m-rowitem" data-go="doc-preview">${ic('log', 20)}<span class="m-rowitem-label">成本拆分.md</span><small>2.1 KB</small></button>
<button type="button" class="m-rowitem">${ic('chart', 20)}<span class="m-rowitem-label">季度报表.xlsx</span><small>48 KB</small></button>
<p class="m-small">点文件在右侧栏内预览;上传经输入卡「附件」。</p>
</div>`,
    }), { title: '文件页' }),
  })

  /* 30 文档预览·右栏 */
  screens.push({
    id: 'doc-preview', label: '30 文档预览·右栏', group: '右栏',
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘', right: false })}${threadHead}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed', right: 'fullscreen',
      rightHtml: `<div class="m-rp-head">${iconBtn('返回', ic('chevron-left', 22), 'data-go="files-pane"')}<span class="m-rp-title">成本拆分.md</span>${iconBtn('复制', ic('copy', 20))}</div>
<div class="m-rp-body"><pre class="m-md"># 成本拆分 · Q4

| 部门 | 金额（万元） | 占比 |
| 研发 | 184.2 | 46% |
| 市场 | 88.1 | 22% |
| 运营 | 71.5 | 18% |
| 职能 | 56.7 | 14% |

口径:按金额计,不含人力分摊。
来源:季度报表.xlsx · Sheet2</pre></div>
<div class="m-feedback"><div class="m-actions"><button type="button" class="m-btn m-btn--secondary">用应用打开</button><button type="button" class="m-btn m-btn--primary">发到对话</button></div></div>`,
    }), { title: '文档预览' }),
  })

  /* 31 终端·右栏 */
  screens.push({
    id: 'terminal-pane', label: '31 终端·右栏', group: '右栏',
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘', right: false })}${threadHead}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed', right: 'fullscreen',
      rightHtml: `<div class="m-rp-head">${iconBtn('收起右侧栏', ic('panel-right', 22), 'data-toggle="right"')}<span class="m-rp-title">终端</span>${iconBtn('新建终端', ic('plus', 20))}</div>
<div class="m-term"><pre>$ pnpm -w run verify
✓ 25 tests passed (2.1s)
$ node scripts/import.mjs --dry-run
12 个文档可导入
$ <span class="m-caret"></span></pre></div>
<p class="m-small" style="padding:0 var(--et-space-4)">触屏适合短命令与查看输出;长编辑回桌面。终端动作为上游九动作集,权限走会话审批。</p>`,
    }), { title: '终端' }),
  })

  /* ─── 定时任务 / 插件 ─────────────────────────────────── */

  /* 32 定时任务 */
  screens.push({
    id: 'schedule', label: '32 定时任务', group: '面板',
    html: frame(app({
      main: `${topbar({ title: '自动化任务', back: true, backTo: 'home', right: false, extra: iconBtn('新建自动化任务', ic('plus', 22)) })}
<div class="m-thread" style="gap:var(--et-space-3)">
<p class="m-meta">2 个自动化任务</p>
<div class="m-card"><div class="m-card-title-row"><h3>周报提醒</h3>${iconBtn('删除自动化任务：周报提醒', ic('trash', 18))}</div>
<p class="m-meta">每天 09:00 一次</p>
<p class="m-meta">下次运行 明天 09:00</p></div>
<div class="m-card"><div class="m-card-title-row"><h3>知识库巡检</h3>${iconBtn('删除自动化任务：知识库巡检', ic('trash', 18))}</div>
<p class="m-meta">每 6 小时一次</p>
<p class="m-meta">下次运行 今天 18:00</p></div>
<p class="m-small">任务为样例;频率与「下次运行」文案取自上游自动化任务 locale。</p>
</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '定时任务' }),
  })

  /* 33 插件·已安装 */
  screens.push({
    id: 'plugins-installed', label: '33 插件·已安装', group: '插件',
    html: frame(app({
      main: `${topbar({ title: '插件', back: true, backTo: 'panels', right: false })}
<p class="m-small" style="padding:0 var(--et-space-5)">安装、启用和配置插件</p>
<div class="m-tabs" role="tablist" aria-label="插件页签">
<button type="button" role="tab" class="m-tab" aria-selected="true" data-go="plugins-installed">已安装</button>
<button type="button" role="tab" class="m-tab" data-go="plugins-discover">发现</button>
<button type="button" role="tab" class="m-tab">恒灵插件</button>
<button type="button" role="tab" class="m-tab">我的插件</button>
</div>
<div class="m-dock"><button type="button" class="m-chip">${ic('replay', 16)}刷新</button><button type="button" class="m-chip">${ic('plus', 16)}添加插件</button></div>
<div class="m-thread" style="gap:var(--et-space-3)">
<p class="m-meta">内置插件配置</p>
<div class="m-guide-card"><span class="m-guide-icon">${ic('worker', 22)}</span><span><strong>子智能体</strong><small>设置子智能体的递归层级、数量和行为。</small></span></div>
<div class="m-guide-card"><span class="m-guide-icon">${ic('globe', 22)}</span><span><strong>网页搜索与获取</strong><small>选择网页搜索与网页获取使用的提供方。</small></span></div>
<div class="m-guide-card"><span class="m-guide-icon">${ic('replay', 22)}</span><span><strong>Agent 循环</strong><small>控制 Agent 派发工具调用的方式。</small></span></div>
<div class="m-guide-card"><span class="m-guide-icon">${up('terminal', 22)}</span><span><strong>终端</strong><small>限制每条命令最多能跑多久、最多输出多少。</small></span></div>
</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '插件 · 已安装' }),
  })

  /* 34 插件·发现 */
  screens.push({
    id: 'plugins-discover', label: '34 插件·发现', group: '插件',
    html: frame(app({
      main: `${topbar({ title: '插件', back: true, backTo: 'panels', right: false })}
<div class="m-tabs" role="tablist" aria-label="插件页签">
<button type="button" role="tab" class="m-tab" data-go="plugins-installed">已安装</button>
<button type="button" role="tab" class="m-tab" aria-selected="true">发现</button>
<button type="button" role="tab" class="m-tab">恒灵插件</button>
<button type="button" role="tab" class="m-tab">我的插件</button>
</div>
<div class="m-thread" style="gap:var(--et-space-3)">
<div class="m-field"><div class="m-field-box"><input placeholder="搜索市场插件" aria-label="搜索市场插件" /></div></div>
<div class="m-card"><div class="m-card-title-row"><h3>pdf-tools</h3>${chip('v1.2.0')}</div><p class="m-small">PDF 解析与导出工具集。</p><div class="m-actions"><button type="button" class="m-btn m-btn--primary">安装</button></div></div>
<div class="m-card"><div class="m-card-title-row"><h3>sql-inspect</h3>${chip('v0.8.3')}</div><p class="m-small">只读 SQL 检查与查询计划解释。</p><div class="m-actions"><button type="button" class="m-btn m-btn--primary">安装</button></div></div>
<p class="m-small">市场条目为样例;安装走 admin 门(装/卸/启停落共享 profile,影响全体用户)。</p>
</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '插件 · 发现' }),
  })

  /* ─── 设置其余十分区 ──────────────────────────────────── */

  /* 35 模型 */
  const providerCard = (name, tag, dot) => `<div class="m-card"><div class="m-card-title-row"><h3>${name}</h3>${dot ? '<span class="m-dot-warn" role="img" aria-label="未配置"></span>' : ''}</div>
${tag === null ? '' : chip(tag, { cls: 'is-soft' })}
<div class="m-actions"><button type="button" class="m-btn m-btn--secondary">测试</button><button type="button" class="m-btn m-btn--secondary">编辑</button><button type="button" class="m-btn m-btn--ghost">删除</button></div></div>`
  screens.push({
    id: 'settings-model', label: '35 设置·模型', group: '设置',
    html: frame(settingsShell('模型', `
<p class="m-small" style="margin-bottom:var(--et-space-4)">填入各提供商的 API 密钥即可使用其模型。</p>
${providerCard('DeepSeek（官方直连）', null, true)}
${providerCard('MiMo（小米官方直连）', '自定义', true)}
${providerCard('GLM（智谱官方直连）', '自定义', true)}
${providerCard('OpenDesign（Go 套餐）', '自定义', true)}
<button type="button" class="m-btn m-btn--secondary m-btn--block" style="border-style:dashed">${ic('plus', 18)}添加模型提供商</button>
<p class="m-small" style="margin-top:var(--et-space-3)">红点为连接状态样例;密钥只入凭据库,诊断在供应商卡内(连通性测试与逐模型测试)。</p>`), { title: '设置 · 模型' }),
  })

  /* 36 Agent 预设 */
  const presetCard = (name, badge, code, desc) => `<div class="m-card"><div class="m-card-title-row"><h3>${name}</h3><span class="m-role">${badge}</span></div>
<p class="m-small">${desc}</p>
<p class="m-meta" style="margin-top:var(--et-space-2)">${code}</p>
<div class="m-actions"><button type="button" class="m-btn m-btn--ghost">模式说明</button><button type="button" class="m-btn m-btn--ghost">如何使用</button></div></div>`
  screens.push({
    id: 'settings-preset', label: '36 设置·Agent 预设', group: '设置',
    html: frame(settingsShell('Agent 预设', `
<p class="m-small" style="margin-bottom:var(--et-space-4)">选择 Agent 的工具和工作方式。日常任务用「标准模式」，扩展 EternaAgent 的能力用「创造模式」。</p>
<p class="m-meta" style="margin-bottom:var(--et-space-2)">内置</p>
${presetCard('标准模式', '新任务默认', 'standard', '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。')}
${presetCard('极简模式', '内置', 'minimal', 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。')}
${presetCard('创造模式', '内置', 'cordis', '用对话定制 EternaAgent：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。')}
<p class="m-meta" style="margin:var(--et-space-4) 0 var(--et-space-2)">自定义</p>
${presetCard('Eterna 参谋', '自定义', 'eterna-adviser', '参谋会话的只读纪律预设。')}`), { title: '设置 · Agent 预设' }),
  })

  /* 37 用户管理 */
  screens.push({
    id: 'settings-users', label: '37 设置·用户管理', group: '设置',
    html: frame(settingsShell('用户管理', `
<div class="m-form-card"><h3>添加用户</h3>
<p class="m-small" style="margin-top:var(--et-space-2)">添加用户（重名自动追加数字后缀；默认昵称=账号、头像=昵称首字母）。</p>
<div class="m-field" style="margin-top:var(--et-space-3)"><label for="p-u-acc">账号</label><div class="m-field-box"><input id="p-u-acc" /></div></div>
<div class="m-field"><label for="p-u-pw">密码</label><div class="m-field-box"><input id="p-u-pw" type="password" placeholder="密码（至少 8 位）" /></div></div>
<div class="m-field"><span class="m-field-hint">角色</span><span class="m-seg" role="radiogroup" aria-label="角色"><button type="button" aria-pressed="true">普通用户</button><button type="button" aria-pressed="false">审批人</button><button type="button" aria-pressed="false">管理员</button></span></div>
<div class="m-actions"><button type="button" class="m-btn m-btn--primary">添加</button></div></div>
<div class="m-form-card"><h3>用户</h3>
<div class="m-row"><span class="m-row-label"><strong>m · mobile-baseline</strong><small>管理员 · 创建于 11-24 · 当前登录</small></span></div>
<div class="m-row"><span class="m-row-label"><strong>w · worker-01</strong><small>普通用户 · 创建于 11-20</small></span><button type="button" class="m-btn m-btn--ghost">确认删除?</button></div>
<p class="m-small">删除需两击确认(第一次点出「确认删除?」,再点才执行)。</p></div>`), { title: '设置 · 用户管理' }),
  })

  /* 38 MCP 服务器 */
  screens.push({
    id: 'settings-mcp', label: '38 设置·MCP 服务器', group: '设置',
    html: frame(settingsShell('MCP 服务器', `
<p class="m-small" style="margin-bottom:var(--et-space-4)">全局表由管理员配置，个人条目仅本人可用。</p>
<div class="m-tabs" role="tablist" aria-label="MCP 目录">
<button type="button" role="tab" class="m-tab" aria-selected="true">全局</button>
<button type="button" role="tab" class="m-tab">管理员目录</button>
</div>
<div class="m-form-card"><h3>全局服务器</h3>
<p class="m-small" style="margin-top:var(--et-space-2)">全局服务器由管理员在内置插件设置中配置，作用于全团队。</p>
<div class="m-actions"><button type="button" class="m-btn m-btn--primary">打开全局设置</button></div></div>`), { title: '设置 · MCP 服务器' }),
  })

  /* 39 消息与审批 */
  screens.push({
    id: 'settings-approvals', label: '39 设置·消息与审批', group: '设置',
    html: frame(settingsShell('消息与审批', `
<div class="m-empty" style="min-height:320px"><span class="m-empty-icon">${ic('bell', 34)}</span>
<h2>暂无消息</h2>
<p>审批请求与提问会先在所属会话的输入卡上方出现;错过的在这里补看。</p></div>`), { title: '设置 · 消息与审批' }),
  })

  /* 40 上下文压缩 */
  screens.push({
    id: 'settings-compaction', label: '40 设置·上下文压缩', group: '设置',
    html: frame(settingsShell('上下文压缩', `
<div class="m-stats">
<div class="m-stat"><span class="m-num" style="font-size:20px">已开启</span><span class="m-meta">自动压缩</span></div>
<div class="m-stat"><span class="m-num" style="font-size:20px">0</span><span class="m-meta">自动压缩次数</span></div>
<div class="m-stat"><span class="m-num" style="font-size:20px">0</span><span class="m-meta">累计压缩上下文</span></div>
<div class="m-stat"><span class="m-num" style="font-size:20px">从未</span><span class="m-meta">最近一次压缩</span></div>
</div>
<p class="m-meta" style="margin:var(--et-space-2) 0 var(--et-space-4)">摘要校验拒绝 0 次 · 陈旧清理 0 次（回收 ~0 tokens)· 熔断保护 0 次</p>
<p class="m-small" style="margin-bottom:var(--et-space-3)">压缩策略:改动立即生效并持久化，重启后保留。会话上下文达到触发阈值时，较早历史会被摘要替换，近期原文保留不压缩。</p>
<div class="m-form-card"><h3>自动压缩</h3>
<p class="m-small" style="margin-top:var(--et-space-2)">关闭后仍可手动执行 /compact 命令。</p>
<p class="m-meta" style="margin-top:var(--et-space-3)">触发阈值（上下文占窗口比例）</p>
<div class="m-options" style="margin-top:var(--et-space-2)">
<label class="m-option"><input type="radio" name="p-ct" /><span>70%（较早压缩）</span></label>
<label class="m-option"><input type="radio" name="p-ct" checked /><span>80%（默认）</span></label>
<label class="m-option"><input type="radio" name="p-ct" /><span>90%（较晚压缩）</span></label>
</div>
<p class="m-field-hint">当前 80%</p>
<p class="m-meta" style="margin-top:var(--et-space-3)">原文保留比例（近尾段不压缩）</p>
<input type="range" class="m-range" min="0" max="40" value="16" aria-label="原文保留比例" />
<p class="m-field-hint">当前 16%</p></div>`), { title: '设置 · 上下文压缩' }),
  })

  /* 41 审批队列 */
  screens.push({
    id: 'settings-queue', label: '41 设置·审批队列', group: '设置',
    html: frame(settingsShell('审批队列', `
<div class="m-empty" style="min-height:320px"><span class="m-empty-icon">${ic('check', 34)}</span>
<h2>暂无待审批请求</h2>
<p>这里汇总全部会话的待审批项(管理员视角);会话内的实时审批仍在输入卡上方。</p></div>`), { title: '设置 · 审批队列' }),
  })

  /* 42 记忆 */
  screens.push({
    id: 'settings-memory', label: '42 设置·记忆', group: '设置',
    html: frame(settingsShell('记忆', `
<div class="m-stats">
<div class="m-stat"><span class="m-num" style="font-size:20px">0</span><span class="m-meta">已生效记忆</span></div>
<div class="m-stat"><span class="m-num" style="font-size:20px">0</span><span class="m-meta">待你审批</span></div>
<div class="m-stat"><span class="m-num" style="font-size:20px">0</span><span class="m-meta">注册域</span></div>
</div>
<p class="m-meta" style="margin:var(--et-space-2) 0 var(--et-space-4)">写入策略</p>
<p class="m-small" style="margin-bottom:var(--et-space-3)">决定 Agent 学到的东西何时生效:改动立即生效并持久化;待审记忆在基座面板逐条批/拒。</p>
<div class="m-form-card">
<div class="m-row" style="min-height:56px"><span class="m-row-label"><strong>用户画像</strong><small>从对话中沉淀稳定偏好,注入会话开场(可在面板画像卡逐条纠正)。</small></span><button type="button" class="m-switch" role="switch" aria-checked="true" aria-label="用户画像"></button></div>
<div class="m-row" style="min-height:56px"><span class="m-row-label"><strong>域识别</strong><small>按会话内容自动识别功能域,记忆按域归档;关闭后索引不再注入域分区。</small></span><button type="button" class="m-switch" role="switch" aria-checked="true" aria-label="域识别"></button></div>
<p class="m-meta" style="margin-top:var(--et-space-3)">写入策略档位</p>
<div class="m-options">
<label class="m-option"><input type="radio" name="p-mw" /><span>仅显式(最稳)</span></label>
<label class="m-option"><input type="radio" name="p-mw" checked /><span>自动+审批(推荐)<small>会话记录自动生效;事实与做法先待你审批,批准后长期生效</small></span></label>
<label class="m-option"><input type="radio" name="p-mw" /><span>全自动</span></label>
</div>
<div class="m-row" style="min-height:56px;margin-top:var(--et-space-3)"><span class="m-row-label"><strong>参与全局蒸馏</strong><small>部署未开启全局蒸馏;你的记忆不参与任何跨用户数据聚合。</small></span><button type="button" class="m-switch" role="switch" aria-checked="false" aria-disabled="true" aria-label="参与全局蒸馏(部署未开启)"></button></div>
<p class="m-field-hint">成本提示:记忆整固与域识别会在会话结束时调用轻量模型,每次约数百 token。</p>
<div class="m-actions"><button type="button" class="m-btn m-btn--primary" disabled>保存策略</button><span class="m-meta">策略未改动</span></div></div>`), { title: '设置 · 记忆' }),
  })

  /* 43 更新记录 */
  screens.push({
    id: 'settings-updates', label: '43 设置·更新记录', group: '设置',
    html: frame(settingsShell('更新记录', `
<p class="m-small" style="margin-bottom:var(--et-space-3)">每次发布后在此保留完整记录；点任意版本可回看。</p>
<div class="m-row"><span class="m-row-label"><strong class="m-num">v0.2.2</strong><small>会话旁边，多个参谋 · 2026-11-24</small></span><button type="button" class="m-btn m-btn--primary">查看</button></div>
<div class="m-row"><span class="m-row-label"><strong class="m-num">v0.2.1</strong><small>更清楚，也更可控 · 2026-11-24 · <span class="m-dot-ok" style="display:inline-block;vertical-align:middle"></span> 未读</small></span><button type="button" class="m-btn m-btn--primary">查看</button></div>`), { title: '设置 · 更新记录' }),
  })

  /* 44 流程启动条 */
  screens.push({
    id: 'settings-chips', label: '44 设置·流程启动条', group: '设置',
    html: frame(settingsShell('流程启动条', `
<p class="m-small" style="margin-bottom:var(--et-space-4)">对话框输入卡上方的快捷启动语,点击即把启动语发进会话,Agent 会先向你确认所需信息再执行。配置只对你自己的账号生效,初始为空。</p>
<div class="m-row"><span class="m-row-label"><strong>显示触发条</strong></span><button type="button" class="m-switch" role="switch" aria-checked="true" aria-label="显示触发条"></button></div>
<div class="m-actions" style="justify-content:flex-start"><button type="button" class="m-btn m-btn--secondary">新增流程</button><button type="button" class="m-btn m-btn--secondary">导入内置模板</button><button type="button" class="m-btn m-btn--ghost" disabled>清空全部</button></div>
<p class="m-small" style="margin-top:var(--et-space-3)">还没有流程:触发条当前处于隐藏状态。点「新增流程」自己写一条,或「导入内置模板」从基座内置流程开始。</p>
<div class="m-actions"><button type="button" class="m-btn m-btn--primary" disabled>保存</button></div>`), { title: '设置 · 流程启动条' }),
  })

  /* ─── 离线态 ─────────────────────────────────────────── */

  /* 45 离线与重连 */
  screens.push({
    id: 'offline', label: '45 离线与重连', group: '状态',
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘' })}
<div class="m-banner is-danger"><strong>与服务器断开连接</strong><span>正在自动重连（第 3 次，指数退避）…</span><button type="button" class="m-chip">立即重试</button></div>
${threadHead.replace('加载更早的消息', '中断期间的消息已暂停')}
<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '离线与重连', attrs: 'data-offline="on"' }),
  })

  /* ─── 平板·工作台 ────────────────────────────────────── */

  /* 46 平板横屏 1024 · 工作台 */
  screens.push({
    id: 'tablet-workbench', label: '46 平板横屏 1024 · 工作台', group: '平板', width: 1024, height: 768,
    html: frame(app({
      main: `${topbar({ title: '工作台', right: false })}
<div class="m-wb-state"><span class="m-dot-ok"></span>实时连接正常</div>
<div class="m-banner"><strong>需要你拍板</strong><span>发起人：主控 · 渠道：会话内 · 已等待：4 分钟</span><button type="button" class="m-chip">批准</button><button type="button" class="m-chip">补充说明</button><button type="button" class="m-chip">拒绝（需一句理由）</button></div>
<div class="m-kanban">
<div class="m-kcol"><div class="m-kcol-head">等人<span class="m-meta">1</span></div>
<div class="m-ticket"><strong>季度成本拆分</strong><span class="m-meta">主控 · 已等待 4 分钟</span></div></div>
<div class="m-kcol"><div class="m-kcol-head">进行中<span class="m-meta">2</span></div>
<div class="m-ticket"><strong>知识库批量导入</strong><span class="m-meta">执行 · 12 步</span></div>
<div class="m-ticket"><strong>周报草稿：Q4 复盘</strong><span class="m-meta">主控 · 3 步</span></div></div>
<div class="m-kcol"><div class="m-kcol-head">排队<span class="m-meta">1</span></div>
<div class="m-ticket"><strong>终端权限收紧评审</strong><span class="m-meta">执行 · 排队中</span></div></div>
<div class="m-kcol"><div class="m-kcol-head">空闲<span class="m-meta">1</span></div>
<div class="m-ticket"><strong>面板启动条配置</strong><span class="m-meta">主控 · 空闲</span></div></div>
</div>`,
      side: sidebar(), sidebar: 'closed', navHidden: true,
    }), { title: '平板工作台' }),
  })

  return screens
}

module.exports = { extraScreens }
