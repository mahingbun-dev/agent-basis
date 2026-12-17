import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assemblySessionIdOf,
  BuiltinPiiGuard,
  ConsolidationCursorStore,
  ConsolidationMetaStore,
  createDistillJob,
  createDomainTagger,
  createDreamTask,
  DEFAULT_DISTILL_INTERVAL_HOURS,
  DEFAULT_DISTILL_MIN_USERS,
  DomainRegistryStore,
  dreamIntervalMs,
  DISTILL_CURSOR_SESSION_ID,
  distillSnapshot,
  ETERNA_MEMORY_SESSION_SERVICE_ID,
  MemoryAuditLedger,
  MEMORY_SERVICE_ID,
  memoryOverridesPathForDb,
  readMemoryOverridesFile,
  resolveCuratorRoute,
  resolveDistillGate,
  resolveDomain,
  resolveDshSessionsRoot,
  resolveEffectiveFlags,
  resolvePromptRegistry,
  SessionEndConsolidator,
  SessionGateFactsRegistry,
  userMessageTextOf,
  attachMemory,
  createExtractionTask,
  createMemory,
  createDeniedMemory,
  defaultMemoryAuditPath,
  dshHost,
  findSessionLogPath,
  buildMemoryAccountView,
  MemoryAccountRouter,
  withReviewAudit
} from "../vendor/memory/index.js";
import { dshLlmModelCaller } from "../vendor/memory/index.js";
const ETERNA_MEMORY_PLUGIN_NAME = "eterna-memory";
const PORTRAIT_CACHE_FILENAME = "portrait.md";
function defineMemoryPlugin(config = {}) {
  return {
    name: ETERNA_MEMORY_PLUGIN_NAME,
    inject: { tools: true, systemPrompt: true, governance: false, llm: true, sessions: true },
    apply(ctx) {
      const cwd = process.cwd();
      const gov = ctx.governance;
      const dbPath = config.dbPath ?? join(cwd, ".eterna/memory.sqlite3");
      mkdirSync(dirname(dbPath), { recursive: true });
      const overridesFile = memoryOverridesPathForDb(dbPath);
      const hotFlags = () => resolveEffectiveFlags(readMemoryOverridesFile(overridesFile));
      const audit = new MemoryAuditLedger({ path: defaultMemoryAuditPath(dbPath), logger: ctx.logger });
      const memory = createMemory({
        workspaceDir: config.notesDir ?? join(cwd, "NOTES"),
        dbPath,
        ...gov?.pii !== void 0 ? { pii: gov.pii } : {},
        // 写入策略档位(T12-①,explicit-only/auto-review/full-auto):每次写入现读
        // overrides 文件热生效;映射语义在 memory.ts resolveWriteReviewState。
        writePolicy: () => hotFlags().writePolicy,
        // T13 指标埋点:复用上方单例账本(缺省会另起同路径实例,多实例同文件安全
        // 但日志告警面会丢——glue 显式传入保持单实例口径)。
        audit,
        // Gm0 上限可配(19 §10-#1 配置键;缺省=库内常量 2000/200)。
        ...config.contentMaxChars !== void 0 && { contentMaxChars: config.contentMaxChars },
        ...config.perDomainLimit !== void 0 && { perDomainLimit: config.perDomainLimit }
      });
      const auditedMemory = withReviewAudit(memory, audit);
      const disposeService = ctx.provide(MEMORY_SERVICE_ID, auditedMemory);
      const routingConfig = config.routing ?? {};
      const routingMode = routingConfig.mode ?? "auto";
      const accessDbPath = routingConfig.accessDbPath ?? join(process.env.DSH_HOME ?? cwd, "access", "users.db");
      const accessQuery = (query) => {
        try {
          const db = new DatabaseSync(accessDbPath, { readOnly: true });
          try {
            return query(db);
          } finally {
            db.close();
          }
        } catch {
          return void 0;
        }
      };
      const accessFace = {
        sessionOwner: (sessionId) => {
          const row = accessQuery((db) => db.prepare("SELECT owner_id FROM sessions WHERE session_id = ?").get(sessionId));
          return row === void 0 ? void 0 : Number(row.owner_id);
        },
        getUserById: (id) => {
          const row = accessQuery((db) => db.prepare("SELECT account FROM users WHERE id = ?").get(id));
          return row === void 0 ? void 0 : { account: row.account };
        }
      };
      const tenantRoot = routingConfig.tenantRoot ?? process.env.ETERNA_TENANT_ROOT ?? join(process.env.DSH_HOME ?? cwd, "workspaces");
      let router;
      let sessionResolver;
      let resolveAccount;
      const accountLedgers = /* @__PURE__ */ new Map();
      const accountDir = (account) => {
        const dir = join(tenantRoot, account);
        return existsSync(dir) ? dir : void 0;
      };
      const ledgerForAccount = (account) => {
        let ledger = accountLedgers.get(account);
        if (ledger === void 0) {
          ledger = new MemoryAuditLedger({ path: join(tenantRoot, account, ".eterna", "memory-audit.jsonl"), logger: ctx.logger });
          accountLedgers.set(account, ledger);
        }
        return ledger;
      };
      const routingActive = () => routingMode === "per-account" || routingMode !== "global" && existsSync(accessDbPath);
      if (routingMode !== "global") {
        resolveAccount = (sessionId) => {
          const userId = accessFace.sessionOwner(sessionId);
          if (userId === void 0) return void 0;
          return accessFace.getUserById(userId)?.account;
        };
        router = new MemoryAccountRouter({
          dirOf: accountDir,
          create: (dir) => {
            mkdirSync(join(dir, ".eterna"), { recursive: true });
            return createMemory({
              workspaceDir: join(dir, "NOTES"),
              dbPath: join(dir, ".eterna", "memory.sqlite3"),
              ...gov?.pii !== void 0 ? { pii: gov.pii } : {},
              writePolicy: () => hotFlags().writePolicy
            });
          },
          ...routingConfig.maxAccounts !== void 0 && { maxInstances: routingConfig.maxAccounts },
          ...routingConfig.idleCloseMs !== void 0 && { idleMs: routingConfig.idleCloseMs }
        });
        sessionResolver = {
          forSession: (sessionId) => {
            if (routingMode === "auto" && (sessionId === void 0 || !existsSync(accessDbPath))) return auditedMemory;
            if (sessionId === void 0) return void 0;
            const account = resolveAccount?.(sessionId);
            if (account === void 0) return void 0;
            return router?.forAccount(account);
          }
        };
        const provide2 = ctx.provide;
        if (provide2 !== void 0) {
          const memoryForAccount = (account) => {
            const dir = join(tenantRoot, account);
            if (!existsSync(dir)) return void 0;
            return router?.forAccount(account) ?? createDeniedMemory();
          };
          const dbPathForAccount = (account) => {
            const dir = join(tenantRoot, account);
            return existsSync(dir) ? join(dir, ".eterna", "memory.sqlite3") : void 0;
          };
          const accountsFace = {
            accountOfUser: (userId) => accessFace.getUserById(userId)?.account,
            accountOfSession: (sessionId) => resolveAccount?.(sessionId),
            memoryForAccount,
            dbPathForAccount,
            // S-6 修复(23 号 M-T2):unary 通道 principal 不带 userId——panel 的
            // 记忆三端点改走 access 守卫面(身份在守卫),守卫经本 face 的账号级
            // 原语完成组装与裁决;view 组装在 memory 包(buildMemoryAccountView)。
            viewForAccount: (account) => {
              const dbPathFor = dbPathForAccount(account);
              return dbPathFor === void 0 ? void 0 : buildMemoryAccountView(dbPathFor);
            },
            reviewForAccount: (account, id, decision) => {
              const m = memoryForAccount(account) ?? createDeniedMemory();
              return m.review(id, decision);
            },
            recordCorrectionFor: (account, section, keyHint) => {
              const m = memoryForAccount(account) ?? createDeniedMemory();
              m.recordCorrection({ section, keyHint });
            }
          };
          provide2("eterna-memory-accounts", accountsFace);
        }
      }
      const domainConfig = config.domain ?? {};
      const domainRegistryOptions = {
        ...domainConfig.minSessionsForNewDomain !== void 0 && { minSessionsForNewDomain: domainConfig.minSessionsForNewDomain }
      };
      const rootDomainRegistry = domainConfig.enabled === false ? null : new DomainRegistryStore(dbPath, domainRegistryOptions);
      const accountRegistries = /* @__PURE__ */ new Map();
      const registryForAccount = (account) => {
        const existing = accountRegistries.get(account);
        if (existing !== void 0) return existing;
        const dir = accountDir(account);
        if (dir === void 0) return void 0;
        mkdirSync(join(dir, ".eterna"), { recursive: true });
        const registry = new DomainRegistryStore(join(dir, ".eterna", "memory.sqlite3"), domainRegistryOptions);
        accountRegistries.set(account, registry);
        return registry;
      };
      const registryForSession = (sessionId) => {
        if (!routingActive()) return rootDomainRegistry ?? void 0;
        if (sessionId === void 0) return void 0;
        const account = resolveAccount?.(sessionId);
        return account === void 0 ? void 0 : registryForAccount(account);
      };
      const auditForSession = (sessionId) => {
        if (routingActive()) {
          const account = resolveAccount?.(sessionId);
          if (account !== void 0) return ledgerForAccount(account);
        }
        return audit;
      };
      const taggerModel = domainConfig.model ?? config.consolidation?.model;
      const domainWire = rootDomainRegistry === null ? null : wireDomainContext(ctx, registryForSession, {
        ...domainConfig.workspaceName !== void 0 && { workspaceName: domainConfig.workspaceName },
        ...taggerModel !== void 0 && { model: taggerModel },
        // T13:域解析定格写审计行(打标准确率样本;账本写入 fail-open 不炸解析)。
        audit,
        auditForSession
      });
      const disposeSessionFace = domainWire === null ? null : ctx.provide(ETERNA_MEMORY_SESSION_SERVICE_ID, domainWire.sessionFace);
      const resolveIndexOptions = (assembly) => {
        const flags = hotFlags();
        const sessionId = assemblySessionIdOf(assembly);
        const domainKey = flags.domainEnabled && sessionId !== null ? domainWire?.domainOf(sessionId) : void 0;
        return {
          ...config.indexBudgetTokens !== void 0 ? { budgetTokens: config.indexBudgetTokens } : {},
          ...domainConfig.indexTokens !== void 0 ? { domainBudgetTokens: domainConfig.indexTokens } : {},
          ...flags.portraitEnabled ? readPortraitCache(join(dirname(dbPath), PORTRAIT_CACHE_FILENAME)) : {},
          ...domainKey !== void 0 ? { domainKey } : {}
        };
      };
      let domainOfFace;
      if (domainWire !== null) {
        const wire = domainWire;
        domainOfFace = (sessionId) => wire.domainOf(sessionId);
      }
      const detachMemory = attachMemory(dshHost(ctx), auditedMemory, {
        index: resolveIndexOptions,
        promptSource: livePromptSource(ctx),
        ...domainOfFace !== void 0 && { domainOf: domainOfFace },
        ...sessionResolver !== void 0 && { resolver: sessionResolver }
      });
      const dreamConfig = config.dream ?? {};
      const consolidationOff = config.consolidation?.enabled === false;
      ctx.logger?.info?.(
        "[memory] routing: mode=" + routingMode + " identityDb=" + (existsSync(accessDbPath) ? "present" : "absent") + " tenantRoot=" + tenantRoot
      );
      const distillConfig = config.distill;
      const distillAccounts = () => {
        try {
          if (!existsSync(tenantRoot)) return [];
          return readDirNames(tenantRoot).filter((account) => existsSync(join(tenantRoot, account, ".eterna", "memory.sqlite3"))).sort().map((account) => ({ account, dir: join(tenantRoot, account) }));
        } catch {
          return [];
        }
      };
      const detachConsolidation = consolidationOff && dreamConfig.enabled === false ? null : wireConsolidation(ctx, dbPath, auditedMemory, audit, {
        ...config.consolidation?.model !== void 0 && { curatorModel: config.consolidation.model },
        ...domainOfFace !== void 0 && { domainOf: domainOfFace },
        ...consolidationOff && { skipExtraction: true },
        distill: {
          enabled: () => resolveDistillGate(distillConfig?.enabled, readMemoryOverridesFile(overridesFile)),
          accounts: distillAccounts,
          // K 解析链(41 号 §2):profile distill.minUsers → 根 overrides
          // distillMinUsers(部署旋钮,apply 时解析一次,改后重启生效)→ 库内缺省 5。
          minUsers: distillConfig?.minUsers ?? readMemoryOverridesFile(overridesFile).distillMinUsers ?? DEFAULT_DISTILL_MIN_USERS,
          ...distillConfig?.intervalHours !== void 0 && { intervalMs: distillConfig.intervalHours * 36e5 },
          ...distillConfig?.model !== void 0 && { curatorModel: distillConfig.model }
        },
        ...sessionResolver !== void 0 && router !== void 0 && {
          routing: {
            // auto 模式身份源在场才走账号路径(缺席=单库形态,见 routingActive)
            active: routingActive,
            accountOfSession: (sessionId) => resolveAccount?.(sessionId),
            memoryForAccount: (account) => router.forAccount(account),
            ledgerFor: ledgerForAccount,
            registryForAccount,
            /** Dream 遍历面(Q2:活跃账号=租户根下已有记忆库的账号;>20 按日分片)。 */
            allAccounts: () => {
              try {
                const all = existsSync(tenantRoot) ? readDirNames(tenantRoot) : [];
                const withDb = all.filter((account) => existsSync(join(tenantRoot, account, ".eterna", "memory.sqlite3"))).sort();
                if (withDb.length <= 20) return withDb.map((account) => ({ account, dir: join(tenantRoot, account) }));
                const shardCount = Math.ceil(withDb.length / 20);
                const dayOfMonth = (/* @__PURE__ */ new Date()).getUTCDate();
                return withDb.filter((_, index) => index % shardCount === dayOfMonth % shardCount).map((account) => ({ account, dir: join(tenantRoot, account) }));
              } catch {
                return [];
              }
            }
          }
        },
        ...dreamConfig.enabled !== false && {
          dream: {
            intervalMs: dreamIntervalMs(dreamConfig.cron),
            ...dreamConfig.maxTurns !== void 0 && { maxTurns: dreamConfig.maxTurns },
            ...config.episodic?.ttlDays !== void 0 && { ttlDays: config.episodic.ttlDays },
            ...config.episodic?.perDomainLimit !== void 0 && { perDomainLimit: config.episodic.perDomainLimit },
            ...config.halfLifeDays !== void 0 && { halfLifeDays: config.halfLifeDays },
            ...config.promotion?.userPromotionSampleRate !== void 0 && { userPromotionSampleRate: config.promotion.userPromotionSampleRate },
            ...config.portrait?.enabled !== void 0 && { portraitEnabled: config.portrait.enabled },
            ...rootDomainRegistry !== null && { registry: rootDomainRegistry },
            agentsPath: join(cwd, "AGENTS.md"),
            notesDir: config.notesDir ?? join(cwd, "NOTES")
          }
        }
      });
      let detached = false;
      return () => {
        if (detached) return;
        detached = true;
        domainWire?.detach();
        disposeSessionFace?.();
        detachConsolidation?.();
        detachMemory();
        for (const registry of accountRegistries.values()) registry.close();
        accountRegistries.clear();
        rootDomainRegistry?.close();
        disposeService();
      };
    }
  };
}
var memory_plugin_default = defineMemoryPlugin();
function livePromptSource(ctx) {
  return {
    resolveRuntimePromptText: (entryId) => resolvePromptRegistry(ctx)?.resolveRuntimePromptText(entryId)
  };
}
function readPortraitCache(portraitPath) {
  let raw;
  try {
    raw = readFileSync(portraitPath, "utf8");
  } catch {
    return {};
  }
  const body = raw.replace(/^---\n[\s\S]*?\n---\n?/u, "").trim();
  return body.length > 0 ? { portrait: body } : {};
}
function readDirNames(root) {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}
function wireConsolidation(ctx, dbPath, memory, audit, wiring = {}) {
  const registry = new SessionGateFactsRegistry();
  const cursor = new ConsolidationCursorStore(dbPath);
  const meta = new ConsolidationMetaStore(dbPath);
  const routing = wiring.routing;
  const singleStoreExtraction = (snapshot, signal) => createExtractionTask({
    ctx,
    memory,
    logger: ctx.logger,
    audit,
    ...wiring.domainOf !== void 0 && { domainOf: wiring.domainOf },
    ...wiring.curatorModel !== void 0 && { model: wiring.curatorModel }
  })(snapshot, signal);
  const extractionTask = wiring.skipExtraction === true ? () => Promise.resolve({
    kind: "nothing-to-save",
    detail: "\u8F7B\u91CF\u63D0\u53D6\u5DF2\u505C(consolidation.enabled=false),\u4EC5\u4FDD\u7559 Dream \u94FE"
  }) : (snapshot, signal) => {
    if (routing === void 0 || !routing.active()) return singleStoreExtraction(snapshot, signal);
    const account = routing.accountOfSession(snapshot.sessionId);
    if (account === void 0) {
      return Promise.resolve({ kind: "nothing-to-save", detail: "\u591A\u79DF\u6237:\u4F1A\u8BDD\u8D26\u53F7\u89E3\u6790\u5931\u8D25,fail-closed \u4E0D\u843D\u5E93(\u4E0D\u91CD\u8BD5)" });
    }
    const accountMemory = routing.memoryForAccount(account) ?? createDeniedMemory();
    return createExtractionTask({
      ctx,
      memory: accountMemory,
      logger: ctx.logger,
      audit: routing.ledgerFor(account),
      ...wiring.domainOf !== void 0 && { domainOf: wiring.domainOf },
      ...wiring.curatorModel !== void 0 && { model: wiring.curatorModel }
    })(snapshot, signal);
  };
  const dreamFace = wiring.dream;
  const dreamTask = dreamFace === void 0 ? void 0 : async (snapshot, signal) => {
    if (routing === void 0 || !routing.active()) {
      return createDreamTask({
        ctx,
        memory,
        meta,
        logger: ctx.logger,
        audit,
        portraitPath: join(dirname(dbPath), PORTRAIT_CACHE_FILENAME),
        ...dreamFace
      })(snapshot, signal);
    }
    const dream = dreamFace;
    const details = [];
    let anyConsolidated = false;
    for (const { account, dir } of routing.allAccounts()) {
      const accountMemory = routing.memoryForAccount(account) ?? createDeniedMemory();
      mkdirSync(join(dir, ".eterna"), { recursive: true });
      const accountMeta = new ConsolidationMetaStore(join(dir, ".eterna", "memory.sqlite3"));
      try {
        const accountRegistry = routing.registryForAccount?.(account);
        const registryForDream = accountRegistry ?? dream.registry;
        const task = createDreamTask({
          ctx,
          memory: accountMemory,
          meta: accountMeta,
          logger: ctx.logger,
          audit: routing.ledgerFor(account),
          portraitPath: join(dir, ".eterna", PORTRAIT_CACHE_FILENAME),
          ...registryForDream !== void 0 ? { registry: registryForDream } : {},
          ...dream.agentsPath !== void 0 ? { agentsPath: join(dir, "AGENTS.md") } : {},
          ...dream.notesDir !== void 0 ? { notesDir: join(dir, "NOTES") } : {},
          ...dream.maxTurns !== void 0 && { maxTurns: dream.maxTurns },
          ...dream.ttlDays !== void 0 && { ttlDays: dream.ttlDays },
          ...dream.perDomainLimit !== void 0 && { perDomainLimit: dream.perDomainLimit },
          ...dream.halfLifeDays !== void 0 && { halfLifeDays: dream.halfLifeDays },
          ...dream.userPromotionSampleRate !== void 0 && { userPromotionSampleRate: dream.userPromotionSampleRate },
          ...dream.portraitEnabled !== void 0 && { portraitEnabled: dream.portraitEnabled },
          ...{ intervalMs: dream.intervalMs },
          ...wiring.curatorModel !== void 0 && { model: wiring.curatorModel }
        });
        const outcome = await task(snapshot, signal);
        if (outcome.kind === "ran") anyConsolidated = true;
        details.push(`${account}:${outcome.kind}`);
      } catch (error) {
        details.push(`${account}:error(${error instanceof Error ? error.message : String(error)})`);
      } finally {
        accountMeta.close();
      }
    }
    return anyConsolidated ? { kind: "ran", detail: `\u591A\u8D26\u53F7 Dream:${details.join(" ")}` } : { kind: "nothing-to-save", detail: `\u591A\u8D26\u53F7 Dream \u65E0\u53D8\u66F4:${details.join(" ")}` };
  };
  const distillFace = wiring.distill;
  const distillDefaultIntervalMs = DEFAULT_DISTILL_INTERVAL_HOURS * 36e5;
  const distillLlm = ctx.llm;
  const distillCaller = distillLlm === void 0 ? void 0 : async () => {
    const route = await resolveCuratorRoute(ctx, distillFace?.curatorModel ?? wiring.curatorModel);
    return { route, caller: dshLlmModelCaller(distillLlm) };
  };
  const distillTask = distillFace === void 0 ? void 0 : createDistillJob({
    accounts: distillFace.accounts,
    enabled: distillFace.enabled,
    ...distillFace.outputDir !== void 0 && { outputDir: distillFace.outputDir },
    ...distillFace.minUsers !== void 0 && { minUsers: distillFace.minUsers },
    pii: new BuiltinPiiGuard(),
    logger: ctx.logger,
    ...distillCaller !== void 0 && { resolveCaller: distillCaller }
  });
  let distillRunInFlight = false;
  const distillRunNow = distillTask === void 0 ? void 0 : async () => {
    if (distillRunInFlight) return { ok: false, message: "\u84B8\u998F\u4EFB\u52A1\u5DF2\u5728\u8FD0\u884C,\u8BF7\u7A0D\u540E\u518D\u8BD5" };
    distillRunInFlight = true;
    const controller = new AbortController();
    const nowMs = Date.now();
    const last = cursor.doneAt(DISTILL_CURSOR_SESSION_ID);
    try {
      const result = await distillTask(distillSnapshot(nowMs, last ?? nowMs - distillDefaultIntervalMs), controller.signal);
      return { ok: true, detail: result.detail ?? result.kind };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    } finally {
      distillRunInFlight = false;
    }
  };
  const disposeDistillFace = distillFace === void 0 || distillRunNow === void 0 ? null : (() => {
    const provide = ctx.provide;
    if (provide === void 0) return null;
    return provide("eternaMemoryDistill", {
      gate: distillFace.enabled,
      minUsers: distillFace.minUsers ?? DEFAULT_DISTILL_MIN_USERS,
      intervalMs: distillFace.intervalMs ?? distillDefaultIntervalMs,
      runNow: distillRunNow
    });
  })();
  const consolidator = new SessionEndConsolidator({
    cursor,
    logger: ctx.logger,
    // T7 提取执行体:curator(默认 Flash)直调 + 冻结提示词 + 提案落库
    //(19 号 §4-T7;模型名来自 config.consolidation.model,provider 目录兜底扫描)
    // T9:提案落库后写一行提案审计(有待审行时组卡片同落;送达=面板审批队列)
    // T11 轻量:domainOf 注入 → episodic 会话史行落域(key=session-<id>)
    task: extractionTask,
    // T11 重量:Dream 四阶段执行体(S4-B 退路的调度面在 consolidator 内)
    ...dreamTask !== void 0 && { dreamTask },
    // M-M4:蒸馏组合任务(Phase A 报告 + Phase B 候选;'distill' 游标)
    ...distillTask !== void 0 && { distillTask }
  });
  let lastScheduledAt = null;
  const offEvent = ctx.on("session/event", (session, event) => {
    const sessionId = sessionIdOf(session);
    if (sessionId === null) return;
    if (event.type === "turn/end") {
      if (event.data.reason.kind !== "completed") return;
      const nowMs = event.time;
      if (wiring.minIntervalMs !== void 0 && wiring.minIntervalMs > 0 && lastScheduledAt !== null && nowMs - lastScheduledAt < wiring.minIntervalMs) return;
      lastScheduledAt = nowMs;
      const outcome = consolidator.consolidateOnSessionEnd({
        sessionId,
        // 盘面日志定位在触发时冻结进快照(找不到为 null——turn 边界不保证已
        // flush,T7 读盘前自行等 session/flush)
        logPath: findSessionLogPath(resolveDshSessionsRoot(), sessionId),
        lastTurn: event.data.turn,
        endedAt: event.time,
        facts: registry.factsOf(sessionId)
      });
      if (outcome.kind === "skipped") audit.recordGate({ sessionId, reason: outcome.reason });
      consolidator.maybeEnqueueDream(event.time, wiring.dream?.intervalMs ?? dreamIntervalMs());
      consolidator.maybeEnqueueDistill(event.time, distillFace?.intervalMs ?? distillDefaultIntervalMs);
      return;
    }
    registry.observe(sessionId, event);
  });
  const offDisposed = ctx.on("session/disposed", (session) => {
    const sessionId = sessionIdOf(session);
    if (sessionId === null) return;
    registry.clear(sessionId);
    consolidator.abandonSession(sessionId);
  });
  return () => {
    offEvent();
    offDisposed();
    disposeDistillFace?.();
    void consolidator.dispose().catch(() => {
    });
    meta.close();
  };
}
function sessionIdOf(session) {
  const id = session.id;
  return typeof id === "string" ? id : null;
}
const MAX_NONE_ATTEMPTS = 3;
function wireDomainContext(ctx, registryFor, options) {
  const states = /* @__PURE__ */ new Map();
  const logger = ctx.logger;
  let tagger;
  const ensureTagger = async () => {
    if (tagger !== void 0) return tagger;
    const route = await resolveCuratorRoute(ctx, options.model);
    tagger = createDomainTagger(ctx, route);
    return tagger;
  };
  const stateOf = (sessionId) => {
    let state = states.get(sessionId);
    if (state === void 0) {
      state = {};
      states.set(sessionId, state);
    }
    return state;
  };
  const autoDomainOf = (sessionId) => {
    const state = states.get(sessionId);
    const registry = registryFor(sessionId);
    const resolution = state?.resolution;
    if (resolution !== void 0 && resolution.domainKey !== null) {
      if (resolution.bound) {
        return { domainKey: resolution.domainKey, label: resolution.label ?? resolution.domainKey, source: resolution.source };
      }
      const record = registry?.resolve(resolution.domainKey) ?? null;
      if (record !== null && record.registered !== null) {
        return { domainKey: record.domainKey, label: record.label, source: "merged" };
      }
    }
    const persisted = registry?.resolveSessionDomain(sessionId) ?? null;
    if (persisted !== null) {
      return { domainKey: persisted.domainKey, label: persisted.label, source: persisted.source === "workspace" ? "workspace" : "merged" };
    }
    return null;
  };
  const offEvent = ctx.on("session/event", (session, event) => {
    const sessionId = sessionIdOf(session);
    if (sessionId === null) return;
    if (event.type !== "user/message") return;
    const state = stateOf(sessionId);
    if (state.inFlight !== void 0 || state.override !== void 0) return;
    if (state.resolution === void 0) {
      const recovered = autoDomainOf(sessionId);
      if (recovered !== null) {
        state.resolution = {
          domainKey: recovered.domainKey,
          label: recovered.label,
          source: recovered.source,
          bound: true,
          counted: false
        };
        return;
      }
    }
    if (state.resolution !== void 0 && state.resolution.source !== "none") return;
    if (state.resolution !== void 0 && (state.attempts ?? 0) >= MAX_NONE_ATTEMPTS) return;
    const message = userMessageTextOf(event);
    if (message.trim().length === 0) return;
    const registry = registryFor(sessionId);
    if (registry === void 0) {
      logger?.warn?.(`[memory] \u4F1A\u8BDD\u57DF\u89E3\u6790\u8DF3\u8FC7:\u8D26\u53F7\u5F52\u5C5E\u4E0D\u53EF\u7528(${sessionId})`);
      return;
    }
    state.attempts = (state.attempts ?? 0) + 1;
    state.inFlight = resolveDomain(
      {
        registry,
        sessionId,
        firstUserMessage: message,
        ...options.workspaceName !== void 0 && { workspaceName: options.workspaceName }
      },
      async (taggerInput) => (await ensureTagger())(taggerInput)
    ).then((resolution) => {
      state.resolution = resolution;
      const ledger = options.auditForSession?.(sessionId) ?? options.audit;
      ledger?.recordDomainResolve({
        sessionId,
        domainKey: resolution.domainKey,
        source: resolution.source,
        bound: resolution.bound,
        counted: resolution.counted
      });
      logger?.info?.(
        `[memory] \u4F1A\u8BDD\u57DF\u89E3\u6790(${sessionId}):${resolution.domainKey === null ? "\u65E0\u57DF" : `${resolution.bound ? "\u7ED1\u5B9A" : "\u5019\u9009"} ${resolution.domainKey}(source=${resolution.source})`}`
      );
    }).catch((error) => {
      logger?.warn?.(
        `[memory] \u4F1A\u8BDD\u57DF\u89E3\u6790\u5931\u8D25,\u4E0B\u4E00\u6761\u7528\u6237\u6D88\u606F\u91CD\u8BD5(${sessionId}):${error instanceof Error ? error.message : String(error)}`
      );
    }).finally(() => {
      state.inFlight = void 0;
    });
  });
  const offDisposed = ctx.on("session/disposed", (session) => {
    const sessionId = sessionIdOf(session);
    if (sessionId === null) return;
    states.delete(sessionId);
  });
  return {
    /** 会话绑定域(override 优先;无 override 时自动域:已绑定/候选已转正/持久恢复;否则 undefined)。 */
    domainOf(sessionId) {
      const state = states.get(sessionId);
      if (state?.override !== void 0) return state.override;
      return autoDomainOf(sessionId)?.domainKey;
    },
    /**
     * T12-03 会话域切换面(域识别 chip 数据面;宿主 eternaMemory 网关转发):
     * - sessionDomainView:当前域视图(override 优先,其次自动域含持久恢复;
     *   都无 → domainKey=null);
     * - overrideDomain:domainKey=null 清除切换回自动;非 null 必须**已转正注册**
     *   (候选/未知键 RangeError 拒绝),命中即 touchUsed(写 last_used + session_count)
     *   并记会话 override——下次索引装配即用新域;注册表按会话账号解析。
     * - listRegisteredDomains:已转正域清单(chip 列表;账号级注册表 list(true) 同源)。
     */
    sessionFace: {
      sessionDomainView(sessionId) {
        const state = states.get(sessionId);
        if (state?.override !== void 0) return { domainKey: state.override, overridden: true };
        return { domainKey: autoDomainOf(sessionId)?.domainKey ?? null, overridden: false };
      },
      overrideDomain(sessionId, domainKey) {
        const state = stateOf(sessionId);
        if (domainKey === null) {
          delete state.override;
          return {
            domainKey: (() => {
              const current = states.get(sessionId);
              return current?.override !== void 0 ? current.override : autoDomainOf(sessionId)?.domainKey ?? null;
            })()
          };
        }
        const registry = registryFor(sessionId);
        if (registry === void 0) {
          throw new RangeError("[memory] \u4F1A\u8BDD\u8D26\u53F7\u5F52\u5C5E\u4E0D\u53EF\u7528,\u4E0D\u80FD\u5207\u6362\u4F1A\u8BDD\u57DF");
        }
        registry.syncFromMemories();
        const record = registry.resolve(domainKey);
        if (record === null || record.registered === null) {
          throw new RangeError(`[memory] \u57DF ${domainKey} \u672A\u6CE8\u518C(\u5019\u9009\u4E2D\u6216\u4E0D\u5B58\u5728),\u4E0D\u80FD\u5207\u6362\u4E3A\u5F53\u524D\u4F1A\u8BDD\u57DF`);
        }
        registry.touchUsed(domainKey);
        state.override = domainKey;
        return { domainKey };
      },
      listRegisteredDomains(sessionId) {
        const registry = registryFor(sessionId);
        if (registry === void 0) return [];
        registry.syncFromMemories();
        return registry.list(true).map((item) => ({ domainKey: item.domainKey, label: item.label }));
      }
    },
    detach() {
      offEvent();
      offDisposed();
      states.clear();
    }
  };
}
export {
  ETERNA_MEMORY_PLUGIN_NAME,
  memory_plugin_default as default,
  defineMemoryPlugin
};
