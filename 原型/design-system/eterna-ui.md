---
name: eterna-ui
sources:
  - 原型/design-system/eterna-ui-source.css
---

# eterna-ui

恒灵 EternaAgent 的 v4「温润如玉」设计系统。唯一事实源是 `packages/ui/src/tokens.ts`；本文件由
`import-design-system.mjs` 从其导出的 CSS 机械生成，数值不改写，只补角色与用法。`design-lint.mjs` 读下面四张表。

## Colors

浅色为默认；深色由 `[data-eterna-theme='dark']` 或系统的深色外观触发，同名令牌取「深色」列的值。

| Token | Value | Use |
| --- | --- | --- |
| `--et-bg` | `#f4f2ec` | 页面画布（宣纸，不是纯白） |
| `--et-surface` | `#fbfaf6` | 一级卡片、输入卡、弹层底 |
| `--et-surface-2` | `#efede5` | 凹槽、输入框底、选中行 |
| `--et-surface-3` | `#e6e3d9` | 更深一层的凹面（悬停、按压底） |
| `--et-fg` | `#1b1e1c` | 正文与标题字色 |
| `--et-fg-2` | `#3c423e` | 次级正文 |
| `--et-muted` | `#5f655f` | 说明文字、占位符 |
| `--et-meta` | `#6f756e` | 元信息（时间、计数、标签） |
| `--et-border` | `#dcd8cd` | 强分隔线 |
| `--et-border-soft` | `#eae6dc` | 弱分隔线、卡片描边 |
| `--et-accent` | `#2b6272` | 唯一强调色（黛青）：链接、焦点、选中 |
| `--et-accent-hover` | `#224f5c` | 强调色悬停 |
| `--et-accent-active` | `#1b4049` | 强调色按下 |
| `--et-accent-fill` | `#2b6272` | 主按钮底 |
| `--et-accent-fill-hover` | `#224f5c` | 主按钮悬停底 |
| `--et-accent-on` | `#fbfaf6` | 强调色底上的字色 |
| `--et-accent-soft` | `rgba(43, 98, 114, 0.1)` | 选中项浅底 |
| `--et-success` | `#2d7a55` | 成功（必须配文字或形状） |
| `--et-warn` | `#94661c` | 警示文字与描边 |
| `--et-warn-soft` | `rgba(148, 102, 28, 0.1)` | 警示浅底 |
| `--et-danger` | `#a63d2e` | 危险文字与描边 |
| `--et-danger-soft` | `rgba(166, 61, 46, 0.1)` | 危险浅底 |
| `--et-jade` | `#3f7d6a` | 图形专用：玉环、数据图（不进文案层） |
| `--et-sand` | `#c2a179` | 图形专用：数据图第二色 |
| `--et-scrim` | `rgba(22, 25, 23, 0.42)` | 弹窗遮罩 |
| `--et-selection` | `rgba(43, 98, 114, 0.22)` | 文本选区 |
| `--et-overlay` | `rgba(22, 25, 23, 0.42)` | 浮层压暗 |
| `--et-bg`（深色） | `#161917` | 页面画布（墨玉，不用纯黑） |
| `--et-surface`（深色） | `#1d211f` | 一级卡片、输入卡、弹层底 |
| `--et-surface-2`（深色） | `#242826` | 凹槽、输入框底、选中行 |
| `--et-surface-3`（深色） | `#2c312e` | 更深一层的凹面 |
| `--et-fg`（深色） | `#eceee9` | 正文与标题字色 |
| `--et-fg-2`（深色） | `#c4c9c2` | 次级正文 |
| `--et-muted`（深色） | `#9aa096` | 说明文字、占位符 |
| `--et-meta`（深色） | `#8b9188` | 元信息 |
| `--et-border`（深色） | `#333835` | 强分隔线 |
| `--et-border-soft`（深色） | `#272b29` | 弱分隔线、卡片描边 |
| `--et-accent`（深色） | `#7fb2bd` | 唯一强调色：链接、焦点、选中 |
| `--et-accent-hover`（深色） | `#9cc7d0` | 强调色悬停 |
| `--et-accent-active`（深色） | `#6ba3af` | 强调色按下 |
| `--et-accent-fill`（深色） | `#39727f` | 主按钮底 |
| `--et-accent-fill-hover`（深色） | `#43828f` | 主按钮悬停底 |
| `--et-accent-on`（深色） | `#f7fbfc` | 强调色底上的字色 |
| `--et-accent-soft`（深色） | `rgba(127, 178, 189, 0.16)` | 选中项浅底 |
| `--et-success`（深色） | `#6cc294` | 成功 |
| `--et-warn`（深色） | `#dfae62` | 警示文字与描边 |
| `--et-warn-soft`（深色） | `rgba(223, 174, 98, 0.14)` | 警示浅底 |
| `--et-danger`（深色） | `#e08a7b` | 危险文字与描边 |
| `--et-danger-soft`（深色） | `rgba(224, 138, 123, 0.14)` | 危险浅底 |
| `--et-jade`（深色） | `#5f9b86` | 图形专用 |
| `--et-sand`（深色） | `#a98a63` | 图形专用 |
| `--et-scrim`（深色） | `rgba(8, 10, 9, 0.62)` | 弹窗遮罩 |
| `--et-selection`（深色） | `rgba(127, 178, 189, 0.26)` | 文本选区 |
| `--et-overlay`（深色） | `rgba(8, 10, 9, 0.62)` | 浮层压暗 |
| `--et-shadow-r1`（浅，compose） | `rgba(38, 42, 36, 0.05)` | 卡片投影 · 近层 | 
| `--et-shadow-r1`（浅，compose） | `rgba(38, 42, 36, 0.04)` | 卡片投影 · 远层 | 
| `--et-shadow-r2`（浅，compose） | `rgba(38, 42, 36, 0.07)` | 浮层投影 | 
| `--et-shadow-r3`（浅，compose） | `rgba(38, 42, 36, 0.1)` | 弹窗投影 | 
| `--et-shadow-r4`（浅，compose） | `rgba(38, 42, 36, 0.09)` | 全屏层投影 · 近层 | 
| `--et-shadow-r4`（浅，compose） | `rgba(38, 42, 36, 0.18)` | 全屏层投影 · 远层 | 
| `--et-bevel`（浅，compose） | `rgba(255, 255, 255, 0.72)` | 玉质斜面高光 | 
| `--et-bevel`（浅，compose） | `rgba(255, 255, 255, 0.26)` | 玉质斜面内描边 | 
| `--et-focus-ring`（浅，compose） | `rgba(43, 98, 114, 0.22)` | 焦点环 | 
| `--et-shadow-r1`（深，compose） | `rgba(0, 0, 0, 0.3)` | 卡片投影 | 
| `--et-shadow-r2`（深，compose） | `rgba(0, 0, 0, 0.34)` | 浮层投影 · 近层 | 
| `--et-shadow-r2`（深，compose） | `rgba(0, 0, 0, 0.24)` | 浮层投影 · 远层 | 
| `--et-shadow-r3`（深，compose） | `rgba(0, 0, 0, 0.4)` | 弹窗投影 · 近层 | 
| `--et-shadow-r4`（深，compose） | `rgba(0, 0, 0, 0.46)` | 全屏层投影 · 近层 | 
| `--et-shadow-r4`（深，compose） | `rgba(0, 0, 0, 0.5)` | 全屏层投影 · 远层 | 
| `--et-bevel`（深，compose） | `rgba(255, 255, 255, 0.06)` | 玉质斜面高光 | 
| `--et-bevel`（深，compose） | `rgba(255, 255, 255, 0.03)` | 玉质斜面内描边 | 
| `--et-focus-ring`（深，compose） | `rgba(127, 178, 189, 0.26)` | 焦点环 | 

## Fonts

| Token | Value | Use |
| --- | --- | --- |
| `--et-font-display` | `"Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", "STSong", Georgia, serif` | 宋体。只用于页面与分区标题、强调数字 |
| `--et-font-body` | `"PingFang SC", "HarmonyOS Sans SC", "Noto Sans CJK SC", "Microsoft YaHei", -apple-system, sans-serif` | 黑体。全部正文、按钮、标签 |
| `--et-font-mono` | `"SF Mono", "JetBrains Mono", Menlo, Consolas, monospace` | 代码、命令、字面量 |

## Spacing

| Token | Value | Use |
| --- | --- | --- |
| `--et-space-1` | `4px` | 图标与文字间隙 |
| `--et-space-2` | `8px` | 紧凑元素间距 |
| `--et-space-3` | `12px` | 行内元素间距、小内距 |
| `--et-space-4` | `16px` | 手机页面内距、卡片间距 |
| `--et-space-5` | `20px` | 卡片内距 |
| `--et-space-6` | `24px` | 平板与桌面页面内距、分区间距 |
| `--et-space-7` | `28px` | 大分区间距 |
| `--et-space-8` | `32px` | 分区间距 |
| `--et-space-12` | `48px` | 页面级分区 |
| `--et-space-24` | `96px` | 首屏留白 |
| `--et-gutter` | `24px` | 页面内距基准；视口 <768 时取 16 |

## Radii

圆角阶梯遵循同心弧：子元素的圆角 = 父元素圆角 − 内距，向下取最近一档。

| Token | Value | Use |
| --- | --- | --- |
| `--et-radius-xs` | `8px` | 标签、代码片段 |
| `--et-radius-sm` | `12px` | 输入框、小按钮 |
| `--et-radius-md` | `16px` | 普通按钮、行卡、凹槽 |
| `--et-radius-lg` | `22px` | 一级卡片 |
| `--et-radius-xl` | `28px` | 弹窗、输入卡 |
| `--et-radius-2xl` | `36px` | 强调卡、全屏面板顶角 |
| `--et-radius-pill` | `9999px` | 徽标、开关、圆形按钮 |

## Usage

- 唯一强调色是 `--et-accent`（浅色 `#2b6272`，深色 `#7fb2bd`）：链接、焦点环、选中态与主按钮只用它，每屏主按钮不超过一个。
- 标题字族是 `--et-font-display`（宋体）；正文一律 `--et-font-body`，字重 400，强调 500，标题 600。全站不用 500 当正文。
- 字号阶梯（源令牌，非颜色）：micro 11、meta 12、caption 13、body 15、lead 17、h3 22、h2 28、h1 40、hero 64；正文行高 1.7，标题 1.05–1.35。
- 动效（源令牌）：fast 120ms、base 220ms、enter 380ms；缓动 `cubic-bezier(0.22, 0.61, 0.24, 1)`。`prefers-reduced-motion` 下只留 120ms 透明度。
- 语义色不做大面积底色：`--et-success` / `--et-warn` / `--et-danger` 只用于文字、描边与图标，浅底用对应的 `-soft`。
- 阴影四级：r1 卡片、r2 浮层、r3 弹窗、r4 全屏层；玉质斜面 `--et-bevel` 每屏至多一处。表末带「compose」的行是这些令牌的组成值（多段阴影/斜面），登记在此以便色值校验通过；使用处一律写 `var(--et-shadow-rN)`。</br>
- 层级只允许 `1 / 40 / 100 / 200 / 1000 / 1100 / 1500`：决策层 200（贴输入卡顶边向上浮出）、Toast 1500、右栏停靠层 40。
- 图标 24 网格、1.6px 描边、圆头、`currentColor`；不用 emoji 作功能图标。
- 触屏：可点目标不小于 44×44；悬停态只在 `(hover: hover)` 下生效；输入字号在粗指针下不低于 16px。
- 移动端新增的两个变量（尚未进 `tokens.ts`，原型里先定义在 `:root`，随 56 号文档提案入库）：`--et-safe-*` 安全区内距，`--et-tap-min` 触控目标下限 44px。
