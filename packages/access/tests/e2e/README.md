# attachment-workspace 端到端/对抗验证脚本（Linux 句柄路径）

本目录脚本用于验证 79/80 号设计文档 §9.3.1 的符号链接替换竞争（TOCTOU）防护：

- `attachment-workspace-e14-linux.mjs`：E14（真实 cordis 插件 + 真实 HTTP 上传 + 同账号攻击进程并发替换目录）；
- `probes/attachment-workspace-linux-probe.mjs`：对抗探针（`normal` / `lowfd` / `mkdir-swap` / `swap-loop`）。

所有脚本只在系统临时目录（`mkdtemp`）内创建临时 tenantRoot 与临时账号（alice/bob），
**不使用生产 `/data` 与真实用户账号**；结束时恢复目录、停止子进程并删除临时根。

## 正常业务验收

在已安装 Linux 依赖的隔离实例运行 `node packages/access/tests/e2e/attachment-workspace-e14-linux.mjs --normal`。检查每次 HTTP 返回时的副本与归属、句柄模式审计、其他账号目录和临时文件清理。归属表为内存替身，租户实际写权限需另用产品容器验收。

## 运行环境

生产形态容器 `node:24-bookworm-slim`（同 `Dockerfile`，Node v24.24.0 自带 TypeScript 类型擦除，
可直接运行 `.ts` 源码）。脚本依赖仓库 `node_modules`（`@deepseek-ai/cordis`、`@eterna/access`
的已安装依赖）。若宿主机是 macOS，直接挂载宿主 `node_modules` 会因平台二进制不匹配失败，
因此先在临时目录复制源码并用 Linux 容器安装 Linux 平台依赖（安装步骤需网络；运行步骤只起本机
HTTP 回环，可加 `--network none`）：

```bash
# 1) 复制源码到临时目录（排除宿主依赖与无关目录；不要把临时副本提交入库）
rm -rf /tmp/pr257-linux
mkdir -p /tmp/pr257-linux
rsync -a --exclude node_modules --exclude .git --exclude .secrets --exclude .env --exclude .env.local \
  --exclude docs --exclude artifacts --exclude releases --exclude gui-test-screenshots --exclude tmp \
  --exclude market --exclude deploy --exclude docker --exclude acceptance ./ /tmp/pr257-linux/

# 2) 在 Linux 容器内安装 pnpm 与 Linux 平台依赖
docker run --rm -v /tmp/pr257-linux:/work -w /work node:24-bookworm-slim bash -lc \
  'corepack enable && corepack prepare pnpm@11.7.0 --activate >/dev/null 2>&1; pnpm install --frozen-lockfile --filter @eterna/access...'
```

> 后续只改了源码/测试/脚本时，把对应文件 `rsync` 同步到 `/tmp/pr257-linux/` 即可（保留已安装的
> Linux `node_modules`），无需重新安装。以下命令均挂载 `/tmp/pr257-linux`，可原样复跑。

```bash
# E14（Linux 句柄路径端到端）
docker run --rm --network none -v /tmp/pr257-linux:/work -w /work node:24-bookworm-slim \
  node packages/access/tests/e2e/attachment-workspace-e14-linux.mjs
```

```bash
# 对抗探针（逐例）
docker run --rm --network none -v /tmp/pr257-linux:/work -w /work node:24-bookworm-slim \
  node packages/access/tests/e2e/probes/attachment-workspace-linux-probe.mjs --case normal

docker run --rm --network none -v /tmp/pr257-linux:/work -w /work node:24-bookworm-slim \
  node packages/access/tests/e2e/probes/attachment-workspace-linux-probe.mjs --case mkdir-swap

docker run --rm --network none -v /tmp/pr257-linux:/work -w /work node:24-bookworm-slim \
  node packages/access/tests/e2e/probes/attachment-workspace-linux-probe.mjs --case swap-loop

# 评审原场景：fd 耗尽（ulimit -n 20），必须 failed/write-failed 且不降级、不写副本
docker run --rm --network none -v /tmp/pr257-linux:/work -w /work node:24-bookworm-slim \
  bash -c 'ulimit -n 20; node packages/access/tests/e2e/probes/attachment-workspace-linux-probe.mjs --case lowfd'
```

```bash
# Linux 容器内跑完整单测（63 个用例全跑，含全部句柄路径用例；容器内无需 pnpm）
docker run --rm --network none -v /tmp/pr257-linux:/work -w /work/packages/access node:24-bookworm-slim \
  ./node_modules/.bin/vitest run tests/attachment-workspace.spec.ts --reporter=verbose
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
