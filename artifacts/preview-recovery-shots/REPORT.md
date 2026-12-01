# 预览恢复 + 服务更新提示 · 实测记录（2026-12-01）

两个改动都是对「服务端部署后旧标签页卡住」的修复，最终在**本地隔离实例**上以真实
客户端 bundle 验收（不是桩页面）：

- A：右栏 Office 预览的失败行把 `gateway/*-unavailable` 说成「主机未启用文档预览
  服务」——改成「连接已断开，刷新页面后重试」+「刷新页面」按钮。
- B：`shell.overlay` 常驻轮询器，以本页启动时的版本为基线，发现服务端 `latest`
  变了就在顶部中央提示「服务已更新到 vX」+「刷新页面」/关闭；不自动刷新。

## 一、实例配方

```
ETERNA_PROFILE_HOME=/tmp/eterna-docx-gui node scripts/verify-eterna-web.mjs   # 物化 profile（绿）
env -u ETERNA_PUBLIC_URL -u ETERNA_ACCESS_SECURE \
  DSH_HOME=/tmp/eterna-docx-gui \
  node node_modules/@deepseek-ai/dsh/lib/bin.js --profile eterna-web --no-open --port 3137
```

- 登录在浏览器里会被同源校验挡（本地 `.env` 的 SECURE/PUBLIC_URL 语义），用
  `curl` 登录拿 `eterna_session`，再经 CDP `Network.setCookies` 注入即可。
- 浏览器侧用 ego-browser 的本地页（外网域名在本机 IPv6 下不可达）。

## 二、A 实测：真实失败路径（不是手搓 DOM）

1. 本地工作区放一份最小 `.docx`，右栏文件树点开 → 正常出 PDF（基线）。
2. `Network.setBlockedURLs: */api/officeKit/*` → 点「重新读取文件」→ 客户端拿到
   `gateway/invocation-unavailable`，上游渲染失败行：

   | 项 | 值（实测读 DOM） |
   |---|---|
   | `data-textpreview-failed` | `gateway/internal` |
   | `data-eterna-preview-recovered` | `true` |
   | 说明文案 | `读取失败：连接已断开，刷新页面后重试` |
   | 按钮 | `刷新页面`（`aria-label` 同文案，`data-eterna-preview-refresh=true`） |

3. 反向：文件损坏/转换失败的文案（「无法预览此 Office 文件…」）**不被改写**——
   单测覆盖，真实界面沿用上游原文。

截图（`artifacts/preview-recovery-shots/`）：
`light-{1440,900,390}-preview-failure.png`、`dark-{1440,900,390}-preview-failure.png`。

## 三、B 实测：真实轮询 + 伪造版本

1. 页面启动时读 `/access/api/release-notes` 作基线（真实版本），不弹横幅。
2. 注入 `fetch` 包装把该端点改成 `latest: 9.9.9`，再派发 `visibilitychange` /
   `online`（组件监听的三条触发路径之二）→ 横幅出现：

   | 项 | 值（1440×900，浅色） |
   |---|---|
   | 文案 | `服务已更新到 v9.9.9` + `刷新页面` |
   | 位置 | 顶部中央：`x=566 / width=308 / top=12`，`role="status"` |
   | 圆角/底色/字色 | `9999px`（pill）/ `rgb(251,250,246)` / `rgb(27,30,28)` |
   | 动作按钮 | 文案 `刷新页面`，底色 `--et-accent-soft`、字色 `--et-accent` |
   | 关闭 | `aria-label="关闭更新提示"`，点击后该版本不再弹 |

3. 深色主题：`bg rgb(29,33,31)` / 字色 `rgb(236,238,233)` / 边框 `rgb(51,56,53)`。
4. 窄屏 390：`left=16 / right=374 / width=358`，圆角 `16px`（`--et-radius-md`），
   字号 `15px`；900 起保持 pill。
5. `prefers-reduced-motion: reduce` → `animation-name: none`。
6. 关闭后同版本不再弹；换版本（9.9.10）会重新出现——`shouldAnnounce` 单测覆盖。

截图：`{light,dark}-{1440,900,390}-version-banner.png`。

## 四、质量门禁

- `pnpm --filter @eterna/attachments verify`：build 90.9kb、oxlint 0/0、tsc 干净、vitest 27/27。
- `pnpm --filter @eterna/access verify`：vitest 925/925（含新增 6 例）。
- `node scripts/lint-ui-tokens.mjs`：25 目录 / 469 文件 / 81 令牌，全绿（无字面色值）。
- `node scripts/lint-css-structure.mjs`：38 文件 16 块，无空壳/未闭合。
- `pnpm verify`（全仓）：**EXIT=0**。
- `node scripts/verify-eterna-web.mjs`：240 行宿主树、槽位漂移 0，绿。

## 五、明确不在范围

- 不改上游 `ui-sidebar-documentpreview`（无扩展槽位，A 走 DOM 观察器；文案与按钮
  语义由本仓接管）。
- 不做自动刷新（会丢草稿/滚动位置）；B 只提示，刷不刷由用户决定。
- `.doc` 旧格式转换失败是上游能力边界（只保证 `.docx`）。
