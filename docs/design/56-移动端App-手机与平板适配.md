# 56 · 移动端 App：手机与平板适配（功能设计定稿）

> 状态：**待 G2 评审**（定稿后即阶段 3 的开发规格）。
> 原型：`原型/恒灵EternaAgent移动端-可交互原型.html`（46 屏，交互可点）、
> `原型/恒灵EternaAgent移动端-无限画布.html`（三层画布）。两份由 `原型/mobile-src/build.mjs`
> 从同一份屏幕定义生成；令牌机械注入自 `packages/ui/src/tokens.ts`，图标取自
> `@eterna/ui/icon-data`。
> 基线实测：`docs/dev/mobile-baseline-2026-11-25.md`（13 台设备触屏仿真 + 真启动实例）。

## 0. G1 已拍板（2026-11-30）

| 决策 | 结论 |
| --- | --- |
| 移动形态 | **上游骨架 + 自研底部导航**（会话 / 面板 / 参谋 / 设置），不替换上游布局插件 |
| 边界处置 | **自研 13 个插件面 1:1 照稿实现**；上游壳面按可达性分级实现，偏差逐条列出（§7） |
| 分发 | **内部分发**（不经商店）：原生壳内置服务器地址，无审核材料负担 |

## 1. 设备形态与判定

判定依据直接用上游帧状态属性，不另写媒体查询——与上游判定永远一致：

| 形态 | 判定 | 布局 |
| --- | --- | --- |
| 手机 | `[data-sidebar-drawer]` 存在（帧宽 <768） | 会话全屏；左栏抽屉；右栏 / 全局面板全屏；底部导航 |
| 平板竖屏 / 分屏大半 | 768–1023 | 左栏图标栏（56）；右栏推开或覆盖；无底部导航 |
| 平板横屏 / 桌面 | ≥1024 | 三栏（上游默认） |

- **手机档内不新增断点**：320–430 用流式（`clamp` / `auto-fit` / `safe center` / `dvh`）。
- 自研面维持唯一断点集 1100 / 760 / 640（v4 §5）；面板内改用**容器查询**（§8.2）。
- 平板分屏 678 宽 <768，**如实退化为手机形态**（原型屏 20 已按此呈现）。

## 2. 信息架构与交互规格

### 2.1 底部导航（新，挂 `shell.bottom` 席位——运行时实测空闲）

| 项 | 规格 |
| --- | --- |
| 四项 | 会话（回上游会话面板）/ 面板（开面板抽屉）/ 参谋（开右栏参谋 tab）/ 设置（开设置弹窗） |
| 显示条件 | 仅 `[data-sidebar-drawer]` 帧显示；由 `.m-app` 容器查询控制，与上游一致 |
| 命中区 | 整项 ≥52px 高；图标 22；标签 12px（`--et-text-meta`） |
| 选中态 | `--et-accent` 字色 + 图标；`aria-current="page"` |
| 安全区 | `padding-bottom: env(safe-area-inset-bottom)`；home indicator 区域由系统绘制 |

### 2.2 抽屉与覆盖层的统一规则

1. **点导航即关抽屉再切换**（本次交互走查发现的缺口）：底部导航与顶栏开关在抽屉 /
   sheet / 全屏右栏打开时仍可点，运行时先关闭最上层再执行目标动作。原型当前是
   「先点遮罩关闭」，阶段 3 实现按本条收口。
2. 左栏抽屉沿用上游：`[data-sidebar-opener]` 开、遮罩点按关、Esc 关、导航后自动收。
3. 右栏 <768 自动全屏（上游既有行为），关闭走 `[data-sidebar-right-toggle]`。
4. 决策卡（审批 / 提问）保持会话作用域：贴输入卡顶边向上浮出，窄屏一次 1 张 +
   切换条（v4 §4.4，`@eterna/ui/decision-layer` 既有实现直接复用）。

### 2.3 返回语义（Android 返回键 / iOS 边缘滑动的处理顺序）

关闭顺序从上到下取第一个命中的层：sheet（面板 / 模型）→ 设置弹窗 → 全屏右栏 →
左栏抽屉 → 会话内浮层（模型菜单 / @ 候选）→ 无则交给系统（退出 App 前的默认行为）。
由 `@eterna/mobile` 的返回仲裁器统一实现，Capacitor 桥接注册。

## 3. 适配规格

| 项 | 规格 | 依据 |
| --- | --- | --- |
| viewport | `tapIndex` 改写为 `width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content` + `theme-color`（深浅各一） | 上游无 viewport-fit（实测缺失） |
| 安全区 | 顶栏 `padding-top: max(12px, env(safe-area-inset-top))`；底部导航 / composer `padding-bottom: env(safe-area-inset-bottom)`；横屏注意左右 inset | 上游明确不做（README） |
| 软键盘 | `interactive-widget=resizes-content`（Android Chrome）+ `visualViewport` 监听：键盘弹起时隐藏底部导航、composer 贴键盘顶；iOS 键盘遮挡需真机复验 | 上游零处理（实测） |
| 触控目标 | 交互命中区 ≥44×44（WCAG 2.5.5 AAA / iOS HIG）；图标按钮 44 圆形命中区，视觉图标 20–22 | 基线实测手机首屏 9/10 小于 44 |
| 输入字号 | 粗指针下输入框 ≥16px（防 iOS 聚焦自动放大）；上游输入卡已 16px，自研面 15px 需提 | 上游 `InputBar.module.css:88` 先例 |
| `:hover` 门控 | 全部悬停态包 `@media (hover:hover) and (pointer:fine)`；触屏下用 `:active` 反馈（120ms 透明度） | 本仓约 100 处未门控（实测） |
| 点按高亮 | `-webkit-tap-highlight-color: transparent` + 自绘 `:active` | 上游无 |
| 动效 | 抽屉 / sheet 用 `--et-motion-enter` 380ms `--et-ease`；`prefers-reduced-motion` 下位移改透明度 120ms | v4 令牌 |
| 缩放 | 不禁用用户缩放（可访问性）；布局在 200% 缩放下不破 | — |

## 4. 功能对等矩阵（验收主表）

> 「手机入口」与「平板形态」列即实现验收口径：逐行在手机（390 / 320）与平板（834 / 1024）
> 仿真下走通并截图留证。S = 阶段 3 实现，U = 上游自带无需改动，D = 文档偏差（§7）。

| # | Web 功能面 | 手机入口 | 平板形态 | 级别 | 验收项 |
| --- | --- | --- | --- | --- | --- |
| 1 | 登录 / 登出 | 同页单列（品牌区 + 登录卡） | 弹窗 786px 居中 | U+1:1 | 双 cookie 链路通；label 关联 input（修真实页缺陷） |
| 2 | 版本更新介绍 | 全屏页，底部三按钮（44 高） | 居中弹窗 | U+1:1 | 首访弹出；「以后再看」不再弹 |
| 3 | 会话列表 / 工作区切换 | 左栏抽屉 | 图标栏 56 / 展开栏 280 | U | 抽屉真实触控开合；导航后自动收 |
| 4 | 新会话（Hero） | 全屏 hero + 双选择器 + 输入卡 | hero 居中 + 输入卡 | U+样式 | 选择器 44 高；slogan 在 320 不裁切 |
| 5 | 对话流（Markdown / 步骤 / 加载更早） | 全屏滚动；步骤卡折叠态默认 | 中栏 + 12% 左右留白 | U+样式 | 代码块横滚；无整页溢出 |
| 6 | Composer 输入卡 | 底部固定卡（dock + 输入 + 工具行） | 同（限宽 720） | U+样式 | 工具行换行不溢出；发送 44 |
| 7 | 附件上传 | 输入卡「附件」→ 系统选图 / 拍照 | 同 | U | 原生选择器出图；`capture` 属性由壳层加 |
| 8 | 审批卡 | 输入卡上方浮层，倒计时条 | 同（宽 `min(680,100%)`） | U+1:1 | 44 按钮；倒计时可读；两按钮 |
| 9 | 提问卡 | 同上 + 选项卡 + 自由文本 | 同 | U+1:1 | 单选 / 多选 / 跳过 / 提交 |
| 10 | 候选卡 chip | 用户消息内 chip（委派候选） | 同 | U+1:1 | 文案与北京时间取真实 locale |
| 11 | 模型与思考强度选择 | 底部 sheet（供应商 → 模型 + 思考三档） | 弹层菜单 | U+1:1 | 二级抽屉数据同源 |
| 12 | 斜杠命令 / @ 候选 | 键盘上方候选列表 | 同 | U | 键盘弹起时列表贴键盘顶 |
| 13 | 流程启动条 | 输入卡上方 chips（横滚） | 同（全部可见） | U+1:1 | chips 44 高；横滚有渐隐提示 |
| 14 | 设置弹窗 12 分区 | 全屏 modal + 横滚页签（44 高，渐隐提示） | 居中弹窗 786 + 左侧竖排导航 | U+样式 | 12 分区全部可达（基线 390 首屏仅 3-4 个可见→滑动可达） |
| 15 | 设置·通用 | 行列表（行高 ≥64） | 双列网格 | U+样式 | 开关 / 步进器 / 分段控件 44 |
| 16 | 设置·模型 | 供应商卡列表 + 测试 / 编辑 / 删除 | 双列 | 1:1 | 添加提供商；llm-doctor 诊断卡内嵌 |
| 17 | 设置·Agent 预设 | 预设卡列表（内置 / 自定义分组） | 双列 | 1:1 | 新任务默认标识可见 |
| 18 | 设置·账号 | 资料卡 + 密码卡（独立，铁律） | 双列 | 1:1 | 合并保存脏检查；两击确认不用于保存 |
| 19 | 设置·用户管理 | 添加表单 + 用户行（删除两击确认） | 双列 | 1:1 | 角色三档；确认删除二次点击 |
| 20 | 设置·MCP 服务器 | 全局 / 管理员目录页签 + 卡 | 同 | 1:1 | 打开全局设置跳转 |
| 21 | 设置·消息与审批 | 列表（空态「暂无消息」） | 同 | 1:1 | 空态完整 |
| 22 | 设置·上下文压缩 | 运行状态卡 + 策略表单（radio + slider） | 双列 | 1:1 | slider 可拖；阈值 radio |
| 23 | 设置·审批队列 | 空态（管理员） | 同 | 1:1 | 「暂无待审批请求」 |
| 24 | 设置·记忆 | 运行状态 + 写入策略（开关 / radio / 禁用项） | 双列 | 1:1 | 保存策略禁用态（策略未改动） |
| 25 | 设置·更新记录 | 版本行 + 查看（未读点） | 同 | 1:1 | 跳版本介绍页 |
| 26 | 设置·流程启动条 | 开关 + 新增 / 导入 / 清空 + 保存 | 同 | 1:1 | 空态文案与真实一致 |
| 27 | 账户菜单 | 抽屉底部账户条 → 上拉菜单 | 抽屉常驻 | U+1:1 | 使用统计 / 语言 / 主题 / 断开 |
| 28 | 基座面板 | 全屏面板（服务清单 / 指引 / 记忆裁决 / checkpoint） | 中栏 | 1:1 | 四卡布局；裁决两按钮 |
| 29 | 工作台（仅 super） | Attention 横幅 + 四列横滚看板 | 三栏（侧栏 + 看板 + 详情） | 1:1 | 「等人/进行中/排队/空闲」四列；横幅三动作 |
| 30 | 知识库 | 页签横滚 + 检索卡 + 文档列表 | 中栏 + 右详情 | 1:1 | 检索 / 待审提案 / 空态 |
| 31 | 提示词工坊（admin） | 统计 + 搜索 + 层级 chips + 条目卡 | 三栏 | 1:1 | 条目徽标（可编辑 / 升级可能覆盖） |
| 32 | 循环轨迹 | 说明 + 管线 + 会话卡 | 中栏 | 1:1 | 数字 tabular；空态 0 值卡 |
| 33 | 用量统计 | 三卡 + 按模型分布条 | 四卡双列 | 1:1 | 空态「还没有会话用量数据」 |
| 34 | 右栏·文件 | 全屏文件列表（面包屑 + 行） | 推开式右栏 | U+样式 | 行 48；预览跳转 |
| 35 | 右栏·文档预览 | 全屏预览（md / 图片 / pdf 分渲染器） | 推开式右栏 | U+样式 | 返回文件页；复制 / 用应用打开 |
| 36 | 右栏·终端 | 全屏终端（等宽 + 光标） | 推开式右栏 | U+样式 | 九动作集；审批链不变 |
| 37 | 参谋（空态 / 会话 / 回写条） | 全屏右栏 tab；回写条常驻底部 | 三栏之一 | 1:1 | 附言 / 立即发送两击确认（3s 退回） |
| 38 | 定时任务 | 列表 + 删除两击确认 | 中栏 | U+样式 | 频率 / 下次运行真实文案 |
| 39 | 插件·已安装 | 页签 + 内置插件配置行 | 中栏 | U+1:1 | 刷新 / 添加；启停开关 44 |
| 40 | 插件·发现（市场） | 搜索 + 卡 + 安装（admin 门） | 中栏 | U+1:1 | 安装走四前缀 admit 面 |
| 41 | 插件·我的 / 恒灵 | 页签内嵌（access plugins.tab） | 中栏 | 1:1 | 个人插件安装 / 启停 |
| 42 | 通知（Toast） | 顶部中央 1500（`env(safe-area-inset-top)` 让位） | 同 | U+样式 | 4s 自散；动作 6s |
| 43 | 会话搜索 / 导入 | 抽屉搜索钮 + 导入钮 | 同 | U | 键盘顶对齐 |
| 44 | 子代理 / Agent 团队 | 会话头谱系 + 子代理 tab | 中栏 | U | 只读 composer 保持 |
| 45 | 离线与重连 | 顶部 danger 横幅 + 自动重连提示 | 同 | D | 按上游指数退避行为呈现（500ms→10s） |
| 46 | 键盘弹起态 | 导航让位、输入卡贴键盘、候选贴键盘 | n/a | D | 真机复验（仿真无法弹真键盘） |

矩阵行 1–46 与原型 46 屏一一对应（原型屏 id 见 `原型/mobile-src/*.js`）。

## 5. 逐屏验收表

逐屏截图与断言由 `原型/mobile-src` 生成器 + 渲染审计脚本（audit-page 注入式审计）承担，
验收口径：

1. 注入式审计 mustFix = 0（文本碰撞 / 对比度 / 小字 / 越界 / 裁切）；
2. `design-lint` 对设计系统文件 0 违规；
3. 交互走查（登录→面板→工作台→知识库→工坊→设置→右栏→模型→抽屉）全步通过；
4. 每屏深浅两套截图（生成器 `data-eterna-theme` 切换）；
5. 手机 320 / 390 / 430 与平板 768 / 834 / 1024 无横向溢出。

当前状态：46 屏 mustFix 全 0、lint 0 违规、交互 20/20、控制台 0 错误、全屏无溢出。

## 6. 上游面可达性分级

| 级别 | 含义 | 本稿涉及 |
| --- | --- | --- |
| 令牌可达 | 改 `--dsw-*` / `--et-*` 映射即生效 | 全部配色、圆角、阴影 |
| 属性选择器可达 | 稳定 `data-*` 锚 + `!important`（先例：设置弹窗 880×720） | 设置弹窗尺寸、抽屉 / 右栏宽度感知、composer 内距 |
| 需补 JS 行为 | 上游无此行为，插件层自挂监听 | 安全区变量、键盘让位、返回仲裁、导航关抽屉、44 命中区扩large |
| 不可达（接受偏差） | 上游 TS 常量或哈希结构，插件层改不了 | 见 §7 |
| 替换上游插件 | 禁止（铁律：功能一律走扩展点） | 无 |

### §7 不可达点清单（G2 待决——每条给替代方案）

| # | 上游事实 | 影响 | 替代方案（建议） | 决定 |
| --- | --- | --- | --- | --- |
| 1 | 抽屉阈值 768 / 自动折叠 1024 是上游 `columns.ts` 常量 | iPad 分屏 678 宽退化为手机形态 | 接受（产品语义正确：678 宽本就该单列） | ☐ |
| 2 | 左栏抽屉宽 `min(sidebar, viewport−48)` 内联样式 | 抽屉最大 342（390 宽） | 接受（与上游一致） | ☐ |
| 3 | 右栏 <768 判定 `autoFullscreen = viewportWidth < 768` 硬编码 | 平板竖屏 768–1023 右栏不自动全屏，走推开 | 接受（平板竖屏推开可用） | ☐ |
| 4 | 中栏 `CENTER_MIN=400` 仅右栏占道时生效 | 834 竖屏「图标栏 + 推开右栏」时中栏 478 | 接受（上游几何自洽） | ☐ |
| 5 | 上游触控目标 28px 图标钮（开侧栏 / 开右栏 / composer 工具行） | 不达 44 | `data-*` 锚 + CSS 扩大命中区（transparent border/padding），不改上游 DOM | ☐ |
| 6 | 上游抽屉内面板行 32px 高 | 行密度低于 44 | 同上，扩命中区 | ☐ |
| 7 | 快捷键提示（⌥⌘N 等）在触屏仍显示 | 手机显示无意义 | `[data-sidebar-drawer]` 下 CSS 隐藏 kbd 提示 | ☐ |
| 8 | 上游 composer 聚焦行为由 `isMobileDevice()` UA 判定；iPad 桌面 UA 不会走「不自动聚焦」 | iPad 上点开会话可能自动弹键盘 | 接受（iPad 键盘可折叠，影响小） | ☐ |
| 9 | 会话历史「加载更早」按钮位于流顶，滚动加载分页 30 条 | 手机可达（点击） | 无需处理 | ☐ |

## 8. 规范修订提案（随本稿提交 v4 规范补丁）

1. **760/768 错位**：自研断点 760 与上游抽屉阈值 768、gutter 分档 768 存在 8px 错位带
   （760–767 布局宽档但 gutter 窄档）。提案：自研断点 760 → 768，`1100/768/640` 为新唯一集；
   v4 §5.1 同步改写。
2. **容器查询为面板一等公民**：面板 / 工坊 / 知识库等挂 `main` 或右栏窄列的面，内部降级
   一律用容器查询（先例 `packages/panel`），视口断点只用于页面级。本次 iPad 834 工坊被裁
   137px 即反例实证。
3. **越阶断点清理**：access 860、panel 900/680 归并到 768/640（lint 加 860/680/900 黑名单）。
4. **`:hover` 门控入 lint**：未门控 `:hover` 即红（现约 100 处，随阶段 3 修）。
5. **触控目标入审计**：`mobile-baseline` 的 44px 探针并入 `ui-narrow-audit`，新增
   `--widths 390 --device phone` 预设。
6. **新增令牌**：`--et-safe-top/bottom`（安全区）、`--et-tap-min: 44px` 入 `tokens.ts`
   SHARED；深浅共用。
7. **adviser 令牌注入修复**：`packages/adviser/src/client/styles.ts` `injectDesignTokens()`
   补 `bridge:true`（现状会把共享令牌节点整层顶掉，装载顺序依赖未设防）。

## 9. 既有缺陷（随阶段 3 一并修，基线已实证）

| 缺陷 | 位置 | 表现 | 修法 |
| --- | --- | --- | --- |
| 落座兜底误触发 | `packages/access/src/pages.ts` BADGE_SCRIPT | 新会话首屏 1.2/3.5/7s 程序化点击（收起用户抽屉）+ 9s 整页 reload；桌面手机同样触发 | 判定改挂 composer 实际可用态（有编辑器且未 inert），或 rc.5 下直接移除（上游已自建落座链路）；保留 sessionStorage 防循环旗标语义 |
| `selectMainPanel` 不存在 | access index.tsx:394、memory index.tsx:173、compaction index.tsx:469 | 点「使用统计」/「跳转基座面板」/「查看详情」抛 TypeError，13 台设备复现 | 改 `ctx.layout.selectPanel(...)`（rc.5 ILayout 真名）；假 ctx 测试同步换 |
| adviser 令牌注入 | `packages/adviser/src/client/styles.ts:286` | 装载顺序不利时暖玉桥接整层丢失 | §8.7 |
| 登录页 label 未关联 | `packages/access/src/pages.ts:195` | 读屏读不出字段名 | label 加 `for` |

## 10. 阶段 3 实施映射（G2 后动工）

- **新包 `packages/mobile`（`@eterna/mobile`）**：照 adviser 结构登记（挂载行 / profile /
  verify 脚本 / 启停登记）。Host 半边：`tapIndex` viewport + theme-color；浏览器半边：
  环境探测（`[data-sidebar-drawer]` MutationObserver + ResizeObserver → `data-eterna-device`
  与安全区变量）、底部导航（`shell.bottom`）、返回仲裁器、键盘让位、Capacitor 桥。
- **公共触控规则**收敛 `packages/ui/components-css.ts`（44 命中区、`:hover` 门控、16px 输入）。
- **13 个自研包逐屏对齐**（§4 矩阵级别为 1:1 的行）+ 缺陷四修（§9）+ 规范修订（§8）。
- **门禁**：`mobile-baseline` 并入 CI 证据链（视口矩阵 + 44 探针 + 溢出断言）。
- **原生壳 `apps/mobile`（Capacitor，内部分发）**：内置服务器地址、品牌图标 / 启动图、
  状态栏与键盘配置、文件选择与相机、返回键桥接。需本机装 Xcode + Android Studio 后验收。

## 11. 阶段 4 实施记录（原生壳，2026-11-30）

`apps/mobile`（`@eterna/app-mobile`）**刻意不加入 pnpm workspace**：Capacitor 的 iOS 侧
用 SPM 引用 `node_modules` 里的本地包（相对路径），Android 侧 Gradle 需要真实目录，pnpm
的符号链接布局会让两套原生构建系统解析错乱。该目录用独立 npm 与 `package-lock.json`。

**形态 = WebView 直接加载产品源**（`server.url`），不打包 Web 客户端。这是「功能完全
一致」的唯一实现路径：产品是同一套 Web 客户端（约 50 个上游 UI 插件 + 13 个自研插件面），
原生重写承载不了；打包进壳则服务端每次升级、插件每次装卸都要重发 App。同源加载让 Cookie
是第一方上下文，WebSocket 与鉴权链路零改造（服务端没有 CORS，跨域方案不成立）。

构建实测（2026-11-30，macOS 27.2 / Xcode 27.2 / JDK 21 / Android SDK 36）：

| 平台 | 产物 | 结果 |
| --- | --- | --- |
| Android | `app-debug.apk` 4.5 MB | ✅ BUILD SUCCESSFUL |
| iOS | `App.app` 5.6 MB（arm64 + x86_64） | ✅ BUILD SUCCEEDED |
| 模拟器启动（iOS 18 Pro / Android medium_phone） | v4 登录页完整渲染 | ✅ 见下方网络说明 |

**本机三个工具链坑（已在 `apps/mobile/README.md` 与脚本注释中记录处置）**：

1. Android Studio 自带 JBR 是 JDK 25（class file 69），Gradle 8.14.3 的 Groovy 不支持
   → 用 Temurin JDK 21。另：`~/.gradle` 目录不存在时 Gradle wrapper 锁文件会抛
   `IOException: Operation not supported`（报错信息误导，实际是父目录缺失）。
2. SwiftPM 下载 Capacitor 的两个 `binaryTarget`（`Capacitor.xcframework.zip` /
   `Cordova.xcframework.zip`，托管 GitHub Releases）**永久挂起**：无网络活动、0% CPU，
   `xcodebuild` 表现为卡在 `Resolve Package Graph`。同一 URL 用 curl 数秒完成，是本机
   SwiftPM/URLSession 对该重定向链的兼容问题。
   处置 `scripts/spm-mirror.mjs`：curl 预下载（按上游 `Package.swift` 的 checksum 自检）→
   回环 HTTP 服务 → 用 SwiftPM 官方 `SWIFTPM_MIRROR_CONFIG` 只重定向这两个 releases 直链。
   checksum 仍由 SwiftPM 校验，内容无法替换；不修改任何被跟踪文件。
3. `android.webContentsDebuggingEnabled` 刻意不写：Capacitor 缺省值是 `isDebug`
   （`CapConfig.java:286`），显式 `false` 会把 debug 包的远程调试也关掉。

**网络边界（实测结论，非缺陷）**：Android 模拟器的 WebView TLS 栈访问生产源
`https://eternity-electricity.cn:3210` 报 `ERR_CONNECTION_RESET`，同机 curl 也出现
`TLS unexpected eof`。逐层取证把范围钉死在本机网络环境：

| 探测 | 结果 |
| --- | --- |
| 服务器 IPv4 明文 HTTP（宿主 `curl -4` ×5） | 全部 `302 → /login`，TLS 13ms |
| 服务器 IPv4 TLS（`openssl s_client`，1.2/1.3、ALPN h2） | 握手成功，证书链到 `Certum Trusted Network CA`，`Verify return code: 0` |
| 服务器 IPv6 明文 HTTP（TLS 与明文都试） | TCP `nc -z` 可连，但**任何字节都无响应**（EOF） |
| 真实 Chrome（playwright，默认双栈） | `ERR_CONNECTION_CLOSED` |
| 真实 Chrome（`--host-resolver-rules` 强制 IPv4） | **200**，落到 `/login` |
| 本机 IPv6 访问 `www.baidu.com` | 200（本机 IPv6 本身能用） |
| 模拟器（仅 link-local `fe80::`，无全局 IPv6） | 明文 HTTP 到 3210 得到 nginx `400`（TCP 通） |
| 模拟器 TLS 到任意站点（含 `www.baidu.com:443`） | 全部无响应 |
| 宿主路由表 | `128.0/1 → 198.18.0.1 (utun7)`、`default → utun4` = clash TUN 接管全流量 |

结论：**服务器侧没有问题**，故障在本机 clash TUN 代理链路——它接管了模拟器 NAT 出网流量，
且该域名的 IPv6 路径在代理后不转发数据。把包改为指向本地实例（`http://10.0.2.2:3237`，
`ETERNA_APP_ALLOW_CLEARTEXT=1` 仅联调）后**登录页 v4 完整渲染**（宣纸底、`恒灵` 母题、
登录卡、品牌三行），证明壳、WebView、安全区与状态栏配置全部正常。

**真机验收时需确认生产源在该网络下可达**；若用户终端也在同一代理环境，需为
`eternity-electricity.cn` 配置直连或走 IPv4。

### 11.1 Android 正式签名与 release 包（2026-11-30 补齐）

可分发产物与联调产物是**两个不同的包**，差别只在内嵌 `capacitor.config.json` 的一行
`server.url`，肉眼与文件大小都看不出。为此加了两道闸：

- `scripts/check-config.mjs --release`：禁止明文、禁止回环与模拟器专用地址
  （`localhost` / `127.0.0.1` / `10.0.2.2` / `10.0.3.2` / `*.local`）、禁止非 https。
  反向测试 5 条全部拦下（10.0.2.2 明文、公网明文、localhost、`nas.local`、debug 下公网明文），
  正向 2 条放行（生产 https、debug 下模拟器明文）。
- `android/app/build.gradle`：release 变体接 `.secrets/eterna-android-signing/` 的密钥。
  主仓库根由 `git rev-parse --git-common-dir` 推导，所以在任何 worktree 里构建都能找到
  （本工程常驻 `agent-basis-mobile` worktree，`.secrets/` 只在主工作树）。口令经**文件**
  传给 Gradle，不进命令行，因此不出现在进程列表。缺密钥时 release 退回无签名，CI 不受影响。

签名密钥：RSA 4096 / PKCS12 / 有效期 10000 天 / 别名 `eterna`，落在
`.secrets/eterna-android-signing/{eterna-release.jks,pass.txt}`，目录 700、文件 600，
`.secrets/` 已被根 `.gitignore` 忽略。**此密钥是内部分发的根信任，丢失后已装设备无法覆盖升级**
（签名不同必须卸载重装），需单独备份。

实测产物（2026-11-30）：

| 产物 | 大小 | 签名 | `server.url` |
| --- | --- | --- | --- |
| `android/app/build/outputs/apk/release/app-release.apk` | 3.2 MB | v2 方案，`CN=Eterna, OU=Internal`，SHA-256 `e06e98c0…4f4f` | `https://eternity-electricity.cn:3210` |
| `android/app/build/outputs/apk/debug/app-debug.apk` | 4.5 MB | `CN=Android Debug` | `http://10.0.2.2:3237`（联调，**不可分发**） |

命令：`npm run build:android:release`（= `config:check --release` → `cap sync android` →
`./gradlew assembleRelease`）。

### 11.2 iOS 未签名包 + 产品内下载页（2026-11-30）

#### 一、未签名 IPA 的构建配方

目标不是「能装机」（iOS 内核拒绝未签名二进制），而是**先把包体做对**：arm64 device 架构、
`Payload/App.app/` 结构合法、可被 Sideloadly / AltStore 识别并重签名。这样等开发者账号
到位时只需补签名，不用改构建链。

`apps/mobile/scripts/build-ios.mjs` 新增 device 档（`--device` 或 `ETERNA_IOS_SDK=iphoneos`）：

```bash
npm run build:ios:ipa     # = check-config --release → xcodebuild -sdk iphoneos -configuration Release → 打 ipa
```

关键参数——iOS 的签名校验在**编译期**就会因为找不到证书而中断，必须显式关掉六项：

```
CODE_SIGNING_ALLOWED=NO  CODE_SIGNING_REQUIRED=NO  CODE_SIGN_IDENTITY=
CODE_SIGNING_ENTITLEMENTS=  CODE_SIGN_INJECT_BASE_ENTITLEMENTS=NO  EXPANDED_CODE_SIGN_IDENTITY=
```

打包：`mkdir Payload && cp -R App.app Payload/ && zip -qry out.ipa Payload`。
`-y` 必须加——App.app 里有 framework 符号链接，普通 `zip -r` 会解引用，
解包后签名校验必失败。

构建后脚本**自校验两条**：① `file` 输出必须是 `Mach-O 64-bit executable arm64`，
出现 x86_64 说明命中了模拟器 slice；② `codesign -dv` 必须报 `not signed at all`
（若这里显示某种 adhoc 签名，说明 `CODE_SIGNING_ALLOWED=NO` 没生效，包会被误当可分发）。

实测产物（2026-11-30）：

| 项 | 值 |
| --- | --- |
| 文件 | `releases/app/henling-1.0-unsigned.ipa` |
| 大小 | 527018 字节 |
| SHA-256 | `9757b079fcfe8c416dc20257d993a5c7f9b5c3fff88b8516495b85ca3c689942` |
| 架构 | `Mach-O 64-bit executable arm64` |
| 签名 | `code object is not signed at all` |
| 结构 | `unzip -l` 含 `Payload/App.app/App` |

签名路线与操作步骤见 [`docs/mobile-app-signing.md`](../../docs/mobile-app-signing.md)。
本机限制（实测）：`security find-identity -v -p codesigning` 只有
`Developer ID Application: Local Dev`（macOS 本地证书），`~/Library/MobileDevice/Provisioning Profiles/`
为空——两条都缺，所以本机无法产出真正可装机的 IPA。

#### 二、下载页架构（插件形态）

用户要求「产品网页里有下载页，以后发版只改这里；包管理、包、页面本身都是恒灵插件」。
分三层，各守一条铁律：

```
releases/app.json + releases/app/*.apk|*.ipa     ← 唯一真源（版本号/体积/指纹/说明）
        ↓ 读
packages/access/src/mobile-app-routes.ts         ← 数据面（T2：路由面独占 access）
        ↓ 同源 fetch
packages/mobile/src/client/download-page.tsx     ← UI（main keyed 槽 + 侧栏入口）
```

**为什么 UI 放 `packages/mobile`**：该包已在 `BASE_MOUNT_PACKAGES`、两份 cordis patch 模板、
两个 verify 脚本里全部登记完毕。下载页是同一件事的用户面（「我要用手机」→「先装 App」），
放进这个包**新增登记项为零**；新建包要动 15 处（模板 ×2、profile ×2、entrypoint 符号链接、
verify ×2、`TOGGLEABLE_PLUGINS`、plugin-meta、tiers.yml）。

**为什么路由不在 `packages/mobile`**：`packctl tenant-scan` 的 `ROUTE_API_PATTERN` 会把
插件自注册的 `webServer.register` 判为 `tenant/route-escapes-gate`。UI 在插件包、数据面在
access，是本仓库所有自研面的统一切法（board / presence / usage-stats 同款）。

**为什么不用 `/api/*`**：`/api` 前缀由 client-connection 注册，先过 `connection.admit`，
且守卫只接管 POST 精确路由。下载要的是 GET + 登录 cookie 判定，放 `/access/api/*`
（`webServer.register({kind:'prefix'})` + handler 内 `requireUser`）才是正位——
与 release-notes 的资产路由同款。

**三层白名单**（缺一不发字节）：
1. 文件名里不含 `/`、`\`、`\0`；
2. 文件名必须**精确等于** `app.json` 里 `android.file` 或 `ios.file`；
3. `resolve()` 后仍在 `releases/app/` 内（防符号链接与编码归一化）。

失败一律 404，不区分「文件存在但未登记」与「文件不存在」——不泄漏本机文件布局。

**content-type 踩过的坑**：`application/octet-stream` 在 mime-db 里是
`compressible: true`，上游 webserver 的 gzip 中间件会把 `content-length` 删掉
（E2E 实测 `content-length: null`，20 条断言里挂 1 条）。改用
`application/x-itunes-ipa`（mime-db 里没有 → 视为不可压），`content-length` 得以保留。
`application/vnd.android.package-archive` 本身是 `compressible: false`，无此问题。
两个值都登记在 `app.json` 的 `contentType` 字段，路由直接取，不在代码里写死。

#### 三、发版流程

```bash
# 1) 改版本号（唯一手改点；Android 构建真源）
#    apps/mobile/android/app/build.gradle → versionName / versionCode
# 2) 出包
cd apps/mobile && npm run build:android:release && npm run build:ios:ipa && cd -
# 3) 发布（实算 size/sha256，重写 releases/app.json，旧版文件保留供回滚）
node scripts/publish-mobile-app.mjs --notes="本版更新第一行|第二行"
# 4) 提交（含二进制；.gitattributes 已设 releases/app/* -text）
git add releases/
```

`publish-mobile-app.mjs` 的**发错包闸门**：解出 APK 内嵌的 `assets/capacitor.config.json`，
断言 `server.url` 是 https 且非联调地址。这是唯一能挡住「把 `10.0.2.2` 联调包发出去」的
检查——两者差别只有一行 json。反向测试三类全拦（`10.0.2.2` 明文、`localhost`、非 https）。

#### 四、验证结果（隔离实例，2026-11-30）

本地隔离实例（`DSH_HOME=/tmp/appdl-home`，端口 3237，不碰运行中的 `eterna-agent`）：

| 脚本 | 结果 |
| --- | --- |
| `scripts/verify-mobile-app-download.mjs` | **20/20** — 未登录双端点 401、view 三字段与真源一致、双包下载 content-type/content-length/字节 sha256/content-disposition、三类非法路径全拒 |
| `scripts/shots-mobile-app-page.mjs` | **49/49** — 3 视口（1440/900/390，`innerWidth` 实测等于目标值）× 2 主题，每组合断言：页面挂载、标题、版本号、两平台卡、下载链接=2、未签名提示、无横向溢出 |

390 视口两卡堆成单列（实测 Android 225px / iOS 305px，纵向排列），
1440/900 并排且等高（305/305）。

截图脚本踩过的三个坑，均已修并留断言防回归：

1. **CDP `setDeviceMetricsOverride` 被 Playwright 覆盖**：context 建时指定了 `viewport`，
   Playwright 自己持有 device metrics，手工 CDP 覆盖下一次动作就失效——截图静默变成 900 宽。
   改为 `page.setViewportSize()`，CDP 只补触控与 UA（不影响布局宽度），并加 `innerWidth`
   真值断言：覆盖失败时脚本会红，而不是产出错误宽度的图。
2. **点 `span` 不生效**：侧栏条目是 `<button aria-label="移动端"><span>移动端</span></button>`，
   点内层 span 时选中态不切换。必须 `getByRole('button', { name: '移动端' })`。
3. **切视口后槽位残留**：桌面 → 390 → 桌面这条路径上，上游会把侧栏/主区留在旧形态，
   条目点不动（实测连续两轮 0 个下载链接）。每轮整页 `goto` + 重关公告最稳。

#### 五、未做

- **iOS 签名**（用户自行申请开发者账号；流程见 `docs/mobile-app-signing.md`）
- **真机验收**（本机无 iOS 设备）
- 自动更新检查（App 加载远端 Web，前端随产品更新，只有壳本身需重装）
- 推送通知、保持登录、生物锁、系统分享（56 号 §12 待决定项，均不阻塞分发）
