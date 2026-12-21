/**
 * 恒灵·EternaAgent 图标数据(界面线性家族 v1)。
 *
 * 单一事实源:React 组件(@eterna/ui/icons)与独立页字符串(iconSvg)都从
 * 这里取路径,避免登录页/插件页再各自手写 SVG。图形统一 24 网格、20 视觉区、
 * 1.6 描边、圆头圆角;只使用 currentColor,不写死色值。
 */
export interface IconPrimitive {
  readonly tag: 'path' | 'circle' | 'rect' | 'line'
  readonly attrs: Readonly<Record<string, string | number>>
}

export type IconName =
  | 'gauge'
  | 'chart'
  | 'prompt'
  | 'trace'
  | 'folder'
  | 'chevron-right'
  | 'chevron-left'
  | 'chevron-down'
  | 'eye'
  | 'eye-off'
  | 'search'
  | 'plus'
  | 'check'
  | 'close'
  | 'more'
  | 'copy'
  | 'trash'
  | 'arrow-right'
  | 'globe'
  | 'palette'
  | 'logout'
  | 'settings'
  | 'paperclip'
  | 'memory'
  | 'bookmark'
  | 'knowledge'
  | 'document'
  | 'domain'
  | 'log'
  | 'bell'
  | 'kanban'
  | 'flow'
  | 'worker'
  | 'pause'
  | 'play'
  | 'replay'
  | 'clock'
  | 'comment'
  /* 移动端(56 号):底部导航与全屏面板的返回/入口图标。 */
  | 'grid'
  | 'list'
  | 'panel-left'
  | 'panel-right'
  | 'users'
  /* App 下载页(56 号 §11.2):侧栏「移动端」入口。 */
  | 'smartphone'
  /* 流程启动条三态与操作(2026-12-21,对齐快捷词文档 §7.5):技能 / 组合 / 手柄 / 编辑 / 说明。 */
  | 'star'
  | 'combo'
  | 'grip'
  | 'edit'
  | 'info'

export const ICONS: Readonly<Record<IconName, readonly IconPrimitive[]>> = {
  /* 基座面板:半环仪表 + 指针,表达「观测/控制台」而非通用齿轮。 */
  gauge: [
    { tag: 'path', attrs: { d: 'M3.5 17.5a8.5 8.5 0 0 1 17 0' } },
    { tag: 'path', attrs: { d: 'M12 17.5l4.2-5.4' } },
    { tag: 'circle', attrs: { cx: 12, cy: 17.5, r: 1.4, fill: 'currentColor', stroke: 'none' } },
  ],

  /* 用量统计:三根圆头柱 + 基线。 */
  chart: [
    { tag: 'path', attrs: { d: 'M4 20h16M7.5 20v-5.5M12 20v-10M16.5 20V5.5' } },
  ],

  /* 提示词工坊:列表 + 笔尖,强调「可编辑的文本资产」。 */
  prompt: [
    { tag: 'path', attrs: { d: 'M4.5 6.5h9.5M4.5 12h9.5M4.5 17.5h5.5' } },
    { tag: 'path', attrs: { d: 'M14.5 17.2l4.2-4.2 2.2 2.2-4.2 4.2-2.9.7.7-2.9z' } },
    { tag: 'path', attrs: { d: 'M17.2 14.5l2.2 2.2' } },
  ],

  /* 循环轨迹:闭环 + 中心节点,替代含义偏移的目录树。 */
  trace: [
    { tag: 'path', attrs: { d: 'M7.5 7.5a4.5 4.5 0 0 0 0 9c4.5 0 4.5-9 9-9a4.5 4.5 0 0 1 0 9c-4.5 0-4.5-9-9-9z' } },
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 1.3, fill: 'currentColor', stroke: 'none' } },
  ],

  folder: [
    { tag: 'path', attrs: { d: 'M3.5 7.5A1.5 1.5 0 0 1 5 6h4l1.8 2H19a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z' } },
  ],

  'chevron-right': [
    { tag: 'path', attrs: { d: 'M9.5 6.5l5.5 5.5-5.5 5.5' } },
  ],

  'chevron-left': [
    { tag: 'path', attrs: { d: 'M14.5 6.5L9 12l5.5 5.5' } },
  ],

  'chevron-down': [
    { tag: 'path', attrs: { d: 'M6.5 9.5L12 15l5.5-5.5' } },
  ],

  eye: [
    { tag: 'path', attrs: { d: 'M2.8 12S6.4 5.5 12 5.5 21.2 12 21.2 12 17.6 18.5 12 18.5 2.8 12 2.8 12z' } },
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 2.8 } },
  ],

  'eye-off': [
    { tag: 'path', attrs: { d: 'M4 4l16 16' } },
    { tag: 'path', attrs: { d: 'M9.9 5.8A9.9 9.9 0 0 1 12 5.5c5.6 0 9.2 6.5 9.2 6.5a17.4 17.4 0 0 1-3.5 4.3' } },
    { tag: 'path', attrs: { d: 'M6 7.9A17.2 17.2 0 0 0 2.8 12S6.4 18.5 12 18.5c1.5 0 2.9-.4 4.1-1' } },
    { tag: 'path', attrs: { d: 'M9.8 9.8a3.1 3.1 0 0 0 4.4 4.4' } },
  ],

  search: [
    { tag: 'circle', attrs: { cx: 10.8, cy: 10.8, r: 6.3 } },
    { tag: 'path', attrs: { d: 'M15.4 15.4L20.5 20.5' } },
  ],

  plus: [
    { tag: 'path', attrs: { d: 'M12 5v14M5 12h14' } },
  ],

  check: [
    { tag: 'path', attrs: { d: 'M5 12.5l4.5 4.5L19 7' } },
  ],

  close: [
    { tag: 'path', attrs: { d: 'M6 6l12 12M18 6L6 18' } },
  ],

  /* 移动端:更多/溢出菜单。三个空心圆——图标语言限定每张至多一个实心节点。 */
  more: [
    { tag: 'circle', attrs: { cx: 5, cy: 12, r: 1.7 } },
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 1.7 } },
    { tag: 'circle', attrs: { cx: 19, cy: 12, r: 1.7 } },
  ],

  copy: [
    { tag: 'path', attrs: { d: 'M8.5 8.5h9.5A1.5 1.5 0 0 1 19.5 10v9.5a1.5 1.5 0 0 1-1.5 1.5H8.5A1.5 1.5 0 0 1 7 19.5V10a1.5 1.5 0 0 1 1.5-1.5z' } },
    { tag: 'path', attrs: { d: 'M15.5 8.5V5.5A2 2 0 0 0 13.5 3.5H5.5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2' } },
  ],

  trash: [
    { tag: 'path', attrs: { d: 'M4.5 7h15M9.5 7V4.5h5V7' } },
    { tag: 'path', attrs: { d: 'M6.8 7l.8 12.4a1.6 1.6 0 0 0 1.6 1.5h5.6a1.6 1.6 0 0 0 1.6-1.5L17.2 7' } },
    { tag: 'path', attrs: { d: 'M10.2 11v5.8M13.8 11v5.8' } },
  ],

  'arrow-right': [
    { tag: 'path', attrs: { d: 'M4 12h15M13.5 6.5L19 12l-5.5 5.5' } },
  ],

  /* 账户菜单:界面语言。 */
  globe: [
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 8.5 } },
    { tag: 'path', attrs: { d: 'M3.5 12h17' } },
    { tag: 'path', attrs: { d: 'M12 3.5c2.3 2.4 3.5 5.3 3.5 8.5s-1.2 6.1-3.5 8.5c-2.3-2.4-3.5-5.3-3.5-8.5s1.2-6.1 3.5-8.5z' } },
  ],

  /* 账户菜单:界面主题。 */
  palette: [
    { tag: 'path', attrs: { d: 'M12 3.5a8.5 8.5 0 0 0 0 17c1.4 0 2.2-.9 2.2-2.1 0-1.4 1-2.4 2.4-2.4h1.3a2.6 2.6 0 0 0 2.6-2.6A8.5 8.5 0 0 0 12 3.5z' } },
    { tag: 'circle', attrs: { cx: 8, cy: 9.2, r: 1.15, fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: 7.2, cy: 13.6, r: 1.15, fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: 10.8, cy: 16.8, r: 1.15, fill: 'currentColor', stroke: 'none' } },
  ],

  /* 账户菜单:断开连接。 */
  logout: [
    { tag: 'path', attrs: { d: 'M15.5 4.5H6.8a2.3 2.3 0 0 0-2.3 2.3v10.4a2.3 2.3 0 0 0 2.3 2.3h8.7' } },
    { tag: 'path', attrs: { d: 'M12.5 12h8' } },
    { tag: 'path', attrs: { d: 'M17.5 8.5L21 12l-3.5 3.5' } },
  ],

  /* 账户菜单:偏好设置(齿轮)。 */
  settings: [
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 3.1 } },
    { tag: 'path', attrs: { d: 'M19.2 13.4l1.6 1.2-1.6 2.8-1.9-.6a7.6 7.6 0 0 1-2 1.2l-.3 2h-3.2l-.3-2a7.6 7.6 0 0 1-2-1.2l-1.9.6-1.6-2.8 1.5-1.2a7.7 7.7 0 0 1 0-2.4L4.1 9.2l1.6-2.8 1.9.6a7.6 7.6 0 0 1 2-1.2l.3-2h3.2l.3 2a7.6 7.6 0 0 1 2 1.2l1.9-.6 1.6 2.8-1.5 1.2a7.7 7.7 0 0 1 0 2.4z' } },
  ],

  /* 附件入口:竖直回形针一笔画(外线-底弯-左线-内顶弯-内线,开口在右上)。 */
  paperclip: [
    { tag: 'path', attrs: { d: 'M16.5 5.5v9.5a4.5 4.5 0 0 1-9 0V7a2.5 2.5 0 0 1 5 0v8' } },
  ],

  /* 记忆:三层错位叠片(两层记忆+派生画像),底片实点表「已沉淀」。 */
  memory: [
    { tag: 'path', attrs: { d: 'M5 8.2l7-3.2 7 3.2-7 3.2-7-3.2z' } },
    { tag: 'path', attrs: { d: 'M5 12.5l7 3.2 7-3.2' } },
    { tag: 'path', attrs: { d: 'M5 16.6l7 3.2 7-3.2' } },
  ],

  /* 书签:旗形书签(画像条目/来源记忆的标记动作)。 */
  bookmark: [
    { tag: 'path', attrs: { d: 'M6.5 5.5A1.5 1.5 0 0 1 8 4h8a1.5 1.5 0 0 1 1.5 1.5V20L12 15.8 6.5 20z' } },
  ],

  /* 知识底座:摊开的书(左页/右页 + 书脊;表达 wiki 知识库本身)。 */
  knowledge: [
    { tag: 'path', attrs: { d: 'M12 6.6C10.5 5.3 8.5 4.6 6 4.6a.8.8 0 0 0-.8.8v12.2c0 .4.3.8.8.8 2.5 0 4.5.7 6 2 1.5-1.3 3.5-2 6-2a.8.8 0 0 0 .8-.8V5.4a.8.8 0 0 0-.8-.8c-2.5 0-4.5.7-6 2z' } },
    { tag: 'path', attrs: { d: 'M12 6.6v12.8' } },
  ],

  /* 域:虚线框分组三个节点(功能域=会话内容的归属分组)。 */
  domain: [
    { tag: 'rect', attrs: { x: 3.5, y: 6.5, width: 17, height: 12, rx: 2.5, 'stroke-dasharray': '2.6 2.6' } },
    { tag: 'circle', attrs: { cx: 8.2, cy: 12.5, r: 1.3, fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: 12, cy: 12.5, r: 1.3, fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: 15.8, cy: 12.5, r: 1.3, fill: 'currentColor', stroke: 'none' } },
  ],
  /* 文档库:折角文档 + 两行正文(与原始文档页图标同形;24 网格 / 1.6 描边)。 */
  document: [
    { tag: 'path', attrs: { d: 'M6 3.5h8.2L19 8.3V20.5H6z' } },
    { tag: 'path', attrs: { d: 'M14 3.5v5h5' } },
    { tag: 'path', attrs: { d: 'M9.2 12h6M9.2 15.5h4' } },
  ],
  /* 工作台日志监控(38 号 T10;原型 03 五视图内联 SVG 落库提案,iconography §6)。 */
  log: [
    { tag: 'path', attrs: { d: 'M6 3.5h8.2L19 8.3V20.5H6z' } },
    { tag: 'path', attrs: { d: 'M14 3.5v5h5' } },
    { tag: 'path', attrs: { d: 'M9.2 12h6M9.2 15.5h4' } },
  ],
  /* 工作台 Attention 徽标(38 号 T7/T8;原型 02/03 内联 SVG 落库提案)。 */
  bell: [
    { tag: 'path', attrs: { d: 'M12 3.8a5.6 5.6 0 0 0-5.6 5.6c0 4.6-1.9 6.1-1.9 6.1h15s-1.9-1.5-1.9-6.1A5.6 5.6 0 0 0 12 3.8z' } },
    { tag: 'path', attrs: { d: 'M10.3 18.9a1.9 1.9 0 0 0 3.4 0' } },
  ],
  /* 任务看板·成员与邀请(57 号,2026-11-30;与 kanban 同族双人轮廓)。 */
  users: [
    { tag: 'circle', attrs: { cx: 9, cy: 8.5, r: 3.2 } },
    { tag: 'path', attrs: { d: 'M3.5 19.5c0-3.1 2.5-5.2 5.5-5.2s5.5 2.1 5.5 5.2' } },
    { tag: 'path', attrs: { d: 'M15.5 6.1a3.2 3.2 0 0 1 0 6.1' } },
    { tag: 'path', attrs: { d: 'M17 14.6c2.1.4 3.5 2.1 3.5 4.4' } },
  ],
  /* 手机机身 + 底部 Home 指示条。24 网格、1.6 描边,与既有图标同档。 */
  smartphone: [
    { tag: 'rect', attrs: { x: 6.5, y: 2.5, width: 11, height: 19, rx: 2.6 } },
    { tag: 'line', attrs: { x1: 10, y1: 18.6, x2: 14, y2: 18.6 } },
  ],
  /* 工作台侧栏入口(38 号 T3;原型 03 内联 SVG 落库提案)。 */
  kanban: [
    { tag: 'rect', attrs: { x: 3.5, y: 4.5, width: 17, height: 15, rx: 2.5 } },
    { tag: 'path', attrs: { d: 'M9.2 4.5v15M14.8 4.5v15' } },
  ],
  /* 信息流实时图视图入口(38 号 T9;原型 03/04 内联 SVG 落库提案,iconography §6)。 */
  flow: [
    { tag: 'circle', attrs: { cx: 4.8, cy: 12, r: 2.1 } },
    { tag: 'circle', attrs: { cx: 19.2, cy: 12, r: 2.1 } },
    { tag: 'path', attrs: { d: 'M7.5 12h9' } },
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 1.4, fill: 'currentColor', stroke: 'none' } },
  ],
  /* worker 检查器视图入口(38 号 T12;原型 03 内联 SVG 落库提案)。 */
  worker: [
    { tag: 'circle', attrs: { cx: 12, cy: 8.2, r: 3.4 } },
    { tag: 'path', attrs: { d: 'M5.5 20c.6-3.7 3.2-5.8 6.5-5.8s5.9 2.1 6.5 5.8' } },
  ],
  /* 信息流图暂停(38 号 T9;30 号 §7-2 实时语义;原型 03 内联 SVG 落库提案)。 */
  pause: [
    { tag: 'path', attrs: { d: 'M9.2 5.8v12.4M14.8 5.8v12.4' } },
  ],
  /* 暂停后的继续(工作台暂停按钮双态;与 pause 同为线性家族三角描边)。 */
  play: [
    { tag: 'path', attrs: { d: 'M8.6 5.7L18.4 12 8.6 18.3z' } },
  ],
  /* 单工单回放(38 号 T9;30 号 §7-2 拍板;原型 03/04 内联 SVG 落库提案)。 */
  replay: [
    { tag: 'path', attrs: { d: 'M19.5 12a7.5 7.5 0 1 1-3-6' } },
    { tag: 'path', attrs: { d: 'M16.6 2.6v3.5h3.5' } },
  ],
  /* Attention 倒计时/超时升级提示(38 号 T7/T6;原型 01/02 内联 SVG 落库提案,iconography §6)。 */
  clock: [
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 8.5 } },
    { tag: 'path', attrs: { d: 'M12 7.6V12l3.1 2' } },
  ],
  /* 补充说明/退回说明(38 号 T7 三动作、T6 结果卡退回;原型 01/02 内联 SVG 落库提案,iconography §6)。 */
  comment: [
    { tag: 'path', attrs: { d: 'M6.3 4.5h11.4a2 2 0 0 1 2 2v6.9a2 2 0 0 1-2 2h-5.9l-4.6 4v-4h-.9a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2z' } },
  ],
  /* 移动端底部导航(56 号):面板入口。四格与插件卡片的「面板=四格」同义。 */
  grid: [
    { tag: 'rect', attrs: { x: 4, y: 4, width: 6.6, height: 6.6, rx: 1.8 } },
    { tag: 'rect', attrs: { x: 13.4, y: 4, width: 6.6, height: 6.6, rx: 1.8 } },
    { tag: 'rect', attrs: { x: 4, y: 13.4, width: 6.6, height: 6.6, rx: 1.8 } },
    { tag: 'rect', attrs: { x: 13.4, y: 13.4, width: 6.6, height: 6.6, rx: 1.8 } },
  ],
  /* 移动端底部导航(56 号):会话列表入口。三条长短不一的圆角行,不用实心节点。 */
  list: [
    { tag: 'rect', attrs: { x: 4, y: 5, width: 16, height: 4.2, rx: 1.6 } },
    { tag: 'rect', attrs: { x: 4, y: 10.9, width: 12, height: 4.2, rx: 1.6 } },
    { tag: 'rect', attrs: { x: 4, y: 16.8, width: 8.5, height: 4.2, rx: 1.6 } },
  ],
  /* 移动端(56 号):左侧栏开关,与上游壳「打开侧边栏」同形。 */
  'panel-left': [
    { tag: 'rect', attrs: { x: 3.5, y: 5, width: 17, height: 14, rx: 2.5 } },
    { tag: 'path', attrs: { d: 'M9.5 5v14' } },
  ],
  /* 移动端(56 号):右侧栏开关,与上游壳「打开右侧边栏」同形。 */
  'panel-right': [
    { tag: 'rect', attrs: { x: 3.5, y: 5, width: 17, height: 14, rx: 2.5 } },
    { tag: 'path', attrs: { d: 'M14.5 5v14' } },
  ],
  /* 流程启动条·常用技能:五角星描边(技能 = 可直接调用的能力)。 */
  star: [
    { tag: 'path', attrs: { d: 'M12 3.6l2.5 5.1 5.6.8-4 4 .9 5.6-5-2.6-5 2.6.9-5.6-4-4 5.6-.8z' } },
  ],
  /* 流程启动条·提问组合:气泡里一颗小星(提问 + 技能)。 */
  combo: [
    { tag: 'path', attrs: { d: 'M6.3 4.5h11.4a2 2 0 0 1 2 2v6.9a2 2 0 0 1-2 2h-5.9l-4.6 4v-4h-.9a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2z' } },
    { tag: 'path', attrs: { d: 'M12 7.4l1 2 2.2.3-1.6 1.6.4 2.2-2-1-2 1 .4-2.2-1.6-1.6 2.2-.3z' } },
  ],
  /* 流程启动条·拖拽手柄:两列各三点(列表排序手柄的通用形)。 */
  grip: [
    { tag: 'circle', attrs: { cx: 9, cy: 6.5, r: 1.3, fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: 9, cy: 12, r: 1.3, fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: 9, cy: 17.5, r: 1.3, fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: 15, cy: 6.5, r: 1.3, fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: 15, cy: 12, r: 1.3, fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: 15, cy: 17.5, r: 1.3, fill: 'currentColor', stroke: 'none' } },
  ],
  /* 流程启动条·编辑:铅笔。 */
  edit: [
    { tag: 'path', attrs: { d: 'M4.5 19.5h15' } },
    { tag: 'path', attrs: { d: 'M14.3 5.2l1.5-1.5a1.6 1.6 0 0 1 2.3 0l2.2 2.2a1.6 1.6 0 0 1 0 2.3l-1.5 1.5z' } },
    { tag: 'path', attrs: { d: 'M14.3 5.2L5.6 13.9l-.9 4.4 4.4-.9 8.7-8.7' } },
  ],
  /* 流程启动条·字段说明:圆底 i。 */
  info: [
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 8.5 } },
    { tag: 'path', attrs: { d: 'M12 11v5' } },
    { tag: 'circle', attrs: { cx: 12, cy: 7.8, r: 1, fill: 'currentColor', stroke: 'none' } },
  ],
}

export const ICON_NAMES = Object.keys(ICONS) as IconName[]

const KEBAB: Readonly<Record<string, string>> = {
  strokeWidth: 'stroke-width',
  strokeLinecap: 'stroke-linecap',
  strokeLinejoin: 'stroke-linejoin',
  fillOpacity: 'fill-opacity',
  strokeOpacity: 'stroke-opacity',
}

function escapeAttr(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

/** 把图元序列化为 SVG 内联标记(静态可信内容)。 */
export function renderPrimitives(primitives: readonly IconPrimitive[]): string {
  return primitives.map((primitive) => {
    const attrs = Object.entries(primitive.attrs)
      .map(([name, value]) => `${KEBAB[name] ?? name}="${escapeAttr(String(value))}"`)
      .join(' ')
    return `<${primitive.tag} ${attrs}/>`
  }).join('')
}

/** 单个界面图标的内联标记(不含 <svg> 外层)。 */
export function iconInner(name: IconName): string {
  return renderPrimitives(ICONS[name])
}

/** 独立页/服务端字符串出口;与 React <Icon> 共用同一份路径数据。 */
export function iconSvg(name: IconName, size = 20, className?: string): string {
  const cls = className === undefined ? '' : ` class="${escapeAttr(className)}"`
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${cls}>${iconInner(name)}</svg>`
}

/** 品牌闪电(24 网格,竖版比例,16px 仍可辨)。 */
export const BRAND_BOLT_PATH = 'M13 2L4.5 13.5H11L9.5 22 19 10.5h-6.5L13 2Z'

/** 品牌标字符串出口(currentColor,跟随文字色)。 */
export function brandMarkSvg(size = 24, className?: string): string {
  const cls = className === undefined ? '' : ` class="${escapeAttr(className)}"`
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" aria-hidden="true"${cls}><path d="${BRAND_BOLT_PATH}"/></svg>`
}
