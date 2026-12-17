/**
 * @eterna/mobile 浏览器半边(56 号 §10 / §11.2;WP2.5 接官方 uiResponsive):
 * 底部导航 + 环境探测 + 返回仲裁 + App 下载页。
 *
 * 注册面:shell.bottom(上游空闲席位,运行时实测零占用)与 sidebar.panellist +
 * main keyed(下载页,与 prompt-studio / board 同款配方)。其余全是副作用注入
 * (样式/仲裁),随插件 fiber 自撤——组件树零残留。
 *
 * 注入清单与 package.json dsh.client.inject 一致;`uiResponsive` 是官方
 * ui-responsive 服务(负责向每个 Slot 组件发布 useMediaQuery/useMobile 根标准
 * props,本包按官方 README 显式 inject 以便在其发布后启动并随其卸载);服务缺席
 * (layout/sidebarRight 未就绪或停用)逐项降级:导航按钮在,动作静默——适配层是
 * 增强面,不该因单服务竞态把会话主流程拖垮(adviser 同款纪律)。
 */
import { installBackArbiter } from './back.ts'
import { DownloadPage } from './download-page.tsx'
import { NS, en, zh } from './locales.ts'
import { MobileNav, NAV_SLOT, createNavInjected } from './nav.tsx'
import { DownloadNavIcon } from './nav-icons.tsx'
import { injectMobileStyles } from './styles.ts'
import type { MobileClientContext } from './client-types.ts'

export const inject = ['slots', 'locale', 'layout', 'sidebarRight', 'uiResponsive']

/** 下载页的面板 id（main keyed 槽 key 与 sidebar.panellist 条目 id 必须同值）。 */
export const APP_DOWNLOAD_PANEL_ID = 'eterna-mobile-app'

export function apply(ctx: MobileClientContext): () => void {
  const disposeStyles = injectMobileStyles()
  const disposeLocale = ctx.locale.register(NS, { zh, en })
  const t = ctx.locale.bind(NS)

  // 底部导航:shell.bottom 是 single/root 席位,上游默认组合为空(rc.5 运行时实测)。
  // inject 回调发放注入 face;组件随 slots 生命周期挂卸。
  const disposeNav = ctx.slots.inject(NAV_SLOT, () => ctx.slots.register(
    { name: NAV_SLOT, locale: NS, inject: () => createNavInjected(ctx, t) },
    MobileNav,
  ))

  // App 下载页:侧栏入口 + main keyed 页（key 与 id 同值,点击 layout.selectPanel(id) 切换）。
  // 数据面走同源 fetch /access/api/mobile-app/*（路由在 access）——本包不做服务端。
  const disposeEntry = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: APP_DOWNLOAD_PANEL_ID,
    order: 29,
    locale: NS,
    label: () => t('app.entry'),
  }, DownloadNavIcon))

  const disposePage = ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: APP_DOWNLOAD_PANEL_ID,
    inject: () => ({}),
  }, DownloadPage))

  // 设备形态(html data-eterna-device + --et-frame-width)与软键盘
  // (html data-eterna-keyboard + --et-kb-overlap)由 MobileNav 组件内的 React 副作用
  // 经官方 uiResponsive 标准 props 驱动(WP2.5);组件随本注册卸载时自动清理。

  // 返回仲裁:window.__eternaBack + Capacitor backButton(壳在位时)。
  const disposeBack = installBackArbiter()

  return () => {
    disposeBack()
    disposePage()
    disposeEntry()
    disposeNav()
    disposeLocale()
    disposeStyles()
  }
}
