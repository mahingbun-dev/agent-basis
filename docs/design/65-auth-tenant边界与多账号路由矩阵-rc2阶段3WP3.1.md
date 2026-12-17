# 65 — auth / tenant 边界与多账号路由矩阵（rc.2 阶段 3 · WP3.1）

- **日期**：2026-12-17（阶段 3 WP3.1 实施人）
- **代码基线**：worktree `/Users/sunny/code/agent-basis-rc2-stage2`（分支 `feat/dsh-0.3.0-rc2-stage2`，HEAD `7819dbb6`，含阶段 1/2 未提交改动）
- **上游基线**：`@deepseek-ai/dsh-*@0.3.0-rc.2`（只读参照 `/Users/sunny/code/deepseek-harness-0.3.0-rc2`）
- **报告映射**：63 §4.4.2、§5.2 P1-6/P1-11、§5.3 P2-4；63 §6 阶段 3 第 1 项；63 §8.1 #9/#10/#14；§7 D3/D4/D7
- **实测证据位置**：本轮所有探针/E2E 输出均在 gitignored `tmp/wp31/`（不入库、无凭据明文）：
  - `tmp/wp31/probe-report.json`（0600，脱敏双账号探针报告，含认证状态矩阵与路由/网关/流/mux/logout/connect 实测）
  - `tmp/wp31/{multi-account,mobile-download,chat-import,mcp-personal,tenant-run,plugin-details}.log` 与各 `*-report.json`
  - `tmp/wp31/plugin-details-shots/`（24 张深浅主题 × 1440/900/390 GUI 截图，非仓库历史证据）
- **约束**：未触碰主工作区 `/Users/sunny/code/agent-basis`、历史证据、生产容器/数据卷；未提交、未推送。

---

## 1. 结论摘要

1. **rc.2 官方认证模型与产品多租户账本是两层，不互相替代**：
   - 官方 `authentication-token` 只做**登录桥与官方 owner Peer 签发**（launch/API token → 无状态 `dsh-auth-<43位 HMAC>` cookie；`webserver/authorize` → `ConnectionAuthentication.authenticate` → owner Peer）。
   - 产品 `eterna_session` 是**多租户身份账本**（签名 cookie + 用户存在性 + 密码版本 pwv 对账）；产品 `/login` 成功后经 `webserver/entry-url` 跳出到官方 `/?token=`，真实浏览器最终同时持有 `eterna_session` 与 `dsh-auth-*` 两个 cookie。
   - 所有产品 `/api/*`、mux WS 与产品管理路径均**先过官方认证，再按产品会话/角色换血或收口**；无产品会话的官方 owner 凭据不得进入产品壳或产品 API（`302 /login` / `401`）。
2. **本轮修复的关键边界缺陷**（均带自动化断言与真机探针证据）：
   - `/logout` 之前只清 `eterna_session` 不清官方 cookie；现同时清 `eterna_session` + 请求中所有精确 43 字符 `dsh-auth-*` cookie，并修复 Node `setHeader('set-cookie', ...)` 同名覆盖导致只下发最后一个 `Set-Cookie` 的问题（`packages/access/src/routes.ts:1346-1366`、`packages/access/src/plugin.ts:253-266`）。
   - 索引页登录门禁（`login-gate.ts`）在官方 peer 有效但产品会话缺失/过旧（登出残留 `dsh-auth`、改密旧 cookie）时也 302 `/login`（`packages/access/src/login-gate.ts:105-115`，`plugin.ts:704-710`）。
   - `connection.admit` 与 `webserver/authorize` 的 mux/terminal/workspaceFiles/mcpManager/agentPresets/product API 路径全部改为**产品会话或管理员门 fail-closed**，不再在策略面未就绪或产品 cookie 缺失时退回官方 owner Peer（`mux.ts:822-930`）。
   - rc.2 网关身份在 `invocation.peer.principal`：预设守卫改双形态 + 调用点 `this.ctx.invocation`（`preset-guard.ts:90-95,214-215`）；产品网关服务读身份统一 `peer.principal ?? principal`（`memory/compaction/usage-stats/panel/prompt-studio/llm-doctor`）；守卫 fetch 路由直调网关服务经 `serviceAs()` 合成 `{ peer: { principal: { kind:'eterna-user', userId } } }` 调用点（`tenant.ts:116-133`），普通账号不再因 owner 身份跳过 admin 判定。
   - 默认预设 HTTP 写守卫由抛错改为标准 `tenant/denied` 帧 + 审计（`tenant.ts:1434-1445`）；`directoryPicker/pick` 审计身份改用 `ctx.account`（`tenant.ts:403-406`）。
   - Cordis 4.2 Loader 组树内 `cordis:group` 无独立 EntryTree、子行不自动继承组前缀：`buildTenantGroupRows` 自动生成树内唯一 id（`packages/extra/src/tenant-realm.ts:171-189`），修复多客户同名子插件互相顶替。
3. **多账号路由/API 矩阵**（个人技能、个人 MCP、个人插件根、工作区/会话登记、启停/设置、公告、流、产品网关、预设、目录选择、chat-import、App 下载、模型策略）逐项有单测 + 本地独立 super 实例探针/六个 E2E 脚本证据，详见 §5、§6。
4. **D7 默认行收口**：高风险行全部显式 `disabled: true`，`authentication-token` 仅作登录桥保留，`mcp-manager` 保留但系统层空配置 + admin-only，`session-query-sqlite`/`optional-session-query-sqlite` 钉死 `openAt: never`；`check-profile-sync` 策略断言 0 失败（§4）。
5. **P2-4**：D4 已拍板整体退役 `core/*`，`@core/cordis` v1 与 Cordis 4.2 并存边界**不适用**；实测 `core/`、`packages/core` 均不存在且 `@core/` import 0 处；`@deepseek-ai/dsh-sdk-client` 保持 `0.3.0-rc.2` 兼容结论（见 §8）。
6. **残余风险与后续闭环**（不掩盖）：WP3.1 当时发现双 cookie 下上游 owner-trust `/api/file` 可读宿主绝对路径（`/etc/hosts` 302→200，213 bytes），已由 WP3.3 修复；独立评审（2026-12-17）进一步发现同一 owner-trust 面的上游精确 fetch 路由家族（`session.markdown/export/uploadFileBinary`、`changes.summary/diff/open`、`present.open`、`present.host` 等）未收口，首轮已由 WP3.5 复核补丁在 `mux.ts` 双入口统一守卫修复（首轮口径安全探针 79/79）；首轮独立复核确认单值攻击面已关闭，但发现 `/api/session.export` 重复 `sessionId` 参数污染绕过（守卫取首值 vs 上游 `Object.fromEntries` 取末值），二次修复将 `sessionIdOf` 改为 `searchParams.getAll('sessionId')` 必须恰好 1 个非空值（缺失/空/重复任意顺序或同值均 400 fail-closed），二次修复后安全探针 81/81、跨会话 28/28、access verify 85 文件 1028 tests，**待独立复核复审与负责人签字**（详见 §7.1 补记与 docs/design/68 STG3-16）。仍保留残余：无状态 cookie 登出副本在过期/改密/删号前有效；流面非 admin 非 realm 一律 403 fail-closed；逐账号流矩阵由 WP3.4 强验。详见 §7。

---

## 2. 认证边界：官方 owner 模型 vs 产品多租户账本

### 2.1 身份与凭据来源

| 层 | 凭据/事实 | 谁签发 | 作用域 | 代码/上游依据 |
|---|---|---|---|---|
| 官方宿主 | `dsh-auth-<base64url(sha256 authority) 43 字符>`（无状态 HMAC cookie） | `@deepseek-ai/dsh-host-authentication-token`（launch token `/?token=` 兑换 / `/connect?token=...&interactions=answer` API 凭据） | owner Peer（`principal.kind='owner'`），即宿主所有资源 | rc.2 `packages/host/authentication-token`、`webserver/authorize` → `connection.authentication.authenticate` → `connection.admit` |
| 产品账本 | `eterna_session=<签名 token>`；claims `{userId, passwordVersion}` | `eterna-access` 登录 POST `/login` | 产品多租户用户（`eterna-user` principal `{kind,userId}`） | `packages/access/src/session.ts`、`routes.ts`、`store.ts` |
| 产品角色 | `users.role` = `user`/`approver`/`admin`，逐请求现查账本（非 cookie 缓存） | `UserStore` | admin-only 管理面与范围收窄 | `packages/access/src/mux.ts:609+`、`tenant.ts` |
| 官方桥接入口 | 登录成功 redirect `/?token=<launch>`；浏览器走 `webserver/entry-url` 落到官方兑换监听 | `packages/access/src/routes.ts:1300-1316` + `packages/access/src/plugin.ts` entry-url 接线 | 让真实浏览器同时拿到 `eterna_session` 与 `dsh-auth-*` | `packages/access/src/plugin.ts`、`routes.ts` |

### 2.2 请求准入流程（实测行为与实现位置）

1. **官方认证永远先行**：`webserver/authorize` 桥（`plugin.ts:741-780` 以 `prepend` 挂 `webserver/authorize`）内先调用原 `connection.admit(request)`，由官方完成来源信任与 `authentication-token` 凭据认证；拒绝 401/403/503 原样映射为 `deny`，不跳过官方层（`mux.ts:844-861`）。
2. **产品会话/角色门**（官方认证通过后）：
   - **索引/页面壳**（GET/HEAD `/`）：`login-gate` 先走 `admit`；无认证 401 → 302 `/login`；官方 peer 已认证但 `hasProductSession` 失败（无cookie、签名坏、用户不存在、pwv 不匹配）同样 302 `/login`；`/?token=` 官方兑换请求不拦截（`login-gate.ts:90-125`、`plugin.ts:695-711`）。
   - **`/api/remote.mux` WS**：required 路径。策略面未就绪 503；无有效产品会话 401；否则 `createPeer({principal:{kind:'eterna-user',userId}})` 换血，绝不退回 owner Peer（`mux.ts:822-829,897-904`）。
   - **产品管理型 WS/一元面**：`terminal/*`、`workspaceFiles/*`、`agentPresets/*` 同 mux 换血 per-user Peer；`mcpManager/*` 额外 admin-only 403；市场面非 admin 写方法 403、读白名单放行，无产品会话 401（`mux.ts:800-820,873-896`）。
   - **其余产品 `/api/*`**（含所有守卫 fetch 路由与上游 unary）：官方认证 + 有效产品会话后才放行；裸 `/api/eternaKnowledgeAdmin/*` 一律 403；产品守卫 fetch 路由保持官方 owner Peer 交给 handler（上游 `createSharedFetchHandler` 的 owner 硬约束），handler 内从产品 cookie 解析身份并逐资源校验归属（`mux.ts`）。**独立评审后补记（WP3.5 STG3-16）**：上游 owner-trust 精确 `connection.fetch.register` 路由不再一律直达 handler——`mux.ts` `wrapped`（admit）与 `authorize` 双入口按统一路由表先做 fail-closed 归属守卫：session 归属路由按 `store.sessionOwner`（含子代理父链继承）校验（匿名/仅官方 401、缺 sessionId 400、跨用户/不存在 404，admin 不豁免），`present.host` 仅 admin，未用 liveshare/inspector 路由显式 401/403 禁用；market detail-file/chat-import 仍交产品租户门（`mux.ts` `SESSION_OWNED_FETCH_ROUTES` 等，`exact-fetch-route-guard.spec.ts` 覆盖）。
   - **守卫 fetch 路由**（`/api/session/*`、`/api/workspace/*`、`/api/skills/*`、`/api/mcp-personal/*`、`/api/settings/*`、产品网关等）精确路径优先于上游 gateway interceptor；未登录统一 `tenant/unauthenticated` 或 401；跨用户拒绝帧中文文案 + 审计 + 零直调（`tenant.ts:293+`）。
   - **进程内/网关服务身份传递**：守卫直调网关服务时使用 `serviceAs()`（`ctx.extend({invocation:{peer:{principal:{kind:'eterna-user',userId}}})`）合成调用点，服务内 `this.ctx.invocation.peer.principal` 读到真实登录者（`tenant.ts:116-133`）；Cordis 4.2 服务方法以网关 receiverContext 为 `this`，故预设守卫同时读调用点 `this.ctx.invocation` 兜底实例 ctx（`preset-guard.ts:90-95`）。
   - **公开服务器到服务器面**：channels webhook/邮件审批等无浏览器 cookie，自带 HMAC/一次性令牌 fail-closed 鉴权，不经过产品会话门，属独立公共面（`plugin.ts` channels webhook 段）。
3. **登出**：POST `/logout` 清 `eterna_session` + 请求中精确匹配 `dsh-auth-[A-Za-z0-9_-]{43}` 的官方 cookie（不误清近形名如 `dsh-auth-short`），`writeReplyHeaders` 聚合多个 `Set-Cookie` 为数组一次写回；响应 `302 /login`（`routes.ts:1332-1366`、`plugin.ts:253-266`）。

### 2.3 认证状态矩阵（本地独立 super 实例实测，`tmp/wp31/probe-report.json` → `probes.authBoundary/mux/logout/connect`）

| 请求方凭据 | `GET /access/api/me` | `POST /api/session/list` | `GET /` | `GET /api/file?path=/etc/hosts` | `WS /api/remote.mux` | 结论 |
|---|---|---|---|---|---|---|
| 匿名 | 401 | 401 | 302 `/login` | 401 | 401 `unauthorized` | 全拒 |
| 仅官方 `dsh-auth-*` | 401 `未登录` | 401 | 302 `/login` | 401 | 401 `unauthorized` | 官方 owner 不等于产品登录；不能进壳/API |
| 仅产品 `eterna_session` | 401 `unauthorized` | 401 | 未单独测（官方层先行拒绝 API 侧） | 未单独测 | 未单独测 | 产品 cookie 缺官方桥不能过 `/api/*` |
| 双 cookie（alice） | 200 | 200 `{items:[]}` | 200 | **302 → 200 `application/octet-stream` 213 bytes（残余风险 §7.1）** | opened=true | 正常路径 |
| `/connect` API 凭据（仅官方 cookie） | 401 | 401 | 302 `/login` | 未单独测 | 401 `unauthorized` | 官方 API 凭据不是产品第二登录入口；产品面全拒 |
| 双 cookie → POST `/logout` | 302，`Set-Cookie` 含 `eterna_session` + `dsh-auth-...` | 登出后 401 | 登出后 302 `/login` | — | 登出后 401 `unauthorized` | 浏览器侧登出闭环 |
| 登出前复制的旧产品 cookie 副本 | — | — | — | — | opened=true（无状态副本） | 残余风险 §7.2：需过期/改密/删号失效 |
| 改密后旧 cookie（pwv 不匹配） | 单测断言拒绝 | 单测断言拒绝 | 门禁拒绝 | — | 单测 401 | `mux-peer-drift.spec.ts`、`routes.spec.ts`、`login-gate.spec.ts` |

> **独立评审后补记（WP3.5 复核补丁）**：本表为 WP3.1 当时实测。`/api/file` 越界读已由 WP3.3 修复（跨账号/宿主/穿越/symlink 403）；独立评审发现的上游精确 fetch 路由家族跨租户读/写（STG3-16：`session.markdown/export/uploadFileBinary`、`changes.summary/diff/open`、`present.open`、`present.host`）首轮已由 WP3.5 在 mux 双入口统一守卫修复（A↔B 404 `forbidden`、本人 200、匿名/仅官方 401、`present.host` 普通 403/admin 200）；首轮复核又发现 `/api/session.export` 重复 `sessionId` 参数污染绕过，二次修复后 `sessionId` 要求唯一非空值（缺失/空/重复任意顺序或同值一律 400 fail-closed），安全探针 81/81、跨会话 28/28，待独立复核复审与负责人签字；实测见 docs/design/68 STG3-16。

---

## 3. 防线分工（为什么不是「单点防住所有」）

1. **`webserver/authorize` + `connection.admit` 桥（mux.ts）**：管宿主连接/WS/一元路由的 Peer 换血与角色收口，是所有官方认证后产品请求的总闸；**WP3.5 复核补丁（STG3-16）后**同时对上游 owner-trust 精确 `connection.fetch.register` 路由家族做归属/角色 fail-closed 守卫（session 归属、`present.host` admin-only、未用 liveshare/inspector 路由禁用）。
2. **产品 `connection.fetch.register` 守卫路由（tenant.ts 等；上游 owner-trust 精确路由由 mux 双入口统一守卫，见 §7.1）**：管精确 HTTP API 的 cookie 身份、资源归属（session/workspace/skill/mcp/preset/directory）与产品网关 admin-only 裁决；fetch 路由先于 gateway interceptor，与 mux 换血形成双保险。
3. **服务层实例 wrap（preset-guard、memory/compaction/usage-stats/panel/prompt-studio/llm-doctor adminAllowed 等）**：覆盖 mux 流、进程内调用与直接 service 调用；rc.2 下必须读 `this.ctx.invocation.peer.principal`（调用点优先），否则 owner/旧形态读法恒 undefined 或误放行。
4. **登录门禁（login-gate.ts）**：只针对索引/页面壳的 302 引导，不替代 API 鉴权；API 侧由 admit/authorize 与守卫路由各自 fail-closed。
5. **默认行/模板（docker/profile 等）**：关闭不需要的官方高风险能力，避免出现第二登录入口/设备面/全局无租户任务存储。

---

## 4. D7 默认行收口核对（super 模板 `docker/profile/cordis.super.patch.yml.template`）

`scripts/check-profile-sync.mjs` 的 `policyChecks()`（`WP14_WEB_SUPER_DISABLED_ROWS`/`WP14_WEB_SUPER_ACTIVE_ROWS`，约 644-840 行）对 web/super 模板逐行断言；本轮实跑 exit 0、策略断言失败 0。

| 行 id | 模板行 | 状态 | 处理与依据 |
|---|---|---|---|
| `remote-connection` | 129 | `disabled: true` | 官方 owner 配对/远程连接，与多租户冲突（D7） |
| `device-hub` | 132 | `disabled: true` | 浏览器 IndexedDB 设备私有标识面（D7） |
| `ui-device-info` | 135 | `disabled: true` | 设备信息 UI 面（D7） |
| `cli-account` | 138 | `disabled: true` | 官方 CLI 账号服务 |
| `mcp-account` | 141 | `disabled: true` | 官方 connector OAuth 账号服务；个人 MCP 走产品 `mcp-personal` |
| `schedule` / `ui-schedule` | 144 / 147 | `disabled: true` | 官方全局任务存储无 creator/tenant；产品 tasks 桥隔离保留 |
| `action-cards` / `client-ui-action-cards` | 150 / 153 | `disabled: true` | 新事件面影响回滚；不默认启用 |
| `creation-recommendations` / `client-ui-creation-recommendations` | 156 / 159 | `disabled: true` | 同上线默认裁剪 |
| `plugin-recommendations` / `client-ui-plugin-recommendations` | 162 / 165 | `disabled: true` | 同上 |
| `session-reference` | 168 | `disabled: true` | 上游候选遍历全 Host 会话无租户过滤（D7/P1-11） |
| `tool-session-control` | 171 | `disabled: true` | 裸 `session_send_message` 无租户/角色校验；presence 保留授权层不启用裸工具 |
| `ui-cua` / `cua-runtime` | 174 / 177 | `disabled: true` | D10 仅路线评估，默认关 |
| `deepseek-account`（及 `authorization`/`llm-deepseek*`/`ui-settings-account` 等既有项） | 66 等 | `disabled: true` | 官方账号/直连/遥测面，策略断言钉死（`check-profile-sync.mjs:644-656`） |
| `authentication-token` | 180 | `disabled: false`（仅登录桥） | 无第二登录入口：自建 `/login` 走产品账本 + 复用官方桥；官方 cookie 单独访问产品面全拒（§2.3） |
| `deepseek-auth` | 183 | `disabled: false` | 仅 DeepSeek API 请求凭据解析（web-search 硬注入）；官方账号候选恒缺席，无 UI/登录入口 |
| `working-directory-context` | 186 | `disabled: false` | 替代已移除 `working_directory`（WP1.11） |
| `deepseek-chat-import` | 189 | `disabled: false` | `archive` 由 `chat-import.ts` 租户门（会话/工作区归属 + 流式记账）覆盖；`/account` 显式 401/403 account-disabled |
| `mcp-manager` | 282 | `disabled: false` + `config.servers: {}` | 保留系统层 manager 供 admin；`/api/mcpManager/*` 非 admin 403；个人层独立 |
| `session-query-sqlite` / `optional-session-query-sqlite` | 192 / 197 | `openAt: never`、`path: ':memory:'` | D13 默认关闭 FTS（开启前须按账号隔离，WP3.2） |
| `agent-team` | 202 | `defaultEnabled: false` | rc.2 schema 默认 false 再显式钉死；Team 多账号强验交 WP3.4 |
| `ui-cua`/`cua-runtime`/liveshare/timeline | — | 四工件禁用/零默认行 | `check-profile-sync.mjs` 策略断言 + D10 路线评估记录 |

补充核对：
- `authentication-token` 仅登录桥（探针 §2.3 已证实仅官方 cookie 时 `/access/api/me` 401、`/api/session/list` 401、`/` 302、mux 401；`/connect` API 凭据同样全拒产品面）。
- 高风险行无暴露：探针 boot 的 super 实例正常，`verify-eterna-super` 在 WP2.10 已验 277 entries/43 cut rows inactive；本轮 `check-profile-sync.mjs` exit 0 再次核对策略。
- 模板相关写入/断言未由本轮回退；WP1.4/WP2.x 的既有策略检查均保留。

---

## 5. 双账号路由 / API 隔离矩阵

测试口径：账号 A（alice，普通用户）与 B（bob，普通用户），管理员（admin）作为第三视角验证「管理员不绕过资源归属」；每个域同时有单元/集成断言与真机探针或 E2E 证据。

| 域 / 端点 | 隔离规则与实测结果 | 证据（本轮实跑或既有自动化） |
|---|---|---|
| 工作区/会话登记（workspace/list、session/list、session/create、workspace/delete、archiveAllSessions/archiveSession/pinSession、prompt/state/projections） | A/B 各自工作区与会话互不可见/不可写；B 与 admin 对 Alice 会话/工作区（含 `workspace/archiveAllSessions`、`session/create`、`workspace/delete`、`session/prompt`、`session/state`、`archiveSession`、`pinSession`）均拒绝 + 零直调；B 自己建会话 owner=bob；admin 归档 Alice 工作区同样 `tenant/denied 工作区不存在或不属于你` | `wp31-dual-account-matrix.spec.ts`（4 tests）；探针 `matrix session/list`（各见本人 cwd）、`workspaceArchive`（bobOwn ok、adminOnAlice denied）、`sessions`；`tenant-guard-matrix.spec.ts`、`workspace-session-actions.spec.ts` |
| 个人技能（skills-manage/list、skills/list、skills/read/save/delete） | Alice 保存 `wp31-skill-a` 后 personal list 含之；Bob list 为空；Bob 以 Alice sessionId 调 `skills/list` → `tenant/denied 会话不存在或不属于你`；Bob 读 Alice 技能名 → `skills/not-found` 不泄漏存在性；本人可读自己的 | 探针 `skillsSave/skillsList/skillsCrossRead/skillsSelfRead`；`skills-routes.spec.ts`（个人仅本人、共享普通用户只读、admin 可写、审计不含正文） |
| 个人 MCP（mcp-personal list/catalog/upsert/delete/probe） | Alice upsert `wp31-a-mcp` → `p2_wp31-a-mcp`；Bob list 无此项；Bob delete Alice 条目 → `tenant/denied MCP 条目不存在或不属于你`；catalog 只含管理员目录；A/B 同名 server 生成不同 `p<uid>_` 前缀；密钥 AES-GCM 密文落库、日志无明文、list 仅 `hasSecret` | 探针 `mcpPersonal`；`verify-mcp-personal.mjs` 本地全量 PASS=17 FAIL=0 SKIP=7（`tmp/wp31/mcp-personal-report.json`）；`mcp-personal-routes.spec.ts` |
| 个人插件根与插件登记（my-plugins install/list/detail/enable/disable/remove/scan/promote/shared） | 个人插件目录钳在 `<tenantRoot>/<account>/plugins`；install 记账带 `user:<account>:<name>`；list/scan/enable/disable/remove/detail 仅属主，跨用户同「不存在」响应；数据面/UI 路由按属主；共享行仅 admin 写；个人插件转内置复制失败不留半成品 | `user-plugins.spec.ts`（含 `scan/list 不泄他账号`、`详情 RPC 权限:个人仅属主、共享仅 admin`）、`tenant-plugins.spec.ts`（双账号隔离回归：alice 个人工具对 bob 会话不可见且不可执行；数据面属主/他人 404）、`tenant-plugin-ui.spec.ts`、`tenant-plugin-client.spec.ts`；E2E `verify-tenant-run-e2e` 10/10、`verify-plugin-details` 59 PASS（临时个人 UI 夹具安装 `user:wp31-admin:dke-ui`，我的插件 1 行详情可打开） |
| 工作区根目录/目录选择器（directoryPicker list/createDirectory/pick、workspacePathApplications） | 本人根内 list 放行；他人根或越界 path 拒绝；createDirectory 越界拒绝；`pick` 多账号模式恒 `tenant/denied` + 审计身份 `ctx.account`；`workspacePathApplications` 根外拒绝 | `wp31-dual-account-matrix.spec.ts`；`tenant-guard-matrix.spec.ts`；探针 `bobExtra.directoryPicker/pick`、`adminExtra.directoryPicker/pick` 均 denied |
| 启停/部署设置（settings describe/mutate/update/replace、gateway 配置、插件启停登记） | 普通用户 describe 200 但过滤 admin-only 命名空间；`llm-pi-ai`/`mcp-manager` 写仅 admin（非 admin `tenant/denied 模型网关配置仅管理员可修改（普通用户只读）` / `系统 MCP 服务器配置仅管理员可修改`），HTTP 同语义；插件启停写仅 admin（`routes.spec.ts` T2.3/T6.2），个人插件自身启停仅属主；默认预设写不得指向他人个人预设（`tenant/denied 默认预设不能指向其他用户的个人预设` + 审计 + 零直调） | 探针 `settingsDescribeBob/settingsMutateBob/settingsHttpBob`；`gateway-role-gate.spec.ts`（25 tests，含 HTTP 默认预设守卫）；`tenant.ts:1407-1450`；`routes.spec.ts` 启停断言 |
| 公告/版本说明（release-notes GET/seen/asset） | 匿名 401；登录 200（Alice 探针 200）；已读账本 `release_notes_seen` 主键含 `user_id`，按当前登录用户读写；资产仅登录可读、路径穿越/非白名单 400/404；删用户级联清 seen | 探针 `releaseNotes.alice 200`；`release-notes.spec.ts`（匿名 401、幂等 seen、级联、穿越）；`store.ts:341-345,960-980`、`routes.ts:1041-1069`。本轮未单独做「B 关公告影响 A」的双账号 seen 探针，按 store 按 user_id 隔离 + 单测覆盖（见 §7 未实测说明） |
| 流面（workbench SSE、workbench-stream、terminal/workspaceFiles streams） | `GET /access/api/workbench/stream`：Alice/Bob 403 JSON fail-closed；admin（域主/realm 账号）200 SSE 首帧 snapshot；非 GET 405、未登录 401、hub 未就绪 503；mux/terminal/workspaceFiles 非 owner 资源 decide 拒绝，per-user Peer 换血后跨账号 `remote-access/denied` | 探针 `stream`；`workbench-stream.spec.ts`（非域主 403、admin 放行、SSE 头/续传/退订）；`mux-drift.spec.ts`/`terminal-tenant.spec.ts`/`mux-peer-drift.spec.ts`；逐账号任务/事件流矩阵留 WP3.4 强验 |
| 产品网关（eternaMemory/eternaCompaction/eternaUsageStats/llmDoctor/credentials/settings open/directoryPicker/workspace archiveAll/agentPresets） | 普通账号：`sessionDomain/domains/selectDomain` 跨账号 `forbidden 会话不存在或不属于你`；`eternaMemory/state`、`updateConfig`、`distillReport` 等 admin 面 forbidden 且零直调；`distillView/setDistillParticipate` 本人可用（带本人 invocation）；compaction state/recentCheckpoints/updateConfig forbidden；usage-stats `scope:self account:wp31-bob`；llmDoctor `tenant/denied 需要管理员权限`；credentials set/unset `tenant/denied 凭据配置仅管理员可修改`（审计不含 secret）；openSettingsDocument `tenant/denied 打开宿主配置文件仅管理员可用`；agentPresets list 200 但 read 他人 → 错误、composed 跨账号 session → `remote-access/denied`；知识库管理裸网关 403、守卫 `listAccounts` 普通用户仅见本人账号，admin 全量 | 探针 `bobExtra/adminExtra/gatewayAsBob/gatewayAsAdmin/presets*`；`product-gateway-guard.spec.ts`（10 tests）；`wp31-dual-account-matrix.spec.ts`（invocation principal 断言）；`gateway-role-gate.spec.ts`；`preset-guard.spec.ts`（25 tests，含 peer.principal + 调用点）；`knowledge-admin-guard.spec.ts`；`panel-isolation.spec.ts`；`product` 各包 verify 见 §9 |
| admin-only 全局面说明 | memory/compaction 配置、usage global、llmDoctor、knowledge-admin/listAccounts 对 admin 为部署级全局视图（设计如此）；admin 不绕过 session/workspace 归属（探针 admin 对 Alice 会话/工作区仍拒） | 探针 `adminExtra`、`gatewayAsAdmin`、`workspaceArchive.adminOnAlice` |
| 预设（agentPresets list/read/composed/select、默认预设设置面） | 列表共享预设 + 本人个人预设；read 他人个人预设拒（`gateway/internal 该预设属于其他用户`）；composed 对他人会话被网关 `remote-access/denied no-allow`；本人 composed 成功 `standard`；停用产品预设从 roster 消失、select/mount 回退默认；默认预设 HTTP 写他人个人预设 `tenant/denied` + 审计 | 探针 `presetsList*/presetForeignDefaultBob/presetReadBob/presetComposed*/bobExtra.agentPresets*`；`preset-guard.spec.ts`；`gateway-role-gate.spec.ts:344+`；`active` 预设列表包含 `standard` 等 |
| chat-import（archive/account） | 匿名上传 401 不写会话；B 传 A workspaceId 403 不写；B 自己 workspace 导入 11 会话归档 → 200 sessionIds=10（坏 JSON skipped=1）；DB 新增 10 行 owner=B 无空属主；B session/list 可见 10/10、A 可见 0/10；`/account` 未登录 401/已登录 403 account-disabled；审计不记正文 | E2E `verify-chat-import.mjs` 本地：PASS=8 FAIL=0 SKIP=4 NOTRUN=0（`tmp/wp31/chat-import-report.json`）；`chat-import-gate.spec.ts`（请求门/流式记账/对账/幂等/坏行/超 64KB 行/取消） |
| 模型策略（model-policy read/save） | A/B 各存各自 `workspaces/<account>/.eterna/model-policy.json`；A 保存不影响 B；revision CAS 过期 409；图片角色选文本 400；伪造 `workspaceRoot` 无效；部署设置面普通账号 403；重启后各自恢复不串 | E2E `verify-multi-account.mjs` 本地：28/28 断言通过（`tmp/wp31/multi-account.log`）；`model-policy-routes.spec.ts`、`model-catalog.spec.ts` |
| App 下载面（mobile-app view/download） | 匿名 view/download 401；产品+官方双 cookie 后 view/download 200；版本/体积/指纹/字节 sha256 与 `releases/app.json` 一致；路径穿越/未登记/含分隔符 400/404 | E2E `verify-mobile-app-download.mjs` 本地：23/23 通过（`tmp/wp31/mobile-download.log`）；`mobile-app-routes.spec.ts` |
| 终端/文件面（terminal/*、workspaceFiles/*） | rc.2 unary 换血 per-user Peer 后，终端服务入口按 `this.ctx.invocation.peer.principal` 校验 session 归属；跨账号 `remote-access/denied`；策略未就绪 503 fail-closed | `mux-peer-drift.spec.ts`（authorize 桥覆盖）、`terminal-tenant.spec.ts`、`mux-drift.spec.ts`；WP1.5 探针记录（12/12）；本轮未重复 UI 终端操作 |
| 上游 owner-trust 精确 fetch 路由（`/api/session.markdown`、`/api/session.export`、`/api/session/uploadFileBinary`、`/api/changes.summary`、`/api/changes.diff`、`/api/present.open`、`/api/changes.open`、`/api/present.host`） | **独立评审后 WP3.5 复核补丁（STG3-16，首轮）**：session 归属路由按 `store.sessionOwner`（含子代理父链）校验，A↔B 跨用户/不存在 404 `forbidden` 零内容/无 ZIP/无 receipt，本人 200；缺 sessionId 400；匿名与仅官方 cookie 401；admin 对他人会话仍 404；`present.host` 普通用户 403、admin 200；liveshare/inspector 未用路由显式 401/403；market detail-file 与 chat-import 保持既有产品租户门。**首轮复核后二次修复（2026-12-17）**：首轮复核发现 `/api/session.export` 重复 `sessionId` 参数污染绕过（守卫取首值 vs 上游 `Object.fromEntries` 取末值），`sessionIdOf` 改为 `searchParams.getAll('sessionId')` 必须恰好 1 个非空值，缺失/空/重复（任意顺序或同值）一律 400 fail-closed；export 双参数正反序 400 且无 ZIP/无秘密 | `packages/access/tests/exact-fetch-route-guard.spec.ts`（8 tests，含 9 包 18 条路由双向漂移扫描 + 全部 `SESSION_OWNED_FETCH_ROUTES` 重复/空/缺失参数 400 且 handler 零触达）；`tmp/wp35/run-security-probe.mjs` 首轮 79/79 → 二次修复后 **81/81**（18 项精确路由 + export 双参数正反序）；`verify-cross-session-isolation` **28/28**（super/web `EXACT-ROUTES`，含 export 重复参数断言）；**待独立复核复审与负责人签字**；docs/design/68 STG3-16 |

---

## 6. Cordis 4.2 `ctx.isolate` / `cordis:group` 多账号行为

### 6.1 实测事实（`@deepseek-ai/cordis@4.2.0`、`@deepseek-ai/cordis-plugin-loader@1.2.0`）

1. **`ctx.isolate(service, label)`**：
   - 相同 label（`Symbol.for(...)`，同字符串键即使新对象也相连）的子上下文共享同一 realm provider；不同 label 完全隔离；`root.get('memory')` 无 provider 时为 `undefined`（隔离服务不向全局泄漏）。
   - 未提供对应 realm 的消费者保持 pending（inject 不激活），即 fail-closed，不会回落到 root/其他 realm。
   - 跨 realm 写同名 key 互不可见；`acmeCtx.get('memory') !== betaCtx.get('memory')`。
   - 代码入口：`tenantRealmLabel(realm)` 以 `Symbol.for(globalKey)` 生成稳定 label（`packages/extra/src/tenant-realm.ts:102`）。
2. **`cordis:group` 嵌套组（真实 Loader 4.2）**：
   - Loader 的 `EntryTree.store` 在树内是扁平 map；子组行与最外层行**共享同一 tree store**，子行 id **不会**自动带 `cordis:include` 的 `<include>:` 前缀。
   - 若不同客户组内子插件使用同名 id（如都叫 `provider`/`consumer`），后加载者会顶替/移动先前的 Entry，导致客户间服务串线或组结构漂移。
   - 修复：`buildTenantGroupRows()` 生成树内唯一 id：行业 `ind-<industry>`、客户 `cust-<industry>-<customer>`、客户插件行 `cust-<industry>-<customer>-<row.id>`（`packages/extra/src/tenant-realm.ts:171-189`）；同步更新 `packages/extra/tests/tenant-realm.spec.ts`（27 tests）、`packages/extra/docs/tenant-realm.md`、`packages/extra/assets/tenant-realm.template.yml` 示例 id。
   - 隔离载体等价两种：生产代码用 `ctx.isolate('memory', tenantRealmLabel(realm))` + `scoped.provide/inject`；Loader 原生组行也支持 `isolate: { memory: '<realm label>' }`，子插件继承组 isolate 映射、跨组隔离（运行测试验证）。
3. **运行时测试证据**（`packages/extra/tests/tenant-realm-runtime.spec.ts`，3 tests 全过）：
   - 直接 `ctx.isolate` 同/异 label、root 无泄漏、未提供 realm 消费者 pending、跨 realm 写读隔离；
   - 真实 `Context + Loader + Group` 挂载 `buildTenantGroupRows` 产出的行业→客户嵌套组，断言 7 个唯一 flat id、acme/beta-corp 各自 provider/consumer 相连且互不可见、root 无泄漏；
   - Loader 原生 `isolate` 选项：组行声明 `isolate: { memory: ... }`，子插件静态 inject/provide 在同 realm 内连接、跨组隔离、root 无泄漏。
4. **与产品多账号边界的关系**：`ctx.isolate` 用于 tenant realm（行业/客户级服务实例隔离），不替代 EternaAccess 的账号认证与资源归属；普通用户的 A/B 隔离仍由 `eterna_session` 账本 + per-user Peer + 守卫 fetch 路由 + 服务层归属校验共同保证（§2/§3/§5）。`packages/extra` verify 全绿（5 文件 118 tests）。

---

## 7. 残余风险、未实测项与交接

### 7.1 上游 owner-trust 精确 fetch 路由归属（`/api/file` 已由 WP3.3 修复；独立评审 STG3-16 已由 WP3.5 复核补丁修复）

- **WP3.1 当时实测**：匿名与仅官方 `dsh-auth` 访问 `/api/file?path=/etc/hosts` 均 401；双 cookie 的 Alice 返回 302→200 `application/octet-stream` 213 bytes（`tmp/wp31/probe-report.json` → `authBoundary.dualApiFile`；未记录文件内容）。原因：rc.2 上游对外部 fetch 的 owner-trust 精确路由未在 `mux.ts` 产品归属表内，handler 只认 owner Peer。
- **WP3.3 闭环 `/api/file`**：`mux.ts`/`plugin.ts` 增加 `/api/file` 路径归属守卫（本人租户根 ∪ 本人工作区，拒穿越/symlink，admin 不豁免），安全探针 61/61（当时）与 `run-probe` `dualApiFile.status=403` 验证。
- **独立评审（2026-12-17）发现其余精确路由家族（STG3-16）**：同一 owner-trust 面还有 9 包 18 条精确 `connection.fetch.register` 路由；其中 `session.markdown`/`session.export`/`uploadFileBinary`/`changes.summary`/`changes.diff`/`present.open`/`changes.open` 仅验产品会话后获官方 owner Peer，可跨租户读/写；`present.host` 元数据对普通用户可见；liveshare/inspector 路由未给出策略。评审复现 A 读 B markdown（200 含秘密）、下载 B export ZIP（200）、向 B upload（200 receiptId）。
- **WP3.5 复核补丁修复（首轮口径）**：`packages/access/src/mux.ts` 在 `wrapped`（admit）与 `authorize` 双入口按统一路由表 fail-closed 守卫：sessionId 路由用 `eternaUserOf` + `store.sessionOwner`（父链覆盖子代理）校验，匿名/仅官方 401、缺 sessionId 400、跨用户/不存在 404（handler 零读/写，admin 不豁免）；`present.host` 匿名 401/普通 403/admin 200；liveshare 4 条与 inspector bootstrap 显式 401/403 禁用；market detail-file 与 chat-import 仍走既有产品租户门。新增 `exact-fetch-route-guard.spec.ts` 8 tests（含 9 包 18 条上游精确路由双向漂移扫描）；首轮复核补丁口径安全探针 79/79、跨会话 28/28、access verify 85 文件 1028 tests、回滚 14/14。**修复前预演环境仍不应暴露给非信任用户；后续新增上游精确路由时漂移单测会失败并需补策略。**
- **首轮复核发现 export 重复 `sessionId` 绕过与二次修复（2026-12-17）**：首轮独立复核确认单值攻击面已关闭，但发现 `/api/session.export` 重复 `sessionId` 参数污染绕过（守卫 `sessionIdOf` 取首值 `searchParams.get` vs 上游 `Object.fromEntries(url.searchParams)` 取末值）：`?sessionId=<alice>&sessionId=<bob>` 可下载 bob 导出 ZIP（含私有秘密），反向顺序 404。二次修复将 `sessionIdOf` 改为 `searchParams.getAll('sessionId')` 必须恰好 1 个非空值，缺失/空/重复（任意顺序或同值）一律 400 fail-closed；`exact-fetch-route-guard.spec.ts` 覆盖全部 `SESSION_OWNED_FETCH_ROUTES` 重复/空/缺失参数（admit/authorize 400、`connection.original` 零触达）；`verify-cross-session-isolation.mjs`（28/28）与安全探针（81/81）补 export 双参数正反序断言（400、无 ZIP 魔数、无 B 秘密）。二次修复后实跑安全探针 **81/81**、跨会话 **28/28**、access verify **85 文件 1028 tests**、`verify-rc5-env` 全量 **5 PASS** / `--api-static` **7 PASS** 均 exit 0；**待独立复核复审与负责人签字**（详见 docs/design/68 §0/§2）。

### 7.2 无状态 cookie 副本与登出边界

- `/logout` 已清除浏览器侧 `eterna_session` 与官方 `dsh-auth-*`（探针 `setCookieNames` 同时含两者），但两种 cookie 均为无状态 HMAC：
  - 登出前复制/窃取的 `eterna_session` 副本在过期前仍有效；探针 `logout.oldProductCookieStillValidMux` = `opened:true`。可用缓解：改密（pwv 递增后立即失效，已有单测）、删号、设置短 TTL/密钥轮换；本轮未新增服务端吊销表（涉及 store schema/路由，超 WP3.1 范围）。
  - 官方 `dsh-auth-*` 副本同理只能由其过期/宿主密钥轮换失效；产品侧已确保单独官方 cookie 访问产品面全部 401/302（§2.3）。
- 多标签页：一个标签登出清 cookie 后，其他标签下一次 `/api/*`/mux 请求会 401/302 到登录页；已登录页面已加载的内存态不在本轮浏览器多标签实测范围（未实跑双标签脚本）。

### 7.3 流面

- `GET /access/api/workbench/stream` 非管理员/非域主账号一律 403（探针 Alice/Bob 均 403）；admin 200 SSE 首帧快照。`tasks`/`workbench` 逐账号事件过滤仍由 **WP3.4** 做双账号强验；本轮未改任务事件过滤逻辑。
- `mux` 连接只验证了握手/首帧及跨租户拒绝（WP1.5 12/12 + 本轮失败闭合），完整双账号流矩阵交 WP3.4。

### 7.4 其他未单独实测/边界说明

- **公告 seen 双账号**：本轮探针验证了 Alice 登录读 200，存储与单测证明按 `user_id` 隔离；未单独跑「Alice 关闭公告后 Bob 仍见未读」的浏览器级探针。
- **E2E 跳过项**：
  - `verify-mcp-personal.mjs`：PASS=17 FAIL=0 **SKIP=7**（MCPP-016/017/018 时序、019 live 会话工具即时消失、020 跨用户子代理工具调用、022 登出后 live 作用域、024 UI 双主题截图）——需 live 会话/浏览器，按脚本既有边界；
  - `verify-chat-import.mjs`：PASS=8 FAIL=0 **SKIP=4**（1001 会话上限、512MiB 边界、上传中断对账、反代 body/超时配置）——需大体积/中断/反代环境；
  - `verify-plugin-details.mjs`：本地实例无「转内置/共享插件」，脚本打印跳过共享分区断言（其余 59 PASS，含 19 卡片、6 详情页、个人插件详情、三视口无溢出/无异常）；
  - `verify-tenant-run-e2e.mjs`：使用 gitignored 临时个人 UI 夹具（`personal-ui` 模板 + `eternaTenantRun` 桥）跑 10/10，未触碰生产；截图 `/tmp/tenant-run-e2e.png` 非仓库证据。
- **探针中的错误码形状**：Bob 读 Alice 个人预设返回 `gateway/internal`（消息「该预设属于其他用户」），阻塞了访问但错误码不够语义化；属既有上游/守卫边界，未在 WP3.1 改 protocol 错误码（避免契约漂移），可由 WP3.4 统一错误码。**WP3.5 已修复为 `tenant/denied` / `agent-preset/not-found`（docs/design/68 STG3-07）。**
- **admin 全局面**：memory/compaction 配置、usage global、llmDoctor、knowledgeAdmin 全量视图对 admin 为设计内全局面；普通用户仅本人/受限视图或拒绝，已按角色验证。
- **`verify-multi-account` 的 `tasksSettings` 403**、**`verify-chat-import` 登录前后会话计数 1→1**（workspace/create 默认落初始会话）均为脚本/宿主既有行为，未误判通过（断言按增量/状态校验）。

---

## 8. P2-4：`@core/cordis` v1 边界与 sdk-client 0.3 结论

- **D4 已拍板整体退役 `core/*`**：本轮复核 `test -d core` → absent；`test -d packages/core` → absent；`grep -rn '"@core/' packages/*/package.json` → **0 处**。因此 63 §5.3 P2-4 中「`@core/cordis` v1 与 `@deepseek-ai/cordis` 4.2 类型/运行时边界」**不适用**，不再保留双 cordis 并行设计；全部产品包统一使用 `@deepseek-ai/cordis` 4.2（catalog）。
- **Cordis 4.2 运行时/类型适配**：由各包 `tsc --noEmit`（含 `packages/extra`、`packages/access` 及各产品包 verify）与 §6 真实内核测试验证；`types.seam-pin.ts` 锚点随 WP2.10 保持。
- **`@deepseek-ai/dsh-sdk-client` 0.3 兼容结论（保留，WP2.10 实测，本轮复核）**：
  - 根 `package.json` 钉 `0.3.0-rc.2`；实装 `node_modules/@deepseek-ai/dsh-sdk-client/package.json` 版本 `0.3.0-rc.2`；
  - `diff -q node_modules/@deepseek-ai/dsh-sdk-client/src/{index,types}.ts /Users/sunny/code/deepseek-harness-0.3.0-rc2/packages/sdk/client/src/{index,types}.ts` → 本轮复核两者均一致（`index.ts same`、`types.ts same`）；
  - 包根 8 导出与隔离 smoke 结论沿用 WP2.10 记录（`tmp/wp210/sdk-smoke/smoke.mjs` exit 0：`finalResponse="hello rc.2 sdk recheck"`、事件 `agent/inbox/spliced → turn/start → assistant/message → turn/end`、notifications 6）；仓库生产源码无 sdk-client 消费者（仅根依赖声明）；真实 `scripts/smoke.mjs` 需凭据未运行。

---

## 9. 本轮验证命令与实测结果（worktree 内实跑；未跑全仓 `pnpm -w run verify`）

| 命令 | 结果 |
|---|---|
| `node tmp/wp31/run-probe.mjs`（独立 super 实例 + 临时 home + 0600 脱敏报告） | **exit 0**：`{"ok":true,"reportPath":".../tmp/wp31/probe-report.json"}`；覆盖 §2.3 认证矩阵、§4 默认行运行态、§5 各域双账号探针、mux/SSE/presets/settings/chat-import 相关路由与 `/api/file` 残余面（当时记录） |
| **独立评审后复核补跑（WP3.5，首轮复核补丁口径）** | **均 exit 0**：`run-security-probe.mjs` **79/79**（首轮口径，含 18 项精确 fetch 路由，A→B 404 `forbidden`、本人 200、匿名/仅官方 401、`present.host` 普通 403/admin 200）；`verify-cross-session-isolation.mjs` **28/28**（super/web `EXACT-ROUTES`）；`pnpm --filter @eterna/access run verify` **85 文件 1028 tests**；`rollback-drill.mjs` **14/14**（RTO 1122ms）；详见 docs/design/68 §4 |
| **首轮复核发现 export 重复 `sessionId` 绕过 → 二次修复后补跑（2026-12-17）** | **均 exit 0**：`run-security-probe.mjs` **81/81**（新增 export 双参数正反序 400、无 ZIP、无秘密）；`verify-cross-session-isolation.mjs` **28/28**（含 export 重复参数正反序断言）；`pnpm --filter @eterna/access run verify` **85 文件 1028 tests**；`verify-rc5-env.mjs` 全量 **5 PASS** / `--api-static` **7 PASS**；**待独立复核复审与负责人签字**；详见 docs/design/68 §0/§2 |
| `MULTI_ACCOUNT_HOME=.../tmp/wp31/multi-home DEEPSEEK_API_KEY=dummy-wp31 MIMO_API_KEY=dummy-wp31 BIGMODEL_API_KEY=dummy-wp31 OPENDESIGN_API_KEY=dummy-wp31 node scripts/verify-multi-account.mjs` | **exit 0**：**合计 28 项断言，失败 0**（独立 super 实例 + OS 随机端口；模型策略隔离/CAS 409/模态 400/路径伪造无效/工作区隔离/重启恢复；dummy key 仅进程环境） |
| `node tmp/wp31/run-mobile-download.mjs`（独立 super 实例 → `scripts/verify-mobile-app-download.mjs --password-env`） | **exit 0**：**23/23 通过**（匿名 401、双 cookie 登录桥、view 版本/体积/指纹一致、apk/ipa 200+sha256+header、穿越/未登记 400/404） |
| `node tmp/wp31/run-chat-import.mjs`（独立 super 实例 + admin/user_b + 各自 workspace → `scripts/verify-chat-import.mjs`） | **exit 0**：`[IMP] PASS=8 FAIL=0 SKIP=4 NOTRUN=0`（未登录 401、跨 workspace 403、导入 10/10、DB 10 行 owner=B、B 可见 10/10 A 可见 0/10、坏 JSON skipped=1） |
| `node tmp/wp31/run-mcp-personal.mjs`（独立 super 实例 + 本地 HTTP MCP 夹具 + 临时随机主密钥 env → `verify-mcp-personal.mjs --local --full`） | **exit 0**：`[MCPP] PASS=17 FAIL=0 SKIP=7 NOTRUN=0`（catalog/自填 stdio 拒、A/B 隔离、upsert/delete 跨用户拒、密文落库/无明文、8 条/256KB 限额、同名 server 隔离） |
| `node tmp/wp31/run-tenant-run.mjs`（独立 super 实例 + 临时个人 UI 夹具 → `verify-tenant-run-e2e.mjs`） | **exit 0**：**10/10 PASS**（发布说明弹窗关闭、`__ModuleLoader__` 装载、真实会话、个人插件面板打开、执行指令进入对话、会话不丢失、无客户端异常） |
| `node tmp/wp31/run-plugin-details.mjs`（独立 super 实例 + 个人 UI 夹具 → `verify-plugin-details.mjs --out tmp/wp31/plugin-details-shots`） | **exit 0**：**59 PASS / 0 FAIL**；19 卡片全部有图标/说明无裸 id；6 个详情页严格断言；个人插件详情可打开；深浅×1440/900/390 无横向溢出/无页面异常；24 张截图在 gitignored `tmp/wp31/plugin-details-shots/` |
| `pnpm --filter @eterna/access run verify` | **exit 0**：build-client `lib/client.js 582.3kb`；oxlint **0 warnings / 0 errors**（184 files/87 rules）；`tsc --noEmit` 通过；vitest **83 文件 1012 tests 全通过**（含新增 `wp31-dual-account-matrix.spec.ts` 4 tests、`gateway-role-gate.spec.ts` 25 tests、`plugin.spec.ts` 6 tests 等） |
| `pnpm --filter @eterna/extra run verify` | **exit 0**：oxlint 0/0（14 files）；tsc 通过；vitest **5 文件 118 tests 全通过**（`tenant-realm-runtime.spec.ts` 3 tests、`tenant-realm.spec.ts` 27 tests 等） |
| `pnpm --filter @eterna/memory run verify` | **exit 0**：oxlint/tsc 通过；vitest **23 文件 517 tests** |
| `pnpm --filter @eterna/compaction run verify` | **exit 0**：oxlint/tsc 通过；vitest **21 文件 266 tests** |
| `pnpm --filter @eterna/usage-stats run verify` | **exit 0**：oxlint/tsc 通过；vitest **1 文件 9 tests** |
| `pnpm --filter @eterna/panel run verify` | **exit 0**：oxlint/tsc 通过；vitest **10 文件 99 tests** |
| `pnpm --filter @eterna/prompt-studio run verify` | **exit 0**：oxlint/tsc 通过；vitest **17 文件 372 tests** |
| `pnpm --filter @eterna/llm-doctor run verify` | **exit 0**：oxlint/tsc 通过；vitest **4 文件 64 tests** |
| `node scripts/lint-ui-tokens.mjs` | **exit 0**：24 目录 462 文件、81 个 `--et-*` 令牌；状态点 30/30；v4 阶梯 0 债务 |
| `node scripts/lint-css-structure.mjs` | **exit 0**：37 样式文件 16 CSS 块，无空壳/未闭合 |
| `node scripts/check-profile-sync.mjs` | **exit 0**：未解释差异 0；白名单命中 18、失效 0；策略断言（含 WP1.4 D7 高风险行、WP2.8 IM、WP2.9 D9、WP2.11 D8）**失败 0** |
| `node scripts/lint-ui-tokens.mjs` 等门禁 | 均绿（见上） |
| P2-4 复核命令（`test -d core`/`packages/core`、`grep '"@core/'`、sdk version/diff） | core 目录不存在、`@core/` 引用 0；sdk `0.3.0-rc.2`；`index.ts`/`types.ts` 与上游逐字节一致 |
| `git diff --check`（WP3.1 触及路径） | **exit 0** |

---

## 10. 回退方案

- 无新增数据库 schema/迁移；改动均为路由守卫、身份读取、logout 头写入、tenant realm id 生成与测试/脚本适配。
- 若某类边界出现回归：按问题域回退对应提交或补丁（access 守卫/mux 桥/产品网关 adminAllowed/tenant-realm id 生成彼此独立），不回退其它企业能力；必要时通过 profile 默认行配置关闭问题插件（不动其他包）。
- `writeReplyHeaders` 对单 `Set-Cookie` 与普通头兼容性有单测；回退后登出将恢复只清 `eterna_session`（需确认官方 cookie 残留风险接受）。
- 预演/证据资产均在 gitignored `tmp/wp31/`，回退不影响仓库历史与生产。

## 11. 交接清单

- **WP3.3/WP3.4/WP3.5**：`/api/file` owner-trust 残余（§7.1）已由 WP3.3 修复；独立评审发现的精确 fetch 路由家族跨租户（STG3-16）首轮已由 WP3.5 复核补丁修复并补漂移单测/探针/E2E；首轮复核发现的 `/api/session.export` 重复 `sessionId` 参数污染绕过已二次修复（`sessionIdOf` 要求唯一非空 `sessionId`，全路由重复/空/缺失参数 400 且 handler 零触达；export 双参数正反序探针/E2E 断言），二次修复后安全探针 81/81、跨会话 28/28、access verify 85 文件 1028 tests，**待独立复核复审与负责人签字**；流面双账号逐账号矩阵强验由 WP3.4 完成；统一预设跨租户错误码由 WP3.5 修复（STG3-07，§7.4）；多标签页登出体验仍为低优先级观察项。
- **运维/部署**：`authentication-token` 仅保留为登录桥；不要把 `/connect` API 凭据或 `dsh-auth` cookie 分发给非 owner 集成；预演环境如需公网暴露，仍需按 `docs/design/68` §6 的未运行项与残余评估补验。
- **WP3.2**：`session-query-sqlite` 继续保持 `openAt: never`；若开启 FTS 必须先实现/验证按账号隔离。
- 本轮新增/修改代码文件见 `docs/design/64` WP3.1 执行记录；E2E 脚本适配（`verify-chat-import.mjs` 连字符参数与 `DSH_BOOT_TOKEN`、`verify-plugin-details.mjs` 仓库根推导与 env token）向后兼容原用法。
