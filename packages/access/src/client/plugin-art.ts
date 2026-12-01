/**
 * 插件卡片图标:36px 双色线稿 v1。
 *
 * 与界面图标同一「恒环·节点」语言:36 网格、4 边距、2.25 描边、圆头圆角;
 * 前景线条用 currentColor,焦点元素用品牌强调色(accent / accent-soft),
 * 深浅主题自动适配。禁止渐变与字面色值。
 */
import { renderPrimitives, type IconPrimitive } from '@eterna/ui/icon-data'

export type PluginArtName =
  | 'governance'
  | 'audit'
  | 'egress'
  | 'access'
  | 'memory'
  | 'knowledge'
  | 'doctor'
  | 'brand'
  | 'panel'
  | 'prompt'
  | 'board'
  | 'expert'
  | 'media'
  | 'plugin'
  // 2026-12-01:登记册 19 项补齐——此前 PLUGIN_META 只有 13 项,缺的 6 项在
  // 「恒灵插件」页签画成空图标块、说明退回技术 id(用户实测截图)。
  | 'stats'
  | 'adviser'
  | 'mobile'
  | 'eval'
  | 'presence'
  | 'attachment'

const ART: Readonly<Record<PluginArtName, readonly IconPrimitive[]>> = {
  governance: [
    { tag: 'path', attrs: { d: 'M18 4.5l9.5 4v7.2c0 6.1-3.9 10.8-9.5 13.3-5.6-2.5-9.5-7.2-9.5-13.3V8.5z', fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
    { tag: 'path', attrs: { d: 'M13.6 17.8l3.1 3.1 5.8-6.2', stroke: 'currentColor' } },
  ],

  audit: [
    { tag: 'path', attrs: { d: 'M9 5.5h11l7 7v18H9z' } },
    { tag: 'path', attrs: { d: 'M20 5.5V12.5h7M13 17h9M13 21.5h6' } },
    { tag: 'circle', attrs: { cx: 24, cy: 25.5, r: 3.4, fill: 'var(--et-accent)', stroke: 'none' } },
    { tag: 'path', attrs: { d: 'M22.4 25.6l1.1 1.1 2-2.1', stroke: 'var(--et-bg)' } },
  ],

  egress: [
    { tag: 'circle', attrs: { cx: 17, cy: 19, r: 10.5 } },
    { tag: 'path', attrs: { d: 'M17 8.5c-2.8 2.9-4.2 6.4-4.2 10.5s1.4 7.6 4.2 10.5', opacity: 0.55 } },
    { tag: 'path', attrs: { d: 'M6.5 19h21', opacity: 0.55 } },
    { tag: 'path', attrs: { d: 'M21.5 14.5l6-6M22.5 8.5h5M27.5 8.5v5', stroke: 'var(--et-accent)' } },
  ],

  access: [
    { tag: 'path', attrs: { d: 'M12.5 16v-3.5a5.5 5.5 0 0 1 11 0V16' } },
    { tag: 'rect', attrs: { x: 9.5, y: 16, width: 17, height: 13, rx: 3.5, fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
    { tag: 'circle', attrs: { cx: 18, cy: 21.5, r: 1.8, fill: 'var(--et-accent)', stroke: 'none' } },
    { tag: 'path', attrs: { d: 'M18 23.3v3', stroke: 'var(--et-accent)' } },
  ],

  memory: [
    { tag: 'rect', attrs: { x: 8, y: 7, width: 20, height: 6, rx: 3 } },
    { tag: 'rect', attrs: { x: 8, y: 15, width: 20, height: 6, rx: 3, fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
    { tag: 'rect', attrs: { x: 8, y: 23, width: 20, height: 6, rx: 3 } },
  ],

  knowledge: [
    { tag: 'path', attrs: { d: 'M18 11c-2.6-2.4-7-2.9-10-1.4v18c3-1.5 7.4-1 10 1.4 2.6-2.4 7-2.9 10-1.4v-18c-3-1.5-7.4-1-10 1.4z' } },
    { tag: 'path', attrs: { d: 'M18 11.5v17.5', opacity: 0.55 } },
    { tag: 'path', attrs: { d: 'M23 9.5v6.5l2.5-1.7 2.5 1.7V9.5z', fill: 'var(--et-accent)', stroke: 'none' } },
  ],

  doctor: [
    { tag: 'path', attrs: { d: 'M5 19h6.5l2.8-7.5 4.5 15 3.2-9.5 1.8 2H31' } },
    { tag: 'circle', attrs: { cx: 17.8, cy: 11.5, r: 2.2, fill: 'var(--et-accent)', stroke: 'none' } },
  ],

  brand: [
    { tag: 'circle', attrs: { cx: 18, cy: 18, r: 11, opacity: 0.3 } },
    { tag: 'path', attrs: { d: 'M19.5 3L6.75 20.25H16.5L14.25 33 28.5 15.75h-9.75L19.5 3z', fill: 'var(--et-accent)', stroke: 'none' } },
  ],

  panel: [
    { tag: 'rect', attrs: { x: 7, y: 7, width: 9, height: 9, rx: 3.3 } },
    { tag: 'rect', attrs: { x: 20, y: 7, width: 9, height: 9, rx: 3.3, fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
    { tag: 'rect', attrs: { x: 7, y: 20, width: 9, height: 9, rx: 3.3 } },
    { tag: 'rect', attrs: { x: 20, y: 20, width: 9, height: 9, rx: 3.3 } },
  ],

  prompt: [
    { tag: 'path', attrs: { d: 'M6.5 9h11M6.5 15h11M6.5 21h6' } },
    { tag: 'path', attrs: { d: 'M20 26.5l7-7 3 3-7 7-4 .9.9-3.9z', fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
  ],

  /* 任务看板(57 号,2026-11-30):三列高度不等的看板,中列用强调色表示"进行中"。 */
  board: [
    { tag: 'rect', attrs: { x: 6, y: 7, width: 7, height: 22, rx: 2.5 } },
    { tag: 'rect', attrs: { x: 14.5, y: 7, width: 7, height: 15, rx: 2.5, fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
    { tag: 'rect', attrs: { x: 23, y: 7, width: 7, height: 10, rx: 2.5 } },
  ],
  // 领域专家开发助手:访谈卡(问题行+气泡尾)+ 装配节点(加号)。
  expert: [
    { tag: 'rect', attrs: { x: 6.5, y: 7, width: 23, height: 14, rx: 3.3 } },
    { tag: 'path', attrs: { d: 'M12 21v5l5-4' } },
    { tag: 'path', attrs: { d: 'M12 12.5h12M12 16.5h7' } },
    { tag: 'circle', attrs: { cx: 26, cy: 27, r: 4.5, fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
    { tag: 'path', attrs: { d: 'M26 25v4M24 27h4', stroke: 'var(--et-accent)' } },
  ],

  // 多模态生成(文生图 + 视频生成):画框 + 山景轮廓 + 强调色再生角标。
  media: [
    { tag: 'rect', attrs: { x: 6.5, y: 7.5, width: 23, height: 21, rx: 3.3 } },
    { tag: 'path', attrs: { d: 'M8.5 24l6-6.5 4.2 4.3 3.3-3.5 5.5 5.7' } },
    { tag: 'circle', attrs: { cx: 22.5, cy: 13.5, r: 2.5, fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
  ],

  /* 个人插件(「我的插件」卡片,2026-11-30):拼图块 = 可插拔件,
     强调色落在右侧凸榫——与恒灵插件卡片的双色语言同源。 */
  plugin: [
    { tag: 'path', attrs: { d: 'M9 8.5h5.5a2.5 2.5 0 0 1 5 0H25a1.5 1.5 0 0 1 1.5 1.5v4.5a2.5 2.5 0 0 1 0 5V25a1.5 1.5 0 0 1-1.5 1.5h-5a2.5 2.5 0 0 0-5 0H9A1.5 1.5 0 0 1 7.5 25v-5.5a2.5 2.5 0 0 0 0-5V10A1.5 1.5 0 0 1 9 8.5z' } },
    { tag: 'path', attrs: { d: 'M19.5 8.5a2.5 2.5 0 0 0-5 0', stroke: 'var(--et-accent)' } },
    { tag: 'circle', attrs: { cx: 22, cy: 18.5, r: 2.4, fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
  ],

  /* 用量统计(2026-12-01 补):三根不等高柱 + 基线(与界面图标 chart 同构),
     强调色落在最高的中柱顶——只点一处「当前口径」。 */
  stats: [
    { tag: 'path', attrs: { d: 'M7 28h22' } },
    { tag: 'path', attrs: { d: 'M11.5 28V20M18 28V12M24.5 28v-5' } },
    { tag: 'rect', attrs: { x: 15.4, y: 8, width: 5.2, height: 5.2, rx: 1.6, fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
  ],

  /* 参谋面板(2026-12-01 补):对话气泡 + 右下参谋节点(只读旁听、结论回写)。
     气泡尾在左下 = 旁路而非主线的语义;节点用强调色。 */
  adviser: [
    { tag: 'rect', attrs: { x: 6, y: 7, width: 21, height: 14, rx: 3.3 } },
    { tag: 'path', attrs: { d: 'M11.5 21v6l6-5' } },
    { tag: 'path', attrs: { d: 'M11 12.5h11M11 16.5h6.5' } },
    { tag: 'circle', attrs: { cx: 26, cy: 26, r: 5, fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
    { tag: 'path', attrs: { d: 'M26 23.6v4.8M23.6 26h4.8', stroke: 'var(--et-accent)' } },
  ],

  /* 移动端适配(2026-12-01 补):机身 + 底部导航条(三个点位),强调色落中间
     当前页——对应 shell.bottom 底部导航的真实形态。 */
  mobile: [
    { tag: 'rect', attrs: { x: 10.5, y: 5, width: 15, height: 26, rx: 3.6 } },
    { tag: 'path', attrs: { d: 'M14.5 9.5h7' } },
    { tag: 'circle', attrs: { cx: 15, cy: 25.5, r: 1.7 } },
    { tag: 'circle', attrs: { cx: 18, cy: 25.5, r: 1.7, fill: 'var(--et-accent)', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: 21, cy: 25.5, r: 1.7 } },
  ],

  /* 实时评测(2026-12-01 补):清单三行 + 右侧勾选节点(规则指标零模型成本
     判定「通过」);行线与勾形成「逐条核验」的读法。 */
  eval: [
    { tag: 'path', attrs: { d: 'M8 11.5h11M8 18h9M8 24.5h7' } },
    { tag: 'path', attrs: { d: 'M22.5 9h6.5M22.5 14h6.5', opacity: 0.35 } },
    { tag: 'circle', attrs: { cx: 25, cy: 24, r: 5, fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
    { tag: 'path', attrs: { d: 'M22.8 24.2l1.7 1.7 2.8-3.4', stroke: 'var(--et-accent)' } },
  ],

  /* 会话协作(2026-12-01 补):两个交叠的会话环 + 中央连接点——花名册/重叠
     告警的语义是「两两之间」。交叠区不描弧(弧标志位在 36 网格上易画歪),
     改用「两环 + 强调点」:点落在两圆心连线中点,读作「两条会话接上了」。 */
  presence: [
    { tag: 'circle', attrs: { cx: 14, cy: 18, r: 8.5 } },
    { tag: 'circle', attrs: { cx: 22, cy: 18, r: 8.5, opacity: 0.55 } },
    { tag: 'circle', attrs: { cx: 18, cy: 18, r: 3.4, fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
  ],

  /* 附件入口(2026-12-01 补):回形针(输入框工具行「附件」按钮本体)。
     两段半圆 U 弯的弦长 = 直径(6 与 4),sweep=1 在 y 轴向下的画布里为
     顺时针——底弯向下、内弯向上,几何可逐段核对;强调色落内臂尾端。 */
  attachment: [
    { tag: 'path', attrs: { d: 'M22 8V25A3 3 0 0 1 16 25V14A2 2 0 0 1 20 14V22' } },
    { tag: 'circle', attrs: { cx: 20, cy: 23.6, r: 1.7, fill: 'var(--et-accent-soft)', stroke: 'var(--et-accent)' } },
  ],
}

function escapeAttr(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

export function pluginArtSvg(name: PluginArtName, size = 36, className?: string): string {
  const cls = className === undefined ? '' : ` class="${escapeAttr(className)}"`
  return `<svg viewBox="0 0 36 36" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${cls}>${renderPrimitives(ART[name])}</svg>`
}
