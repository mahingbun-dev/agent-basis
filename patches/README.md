# patches/ — 上游钉版补丁（隔离 B2）

## 补丁清单

| 包 | 版本 | 上游文件 | 原始 sha256 | 补丁后 sha256 | 补丁标记 |
| --- | --- | --- | --- | --- | --- |
| `@deepseek-ai/dsh-attachment-local` | `0.3.0-rc.2` | `lib/index.js` | `8eae0130e2c3f36352f3ce1aaeaed49c04886d9f77528d399612eafb06108fa9` | `383bc7cefc22b1ee154f32958c1f2d5915fa30f756598559d7f9d90b9fccb882` | `ETERNA-B2-PATCH` |

工件：

- `@deepseek-ai__dsh-attachment-local@0.3.0-rc.2.patch`：pnpm patch 文件（sha256 = `abec7335f7276f27fe18c5f1706361af53f8fd38071bf300cb01aeca4b8cdeba`，即 `pnpm-lock.yaml` 的 `patch_hash`；`pnpm-workspace.yaml` 的 `patchedDependencies` 引用它）。
- `apply-dsh-attachment-local-shared-root.mjs`：确定性应用脚本（校验原始/补丁后 sha256、幂等、`--check`、原子写、失败非零退出且不改文件）。

## 为什么打补丁（设计文档 83 §22 / 84 共享根模式与附件库私有边界）

上游 `ensureDurableHome(path)`（`lib/index.js:403-410`）调用 `ensureDurableDirectory(home, parse(home).root)`（`:381-400`），后者无条件 `chmod(target, 0o700)`。附件库 `root = <DSH_HOME>/attachments/v1`，上传持久化时 `ensureDurableHome(dirname(dirname(root)))` 得到共享根 `<DSH_HOME>`（生产 `/data`）。在非降级隔离模式下 `/data` 与 `/data/workspaces` 必须是 `0711 root:root`（供非 root 租户账号进入自有账号目录），首笔附件上传却会把 `/data` 收紧为 `0700`，租户随即无法进入 `/data/workspaces/<account>`（`gate-589e` `normal.mjs` 实测复现）。

补丁只改 `ensureDurableHome`：

- 已存在的 home：`mkdir(home, { recursive: true, mode: 0o700 })` 返回 `undefined` → **不 `chmod`**，仍遍历 `syncDirectory(parent)` 同步到文件系统根；
- 本进程新建的 home（`mkdir(recursive)` 返回新路径）：仍 `chmod(home, 0o700)`，与上游一致；
- `ensureDurableDirectory(path, boundary)` 原样保留：`/data/attachments/v1` 下私有目录（含 `tmp/`）仍 `0700`；
- 对象 `chmod 0400`、`durableHomes` 缓存、`/data/attachments/v1` 寻址、`attachment_owners`、会话日志绝对路径、缓存与回滚均不变。

不采纳「事后 `chmod 0711 /data`」与「把附件库挪到独立私有 home」。

## 用法

```sh
# 应用（幂等；原始 sha256 不匹配即非 0 退出且不改文件）
node patches/apply-dsh-attachment-local-shared-root.mjs <path/to/dsh-attachment-local/lib/index.js>

# 只校验是否已是补丁后字节（构建探针/运行时就绪检查用）
node patches/apply-dsh-attachment-local-shared-root.mjs <path/to/lib/index.js> --check
```

接线位置：

- 镜像全局副本：`Dockerfile` 在 `npm i -g @deepseek-ai/dsh@${DSH_VERSION}` 之后对 `$DSH_PKG/node_modules/@deepseek-ai/dsh-attachment-local/lib/index.js` 应用（entrypoint `exec dsh` 加载的是这份；脚本留存 `/usr/local/libexec/eterna/apply-dsh-attachment-local-shared-root.mjs`）；构建探针 RUN 用 `--check` 断言标记与新 sha256，失败即构建失败。
- 工作区 pnpm 副本：`pnpm-workspace.yaml` `patchedDependencies`（pnpm 11 权威设置位；根 `package.json` 的 `pnpm.patchedDependencies` 被 pnpm 11 忽略），`pnpm install --frozen-lockfile` 后工作区 `node_modules/.pnpm` 内副本 sha256 = `383bc7ce…`。

## 上游、回滚与升级 DSH_VERSION

- 上游修复优先：上游 `@deepseek-ai/dsh-attachment-local` 合并等价修复（`ensureDurableHome` 不 chmod 已存在 home）并随 DSH 发布后，删除本目录补丁、`pnpm-workspace.yaml` 的 `patchedDependencies`、lockfile `patchedDependencies`/`patch_hash`，以及 `Dockerfile` 的 COPY/apply/probe 段，重新生成 lockfile 并复跑验收。对外 issue/PR 只由管理员/负责人经官方渠道报送（草稿见 `b2-upstream-draft.md`，不进仓）。
- 升级 `DSH_VERSION`：原始 `lib/index.js` sha256 变化会使 `apply-…mjs`（以及镜像构建/探针）失败，从而阻止带病镜像出闸。须重新基于新版本 `pnpm patch` 生成补丁，更新补丁文件、`pnpm-workspace.yaml`、lockfile 与本 README 的 sha256，并复跑：`docker/profile/attachment-shared-root-patch.test.mjs`、镜像构建探针、逐入口/逐进程首笔上传四时间点验收、两租户隔离与重启后复验、`gate-589e` `normal.mjs` 语义复跑。
- 回滚：恢复 `Dockerfile`（去掉补丁 COPY/apply 与探针 `--check`）、`pnpm-workspace.yaml`、`pnpm-lock.yaml`，删除 `patches/` 并重建镜像。**注意**：回滚后 `ensureDurableHome` 恢复无条件 `chmod 0700`，必须同时回退共享根 0711 模式（降级模式）或暂停非降级隔离模式，不能只回滚补丁而保留共享根 0711 供租户进入。
