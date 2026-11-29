/**
 * 底部导航(56 号 §2.1):注册在上游空闲席位 shell.bottom。
 *
 * 四个入口全部**驱动上游**,不自建导航栈:
 * - 会话 → ctx.layout.selectPanel(null)(rc.5 ILayout:回会话);
 * - 面板 → ctx.layout.toggleSidebar()(抽屉里是上游完整的面板清单,带真实图标
 *   与本地化标签——本包不做面板清单镜像:标签属各插件 locale,镜像即漂移源);
 * - 参谋 → ctx.sidebarRight.openTab(ADVISER_TAB_KIND)(adviser 停用时静默);
 * - 设置 → ctx.shortcuts.invoke('settings.open', …)(上游注册的命令,菜单同源)。
 *
 * 高亮:静态落在「会话」(导航是启动器不是视图切换器;面板/参谋/设置都是浮层,
 * 无持久视图态可标)。面板信息(panelInfo)只有 activePanelId,不足以表达
 * 「当前在哪个浮层」——不假装精确,不标 aria-current 到浮层入口。
 */
import type { JSX } from 'react'
import { Icon } from '@eterna/ui/icons'
import type { MobileClientContext, MobileNavInjected } from './client-types.ts'

/** 底部导航注册名(shell.bottom 席位内唯一;重复注册由 slots 幂等语义兜底)。 */
export const NAV_SLOT = 'shell.bottom'

/** 导航项(顺序即呈现顺序)。 */
const ITEMS: readonly { readonly id: string; readonly labelKey: string; readonly icon: Parameters<typeof Icon>[0]['name'] }[] = [
  { id: 'sessions', labelKey: 'tab.sessions', icon: 'list' },
  { id: 'panels', labelKey: 'tab.panels', icon: 'grid' },
  { id: 'adviser', labelKey: 'tab.adviser', icon: 'comment' },
  { id: 'settings', labelKey: 'tab.settings', icon: 'settings' },
]

/** 组装注入 face(slots.register 的 inject 回调返回值)。 */
export function createNavInjected(ctx: MobileClientContext, t: (key: string) => string): MobileNavInjected {
  /**
   * 设置触发钮:AccountLauncher(access)渲染在 sidebar.settings 席位内,抽屉内容
   * 「stays mounted while hidden」(上游 ui-layout 契约)——抽屉关着也在 DOM 里,
   * 程序化 click 即走真实上游路径,与真人点击同一条代码路。
   * 为什么不走 ctx.shortcuts:注入的 shortcuts 是编辑面(无 invoke);settings.open
   * 命令的快捷键按 UA 平台查表(iOS 无 web 绑定),合成键盘事件不可靠。
   */
  const openSettingsViaTrigger = (): void => {
    const seat = document.querySelector('[data-slot="sidebar.settings"]')
    const gear = seat !== null
      ? [...seat.querySelectorAll('button')].find(node => /设置/u.test(node.getAttribute('aria-label') ?? '')) ?? seat.querySelector('button')
      : null
    if (gear === null) { console.warn('[mobile] 设置入口失败:sidebar.settings 席位或触发钮缺席'); return }
    gear.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  }
  return {
    t,
    actions: {
      showConversation: () => { ctx.layout?.selectPanel(null) },
      openPanels: () => { ctx.layout?.toggleSidebar() },
      openAdviser: () => {
        // openTab 参数 = tab **kind**(adviser entries.ts 的 ADVISER_TAB_KIND='adviser';
        // '@eterna/adviser/panel' 是类型 id,不是 kind)。adviser 停用时类型缺席,
        // openTab 会 throw——告警而非静默(catch 掩盖接线错误,本仓前科)。
        try { ctx.sidebarRight?.openTab('adviser') }
        catch (cause) { console.warn('[mobile] 参谋入口失败(其它入口不受影响):', cause) }
      },
      openSettings: () => { openSettingsViaTrigger() },
    },
  }
}

/** 底部导航组件(shell.bottom 席位正文;props 由框架发放 inject face)。 */
export function MobileNav(props: { readonly t?: MobileNavInjected['t']; readonly actions?: MobileNavInjected['actions'] }): JSX.Element | null {
  const { t, actions } = props
  if (t === undefined || actions === undefined) return null
  return (
    <nav className='et-m-nav' aria-label={t('nav.label')}>
      {ITEMS.map((item, index) => (
        <button
          key={item.id}
          type='button'
          className={`et-m-nav-item${index === 0 ? ' is-active' : ''}`}
          aria-current={index === 0 ? 'page' : undefined}
          onClick={() => {
            if (item.id === 'sessions') actions.showConversation()
            else if (item.id === 'panels') actions.openPanels()
            else if (item.id === 'adviser') actions.openAdviser()
            else actions.openSettings()
          }}
        >
          <Icon name={item.icon} size={22} />
          <span>{t(item.labelKey)}</span>
        </button>
      ))}
    </nav>
  )
}
