<!-- EternaAgent 适配文档(2026-11-18;非上游文件,re-diff 重放时保留)。 -->

# Personal tool plugins(EternaAgent 个人工具插件契约)

个人插件 = `$DSH_HOME/workspaces/<账号>/plugins/<目录名>/` 下的一个目录,由 T6 装载器进程内装载(免重启)。装载后工具仅本人会话可见;他人会话/系统任务的工具目录不受影响。

## 目录契约(fail-closed,违反即拒载并在「我的插件」显示原因)

```
plugins/hello/
├── package.json     # { "name": "...", "version": "0.0.0", "type": "module", "main": "index.js" }
├── index.js         # Host 半边:export function apply(ctx) { ctx.tools.register({...}) }
├── lib/client.js    # 可选 UI 半边(闭包工厂工件,见下)
├── icon.svg         # 可选 显示元数据(见「显示元数据」)
├── locale/zh.json   # 可选 中文标题/说明/详情文件名
└── docs/DETAIL.md   # 可选 详情页正文
```

- `main` 必须指向 `.js`/`.mjs` 纯 JS(ESM 或 CJS 皆可;TS 先编译,不编译会被拒载)。
- 入口导出 `apply(ctx)`;可选 `inject`,允许 `tools` / `http` 的任意子集——越权(如 `webServer`、`llm`)拒载。
- `ctx` 是受限对象:**`ctx.tools.register(def)`**(自动加 `user_<账号>_` 名前缀 + 归属可见性;disposer 由装载器收管)与 **`ctx.http.register(path, handler)`**(插件自己的数据面,挂在 `/access/api/my-plugins/http`,按属主鉴权;handler 拿 `{ path, args, user }`)。没有 `ctx.webServer`/`ctx.reflect`/事件面——原始路由与服务注入不可用。
- manifest 带 `dsh.bundle.patch`(bundle)→ 拒载:patch/profile 行面不属个人层,这类走管理员 bundle 安装。
- **UI 半边(dsh.client,2026-11-30 起支持)**:`package.json` 声明 `dsh.client: { platform: "web", inject: [...] }` + `exports["./client"]` 指向构建好的 `lib/client.js`。工件仍是 `window.__ModuleLoader__.load({ id, factory })` 闭包工厂,但 **id 必须写成占位符 `"__ETERNA_TENANT_MODULE_ID__"`**(宿主服务时按 pluginId 改写;一键发布时改写为市场包名);调自家数据面时用 `"__ETERNA_TENANT_PLUGIN_ID__"` 拿业务 id。改客户端文件刷新页面即生效;改宿主半边需重新安装。
- 工具 `name` 须匹配 `^[\w][\w.-]{0,63}$`;同账号两插件撞工具名 → 后装者失败,先停用同名插件或改名。
- 工具 `parameters` 必须是**标准 JSON Schema(对象根)**:`{ type: 'object', properties: {…}, required: […] }`。
  写成裸属性映射(`{ who: { type: 'string' } }`)时装载器会代编译,但转内置/发布成 bundle 后不再经过
  装载器——裸映射顶层出现 `title`/`description` 等参数名会被严格供应商当作 JSON Schema 注解关键字,
  整条请求 400(2026-11-19 线上事故)。一律直接写对象根。

## UI 半边的能力边界(2026-12-02 定谳——**不要再对用户说「纯前端不能执行」**)

个人插件的 UI 半边是**完整客户端 cordis 插件**(宿主用 `loader.create` 装进根上下文,
不裁剪服务面)。「页面只能复制指令、想点一下就跑必须转内置」是**错的**,曾在本部署的
生产会话里被讲成平台事实。真实情况:

| 页面要做的 | 用哪条通路 | 需不需要转内置 |
|---|---|---|
| 读自己的数据、写自己的状态、跑本地计算 | `callHttp()` → 宿主半边 `ctx.http` 数据面(属主鉴权,不经模型) | 不需要 |
| 用会话里的工具与技能(检索、导入、生成、提交) | `ctx.get('eternaTenantRun').run(text)`——把一句指令当作**用户消息**发进当前对话,模型随即调用真工具 | 不需要 |
| 让全员都看到这个页面 | 「我的插件」→ 转内置 | 转内置只解决**可见范围**,与执行能力无关 |

「在对话里执行」桥的契约(access 客户端 `provide('eternaTenantRun', …)`):

```js
const bridge = ctx.get('eternaTenantRun')      // 缺席=旧壳,按钮应降级并提示刷新
const result = await bridge.run('读第 16 份文档', {
  sessionId: undefined,   // 可选:默认=当前渲染的对话(会话桥 → localStorage 导航快照)
  reveal: true,           // 默认 true:发送后切回对话视图
})
// → { ok: true, sessionId } | { ok: false, code, message }
//   code: 'empty' | 'no-session' | 'subagent' | 'prompt-failed'
```

- 它走的是**输入框发送同一条上游 RPC**(`session.prompt`,queue 模式),所以产物在对话里
  可见、可审计,权限就是这个用户自己的权限;租户边界由服务端 mux 策略按会话资源判定。
- 目标会话解析顺序:显式 `sessionId` → 会话桥(真正渲染中的主对话)→ `localStorage`
  导航快照。子会话(参谋面板/子代理聊天)不是执行面,一律拒绝。
- 没有可用会话时返回 `no-session`(不会替你新建会话);`run()` 永不 reject。
- 与 `references/user-actions.md` 的关系:那条「一个操作、两个调用者」的纪律仍然成立——
  同一动作既要给页面又要给模型独立调用时,宿主半边实现一次、UI 与工具各调它;
  `eternaTenantRun` 是给「只有模型能做」的能力(而页面需要一键触发)的补充通路。
- 仍需用户本人拍板的动作(工具审批、不可逆删除的二次确认)保持原样,不要用桥绕过。
- `templates/personal-ui/lib/client.js` 演示了两条通路(`callHttp` + `runInChat`),照抄它。

## 显示元数据(2026-12-01 起;强烈建议每件插件都产出)

三种形态在「我的插件」/「恒灵插件」里共用同一套卡片与详情页。元数据缺席**不会**导致
拒载,但卡片会退化成「通用拼图图标 + 目录名」,详情页只剩一句说明——用户看不出它是干什么的。

| 文件 | 作用 | 缺席时的退化 |
|---|---|---|
| `package.json` 的 `icon` | 卡片与详情页的图标(相对路径,留在插件目录内) | 回落内置的通用拼图 |
| `locale/zh.json` 的 `meta.title` / `meta.description` | 卡片标题与一句话说明(中文名优先) | 回落插件目录名 / 工具名列表 |
| `locale/zh.json` 的 `meta.detail` + `docs/DETAIL.md` | 详情页正文 | 依次回落 `docs/DETAIL.md` → `DETAIL.md` → `README.md` → `description` |

`icon` 只接受 **SVG / PNG / JPEG / WebP**,≤256 KiB,路径不得越出插件目录(`../` 与
指向目录外的 symlink 一律忽略)。图标请画成 **36 × 36 网格的双色线稿**:前景线用
`currentColor`,焦点元素用 `var(--et-accent)` / `var(--et-accent-soft)`——这样深浅主题
自动跟随。**不要写死色值,不要画背景方块**(卡片自己画外框),也不要用位图截图。

`locale` 的形状与上游 bundle 完全一致(`{ "meta": { "title", "description", "detail" } }`),
所以这些文件在插件转内置、发布成 bundle 后**直接被上游消费**,不用重写。`en.json` 可选,
但建议与 `zh.json` 成对;缺失时回落到 `package.json` 的 `description`。

`meta.detail` 是相对包根的 `/` 分隔路径,须以 `.md`/`.markdown` 结尾且不得越界。

详情正文的写作口径(三段式,中文散文):① 它做什么(能力面 + 边界)② 在哪里能看到或触发
(带确切 UI 标签,用户能照着复现)③ 停用后会失去什么、保留什么。只写实测可得的事实,
不编造功能与数字;上限 64 KiB,300–800 字最合适。支持 `##` 标题、段落、列表、行内 `code`
与 **粗体**——表格、图片、HTML 不渲染,不要写。

最小模板见 `templates/personal-tool/` 与 `templates/personal-ui/`(两者都带 `icon.svg`、
`locale/{zh,en}.json` 与 `docs/DETAIL.md` 可直接照抄改名)。

## 流程

1. 把插件写到当前用户工作区的 `plugins/<目录名>/`(该目录即安装位置,不搬移文件)。
2. 调用 `install_personal_plugin`,`dir`=目录名(或该目录绝对路径,必须仍在本人 plugins 目录内);`name` 缺省取目录名。
3. 读取输出:`已安装并装载 user:<账号>:<名>,工具即刻可用:user_<账号>_<工具名>` = 成功;`装载失败:<原因>` = 按原因修复文件后重新安装(同目录重装 = 原子替换,ESM 缓存已破除)。
4. 管理面:设置弹窗「我的插件」可启停/移除(全部即时生效);「转内置」发起全员发布(管理员审批)。

## 边界(诚实声明)

- 受限 ctx 不是沙箱:插件代码在本进程内受信执行(与宿主插件同信任级;防线=契约校验+归属可见性+审计+转内置人审)。
- UI 半边运行在浏览器壳里(与其它客户端插件同信任级):个人插件工件只下发给属主;转内置后下发给登录用户。
- UI 半边**不是**「纯前端只读」:它既能经 `ctx.http` 数据面直接读写,也能经 `eternaTenantRun` 桥让模型在对话里执行(见「UI 半边的能力边界」)。这两条**都不需要转内置**。
- 市场发布(`submit_plugin_to_market`)支持 UI 半边:工件保留、占位符改写为市场包名;使用个人数据面 `ctx.http` 的插件拒发(市场 bundle 没有该面);使用 `eternaTenantRun` 的工件发布后桥缺席,须自行降级。
- PTC/TS 运行时(workflow)产物不在装载范围。
- 最小模板:`templates/personal-tool/`(纯工具)与 `templates/personal-ui/`(工具 + 数据面 + 设置分区界面)。
