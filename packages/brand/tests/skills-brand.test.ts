/**
 * @eterna/brand skills 守卫(T21 B2):
 * - 基线 = 上游 dsh-0.3.0-rc.2 `packages/preset/agent-preset/skills/dsh-doc`(44 文件);
 * - 17 个上游 references 全部同步;品牌增量(personal-tools.md + personal-tool 模板)在位;
 * - 品牌扫描:DeepSeek Harness 0 命中;裸 DSH 品牌词 0 命中
 *   (DSH_HOME/DSH_PROFILE* 等运行时标识符、__DSH_BOOT__ 与 @deepseek-ai/* 包名保留);
 * - 旧 4 个 skill 目录(alpha.3 基线)已被 dsh-doc 取代,不得残留重复入口。
 *
 * 升级姿势:上游 skills/ 变更时把新基线文件清单同步到 UPSTREAM_FILES 并重放品牌替换。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const skillsRoot = join(import.meta.dirname, '..', 'skills')
const skillRoot = join(skillsRoot, 'dsh-doc')

/** rc.2 dsh-doc 基线 44 文件(1 SKILL + 17 references + 26 templates)。 */
const UPSTREAM_FILES = [
  'SKILL.md',
  'references/artwork.md',
  'references/composition-reference.md',
  'references/compositions.md',
  'references/configuration.md',
  'references/dsh-version.md',
  'references/host-plugin.md',
  'references/locate-docs.md',
  'references/mcp-bundle.md',
  'references/packages.md',
  'references/plugin-details.md',
  'references/plugin-development.md',
  'references/practices.md',
  'references/tool-design.md',
  'references/ui-plugin.md',
  'references/upgrading.md',
  'references/user-actions.md',
  'references/verification.md',
  'templates/decoration/client.js',
  'templates/decoration/cordis.patch.yml',
  'templates/decoration/docs/DETAIL.md',
  'templates/decoration/docs/preview.svg',
  'templates/decoration/icon.svg',
  'templates/decoration/index.js',
  'templates/decoration/locale/de.json',
  'templates/decoration/locale/en.json',
  'templates/decoration/locale/es.json',
  'templates/decoration/locale/fr.json',
  'templates/decoration/locale/ja.json',
  'templates/decoration/locale/pt.json',
  'templates/decoration/locale/ru.json',
  'templates/decoration/package.json',
  'templates/mcp/cordis.patch.yml',
  'templates/mcp/docs/DETAIL.md',
  'templates/mcp/docs/preview.svg',
  'templates/mcp/icon.svg',
  'templates/mcp/locale/de.json',
  'templates/mcp/locale/en.json',
  'templates/mcp/locale/es.json',
  'templates/mcp/locale/fr.json',
  'templates/mcp/locale/ja.json',
  'templates/mcp/locale/pt.json',
  'templates/mcp/locale/ru.json',
  'templates/mcp/package.json',
] as const

/** 本部署品牌增量(非上游文件;重放时保留)。
 *  2026-12-01:两个个人插件模板补显示元数据三件套(icon + locale + docs/DETAIL.md)
 *  ——用户要求「所有渠道插件都有主题图标、都能点进详情看中文介绍」,创造模式产出
 *  的插件必须同样带齐,否则装进「我的插件」就退化成通用拼图 + 目录名。 */
const BRAND_FILES = [
  'references/personal-tools.md',
  'templates/personal-tool/package.json',
  'templates/personal-tool/index.js',
  'templates/personal-tool/icon.svg',
  'templates/personal-tool/locale/zh.json',
  'templates/personal-tool/locale/en.json',
  'templates/personal-tool/docs/DETAIL.md',
  'templates/personal-ui/package.json',
  'templates/personal-ui/index.js',
  'templates/personal-ui/lib/client.js',
  'templates/personal-ui/icon.svg',
  'templates/personal-ui/locale/zh.json',
  'templates/personal-ui/locale/en.json',
  'templates/personal-ui/docs/DETAIL.md',
] as const

/** 已被 dsh-doc 取代的 alpha.3 基线 skill 目录。 */
const SUPERSEDED_SKILLS = [
  'agent-experience',
  'cordis-composition-reference',
  'cordis-plugin-development',
  'editing-cordis-compositions',
] as const

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...walk(path))
    else out.push(path)
  }
  return out
}

const skillFiles = walk(skillRoot).map(path => relative(skillRoot, path).split('\\').join('/'))

describe('brand skills: rc.2 dsh-doc 基线', () => {
  it('44 个上游文件全部在位(路径逐一对齐)', () => {
    expect(UPSTREAM_FILES).toHaveLength(44)
    for (const file of UPSTREAM_FILES) {
      expect(existsSync(join(skillRoot, file)), `missing ${file}`).toBe(true)
    }
  })

  it('17 个上游 references 同步,另有 1 份本部署增量', () => {
    const upstreamRefs = UPSTREAM_FILES.filter(file => file.startsWith('references/'))
    expect(upstreamRefs).toHaveLength(17)
    const brandRefs = skillFiles.filter(file => file.startsWith('references/'))
    expect(brandRefs.sort()).toEqual([...upstreamRefs, 'references/personal-tools.md'].sort())
  })

  it('品牌增量文件在位(personal-tools 契约 + 最小模板)', () => {
    for (const file of BRAND_FILES) {
      expect(existsSync(join(skillRoot, file)), `missing ${file}`).toBe(true)
    }
    const contract = readFileSync(join(skillRoot, 'references/personal-tools.md'), 'utf8')
    expect(contract).toContain('install_personal_plugin')
  })

  it('SKILL.md frontmatter name=dsh-doc,且 Read next 覆盖个人工具增量', () => {
    const skill = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8')
    expect(skill.startsWith('---\nname: dsh-doc\n')).toBe(true)
    expect(skill).toContain('references/personal-tools.md')
    expect(skill).toContain('templates/personal-tool/')
    expect(skill).toContain('install_personal_plugin')
    // 2026-12-01:显示元数据是交付必备项,提示必须出现在 SKILL 正文里
    expect(skill).toContain('locale/zh.json')
    expect(skill).toContain('docs/DETAIL.md')
  })

  it('模板的显示元数据三件套可用(icon 合规 + locale 三字段 + 详情三段式)', () => {
    for (const template of ['personal-tool', 'personal-ui']) {
      const root = join(skillRoot, 'templates', template)
      // ① icon:36 网格 SVG,只用 currentColor 与 --et-accent 令牌,零字面色值
      const icon = readFileSync(join(root, 'icon.svg'), 'utf8')
      expect(icon, `${template} icon 网格`).toContain('viewBox="0 0 36 36"')
      expect(icon, `${template} icon 必须用令牌而非字面色值`).not.toMatch(/#[0-9a-f]{3,8}\b/iu)
      expect(icon).toContain('currentColor')
      // ② locale:title/description/detail 三字段齐备且是中文,detail 指向存在的文件
      const locale = JSON.parse(readFileSync(join(root, 'locale/zh.json'), 'utf8')) as { meta?: Record<string, string> }
      const meta = locale.meta ?? {}
      expect(meta.title, `${template} 缺 meta.title`).toBeDefined()
      expect(meta.description, `${template} 缺 meta.description`).toBeDefined()
      expect(meta.detail, `${template} 缺 meta.detail`).toBeDefined()
      expect(/[\u4E00-\u9FFF]/u.test(`${meta.title}${meta.description}`)).toBe(true)
      expect(existsSync(join(root, meta.detail ?? '')), `${template} 的 meta.detail 指向不存在的文件`).toBe(true)
      // ③ 详情正文:三段式小节齐备(做什么 / 在哪用 / 停用后会怎样)
      const detail = readFileSync(join(root, 'docs/DETAIL.md'), 'utf8')
      for (const heading of ['它做什么', '在哪里用', '停用后会怎样']) {
        expect(detail, `${template} 详情缺小节「${heading}」`).toContain(heading)
      }
      // ④ manifest 必须声明 icon 并把三件套登记进 files(否则发布时被 npm 裁掉)
      const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { icon?: string; files?: string[] }
      expect(manifest.icon).toBe('icon.svg')
      expect(manifest.files).toContain('icon.svg')
      expect(manifest.files).toContain('locale')
      expect(manifest.files).toContain('docs')
    }
  })

  it('旧 4 个 skill 目录已移除(不残留重复入口)', () => {
    for (const name of SUPERSEDED_SKILLS) {
      expect(existsSync(join(skillsRoot, name)), `stale skill dir ${name}`).toBe(false)
    }
  })

  it('文档中引用的 references/templates 路径全部存在(上游 skills.spec 同款)', () => {
    for (const file of skillFiles) {
      const text = readFileSync(join(skillRoot, file), 'utf8')
      for (const match of text.matchAll(/`((?:references|templates)\/[^`]+)`/g)) {
        const cited = match[1] ?? ''
        expect(existsSync(join(skillRoot, cited)), `${file}: ${cited}`).toBe(true)
      }
    }
  })

  it('文档不提退休 skill 名(上游 rc.5 把 4 skill 收敛为 dsh-doc)', () => {
    const retired = /cordis-plugin-development|editing-cordis-compositions|cordis-composition-reference|agent-experience/u
    const hits = skillFiles.filter(file => retired.test(readFileSync(join(skillRoot, file), 'utf8')))
    expect(hits).toEqual([])
  })
})

describe('brand skills: 品牌扫描 0 命中', () => {
  const files = walk(skillsRoot)

  it('DeepSeek Harness 0 命中', () => {
    const hits = files.filter(file => readFileSync(file, 'utf8').includes('DeepSeek Harness'))
    expect(hits.map(file => relative(skillsRoot, file))).toEqual([])
  })

  it('裸 DSH 品牌词 0 命中(标识符/包名豁免)', () => {
    // 词位边界:DSH_HOME / DSH_PROFILE* / DSH_INSTALL_DIR / DSH_NODE_EXECUTABLE /
    // __DSH_BOOT__ 与 @deepseek-ai/dsh-* 中的 DSH 不算品牌词(均为真实运行时标识符)。
    const standalone = /(?<![A-Za-z0-9_$@-])DSH(?![A-Za-z0-9_-])/
    const hits: string[] = []
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      if (standalone.test(text)) hits.push(relative(skillsRoot, file))
    }
    expect(hits).toEqual([])
  })

  it('裸 DSH 标识符保留(证明扫描未误伤真实变量名)', () => {
    const contract = readFileSync(join(skillRoot, 'references/personal-tools.md'), 'utf8')
    expect(contract).toContain('$DSH_HOME')
    expect(readFileSync(join(skillRoot, 'references/locate-docs.md'), 'utf8')).toContain('DSH_INSTALL_DIR')
  })
})
