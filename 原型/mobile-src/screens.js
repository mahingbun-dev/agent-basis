'use strict'
/**
 * 屏幕定义。每屏 { id, label, group, width, height, html }。
 * 文案取自产品真实字符串(登录页 pages.ts、账号 locale、审批/提问卡、参谋 locale、候选卡
 * locales、设置分区与行标签、面板清单);演示数据(工作区名、会话标题、数字)是样例。
 */

import { extraScreens } from './screens-extra.cjs'

const PHONE = { width: 390, height: 844 }
const SMALL = { width: 320, height: 568 }
const LARGE = { width: 430, height: 932 }

function build(b) {
  const { ic, up, bolt, frame, app, topbar, iconBtn } = b

  /* ─── 复用件 ─────────────────────────────────────────────── */

  const chip = (text, { icon = null, cls = '' } = {}) =>
    `<span class="m-chip${cls === '' ? '' : ` ${cls}`}">${icon === null ? '' : ic(icon, 16)}${b.esc(text)}</span>`

  /** 左栏内容。.m-side-wide 在平板图标栏形态下隐藏。 */
  function sidebar(active = '会话') {
    /** 'up:' 前缀 = 上游壳自带图形;其余走 @eterna/ui 图标集。 */
    const panels = [
      ['插件', 'up:plugin', 'plugins-installed'], ['基座面板', 'gauge', 'panel-base'], ['提示词工坊', 'prompt', 'prompt-studio'],
      ['循环轨迹', 'trace', 'trace'], ['用量统计', 'chart', 'usage-stats'], ['知识库', 'knowledge', 'knowledge'], ['更多', 'more', null],
    ]
    const panelIcon = (spec, size) => spec.startsWith('up:') ? up(spec.slice(3), size) : ic(spec, size)
    const panelRows = panels.map(([label, icon, go]) =>
      `<button type="button" class="m-rowitem"${go === null ? '' : ` data-go="${go}"`}${label === active ? ' aria-current="page"' : ''}>${panelIcon(icon, 20)}<span class="m-rowitem-label m-side-wide">${label}</span><span class="m-pin m-side-wide" aria-hidden="true">${up('pin', 14)}</span></button>`).join('')
    return `<div class="m-side-head"><span class="m-brand m-side-wide">${bolt(20)}恒灵·EternaAgent</span><span class="m-side-mark">${bolt(20)}</span>${iconBtn('收起侧边栏', ic('panel-left', 20), 'data-toggle="sidebar"', 'm-side-wide')}</div>
<div class="m-side-actions m-side-wide"><button type="button" class="m-chip" style="flex:1;justify-content:center;min-height:44px">${ic('plus', 18)}新会话</button>${iconBtn('导入 DeepSeek 会话', up('upload', 20))}</div>
<div class="m-side-scroll">
${panelRows}
<div class="m-subhead m-side-wide"><span>工作区</span>${iconBtn('搜索会话', ic('search', 18))}${iconBtn('视图选项', up('filter', 18))}${iconBtn('添加工作区', ic('plus', 18))}</div>
<div class="m-side-wide" style="padding:0 var(--et-space-1)">
<button type="button" class="m-rowitem" aria-expanded="true">${ic('folder', 20)}<span class="m-rowitem-label">mobile-baseline</span>${up('dots', 16)}</button>
<button type="button" class="m-rowitem" aria-current="page">${ic('comment', 20)}<span class="m-rowitem-label">新会话</span><small>刚刚</small></button>
<button type="button" class="m-rowitem">${ic('comment', 20)}<span class="m-rowitem-label">周报草稿：Q4 复盘</span><small>2 小时前</small></button>
<button type="button" class="m-rowitem">${ic('comment', 20)}<span class="m-rowitem-label">知识库导入脚本排查</span><small>昨天</small></button>
</div>
</div>
<div class="m-side-foot"><button type="button" class="m-account"><span class="m-avatar">m</span><span class="m-side-wide" style="min-width:0"><span class="m-rowitem-label">mobile-baseline</span><small>管理员</small></span></button>${iconBtn('偏好设置', ic('settings', 20), 'data-go="settings"')}</div>`
  }

  /** 输入卡。 */
  function composer({ attachments = false, suggest = false, active = false } = {}) {
    const attach = attachments
      ? `<div class="m-attach-strip"><span class="m-attach"><span style="width:48px;height:48px;border-radius:var(--et-radius-xs);background:var(--et-surface-3);display:grid;place-items:center;color:var(--et-muted)">${ic('folder', 20)}</span>季度报表.xlsx${iconBtn('移除附件', ic('close', 16))}</span></div>`
      : ''
    const suggestBox = suggest
      ? `<div class="m-suggest"><div class="m-suggest-head">快捷指令</div>
<button type="button" class="m-rowitem" style="border-radius:0"><span class="m-mono" style="flex:none;width:76px;color:var(--et-accent)">/clear</span><span class="m-rowitem-label">清空当前会话上下文</span></button>
<button type="button" class="m-rowitem" style="border-radius:0"><span class="m-mono" style="flex:none;width:76px;color:var(--et-accent)">/compact</span><span class="m-rowitem-label">压缩当前会话</span></button>
<button type="button" class="m-rowitem" style="border-radius:0"><span class="m-mono" style="flex:none;width:76px;color:var(--et-accent)">/adviser</span><span class="m-rowitem-label">开一个参谋会话</span></button>
</div>`
      : ''
    return `<div class="m-dock"><span class="m-dock-label">流程启动（点击填入对话框，可修改后发送）：</span>
<button type="button" class="m-chip is-soft">${ic('memory', 16)}记忆检索</button>
<button type="button" class="m-chip is-soft">${ic('knowledge', 16)}知识检索</button>
<button type="button" class="m-chip is-soft">${ic('chart', 16)}预算计算</button></div>${suggestBox}<div class="m-composer">
${attach}
<textarea class="m-input" rows="1" placeholder="描述你想要构建的内容，/ 调用指令，@ 文件或对话"${active ? ' data-toggle="keyboard-off"' : ''}></textarea>
<div class="m-composer-bar">
<button type="button" class="m-tool is-icon" aria-label="添加文件或调用指令" data-toggle="keyboard-on">${ic('plus', 22)}</button>
<button type="button" class="m-tool">${up('shield', 18)}<span>工作区内修改</span>${ic('chevron-down', 16)}</button>
<button type="button" class="m-tool is-icon" aria-label="附件">${ic('paperclip', 22)}</button>
<button type="button" class="m-tool is-grow">${ic('domain', 18)}<span>域:未识别</span>${ic('chevron-right', 16)}</button>
<button type="button" class="m-tool is-icon" aria-label="请选择模型" data-go="model-sheet">${up('db', 20)}${ic('chevron-down', 16)}</button>
<span class="m-send" aria-hidden="true">${up('send', 22)}</span>
</div></div>`
  }

  /** 软键盘示意:真实键盘由系统绘制,这里表达弹起后输入卡被顶上来、底部导航让位。 */
  function keyboard() {
    const row = (keys, cls = '') => `<div class="m-kb-row${cls === '' ? '' : ` ${cls}`}">${keys.map((key) => `<span class="m-key${/^(⇧|⌫|123|空格|换行)$/u.test(key) ? ' is-util' : ''}${key === '换行' ? ' is-send' : ''}">${key}</span>`).join('')}</div>`
    return `<div class="m-keyboard" aria-hidden="true">
<div class="m-kb-suggest"><span>拼音</span><span>今天</span><span>会话</span></div>
${row(['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'])}
${row(['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'])}
${row(['⇧', 'z', 'x', 'c', 'v', 'b', 'n', 'm', '⌫'], 'is-shift')}
${row(['123', '空格', '换行'], 'is-bottom')}
</div>`
  }

  const screens = []

  /* 01 登录 */
  screens.push({
    id: 'login', label: '01 登录', group: '认证',
    html: frame(`<div class="m-login">
<div>
<p class="m-eyebrow">${bolt(14)}<span>恒灵 · EternaAgent</span></p>
<h2 class="m-display" style="margin-top:var(--et-space-4)">方寸灵台，<br>运筹万里。</h2>
<p class="m-login-lead" style="margin-top:var(--et-space-4)">企业 Agent 基座：把模型、工具、知识与审批收进一个可控的工作台。</p>
<ul class="m-points" style="margin-top:var(--et-space-5)">
<li>统一接入模型与工具</li><li>提示词、记忆与知识可治理</li><li>高风险动作走审批与审计</li>
</ul>
<p class="m-meta">恒灵 · EternaAgent · 企业内部部署</p>
</div>
<form class="m-composer" style="display:flex;flex-direction:column;gap:var(--et-space-4);padding:var(--et-space-5)">
<h2 class="m-display" style="font-size:22px">登录</h2>
<div class="m-field"><label for="p-account">账号</label><div class="m-field-box"><input id="p-account" autocomplete="username" value="mobile-baseline" /></div></div>
<div class="m-field"><label for="p-password">密码</label><div class="m-field-box"><input id="p-password" type="password" autocomplete="current-password" value="········" />${iconBtn('切换密码可见性', ic('eye', 20))}</div></div>
<button type="button" class="m-btn m-btn--primary m-btn--block" data-go="home">登录</button>
</form>
</div>`, { title: '登录' }),
  })

  /* 02 版本更新介绍 */
  screens.push({
    id: 'release-notes', label: '02 版本更新介绍', group: '认证',
    html: frame(`<div class="m-release">
<div class="m-release-head"><span class="m-release-version">v0.2.2</span><span class="m-meta">2026-11-24 发布</span>${iconBtn('关闭', ic('close', 22), 'data-go="home"')}</div>
<div class="m-release-body">
<p class="m-meta" style="letter-spacing:.08em">RELEASE 0.2.2</p>
<h2 class="m-display">会话旁边，多个参谋</h2>
<p style="color:var(--et-fg-2)">右侧栏新增「参谋」：一个独立上下文的辅助对话，读得到主会话和工作区，却只读不改。结论经你确认之后，才回到主会话。</p>
<div style="display:flex;flex-wrap:wrap;gap:var(--et-space-2)">
${chip('01 右侧栏参谋')}${chip('02 只读不改动')}${chip('03 点头才发回')}
</div>
<div class="m-release-dots" aria-hidden="true"><i aria-current="true"></i><i></i><i></i><span class="m-meta" style="margin-left:8px">1 / 3</span></div>
</div>
<div class="m-release-foot">
<button type="button" class="m-btn m-btn--ghost" data-go="home">以后再看</button>
<button type="button" class="m-btn m-btn--secondary" disabled>上一页</button>
<button type="button" class="m-btn m-btn--primary">下一页</button>
</div>
</div>`, { title: '版本更新介绍' }),
  })

  /* 03 新会话首屏 */
  const hero = `<div class="m-hero">
<div class="m-hero-arc" aria-hidden="true"></div><div class="m-hero-arc is-inner" aria-hidden="true"></div>
<h2 class="m-display m-hero-slogan">${bolt(30)}方寸灵台，运筹万里</h2>
<div class="m-pickers">
<button type="button" class="m-picker">${ic('folder', 20)}mobile-baseline${ic('chevron-down', 16)}</button>
<button type="button" class="m-picker">${ic('worker', 20)}标准模式${ic('chevron-down', 16)}</button>
</div>
</div>`
  screens.push({
    id: 'home', label: '03 新会话首屏', group: '会话',
    html: frame(app({
      main: `${topbar({ title: '' })}${hero}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '新会话' }),
  })

  /* 04 首屏·键盘弹起 */
  screens.push({
    id: 'home-keyboard', label: '04 输入聚焦（键盘弹起）', group: '会话',
    html: frame(`${app({
      main: `${topbar({ title: '' })}<div class="m-hero" style="justify-content:flex-start;padding-top:var(--et-space-6)"><h2 class="m-display m-hero-slogan" style="font-size:24px">${bolt(26)}方寸灵台，运筹万里</h2></div><div class="m-composer-wrap">${composer({ active: true })}</div>`,
      side: sidebar(), sidebar: 'closed', navHidden: true,
    })}${keyboard()}`, { title: '输入聚焦', attrs: 'data-keyboard="on"' }),
  })

  /* 05 输入卡展开 */
  screens.push({
    id: 'composer-expanded', label: '05 输入卡展开', group: '会话',
    html: frame(`${app({
      main: `${topbar({ title: '周报草稿：Q4 复盘' })}<div class="m-composer-wrap" style="padding-top:var(--et-space-4)">${composer({ attachments: true, suggest: true, active: true })}</div>`,
      side: sidebar(), sidebar: 'closed', navHidden: true,
    })}${keyboard()}`, { title: '输入卡展开', attrs: 'data-keyboard="on"' }),
  })

  /* 06 对话流 */
  const steps = `<div class="m-steps">
<button type="button" class="m-steps-head">${ic('chevron-down', 18)}已完成 3 个工作步骤<span class="m-meta">12.4 秒</span></button>
<div class="m-step"><span class="m-step-name">读取 季度报表.xlsx</span><span class="m-step-state is-done">完成</span></div>
<div class="m-step"><span class="m-step-name">bash · python3 拆分成本项</span><span class="m-step-state is-done">完成</span></div>
<div class="m-step"><span class="m-step-name">写入 成本拆分.md</span><span class="m-step-state is-done">完成</span></div>
</div>`
  const stepsCollapsed = `<div class="m-steps">
<button type="button" class="m-steps-head">${ic('chevron-right', 18)}已完成 3 个工作步骤<span class="m-meta">12.4 秒</span></button>
</div>`
  const candidateChip = `<span class="m-candidate">${ic('flow', 14)}<span>委派候选</span><span class="m-mono">12:34</span><span>来自 主控</span><span class="m-meta">可继续对话，系统自动评估</span></span>`
  const threadHead = `<div class="m-thread">
<button type="button" class="m-chip m-load-earlier">加载更早的消息</button>
<div class="m-msg-user">把上季度报表里的成本项拆出来，按部门归一下。</div>
<div class="m-msg-agent">
${candidateChip}
${stepsCollapsed}
<p>拆完了，共 <span class="m-mono">4</span> 个部门、<span class="m-mono">17</span> 个成本项。研发占 <span class="m-mono">46%</span>，市场 <span class="m-mono">22%</span>。明细写在 <span class="m-mono">成本拆分.md</span>，下表是汇总。</p>
</div>
</div>`
  const threadTail = `<div class="m-thread is-bottom">
<div class="m-msg-agent">
<p class="m-small">成本拆分.md · 4 个部门 17 个成本项</p>
<div class="m-code"><div class="m-code-head"><span>成本拆分.md · 摘要</span>${iconBtn('复制', ic('copy', 18))}</div><pre>| 部门 | 金额（万元） | 占比 |
| ---- | ------------ | ---- |
| 研发 | 184.2        | 46%  |
| 市场 | 88.1         | 22%  |
| 运营 | 71.5         | 18%  |
| 职能 | 56.7         | 14%  |</pre></div>
<div class="m-sources"><span>记忆来源</span>${chip('预算口径 v3', { icon: 'memory', cls: 'is-soft' })}${chip('知识库：财务规范', { icon: 'knowledge', cls: 'is-soft' })}</div>
<div style="display:flex;gap:var(--et-space-1)">${iconBtn('复制回复', ic('copy', 18))}${iconBtn('重新生成', ic('replay', 18))}</div>
</div>
</div>`

  screens.push({
    id: 'conversation', label: '06 对话流', group: '会话',
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘' })}${threadHead}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '对话流' }),
  })

  /* 07 对话流·执行结果 */
  screens.push({
    id: 'conversation-result', label: '07 对话流 · 执行结果', group: '会话',
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘' })}${threadTail}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '对话执行结果' }),
  })

  /* 08 审批卡 */
  screens.push({
    id: 'approval', label: '08 审批卡（贴输入卡顶边）', group: '决策',
    html: frame(app({
      main: `${topbar({ title: '知识库导入脚本排查' })}<div class="m-thread"><div class="m-msg-user">跑一下导入脚本，看能不能把 12 个文档全导进去。</div>
<div class="m-msg-agent"><p>我要执行一条写数据的命令，需要你授权。</p></div></div>
<div class="m-decision"><div class="m-card">
<div class="m-card-track" aria-hidden="true"><i style="width:96%"></i></div>
<div class="m-card-head"><span class="m-badge" data-tone="warn">待授权</span><span class="m-card-title">Agent 请求调用工具</span></div>
<code class="m-card-code">bash · node scripts/import-knowledge.mjs --all</code>
<p class="m-card-meta">批准仅对本次调用生效 · 287 秒后未处理将按「无审批渠道」拒绝</p>
<div class="m-actions"><button type="button" class="m-btn m-btn--ghost">拒绝</button><button type="button" class="m-btn m-btn--primary">允许本次</button></div>
</div></div>
<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '审批卡' }),
  })

  /* 08 提问卡 */
  screens.push({
    id: 'question', label: '09 提问卡', group: '决策',
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘' })}<div class="m-thread"><div class="m-msg-agent"><p>整理前需要确认一件事，避免我按错口径写。</p></div></div>
<div class="m-decision"><div class="m-card">
<div class="m-card-head"><span class="m-badge" data-tone="warn">待回答</span><span class="m-card-title">需要你确认</span></div>
<fieldset style="margin-top:var(--et-space-3);border:0">
<legend style="display:flex;align-items:center;gap:var(--et-space-2);font-weight:600"><span class="m-badge" style="background:var(--et-surface-2);color:var(--et-fg-2)">口径</span>这份周报发给谁?</legend>
<div class="m-options">
<label class="m-option"><input type="radio" name="p-q1" checked /><span>部门内部<small>可以带具体数字与内部链接</small></span></label>
<label class="m-option"><input type="radio" name="p-q1" /><span>跨部门评审<small>隐去人名，数字保留到万元</small></span></label>
</div>
<div class="m-card-field"><input class="m-input" style="min-height:44px;padding:0 var(--et-space-3);border:1px solid var(--et-border);border-radius:var(--et-radius-sm);background:var(--et-surface-2)" placeholder="其他（可补充说明）" /></div>
</fieldset>
<p class="m-card-meta">287 秒后自动放行（模型会说明未获回答继续）</p>
<div class="m-actions"><button type="button" class="m-btn m-btn--ghost">跳过本轮</button><button type="button" class="m-btn m-btn--primary">提交回答</button></div>
</div></div>
<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '提问卡' }),
  })

  /* 09 侧栏抽屉 */
  screens.push({
    id: 'sidebar', label: '10 侧栏抽屉', group: '导航',
    html: frame(app({
      main: `${topbar({ title: '' })}${hero}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'open',
    }), { title: '侧栏抽屉' }),
  })

  /* 10 面板列表 */
  const panelSheet = `<div data-sheet="panels" class="m-sheet-layer"><div class="m-scrim" data-close="1" aria-hidden="true"></div>
<div class="m-sheet" role="dialog" aria-modal="true" aria-label="面板">
<div class="m-sheet-head"><h2>面板</h2>${iconBtn('关闭', ic('close', 22), 'data-go="home"')}</div>
<div class="m-sheet-body"><div class="m-panel-grid">
<button type="button" class="m-panel-tile" data-go="panel-base">${ic('gauge', 24)}<strong>基座面板</strong><small>服务清单、操作指引、记忆裁决</small></button>
<button type="button" class="m-panel-tile" data-go="workbench">${ic('kanban', 24)}<strong>工作台</strong><small>看板、信息流、日志、评测（仅 super）</small></button>
<button type="button" class="m-panel-tile" data-go="prompt-studio">${ic('prompt', 24)}<strong>提示词工坊</strong><small>提示词版本、对比、回滚</small></button>
<button type="button" class="m-panel-tile" data-go="trace">${ic('trace', 24)}<strong>循环轨迹</strong><small>一轮对话的事件账本</small></button>
<button type="button" class="m-panel-tile" data-go="usage-stats">${ic('chart', 24)}<strong>用量统计</strong><small>Token、缓存命中率、按模型分布</small></button>
<button type="button" class="m-panel-tile" data-go="knowledge">${ic('knowledge', 24)}<strong>知识库</strong><small>文档、提案审批、检索问答</small></button>
<button type="button" class="m-panel-tile" data-go="plugins-installed">${up('plugin', 24)}<strong>插件</strong><small>已安装、发现、我的插件</small></button>
</div></div></div></div>`
  screens.push({
    id: 'panels', label: '11 面板列表', group: '导航',
    html: frame(app({
      main: `${topbar({ title: '' })}${hero}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed', nav: 'panels', overlay: panelSheet,
    }), { title: '面板列表' }),
  })

  /* 11 基座面板 */
  screens.push({
    id: 'panel-base', label: '12 基座面板', group: '面板',
    html: frame(app({
      main: `${topbar({ title: '基座面板', back: true, backTo: 'home', right: false })}
<div class="m-thread" style="gap:var(--et-space-4)">
<div class="m-card"><div class="m-card-title-row"><h3>服务清单</h3>${chip('全部就绪')}</div>
<div class="m-step" style="border-top:0;padding-left:0"><span class="m-step-name">eterna-access</span><span class="m-step-state is-done">运行中</span></div>
<div class="m-step" style="padding-left:0"><span class="m-step-name">eterna-memory</span><span class="m-step-state is-done">运行中</span></div>
<div class="m-step" style="padding-left:0"><span class="m-step-name">eterna-knowledge</span><span class="m-step-state is-done">运行中</span></div>
<div class="m-step" style="padding-left:0"><span class="m-step-name">eterna-adviser</span><span class="m-step-state is-done">运行中</span></div>
</div>
<div class="m-card"><div class="m-card-title-row"><h3>操作指引</h3></div>
<p class="m-small">首屏点「流程启动」下的能力条，启动语会填进输入框，按实际情况补全后自己发送；高风险动作在输入卡上方出示决策卡。</p></div>
<div class="m-card"><div class="m-card-title-row"><h3>记忆裁决</h3><span class="m-meta">3 条待定</span></div>
<p class="m-small">候选记忆按域分组，逐条采纳或丢弃；裁决结果写回当前账号的记忆库。</p>
<div class="m-actions" style="margin-top:var(--et-space-3)"><button type="button" class="m-btn m-btn--secondary">稍后处理</button><button type="button" class="m-btn m-btn--primary">逐条审阅</button></div></div>
<div class="m-card"><div class="m-card-title-row"><h3>压缩 checkpoint</h3><span class="m-meta">最近 1 次</span></div>
<p class="m-small">上一轮对话在 18 条消息处压缩，摘要保留 6 个要点，原始消息仍可在历史里展开。</p></div>
</div>`,
      side: sidebar('基座面板'), sidebar: 'closed',
    }), { title: '基座面板' }),
  })

  /* 12/13 设置 */
  const SETTINGS_TABS = ['通用设置', '模型', 'Agent 预设', '账号', '用户管理', 'MCP 服务器', '消息与审批', '上下文压缩', '审批队列', '记忆', '更新记录', '流程启动条']
  const TAB_GO = { '通用设置': 'settings', '模型': 'settings-model', 'Agent 预设': 'settings-preset', '账号': 'settings-account', '用户管理': 'settings-users', 'MCP 服务器': 'settings-mcp', '消息与审批': 'settings-approvals', '上下文压缩': 'settings-compaction', '审批队列': 'settings-queue', '记忆': 'settings-memory', '更新记录': 'settings-updates', '流程启动条': 'settings-chips' }
  function settingsShell(activeTab, body) {
    const modal = `<div class="m-modal" role="dialog" aria-modal="true" aria-label="设置">
<div class="m-modal-head"><h2 class="m-display">设置</h2>${chip('打开配置文件')}${iconBtn('关闭设置', ic('close', 22), 'data-go="home"')}</div>
<div class="m-tabs" role="tablist" aria-label="设置分区">${SETTINGS_TABS.map((label) => `<button type="button" role="tab" class="m-tab" aria-selected="${label === activeTab}" data-go="${TAB_GO[label]}">${label}</button>`).join('')}</div>
<h2 class="m-section-title">${activeTab}</h2>
<div class="m-rows">${body}</div>
</div>`
    return app({
      main: `${topbar({ title: '' })}${hero}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed', nav: 'settings', overlay: modal,
    })
  }
  const row = (label, hint, control) => `<div class="m-row"><span class="m-row-label"><strong>${label}</strong>${hint === '' ? '' : `<small>${hint}</small>`}</span>${control}</div>`
  screens.push({
    id: 'settings', label: '13 设置 · 通用', group: '设置',
    html: frame(settingsShell('通用设置', [
      row('权限', '选择新会话的默认权限模式', `<span class="m-value">工作区内修改${ic('chevron-down', 18)}</span>`),
      row('语言', '', `<span class="m-value">中文${ic('chevron-down', 18)}</span>`),
      row('外观', '', '<span class="m-seg" role="group" aria-label="外观"><button type="button" aria-pressed="true">浅色</button><button type="button" aria-pressed="false">深色</button><button type="button" aria-pressed="false">跟随系统</button></span>'),
      row('字号大小', '仅影响会话内容的字号', `<span class="m-stepper"><button type="button" aria-label="减小字号">−</button><output>14</output><button type="button" aria-label="增大字号">+</button></span>`),
      row('工作步骤展示', '选择希望看到多少工具调用细节', `<span class="m-value">详细${ic('chevron-down', 18)}</span>`),
      row('工作步骤收起时机', '选择何时自动收起工作步骤', `<span class="m-value">回答结束后${ic('chevron-down', 18)}</span>`),
      row('收起后显示的回复', '工作步骤收起后，保留哪些助手回复', `<span class="m-value">全部回复${ic('chevron-down', 18)}</span>`),
      row('显示代码工作视图', '开启后，显示轨迹、本轮代码差异，可选择完整的 Agent 预设切换', '<button type="button" class="m-switch" role="switch" aria-checked="true" aria-label="显示代码工作视图"></button>'),
      row('网页链接默认打开方式', '对话中网页链接的打开位置', `<span class="m-value">应用内侧边栏${ic('chevron-down', 18)}</span>`),
    ].join('')), { title: '设置 · 通用' }),
  })

  screens.push({
    id: 'settings-account', label: '14 设置 · 账号', group: '设置',
    html: frame(settingsShell('账号', `
<div class="m-form-card"><div style="display:flex;align-items:center;gap:var(--et-space-4);margin-bottom:var(--et-space-5)">
<span class="m-avatar" style="width:56px;height:56px;font-size:var(--et-text-lead)">m</span>
<span><strong>mobile-baseline</strong><small class="m-small" style="display:block">管理员 · ID 1</small></span>
</div>
<h3>个人资料</h3>
<div class="m-field" style="margin-top:var(--et-space-3)"><label for="p-nick">昵称</label><div class="m-field-box"><input id="p-nick" value="mobile-baseline" /></div></div>
<div class="m-field-hint">资料类字段合并保存：改动任意一项后，底部按钮才可用。</div>
<div class="m-actions"><button type="button" class="m-btn m-btn--primary" disabled>保存更改</button></div>
</div>
<div class="m-form-card"><h3>修改密码</h3>
<div class="m-field" style="margin-top:var(--et-space-3)"><label for="p-oldpw">旧密码</label><div class="m-field-box"><input id="p-oldpw" type="password" placeholder="当前密码" />${iconBtn('切换密码可见性', ic('eye', 20))}</div></div>
<div class="m-field"><label for="p-newpw">新密码</label><div class="m-field-box"><input id="p-newpw" type="password" placeholder="至少 8 位" />${iconBtn('切换密码可见性', ic('eye', 20))}</div><span class="m-field-hint" role="alert">新密码至少 8 位，且不能与旧密码相同。</span></div>
<div class="m-field"><label for="p-newpw2">确认新密码</label><div class="m-field-box"><input id="p-newpw2" type="password" placeholder="再次输入新密码" /></div></div>
<div class="m-actions"><button type="button" class="m-btn m-btn--primary" disabled>修改密码</button></div>
<p class="m-small" style="margin-top:var(--et-space-3)">修改后该账号在所有设备上退出登录。</p>
</div>`), { title: '设置 · 账号' }),
  })

  /* 14 模型选择 */
  const modelSheet = `<div data-sheet="models" class="m-sheet-layer"><div class="m-scrim" data-close="1" aria-hidden="true"></div>
<div class="m-sheet" role="dialog" aria-modal="true" aria-label="选择模型">
<div class="m-sheet-head"><h2>选择模型</h2>${iconBtn('关闭', ic('close', 22), 'data-go="conversation"')}</div>
<div class="m-sheet-body">
<details class="m-provider" open><summary>${up('db', 20)}DeepSeek${ic('chevron-right', 18)}</summary>
<label class="m-model"><input type="radio" name="p-model" checked /><span>deepseek-v4</span><small>主力</small></label>
<label class="m-model"><input type="radio" name="p-model" /><span>deepseek-v4-flash</span><small>更快</small></label>
</details>
<details class="m-provider"><summary>${up('db', 20)}Base${ic('chevron-right', 18)}</summary>
<label class="m-model"><input type="radio" name="p-model" /><span>glm-5.4</span><small>长上下文</small></label>
</details>
<div class="m-reason"><span>思考强度</span><span class="m-seg" style="margin-left:auto"><button type="button" aria-pressed="false">浅</button><button type="button" aria-pressed="true">自动</button><button type="button" aria-pressed="false">深</button></span></div>
</div></div></div>`
  screens.push({
    id: 'model-sheet', label: '15 模型与思考强度', group: '设置',
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘' })}${threadHead}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed', overlay: modelSheet,
    }), { title: '模型选择' }),
  })

  /* 15 参谋 */
  screens.push({
    id: 'adviser-empty', label: '16 参谋（空态 + 回写条）', group: '面板',
    html: frame(app({
      main: `${topbar({ title: '' })}${hero}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed', nav: 'adviser', right: 'fullscreen',
      rightHtml: `<div class="m-rp-head">${iconBtn('收起右侧栏', ic('panel-right', 22), 'data-toggle="right"')}<span class="m-rp-title">参谋</span>${iconBtn('新建参谋', ic('plus', 22))}</div>
<div class="m-rp-tabs"><span class="m-rp-tab">${ic('comment', 16)}参谋${iconBtn('关闭', ic('close', 16))}</span>${iconBtn('新建参谋', ic('plus', 20))}</div>
<div class="m-empty"><span class="m-empty-icon">${ic('comment', 34)}</span>
<h2>会话旁边，多个参谋</h2>
<p>独立上下文的辅助对话：只读主会话与工作区，结论由你确认后送回主会话。</p>
<button type="button" class="m-btn m-btn--primary">新建参谋</button></div>
<div class="m-feedback"><h3>把结论送回主会话</h3>
<textarea placeholder="写下要让主会话看到的内容（可先在上面问参谋，再把要点搬过来）。"></textarea>
<div class="m-feedback-hints"><span>附言：不唤醒主会话，它下次发言时才会看到。</span><span>立即发送：主会话立刻自成一轮处理，会消耗一轮用量。</span></div>
<div class="m-actions" style="margin-top:var(--et-space-3)"><button type="button" class="m-btn m-btn--ghost">附言</button><button type="button" class="m-btn m-btn--primary">立即发送</button></div></div>`,
    }), { title: '参谋' }),
  })

  screens.push(...extraScreens(b, { composer, threadHead, sidebar, chip, settingsShell }))

  /* 平板 */
  screens.push({
    id: 'tablet-768', label: '17 平板竖屏 768 · 图标栏', group: '平板', width: 768, height: 1024,
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘' })}${threadHead}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed', navHidden: true,
    }), { title: '平板 768' }),
  })
  screens.push({
    id: 'tablet-834', label: '18 平板竖屏 834 · 右栏覆盖', group: '平板', width: 834, height: 1194,
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘', right: false })}${threadHead}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed', navHidden: true, right: 'fullscreen',
      rightHtml: `<div class="m-rp-head"><span class="m-rp-title">参谋</span>${iconBtn('收起右侧栏', ic('close', 22), 'data-toggle="right"')}${iconBtn('新建参谋', ic('plus', 22))}</div>
<div class="m-rp-tabs"><span class="m-rp-tab">${ic('comment', 16)}参谋${iconBtn('关闭', ic('close', 16))}</span></div>
<div class="m-rp-body">
<div class="m-msg-user" style="align-self:flex-start">这段成本拆分如果发给跨部门，哪些数字要隐掉？</div>
<div class="m-msg-agent"><p>按知识库《财务规范》第三条：跨部门材料保留到万元、隐去人名与工号。研发 184.2 万可以直接给，部门内部明细建议另存一版。</p>
<div class="m-sources">${chip('财务规范', { icon: 'knowledge', cls: 'is-soft' })}</div></div>
</div>
<div class="m-feedback"><h3>把结论送回主会话</h3>
<textarea placeholder="写下要让主会话看到的内容（可先在上面问参谋，再把要点搬过来）。">跨部门版：保留万元口径、隐去人名与工号。</textarea>
<div class="m-actions" style="margin-top:var(--et-space-3)"><button type="button" class="m-btn m-btn--ghost">附言</button><button type="button" class="m-btn m-btn--primary">立即发送</button></div></div>`,
    }), { title: '平板 834' }),
  })
  screens.push({
    id: 'tablet-1024', label: '19 平板横屏 1024 · 三栏', group: '平板', width: 1024, height: 768,
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘', right: false })}${threadHead}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'open', navHidden: true, right: 'track',
      rightHtml: `<div class="m-rp-head"><span class="m-rp-title">参谋</span>${iconBtn('收起右侧栏', ic('close', 22), 'data-toggle="right"')}</div>
<div class="m-rp-tabs"><span class="m-rp-tab">${ic('comment', 16)}参谋${iconBtn('关闭', ic('close', 16))}</span><span class="m-rp-tab">${ic('knowledge', 16)}文件</span></div>
<div class="m-rp-body"><p class="m-small">参谋会话与主会话并行，读得到主会话与工作区，只读不改。</p>
<div class="m-card"><p>「成本拆分.md 里的占比是按金额算的，不是按人头。发给跨部门时建议补一句口径。」</p>
<div class="m-actions"><button type="button" class="m-btn m-btn--ghost">忽略</button><button type="button" class="m-btn m-btn--primary">附言到主会话</button></div></div></div>
<div class="m-feedback"><h3>把结论送回主会话</h3><textarea placeholder="写下要让主会话看到的内容。"></textarea>
<div class="m-actions" style="margin-top:var(--et-space-3)"><button type="button" class="m-btn m-btn--ghost">附言</button><button type="button" class="m-btn m-btn--primary">立即发送</button></div></div>`,
    }), { title: '平板 1024' }),
  })
  screens.push({
    id: 'tablet-split', label: '20 平板分屏 678（<768 退化为手机形态）', group: '平板', width: 678, height: 1194,
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘' })}${threadHead}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '平板分屏 678' }),
  })

  /* 20-21 手机档两端 */
  screens.push({
    id: 'home-320', label: '21 小屏 320', group: '手机档', width: SMALL.width, height: SMALL.height,
    html: frame(app({
      main: `${topbar({ title: '' })}<div class="m-hero" style="gap:var(--et-space-4);padding:var(--et-space-3)"><h2 class="m-display m-hero-slogan" style="font-size:22px">${bolt(24)}方寸灵台，运筹万里</h2>
<div class="m-pickers"><button type="button" class="m-picker">${ic('folder', 18)}mobile-baseline${ic('chevron-down', 16)}</button><button type="button" class="m-picker">${ic('worker', 18)}标准模式${ic('chevron-down', 16)}</button></div></div>
<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '小屏 320' }),
  })
  screens.push({
    id: 'home-430', label: '22 大屏 430', group: '手机档', width: LARGE.width, height: LARGE.height,
    html: frame(app({
      main: `${topbar({ title: '' })}${hero}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '大屏 430' }),
  })

  /* 22 深色 */
  screens.push({
    id: 'dark-conversation', label: '23 深色 · 对话流', group: '深浅',
    html: frame(app({
      main: `${topbar({ title: '周报草稿：Q4 复盘' })}${threadTail}<div class="m-composer-wrap">${composer()}</div>`,
      side: sidebar(), sidebar: 'closed',
    }), { title: '深色对话', theme: 'dark' }),
  })

  return screens
}

/**
 * 画布场景(注入模板的 initDemo)。只输出对模板 API 的调用与数据;屏幕 HTML 经
 * JSON.stringify 传入,避免嵌套模板字符串。纵向位置一律 below()/maxY()。
 */
function canvasScene(b, list) {
  const data = JSON.stringify(list.map((s) => ({ id: s.id, label: s.label, group: s.group, w: s.width ?? 390, h: s.height ?? 844, html: s.html })))
  const swatches = JSON.stringify([
    ['画布', '#f4f2ec'], ['卡片', '#fbfaf6'], ['凹槽', '#efede5'], ['强调·黛青', '#2b6272'],
    ['墨玉', '#161917'], ['黛青·深色', '#7fb2bd'],
  ])
  const typeRows = JSON.stringify([
    ['标题 / 宋体', 32, 600, '#et-font-display'],
    ['分区 / 黑体', 17, 600, ''],
    ['正文 / 15px', 15, 400, ''],
    ['说明 / 12px', 12, 400, ''],
  ])
  return `    const SCREENS = ${data};

    /* ── Row 1:项目背景 ───────────────────────── */
    addSection(40, UI_STRINGS.sections.context);
    const r1Title = addTitle(100, 90, '恒灵 EternaAgent · 移动端', { fontSize: 56, fontWeight: 700 });
    const r1Desc = addText(100, below(r1Title, 14), UI_STRINGS.projectDescription, { fontSize: 16, maxWidth: 560 });
    const tagsY = below(r1Desc, 18);
    const tag1 = addTag(100, tagsY, UI_STRINGS.tags[0]);
    const tag2 = addTag(rightOf(tag1, 8), tagsY, UI_STRINGS.tags[1]);
    const tag3 = addTag(rightOf(tag2, 8), tagsY, UI_STRINGS.tags[2]);
    const tag4 = addTag(rightOf(tag3, 8), tagsY, UI_STRINGS.tags[3]);

    const cardsY = below(tag4, 26);
    const card1 = addContextCard(100, cardsY, 320, null, UI_STRINGS.contextCards.coreFeatures.title, '<ul>' + UI_STRINGS.contextCards.coreFeatures.items.map(function (x) { return '<li>' + x + '</li>' }).join('') + '</ul>');
    const card2 = addContextCard(444, cardsY, 320, null, UI_STRINGS.contextCards.techHighlights.title, '<ul>' + UI_STRINGS.contextCards.techHighlights.items.map(function (x) { return '<li>' + x + '</li>' }).join('') + '</ul>');
    const card3 = addContextCard(788, cardsY, 320, null, UI_STRINGS.contextCards.deliveryStandards.title, '<ul>' + UI_STRINGS.contextCards.deliveryStandards.items.map(function (x) { return '<li>' + x + '</li>' }).join('') + '</ul>');

    const notesY = maxY([card1, card2, card3], 26);
    const note1 = addNote(100, notesY, UI_STRINGS.notes.designPhilosophy.tag, UI_STRINGS.notes.designPhilosophy.body);
    const note2 = addNote(rightOf(note1, 20), notesY, UI_STRINGS.notes.remark.tag, UI_STRINGS.notes.remark.body);
    const flow = addDiagram(788, notesY, 460, 230, [
      '<div style="display:flex;flex-direction:column;gap:12px;height:100%;justify-content:center;font-size:13px;color:var(--text-secondary)">',
      '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><span style="padding:4px 10px;border:1px solid var(--accent);color:var(--accent);border-radius:999px">登录</span><span>→</span><span style="padding:4px 10px;border-radius:999px;background:var(--surface-raised)">新会话首屏</span><span>→</span><span style="padding:4px 10px;border-radius:999px;background:var(--surface-raised)">对话流</span></div>',
      '<div style="display:flex;gap:16px;align-items:center;padding-left:44px;color:var(--text-tertiary)"><span>↳ 审批 / 提问卡</span><span>↳ 输入卡展开</span><span>↳ 参谋回写</span></div>',
      '<div style="display:flex;gap:10px;align-items:center"><span style="padding:4px 10px;border-radius:999px;background:var(--surface-raised)">底部导航</span><span>→</span><span style="color:var(--text-tertiary)">会话 / 面板 / 参谋 / 设置</span></div>',
      '<div style="display:flex;gap:10px;align-items:center"><span style="padding:4px 10px;border-radius:999px;background:var(--surface-raised)">平板</span><span>→</span><span style="color:var(--text-tertiary)">768 图标栏 · 834 侧栏+右栏 · 1024 三栏</span></div>',
      '</div>'].join(''));

    /* ── Row 2:设计系统 ───────────────────────── */
    const r2Start = maxY([card1, card2, card3, note1, note2, flow], 90);
    addSection(r2Start, UI_STRINGS.sections.designSystem);
    const dsY = r2Start + 64;
    const swatchData = ${swatches};
    const colorCard = addDesignSystemCard(100, dsY, 520, null, 'color', {
      title: UI_STRINGS.designSystemCards.colorTitle,
      html: '<div class="color-swatch-group" style="flex-wrap:wrap;gap:18px;">' + swatchData.map(function (pair) {
        return '<div class="swatch-item"><div class="swatch-circle" style="background:' + pair[1] + ';border:1px solid var(--border)"></div><div class="swatch-name">' + pair[0] + '</div><div class="swatch-hex">' + pair[1] + '</div></div>';
      }).join('') + '</div>'
    });
    const typeData = ${typeRows};
    const typeTexts = [UI_STRINGS.typeSamples.heading, UI_STRINGS.typeSamples.subheading, UI_STRINGS.typeSamples.bodyText, UI_STRINGS.typeSamples.caption];
    const typeCard = addDesignSystemCard(648, dsY, 440, null, 'typography', {
      title: UI_STRINGS.designSystemCards.typographyTitle,
      html: '<div class="type-sample-group">' + typeData.map(function (row, index) {
        var family = row[3] === '#et-font-display' ? "font-family:'Songti SC','Noto Serif CJK SC',serif;letter-spacing:-.02em;" : 'line-height:1.6;';
        return '<div class="type-sample-row"><span class="type-sample-meta">' + row[0] + '<br>' + row[1] + 'px</span><span class="type-sample-text" style="font-size:' + row[1] + 'px;font-weight:' + row[2] + ';' + family + '">' + typeTexts[index] + '</span></div>';
      }).join('') + '</div>'
    });
    const compCard = addDesignSystemCard(1116, dsY, 340, null, 'components', {
      title: UI_STRINGS.designSystemCards.componentsTitle,
      html: [
        '<div style="display:flex;flex-direction:column;gap:12px">',
        '<button style="min-height:44px;padding:0 20px;border-radius:16px;border:none;background:var(--et-accent-fill);color:var(--et-accent-on);font:inherit;font-size:15px;font-weight:500;cursor:pointer">' + UI_STRINGS.designSystemCards.componentSamples.primary + '</button>',
        '<button style="min-height:44px;padding:0 20px;border-radius:16px;border:1px solid var(--border-hover);background:transparent;color:var(--text);font:inherit;font-size:15px;cursor:pointer">' + UI_STRINGS.designSystemCards.componentSamples.secondary + '</button>',
        '<div style="min-height:44px;display:flex;align-items:center;padding:0 12px;border-radius:12px;border:1px solid var(--border);background:var(--bg-subtle);font-size:15px;color:var(--text-tertiary)">' + UI_STRINGS.designSystemCards.componentSamples.inputPlaceholder + '</div>',
        '<div style="display:flex;flex-wrap:wrap;gap:8px"><span style="display:inline-flex;align-items:center;min-height:32px;padding:0 12px;border-radius:999px;background:var(--accent-dim);color:var(--accent);font-size:12px">流程启动</span><span style="display:inline-flex;align-items:center;min-height:32px;padding:0 12px;border-radius:999px;border:1px solid var(--border-hover);color:var(--text-secondary);font-size:12px">徽标</span></div>',
        '<p style="font-size:12px;line-height:1.7;color:var(--text-tertiary);margin:0">触控目标不小于 44×44；悬停态只在支持悬停的设备生效；输入字号不低于 16px（iOS 聚焦不放大）。</p>',
        '</div>'].join('')
    });

    /* ── Row 3:屏幕设计稿 ─────────────────────── */
    const r3Start = maxY([colorCard, typeCard, compCard], 90);
    addSection(r3Start, UI_STRINGS.sections.deliverables);
    const phones = SCREENS.filter(function (s) { return s.group !== '平板' });
    const tablets = SCREENS.filter(function (s) { return s.group === '平板' });
    var pageY = r3Start + 60;
    var slotW = 436;
    var gapX = 34;
    for (var i = 0; i < phones.length; i += 4) {
      var rowScreens = phones.slice(i, i + 4);
      var rowPages = rowScreens.map(function (s, k) { return addPage(100 + k * (slotW + gapX), pageY, s.w, s.h, s.label, s.html); });
      pageY = maxY(rowPages, 64);
    }
    var tabletY = pageY + 20;
    for (var j = 0; j < tablets.length; j += 2) {
      var tRow = tablets.slice(j, j + 2);
      var tPages = tRow.map(function (s, k) { return addPage(100 + k * 1160, tabletY, s.w, s.h, s.label, s.html); });
      tabletY = maxY(tPages, 64);
    }`
}

const vars = { protoStart: 'home' }
export { build, canvasScene, vars }
