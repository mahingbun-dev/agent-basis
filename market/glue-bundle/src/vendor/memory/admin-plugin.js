import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { LedgerStore } from "../evolve/index.js";
import {
  memoryOverridesDirForDb,
  memoryOverridesPathForDb,
  parseMemoryOverrides,
  readMemoryOverridesFile,
  resolveEffectiveFlags
} from "./config-bridge.js";
import {
  accountParticipatesInDistill,
  DEFAULT_DISTILL_MIN_USERS,
  distillRootOf,
  readLatestDistillReport,
  resolveDistillGate
} from "./distill.js";
import {
  listDistillCandidates,
  rejectDistillCandidate,
  releaseDistillCandidate
} from "./distill-curate.js";
const ETERNA_MEMORY_SERVICE_ID = "eternaMemory";
const MEMORY_STATE_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/state`;
const MEMORY_UPDATE_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/updateConfig`;
const MEMORY_DOMAINS_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/domains`;
const MEMORY_SESSION_DOMAIN_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/sessionDomain`;
const MEMORY_SELECT_DOMAIN_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/selectDomain`;
const MEMORY_DISTILL_VIEW_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillView`;
const MEMORY_DISTILL_SET_PARTICIPATE_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/setDistillParticipate`;
const MEMORY_DISTILL_REPORT_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillReport`;
const MEMORY_DISTILL_ENABLE_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillEnable`;
const MEMORY_DISTILL_RUN_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillRun`;
const MEMORY_DISTILL_CANDIDATES_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillCandidates`;
const MEMORY_DISTILL_RELEASE_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillCandidateRelease`;
const MEMORY_DISTILL_REJECT_ENDPOINT = `${ETERNA_MEMORY_SERVICE_ID}/distillCandidateReject`;
const ETERNA_MEMORY_SESSION_SERVICE_ID = "eternaMemorySession";
const ETERNA_MEMORY_ACCOUNTS_SERVICE_ID = "eterna-memory-accounts";
const ETERNA_MEMORY_DISTILL_SERVICE_ID = "eternaMemoryDistill";
function countQuery(db, sql) {
  try {
    const row = db.prepare(sql).get();
    return typeof row?.c === "number" ? row.c : 0;
  } catch {
    return 0;
  }
}
function memoryStatsOf(dbPath) {
  if (!existsSync(dbPath)) return { entityCount: 0, pendingCount: 0, domainCount: 0 };
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return { entityCount: 0, pendingCount: 0, domainCount: 0 };
  }
  try {
    const entityCount = countQuery(
      db,
      "SELECT COUNT(*) AS c FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved'"
    );
    const pendingCount = countQuery(
      db,
      "SELECT COUNT(*) AS c FROM memory_entity WHERE review_state = 'pending' AND invalid_at IS NULL"
    );
    const keys = /* @__PURE__ */ new Set();
    try {
      for (const row of db.prepare(
        "SELECT domain_key FROM domain_registry WHERE registered IS NOT NULL"
      ).all()) {
        if (typeof row.domain_key === "string") keys.add(row.domain_key);
      }
    } catch {
    }
    try {
      for (const row of db.prepare(
        "SELECT DISTINCT domain_key FROM memory_entity WHERE scope = 'domain' AND domain_key IS NOT NULL AND domain_key <> 'default' AND invalid_at IS NULL"
      ).all()) {
        if (typeof row.domain_key === "string") keys.add(row.domain_key);
      }
    } catch {
    }
    return { entityCount, pendingCount, domainCount: keys.size };
  } finally {
    db.close();
  }
}
function listDomainViews(dbPath) {
  if (!existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return [];
  }
  try {
    let rows = [];
    try {
      rows = db.prepare(
        "SELECT domain_key, label, source, registered, session_count, memory_count, last_used_at FROM domain_registry ORDER BY COALESCE(last_used_at, created_at) DESC, domain_key ASC"
      ).all();
    } catch {
      rows = [];
    }
    const pendingByDomain = /* @__PURE__ */ new Map();
    try {
      const pendingRows = db.prepare(
        "SELECT domain_key, COUNT(*) AS c FROM memory_entity WHERE review_state = 'pending' AND invalid_at IS NULL AND domain_key IS NOT NULL GROUP BY domain_key"
      ).all();
      for (const row of pendingRows) {
        const record = row;
        if (typeof record.domain_key === "string" && typeof record.c === "number") {
          pendingByDomain.set(record.domain_key, record.c);
        }
      }
    } catch {
    }
    const liveByDomain = /* @__PURE__ */ new Map();
    const sessionsByDomain = /* @__PURE__ */ new Map();
    const lastAtByDomain = /* @__PURE__ */ new Map();
    try {
      for (const row of db.prepare(`
        SELECT domain_key, COUNT(*) AS c, COUNT(DISTINCT origin_session_id) AS sessions, MAX(updated_at) AS last_at
        FROM memory_entity WHERE invalid_at IS NULL AND review_state = 'approved'
        AND scope = 'domain' AND domain_key IS NOT NULL AND domain_key <> 'default' GROUP BY domain_key
      `).all()) {
        const record = row;
        if (typeof record.domain_key !== "string") continue;
        if (typeof record.c === "number") liveByDomain.set(record.domain_key, record.c);
        if (typeof record.sessions === "number") sessionsByDomain.set(record.domain_key, record.sessions);
        if (typeof record.last_at === "number") lastAtByDomain.set(record.domain_key, record.last_at);
      }
    } catch {
    }
    const views = [];
    const seen = /* @__PURE__ */ new Set();
    for (const row of rows) {
      const record = row;
      if (typeof record.domain_key !== "string" || typeof record.label !== "string") continue;
      seen.add(record.domain_key);
      const rawMemoryCount = typeof record.memory_count === "number" ? record.memory_count : 0;
      views.push({
        domainKey: record.domain_key,
        label: record.label,
        source: typeof record.source === "string" ? record.source : "free",
        registered: typeof record.registered === "number" ? record.registered : null,
        sessionCount: typeof record.session_count === "number" ? record.session_count : 0,
        memoryCount: liveByDomain.get(record.domain_key) ?? rawMemoryCount,
        lastUsedAt: typeof record.last_used_at === "number" ? record.last_used_at : lastAtByDomain.get(record.domain_key) ?? null,
        pendingCount: pendingByDomain.get(record.domain_key) ?? 0
      });
    }
    let derivedRows = [];
    try {
      derivedRows = db.prepare(`
        SELECT domain_key, MIN(created_at) AS first_at, MAX(updated_at) AS last_at
        FROM memory_entity WHERE scope = 'domain' AND domain_key IS NOT NULL AND domain_key <> 'default'
        AND invalid_at IS NULL GROUP BY domain_key
      `).all();
    } catch {
      derivedRows = [];
    }
    for (const row of derivedRows) {
      const key = typeof row["domain_key"] === "string" ? row["domain_key"] : "";
      if (key.length === 0 || seen.has(key)) continue;
      seen.add(key);
      const lastAt = typeof row["last_at"] === "number" ? row["last_at"] : null;
      views.push({
        domainKey: key,
        label: key,
        source: "free",
        registered: lastAt ?? 1,
        sessionCount: sessionsByDomain.get(key) ?? 0,
        memoryCount: liveByDomain.get(key) ?? 0,
        lastUsedAt: lastAt,
        pendingCount: pendingByDomain.get(key) ?? 0
      });
    }
    views.sort((a, b) => {
      if (a.registered === null !== (b.registered === null)) return a.registered === null ? 1 : -1;
      const left = a.lastUsedAt ?? a.registered ?? 0;
      const right = b.lastUsedAt ?? b.registered ?? 0;
      if (left !== right) return right - left;
      return a.domainKey < b.domainKey ? -1 : a.domainKey > b.domainKey ? 1 : 0;
    });
    return views;
  } finally {
    db.close();
  }
}
function applyRemoteMarker(prototype, method, name2) {
  const initializers = [];
  const context = {
    kind: "method",
    name: method,
    static: false,
    private: false,
    access: { has: () => true, get: (target) => Reflect.get(target, method) },
    addInitializer: (fn) => {
      initializers.push(fn);
    }
  };
  const decorator = Remote(name2);
  decorator(Reflect.get(prototype, method), context);
  const receiver = Object.create(prototype);
  for (const initialize of initializers) initialize.call(receiver);
}
function defaultSessionDomainFace(ctx) {
  return () => {
    try {
      return ctx.get(ETERNA_MEMORY_SESSION_SERVICE_ID);
    } catch {
      return void 0;
    }
  };
}
function defaultDistillFace(ctx) {
  return () => {
    try {
      return ctx.get(ETERNA_MEMORY_DISTILL_SERVICE_ID);
    } catch {
      return void 0;
    }
  };
}
function defaultAccountsFace(ctx) {
  return () => {
    try {
      return ctx.get(ETERNA_MEMORY_ACCOUNTS_SERVICE_ID);
    } catch {
      return void 0;
    }
  };
}
class EternaMemoryGateway extends TypertRemoteService {
  deps;
  constructor(ctx, deps) {
    super(ctx, ETERNA_MEMORY_SERVICE_ID);
    this.deps = {
      ...deps,
      sessionDomainFace: deps.sessionDomainFace ?? defaultSessionDomainFace(ctx),
      distillFace: deps.distillFace ?? defaultDistillFace(ctx),
      accountsFace: deps.accountsFace ?? defaultAccountsFace(ctx)
    };
  }
  /**
   * overrides 文件根目录(config-bridge 唯一真值,dbPath 派生:与 deps.dbPath 的
   * memory.sqlite3 **同目录**,glue memory-plugin 热读同款函数——缺省布局两端落
   * workspace 的 .eterna/)。
   */
  overridesRoot() {
    return memoryOverridesDirForDb(this.deps.dbPath);
  }
  /** overrides 文件全路径(state 读与 updateConfig 写共用)。 */
  overridesPath() {
    return memoryOverridesPathForDb(this.deps.dbPath);
  }
  /** 读存量 overrides(文件缺席/损坏 fail-open 为空表——热改键回落基线,不炸端点)。 */
  readMemoryOverrides() {
    return readMemoryOverridesFile(this.overridesPath());
  }
  /** 管理面放行判定(compaction admin-plugin adminAllowed 同款;eterna-user 流通道须 admin)。 */
  adminAllowed() {
    const invocation = this.ctx?.invocation;
    const principal = invocation?.principal;
    if (principal === void 0 || principal.kind !== "eterna-user" || typeof principal.userId !== "number") return true;
    const reflect = this.ctx;
    const store = reflect.reflect?.get("eternaAccessStore", false);
    return store?.getUserById(principal.userId)?.role === "admin";
  }
  /** 会话域面(defensive get;缺席/未就绪/形状不符 → undefined,端点回 unavailable)。 */
  sessionFace() {
    const resolve = this.deps.sessionDomainFace;
    if (resolve === void 0) return void 0;
    try {
      return resolve();
    } catch {
      return void 0;
    }
  }
  state() {
    if (!this.adminAllowed()) {
      return { ok: false, code: "forbidden", message: "\u9700\u8981\u7BA1\u7406\u5458\u6743\u9650" };
    }
    const flags = resolveEffectiveFlags(this.readMemoryOverrides());
    return {
      ok: true,
      viewer: "admin",
      config: {
        portraitEnabled: flags.portraitEnabled,
        domainEnabled: flags.domainEnabled,
        writePolicy: flags.writePolicy
      },
      stats: this.viewerStats()
    };
  }
  /**
   * 运行状态统计口径(分库后修正,2026-11-18):「待你审批/已生效记忆」读**登录者
   * 本人账号库**——T12 单库时代「根库=你的库」成立,多租户分库后设置卡读根库
   * 会显示面板永远看不到的回退遗留条目(生产 0.1.16 实测 4 条 11-16 根库遗留
   * 待审 vs 面板 0)。账号面缺席/账号未开通回落部署根库(本地 TUI 单库形态,
   * 行为不变)。
   */
  viewerStats() {
    const face = this.accountsFace();
    const userId = this.viewerIdOf();
    if (face !== void 0 && userId !== void 0) {
      try {
        const account = face.accountOfUser(userId);
        const dbPath = account !== void 0 ? face.dbPathForAccount(account) : void 0;
        if (dbPath !== void 0) return memoryStatsOf(dbPath);
      } catch {
      }
    }
    return memoryStatsOf(this.deps.dbPath);
  }
  updateConfig(payload) {
    if (!this.adminAllowed()) {
      return { ok: false, code: "forbidden", message: "\u9700\u8981\u7BA1\u7406\u5458\u6743\u9650" };
    }
    if (typeof payload !== "object" || payload === null) {
      return { ok: false, code: "invalid", message: "\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F\u5BF9\u8C61" };
    }
    const parsed = parseMemoryOverrides(payload);
    if ("error" in parsed) {
      return { ok: false, code: "invalid", message: parsed.error };
    }
    const merged = { ...this.readMemoryOverrides(), ...parsed };
    try {
      mkdirSync(this.overridesRoot(), { recursive: true });
      writeFileSync(this.overridesPath(), JSON.stringify(merged));
    } catch {
      return { ok: false, code: "unavailable", message: "\u914D\u7F6E\u5199\u5165\u5931\u8D25(.eterna \u76EE\u5F55\u4E0D\u53EF\u5199)" };
    }
    return this.state();
  }
  /**
   * 域清单(域 chip 菜单数据面)。2026-12-15 修复:分库后域注册表/记忆都在账号库,
   * 不再只读部署根库——payload.sessionId 经账号面解析该会话所属账号库;缺席时
   * 用当前登录者账号库兜底;本地单库形态回落根库。
   */
  domains(payload) {
    const sessionId = optionalSessionArgOf(payload);
    const face = this.accountsFace();
    let dbPath;
    if (sessionId !== null && face?.accountOfSession !== void 0) {
      try {
        const account = face.accountOfSession(sessionId);
        if (account !== void 0) dbPath = face.dbPathForAccount(account);
      } catch {
      }
    }
    const fallback = dbPath ?? this.viewerAccountDbPath() ?? this.deps.dbPath;
    return { ok: true, domains: listDomainViews(fallback) };
  }
  sessionDomain(payload) {
    const sessionId = sessionArgOf(payload);
    if (sessionId === null) {
      return { ok: false, code: "invalid", message: "sessionId \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32" };
    }
    const face = this.sessionFace();
    if (face === void 0) {
      return { ok: false, code: "unavailable", message: "\u4F1A\u8BDD\u57DF\u670D\u52A1\u672A\u6302\u8F7D(eterna-memory \u57DF\u8BC6\u522B\u672A\u542F\u7528)" };
    }
    try {
      const view = face.sessionDomainView(sessionId);
      return { ok: true, domainKey: view.domainKey, overridden: view.overridden };
    } catch (error) {
      return { ok: false, code: "unavailable", message: `\u4F1A\u8BDD\u57DF\u8BFB\u53D6\u5931\u8D25:${error instanceof Error ? error.message : String(error)}` };
    }
  }
  selectDomain(payload) {
    if (typeof payload !== "object" || payload === null) {
      return { ok: false, code: "invalid", message: "\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F\u5BF9\u8C61" };
    }
    const input = payload;
    const sessionId = typeof input.sessionId === "string" && input.sessionId.length > 0 ? input.sessionId : null;
    if (sessionId === null) {
      return { ok: false, code: "invalid", message: "sessionId \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32" };
    }
    if (input.domainKey !== null && (typeof input.domainKey !== "string" || input.domainKey.length === 0)) {
      return { ok: false, code: "invalid", message: "domainKey \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\u6216 null(\u6E05\u9664\u5207\u6362)" };
    }
    const face = this.sessionFace();
    if (face === void 0) {
      return { ok: false, code: "unavailable", message: "\u4F1A\u8BDD\u57DF\u670D\u52A1\u672A\u6302\u8F7D(eterna-memory \u57DF\u8BC6\u522B\u672A\u542F\u7528)" };
    }
    try {
      face.overrideDomain(sessionId, input.domainKey);
      const view = face.sessionDomainView(sessionId);
      return { ok: true, domainKey: view.domainKey, overridden: view.overridden };
    } catch (error) {
      return { ok: false, code: "invalid", message: error instanceof Error ? error.message : String(error) };
    }
  }
  // ---------- M-M4 全局蒸馏端点(18 号 §8 + §13 Q4 授权链) ----------
  /** 蒸馏产物目录(deps 注入优先;缺省 $DSH_HOME/memory-distill 隔离目录)。 */
  distillRoot() {
    return this.deps.distillRoot ?? distillRootOf();
  }
  /** 蒸馏面(defensive get;缺席 = 门回落根 overrides、run 不可用)。 */
  distillFace() {
    const resolve = this.deps.distillFace;
    if (resolve === void 0) return void 0;
    try {
      return resolve();
    } catch {
      return void 0;
    }
  }
  /** 账号路由面(defensive get;缺席 = 本人参与面不可用)。 */
  accountsFace() {
    const resolve = this.deps.accountsFace;
    if (resolve === void 0) return void 0;
    try {
      return resolve();
    } catch {
      return void 0;
    }
  }
  /** 当前 eterna-user 的 userId(owner peer/unary 流无 userId → undefined)。 */
  viewerIdOf() {
    const invocation = this.ctx?.invocation;
    const principal = invocation?.principal;
    return principal !== void 0 && principal.kind === "eterna-user" && typeof principal.userId === "number" ? principal.userId : void 0;
  }
  /** 本人账号的 memory.sqlite3 路径(domain 列表/统计面按登录者账号路由)。 */
  viewerAccountDbPath() {
    const userId = this.viewerIdOf();
    if (userId === void 0) return void 0;
    const face = this.accountsFace();
    if (face === void 0) return void 0;
    try {
      const account = face.accountOfUser(userId);
      return account === void 0 ? void 0 : face.dbPathForAccount(account);
    } catch {
      return void 0;
    }
  }
  /** 本人账号目录(principal → 账号 → workspace 根;不可解析/未开通 → undefined)。 */
  viewerAccountDir() {
    const dbPath = this.viewerAccountDbPath();
    return dbPath === void 0 ? void 0 : dirname(dirname(dbPath));
  }
  /** 本人参与态(账号 overrides;目录不可解析 = 无库不聚合,按参与展示)。 */
  viewerParticipates() {
    const dir = this.viewerAccountDir();
    return dir === void 0 ? true : accountParticipatesInDistill(dir);
  }
  /**
   * 蒸馏参与视图:登录即可(普通用户可见 opt-out,Q4「设置分区提供用户级
   * opt-out」/18 §10);部署门 = 蒸馏面 gate(face 缺席回落根 overrides 基线)。
   */
  distillView() {
    const face = this.distillFace();
    const deploymentEnabled = face !== void 0 ? face.gate() : resolveDistillGate(void 0, this.readMemoryOverrides());
    return {
      ok: true,
      deploymentEnabled,
      participate: this.viewerParticipates(),
      minUsers: face?.minUsers ?? DEFAULT_DISTILL_MIN_USERS
    };
  }
  /**
   * 本人参与开关(登录即可;写**本人账号** overrides distillParticipate——
   * 与部署根文件分文件归属,见 config-bridge 归属纪律)。无库账号先经
   * memoryForAccount 懒开通(懒建库先 mkdir 先例),保证退出意向持久。
   */
  setDistillParticipate(payload) {
    const userId = this.viewerIdOf();
    if (userId === void 0) {
      return { ok: false, code: "invalid", message: "\u5F53\u524D\u901A\u9053\u65E0\u672C\u4EBA\u8D26\u53F7(\u672C\u5730\u5355\u5E93\u5F62\u6001\u65E0 opt-out \u8BED\u4E49)" };
    }
    const parsed = typeof payload === "boolean" ? payload : boolArgOf(payload);
    if (parsed === null) {
      return { ok: false, code: "invalid", message: "participate \u5FC5\u987B\u662F\u5E03\u5C14\u503C" };
    }
    const face = this.accountsFace();
    if (face === void 0) {
      return { ok: false, code: "unavailable", message: "\u8D26\u53F7\u8DEF\u7531\u9762\u672A\u6302\u8F7D(\u672C\u5730\u5355\u5E93\u5F62\u6001)" };
    }
    const account = face.accountOfUser(userId);
    if (account === void 0) {
      return { ok: false, code: "invalid", message: "\u767B\u5F55\u8D26\u53F7\u4E0D\u5728\u8D26\u53F7\u8DEF\u7531\u9762(\u8D26\u53F7\u4E0D\u5B58\u5728)" };
    }
    try {
      face.memoryForAccount?.(account);
    } catch {
    }
    const dbPath = face.dbPathForAccount(account);
    if (dbPath === void 0) {
      return { ok: false, code: "unavailable", message: "\u8D26\u53F7\u8BB0\u5FC6\u76EE\u5F55\u5F00\u901A\u5931\u8D25,\u65E0\u6CD5\u6301\u4E45\u53C2\u4E0E\u504F\u597D" };
    }
    const overridesPath = memoryOverridesPathForDb(dbPath);
    const merged = { ...readMemoryOverridesFile(overridesPath), distillParticipate: parsed };
    try {
      mkdirSync(memoryOverridesDirForDb(dbPath), { recursive: true });
      writeFileSync(overridesPath, JSON.stringify(merged));
    } catch {
      return { ok: false, code: "unavailable", message: "\u53C2\u4E0E\u504F\u597D\u5199\u5165\u5931\u8D25(\u8D26\u53F7 .eterna \u76EE\u5F55\u4E0D\u53EF\u5199)" };
    }
    return this.distillView();
  }
  /** 蒸馏报告(admin;latest.json 直读,未运行过 report=null)。 */
  distillReport() {
    if (!this.adminAllowed()) {
      return { ok: false, code: "forbidden", message: "\u9700\u8981\u7BA1\u7406\u5458\u6743\u9650" };
    }
    return { ok: true, report: readLatestDistillReport(this.distillRoot()) };
  }
  /**
   * 部署门开关(admin 授权链,Q4「开启需管理员授权 + 隐私声明」):写**部署根**
   * overrides distillEnabled 热改键(UI 两击确认+隐私声明在客户端,端点幂等)。
   */
  distillEnable(payload) {
    if (!this.adminAllowed()) {
      return { ok: false, code: "forbidden", message: "\u9700\u8981\u7BA1\u7406\u5458\u6743\u9650" };
    }
    const enabled = boolArgOf(payload);
    if (enabled === null) {
      return { ok: false, code: "invalid", message: "enabled \u5FC5\u987B\u662F\u5E03\u5C14\u503C" };
    }
    const merged = { ...this.readMemoryOverrides(), distillEnabled: enabled };
    try {
      mkdirSync(this.overridesRoot(), { recursive: true });
      writeFileSync(this.overridesPath(), JSON.stringify(merged));
    } catch {
      return { ok: false, code: "unavailable", message: "\u90E8\u7F72\u95E8\u5199\u5165\u5931\u8D25(.eterna \u76EE\u5F55\u4E0D\u53EF\u5199)" };
    }
    return this.state();
  }
  /** 手动运行(admin;转发 glue 蒸馏面 runNow,单飞守卫在 face 内)。 */
  async distillRun() {
    if (!this.adminAllowed()) {
      return { ok: false, code: "forbidden", message: "\u9700\u8981\u7BA1\u7406\u5458\u6743\u9650" };
    }
    const face = this.distillFace();
    if (face === void 0) {
      return { ok: false, code: "unavailable", message: "\u84B8\u998F\u4EFB\u52A1\u672A\u6302\u8F7D(\u6574\u56FA\u63A5\u7EBF\u672A\u542F\u7528)" };
    }
    try {
      const outcome = await face.runNow();
      return outcome.ok ? { ok: true, detail: outcome.detail } : { ok: false, code: "unavailable", message: outcome.message };
    } catch (error) {
      return { ok: false, code: "unavailable", message: `\u84B8\u998F\u8FD0\u884C\u5931\u8D25:${error instanceof Error ? error.message : String(error)}` };
    }
  }
  /** 候选清单(admin;quarantine 目录 join 账本状态,默认不含已拒绝)。 */
  distillCandidates() {
    if (!this.adminAllowed()) {
      return { ok: false, code: "forbidden", message: "\u9700\u8981\u7BA1\u7406\u5458\u6743\u9650" };
    }
    mkdirSync(this.distillRoot(), { recursive: true });
    const ledger = new LedgerStore(join(this.distillRoot(), "ledger.sqlite3"));
    try {
      return { ok: true, candidates: listDistillCandidates({ outputDir: this.distillRoot(), ledger }) };
    } finally {
      ledger.close();
    }
  }
  /** 候选签发(admin = SME 人审动作;探针复检 fail-closed 在 distill-curate 内)。 */
  distillCandidateRelease(payload) {
    if (!this.adminAllowed()) {
      return { ok: false, code: "forbidden", message: "\u9700\u8981\u7BA1\u7406\u5458\u6743\u9650" };
    }
    const id = candidateIdArgOf(payload);
    if (id === null) {
      return { ok: false, code: "invalid", message: "id \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32" };
    }
    const userId = this.viewerIdOf();
    const approver = this.resolveAccountName(userId) ?? "admin";
    try {
      const meta = releaseDistillCandidate({ outputDir: this.distillRoot(), id, approver });
      return { ok: true, meta };
    } catch (error) {
      return { ok: false, code: "invalid", message: error instanceof Error ? error.message : String(error) };
    }
  }
  /** 候选拒绝(admin;账本状态不变,meta 记 decision)。 */
  distillCandidateReject(payload) {
    if (!this.adminAllowed()) {
      return { ok: false, code: "forbidden", message: "\u9700\u8981\u7BA1\u7406\u5458\u6743\u9650" };
    }
    const id = candidateIdArgOf(payload);
    if (id === null) {
      return { ok: false, code: "invalid", message: "id \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32" };
    }
    const userId = this.viewerIdOf();
    const operator = this.resolveAccountName(userId) ?? "admin";
    try {
      const meta = rejectDistillCandidate({ outputDir: this.distillRoot(), id, operator });
      return { ok: true, meta };
    } catch (error) {
      return { ok: false, code: "invalid", message: error instanceof Error ? error.message : String(error) };
    }
  }
  /** admin 账号名(签发/拒绝记录 approver;解析失败回落 'admin')。 */
  resolveAccountName(userId) {
    if (userId === void 0) return void 0;
    const face = this.accountsFace();
    if (face === void 0) return void 0;
    try {
      return face.accountOfUser(userId);
    } catch {
      return void 0;
    }
  }
}
function sessionArgOf(payload) {
  if (typeof payload !== "object" || payload === null) return null;
  const input = payload;
  return typeof input.sessionId === "string" && input.sessionId.length > 0 ? input.sessionId : null;
}
function optionalSessionArgOf(payload) {
  return sessionArgOf(payload);
}
function boolArgOf(payload) {
  if (typeof payload === "boolean") return payload;
  if (typeof payload !== "object" || payload === null) return null;
  const input = payload;
  if (typeof input["enabled"] === "boolean") return input["enabled"];
  if (typeof input["participate"] === "boolean") return input["participate"];
  return null;
}
function candidateIdArgOf(payload) {
  if (typeof payload === "string" && payload.length > 0) return payload;
  if (typeof payload !== "object" || payload === null) return null;
  const input = payload;
  return typeof input["id"] === "string" && input["id"].length > 0 ? input["id"] : null;
}
applyRemoteMarker(EternaMemoryGateway.prototype, "state", "state");
applyRemoteMarker(EternaMemoryGateway.prototype, "updateConfig", "updateConfig");
applyRemoteMarker(EternaMemoryGateway.prototype, "domains", "domains");
applyRemoteMarker(EternaMemoryGateway.prototype, "sessionDomain", "sessionDomain");
applyRemoteMarker(EternaMemoryGateway.prototype, "selectDomain", "selectDomain");
applyRemoteMarker(EternaMemoryGateway.prototype, "distillView", "distillView");
applyRemoteMarker(EternaMemoryGateway.prototype, "setDistillParticipate", "setDistillParticipate");
applyRemoteMarker(EternaMemoryGateway.prototype, "distillReport", "distillReport");
applyRemoteMarker(EternaMemoryGateway.prototype, "distillEnable", "distillEnable");
applyRemoteMarker(EternaMemoryGateway.prototype, "distillRun", "distillRun");
applyRemoteMarker(EternaMemoryGateway.prototype, "distillCandidates", "distillCandidates");
applyRemoteMarker(EternaMemoryGateway.prototype, "distillCandidateRelease", "distillCandidateRelease");
applyRemoteMarker(EternaMemoryGateway.prototype, "distillCandidateReject", "distillCandidateReject");
const name = "eterna-memory-admin";
function apply(ctx) {
  const dbPath = join(process.cwd(), ".eterna", "memory.sqlite3");
  const gateway = new EternaMemoryGateway(ctx, { dbPath });
  return () => {
    void gateway;
  };
}
export {
  ETERNA_MEMORY_ACCOUNTS_SERVICE_ID,
  ETERNA_MEMORY_DISTILL_SERVICE_ID,
  ETERNA_MEMORY_SERVICE_ID,
  ETERNA_MEMORY_SESSION_SERVICE_ID,
  EternaMemoryGateway,
  MEMORY_DISTILL_CANDIDATES_ENDPOINT,
  MEMORY_DISTILL_ENABLE_ENDPOINT,
  MEMORY_DISTILL_REJECT_ENDPOINT,
  MEMORY_DISTILL_RELEASE_ENDPOINT,
  MEMORY_DISTILL_REPORT_ENDPOINT,
  MEMORY_DISTILL_RUN_ENDPOINT,
  MEMORY_DISTILL_SET_PARTICIPATE_ENDPOINT,
  MEMORY_DISTILL_VIEW_ENDPOINT,
  MEMORY_DOMAINS_ENDPOINT,
  MEMORY_SELECT_DOMAIN_ENDPOINT,
  MEMORY_SESSION_DOMAIN_ENDPOINT,
  MEMORY_STATE_ENDPOINT,
  MEMORY_UPDATE_ENDPOINT,
  apply,
  listDomainViews,
  memoryStatsOf,
  name
};
