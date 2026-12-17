# @eterna/cache-guard

> **状态：已冻结（D8，2026-12-16；WP2.11）** —— 保留源码与测试，不删包、不清 `pnpm-lock.yaml`
> importer；未挂载到任何 profile / glue 组合，全仓无运行时消费方；**不纳入上游升级门禁**
> （升级门禁 `pnpm run verify:upgrade-gate` 排除本包）。冻结期间不得新增挂载或运行时消费方；
> 重新启用或退役须另行拍板，并同步更新计划与门禁断言。

## 冻结决策与依据

- **决策**：D8（64 号计划 §7）「`cache-guard` 先冻结不删」；63 号报告 §4.2 #8 判定为
  「官方无等价；产品当前未在 profile 挂载、全仓无运行时消费方」。
- **确认结论（2026-12-16 WP2.11 全仓核查）**：
  - `docker/profile/`、`profiles/`、`packs/`、`market/` 及 `packages/*/cordis.patch.yml`
    均无 cache-guard 挂载行（无 `eterna-cache-guard` / `@eterna/cache-guard`）；
  - workspace 包清单、root `package.json`、`docker/profile/package*.json`、market 包清单
    均无对 `@eterna/cache-guard` 的依赖；无任何 glue/profile 行 provide `ctx.cacheGuard`
    或消费其 hitRate/压缩打标块；
  - 唯一外部引用是测试面相对路径结构导入：
    `packages/compaction/tests/e2e-compaction.spec.ts`（`analyzeTransition` / `commonChars` /
    `joinedText` 与 `PromptAssembly` 类型），非运行时依赖，不改 `package.json`；
  - `pnpm-lock.yaml` 保留 `packages/cache-guard` importer；`pnpm-workspace.yaml` 的
    `packages/*` 仍收录本包（D8：不删包、不清 lockfile）。
- **机器可读标记**：`package.json` 的 `eterna` 字段
  （`status: "frozen"`、`decision: "D8"`、`since: "2026-12-16"`、`upgradeGate: "excluded"`）。
- **门禁**：`scripts/check-profile-sync.mjs` 的 WP2.11 断言校验 frozen 标注、README/源码头、
  lockfile/workspace 保留、零 profile/清单/源码运行时引用，以及 root `verify` 与
  `verify:upgrade-gate`（排除冻结包）的分工。`scripts/lint-ui-tokens.mjs` 的目录豁免注释、
  `pnpm-workspace.yaml` 注释与 `docs/tiers.yml` 已同步冻结说明。

## 模块（冻结保留的既有实现）

| 模块 | 职责 |
|---|---|
| `src/volatile.ts` | 易变模式库：时间戳、随机 ID 等模式注册表 + 变动归因分类器 |
| `src/prefix.ts` | 段级前缀对齐：共同前缀、失稳定位与明细 |
| `src/stability.ts` | 多轮序列稳定性检查：告警列表 + 稳定性评分（对失稳严格单调递减） |
| `src/hitrate.ts` | 命中率输出：事件字段提取器注册表 + 与 `@eterna/observe` `aggregateSessionMetrics` 同口径的命中率报表/桥接、压缩事件打标块 |
| `src/index.ts` | 组合门：`CACHE_GUARD_SERVICE_ID` 服务面 + 增量追踪（`track` / `reset` / `dispose`） |

设计来源：设计文档 12 §1.5 / §6.4、设计 08 §3 插件 9；53 号 D6 压缩事件打标。当前未接入
运行时观测面（历史口径见 `src/index.ts` 头部「生产消费面口径」注释）。

## 验证（冻结期间仍可显式复验）

```bash
pnpm --filter @eterna/cache-guard run verify   # oxlint + tsc --noEmit + vitest（3 文件 53 测试）
node scripts/check-profile-sync.mjs            # 含 WP2.11 cache-guard 冻结断言
```

## 冻结期间纪律

- 不新增 profile/glue/模板/patch 挂载，不新增包依赖或运行时 import，不新增 `ctx.cacheGuard`
  消费方；确需接入监控面时按独立设计项先申请解冻。
- 上游 `@deepseek-ai/dsh-*` 升版不要求为本包适配新 seam；若需重新适配或退役，另行拍板后
  同步修改 `docs/tiers.yml`、`docs/upgrade-gate.md`、门禁断言与本 README。
- 回退本次冻结：还原 `packages/cache-guard/package.json` 的 `eterna` 字段与文档/门禁标注
  （不删包、不恢复任何已退役配置）；不涉及生产部署或数据卷。
