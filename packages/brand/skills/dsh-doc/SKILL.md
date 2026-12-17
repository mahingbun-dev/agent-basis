---
name: dsh-doc
description: Use when a task needs facts about EternaAgent itself, such as how a feature, setting, plugin, agent preset, tool, or Cordis API of the running installation works; when the user asks to design, review, build, install, enable, or debug an EternaAgent plugin, bundle, MCP connection, agent preset, plugin icon or detail page, or an EternaAgent tool definition or skill; and when upgrading a plugin or profile to a newer EternaAgent release. Loading it grants no permission to change files or the profile.
---

# EternaAgent documentation

<!-- EternaAgent 适配段(2026-11-18;上游 re-diff 重放时保留本段并重放替换): -->
<!-- EternaAgent 不提供 plugin_manager/plugin_market 工具(三方准入红线,工具行维持裁切)。 -->
<!-- 个人插件(工具 + 可选 UI 半边)走 install_personal_plugin 即时装载(免重启,仅本人会话可见); -->
<!-- UI 半边(dsh.client,2026-11-30 起)由「我的插件」宿主热加载,数据面走受限 ctx.http; -->
<!-- 全员可用走「我的插件」转内置(admin 审批);bundle 型需管理员手工 bundle 安装。 -->
<!-- 其余上游散文(segment 下方的 installation flow、references)仍适用于 bundle 形态的 -->
<!-- 设计参考;其中所有 install_bundle 指令在本部署中不可执行,替换为上述两条路径。 -->
<!-- 本 skill 是品牌化 fork(基线 dsh-v0.2.2-rc.5 + dsh-0.3.0-rc.2 dsh-doc 刷新):源文件位于 EternaAgent 仓库 -->
<!-- packages/brand/skills/dsh-doc;部署时经 @eterna/creation-skills(=packages/brand)装载。 -->
<!-- 2026-12-16 rc.2 刷新:工具名统一 cordis_inspect,新增 references/dsh-version.md;上游新增的 -->
<!-- dsh-upgrade-plugin 技能依赖已裁切的 plugin_manager/list_bundles/list_plugins,本部署不装载。 -->

**EternaAgent 安装路径(本部署唯一有效)**:插件作者到工作区 `plugins/<目录名>/`(契约见 `references/personal-tools.md`;纯工具模板 `templates/personal-tool/`,带界面模板 `templates/personal-ui/`),然后调用 `install_personal_plugin`(`dir`=目录名)——进程内即时装载,免审批免重启,仅本人会话可见,装完即用;UI 半边随清单热加载,数据面走 `ctx.http`(属主鉴权);全局可用让用户在设置弹窗「我的插件」发起转内置(管理员审批后即刻全员生效)。上游 `plugin_manager` 在 EternaAgent 已裁切,不要调用。

**交付时必须带显示元数据(2026-12-01 起)**:每件个人插件都要产出 `icon.svg`(36 网格双色线稿,`currentColor` + `var(--et-accent)`)、`locale/zh.json`(`meta.title` / `meta.description` / `meta.detail`)与 `docs/DETAIL.md`(三段式中文介绍:做什么 / 在哪用 / 停用后会怎样)。缺这些不会拒载,但用户在「我的插件」里只会看到通用拼图与目录名、点进详情也只有一句话——等于交付了一个别人看不懂的插件。口径见 `references/personal-tools.md` §「显示元数据」;两个模板都已带齐这三件套。

**UI 半边能直接执行(2026-12-02 定谳)**:带界面的个人插件**不是**「纯前端只读」。页面有两条真通路——① `callHttp()` 直连宿主半边 `ctx.http` 数据面(属主鉴权,读写都不经模型);② `ctx.get('eternaTenantRun').run('一句指令')` 把指令当用户消息发进当前对话,模型随即调用真工具,按钮因此能「点一下就跑」。**两条都不需要转内置**(转内置只改变谁看得见)。绝不要对用户说「页面无法调用插件的工具,只能转内置」——这是错的;配方见 `references/personal-tools.md` §「UI 半边的能力边界」,演示在 `templates/personal-ui/lib/client.js`。

Answer questions about EternaAgent from the documentation and source of the installed version, not from memory, and extend EternaAgent through bundles installed in the current profile.

Loading this skill does not authorize changes. Write bundle files, run mutating `plugin_manager` actions such as installing, enabling, disabling, or removing, or change a preset only when the user asks to change EternaAgent or its profile. For a question, design, or review, read-only lookups, including `list_plugins` and `list_bundles` within your tool permissions, remain available; report findings and leave files and the profile unchanged. A request for an image, widget, or decoration that does not target EternaAgent, such as its Web UI or profile, is not a request for an EternaAgent plugin; deliver the ordinary artifact the task asks for.

## Find facts in this order

1. Runtime inspection, when `cordis_inspect` is among your tools: exact Service methods and Event modes, a mounted plugin's Config schema and `packageDir`, the Tools this Agent can call, and live Client Slots and theme tokens.
2. The installed documentation and package sources, located as `references/locate-docs.md` describes.
3. When an answer depends on a live API that you can neither inspect nor read, state what remains unverified. Do not change a preset or the profile to gain tools.

## Read next

The files below live in this skill's base directory, which the `skill` tool reported, and the table is the complete list: do not enumerate that directory. Read them with the file-read tool, write copies into the workspace with the file-write tool, and verify a copy by reading it back. In Desktop the directory sits inside `app.asar`, which the file-read tool and the runtime that `references/locate-docs.md` describes can open; native utilities such as `ls`, `cat`, `cp`, and `cmp`, the glob and search tools, a `node` from `PATH`, and pnpm fail on it. Never install or syntax-check a template in place; copy its contents into the workspace first.

| Task | File |
|---|---|
| Find the installed version's documentation and package sources | `references/locate-docs.md` |
| Build, install, enable, or debug a plugin or bundle | `references/plugin-development.md` |
| Bundle manifest, locale resources, detail document, icons, installation, Host exports and Config | `references/host-plugin.md` |
| Read the running EternaAgent version; declare `engines.dsh` | `references/dsh-version.md` |
| Bundle descriptions, optional single-image details, locale paths and preview verification | `references/plugin-details.md` |
| Save plugin configuration or credentials | `references/configuration.md` |
| Web UI: Client manifest, module loader, slot registration | `references/ui-plugin.md` |
| Connect an MCP server through a configuration-only bundle | `references/mcp-bundle.md` |
| Choose extension points, contexts, and state mechanisms | `references/practices.md` |
| Share application operations between UI actions and agent tools | `references/user-actions.md` |
| Verify a page or panel, review its user experience, or work without browser control | `references/verification.md` |
| Draw icons and feature images | `references/artwork.md` |
| Create, change, or migrate an agent preset; choose Host or preset placement | `references/compositions.md` |
| Upgrade a plugin or profile to a newer EternaAgent release | `references/upgrading.md` |
| Loader patch dialect | `references/composition-reference.md` |
| Installable plugin packages, one table per package group | `references/packages.md` |
| Write an EternaAgent tool definition, skill, or multi-step workflow | `references/tool-design.md` |
| 个人插件契约(工具 + UI 半边 + 数据面 + 在对话里执行桥,本部署增量) | `references/personal-tools.md` |
| UI plugin template | `templates/decoration/package.json`, `templates/decoration/cordis.patch.yml`, `templates/decoration/index.js`, `templates/decoration/client.js`, `templates/decoration/locale`, `templates/decoration/docs/DETAIL.md`, `templates/decoration/docs/preview.svg`, `templates/decoration/icon.svg` |
| MCP bundle template | `templates/mcp/package.json`, `templates/mcp/cordis.patch.yml`, `templates/mcp/locale`, `templates/mcp/docs/DETAIL.md`, `templates/mcp/docs/preview.svg`, `templates/mcp/icon.svg` |
| 个人工具插件模板(本部署增量) | `templates/personal-tool/package.json`, `templates/personal-tool/index.js`, `templates/personal-tool/icon.svg`, `templates/personal-tool/locale`, `templates/personal-tool/docs/DETAIL.md` |
| 个人 UI 插件模板(本部署增量) | `templates/personal-ui/package.json`, `templates/personal-ui/index.js`, `templates/personal-ui/lib/client.js`, `templates/personal-ui/icon.svg`, `templates/personal-ui/locale`, `templates/personal-ui/docs/DETAIL.md` |

For an installed bundle the running EternaAgent version refuses to load, read `references/dsh-version.md` and `references/upgrading.md` directly and ask the administrator to fix its version declaration; 上游 `dsh-upgrade-plugin` 技能依赖已裁切的 `plugin_manager` 工具，未随本部署装载。
