import { describe, expect, it } from 'vitest'
import { BADGE_SCRIPT, renderLoginPage } from '../src/pages.ts'
import { injectBadge } from '../src/plugin.ts'

describe('登录页与门禁角标', () => {
  it('登录页:表单/品牌/原生密码输入/防重复', () => {
    const html = renderLoginPage()
    expect(html).toContain('登录')
    expect(html).toContain('恒灵')
    expect(html).toContain('<link rel="icon" href="data:image/svg+xml,%3Csvg')
    expect(html).toContain('id="password"')
    expect(html).not.toContain('pw-toggle')
    expect(html).toContain('go.disabled=true')
    // 可访问性:label 必须经 for/id 关联到输入框(读屏可报字段名)。
    expect(html).toContain('<label for="account">')
    expect(html).toContain('<label for="password">')
  })

  it('登录页不再含独立页入口(功能入口=设置弹窗)', () => {
    const html = renderLoginPage()
    expect(html).not.toContain('/manage')
    expect(html).not.toContain('/account')
  })

  it('门禁脚本:401 跳转在位;右上角身份角标已移除(账户入口=侧栏底部账户菜单)', () => {
    expect(BADGE_SCRIPT).toContain("location.replace('/login')")
    expect(BADGE_SCRIPT).not.toContain('/account')
    expect(BADGE_SCRIPT).not.toContain('/admin/users')
    expect(BADGE_SCRIPT).not.toContain('eterna-identity-badge')
    expect(BADGE_SCRIPT).not.toContain('退出')
  })

  it('门禁脚本:租户引导条+首屏落座兜底在位(拒绝监听/惰性输入框检测/点自己工作区行)', () => {
    expect(BADGE_SCRIPT).toContain('tenant/denied')
    expect(BADGE_SCRIPT).toContain('composerInert')
    expect(BADGE_SCRIPT).toContain('recoverSeat')
    expect(BADGE_SCRIPT).toContain('scheduleRecover')
  })

  it('落座兜底判定:查 composer 卡内编辑器,不得只查「选择工作区」aria(2026-11-30 回归)', () => {
    // rc.5 下 hero 工作区选择器即使已落座也保留 aria-label="选择工作区"——旧判定恒真,
    // 导致每次落在新会话首屏 1.2/3.5/7s 程序化点击(收起用户抽屉)+ 9s 整页 reload。
    // 判定必须以 [data-composer-card] 内有无编辑器为准;composerInert 函数体内不得再
    // 引用该 aria(它只允许出现在 recoverSeat 的按钮匹配之外的其他语义里)。
    const inert = BADGE_SCRIPT.slice(
      BADGE_SCRIPT.indexOf('function composerInert'),
      BADGE_SCRIPT.indexOf('function recoverSeat'),
    )
    expect(inert).toContain('[data-composer-card]')
    expect(inert).toContain("querySelector('textarea")
    expect(inert).not.toContain('选择工作区')
  })

  it('落座兜底判定:活跃面板页不当作未落座(2026-12-16 WP1.8 回归)', () => {
    // 面板页替换主区后 [data-composer-card] 缺席,旧 composerInert 恒真 → 登录后
    // 1.2/3.5/7s 的 recoverSeat 点「新建会话」把用户刚打开的面板抢回对话;
    // 9s 定时器还会整页 reload。活跃面板认上游 AppFrame [data-global-panel],并保留
    // 侧栏 PanelRow aria-current="page" + aria-label 兜底(底部「会话」按钮无 aria-label,
    // 未落座首屏两者都不会命中)。
    const inert = BADGE_SCRIPT.slice(
      BADGE_SCRIPT.indexOf('function composerInert'),
      BADGE_SCRIPT.indexOf('function recoverSeat'),
    )
    expect(inert).toContain('[data-global-panel]')
    expect(inert).toContain('button[aria-current="page"][aria-label]')
  })

  it('injectBadge:注入 </body> 前;无 </body> 追加尾部', () => {
    const withBody = injectBadge('<html><body>app</body></html>')
    expect(withBody).toContain('<script>')
    expect(withBody.indexOf('<script>')).toBeLessThan(withBody.indexOf('</body>'))
    const without = injectBadge('<html>plain')
    expect(without.endsWith('</script>')).toBe(true)
  })

  it('selectModel 即时回显:触发按钮 aria 双态都要命中(2026-12-01 回归)', () => {
    // 上游触发按钮未选模型时 aria 是「请选择模型」、已选时是「选择模型，当前 …」
    // (src/client/model-trigger.ts TRIGGER_PREFIXES 同一口径)。补丁原先只认后者,
    // 空会话/切预设后第一次选模的即时回显静默不生效。这是注入的字符串脚本不能
    // import,故在此钉住两处口径一致。
    const patch = BADGE_SCRIPT.slice(
      BADGE_SCRIPT.indexOf('api/session/selectModel'),
      BADGE_SCRIPT.indexOf('/permission 命令清单过滤'),
    )
    expect(patch).toContain("al.indexOf('选择模型')===0")
    expect(patch).toContain("al.indexOf('请选择模型')===0")
  })
})
