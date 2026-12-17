/**
 * 上游锚点存在性契约(56 号 §6「属性选择器可达」级别的护栏):
 * 本包的样式与返回仲裁锚定在目标 dsh 版本的稳定 data-* 属性上;上游升级若移除任何锚,
 * 本测试先红——提醒迁移锚点,而不是让产品在真机上静默退化。
 *
 * 锚点清单(依据 node_modules 目标版本发布产物,56 号 §3/§6):
 * - dsh-client-ui-layout: data-sidebar-drawer(抽屉态=手机档判定)、
 *   data-rightbar-fullscreen(全屏右栏)、shell.bottom slot 声明;
 * - dsh-client-ui-sidebar: data-sidebar-opener(左上开抽屉钮);
 * - dsh-client-ui-sidebar-right: data-sidebar-right-toggle(右栏收起钮)、
 *   data-sidebar-right-expand(会话头开右栏钮);
 * - dsh-client-ui-conversation: data-composer-card(落座判定,access BADGE 同锚);
 * - dsh-client-ui-settings-general: settings.open 命令(设置入口);
 * - dsh-client-modules: data-shortcut-modal(模态锚,返回仲裁第一层);
 * - dsh-client-ui-responsive: uiResponsive 服务与 mediaQuery/useMobile 根标准组件
 *   (WP2.5 环境探测/断点/键盘门控的官方 hooks 来源)。
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const repoRoot = join(import.meta.dirname, '..', '..', '..')
const PNPM_ROOT = join(repoRoot, 'node_modules', '.pnpm')
const HAS_PNPM_ROOT = existsSync(PNPM_ROOT)

/** 目标 dsh 版本(根 devDeps 事实源,缺失回退 pnpm-workspace.yaml catalog;不读产品 VERSION)。 */
function resolveTargetDshVersion(): string {
  const exact = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
  try {
    const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      devDependencies?: Record<string, string>
    }
    const spec = manifest.devDependencies?.['@deepseek-ai/dsh']
    if (typeof spec === 'string' && exact.test(spec)) return spec
  } catch { /* 回退 catalog */ }
  const lines = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8').split('\n')
  const start = lines.findIndex(line => /^catalog:\s*$/.test(line))
  if (start !== -1) {
    for (let i = start + 1; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (/^\S/.test(line)) break
      const match = line.match(/^\s{2}'?@deepseek-ai\/dsh'?\s*:\s*([^\s#]+)\s*(?:#.*)?$/)
      const version = match?.[1]
      if (version !== undefined && exact.test(version)) return version
    }
  }
  throw new Error('无法从根 package.json devDependencies["@deepseek-ai/dsh"] 或 pnpm-workspace.yaml catalog 解析目标 dsh 版本')
}

const TARGET_DSH_VERSION = resolveTargetDshVersion()

/** .pnpm 下某包目标版本目录的 lib/client.js 文本;缺失返回 null(.pnpm 根存在时由用例判失败)。 */
function upstreamBundle(pkg: string): string | null {
  const prefix = `@deepseek-ai+${pkg}@${TARGET_DSH_VERSION}`
  const dir = readdirSync(PNPM_ROOT).find(name => name === prefix || name.startsWith(`${prefix}_`))
  if (dir === undefined) return null
  const file = join(PNPM_ROOT, dir, 'node_modules', '@deepseek-ai', pkg, 'lib', 'client.js')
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
  { pkg: 'dsh-client-ui-responsive', needle: 'uiResponsive', why: '官方 uiResponsive 服务名(本包 client inject 依赖)' },
  { pkg: 'dsh-client-ui-responsive', needle: 'mediaQuery', why: 'useMediaQuery 根标准 hook 源(keyedHooks.mediaQuery)' },
  { pkg: 'dsh-client-ui-responsive', needle: 'useMobile', why: 'useMobile 根标准 prop(软键盘行为门控)' },
  { pkg: 'dsh-client-ui-responsive', needle: 'provideRoot', why: '根标准 props 发布通道' },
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

if (!HAS_PNPM_ROOT) {
  // 仅环境缺少依赖安装根时允许 skip;.pnpm 存在但目标版本包缺失必须失败(下方断言)。
  console.warn(`anchors: 跳过上游锚点断言(环境原因:${PNPM_ROOT} 不存在,依赖未安装)`)
}

describe(`上游锚点存在性(目标版本 ${TARGET_DSH_VERSION})`, () => {
  for (const anchor of ANCHORS) {
    const run = HAS_PNPM_ROOT ? it : it.skip
    run(`${anchor.pkg}: ${anchor.needle}(${anchor.why})`, () => {
      const bundle = upstreamBundle(anchor.pkg)
      expect(bundle, `${anchor.pkg}@${TARGET_DSH_VERSION} 的 lib/client.js 缺失(.pnpm 存在时禁止静默通过)`).not.toBeNull()
      expect(bundle as string).toContain(anchor.needle)
    })
  }
})
