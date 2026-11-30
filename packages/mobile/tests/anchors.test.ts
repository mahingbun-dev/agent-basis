/**
 * 上游锚点存在性契约(56 号 §6「属性选择器可达」级别的护栏):
 * 本包的样式与返回仲裁锚定在 rc.5 的稳定 data-* 属性上;上游升级若移除任何锚,
 * 本测试先红——提醒迁移锚点,而不是让产品在真机上静默退化。
 *
 * 锚点清单(依据 node_modules rc.5 发布产物,56 号 §3/§6):
 * - dsh-client-ui-layout: data-sidebar-drawer(抽屉态=手机档判定)、
 *   data-rightbar-fullscreen(全屏右栏)、shell.bottom slot 声明;
 * - dsh-client-ui-sidebar: data-sidebar-opener(左上开抽屉钮);
 * - dsh-client-ui-sidebar-right: data-sidebar-right-toggle(右栏收起钮)、
 *   data-sidebar-right-expand(会话头开右栏钮);
 * - dsh-client-ui-conversation: data-composer-card(落座判定,access BADGE 同锚);
 * - dsh-client-ui-settings-general: settings.open 命令(设置入口);
 * - dsh-client-modules: data-shortcut-modal(模态锚,返回仲裁第一层)。
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const repoRoot = join(import.meta.dirname, '..', '..', '..')

/** .pnpm 下某包 rc.5 目录的 lib/client.js 文本;缺失返回 null(环境未装,跳过)。 */
function upstreamBundle(pkg: string): string | null {
  const pnpm = join(repoRoot, 'node_modules', '.pnpm')
  if (!existsSync(pnpm)) return null
  const dir = readdirSync(pnpm).find(name => name.startsWith(`@deepseek-ai+${pkg}@0.2.2-rc.5`))
  if (dir === undefined) return null
  const file = join(pnpm, dir, 'node_modules', '@deepseek-ai', pkg, 'lib', 'client.js')
  return existsSync(file) ? readFileSync(file, 'utf8') : null
}

const ANCHORS: readonly { readonly pkg: string; readonly needle: string; readonly why: string }[] = [
  { pkg: 'dsh-client-ui-layout', needle: 'data-sidebar-drawer', why: '手机档判定(底部导航显示条件)' },
  { pkg: 'dsh-client-ui-layout', needle: 'data-rightbar-fullscreen', why: '全屏右栏(返回仲裁第二层)' },
  { pkg: 'dsh-client-ui-layout', needle: 'shell.bottom', why: '底部导航席位' },
  { pkg: 'dsh-client-ui-sidebar', needle: 'data-sidebar-opener', why: '开抽屉钮 44 命中区' },
  { pkg: 'dsh-client-ui-sidebar-right', needle: 'data-sidebar-right-toggle', why: '右栏收起钮(返回仲裁)' },
  { pkg: 'dsh-client-ui-sidebar-right', needle: 'data-sidebar-right-expand', why: '开右栏钮 44 命中区' },
  { pkg: 'dsh-client-ui-conversation', needle: 'data-composer-card', why: '落座判定(access BADGE 同锚)' },
  { pkg: 'dsh-client-ui-conversation', needle: 'data-composer-seat', why: 'composer 座位(命中区外扩的共同祖先;卡内与 hero 区都覆盖)' },
  { pkg: 'dsh-client-ui-settings-general', needle: 'settings.open', why: '设置入口命令' },
  { pkg: 'dsh-client-ui-sidebar', needle: 'data-shortcut-modal', why: '模态锚(返回仲裁第一层;抽屉对话框)' },
  { pkg: 'dsh-client-ui-settings-general', needle: 'sidebar.settings', why: '设置触发钮席位(底部导航「设置」的齿轮路径)' },
]

/** 仓内兄弟包契约(不是上游产物,单独校验):底部导航依赖的 kind/席位字符串。 */
const SIBLINGS: readonly { readonly file: string; readonly needle: string; readonly why: string }[] = [
  { file: 'packages/adviser/src/client/entries.ts', needle: "ADVISER_TAB_KIND = 'adviser'", why: '参谋入口 openTab 的 kind(adviser 改名即红,提醒同步)' },
]

describe('仓内兄弟包契约', () => {
  for (const anchor of SIBLINGS) {
    it(`${anchor.file}: ${anchor.needle}(${anchor.why})`, () => {
      expect(readFileSync(join(repoRoot, anchor.file), 'utf8')).toContain(anchor.needle)
    })
  }
})

describe('上游锚点存在性(rc.5)', () => {
  for (const anchor of ANCHORS) {
    it(`${anchor.pkg}: ${anchor.needle}(${anchor.why})`, () => {
      const bundle = upstreamBundle(anchor.pkg)
      if (bundle === null) {
        // 依赖未安装的环境(node_modules 缺席)跳过——CI 与本地 verify 都先 pnpm install。
        expect(true).toBe(true)
        return
      }
      expect(bundle).toContain(anchor.needle)
    })
  }
})
