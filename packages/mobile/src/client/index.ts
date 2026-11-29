/**
 * @eterna/mobile 浏览器半边(56 号 §10):底部导航 + 环境探测 + 返回仲裁。
 *
 * 注册面:shell.bottom(上游空闲席位,运行时实测零占用)。其余全是副作用注入
 * (样式/探测/仲裁),随插件 fiber 自撤——组件树零残留。
 *
 * 注入清单与 package.json dsh.client.inject 一致;服务缺席(layout/sidebarRight/
 * shortcuts 未就绪或停用)逐项降级:导航按钮在,动作静默——适配层是增强面,
 * 不该因单服务竞态把会话主流程拖垮(adviser 同款纪律)。
 */
import { installBackArbiter } from './back.ts'
import { observeDevice, observeKeyboard } from './env.ts'
import { NS, en, zh } from './locales.ts'
import { MobileNav, NAV_SLOT, createNavInjected } from './nav.tsx'
import { injectMobileStyles } from './styles.ts'
import type { MobileClientContext } from './client-types.ts'

export const inject = ['slots', 'locale', 'layout', 'sidebarRight']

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

  // 环境探测:设备形态(html data-eterna-device + --et-frame-width)与软键盘
  // (html data-eterna-keyboard + --et-kb-overlap)。供本包样式与后续自研面级联。
  const disposeDevice = observeDevice()
  const disposeKeyboard = observeKeyboard()

  // 返回仲裁:window.__eternaBack + Capacitor backButton(壳在位时)。
  const disposeBack = installBackArbiter()

  return () => {
    disposeBack()
    disposeKeyboard()
    disposeDevice()
    disposeNav()
    disposeLocale()
    disposeStyles()
  }
}
