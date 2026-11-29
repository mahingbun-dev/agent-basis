/**
 * 环境探测(56 号 §1 / §3):设备形态与软键盘。
 *
 * 设备形态:判定 = 上游帧属性 [data-sidebar-drawer](帧宽<768 的抽屉态,上游自己的
 * 判定,本包零重复)。发布到 <html data-eterna-device>,供后续自研面用 CSS 级联;
 * 同时把帧宽写到 --et-frame-width(平板分屏等场景的流式参考)。
 *
 * 软键盘:visualViewport 的收缩量即键盘遮挡(Android resizes-content 下收缩进布局
 * 视口,overlap≈0;iOS 布局视口不收缩,overlap=键盘高度)。发布 <html
 * data-eterna-keyboard> 与 --et-kb-overlap(styles.ts 用它收缩整帧)。
 * 真机(iOS 键盘姿态 / 安全区)待阶段 4 原生壳验收,仿真无法弹真键盘。
 */

/** 帧元素定位:AppFrame 是 [data-slot="root"] 渲染位置的子节点(rc.5 稳定结构)。 */
function frameElement(doc: Document): HTMLElement | null {
  const anchor = doc.querySelector('[data-slot="root"]')
  const frame = anchor?.firstElementChild
  return frame instanceof HTMLElement ? frame : null
}

/** 上游帧属性是否处于抽屉态(手机档)。 */
export function isDrawerMode(frame: HTMLElement | null): boolean {
  return frame !== null && frame.hasAttribute('data-sidebar-drawer')
}

/** 同步设备形态到 <html data-eterna-device>;返回是否处于手机档。 */
export function syncDevice(doc: Document = document): boolean {
  const frame = frameElement(doc)
  const drawer = isDrawerMode(frame)
  const width = frame?.getBoundingClientRect().width ?? 0
  const root = doc.documentElement
  root.dataset.eternaDevice = drawer ? 'phone' : width >= 1024 ? 'desktop' : 'tablet'
  if (width > 0) root.style.setProperty('--et-frame-width', `${Math.round(width)}px`)
  return drawer
}

/** 观察帧属性变化(抽屉态切换/帧宽变化)→ 同步设备形态。返回 disposer。 */
export function observeDevice(doc: Document = document, win: Window = window): () => void {
  const sync = () => { syncDevice(doc) }
  sync()
  const observer = new MutationObserver(sync)
  const frame = frameElement(doc)
  if (frame !== null) {
    observer.observe(frame, { attributes: true, attributeFilter: ['data-sidebar-drawer', 'style'] })
    win.addEventListener('resize', sync, { passive: true })
    return () => {
      observer.disconnect()
      win.removeEventListener('resize', sync)
    }
  }
  // 帧未挂载(boot 早期):等 body 子树长出后再挂一次。
  let detachFrame: (() => void) | null = null
  const bodyObserver = new MutationObserver(() => {
    const target = frameElement(doc)
    if (target === null) return
    bodyObserver.disconnect()
    observer.observe(target, { attributes: true, attributeFilter: ['data-sidebar-drawer', 'style'] })
    win.addEventListener('resize', sync, { passive: true })
    detachFrame = () => {
      observer.disconnect()
      win.removeEventListener('resize', sync)
    }
    sync()
  })
  bodyObserver.observe(doc.body, { childList: true, subtree: true })
  return () => {
    bodyObserver.disconnect()
    detachFrame?.()
  }
}

/** 键盘遮挡阈值:低于它视为误报(滚动条/地址栏收缩,手机竖屏常见 ~60px)。 */
const KEYBOARD_THRESHOLD = 120

/** 同步软键盘状态 → <html data-eterna-keyboard> 与 --et-kb-overlap。 */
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

/** 观察软键盘(resize+scroll 双事件;iOS 键盘动画两处都会触发)。返回 disposer。 */
export function observeKeyboard(win: Window = window, doc: Document = document): () => void {
  const sync = () => { syncKeyboard(win, doc) }
  sync()
  const vv = win.visualViewport
  if (vv === null) return () => { /* 无 visualViewport(老内核):跳过 */ }
  vv.addEventListener('resize', sync, { passive: true })
  vv.addEventListener('scroll', sync, { passive: true })
  return () => {
    vv.removeEventListener('resize', sync)
    vv.removeEventListener('scroll', sync)
  }
}
