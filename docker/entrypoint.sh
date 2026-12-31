#!/bin/sh
# Eterna Agent 容器入口:渲染 profile → 建立插件 symlink → 启动 dsh(web 或 ACP)。
#
# 关键事实(2026-11-09 实测):
# - `dsh --host` 只收具体接口地址,拒通配 → 启动时解析容器 eth0 IP。
# - profile node_modules 只放本仓 @eterna 插件 symlink;@deepseek-ai 家族一律
#   指向全局 dsh 自带拷贝(版本与运行时严格一致——指向工作区/registry 另装拷贝
#   会因版本错配被 dsh 静默 disable preset 行,宿主验收实例 2026-11-09 实测)。
#   rc.5 起 dsh 自带 dsh-mcp-client/dsh-acp-app 同版依赖(T37),不再单独全局安装。
# - patch/manifest 模板渲染走哈希门控(2026-11-12 重构):模板(+relay token 盐)
#   未变则保留卷上用户文件——插件页启停(cordis.patch.yml disabled: 标记)、包级
#   启停与模型设置(package.json dsh.profile / patch llm-pi-ai 行)跨重启持久;
#   模板变更(镜像升级)才重渲染,并把旧文件的启停标记/追加覆写行/bundles 选择
#   窄移植到新渲染。模型行 llm-pi-ai 的 providers 与设置-模型「默认模型」
#   (agent-default-model 行 config)按上一版模板快照三方合并:用户改过的字段/路由
#   保留,未改字段仍随新模板升级(2026-12-18 修复「设置-模型修改已有供应商配置,
#   升级/重启后恢复修改前配置」;2026-11-19 新增 provider 事故注见
#   docker/profile/transplant-profile.mjs 头注)。
#   提示词工坊托管值(2026-11-18 补:migrate-prompt-edits.mjs)另走基线快照移植
#   ——persona/plan-mode section/maxBytes 共 6 条,经「旧文件 vs 基线快照」判定
#   用户编辑后搬到新渲染;模板基线自身的更新照常落地。此前模板变更升级会把
#   工坊编辑打回默认(0.1.13→0.1.14 实证)。
#   会话/存储/审计全在卷,升级镜像不丢数据。
# - bootstrap token 打印在 stdout(docker logs 取);首次浏览器连接消费后,
#   BrowserAuth 会话签名落卷 credentials(重启不掉线)。
#
# 2026-11-20 rc.5(T31/T42;49 §5.7/50 §3.7):
# - ETERNA_FORM=acp:独立 profile eterna-acp(package.acp.json=base+acp-app),
#   **stdout 是 ACP JSON-RPC 专用通道**——entrypoint 自身日志逐条走 stderr(log()),
#   禁止全局 `exec 1>&2`(它会把 dsh 的 JSON-RPC 一并改道,54 §4.11);不启动 relay、
#   不起 web server,不跑 web 存量迁移;最后 exec dsh --profile eterna-acp。
# - profile 渲染加 flock($DSH_HOME/.profile-render.lock):web 与 ACP 共享 /data
#   同时首启时互斥,避免并发写 package.json/cordis.patch.yml。
# - /data mountpoint 预检(48 §6.1):漏挂 → 拒启,把「静默丢数据」变成启动失败。
# - DSH_AGENTS_HOME 缺省 /data/agents(48 §6.2;compose 显式注入同值)。
set -eu

# ── 直接命令模式(2026-11-20 W4 基座门禁修复)────────────────────────────────
# `docker run <img> dsh --version` / `node -v` / `sh -c '…'` 是镜像自检的标准形态。
# 历史实现在此处无条件先过 MIMO_API_KEY 断言(下一行),任何探针都被拦死——W4 门禁
# 的 dsh --version / node -v / v1 stripped / fonts-python 四节全部只输出
# "MIMO_API_KEY required",零断言可达。
# 规则:首个参数以 `-` 开头 = dsh 旗标,保持历史语义(继续走完整启动链,末尾
# `exec dsh "$@"`);否则视为显式命令,直接 exec —— 不渲染 profile、不碰 /data、
# 不要求 MIMO_API_KEY。生产 compose 均不传 command(两份 compose 无 command: 行),
# 故生产路径零变化。凭据无需注入:探针只读。
case "${1-}" in
  -*) : ;;
  *)
    # 单个 argv 里带空格(如 docker run <img> "dsh --version")的探针形态按 sh -c 解释
    # ——门禁脚本的引号习惯各不相同,两种写法都要能到达断言,否则又是一轮白跑。
    if [ "$#" -eq 1 ] && [ "${1#* }" != "$1" ]; then
      exec sh -c "$1"
    fi
    exec "$@"
    ;;
esac

: "${MIMO_API_KEY:?MIMO_API_KEY required (env / compose .env——默认模型走 MiMo 直连)}"
REPO=/repo
DSH_HOME="${DSH_HOME:-/data}"
export DSH_HOME
DSH_AGENTS_HOME="${DSH_AGENTS_HOME:-$DSH_HOME/agents}"
export DSH_AGENTS_HOME

# ── 0. 形态分派(ETERNA_FORM,31 号 §2.5/40 号 S-5;rc.5 增 acp)──────────────
# 缺省=base:现网 docker-compose.yml 无此 env(40 号 §1 表第 2 行),缺省行为必须与
# 历史现状逐字等价——2.5 裁剪/2.6 治理/4 家族链接/4.5 relay/5 启动各步一行不改,
# 仅 profile 目录、patch 模板、manifest 模板、第 3 步 @eterna 清单按形态取值。
# web 是 base 的同义别名(50 §6 表把 web 列为合法值,历史实现叫 base)。
# 非法值 fail-closed 拒启(40 号 §9 Q4):不静默按 base 落。
ETERNA_FORM="${ETERNA_FORM:-base}"
case "$ETERNA_FORM" in
  base|web)
    PROFILE_NAME=eterna-web
    PATCH_TEMPLATE="$REPO/docker/profile/cordis.patch.yml.template"
    PROFILE_PACKAGE="$REPO/docker/profile/package.json"
    ;;
  super)
    PROFILE_NAME=eterna-super
    PATCH_TEMPLATE="$REPO/docker/profile/cordis.super.patch.yml.template"
    PROFILE_PACKAGE="$REPO/docker/profile/package.json"
    ;;
  acp)
    PROFILE_NAME=eterna-acp
    PATCH_TEMPLATE="$REPO/docker/profile/cordis.acp.patch.yml.template"
    PROFILE_PACKAGE="$REPO/docker/profile/package.acp.json"
    ;;
  *)
    printf '%s\n' "[entrypoint] ETERNA_FORM 非法值: $ETERNA_FORM(仅 base|web|super|acp)——fail-closed 拒启(31 号 §2.5/40 号 S-5)" >&2
    exit 1
    ;;
esac
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE_NAME"

# log(): ACP 形态下 stdout 只能有 JSON-RPC;entrypoint 自己的输出逐条进 stderr。
# 其它形态保持历史行为(docker logs 走 stdout)。
log() {
  if [ "$ETERNA_FORM" = "acp" ]; then
    printf '%s\n' "$*" >&2
  else
    printf '%s\n' "$*"
  fi
}
log "[entrypoint] form=$ETERNA_FORM profile=$PROFILE_NAME template=$(basename "$PATCH_TEMPLATE") manifest=$(basename "$PROFILE_PACKAGE")"

# ── 0.1 /data 持久化预检(48 §6.1,必须)──────────────────────────────────
# /data 必须是挂载点(host bind 或 named volume 均成立)。漏挂时数据全落容器层,
# 容器一换镜像就丢——把静默丢失改成启动失败是唯一可靠护栏。
if ! awk '$2 == "/data" { found = 1 } END { exit found ? 0 : 1 }' /proc/mounts; then
  printf '%s\n' "[entrypoint] FATAL /data 不是挂载点——数据会落容器层,拒启(48 §6.1)" >&2
  exit 1
fi
log "[entrypoint] /data mountpoint OK (DSH_HOME=$DSH_HOME DSH_AGENTS_HOME=$DSH_AGENTS_HOME)"

# ── 0.2 DSH_AGENTS_HOME(48 §6.2)─────────────────────────────────────────
# 上游 rc.5 用它装用户级 AGENTS.md 与 user skills(默认 ~/.agents = 容器层)。
# 这里兜底建目录并收紧 0700;不在 $DSH_HOME 下时只告警(可能是运维显式指定)。
mkdir -p "$DSH_AGENTS_HOME"
chmod 700 "$DSH_AGENTS_HOME" 2>/dev/null || true
case "$DSH_AGENTS_HOME" in
  "$DSH_HOME"/*) ;;
  *) log "[entrypoint] WARNING DSH_AGENTS_HOME=$DSH_AGENTS_HOME 不在 $DSH_HOME 下——用户级 AGENTS/skills 可能落容器层" ;;
esac

# ── 0.3 临时止血配置预检(2026-12-30 负责人临时处置;设计文档 85)──────────────
# 与 access 插件内 parseLockdownEnv/resolveLockdown 同规则:开关只认 1/0/留空;
# 开启时名单必填、格式合法、且账号须存在于 users.db(首启空库按 seedAdmin 规则
# 模拟播种判断)。任何不满足 → FATAL 拒启——防「开关没打开却以为打开」与
# 「名单没配好把所有人锁在外面」。ACP 形态不挂 access 插件,跳过。
LOCKDOWN_SWITCH=""
if [ "$ETERNA_FORM" = "acp" ]; then
  log "[entrypoint] form=acp:跳过临时限制配置预检(ACP 形态不挂 access 插件)"
else
  ACCESS_DIR="${ETERNA_ACCESS_DIR:-$DSH_HOME/access}"
  node /repo/docker/profile/check-lockdown-config.mjs --access-dir "$ACCESS_DIR" \
    || { printf '%s\n' "[entrypoint] FATAL 临时限制配置预检失败——拒启(原因见上一行;设计文档 85)" >&2; exit 1; }
  LOCKDOWN_SWITCH="$(node -e 'process.stdout.write(String(process.env.ETERNA_LOCKDOWN_TRUSTED_ONLY ?? "").trim())')"
fi
# ── 0.3 隔离修复 Phase 0（开发 83/84）：prepare_runtime ──────────────────
# 在 profile 渲染前调用（渲染结果需要按有效 ETERNA_ALLOW_FULL_ACCESS 处理）：
#   - 显式 ETERNA_DEGRADED_MODE=1 / ETERNA_SKIP_ISOLATION_SELFCHECK=1 / setpriv
#     或 useradd 缺失 / 迁移全局致命失败 / 启动自检失败 → 降级模式（export DEGRADED=1 +
#     ALLOW_FULL_ACCESS=0）；降级保留已完成的前置目录权限收紧（DSH_HOME/TENANT_ROOT 0711、
#     access 0700）及迁移已写入的部分结果，不再继续后续迁移/自检/管理面收紧；
#   - 非降级模式启动顺序（B-1/B-5/m-11/m-14）：
#     ① 自检前置条件：mkdir -p "$TENANT_ROOT"；只对 $DSH_HOME / $TENANT_ROOT 授予
#        穿越权 0711（不放宽内容读）；管理面 access 目录建为 0700；
#     ② landlock-run 校验/兜底安装（必须在自检之前；源路径匹配 linux 平台包；
#        安装前 --probe 校验；统一尊重 ETERNA_LANDLOCK_LAUNCHER）；
#     ②.5 migrate-isolation.mjs --prepare 自检前最小修复（m-6 分界：只做账号根/.tmp
#        校验/重建、OS 身份补分配、账号根/.tmp 属主与 0700 修复、写回 os_uid；不做全树
#        chown/P0-1 归一/不写完成标记；单账号错误只隔离该账号，退出码仍 0；全局致命错误
#        有限重试后强制降级，理由 migration-prepare failed）；
#     ③ 启动自检（跳过已隔离/不健康账号；stderr 落 $DSH_HOME/access/isolation-selfcheck.log，
#        JSON warnings 逐条打印；自检失败强制降级）；
#     ③.5 自检通过后才执行 migrate-isolation.mjs 全量迁移（全树 chown + P0-1 权限归一
#        + 写完成标记 + 清历史隔离记录；全局致命错误有限重试后强制降级，理由 migration failed）；
#     ④ 自检与全量迁移通过后才收紧 /repo /app 0700、管理面目录全部 mkdir -p + chmod 0700。
LAUNCHER_DEFAULT=/usr/local/libexec/eterna/landlock-run
find_landlock_launcher_src() {
  _dsh_pkg="${DSH_PKG:-}"
  if [ -z "$_dsh_pkg" ] && command -v dsh >/dev/null 2>&1; then
    _dsh_pkg="$(dirname "$(dirname "$(readlink -f "$(command -v dsh)")")")"
  fi
  for _root in /repo/node_modules/.pnpm "$_dsh_pkg/node_modules"; do
    [ -n "$_root" ] && [ -d "$_root" ] || continue
    _found="$(find "$_root" -path '*node-addon-system-linux-*/bin/landlock-run' -type f 2>/dev/null | head -1)"
    if [ -n "$_found" ]; then
      printf '%s' "$_found"
      return 0
    fi
  done
  return 1
}
ensure_landlock_launcher() {
  LAUNCHER="${ETERNA_LANDLOCK_LAUNCHER:-$LAUNCHER_DEFAULT}"
  if [ -x "$LAUNCHER" ]; then
    if "$LAUNCHER" --probe >/dev/null 2>&1; then
      log "[entrypoint] landlock launcher OK（--probe 通过）：$LAUNCHER"
    else
      log "[entrypoint] ERROR landlock launcher 已存在但 --probe 未通过：$LAUNCHER"
    fi
    return 0
  fi
  if [ -n "${ETERNA_LANDLOCK_LAUNCHER:-}" ]; then
    log "[entrypoint] ERROR ETERNA_LANDLOCK_LAUNCHER 指向的启动器不可执行：$LAUNCHER"
    return 1
  fi
  if ! LAUNCHER_SRC="$(find_landlock_launcher_src)"; then
    log "[entrypoint] ERROR 未找到 landlock-run 源文件（*node-addon-system-linux-*/bin/landlock-run），无法补齐 $LAUNCHER"
    return 1
  fi
  if ! "$LAUNCHER_SRC" --probe >/dev/null 2>&1; then
    log "[entrypoint] ERROR landlock-run 源文件 --probe 未通过，拒绝安装：$LAUNCHER_SRC"
    return 1
  fi
  mkdir -p "$(dirname "$LAUNCHER")" 2>/dev/null || true
  chmod 0755 "$(dirname "$LAUNCHER")" 2>/dev/null || true
  if install -m 0755 -o root -g root "$LAUNCHER_SRC" "$LAUNCHER" 2>/dev/null     || { cp "$LAUNCHER_SRC" "$LAUNCHER" && chown root:root "$LAUNCHER" && chmod 0755 "$LAUNCHER"; }; then
    if "$LAUNCHER" --probe >/dev/null 2>&1; then
      log "[entrypoint] landlock launcher 兜底安装完成（--probe 通过；源=${LAUNCHER_SRC}）：$LAUNCHER"
      return 0
    fi
    log "[entrypoint] ERROR landlock launcher 副本 --probe 未通过：$LAUNCHER"
    return 1
  fi
  log "[entrypoint] ERROR landlock launcher 兜底安装失败：${LAUNCHER}（源=${LAUNCHER_SRC}）"
  return 1
}
emit_degraded_banner() {
  log "[entrypoint] ============================================================"
  log "[entrypoint] 降级模式已启用（reason=${DEGRADED_REASON}）；ETERNA_ALLOW_FULL_ACCESS 强制 0"
  log "[entrypoint] 降级行为：保留已完成的前置目录权限收紧（DSH_HOME/TENANT_ROOT 0711、access 0700）及迁移已写入结果；不再继续后续迁移/自检/管理面收紧；不安装子进程降权与 P0-1 归一包装；不渲染 danger-full-access 预设"
  log "[entrypoint] 降级已知风险：子进程（以及若仍可达的 Web 终端）以 root 运行；完全访问档不可用；读文件工具路径限制仍生效，不能替代子进程隔离"
  log "[entrypoint] ============================================================"
}
# m-6 两阶段迁移共用实现：phase=prepare（自检前最小修复）或 full（自检通过后全量迁移）。
# 单账号错误只隔离该账号（退出码仍 0），仅全局致命错误重试 1 次后置 DEGRADED=1。
run_isolation_migration() {
  _migrate_phase="$1"
  mkdir -p "$DSH_HOME/access" 2>/dev/null || true
  chmod 700 "$DSH_HOME/access" 2>/dev/null || true
  MIGRATE_LOG="$DSH_HOME/access/isolation-migrate.log"
  MIGRATE_RC=1
  MIGRATE_JSON=""
  MIGRATE_SUMMARY=""
  MIGRATE_READY="false"
  MIGRATE_ATTEMPT=1
  while [ "$MIGRATE_ATTEMPT" -le 2 ]; do
    set +e
    if [ "$_migrate_phase" = "prepare" ]; then
      MIGRATE_JSON="$(node /repo/scripts/migrate-isolation.mjs --prepare 2>>"$MIGRATE_LOG")"
    else
      MIGRATE_JSON="$(node /repo/scripts/migrate-isolation.mjs 2>>"$MIGRATE_LOG")"
    fi
    MIGRATE_RC=$?
    set -e
    MIGRATE_SUMMARY="$(printf '%s' "$MIGRATE_JSON" | node -e '
      let s = "";
      process.stdin.on("data", (d) => { s += d; }).on("end", () => {
        try {
          const j = JSON.parse(s);
          process.stdout.write(" accounts=" + (j.accounts || []).length + " errors=" + (j.errors || []).length + " warnings=" + (j.warnings || []).length + " quarantined=" + (j.quarantined || []).length + " fatal=" + ((j.fatalErrors || []).length) + " identityErrors=" + ((j.identityErrors || []).length) + " ready=" + (j.ready === true ? "true" : "false") + " permNormalize=" + (j.permNormalize ? "1" : "0"));
        } catch { process.stdout.write(""); }
      });
    ' 2>/dev/null || true)"
    MIGRATE_READY="$(printf '%s' "$MIGRATE_JSON" | node -e '
      let s = "";
      process.stdin.on("data", (d) => { s += d; }).on("end", () => {
        try { process.stdout.write(JSON.parse(s).ready === true ? "true" : "false"); } catch { process.stdout.write("false"); }
      });
    ' 2>/dev/null || true)"
    [ -n "$MIGRATE_READY" ] || MIGRATE_READY="false"
    if [ "$MIGRATE_RC" = "0" ]; then break; fi
    if [ "$MIGRATE_ATTEMPT" -lt 2 ]; then
      log "[entrypoint] WARNING migrate-isolation(${_migrate_phase}) 第 $MIGRATE_ATTEMPT 次失败（exit=${MIGRATE_RC}），1s 后重试"
      sleep 1
    fi
    MIGRATE_ATTEMPT=$((MIGRATE_ATTEMPT + 1))
  done
  if [ "$_migrate_phase" = "prepare" ]; then
    ISOLATION_PREPARE_JSON="$MIGRATE_JSON"
    ISOLATION_PREPARE_RC="$MIGRATE_RC"
  else
    ISOLATION_FULL_JSON="$MIGRATE_JSON"
    ISOLATION_FULL_RC="$MIGRATE_RC"
  fi
  if [ "$MIGRATE_RC" = "0" ]; then
    if [ "$MIGRATE_READY" = "true" ]; then
      log "[entrypoint] migrate-isolation(${_migrate_phase}): OK${MIGRATE_SUMMARY}（日志：${MIGRATE_LOG}）"
    else
      log "[entrypoint] migrate-isolation(${_migrate_phase}): 完成但不就绪${MIGRATE_SUMMARY}（日志：${MIGRATE_LOG}）"
    fi
    QUARANTINE_WARNINGS="$(printf '%s' "$MIGRATE_JSON" | node -e '
      let s = "";
      process.stdin.on("data", (d) => { s += d; }).on("end", () => {
        try {
          const j = JSON.parse(s);
          for (const a of (j.accounts || [])) {
            if (a && a.quarantined) process.stdout.write(String(a.account || a.userId) + "：" + String((a.errors || []).join("；") || "isolated") + "\n");
          }
        } catch {}
      });
    ' 2>/dev/null || true)"
    if [ -n "$QUARANTINE_WARNINGS" ]; then
      printf '%s\n' "$QUARANTINE_WARNINGS" | while IFS= read -r qline; do
        if [ -n "$qline" ]; then log "[entrypoint] migrate-isolation QUARANTINE: $qline"; fi
      done
    fi
  else
    printf '%s' "$MIGRATE_JSON" | node -e '
      let s = "";
      process.stdin.on("data", (d) => { s += d; }).on("end", () => {
        try {
          const j = JSON.parse(s);
          for (const e of (j.fatalErrors || j.errors || [])) process.stderr.write("[entrypoint] migrate-isolation error: " + String(e) + "\n");
        } catch {}
      });
    ' 2>>"$MIGRATE_LOG" || true
    log "[entrypoint] ERROR migrate-isolation(${_migrate_phase}) 全局失败（exit=${MIGRATE_RC}）${MIGRATE_SUMMARY}——详见 ${MIGRATE_LOG}；按 fail-closed 进入降级模式"
    DEGRADED=1
    if [ "$_migrate_phase" = "prepare" ]; then
      DEGRADED_REASON="migration-prepare failed (exit=$MIGRATE_RC)"
    else
      DEGRADED_REASON="migration failed (exit=$MIGRATE_RC)"
    fi
  fi
}
write_isolation_readiness() {
  mkdir -p "$DSH_HOME/access" 2>/dev/null || true
  chmod 700 "$DSH_HOME/access" 2>/dev/null || true
  if ! ISOLATION_PREPARE_JSON="${ISOLATION_PREPARE_JSON:-}" \
    ISOLATION_FULL_JSON="${ISOLATION_FULL_JSON:-}" \
    ISOLATION_SELFCHECK_JSON="${SELFCHECK_JSON:-}" \
    ISOLATION_SELFCHECK_RAN="${ISOLATION_SELFCHECK_RAN:-0}" \
    ISOLATION_DEGRADED="$DEGRADED" \
    node -e '
      const fs = require("fs");
      const path = require("path");
      const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
      const prep = parse(process.env.ISOLATION_PREPARE_JSON);
      const full = parse(process.env.ISOLATION_FULL_JSON);
      const sc = parse(process.env.ISOLATION_SELFCHECK_JSON);
      const degraded = process.env.ISOLATION_DEGRADED === "1";
      const selfcheckRan = process.env.ISOLATION_SELFCHECK_RAN === "1";
      const primary = full && typeof full === "object" ? full : prep;
      const accountMap = new Map();
      const identityRank = (v) => (v === "restored" ? 3 : v === "created" ? 2 : v === "existing" ? 1 : 0);
      const pickIdentity = (a) => {
        if (a.identity === "restored" || a.identity === "existing" || a.identity === "created") return a.identity;
        if (a.osUserAction === "restored" || a.osUserAction === "existing" || a.osUserAction === "created") return a.osUserAction;
        return "existing";
      };
      for (const src of [prep, full]) {
        if (!src || !Array.isArray(src.accounts)) continue;
        for (const a of src.accounts) {
          if (!a || typeof a.account !== "string") continue;
          const prev = accountMap.get(a.account);
          const nextIdentity = pickIdentity(a);
          const prevIdentity = prev ? pickIdentity(prev) : null;
          if (prev && prevIdentity && identityRank(prevIdentity) > identityRank(nextIdentity)) {
            accountMap.set(a.account, { ...a, identity: prevIdentity });
          } else {
            accountMap.set(a.account, { ...a, identity: nextIdentity });
          }
        }
      }
      const accounts = [...accountMap.values()].map((a) => ({
        account: a.account,
        userId: a.userId,
        osUser: a.osUser ?? null,
        uid: a.uid ?? null,
        gid: a.gid ?? null,
        identity: a.identity,
        quarantined: a.quarantined === true,
      }));
      const list = (v) => (Array.isArray(v) ? v.map((x) => String(x)) : []);
      const mergeList = (...vals) => [...new Set(vals.flatMap(list))];
      const quarantined = mergeList(prep && prep.quarantined, full && full.quarantined,
        accounts.filter((a) => a.quarantined).map((a) => a.account));
      const errors = mergeList(prep && prep.errors, full && full.errors);
      const identityErrors = mergeList(prep && prep.identityErrors, full && full.identityErrors);
      const accountsComplete = accounts.every((a) => typeof a.osUser === "string" && a.osUser.length > 0
        && Number.isSafeInteger(a.uid) && a.uid > 0 && Number.isSafeInteger(a.gid) && a.gid > 0);
      const primaryReady = Boolean(primary && primary.ready === true);
      const selfcheckReady = Boolean(sc && sc.ready === true);
      const ready = !degraded && primaryReady && accountsComplete
        && quarantined.length === 0 && errors.length === 0 && identityErrors.length === 0
        && (!selfcheckRan || selfcheckReady);
      const selfcheck = sc ? {
        ok: sc.ok === true,
        ready: sc.ready === true,
        ...(Array.isArray(sc.isolatedAccounts) ? { isolatedAccounts: sc.isolatedAccounts } : {}),
        ...(Array.isArray(sc.skippedQuarantinedAccounts) ? { skippedQuarantinedAccounts: sc.skippedQuarantinedAccounts } : {}),
        ...(Array.isArray(sc.warnings) ? { warnings: sc.warnings } : {}),
        ...(Array.isArray(sc.checks) ? { checks: sc.checks } : {}),
      } : null;
      const data = {
        ready,
        degraded,
        selfcheck,
        accounts,
        quarantined,
        errors,
        identityErrors,
      };
      const dir = path.join(process.env.DSH_HOME, "access");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = path.join(dir, "isolation-readiness.json");
      const tmp = target + ".tmp-" + String(process.pid);
      try {
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
        fs.chmodSync(tmp, 0o600);
        if (typeof process.getuid === "function" && process.getuid() === 0) {
          try { fs.chownSync(tmp, 0, 0); } catch {}
        }
        fs.renameSync(tmp, target);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch {}
        throw err;
      }
    ' 2>/dev/null; then
    log "[entrypoint] WARNING 写就绪文件失败：$DSH_HOME/access/isolation-readiness.json"
  fi
}
prepare_runtime() {
  TENANT_ROOT="${ETERNA_TENANT_ROOT:-$DSH_HOME/workspaces}"
  DEGRADED=0
  DEGRADED_REASON=""
  REQUESTED_FULL_ACCESS="${ETERNA_ALLOW_FULL_ACCESS:-0}"
  ISOLATION_PREPARE_JSON=""
  ISOLATION_FULL_JSON=""
  ISOLATION_PREPARE_RC=""
  ISOLATION_FULL_RC=""
  SELFCHECK_JSON=""
  SELFCHECK_RC=""
  ISOLATION_SELFCHECK_RAN=0
  if [ "${ETERNA_DEGRADED_MODE:-0}" = "1" ]; then
    DEGRADED=1
    DEGRADED_REASON="env ETERNA_DEGRADED_MODE=1"
  elif [ "${ETERNA_SKIP_ISOLATION_SELFCHECK:-0}" = "1" ]; then
    DEGRADED=1
    DEGRADED_REASON="ETERNA_SKIP_ISOLATION_SELFCHECK=1"
    log "[entrypoint] WARNING ETERNA_SKIP_ISOLATION_SELFCHECK=1 仅限独立测试实例调试，生产禁止设置；已按降级模式运行"
  else
    if ! command -v setpriv >/dev/null 2>&1; then
      DEGRADED=1
      DEGRADED_REASON="missing setpriv"
      log "[entrypoint] ERROR 缺少 setpriv（util-linux）——隔离基线不满足，进入降级模式"
    elif ! command -v useradd >/dev/null 2>&1; then
      DEGRADED=1
      DEGRADED_REASON="missing useradd"
      log "[entrypoint] ERROR 缺少 useradd（passwd）——隔离基线不满足，进入降级模式"
    fi
    if [ "$DEGRADED" = "0" ]; then
      # ① B-1/B-5 前置条件：只授予穿越权 0711（不放宽内容读）；access 日志目录 0700
      mkdir -p "$TENANT_ROOT" 2>/dev/null || log "[entrypoint] WARNING mkdir -p $TENANT_ROOT 失败"
      chmod 711 "$DSH_HOME" "$TENANT_ROOT" 2>/dev/null || log "[entrypoint] WARNING chmod 711 $DSH_HOME $TENANT_ROOT 失败"
      mkdir -p "$DSH_HOME/access" 2>/dev/null || true
      chmod 700 "$DSH_HOME/access" 2>/dev/null || true
      # ② m-10/m-11 launcher 校验/安装必须在自检之前（自检硬依赖该路径）
      ensure_landlock_launcher || log "[entrypoint] WARNING landlock launcher 不可用，将由自检给出失败结论"
      # ②.5 m-6：自检前最小修复（--prepare；只修账号根/.tmp 顶层，不做全树归一）。
      if [ "${ETERNA_SKIP_ISOLATION_MIGRATE:-0}" = "1" ]; then
        log "[entrypoint] migrate-isolation: 跳过（ETERNA_SKIP_ISOLATION_MIGRATE=1）"
      else
        run_isolation_migration prepare
      fi
    fi
    if [ "$DEGRADED" = "0" ]; then
      # ③ 启动自检（stderr 保留到日志，不丢弃；脚本读取隔离名单跳过已隔离账号）
      SELFCHECK_LOG="$DSH_HOME/access/isolation-selfcheck.log"
      log "[entrypoint] isolation selfcheck: 开始（降权探针 / 账号根可写 / 只读写拒绝 / 降权真实性 / 跨账号；stderr=${SELFCHECK_LOG}）"
      ISOLATION_SELFCHECK_RAN=1
      set +e
      SELFCHECK_JSON="$(node /repo/scripts/isolation-selfcheck.mjs --json 2>>"$SELFCHECK_LOG")"
      SELFCHECK_RC=$?
      set -e
      SELFCHECK_SUMMARY="$(printf '%s' "$SELFCHECK_JSON" | node -e '
        let s = "";
        process.stdin.on("data", (d) => { s += d; }).on("end", () => {
          try {
            const j = JSON.parse(s);
            const parts = (j.checks || []).map((c) => c.name + ":" + (c.ok ? (c.skipped ? "skipped" : "ok") : "FAIL") + "(" + c.detail + ")");
            const iso = (j.isolatedAccounts || []).length > 0 ? " isolated=" + (j.isolatedAccounts || []).join(",") : "";
            process.stdout.write(" [" + parts.join("; ") + "]" + iso);
          } catch { process.stdout.write(""); }
        });
      ' 2>/dev/null || true)"
      SELFCHECK_WARNINGS="$(printf '%s' "$SELFCHECK_JSON" | node -e '
        let s = "";
        process.stdin.on("data", (d) => { s += d; }).on("end", () => {
          try {
            const j = JSON.parse(s);
            for (const w of (j.warnings || [])) process.stdout.write(String(w) + "\n");
          } catch {}
        });
      ' 2>/dev/null || true)"
      if [ -n "$SELFCHECK_WARNINGS" ]; then
        printf '%s\n' "$SELFCHECK_WARNINGS" | while IFS= read -r wline; do
          if [ -n "$wline" ]; then log "[entrypoint] isolation selfcheck WARNING: $wline"; fi
        done
      fi
      SELFCHECK_READY="$(printf '%s' "$SELFCHECK_JSON" | node -e '
        let s = "";
        process.stdin.on("data", (d) => { s += d; }).on("end", () => {
          try { process.stdout.write(JSON.parse(s).ready === true ? "true" : "false"); } catch { process.stdout.write("false"); }
        });
      ' 2>/dev/null || true)"
      [ -n "$SELFCHECK_READY" ] || SELFCHECK_READY="false"
      if [ "$SELFCHECK_RC" = "0" ]; then
        if [ "$SELFCHECK_READY" = "true" ]; then
          log "[entrypoint] isolation selfcheck: PASS${SELFCHECK_SUMMARY}（日志：${SELFCHECK_LOG}）"
        else
          log "[entrypoint] isolation selfcheck: PASS(部分账号隔离)${SELFCHECK_SUMMARY}（日志：${SELFCHECK_LOG}）"
        fi
      else
        DEGRADED=1
        DEGRADED_REASON="selfcheck failed (exit=$SELFCHECK_RC)"
        log "[entrypoint] ERROR 隔离基线自检未通过（exit=${SELFCHECK_RC}）${SELFCHECK_SUMMARY}（日志：${SELFCHECK_LOG}）——进入降级模式"
      fi
    fi
    if [ "$DEGRADED" = "0" ]; then
      # ③.5 m-6：自检通过后才做全量迁移（全树 chown / P0-1 归一 / 写完成标记 / 清隔离记录）。
      if [ "${ETERNA_SKIP_ISOLATION_MIGRATE:-0}" != "1" ]; then
        run_isolation_migration full
      fi
    fi
  fi

  write_isolation_readiness
  if [ "$DEGRADED" = "1" ]; then
    ETERNA_DEGRADED_MODE=1
    ETERNA_ALLOW_FULL_ACCESS=0
    export ETERNA_DEGRADED_MODE ETERNA_ALLOW_FULL_ACCESS
    emit_degraded_banner
    return 0
  fi

  ETERNA_DEGRADED_MODE=0
  if [ "$REQUESTED_FULL_ACCESS" = "1" ]; then
    ETERNA_ALLOW_FULL_ACCESS=1
  else
    ETERNA_ALLOW_FULL_ACCESS=0
  fi
  export ETERNA_DEGRADED_MODE ETERNA_ALLOW_FULL_ACCESS
  log "[entrypoint] isolation runtime: 非降级模式（ETERNA_ALLOW_FULL_ACCESS=${ETERNA_ALLOW_FULL_ACCESS}）"

  # ④ 自检通过后的收紧动作（仅非降级模式）
  for d in /repo /app; do
    if [ -e "$d" ]; then
      chmod 700 "$d" 2>/dev/null || log "[entrypoint] WARNING chmod 700 $d 失败"
    fi
  done
  chmod 711 "$DSH_HOME" "$TENANT_ROOT" 2>/dev/null || log "[entrypoint] WARNING chmod 711 $DSH_HOME $TENANT_ROOT 失败"
  # M-1：管理面目录清单单一来源 = deploy/init-data-dirs.sh 的 SUBDIRS（缺文件时回退完整清单）；
  # 跳过 workspaces（保持 0711 仅穿越），其余目录 mkdir -p + chmod 700，另保 DSH_AGENTS_HOME。
  DATA_MGMT_SUBDIRS="$(sed -n 's/^SUBDIRS="\(.*\)"$/\1/p' "$REPO/deploy/init-data-dirs.sh" 2>/dev/null | head -n 1)"
  if [ -z "$DATA_MGMT_SUBDIRS" ]; then
    DATA_MGMT_SUBDIRS=".eterna access agents attachments cache logs market memory-distill office-kit plugins-promoted profiles sessions storages workspaces eterna-prompt-studio knowledge-admin knowledge.wiki"
  fi
  for sub in $DATA_MGMT_SUBDIRS; do
    if [ "$sub" = "workspaces" ]; then continue; fi
    d="$DSH_HOME/$sub"
    mkdir -p "$d" 2>/dev/null || log "[entrypoint] WARNING mkdir -p $d 失败"
    chmod 700 "$d" 2>/dev/null || log "[entrypoint] WARNING chmod 700 $d 失败"
  done
  if [ -d "$DSH_AGENTS_HOME" ]; then
    chmod 700 "$DSH_AGENTS_HOME" 2>/dev/null || log "[entrypoint] WARNING chmod 700 $DSH_AGENTS_HOME 失败"
  fi
  chmod 700 "$PROFILE_DIR" 2>/dev/null || true
  # B3（隔离③）：启动期孤儿账号扫描（只记 WARNING，绝不删除）
  log_orphan_accounts || true
}

# B3（隔离③）：列出 <tenantRoot> 下不在 users.db 的孤儿目录与 /etc/passwd 中
# 不匹配任何 users.os_user 的残留 eterna-u* 系统用户；只读、只告警、绝不删除。
log_orphan_accounts() {
  ORPHAN_SCAN_OUT="$(node - "$TENANT_ROOT" "${ETERNA_ACCESS_DIR:-$DSH_HOME/access}" 2>/dev/null <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const tenantRoot = process.argv[2];
const accessDir = process.argv[3];
const accounts = new Set();
const osUsers = new Set();
let pendingCleanupCount = 0;
try {
  const db = new DatabaseSync(path.join(accessDir, 'users.db'), { readOnly: true });
  try {
    for (const row of db.prepare('SELECT account, os_user FROM users').all()) {
      if (typeof row.account === 'string') accounts.add(row.account);
      if (typeof row.os_user === 'string' && row.os_user !== '') osUsers.add(row.os_user);
    }
    try {
      const pending = db.prepare('SELECT COUNT(*) AS n FROM pending_cleanup').get();
      if (pending && typeof pending.n === 'number') pendingCleanupCount = pending.n;
    } catch {}
  } finally {
    db.close();
  }
} catch {}
const orphanDirs = [];
try {
  for (const entry of fs.readdirSync(tenantRoot, { withFileTypes: true })) {
    if ((entry.isDirectory() || entry.isSymbolicLink()) && !accounts.has(entry.name)) orphanDirs.push(entry.name);
  }
} catch {}
const residualOsUsers = [];
try {
  for (const line of fs.readFileSync('/etc/passwd', 'utf8').split(/\r?\n/)) {
    const user = line.split(':')[0];
    if (/^eterna-u\d+$/.test(user) && !osUsers.has(user)) residualOsUsers.push(user);
  }
} catch {}
if (orphanDirs.length > 0 || residualOsUsers.length > 0 || pendingCleanupCount > 0) {
  process.stdout.write(JSON.stringify({ orphanDirs: orphanDirs.sort(), residualOsUsers: residualOsUsers.sort(), pendingCleanupCount }));
}
NODE
)" || ORPHAN_SCAN_OUT=""
  if [ -n "$ORPHAN_SCAN_OUT" ]; then
    log "[entrypoint] WARNING 孤儿账号扫描（只告警不删除，历史孤儿请人工用 scripts/cleanup-account-dir.mjs 处理）: $ORPHAN_SCAN_OUT"
  fi
}

# danger-full-access 预设块后处理（每次启动按有效 env 修正，不受模板哈希门控限制）
apply_full_access_preset() {
  target="$PROFILE_DIR/cordis.patch.yml"
  [ -f "$target" ] || return 0
  allow="${ETERNA_ALLOW_FULL_ACCESS:-0}"
  reason="default"
  if [ "${ETERNA_DEGRADED_MODE:-0}" = "1" ]; then
    allow="0"
    reason="degraded"
  elif [ "$allow" = "1" ]; then
    reason="env ETERNA_ALLOW_FULL_ACCESS=1"
  fi
  flag="--disable-full-access"
  [ "$allow" = "1" ] && flag="--allow-full-access"
  set +e
  out="$(node /repo/scripts/full-access-preset.mjs "$target" "$flag" 2>/dev/null)"
  rc=$?
  set -e
  if [ "$rc" != "0" ]; then
    log "[entrypoint] WARNING full-access preset 后处理失败（exit=${rc}）"
    if [ "$allow" = "1" ]; then
      # m-5：allow=1 失败时按实际文件内容记录 enabled/disabled/unknown，不伪装 disabled
      if [ ! -r "$target" ]; then
        log "[entrypoint] ERROR full-access preset: unknown (reason=$reason; post-process failed exit=$rc; 文件不可读)"
      elif grep -qE '^[[:space:]]*danger-full-access:' "$target" 2>/dev/null; then
        log "[entrypoint] ERROR full-access preset: enabled (reason=$reason; post-process failed exit=$rc; 文件仍含 danger-full-access 启用条目，实际启用，需人工修复)"
      else
        log "[entrypoint] full-access preset: disabled (reason=$reason; post-process failed exit=$rc; 文件无启用条目)"
      fi
      return 0
    fi
    # allow != 1：marker 块 + 无标记 danger 条目（grep 兜底）全部清理
    sed -i '/__ETERNA_FULL_ACCESS_PRESET_BEGIN__/,/__ETERNA_FULL_ACCESS_PRESET_END__/d' "$target" 2>/dev/null || true
    if grep -qE '^[[:space:]]*danger-full-access:' "$target" 2>/dev/null; then
      awk '
        BEGIN { skipIndent = -1 }
        {
          line = $0
          match(line, /^[ ]*/)
          indent = RLENGTH
          trimmed = line
          sub(/^[ ]+/, "", trimmed)
          if (skipIndent >= 0) {
            if (trimmed == "" || indent > skipIndent) next
            skipIndent = -1
          }
          if (line ~ /^[ ]*danger-full-access:[ ]*$/) {
            skipIndent = indent
            next
          }
          print line
        }
      ' "$target" > "$target.full-access-fallback.tmp" && mv "$target.full-access-fallback.tmp" "$target"
      log "[entrypoint] WARNING full-access preset: 兜底清理无标记 danger-full-access 条目（allow != 1）"
    fi
    if [ ! -r "$target" ]; then
      log "[entrypoint] ERROR full-access preset: unknown (reason=$reason; post-process failed exit=$rc; 文件不可读)"
    elif grep -qE '^[[:space:]]*danger-full-access:' "$target" 2>/dev/null; then
      log "[entrypoint] ERROR full-access preset: enabled (reason=$reason; post-process failed exit=$rc; 兜底清理后仍含 danger 启用条目，需人工修复)"
    else
      log "[entrypoint] full-access preset: disabled (reason=$reason; post-process failed exit=$rc; 兜底清理完成)"
    fi
    return 0
  fi
  mode="$(printf '%s' "$out" | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).mode||""))}catch{}})' 2>/dev/null || true)"
  if [ "$allow" = "1" ] && [ "$mode" = "no-preset" ]; then
    log "[entrypoint] full-access preset: disabled (reason=no-preset in template)"
  elif [ "$allow" = "1" ] && [ "$mode" = "enabled" ]; then
    log "[entrypoint] full-access preset: enabled (reason=$reason)"
  elif [ "$allow" = "1" ]; then
    log "[entrypoint] ERROR full-access preset: unknown (reason=$reason; mode=$mode)"
  else
    log "[entrypoint] full-access preset: disabled (reason=$reason)"
  fi
}

# ── 1. profile 渲染公共件(在 render_profile 内使用)─────────────────────
# 插件启停清单(T2.3,2026-11-19 修正):停用/删除清单必须参与渲染哈希——否则
# 「停用 → 2.5 步裁掉 patch 行 → 重启启用」时模板哈希未变走 keep 路径,
# 被裁掉的行永远回不来(隔离容器 E2E 实测:停用知识底座后重新启用,行不恢复)。
# 清单变化 = 强制从模板重渲染 + 移植用户标记,再按当前清单裁剪;幂等。
DISABLED_FILE="$DSH_HOME/access/disabled-plugins.json"
REMOVED_FILE="$DSH_HOME/access/removed-plugins.json"
RENDER_SALT="${ETERNA_RELAY_TOKEN:-}"
PREV_PATCH=""
PREV_ARG="--"

ensure_rendered() {
  tpl="$1"; dst="$2"; hashfile="$3"; mode="$4"; snapfile="$5"
  want="$( { cat "$tpl"; printf '%s' "$RENDER_SALT"; if [ "$mode" = "patch" ]; then cat "$DISABLED_FILE" "$REMOVED_FILE" 2>/dev/null; fi; } | sha256sum | cut -d' ' -f1 )"
  if [ -f "$dst" ] && [ -f "$hashfile" ] && [ "$(cat "$hashfile")" = "$want" ]; then
    log "[entrypoint] profile 渲染:模板未变,保留用户文件 $(basename "$dst")(启停/模型设置跨重启持久)"
    return 0
  fi
  if [ -f "$dst" ]; then
    log "[entrypoint] profile 渲染:模板变更/首启接管,移植用户标记后重渲染 $(basename "$dst")"
    # 上一版模板快照(2026-12-02):移植脚本据此区分「用户写入的行」与「旧模板有、新
    # 模板删的行」——后者不能被旧渲染复活。快照缺席(本机制上线前的存量卷)= -- ,
    # 退回「一律保留」的老行为(宁可多留一次,也不丢用户的主题/模型选择)。
    node /repo/docker/profile/transplant-profile.mjs "$tpl" "$dst" "$mode" \
      "$( [ -n "$snapfile" ] && [ -f "$snapfile" ] && printf '%s' "$snapfile" || printf '%s' "--" )" \
      || cp "$tpl" "$dst"
  else
    log "[entrypoint] profile 渲染:全新卷,直拷模板 $(basename "$dst")"
    cp "$tpl" "$dst"
  fi
  # 快照必须在渲染成功后写入:它描述的是「此刻 dst 来自哪份模板」,供下次升级比对。
  if [ -n "$snapfile" ]; then cp "$tpl" "$snapfile"; fi
  printf '%s' "$want" > "$hashfile"
}

# ── 2. profile 渲染全链(flock 包裹;web 与 ACP 共享 /data 时互斥)────────
# 时序纪律(不可换序):
#   2(manifest+patch 哈希门控) → prompt 移植 → 2.4 rc.5 存量迁移 → 2.5 启停裁剪
#   → 2.6 治理规则 → 3/3.5 symlink 与旧卷清理 → 4 @deepseek-ai 链。
# 4.5 relay 与 5 启动不在函数内(ACP 不做 relay/web)。
render_profile() {
  # M-1：渲染期 umask 077（管理面 profile 目录/文件默认 0700/0600，不暴露 RELAY_TOKEN）；
  # 函数结束恢复。
  RENDER_OLD_UMASK="$(umask)"
  umask 077
  # ── 1. profile 骨架(不覆盖既有会话数据) ───────────────────────────────
  mkdir -p "$PROFILE_DIR/node_modules/@eterna" "$PROFILE_DIR/node_modules/@deepseek-ai"

  # 临时止血(设计文档 85):先剥离上次注入的「隐藏网页终端 UI」marker 块。必须在
  # PREV_PATCH 复制与 ensure_rendered(哈希/移植)之前——否则 marker 会被当用户行
  # 移植或被 explicitDisabled 当用户显式停用保留,关闭措施后无法无痕恢复。
  if [ "$ETERNA_FORM" != "acp" ] && [ -f "$PROFILE_DIR/cordis.patch.yml" ]; then
    node /repo/docker/profile/apply-lockdown-patch.mjs strip "$PROFILE_DIR/cordis.patch.yml" \
      || { printf '%s\n' "[entrypoint] FATAL 临时限制 patch strip 失败——拒启(设计文档 85)" >&2; exit 1; }
  fi

  # ── 2. 模板哈希门控渲染(2026-11-12 重构,修复「插件启停/模型设置重启即丢」)──
  # 过去每启裸 cp 模板覆盖卷上 cordis.patch.yml 与 package.json——dsh 插件页启停
  # 写 patch 的 disabled: 标记(boot/plugin-manager patch.ts:25-78)、包级启停与
  # 设置弹窗「模型」分区(dsh-config-editor 写 llm-pi-ai 行)全部重启即丢。
  # 现按 sha256(模板内容 + ETERNA_RELAY_TOKEN 盐) 门控:未变→保留用户文件;
  # 首启/模板变更→重渲染,且把旧文件的显式 disabled 标记、仅存于旧文件的用户
  # 覆写行、manifest 的 dsh.profile 块移植到新渲染(2026-11-12 用户拍板)。
  # 2026-11-19 补:设置页新增的 LLM provider 路由(llm-pi-ai config.providers 下模板
  # 没有的键)也随升级移植——此前重渲染整份重置模型行 config,用户自建路由静默消失,
  # 存量会话 lastUsed 仍指向它,dsh-llm 逐轮 NO_ADAPTER(已发生的生产事故)。
  # 2026-12-18 补:模板既有 provider 的用户修改与 agent-default-model 用户选择,按
  # 上一版模板快照(.rendered.cordis.patch.template.snapshot)三方合并保留;未修改
  # 字段的模板更新照常落地——此前重渲染整行 config 按模板重置,设置-模型改完重启
  # 即恢复原值(rc.3 升级实证)。
  # 移植逻辑见 docker/profile/transplant-profile.mjs(可单测,node --test)。
  # 治理红线行不参与移植(其装载由本文件第 2.5 步 admin 清单独立管理)。
  #
  # manifest 模板按形态取值(base/super=package.json,acp=package.acp.json;
  # 50 §3.7)。哈希文件 .rendered.*.sha256 随 profile 目录自然隔离(40 号 §9 Q2)。
  ensure_rendered "$PROFILE_PACKAGE" "$PROFILE_DIR/package.json" "$PROFILE_DIR/.rendered.package.json.sha256" manifest ""
  # 工坊托管值移植(2026-11-18):渲染前快照旧 patch → 渲染后按基线判定把用户改过的
  # persona/section/maxBytes 搬进新渲染。时序纪律:必须在 2.5 启停裁剪之前(其后会按
  # disabled/removed 清单再裁,移植不会复活停用行),也必须在下方 relay token sed 之前
  # (此后除 sed 外不再改本文件)。keep 路径(模板未变)同样跑——基线在册时等值零写,
  # 基线缺席(存量卷首启)借机建立。脚本逐条 fail-closed,失败仅告警不阻塞启动。
  BASELINE_JSON="$PROFILE_DIR/.rendered.cordis.patch.yml.baseline.json"
  if [ -f "$PROFILE_DIR/cordis.patch.yml" ]; then
    PREV_PATCH="$PROFILE_DIR/.prev.cordis.patch.yml"
    cp "$PROFILE_DIR/cordis.patch.yml" "$PREV_PATCH"
    PREV_ARG="$PREV_PATCH"
  fi
  ensure_rendered "$PATCH_TEMPLATE" "$PROFILE_DIR/cordis.patch.yml" "$PROFILE_DIR/.rendered.cordis.patch.yml.sha256" patch "$PROFILE_DIR/.rendered.cordis.patch.template.snapshot"
  chmod 700 "$PROFILE_DIR" 2>/dev/null || true
  chmod 600 "$PROFILE_DIR/cordis.patch.yml" 2>/dev/null || true
  # acp:模板无 preset/工坊托管行(ACP 不挂 prompt-studio),跳过移植,避免无谓写读。
  if [ "$ETERNA_FORM" = "acp" ]; then
    log "[entrypoint] form=acp:跳过工坊托管值移植(ACP 模板无 preset/studio 行)"
  else
    node /repo/docker/profile/migrate-prompt-edits.mjs \
      "$PATCH_TEMPLATE" "$PREV_ARG" "$PROFILE_DIR/cordis.patch.yml" "$BASELINE_JSON" \
      || log "[entrypoint] WARNING 工坊值移植失败(该批托管值保模板默认;成因见上一行)"
  fi

  # ── 2.4 rc.5 存量迁移(B1/H9/H11;54 §4.4 T12–T14)────────────────────────
  # 时序纪律(50 §3.4.1 H9 / §5.5):必须在 prompt 移植之后、4.5 段 relay token sed
  # 之前——sed 之后除占位替换外不再改 patch。
  # 失败策略(47 §H9/H11、50 §5.5、54 §4.11):
  #   - 脚本自身在原文件解析失败时保留原文件、写 0600 留痕
  #     (.upgrade-profile-bundles-backup.json / .upgrade-mcp-servers-backup.json)
  #     并以非 0 退出;
  #   - entrypoint 只告警不阻塞启动——MCP 配置丢失时 dsh 仍可按模板空表启动
  #     (47 §H9「解析失败只告警并保留模板空表」);manifest 真损坏时 dsh 会自己
  #     报错,不必由入口先杀容器。预检(B1)同款:坏 bundle 留痕、boot 不炸。
  #   H11/B18: package.json 的 dsh.profile.bundles 只追加缺失的 rc.5 默认项;
  #            .eterna-default-bundles.json 记 opt-out,用户关闭的项不回加;
  #            写回前备份 package.json.bak-<ts>。
  #   H9:      旧 patch 的 mcp-manager.config.servers / mcp-browser 行合并进新渲染
  #            patch 的 mcp-manager 行(保留模板其余默认;新 patch 自带同名 mcp-client
  #            行时不重复写,防 serverName 双实例;见 migrate-mcp-servers.mjs 头注)。
  # ACP(T31/T42):eterna-acp 是独立清单(base+acp-app),web 默认 bundle 与旧
  # mcp-manager servers 一律**不得**并入——否则 ACP 会拉起 UI/web 行、破坏
  # 「stdout 只含 JSON-RPC、只挂治理三行」的形态。跳过,只留结构预检。
  DSH_PKG="$(dirname "$(dirname "$(readlink -f "$(command -v dsh)")")")"
  if [ "$ETERNA_FORM" = "acp" ]; then
    log "[entrypoint] form=acp:跳过 web 存量迁移(默认 bundle / MCP servers)——ACP 清单只认 package.acp.json"
  else
    MIGRATE_WARN=0
    if ! node /repo/docker/profile/migrate-profile-bundles.mjs \
      "$PROFILE_DIR/package.json" "$PROFILE_PACKAGE" \
      "$PROFILE_DIR/.eterna-default-bundles.json"; then
      MIGRATE_WARN=1
    fi
    if [ -n "$PREV_PATCH" ] && [ -f "$PREV_PATCH" ]; then
      if ! node /repo/docker/profile/migrate-mcp-servers.mjs \
        "$PREV_PATCH" "$PROFILE_DIR/cordis.patch.yml" \
        "$PROFILE_DIR/.upgrade-mcp-servers-backup.json"; then
        MIGRATE_WARN=1
      fi
    fi
    if [ "$MIGRATE_WARN" != "0" ]; then
      log "[entrypoint] WARNING profile 存量迁移有失败项(原文件保留、留痕已写;成因见上方日志)"
    fi
  fi
  # 迁移后预检(B1,47 §B1 第 4 条):坏 bundle 留痕 .upgrade-removed-bundles.json,
  # 上游已下架项删除(先备份 package.json.bak-<ts>)。预检异常不阻塞启动——坏项
  # 由 dsh 的 skippedBundles 语义跳过(profile.ts:543-551),boot 不炸。
  node /repo/scripts/profile-upgrade-check.mjs "$PROFILE_DIR" \
    --boot --apply-removals --install-anchor "$DSH_PKG/package.json" \
    || log "[entrypoint] WARNING profile 预检脚本异常(不阻塞启动;留痕见 $PROFILE_DIR/.upgrade-removed-bundles.json)"
  if [ -n "$PREV_PATCH" ]; then rm -f "$PREV_PATCH"; fi

  # ── 2.5 插件启停清单(T2.3):admin 停用的可停插件 → 渲染时裁剪对应 insert 行
  # (清单文件在文件头定义,已计入渲染哈希:启停变化触发重渲染,行可恢复)──
  if [ -f "$DISABLED_FILE" ] || [ -f "$REMOVED_FILE" ]; then
    node -e '
      const fs = require("fs")
      const read = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")) } catch { return [] } }
      const disabled = new Set([...read(process.argv[1]), ...read(process.argv[2])])
      const removed = new Set(read(process.argv[2]))
      const redLine = new Set(["eterna-governance", "eterna-audit", "eterna-egress", "eterna-access"])
      // 家族行展开(M-M3 T12,2026-11-14):双面包插件拆成 载具行+数据面行 后,
      // 停用主 id 必须连带裁掉家族行,否则浏览器半边仍在(设置分区空转)。
      const family = { "eterna-memory": ["eterna-memory-client", "eterna-memory-admin"] }
      // 领域专家开发助手(58 号,2026-11-30):停用主行连带裁掉产品预设行——预设
      // 直接取消;存量会话恢复由 access 的 mount 回退切到部署默认(标准模式)。
      family["eterna-domain-expert"] = ["preset-domain-expert-builder"]
      // 多模态生成(2026-11-30):停用主行连带裁掉文生图/视频生成两个预设行——预设
      // 直接取消;存量会话恢复由 access 的 preset-guard 回退切到部署默认(标准模式)。
      family["eterna-imagegen"] = ["preset-image-gen", "preset-video-gen"]
      // 共读(2026-12-23):停用主行连带裁掉 eterna-reader-preset —— 预设直接取消;
      // 存量共读子会话恢复由 access 的 preset-guard 回退到部署默认预设。
      family["eterna-reader"] = ["eterna-reader-preset"]
      for (const [main, rows] of Object.entries(family)) {
        if (disabled.has(main)) for (const row of rows) disabled.add(row)
      }
      const file = process.argv[3]
      const lines = fs.readFileSync(file, "utf8").split("\n")
      const out = []
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^\s*- id: (\S+)\s*$/)
        if (m && disabled.has(m[1]) && !redLine.has(m[1]) && /^\s*name:/.test(lines[i + 1] ?? "")) { i++; continue }
        out.push(lines[i])
      }
      fs.writeFileSync(file, out.join("\n"))
      console.log("[entrypoint] plugin strip applied:", [...disabled].filter((id) => !redLine.has(id)).join(", ") || "(none)", "| removed:", [...removed].join(", ") || "(none)")
    ' "$DISABLED_FILE" "$REMOVED_FILE" "$PROFILE_DIR/cordis.patch.yml"
  fi

  # ── 2.6 治理规则渲染(2026-11-10「完全权限全拒」事故修复,方案 A)──────────
  # governance-plugin 读 process.cwd()/.eterna/governance.rules.yml(governance-plugin.ts:74)。
  # 容器 working_dir=/data(compose:23)= ${DSH_HOME}——渲染目标必须是 ${DSH_HOME}/.eterna/。
  # 【2026-11-10 I2 事故修正】原实现按「WORKDIR=/repo」的错误假设渲染到 /repo/.eterna/,
  # 插件读不到 → 空规则集 → fail-closed 默认 ask × 完全权限预设 approval=never = 同毫秒全拒
  # (cherry 会话 session-6b03c31d 实证)。规则集随镜像入仓
  # (docker/profile/governance.rules.yml,工具名逐字对账见其头注);卷上
  # $DSH_HOME/access/governance.rules.yml 存在时优先(运维免重建改规则)。
  GOV_SRC="$DSH_HOME/access/governance.rules.yml"
  if [ ! -f "$GOV_SRC" ]; then
    GOV_SRC=/repo/docker/profile/governance.rules.yml
  fi
  mkdir -p "$DSH_HOME/.eterna"
  cp "$GOV_SRC" "$DSH_HOME/.eterna/governance.rules.yml"
  log "[entrypoint] governance rules: $GOV_SRC -> $DSH_HOME/.eterna/governance.rules.yml (cwd=$(pwd))"

  # ── 3. 插件 symlink(本仓 @eterna/*;形态即清单,40 号 S-5)────────────────
  # compaction(2026-11-12 fork 的上下文压缩家族)必须在此清单内,否则容器内解析不到。
  # attachments(2026-11-12 附件入口,客户端双面包)同理——缺 symlink 即 insert 行静默 disable。
  # memory(2026-11-15 补记):T12 双面插件(引擎行+client/admin 家族行)同样依赖本清单
  # ——实测缺链时 eterna-memory-client/admin 行静默 disable,设置分区「记忆」不出现。
  # knowledge-admin(2026-11-19 融合):知识底座唯一宿主 @eterna/knowledge-admin(四工具 +
  # 知识库工作台 + 账号面),装载行 id 仍是 eterna-knowledge(模板 baked row);symlink
  # 必须在此清单内,否则 insert 行静默 disable。
  # acp(rc.5):模板只挂 eterna-governance/audit/egress 三行,全部来自 @eterna/glue
  # ——profile 目录只链 glue(47 B17「只链需要的包」),不链 UI/业务包。
  if [ "$ETERNA_FORM" = "acp" ]; then
    ETERNA_PKGS="glue"
  else
    # adviser(2026-11-24 54 号 P9):参谋面板双面插件,行在 insert 块末;缺链即整行静默
    # disable(右栏 tab 类型/导引卡/三入口全不出现,access 的 /access/api/adviser/* 恒 503)。
    # domain-expert(2026-11-30 58 号规范):访谈式创建器 + 产品级预设。缺链即 insert 行
    # 静默 disable;预设的 persona/技能目录用 createRequire(baseUrl) 解析本包,故必须建链。
    # mobile(2026-11-30 56 号):底部导航 + 设备探测 + App 下载页。缺链即 insert 行静默
    # disable(导航不出现、侧栏无「移动端」入口、下载页打不开),桌面照旧不报错——
    # 这种"静默降级"最容易漏出部署,清单必须与 patch 模板逐包对齐。
    # imagegen(2026-11-30):多模态生成(文生图/视频生成双预设 + opendesign-media 适配器 +
    # image_generate/video_generate 工具 + 设置分区)。缺链即 insert 行与双预设静默失效。
    # reader(2026-12-23):共读(预览头部按钮 + 独立阅读页 + 浮层输入条 + eterna-reader
    # preset)。缺链即 insert 行与预设静默失效。
    ETERNA_PKGS="glue llm-doctor brand panel prompt-studio access usage-stats compaction attachments memory governance knowledge-admin adviser session-eval presence board domain-expert mobile imagegen reader"
  fi
  for pkg in $ETERNA_PKGS; do
    ln -sfn "$REPO/packages/$pkg" "$PROFILE_DIR/node_modules/@eterna/$pkg"
  done
  if [ "$ETERNA_FORM" != "acp" ]; then
    # creation-skills 别名(preset-cordis skill-filesystem 解析名)
    ln -sfn "$REPO/packages/brand" "$PROFILE_DIR/node_modules/@eterna/creation-skills"
  fi
  # super 形态守卫式补链(31 号 §2.1 super=base⊕tasks+channels+interact+workbench+toolkit):
  # 单镜像内 Tier2 源码始终在(§5 D2),但只有 super 形态建链——base 形态的 profile
  # node_modules/@eterna/ 物理上不存在 Tier2 链接(31 号 §3「base 的轻在于挂载面」与
  # §2.2 铁律 1 的装配对偶)。守卫=包目录 [ -d ] 存在才建链(登记先于落地:tasks/
  # workbench/toolkit 未落地时不建;channels/interact 已落地即建,无挂载行则链路闲置)。
  if [ "$ETERNA_FORM" = "super" ]; then
    for pkg in tasks channels interact workbench toolkit; do
      if [ -d "$REPO/packages/$pkg" ]; then
        ln -sfn "$REPO/packages/$pkg" "$PROFILE_DIR/node_modules/@eterna/$pkg"
        log "[entrypoint] super symlink: @eterna/$pkg"
      fi
    done
  fi
  # 失效 @eterna 软链清理(2026-12-17 WP4.2 容器迁移实测):退役包(如已退役的
  # @eterna/llm-openai)在旧卷 profile/node_modules/@eterna 留下指向新镜像不存在路径
  # /repo/packages/<pkg> 的悬空 symlink。只删已断链([ -L ] && [ ! -e ]),不碰有效链。
  for link in "$PROFILE_DIR/node_modules/@eterna"/*; do
    if [ -L "$link" ] && [ ! -e "$link" ]; then
      rm -f "$link"
      log "[entrypoint] 清理失效 @eterna 软链: $(basename "$link")"
    fi
  done

  # ── 3.5 旧卷迁移(2026-11-19 知识底座融合)──────────────────────────────
  # 融合前 PR #121 曾把 @eterna/knowledge-admin 登记为 profile bundle,另有旧模板/
  # 手工补挂可能留下顶层 `- id: eterna-knowledge-admin` 行。融合后只保留模板 baked
  # row(id=eterna-knowledge,name=@eterna/knowledge-admin)——此处幂等清掉两处遗留,
  # 避免双 Loader source / 重复 provide('eterna-knowledge-accounts')/重复工具注册。
  node - "$PROFILE_DIR/package.json" <<'KBADMIN_LEGACY_MANIFEST'
const fs = require('fs')
const [file] = process.argv.slice(2)
try {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  const bundles = j && j.dsh && j.dsh.profile && j.dsh.profile.bundles
  if (!Array.isArray(bundles) || !bundles.includes('@eterna/knowledge-admin')) process.exit(0)
  j.dsh.profile.bundles = bundles.filter((name) => name !== '@eterna/knowledge-admin')
  fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n')
  console.log('[entrypoint] 迁移: profile bundle 移除 @eterna/knowledge-admin(改为内置行 eterna-knowledge)')
} catch (error) {
  console.log('[entrypoint] 警告: profile manifest 迁移失败 ' + error.message)
}
KBADMIN_LEGACY_MANIFEST
  node - "$PROFILE_DIR/cordis.patch.yml" <<'KBADMIN_LEGACY_PATCH'
const fs = require('fs')
const [file] = process.argv.slice(2)
try {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const out = []
  let skipIndent = -1
  for (const line of lines) {
    const match = /^(\s*)- id: eterna-knowledge-admin\s*$/.exec(line)
    if (match) { skipIndent = match[1].length; continue }
    if (skipIndent >= 0) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      const indent = /^\s*/.exec(line)[0].length
      // 只跳过该条目的更深缩进续行;同/更浅缩进的任何非空行(下一个 `- ` 条目、
      // 顶层注释或 lockdown marker)都结束跳过并保留——旧逻辑会把同缩进注释/
      // marker 当续行吞掉(B-2)。
      if (indent > skipIndent) continue
      skipIndent = -1
    }
    out.push(line)
  }
  const text = out.join('\n')
  if (text !== lines.join('\n')) {
    fs.writeFileSync(file, text)
    console.log('[entrypoint] 迁移: patch 移除遗留 eterna-knowledge-admin 行')
  }
} catch (error) {
  console.log('[entrypoint] 警告: patch 迁移失败 ' + error.message)
}
KBADMIN_LEGACY_PATCH

  # 临时止血(设计文档 85):措施开启时向渲染后 patch 追加「隐藏网页终端 UI」覆盖行
  # (id=ui-sidebar-terminal disabled:true)。放在 3.5 KBADMIN 迁移之后(迁移不得
  # 吞 marker/注释,且 enable 必须晚于所有会重写/裁剪 patch 的步骤)、第 4 步及
  # 4.5 relay sed 之前:后续步骤只读它。lockdown=0 时此处不执行;上次注入的
  # marker 已由 render_profile 开头的 strip 清除,关闭措施按语义级还原(不保证逐字节,见设计 85 §10 第 17 条)。
  if [ "$ETERNA_FORM" != "acp" ] && [ "$LOCKDOWN_SWITCH" = "1" ]; then
    node /repo/docker/profile/apply-lockdown-patch.mjs enable "$PROFILE_DIR/cordis.patch.yml" \
      || { printf '%s\n' "[entrypoint] FATAL 临时限制 patch enable 失败——拒启(设计文档 85)" >&2; exit 1; }
  fi

  # ── 4. @deepseek-ai 家族 → dsh 自带同版拷贝 ─────────────────────────────
  # preset 必须指 dsh 自带拷贝（版本与运行内核严格一致——指向别处会静默 disable）；
  # mcp-client 自 rc.5 起是 dsh 的同版直接依赖(T37/T48),不再单独全局安装。
  # 布局不再写死:优先 npm -g 嵌套布局 <dsh>/node_modules/@deepseek-ai/<pkg>,
  # 否则用 require.resolve 从 $DSH_PKG 解析(pnpm/hoist 布局下依赖可能是 dsh
  # 目录的邻居,如 node_modules/.pnpm/<pkg>@<ver>_.../node_modules/@deepseek-ai/<pkg>)。
  # 缺失/无法解析时清掉悬空链接并给出明确 WARNING,不静默留坏链。
  # mcp-client 仍做一次版本对账(realpath 与内核同版),错版会在 dsh 装载时静默
  # disable mcp-browser 行,日志里必须看得见。
  # DSH_PKG 在 2.4 段计算（profile 预检的安装锚点复用同一值）。
  if [ "$ETERNA_FORM" = "acp" ]; then
    log "[entrypoint] form=acp:不链 dsh-agent-preset/dsh-mcp-client/dsh-tool-session-query(ACP 清单用 dsh 自带 bundle 解析)"
  else
    resolve_dsh_subpkg() {
      _subpkg_name="$1"
      _nested="$DSH_PKG/node_modules/@deepseek-ai/$_subpkg_name"
      if [ -d "$_nested" ] && [ -f "$_nested/package.json" ]; then
        RESOLVED_SUBPKG="$_nested"
        return 0
      fi
      RESOLVED_SUBPKG="$(node -e '
        const path = require("node:path");
        const { createRequire } = require("node:module");
        try {
          const req = createRequire(path.join(process.argv[1], "package.json"));
          const dir = path.dirname(req.resolve(process.argv[2] + "/package.json"));
          process.stdout.write(dir);
        } catch {
          process.exit(1);
        }
      ' "$DSH_PKG" "@deepseek-ai/$_subpkg_name" 2>/dev/null || true)"
      [ -n "$RESOLVED_SUBPKG" ] && [ -d "$RESOLVED_SUBPKG" ] && [ -f "$RESOLVED_SUBPKG/package.json" ]
    }

    DSH_PRESET_DST="$PROFILE_DIR/node_modules/@deepseek-ai/dsh-agent-preset"
    if resolve_dsh_subpkg dsh-agent-preset; then
      ln -sfn "$RESOLVED_SUBPKG" "$DSH_PRESET_DST"
      log "[entrypoint] dsh-agent-preset -> $RESOLVED_SUBPKG"
    else
      rm -f "$DSH_PRESET_DST"
      log "[entrypoint] WARNING dsh 包内缺少/无法解析 @deepseek-ai/dsh-agent-preset（DSH_PKG=${DSH_PKG}）——preset 解析将失效(镜像应自带同版依赖)"
    fi

    MCP_CLI_DST="$PROFILE_DIR/node_modules/@deepseek-ai/dsh-mcp-client"
    if resolve_dsh_subpkg dsh-mcp-client; then
      MCP_CLI="$RESOLVED_SUBPKG"
      ln -sfn "$MCP_CLI" "$MCP_CLI_DST"
      MCP_VER="$(node -e 'try { console.log(require(process.argv[1] + "/package.json").version) } catch { console.log("unreadable") }' "$MCP_CLI")"
      DSH_VER="$(node -e 'try { console.log(require(process.argv[1] + "/package.json").version) } catch { console.log("unreadable") }' "$DSH_PKG")"
      if [ "$MCP_VER" = "$DSH_VER" ]; then
        log "[entrypoint] dsh-mcp-client $MCP_VER == dsh $DSH_VER ($MCP_CLI)"
      else
        log "[entrypoint] WARNING dsh-mcp-client($MCP_VER) 与 dsh($DSH_VER) 版本不一致——mcp-browser 挂载会被静默 disable"
      fi
    else
      rm -f "$MCP_CLI_DST"
      log "[entrypoint] WARNING dsh 包内缺少/无法解析 @deepseek-ai/dsh-mcp-client（DSH_PKG=${DSH_PKG}）——mcp-browser 挂载将失效(镜像应自带,见 Dockerfile 构建期探针)"
    fi

    # WP3.2/D13 会话检索工具（根 sessionQuery 实例，eterna-session-query insert 行引用）
    SESSION_QUERY_TOOL_DST="$PROFILE_DIR/node_modules/@deepseek-ai/dsh-tool-session-query"
    if resolve_dsh_subpkg dsh-tool-session-query; then
      SESSION_QUERY_TOOL="$RESOLVED_SUBPKG"
      ln -sfn "$SESSION_QUERY_TOOL" "$SESSION_QUERY_TOOL_DST"
      SQT_VER="$(node -e 'try { console.log(require(process.argv[1] + "/package.json").version) } catch { console.log("unreadable") }' "$SESSION_QUERY_TOOL")"
      DSH_VER="$(node -e 'try { console.log(require(process.argv[1] + "/package.json").version) } catch { console.log("unreadable") }' "$DSH_PKG")"
      if [ "$SQT_VER" = "$DSH_VER" ]; then
        log "[entrypoint] dsh-tool-session-query $SQT_VER == dsh $DSH_VER ($SESSION_QUERY_TOOL)"
      else
        log "[entrypoint] WARNING dsh-tool-session-query($SQT_VER) 与 dsh($DSH_VER) 版本不一致——eterna-session-query 挂载会被静默 disable"
      fi
    else
      rm -f "$SESSION_QUERY_TOOL_DST"
      log "[entrypoint] WARNING dsh 包内缺少/无法解析 @deepseek-ai/dsh-tool-session-query（DSH_PKG=${DSH_PKG}）——eterna-session-query 挂载将失效(镜像应自带,见 Dockerfile 构建期探针)"
    fi
  fi

  apply_full_access_preset
  chmod 600 "$PROFILE_DIR/cordis.patch.yml" 2>/dev/null || true
  umask "$RENDER_OLD_UMASK"
}

# flock 互斥(T42):web 与 ACP 共享同一 /data,同时首启会并发写 profile
# package.json/cordis.patch.yml。锁文件放 $DSH_HOME(随卷持久,跨容器可见)。
# 无 flock(极简镜像)时告警放行——单形态场景与历史行为等价。
run_render() {
  if [ "$ETERNA_FORM" = "acp" ]; then
    render_profile >&2
  else
    render_profile
  fi
}
PROFILE_RENDER_LOCK="$DSH_HOME/.profile-render.lock"
if command -v flock >/dev/null 2>&1; then
  exec 9>"$PROFILE_RENDER_LOCK"
  flock -x 9
  # m-14：自检/迁移与 profile 渲染纳入同一 flock，防 web/ACP 并发启动互相踩探针/迁移
  prepare_runtime
  run_render
  flock -u 9
  exec 9>&-
else
  log "[entrypoint] WARNING flock 不可用——profile 渲染/自检/迁移无互斥锁(web/ACP 同时首启有竞争风险)"
  prepare_runtime
  run_render
fi

# ── 2.7 版本与发布说明(55 号 §5.3 ③):缺当前版本说明 = 镜像不合规,拒启 ──
# VERSION 是唯一事实源(仓库根,随镜像进 /repo);镜像 tag 与它一致由部署脚本
# deploy/release-notes-check.sh 在 build 之前判。这里只兜「镜像里没有这一版的
# 说明」——有人绕过 SOP 直接 compose up 时,这是最后一道。
# ALLOW_MISSING_RELEASE_NOTES=1 是留痕式后门(仅限热修):必须显式打开,日志一行可 grep。
RELEASE_VERSION="$(tr -d '[:space:]' < /repo/VERSION 2>/dev/null || true)"
if [ -z "$RELEASE_VERSION" ]; then
  printf '%s\n' "[entrypoint] FATAL 缺少 /repo/VERSION——镜像不合规(55 号 §5.1)" >&2
  exit 1
fi
if [ ! -s "/repo/releases/$RELEASE_VERSION/release.json" ]; then
  if [ "${ALLOW_MISSING_RELEASE_NOTES:-0}" = "1" ]; then
    log "[entrypoint] WARN $RELEASE_VERSION 缺发布说明,ALLOW_MISSING_RELEASE_NOTES=1 已放行(仅限热修)"
  else
    printf '%s\n' "[entrypoint] FATAL 缺少 releases/$RELEASE_VERSION/release.json——部署规范要求每次发布先写更新内容(55 号 §5.4)" >&2
    exit 1
  fi
else
  log "[entrypoint] release notes: $RELEASE_VERSION"
fi

# ── 沙箱 runner 预检(P1-T3):landlock probe 非 full → 告警(沙箱 fail-closed 由上游保证,
#    预检只做可见性;实测基镜像 probe=full,见隔离计划 T0.1)。
# 沙箱 runner 预检(P1-T3):直调 landlock-run --probe(等价 probe() 语义:exit 0 且无
# partial 标记=full)。包不入顶层 node_modules(可选依赖),按 .pnpm 实际路径定位。
probe_sandbox() {
  _probe_launcher="${ETERNA_LANDLOCK_LAUNCHER:-$LAUNCHER_DEFAULT}"
  if [ ! -x "$_probe_launcher" ] && [ -z "${ETERNA_LANDLOCK_LAUNCHER:-}" ]; then
    _probe_found="$(find_landlock_launcher_src 2>/dev/null || true)"
    [ -n "$_probe_found" ] && _probe_launcher="$_probe_found"
  fi
  SANDBOX_PROBE="unusable"
  if [ -n "$_probe_launcher" ] && [ -x "$_probe_launcher" ]; then
    if OUT="$("$_probe_launcher" --probe 2>/dev/null)"; then
      case "$OUT" in
        *partially\ enforced*) SANDBOX_PROBE="partial" ;;
        *) SANDBOX_PROBE="full" ;;
      esac
    fi
  fi
  if [ "$SANDBOX_PROBE" = "full" ]; then
    log "[entrypoint] sandbox runner: landlock full（${_probe_launcher}）"
  else
    log "[entrypoint] WARNING sandbox runner probe: $SANDBOX_PROBE — 沙箱可能 fail-closed(全拒)或降级,请检查内核"
  fi
}

# ── 5A. ACP 形态(T31;49 §5.7/50 §3.7)───────────────────────────────────
# stdout 只留 ACP JSON-RPC:此后不再有任何 stdout 写;不启动 relay(无 web 面)。
# 治理 ask 由 ACP session/request_permission 承接(模板只挂 governance/audit/egress)。
if [ "$ETERNA_FORM" = "acp" ]; then
  probe_sandbox
  log "[entrypoint] acp:exec dsh --profile $PROFILE_NAME(stdout 保留给 JSON-RPC;日志走 stderr)"
  exec dsh --profile "$PROFILE_NAME" "$@"
fi

# ── 4.5 companion 中继（浏览器执行面）：后台监督循环拉起 ──────────────────
# relay=用户浏览器扩展的 ws 接入腿 + mcp-browser 工具的 HTTP 后端。
# token：ETERNA_RELAY_TOKEN env 优先；缺省生成随机 token 落卷（重启不变），
# docker logs 提示路径。红线 9（中继鉴权）：生产必带 token。
RELAY_TOKEN="${ETERNA_RELAY_TOKEN:-}"
if [ -z "$RELAY_TOKEN" ]; then
  TOKEN_FILE="$DSH_HOME/relay-token"
  if [ -f "$TOKEN_FILE" ]; then
    RELAY_TOKEN="$(cat "$TOKEN_FILE")"
  else
    RELAY_TOKEN="rl-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    printf '%s' "$RELAY_TOKEN" > "$TOKEN_FILE"
    chmod 600 "$TOKEN_FILE"
  fi
fi
# 用户令牌清单（access /access/api/companion 按用户生成，relay 直读校验；
# 文件缺省不存在=仅主 token 有效）。mcp-browser 的容器内凭据同源渲染进 patch。
TOKENS_FILE="$DSH_HOME/access/companion-tokens.json"
RELAY_ARGS="start --host 0.0.0.0 --port 9310 --token $RELAY_TOKEN --tokens-file $TOKENS_FILE --zip /repo/packages/extension-companion/eterna-companion.zip"
if [ -n "${ETERNA_RELAY_PUBLIC_URL:-}" ]; then
  RELAY_ARGS="$RELAY_ARGS --public-ws-url $ETERNA_RELAY_PUBLIC_URL"
fi

# patch 渲染期 mcp-browser env 的容器内凭据（LLM base 渲染在步骤 2，token 生成在其后的
# 4.5 段——故此处对已落卷的 patch 做第二遍 sed 替换占位）
sed -i "s|__ETERNA_RELAY_TOKEN__|$RELAY_TOKEN|g" "$PROFILE_DIR/cordis.patch.yml"
chmod 600 "$PROFILE_DIR/cordis.patch.yml" 2>/dev/null || true
(
  while true; do
    node /repo/packages/browser-relay/dist/cli.mjs $RELAY_ARGS || true
    sleep 2
  done
) &
if [ -n "${ETERNA_RELAY_TOKEN:-}" ]; then
  log "[entrypoint] companion relay 后台启动 :9310（token=env 注入；publicWsUrl=${ETERNA_RELAY_PUBLIC_URL:-未设（guide 按本机默认展示）}）"
else
  log "[entrypoint] companion relay 后台启动 :9310（token 已生成落卷 $DSH_HOME/relay-token；publicWsUrl=${ETERNA_RELAY_PUBLIC_URL:-未设（guide 按本机默认展示）}）"
fi

# ── 5. 启动(--host 拒通配:解析容器具体地址) ────────────────────────────
IP="$(hostname -i | awk '{print $1}')"
# profile 名随形态取值(40 号 S-5:super 容器 boot eterna-super——容器探针实测硬编码
# eterna-web 时 super 形态 fresh 卷直接 "profile does not exist" 拒启;启动机制本身
# --host/--port/--no-open 与 public-url/trusted-host 处理逐字不变)。
set -- --profile "$PROFILE_NAME" --host "$IP" --port 8080 --no-open
if [ -n "${ETERNA_PUBLIC_URL:-}" ]; then
  set -- "$@" --public-url "$ETERNA_PUBLIC_URL"
fi
if [ -n "${ETERNA_TRUSTED_HOST:-}" ]; then
  for host in $ETERNA_TRUSTED_HOST; do
    set -- "$@" --trusted-host "$host"
  done
fi

log "[entrypoint] container IP: $IP  LLM: 三家直连(deepseek/mimo/glm,P2 网关)"

probe_sandbox

exec dsh "$@"