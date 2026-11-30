# RC5 24h 浸泡结论（final-image2，2026-11-20 → 2026-11-21）

> 本文件由 `agent-basis-rc5` 工作区（`post-r22-sync` 分支）归档而来。
> 归档时间 2026-11-30；原始采样日志（`*.jsonl`，约 460KB + 420KB）未随迁，结论与元数据保留。

## 两份 24h 窗口的判定

| 用例 | 判定 | 关键读数 |
| --- | --- | --- |
| **DATA-009**（50 并发 SQLite 浸泡） | **PASS** | 读 71500 / 写 14300，失败 0，integrity 0 失败，`SQLITE_BUSY` 0 命中，窗口满 86400s |
| **TERM-013**（终端 fd/内存，1355 轮 attach/close churn） | **FAIL** | fd 从 72（基线）涨到 596（稳态），增长 524；1 次 churn 失败 |

## TERM-013 失败细节（需跟进）

```json
{
  "fd": { "first": 292, "last": 602, "baseline": 72, "steady": 596, "growth": 524, "ok": false },
  "rssKb": { "growthMb": -144.13, "ok": true },
  "churn": {
    "cycles": 1355,
    "failures": 1,
    "firstError": "terminal cleanup failed; surviving pids: 43260"
  },
  "longProcess": { "ok": true }
}
```

- **fd 持续增长**：预热后基线 72 → 稳态 596，1355 轮 attach/close 后不回落，符合文件描述符泄漏特征。
- **churn 失败 1 次**：`terminal cleanup failed; surviving pids: 43260`——close 路径有残留进程未收割。
- **内存无泄漏**（growthMb -144，ok=true）；长进程稳定。

## 与 `final-image`（前一轮）的对比

`final-image`（已在本目录）判定 **NOTRUN**：只有 2 个 churn cycle，窗口未完成，未暴露该缺陷。
`final-image2` 跑满 1355 轮才显现——**这是长跑才暴露的渐进缺陷**，短时测试无法复现。

## 现场说明

- 容器 `eterna-rc5-e1`，镜像 `sha256:22fe8acb436f…`（`eterna-agent:rc5-test`，0.2.0-rc.5 线）。
- 该镜像与容器已在 2026-11-30 的清理中移除；本结论是唯一留存的证据。
- 生产 0.2.9（`eterna-agent:0.2.9`）在归档时 fd=86、运行 53 分钟，处于健康基线；**缺陷是否在 0.2.9 上仍存在未验证**（需复跑同构 churn 测试）。

## 相关文档

- [51 号 §RC5-TERM-013](../design/51-上游rc.5合并测试用例与回归.md)：判定标准「无 fd 泄漏（采样曲线平稳）；内存无持续增长」
- [54 号 §6.3](../design/54-rc.5开发与测试验收完整workflow.md)：24h 窗口未满不得判定通过
