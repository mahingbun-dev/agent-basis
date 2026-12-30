# attachment-workspace 端到端/对抗验证脚本（Linux 句柄路径）

本目录脚本用于验证 79/80 号设计文档 §9.3.1 的符号链接替换竞争（TOCTOU）防护：

- `attachment-workspace-e14-linux.mjs`：E14（真实 cordis 插件 + 真实 HTTP 上传 + 同账号攻击进程并发替换目录）；
- `probes/attachment-workspace-linux-probe.mjs`：对抗探针（`normal` / `lowfd` / `mkdir-swap` / `swap-loop`）。

所有脚本只在系统临时目录（`mkdtemp`）内创建临时 tenantRoot 与临时账号（alice/bob），
**不使用生产 `/data` 与真实用户账号**；结束时恢复目录、停止子进程并删除临时根。

## 运行环境

生产形态容器 `node:24-bookworm-slim`（同 `Dockerfile`，Node v24.24.0 自带 TypeScript 类型擦除，
可直接运行 `.ts` 源码）。脚本依赖仓库 `node_modules`（`@deepseek-ai/cordis`、`@eterna/access`
的已安装依赖），因此先在宿主机安装依赖后挂载整个工作区运行：

```bash
# 宿主机（仓库根）安装依赖（若尚未安装）
pnpm install --filter @eterna/access... --frozen-lockfile

# E14（Linux 句柄路径端到端）
docker run --rm --network none \
  -v "$PWD":/work -w /work \
  node:24-bookworm-slim \
  node packages/access/tests/e2e/attachment-workspace-e14-linux.mjs
```

> 若宿主机 `node_modules` 是 macOS 平台安装（含 Darwin 二进制依赖），在 Linux 容器内运行前需
> 用 Linux 平台的依赖副本（本任务在临时目录用 `pnpm install --filter @eterna/access...` 重新安装后
> 复制/挂载该副本；不要把临时副本提交入库）。`--network none` 不需要（脚本只起本机 HTTP 回环），
> 可按内网环境需要保留或去掉。

```bash
# 对抗探针（逐例）
docker run --rm -v "$PWD":/work -w /work node:24-bookworm-slim \
  node packages/access/tests/e2e/probes/attachment-workspace-linux-probe.mjs --case normal

docker run --rm -v "$PWD":/work -w /work node:24-bookworm-slim \
  node packages/access/tests/e2e/probes/attachment-workspace-linux-probe.mjs --case mkdir-swap

docker run --rm -v "$PWD":/work -w /work node:24-bookworm-slim \
  node packages/access/tests/e2e/probes/attachment-workspace-linux-probe.mjs --case swap-loop

# 评审原场景：fd 耗尽（ulimit -n 20），必须 failed/write-failed 且不降级、不写副本
docker run --rm -v "$PWD":/work -w /work node:24-bookworm-slim \
  bash -c 'ulimit -n 20; node packages/access/tests/e2e/probes/attachment-workspace-linux-probe.mjs --case lowfd'
```

```bash
# Linux 容器内跑完整单测（63 个用例全跑，含全部句柄路径用例）
docker run --rm -v "$PWD":/work -w /work node:24-bookworm-slim \
  pnpm --filter @eterna/access exec vitest run tests/attachment-workspace.spec.ts --reporter=verbose
```

## 预期输出（2026-12-30 实测）

- 单测：Linux 容器 `Test Files 1 passed (1); Tests 63 passed (63)`；macOS 本机
  `Tests 50 passed | 13 skipped (63)`（跳过项带标签 `platform=darwin,无 /proc/self/fd:跳过`）。
- 探针：
  - `normal`：`outcome: "written"`、`mode: "handle"`、bob 目录项不变、无 `.tmp-*`；
  - `mkdir-swap`：`outcome: "failed", reason: "race-detected", mode: "handle"`，
    `mkdir` 落在本人旧目录、bob 递归快照完全不变（含目录）、无 `.tmp-*`、审计 `race-detected`；
  - `swap-loop`：`counts` 中仅 `failed:race-detected` 与 `skipped:symlink-attachments`，`mode` 恒为
    `handle`，bob 目录项不变、无 `.tmp-*`、有 `race-detected` 审计；
  - `lowfd`（`ulimit -n 20`）：`outcome: "failed", reason: "write-failed", mode: "handle"`，
    审计 `errorCode: "EMFILE"`，无副本、`fallbackOps: []`、bob 目录项不变。
- E14：HTTP 64 次全部 200；64 条镜像审计；`mode` 仅 `handle`；审计含 `race-detected`
  （本次实测 17 条：17 race-detected / 40 written / 6 symlink-hash-dir / 1 realpath-outside）；
  bob 递归快照完全不变（含目录）；alice 工作区无 `.tmp-*` 残留；结束输出
  `[CLEANUP] removed /tmp/eterna-e14-linux-XXXX exists=false`。

## 清理

- 容器使用 `--rm`，退出即删除容器层（`lowfd` 用例在 fd 耗尽下 `rmSync` 可能失败，临时目录随容器
  删除，不影响宿主机）；
- 宿主机临时目录：脚本 `finally` 均会 `rmSync` 自身 `mkdtemp` 目录；可核对
  `ls -d /tmp/eterna-e14-linux-* /tmp/eterna-probe-* 2>/dev/null` 为空；
- 如复制了 Linux 依赖副本到临时目录（例如 `/tmp/pr257-linux`），用后 `rm -rf` 删除并核对
  `docker ps -a` 无遗留容器。

## 已知限制（macOS 降级路径）

macOS 等不支持 `/proc/self/fd/<dirfd>/<name>` 子路径的环境走降级路径（每次系统调用前重新解析真实路径
并与检查结果比对）；落位失败时 `safeUnlinkTmp` 以 `O_NOFOLLOW` 重试 `unlink`（16×5ms），若活跃攻击者
持续替换目录导致重试仍失败或进程在写入期间崩溃，工作区内可能留下 `.tmp-*` 文件（不自动清理、不跟随
symlink；设计文档 §11.11）。生产 Linux 走目录句柄路径，无此窗口。
