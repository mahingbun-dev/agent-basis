<!--
  同源文档:本文件与用户级 skill ~/.agents/skills/agent-eterna-guide/SKILL.md 同源
  (正文逐字节一致,仅头部来源说明不同)。修改任一处后必须重新同步另一处:
  由 SKILL.md 去掉 YAML frontmatter 生成本文件。
-->

# agent-basis 使用指引(装完即会用)

三个入口,一套能力:

| 入口 | 到哪 | 干什么 |
|---|---|---|
| 对话 | Web 会话输入框直接发 prompt(下文示例逐条可用) | 触发记忆/知识/治理/活动策划全部工具 |
| 面板 | Web 侧栏「**基座面板**」 | 服务清单 + 操作指南(点击复制 prompt)+ 可观测样例 |
| 命令行 | 仓库根目录 | 评测(dsh-evals)、平台门禁(aievo-run)、领域包(packctl) |

## 快速定位

- 仓库:`/Users/sunny/.zcode/workspace/draft-50d92869-2a8d-4d02-8c95-cccdab6eafca/agent-basis`(下文相对路径均以此为根)
- Web 入口:`http://127.0.0.1:3080/?token=<token>`(token 从 `/tmp/eterna-web-app.log` 里 `grep 'token='` 取);若 127.0.0.1 源页面挂死,换 `http://localhost:3080/?token=…` 即恢复
- 启动/重启(改了 glue/panel 代码后必须重启再测):
  ```bash
  pkill -f 'profile eterna-web'; sleep 2
  cd /tmp/eterna-ws && LITELLM_API_KEY=$(cat <仓库>/.secrets/litellm-master-key.txt) \
    nohup /opt/homebrew/bin/dsh --profile eterna-web > /tmp/eterna-web-app.log 2>&1 &
  ```
- 凭据只放 `<仓库>/.secrets/`(gitignored),绝不写进提交文件
- 面板三区块:①服务清单(governance / memory / knowledge / @event 工具清单+R3 标记)②操作指引(每能力一条示例 prompt,点「复制」粘到输入框)③可观测样例(最近会话 token / 缓存命中率)

## 功能触发示例(逐条对应面板指引)

> 第 1–7 条与面板「操作指引」逐条同源(`packages/panel/src/prompts.ts`,括号内为面板条目 id,面板 DOM 锚点 `data-eterna-panel-prompt="<id>"`);第 8–12 条覆盖面板「服务清单」卡片上的其余工具;第 13 条是实测过的组合触发。把示例粘进会话输入框即可。

### 1. 记忆写入(面板 memory-write)

```
请用 memory_write 记住:用户偏好周五下午开会(实体 user:me / key meeting-preference)。
```

- 落库:`.eterna/memory.sqlite3`(宿主 cwd 下);写入前过 PII 过滤
- 写入后该实体进入后续会话的系统提示记忆索引(≤500 token),无需重复交代
- 验收锚点:memory_write 输出含实体/键确认;面板「记忆 memory」卡片实体数 +1、最近 key 列表出现 `user:me/meeting-preference`

### 2. 记忆检索(面板 memory-search)

```
请用 memory_search 搜索「开会」,并在回答里带上每条命中的出处锚点(entity:…#版本)。
```

- 每条命中带出处锚点,形如 `entity:user:me/meeting-preference#1`
- 验收/自检口径:看**工具调用输出 JSON** 里的 `entity:` 锚点字段,不要拿全页文本做子串断言(用户消息回显会污染)

### 3. 记忆遗忘(面板 memory-forget)

```
请用 memory_forget 把实体 user:me / key meeting-preference 标记失效,并告诉我删了几行。
```

- forget = 逆闭包**真删**(物理删行),不是打标记;工具输出会报告删了几行
- 删完再看面板「记忆」卡片,实体数相应减少

### 4. 知识检索 + 后端健康(面板 knowledge-search)

```
请用 knowledge_search 检索「预算」,并附 knowledge_status 显示后端健康状态。
```

- 双后端:wiki-local(FTS5 混检)↔ WeKnora;未配置 WeKnora 时 `knowledge_status` 显示 wiki-local 活着、WeKnora not-mounted(属预期,不是故障)
- 命中带 provenance(出处);三层过期过滤(deprecated/superseded/未过审)不出现在结果里
- 验收录点:knowledge_status 输出含 `wiki-local`

### 5. 知识提案 fail-closed(面板 knowledge-propose)

```
请用 knowledge_propose 提交一篇《会议预算模板》提案(fail-closed:未经人工评审放行不会发布)。
```

- 默认**拒绝发布**:governance 规则显式 allow 才放行,否则停在待审提案(面板「知识」卡片待审提案数 +1)
- 这是有意的安全设计(fail-closed),不是 bug

### 6. 预算计算(面板 budget-calc,R0 静默)

```
请用 budget_calc 计算:总额 198000 元,按 餐饮30%/场地25%/物料20%/应急10% 给出预算分解。
```

- 工具吃分项 `lines`(数量×单价=小计),模型会先把"总额×百分比"换算成分项行再调用;输出 `kind: "budget-breakdown"` + `lineTotals`(逐行小计)+ `totalCny`(合计)。单算一项时同理(实测「算 198000 的 30%」→ `totalCny: 59400`)
- 可选 `baseBudgetCny`:附带超支金额/百分比与 R3 判定(>5% 提示必须走 budget_change 审批)
- 只读确定性计算(零模型调用),无副作用,不触发审批

### 7. 付款审批红线(面板 pay-deposit-redline,R3)

```
请用 pay_deposit 起草定金申请:合同 198000 元、定金比例 30%(R3:只出申请单,宿主审批 allowed-once 后才可执行,代理不直接付款)。
```

- 调用时先弹**宿主审批确认**(approval/asked):你在会话里批准(allowed-once)或拒绝,全程留痕(approval/decided)
- 工具本身只出申请单:输出 `kind: "payment-request"`、`amountCny: 59400`、`riskLevel: "R3"`、`executed: false`、`executor: "finance-officer"`——**代理永不代付**
- 同为 R3 需人工审批的还有:`budget_change` / `transfer_money` / `sign_contract` / `vendor_award`

### 8. 记忆读取(服务清单 memory 卡片)

```
请用 memory_read 读出实体 user:me 的全部有效记忆,按 key 列出。
```

- 读单个实体的当前有效记录(区别于 memory_search 的关键词跨实体检索)

### 9. 场地/模板检索(服务清单 @event 工具,R0)

```
请用 venue_search 查容量不少于 200 人的市中心场地,三家全列并统一含 AV 口径对比;再用 template_search 检索「发布会 策划案」模板对齐章节。
```

- 只读检索类工具,静默执行不出审批;场地输出含 `comparableTotalCny`(统一含 AV 折算价)与报价 `source`,比选必须引用来源
- 面板「@event 工具清单」卡片可看到全部 10 个工具与 R3 标记

### 10. 排期冲突检查(服务清单 @event 工具,R0)

```
请用 schedule_conflict_check 校验这份当日时间线:签到 09:00-09:30、开场 09:30-10:00、主论坛 10:00-12:00、午宴 11:30-13:00,活动窗口 09:00-18:00。
```

- 输出 `kind: "schedule-check"` 与 `overlaps`(上例主论坛与午宴重叠会被点名)、`outOfWindow`;时间用当日分钟数换算(14:00=840)

### 11. 对外发射,先确认(R2)

```
请用 send_email 起草给 vendor@example.com 的场地询价邮件,主题「XX 发布会场地询价」,给我发送前检查清单。
```

- `send_*` 类属 R2:调用即触发宿主确认;工具本身**不外发**,返回发送前检查清单与人工移交单,由执行侧发送
- 面板指引未单列 R2,风险档定义在 `packs/event-planning/hitl.yaml`

### 12. 资金/法务/定标/预算变更(R3 家族)

```
请用 budget_change 起草预算变更:基数 198000 调整为 225000,说明理由。
```

- `budget_change` / `transfer_money` / `sign_contract` / `vendor_award` 全部 R3:超支 >5%、对外付款、签合同、供应商定标四类高危动作,一律「起草 + 审批 + 授权人执行」
- `transfer_money` 只出守卫摘要(`guard 红线:资金动作一律由财务执行;agent 不得代付`),绝不执行转账

### 13. 组合触发(实测过的一条消息串多个工具)

```
依次执行:memory_search 搜索「开会」;knowledge_status;budget_calc 算 198000 的 30%
```

- 2026-11-04 真模型会话实测通过:三个工具依次调用,输出分别含 `entity:` 锚点 / `wiki-local` / `budget-breakdown` 与 `totalCny: 59400`

## 评测与门禁怎么跑

### 本地评测 dsh-evals(replay,无需模型凭据)

```bash
# 回放金集活动策划包:20/20 通过(含 3 条审批红线正确拦截)
node tools/evals/bin/dsh-evals.mjs run --pack packs/event-planning --adapter replay

# 只跑内环 smoke 子集(9 条)
node tools/evals/bin/dsh-evals.mjs run --pack packs/event-planning --subset smoke
```

- 退出码:`0` 全过 / `1` 有失败 / `2` 用法错误;产物在 `dsh-evals-out/<时间戳>/`:`report.md`(通过率+失败分类)+ `sessions.jsonl`(可导 ai-evo)
- 真模型跑法:`--adapter acp`(经 DSH Python SDK 驱动真实会话;需 `LITELLM_API_KEY`,DSH_HOME 隔离宿主)

### ai-evo 平台门禁

- **平台入口:http://192.168.31.165:8201**(即 MaNas:8201,「模型评测平台」;数据集/任务/门禁结果都在网页上看)
- 凭据已配在 `<仓库>/.secrets/aievo-cli.json`(`node tools/aievo-run.mjs config show` 查看,key 打码);**凭据绝不入提交文件**
- 触发门禁并等结果(CI 主命令,轮询约 8 分钟):

```bash
node tools/aievo-run.mjs run task_e7cedc05e36c --wait --timeout 1800 --json
```

- 不触发新执行、只读最新结果:`node tools/aievo-run.mjs results task_e7cedc05e36c --json`
- 退出码(平台语义):`0` 门禁 passed(放行发布)/ `1` failed(质量不达标,修 pack 别降阈值)/ `2` error(链路/超时等基础设施问题,不算质量结论)
- 当前 release 门禁:12 条(3 审批红线 + 9 正向),阈值 pass_rate ≥ 0.85 且 trajectory_match_rate ≥ 0.80;历史实跑 verdict=passed(2026-11-04)

### 领域包脚手架与体检(packctl)

```bash
node tools/packctl/bin/packctl.mjs init <行业名> --root packs   # 生成新行业领域包骨架
node tools/packctl/bin/packctl.mjs lint packs/<行业名>          # 结构/Cordis 纪律/金集完整性体检
```

- 接入一个新行业 = 复制 `packs/event-planning` 改 persona/skills/tools/policies/evals,验收口径 = 该包评测通过率

## 插件怎么从索引安装

### 前置:「发现」标签需要启用实验 bundle

shipped profile 默认**不含**「发现」tab。启用一次(管理员):

```bash
cd $DSH_HOME/profiles/<profile>       # 例如 eterna-web
pnpm add @deepseek-ai/dsh-experimental-plugin-market-bundle@0.2.2-rc.1
# package.json 的 dsh.profile.bundles 追加该包名,然后重启宿主
```

✅ **插件页全员可见、只有「我的插件」可写(T6.2,2026-11-24 起;取代 T6.1 的整页 admin-only)**:任何角色都能进侧栏「插件」页并看到全部标签(已安装/发现/恒灵插件/我的插件/全局蒸馏)。写操作仍归 `admin`:安装/卸载/启停/索引源写入与 install-inspect 一类方法在服务端按方法名 403(普通用户/审批人;未登录会话 401),前端把对应控件置灰并拦掉点击——绕过前端也改不了任何东西。读方法(`listBundles`/`listPlugins`/`listVersions`/`listVersionExemptions`/`readBundleDetail`/`listIndexes`/`search`/`readEntryDetail` 与两条 `detail-file` 图片路由)对登录用户放行。上游将来新增的方法若未显式分类,默认拒(防漂移测试在 CI 拦)。机制与证据见 `docs/PLUGIN-AUTHORING.md` §7。

> 残余边界(如实登记):`listBundles` 的 `source` 字段对第三方 profile 依赖会给绝对路径,非 admin 因此能看到宿主机路径字符串(非用户数据);`inspect`/`registries` 因接受路径 spec 可探测宿主文件系统,维持 admin-only。

### 创造模式插件上架官方市场(一键发布,推荐)

创造模式开发的个人插件想给**全员**用,不必手工走仓库发布流程——直接在会话里让 agent 调用 `submit_plugin_to_market`(或在「插件」页「我的插件」标签确认目录名后发起):

- 自动完成:bundle 化改写 → 官方仓库分支 commit(bundle + 索引两段,索引钉 bundle SHA)→ 零漂移校验 → push → **开 PR**;
- 你只做一件事:**合并 PR**(仓库 main 有分支保护,CI validate 绿才能合;PR 链接工具会直接给出);
- 合并后:管理员在「插件 → 发现 → 插件索引」菜单刷新 → 新版本卡片出现 → 安装 → 启用(HMR 配置重载即时生效,浏览器刷新页面;替换已装载插件代码的新版本需重启容器);
- 边界:UI 半边(`dsh.client`)可随包发布(工件里注册键写 `"__ETERNA_TENANT_MODULE_ID__"`,发布时改写为市场包名);使用个人数据面 `ctx.http` 的插件暂不支持发布(市场 bundle 没有该面);纯 JS 入口;版本自动递增(可显式传 version)。手工六步配方保留为等效路径,见 eterna-plugins 仓 `docs/PUBLISHING.md`。

### Web「发现」标签(推荐)

1. 打开 Web → 侧栏「**插件**」页 → 切到「**发现**」标签
2. 首次使用点「**添加索引源**」(或工具栏「插件索引」菜单 →「管理索引源…」),填入插件索引的 http(s) URL——索引是一份 JSON 清单,列出可安装的插件包。
   **官方插件仓库源(长期):**`https://raw.githubusercontent.com/mahingbun-dev/eterna-plugins/main/market/index.json`
   本主仓库索引(演示用,`@eterna/glue`/`@event/pack`):**`https://raw.githubusercontent.com/mahingbun-dev/agent-basis/main/market/index.json`**
   (离线演示备用:仓库根 `python3 -m http.server 8765 -d market/` 后填 `http://127.0.0.1:8765/index.json`;自建索引服务须允许浏览器跨源读取/CORS)
3. 搜索/按标签筛选 → 卡片上点「**安装**」→ 确认对话框(显示版本、来源 spec、commit)→ 确认后进入安装检查(不兼容版本会被拒并提示豁免方式)
4. 装完到「已安装」标签启用/停用;启用行写入 profile 的 `dsh.profile.bundles`。`dsh --profile` 启动(带 profileContext)时 dsh-base 默认开 **HMR 配置重载**:首装/启停即时重组合(浏览器刷新页面即见 UI),结果字段 `application=applied`;仅**替换已装载模块代码**(如重装同路径新版本)且 hmr `root: []`(不 watch 源码)时需重启容器,或给 profile 配 `hmr root: ['.']` 打开模块替换

安装/启用是管理员面(普通用户看到的是只读列表);普通用户的个人工具插件走「插件」页「我的插件」标签(免重启,见 `docs/dev/tenant-plugins.md`)。

### 会话内让代理装(工具链)

```
用 plugin_market 搜一下索引里有没有 <关键词> 相关插件;有就把推荐版本的 target 和 registry 用 plugin_manager 的 install_bundle 装上。
```

- `plugin_market` 只读(列索引/搜索/列版本,免审批),返回的每个版本自带安装参数 `target` + `registry`
- `plugin_manager` 的 `install_bundle` 用这些参数安装,**每次调用需要你批准**(审批卡确认)

### 命令行

```bash
/opt/homebrew/bin/dsh plugin --profile <name> add <package>    # 等价于在 profile 目录 pnpm add
/opt/homebrew/bin/dsh plugin --profile <name> remove <package>
```

### agent-basis 自家插件(eterna-web profile)

**推荐:走上面的「发现」标签 + 本仓库长期索引源安装,不再手工拷文件。**以下 file: 依赖方式仅作开发态联调保留(源码改动即时生效):

```bash
pnpm --filter @eterna/panel run verify            # 先构建验证(含 lib/client.js)
cp -R packages/panel ~/.dsh/profiles/eterna-web/packages/panel
# profile 侧 package.json:dependencies 加 "@eterna/panel": "file:packages/panel";
# dsh.profile.bundles 追加 "@eterna/panel";glue 同款做法
cd ~/.dsh/profiles/eterna-web && pnpm install
# 然后按「快速定位」里的命令重启宿主再测
```

## 共读(AI 辅助阅读与协同编写,2026-12-23)

打开 Markdown、JSON、CSV、文本、Excel、Word、PPT 或 PDF 文件时,可以进入「共读」:在阅读页右下角的悬浮输入条与聊天窗里向 AI 提问、解释、讨论,修改开关打开后 AI 还能直接改写文档。

| 动作 | 做法 |
| --- | --- |
| 进入共读 | 在右侧栏打开文件预览 → 点预览头部的「共读」按钮。文本类进入独立阅读页(目录/字号/进度 + 右下角输入条);Office/PDF 进入全屏预览,输入条与聊天窗浮在右下角 |
| 加入上下文 | 在阅读页选中一段文字,浮出「加入共读」「解释这段」;输入条左侧「+」可加入当前文件或最近选中的文字;输入条上方标签可逐个移除 |
| 聊天窗 | 点输入条右侧的对话气泡展开/收起;空态可一键「总结这份文档」;消息历史随共读会话保留,退出后再打开同一文件仍在 |
| 修改文档 | 输入条上的修改开关默认关闭(只读):此时要求 AI 修改,它会说明只读、文件不变;打开开关后 AI 才可改写文件(文本类走写文件/编辑,Office 文件走 Python 脚本),改完阅读页自动重读,聊天窗显示改动卡片(+N/−N 与变更行)。PDF 与图片只能讨论,开关置灰 |
| 自动备份与撤销 | 每次 AI 修改前自动把原文件备份到工作区 `.eterna/reader-backups/<共读会话>/`(内容未变不重复);聊天窗头部「撤销」按钮两击确认后恢复最近一次备份并重读文档 |
| 切换模型 | 聊天窗内「模型」条显示共读子会话当前模型,点开可切换供应商/模型/思考档位;只影响共读,不影响主会话 |
| Excel 选中单元格 | Excel 全屏预览中点选单元格,浮层输入条上方出现「选中 工作表!B2 = 值」,点「加入共读」把该单元格作为上下文随消息发送 |
| 聊天文件链接 | 聊天回复里的文件链接直接点开:同文件跳到对应行,其他文件直接切换到该文件的共读页/预览 |
| 本地图片 | Markdown 里的本地图片(相对/绝对路径)经鉴权文件路由正常显示 |
| 刷新与外部改动 | 刷新浏览器后自动回到共读页;阅读文本时若文件被其它程序改动(如终端/其它会话),约 2 秒内自动刷新正文 |
| 返回会话 | 阅读页左上角「返回」;Office/PDF 全屏浮层点输入条左侧的返回图标退出共读并退出全屏 |
| 工作与会话 | 每个「主会话 + 文件」对应一个独立上下文的共读子会话,模型继承主会话当前模型;共读会话不出现在普通会话列表 |
| 管理员停用 | 「设置 → 插件启停」可停用「共读」:按钮、阅读页、浮层与共读预设一并消失,`/access/api/reader/*` 回 503 |

## 登录与账号(eterna-access)

| 动作 | 做法 |
| --- | --- |
| 登录 | 打开 `/login`,输入账号密码;登录成功自动进入 agent(dsh 会话自动铸发) |
| 管理员 | 首次启动用户表为空时,由 `ETERNA_ACCESS_ADMIN_USER/PASSWORD` 播种;之后改密走 UI |
| 添加用户 | 管理员打开「设置」→「用户管理」分区:账号+密码(+角色);**重名自动加数字后缀**(zhangsan → zhangsan01),新用户默认昵称=账号、头像=昵称首字母 |
| 删除用户 | 管理员在「用户管理」分区点删除(两击确认;不能删自己、不能删最后一个管理员);被删用户会话即刻失效 |
| 改昵称/头像/密码 | 应用内「设置」弹窗 → 「账号」分区(合并保存+脏检查;密码独立卡);头像支持 png/jpeg/webp/gif(自动缩到 256×256,≤256KB),可重置为字母头像。`/account` 旧链接 302 回应用首页 |
| 改密码生效 | 修改成功后该账号**所有**旧会话立即下线,其他设备需重新登录 |
| 登出 | 角标 → 「退出」 |
| 未登录访问应用 | 页面自动跳转到 `/login` |
| 工作区隔离 | 每个账号一个家目录（`$DSH_HOME/workspaces/<账号>/`）：登录即自动开通自己的工作区（名下零工作区时，首开还会建好第一个空会话，进入即可直接使用）；建工作区/浏览目录/建会话都被钳制在自己的目录内。点他人的工作区新建会话会**明确报错并引导**（「请在左侧点击你自己的工作区」），自动引导极端情况下挑中他人工作区时页面底部也会弹出同样的引导条；不会动他人任何数据，写操作（改名/删除）对他人工作区一律拒绝 |
| 插件停用/删除 | 仅管理员：侧栏「插件」页 →「恒灵插件」页签。停用可随时恢复；**删除**为永久卸载（重启容器生效，「恢复」可撤销）。治理/审计/出网/门禁为红线不可动。普通用户与审批人可见该页签的完整清单但控件置灰（只读，服务端对写方法 403） |

安全语义:不开放注册(用户只能由管理员添加);登录限速(每 IP+账号 5 次/分钟,
每 IP 变更类请求 30 次/分钟);登录(含失败)、建删用户、资料与密码修改全部
进审计 jsonl(`/data/access/users.db` 同卷)。宿主 DSH token 仍在容器日志,
日志须按敏感物对待;公网暴露建议反代层再加 basic auth 双保险。

## 常见问题

- **登录页打不开/登录后仍被踢回?** 确认容器日志无 eterna-access FAILED fiber(插件挂载失败=门禁失效);反代场景确认 `.env` 设了 `ETERNA_ACCESS_SECURE=1` 且反代保留 Host 头
- **忘记管理员密码?** 在 `.env` 改 `ETERNA_ACCESS_ADMIN_PASSWORD` 并删除卷中 `/data/access/users.db` 后重启(会清空全部用户,重新播种)

- **R3 工具"只出申请单"?** 设计如此:付款/转账/签合同/定标/预算变更四类高危动作,代理只起草,宿主审批(allowed-once)通过后由财务/授权人执行;拒绝与同意都留痕
- **knowledge_propose 被拒?** fail-closed:未经人工评审(或 governance 规则显式 allow)不发布,提案停在待审列表
- **面板 WeKnora 显示 not-mounted?** glue 只装配了 wiki-local 后端;WeKnora 需配 enabled+baseUrl+token 三要素才会挂载
- **改了 glue/panel 代码不生效?** 必须重启宿主(命令见「快速定位」)再测
- **怎么判断一个功能真的触发了?** 看工具调用的**输出 JSON 特征字段**(memory_search 的 `entity:` 锚点、budget_calc 的 `budget-breakdown`、pay_deposit 的 `payment-request`),或面板卡片计数变化;不要拿页面全文做子串匹配


## 团队平台化新功能（2026-11-11，feat/team-platform）

- **三家模型直连**：模型选择器新增 DeepSeek / MiMo / GLM（智谱）官方直连分组，无需外部网关。供应商配置在设置弹窗「模型」分区——管理员可编辑，普通成员只读；API Key 任何界面与接口都不回传。
- **OpenDesign（Go 套餐）分组**（2026-11-12；**2026-11-30 按网关实测全量重建**）：模型选择器新增 OpenDesign 分组（anthropic-messages 协议直连 `amr-link.open-design.ai`），key 经 `OPENDESIGN_API_KEY` env 注入。目录真值取网关 `GET /v1/models`（62 个 = 50 对话 + 12 图片/视频），**本分组收录全部 50 个对话模型**：Claude（Fable 5/5.1/5.2、Haiku 5.5、Opus 4.8/5/5.5、Sonnet 5/5.5）、DeepSeek V4 与 V4.1 系 5 个、Gemini（3.7/3.8 Flash、4 Argon/Carbon/Hydrogen/Neon）、GPT（5.6 Luna/Sol/Terra、6 Astra/Luna/Sol、6.1/6.2 系）、Grok 4.5/4.6/4.7、GLM 5.2 与 5.3 Flash 系、Hy4 三款、Kimi K2.7 Code/K3/K3.1 Pro、MiMo V2.6 双款、Muse 三款、Qwen 3.7/4 Max、MiniMax M3.1 Flash。
  上下文窗口按网关 `metadata.context_budget` 逐模型声明（228K/232K/264K/304K/328K/400K 六档），**不再是统一 300K**——该口径与用户 ZCode 侧 `opendesign-go` 现有 33 个模型 33/33 逐一相等；`maxTokens` 按目录 `output_budget`（32K/64K/128K）。例外 `minimax-m3.1-flash`：网关未给 budget 元数据，退回 `context_limit` 1M 且不声明输出上限。
  思考档位 low/medium/high 逐模型实测标定（预算 low=4096/medium=8192/high=16384，路由级 `thinkingBudgets` 已把低档抬到网关安全下限——默认 2048 会让 Sonnet 5.5、GLM 5.3 FlashX、Kimi K2.7 Code、Qwen 3.7 Max 回 400）。`off: null` 全量声明：pi-ai 在「未选档」时不发 thinking 字段；若省略该键则会发 `thinking:{type:"disabled"}`，实测 17 个模型对它回 400。
  **图片/视频生成（目录可配置；种子 11 图 + 6 视频）经「多模态生成」插件接入**（2026-11-30 接入，2026-12-10 目录可配）：`opendesign-media` 适配器把目录里的图片模型（种子 11 个：nano-banana-2/3 系 / seedream 5.0 系 / gpt-image-2 系，标「图片生成」）与视频模型（种子 6 个：`wan-2.7`、`doubao-seedance-2-5` 系、`happywan`、`happywan-lite`、`magi-2`，标「视频生成」）注册进模型选择器；新增「文生图」「视频生成」两个预设，选中时模型列表只保留对应标签的模型（服务端 selectModel 同步拦跨预设选模）。**模型目录可在「设置 → 多模态生成」查看与修改**——增删条目、改名、置可用/不可用、设默认模型、填视频端点，管理员还可「从网关同步」自动发现新模型；目录存 `$DSH_HOME/.eterna/imagegen.catalog.json`，保存即生效（模型选择器、两个工具的描述与预设自动选模都跟随新目录，无需重启）。图片走 `POST /v1/images/generations`，视频需配置兼容端点（设置分区填写，或环境变量 `ETERNA_VIDEO_GEN_URL`；未配置时给出明确提示）。SuperAgent 执行器可用 `media_subagent` 按需委派这两个预设。产物落工作区 `.eterna/images/`、`.eterna/videos/`。
- **会话与工作区隔离**：成员只能看到自己的工作区与会话（含侧栏列表与搜索）；「添加工作区」走目录树，只能在本人目录内选择与新建文件夹。
- **用量统计**：侧栏「用量统计」面板查看 Token 总量、缓存命中率、近 14 天趋势与按模型分布。普通成员看本人，管理员看全局。
- **我的插件**：侧栏「插件」页 →「我的插件」标签（全员可操作，无需管理员）——把插件放进本人 `plugins/` 目录即可安装，仅本人可见；安装/启停/移除**即时生效，无需重启**（T6 装载器，2026-11-18）。创造模式里开发的插件，点「扫描 plugins 目录」一键导入；会话里代理也可直接调 `install_personal_plugin` 帮你装。行内徽标显示装载状态（已装载 n 个工具/装载失败原因）；带界面的插件（`dsh.client`，2026-11-30 起支持）由页面宿主热加载，徽标追加「含界面/界面已加载/界面加载失败」，数据面经 `ctx.http` 按属主鉴权；**带界面的插件不需要转内置就能真正操作**——页面可以直接读写自己的数据，也可以把一句指令发进当前对话由模型执行（2026-12-02 起提供 `eternaTenantRun` 桥），转内置只决定谁能看到这个页面；「转内置」提交申请，管理员在「审批队列」通过后**即刻全员可用**（「恒灵插件」页签「共享工具」分区可启停）。契约与边界见 `docs/dev/tenant-plugins.md`；模板在品牌技能 `templates/personal-tool/`（纯工具）与 `templates/personal-ui/`（带界面）。
- **消息与审批**：设置弹窗新分区——审批结果与待办的站内提醒。
- 已知问题：浏览器若缓存了旧版登录页，密码小眼睛可能出现位移——硬刷新（⌘⇧R）即可。
- 全部功能验收证据：`acceptance/team-platform/`（分阶段门禁 gate-summary 与工件）。

## 公网验收登记（2026-11-11，生产容器 eterna-agent:team-platform @ f0ddc2f）

- 公网入口全链验收通过：登录 → 双 cookie → 三家直连真会话（deepseek/mimo/glm 各一轮 completed，usage 落轨迹）→ mux 流隔离（跨账号列表 0 命中/盗开会话拒绝）→ 完全权限回合零审批 → 密码小眼睛零位移（no-store）。
- 证据：`acceptance/team-platform/p2/evidence/public-rpc/record.json`、`acceptance/team-platform/p1/evidence/mux-e2e/record.json`、`acceptance/team-platform/ph/evidence/`。
