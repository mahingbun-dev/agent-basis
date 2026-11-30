/**
 * 返回仲裁(56 号 §2.3):「关闭最上层」统一入口。
 *
 * 顺序(第一个命中即消费):
 *   1. 模态弹窗/菜单(设置弹窗、下拉、@ 候选)→ 派发 Escape(上游 useModalLayer
 *      与菜单都吃 Esc,一次 Esc 关一层);
 *   2. 全屏右栏(手机档自动全屏)→ 点收起钮([data-sidebar-right-toggle];Esc
 *      不关右栏——上游事实,rc.1/rc.5 一致);
 *   3. 左栏抽屉 → 派发 Escape(SidebarRoot useModalLayer);
 *   4. 都不命中 → 返回 false(调用方交还系统:Android 返回键默认行为)。
 *
 * 消费方:Capacitor 壳(阶段 4)把 Android backButton / iOS 边缘滑动接到
 * window.__eternaBack();Web 内部(Capacitor 缺席)不注册 popstate——桌面浏览器
 * 的返回钮语义是页面历史,不归本仲裁管。
 */
import { isDrawerMode } from './env.ts'

/** 仲裁依赖(DOM 定位;经参数注入便于测试)。 */
export interface BackArbiterDeps {
  readonly doc?: Document
  readonly dispatchEscape?: (doc: Document) => void
}

/** 派发 Escape 到可聚焦焦点(上游监听在 window,事件需能冒泡)。 */
export function defaultDispatchEscape(doc: Document): void {
  const target = doc.activeElement ?? doc.body
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
}

/** 执行一次「关闭最上层」。返回是否消费(未消费=应交给系统)。 */
export function closeTopmost(deps: BackArbiterDeps = {}): boolean {
  const doc = deps.doc ?? document
  const dispatchEscape = deps.dispatchEscape ?? defaultDispatchEscape
  // 1. 任何模态([data-shortcut-modal]=设置/侧栏对话框;上游菜单/浮层吃 Esc)。
  const modal = doc.querySelector('[data-shortcut-modal]')
  if (modal !== null) { dispatchEscape(doc); return true }
  // 2. 全屏右栏(rc.5 帧属性 data-rightbar-fullscreen;收起钮稳定属性锚)。
  const frame = doc.querySelector('[data-slot="root"]')?.firstElementChild ?? null
  const frameEl = frame instanceof HTMLElement ? frame : null
  if (frameEl?.hasAttribute('data-rightbar-fullscreen') === true) {
    const toggle = doc.querySelector<HTMLElement>('[data-sidebar-right-toggle]')
    if (toggle !== null) { toggle.click(); return true }
  }
  // 3. 左栏抽屉(帧属性判定,与 styles.ts 同源)。
  if (isDrawerMode(frameEl)) { dispatchEscape(doc); return true }
  return false
}

/** 安装仲裁:window.__eternaBack + Capacitor backButton(壳在位时)。返回 disposer。 */
export function installBackArbiter(win: Window = window, handle: () => boolean = () => closeTopmost()): () => void {
  const w = win as unknown as { __eternaBack?: () => boolean }
  w.__eternaBack = handle
  // Capacitor 桥(结构访问;Web 内无 window.Capacitor,自然跳过)。
  const cap = (win as unknown as {
    Capacitor?: {
      Plugins?: {
        App?: { addListener(event: string, listener: (data: unknown) => void): { remove: () => void } }
      }
    }
  }).Capacitor
  const listeners: { remove: () => void }[] = []
  const app = cap?.Plugins?.App
  if (app !== undefined) {
    listeners.push(app.addListener('backButton', () => { handle() }))
  }
  return () => {
    delete w.__eternaBack
    for (const listener of listeners) listener.remove()
  }
}
