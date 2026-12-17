/**
 * 环境探测(56 号 §1 / §3;WP2.5 起改接官方 uiResponsive 标准 props):
 *
 * 设备形态:不再自写帧宽阈值/`MutationObserver` 观察器。官方 `ui-responsive`
 * 把 `useMediaQuery(query)` 与 `useMobile()` 作为 root 标准 props 发给每个 Slot
 * 组件;`@eterna/mobile` 在 `shell.bottom` 组件里读取官方 shell 断点(上游
 * `ui-layout/src/client/columns.ts`:抽屉 768、自动折叠 1024),换算 phone / tablet /
 * desktop 发布到 `<html data-eterna-device>`;帧宽改由官方 `useDocumentViewport()`
 * 写入 `--et-frame-width`。底部导航的显示条件仍是上游帧属性
 * `[data-sidebar-drawer]` 的 CSS(与官方 shell 判定永远一致,不新增自己的媒体查询)。
 *
 * 软键盘:visualViewport 的收缩量即键盘遮挡(Android resizes-content 下收缩进布局
 * 视口,overlap≈0;iOS 布局视口不收缩,overlap=键盘高度)。是否挂监听由官方
 * `useMobile()` 判定(ui-responsive README:`useMobile` 只用于自动聚焦与软键盘等
 * 行为,布局断点用宽度媒体查询);桌面 UA 不装键盘监听。发布 `<html
 * data-eterna-keyboard>` 与 `--et-kb-overlap`(styles.ts 用它收缩整帧)。
 * 真机(iOS 键盘姿态 / 安全区)待阶段 4 原生壳验收,仿真无法弹真键盘。
 */

/** 上游 `ui-layout/src/client/columns.ts:21` SIDEBAR_DRAWER_BREAKPOINT(帧宽 <768 为抽屉态)。 */
export const SHELL_DRAWER_BREAKPOINT = 768
/** 上游 `ui-layout/src/client/columns.ts:25` SIDEBAR_AUTO_COLLAPSE(宽度 <1024 自动折叠)。 */
export const SHELL_DESKTOP_BREAKPOINT = 1024
/**
 * 官方 `useMediaQuery` 查询串。必须是固定常量:ui-responsive 按查询串在服务生命周期
 * 内缓存 MediaQueryList(README「已知限制」),不要用变化值拼接。
 */
export const PHONE_QUERY = `(max-width: ${SHELL_DRAWER_BREAKPOINT - 1}px)`
export const DESKTOP_QUERY = `(min-width: ${SHELL_DESKTOP_BREAKPOINT}px)`

/** 设备形态(只作环境发布;布局判定仍由上游帧属性负责)。 */
export type DeviceClass = 'phone' | 'tablet' | 'desktop'

/** 把官方 `useMediaQuery` 的两个答案换算成设备形态。 */
export function resolveDeviceClass(answers: { readonly phone: boolean; readonly desktop: boolean }): DeviceClass {
  if (answers.phone) return 'phone'
  return answers.desktop ? 'desktop' : 'tablet'
}

/** 同步设备形态到 `<html data-eterna-device>` 与帧宽变量 `--et-frame-width`。 */
export function applyDeviceState(doc: Document, device: DeviceClass, viewportWidth?: number): void {
  const root = doc.documentElement
  root.dataset.eternaDevice = device
  if (viewportWidth !== undefined && Number.isFinite(viewportWidth) && viewportWidth > 0) {
    root.style.setProperty('--et-frame-width', `${Math.round(viewportWidth)}px`)
  }
}

/** 上游帧属性是否处于抽屉态(手机档;返回仲裁第三层用,与 CSS 同锚)。 */
export function isDrawerMode(frame: HTMLElement | null): boolean {
  return frame !== null && frame.hasAttribute('data-sidebar-drawer')
}

/** 键盘遮挡阈值:低于它视为误报(滚动条/地址栏收缩,手机竖屏常见 ~60px)。 */
const KEYBOARD_THRESHOLD = 120

/** 同步软键盘状态 → `<html data-eterna-keyboard>` 与 `--et-kb-overlap`。 */
export function syncKeyboard(win: Window = window, doc: Document = document): void {
  const vv = win.visualViewport
  const root = doc.documentElement
  if (vv === null) { delete root.dataset.eternaKeyboard; root.style.removeProperty('--et-kb-overlap'); return }
  const overlap = Math.max(0, Math.round(win.innerHeight - vv.height - vv.offsetTop))
  if (overlap > KEYBOARD_THRESHOLD) {
    root.dataset.eternaKeyboard = 'on'
    root.style.setProperty('--et-kb-overlap', `${overlap}px`)
  } else {
    delete root.dataset.eternaKeyboard
    root.style.removeProperty('--et-kb-overlap')
  }
}

/** 清除软键盘状态(桌面 UA / 插件卸载时防止残留整帧收缩)。 */
export function clearKeyboard(doc: Document = document): void {
  const root = doc.documentElement
  delete root.dataset.eternaKeyboard
  root.style.removeProperty('--et-kb-overlap')
}

/** 观察软键盘(resize+scroll 双事件;iOS 键盘动画两处都会触发)。返回 disposer。 */
export function observeKeyboard(win: Window = window, doc: Document = document): () => void {
  const sync = () => { syncKeyboard(win, doc) }
  sync()
  const vv = win.visualViewport
  if (vv === null) return () => { clearKeyboard(doc) }
  vv.addEventListener('resize', sync, { passive: true })
  vv.addEventListener('scroll', sync, { passive: true })
  return () => {
    vv.removeEventListener('resize', sync)
    vv.removeEventListener('scroll', sync)
    clearKeyboard(doc)
  }
}
