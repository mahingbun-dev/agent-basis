import { defineTool } from "@deepseek-ai/dsh-tools";
import { isPiiBlockedError } from "./pii.js";
import { createDeniedMemory, isMemoryAccountDeniedError } from "./account-router.js";
const MEMORY_TOOL_NAMES = ["memory_write", "memory_read", "memory_search", "memory_forget"];
const MEMORY_INDEX_SECTION_NAME = "memory:index";
const MEMORY_INDEX_SECTION_ORDER = 9e3;
const MEMORY_SEARCH_RESULT_PREFIX = "\u68C0\u7D22\u7ED3\u679C\u4E3A\u65F6\u70B9\u89C2\u5BDF,\u5F15\u7528\u524D\u5148\u9A8C\u8BC1\u4ECD\u7136\u6210\u7ACB";
const MEMORY_SOURCES_TOOL_NAMES = ["memory_read", "memory_search"];
function memorySourcesMetaOf(tool, value) {
  return { tool, reads: sourcesOf(tool, value) };
}
function sourcesOf(tool, value) {
  if (value.ok !== true) return [];
  if (tool === "memory_search") return searchSourcesOf(value);
  return readSourcesOf(value);
}
function entryOf(raw) {
  if (typeof raw !== "object" || raw === null) return null;
  const hit = raw;
  if (typeof hit.source !== "string" || typeof hit.title !== "string") return null;
  if (hit.kind !== "entity" && hit.kind !== "note") return null;
  return {
    source: hit.source,
    kind: hit.kind,
    title: hit.title,
    summary: typeof hit.summary === "string" ? hit.summary : ""
  };
}
function searchSourcesOf(value) {
  if (!Array.isArray(value.hits) || typeof value.count !== "number" || value.count <= 0) return [];
  const reads = [];
  for (const raw of value.hits) {
    const entry = entryOf(raw);
    if (entry !== null) reads.push(entry);
  }
  return reads;
}
function readSourcesOf(value) {
  if (value.found !== true || typeof value.record !== "object" || value.record === null) return [];
  const record = value.record;
  if (typeof record.subject !== "string" || typeof record.key !== "string") return [];
  const id = typeof record.id === "number" ? `#${record.id}` : "";
  return [{
    source: `entity:${record.subject}/${record.key}${id}`,
    kind: "entity",
    title: `${record.subject}/${record.key}`,
    summary: typeof record.summary === "string" ? record.summary : ""
  }];
}
function assemblySessionIdOf(assembly) {
  const agent = assembly?.agent;
  if (typeof agent !== "object" || agent === null) return null;
  const origin = agent;
  const sessionId = origin.session?.id ?? origin.id;
  return typeof sessionId === "string" ? sessionId : null;
}
function dshHost(ctx) {
  return {
    registerTool: (definition) => ctx.tools.register(definition),
    registerPromptSection: (section) => ctx.systemPrompt.section(section)
  };
}
const PROMPT_REGISTRY_SERVICE_ID = "promptRegistry";
const MEMORY_SECTION_REGISTRY_ENTRY_ID = "runtime.memory.index-section";
const MEMORY_SEARCH_PREFIX_REGISTRY_ENTRY_ID = "runtime.memory.search-prefix";
function resolvePromptRegistry(host) {
  try {
    const service = host.get(PROMPT_REGISTRY_SERVICE_ID);
    if (service !== void 0 && typeof service.resolveRuntimePromptText === "function") return service;
    return void 0;
  } catch {
    return void 0;
  }
}
function registryTextOf(source, entryId) {
  if (source === void 0) return void 0;
  try {
    return source.resolveRuntimePromptText(entryId);
  } catch {
    return void 0;
  }
}
let deniedMemorySingleton;
function resolveToolMemory(memory, resolver, exec, sessionContext) {
  if (resolver === void 0) return memory;
  const { sessionId } = stampProvenance(exec, injectedContextOf(sessionContext));
  if (deniedMemorySingleton === void 0) deniedMemorySingleton = createDeniedMemory();
  return resolver.forSession(sessionId ?? void 0) ?? deniedMemorySingleton;
}
function defineMemoryTools(memory, sessionContext, promptSource, domainOf, resolver) {
  return [
    defineTool({
      name: "memory_write",
      description: "\u5199\u5165\u4E00\u6761\u957F\u671F\u5B9E\u4F53\u8BB0\u5FC6(M2,sqlite \u6301\u4E45,\u8DE8\u4F1A\u8BDD)\u3002\u4E3B\u4F53\u7531\u7CFB\u7EDF\u7BA1\u7406:\u7528\u6237\u753B\u50CF\u5C42\u7528 `user`;\u529F\u80FD\u57DF\u7528 `domain:<\u57DF\u952E>`;\u4E0D\u9700\u8981\u4E5F\u65E0\u6CD5\u5199 org(\u5DF2\u7981\u7528)\u3002\u540C (subject,key) \u91CD\u590D\u5199\u5165\u4F1A\u9876\u66FF\u65E7\u503C;\u5185\u5BB9\u9AD8\u5EA6\u76F8\u4F3C\u7684\u5199\u5165\u4F1A\u88AB\u5408\u5E76\u8FDB\u65E2\u6709\u8BB0\u5FC6\u6216\u5224\u5B9A\u4E3A\u65E0\u9700\u5199\u5165\u3002\u5199\u5165\u524D\u5F3A\u5236 PII \u8FC7\u6EE4:\u542B\u624B\u673A\u53F7/\u8EAB\u4EFD\u8BC1/\u90AE\u7BB1/IP \u7B49\u654F\u611F\u4FE1\u606F\u4F1A\u88AB\u62D2\u7EDD\u3002",
      parameters: {
        subject: { type: "string", required: true, description: "\u4E3B\u4F53:\u7528\u6237\u753B\u50CF\u5C42\u56FA\u5B9A `user`;\u529F\u80FD\u57DF `domain:<\u57DF\u952E>`(kebab-case,\u5982 domain:deploy);org \u5DF2\u7981\u7528" },
        key: { type: "string", required: true, description: "\u8BB0\u5FC6\u952E,\u540C subject \u5185\u552F\u4E00,\u4E0D\u542B\u7A7A\u767D,\u5982 prefers-email-summary" },
        content: { type: "string", required: true, description: "\u8BB0\u5FC6\u6B63\u6587(\u4E00\u4E2A\u4E8B\u5B9E\u3001\u81EA\u5305\u542B,\u22642000 \u5B57;\u957F\u671F\u4FDD\u5B58,\u52FF\u5199\u5165\u4E2A\u4EBA\u654F\u611F\u4FE1\u606F)" },
        kind: {
          type: "string",
          required: true,
          enum: ["semantic", "episodic", "procedural"],
          description: "\u8BA4\u77E5\u7C7B\u578B\u5224\u5B9A\u53E3\u5F84:semantic=\u7A33\u5B9A\u4E8B\u5B9E\u4E0E\u504F\u597D;episodic=\u672C\u6B21\u4F1A\u8BDD\u7684\u5177\u4F53\u4E8B\u4EF6/\u64CD\u4F5C\u8BB0\u5F55;procedural=\u53EF\u590D\u7528\u7684\u505A\u6CD5\u6216\u6D41\u7A0B"
        },
        summary: { type: "string", description: "\u4E00\u53E5\u8BDD\u6458\u8981(\u8FDB systemPrompt \u8BB0\u5FC6\u7D22\u5F15;\u7F3A\u7701\u4ECE\u6B63\u6587\u6D3E\u751F)" },
        confidence: { type: "number", description: "\u7F6E\u4FE1\u5EA6 0-1,\u9ED8\u8BA4 0.8" },
        explicit: { type: "boolean", description: "\u7528\u6237\u663E\u5F0F\u8BF4\u300C\u8BB0\u4F4F\u2026/\u8BB0\u4E00\u4E0B\u2026\u300D\u65F6 true(\u5199\u5165\u5373\u751F\u6548);\u81EA\u4E3B\u5224\u65AD\u503C\u5F97\u8BB0\u65F6\u7701\u7565(\u7528\u6237\u753B\u50CF\u5C42\u3001\u4F4E\u7F6E\u4FE1\u4E0E\u538B\u7F29\u6458\u8981\u7B49\u5C06\u5148\u5F85\u5BA1,\u6279\u51C6\u540E\u624D\u5165\u7D22\u5F15)" }
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }]
      },
      execute: (args, exec) => {
        try {
          const provenance = stampProvenance(exec, injectedContextOf(sessionContext));
          const scope = toolScopeOf(args.subject);
          const sessionDomain = provenance.sessionId === null ? void 0 : domainSessionOf(domainOf, provenance.sessionId);
          const subject = scope === "domain" && args.kind === "episodic" && sessionDomain !== void 0 ? `domain:${sessionDomain}` : args.subject;
          const { record, decision, superseded } = resolveToolMemory(memory, resolver, exec, sessionContext).writeEntity({
            subject,
            key: args.key,
            content: args.content,
            kind: args.kind,
            scope,
            source: args.explicit === true ? "explicit" : "agent",
            ...args.summary !== void 0 && { summary: args.summary },
            ...args.confidence !== void 0 && { confidence: args.confidence },
            ...provenance.sessionId !== null && { originSessionId: provenance.sessionId },
            ...provenance.turnRef !== null && { originTurnRef: provenance.turnRef }
          });
          if (decision === "noop") {
            return Promise.resolve({
              ok: true,
              decision,
              existingKey: record.key,
              reviewState: record.reviewState,
              ...subject !== args.subject && sessionDomain !== void 0 && { sessionDomain },
              hint: "\u5185\u5BB9\u4E0E\u65E2\u6709\u8BB0\u5FC6\u51E0\u4E4E\u4E00\u81F4,\u672C\u6B21\u672A\u5199\u5165"
            });
          }
          return Promise.resolve({
            ok: true,
            decision,
            subject: record.subject,
            key: record.key,
            ...record.key !== args.key && { mergedFromKey: args.key },
            ...subject !== args.subject && sessionDomain !== void 0 && { sessionDomain },
            id: record.id,
            confidence: record.confidence,
            validAt: record.validAt,
            reviewState: record.reviewState,
            supersededCount: superseded.length,
            hint: "\u64A4\u9500\u7528 memory_forget(subject, key):\u5E94\u7528\u9006\u95ED\u5305\u771F\u5220"
          });
        } catch (error) {
          return Promise.resolve(failureOf(error));
        }
      }
    }),
    defineTool({
      name: "memory_read",
      description: "\u8BFB\u53D6\u4E00\u6761\u957F\u671F\u8BB0\u5FC6\u7684\u5F53\u524D\u6B63\u6587(systemPrompt \u53EA\u6CE8\u5165\u7D22\u5F15,\u6B63\u6587\u6309\u9700\u8BFB\u672C\u5DE5\u5177)\u3002",
      parameters: {
        subject: { type: "string", required: true, description: "\u4E3B\u4F53,\u4E0E\u5199\u5165\u65F6\u4E00\u81F4(\u7528\u6237\u753B\u50CF\u5C42 `user`;\u529F\u80FD\u57DF `domain:<\u57DF\u952E>`)" },
        key: { type: "string", required: true, description: "\u8BB0\u5FC6\u952E" }
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
        // Sources 行投影(T12-④,S3 结论 b):命中条目持久化为 tool/result meta,
        // 客户端 ConversationNodeDefinition 直读零解析;失败/未命中 → 空 meta 表。
        // MemorySourcesMeta 是结构接口(无索引签名),按 dsh JsonValue 契约过桥断言。
        presentationMeta: (_args, value) => memorySourcesMetaOf("memory_read", value)
      },
      isConcurrencySafe: () => true,
      execute: (args, exec) => {
        const record = resolveToolMemory(memory, resolver, exec, sessionContext).readEntity(args.subject, args.key);
        if (record === null) {
          return Promise.resolve({ ok: true, found: false, subject: args.subject, key: args.key });
        }
        return Promise.resolve({
          ok: true,
          found: true,
          record: {
            id: record.id,
            subject: record.subject,
            key: record.key,
            content: record.content,
            summary: record.summary,
            validAt: record.validAt,
            invalidAt: record.invalidAt,
            confidence: record.confidence,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt
          }
        });
      }
    }),
    defineTool({
      name: "memory_search",
      description: "\u8054\u5408\u68C0\u7D22\u8BB0\u5FC6:M2 \u5B9E\u4F53\u8BB0\u5FC6(key/\u6458\u8981/\u6B63\u6587/\u4E3B\u4F53)+ M1 \u5DE5\u4F5C\u533A NOTES \u6587\u4EF6\u5168\u6587,\u591A\u8BCD AND,\u8FD4\u56DE\u5E26\u51FA\u5904\u3002\u53EF\u7528 scope/domain_key \u9650\u5B9A\u68C0\u7D22\u8303\u56F4(\u8FC7\u6EE4\u53D1\u751F\u5728\u76F8\u4F3C\u5EA6\u6392\u5E8F\u4E4B\u524D)\u3002",
      parameters: {
        query: { type: "string", required: true, description: "\u68C0\u7D22\u8BCD,\u7A7A\u683C\u5206\u9694\u591A\u8BCD(AND)" },
        subject: { type: "string", description: "\u9650\u5B9A M2 \u4E3B\u4F53(\u7CBE\u786E\u5339\u914D);\u7F3A\u7701\u5168\u4E3B\u4F53" },
        scope: { type: "string", enum: ["user", "domain"], description: "\u9650\u5B9A\u4F5C\u7528\u57DF:user=\u7528\u6237\u753B\u50CF\u5C42,domain=\u529F\u80FD\u57DF;\u7F3A\u7701\u4E24\u5C42\u90FD\u67E5" },
        domain_key: { type: "string", description: "\u9650\u5B9A\u57DF\u952E(kebab-case,\u5982 deploy;\u4E0E scope=domain \u8054\u7528)" },
        limit: { type: "number", description: "\u6700\u591A\u8FD4\u56DE\u6761\u6570,\u9ED8\u8BA4 20" }
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [{ type: "text", text: renderSearchOutput(value, searchPrefixOf(promptSource)) }],
        // Sources 行投影(T12-④,S3 结论 b):同 memory_read。
        presentationMeta: (_args, value) => memorySourcesMetaOf("memory_search", value)
      },
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        try {
          const hits = await resolveToolMemory(memory, resolver, exec, sessionContext).search(args.query, {
            ...args.subject !== void 0 && { subject: args.subject },
            ...args.scope !== void 0 && { scope: args.scope },
            ...args.domain_key !== void 0 && { domainKey: args.domain_key },
            ...args.limit !== void 0 && { limit: args.limit }
          });
          return {
            ok: true,
            query: args.query,
            count: hits.length,
            hits: hits.map((hit) => ({ source: hit.source, kind: hit.kind, title: hit.title, summary: hit.summary }))
          };
        } catch (error) {
          return failureOf(error);
        }
      }
    }),
    defineTool({
      name: "memory_forget",
      description: "\u9057\u5FD8\u4E00\u6761\u957F\u671F\u8BB0\u5FC6:\u5E94\u7528\u5199\u5165\u9006\u95ED\u5305**\u771F\u5220**\u8BE5 (subject,key) \u7684\u5168\u90E8\u884C(\u542B\u5386\u53F2),\u4E0D\u53EF\u7ECF\u68C0\u7D22\u518D\u5F97;\u8FD4\u56DE\u5220\u9664\u5FEB\u7167\u3002",
      parameters: {
        subject: { type: "string", required: true, description: "\u4E3B\u4F53,\u4E0E\u5199\u5165\u65F6\u4E00\u81F4(\u7528\u6237\u753B\u50CF\u5C42 `user`;\u529F\u80FD\u57DF `domain:<\u57DF\u952E>`)" },
        key: { type: "string", required: true, description: "\u8BB0\u5FC6\u952E" }
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }]
      },
      execute: (args, exec) => {
        try {
          const { forgotten, records } = resolveToolMemory(memory, resolver, exec, sessionContext).forget(args.subject, args.key);
          return Promise.resolve({
            ok: true,
            subject: args.subject,
            key: args.key,
            forgotten,
            deleted: records.map((record) => ({
              id: record.id,
              key: record.key,
              validAt: record.validAt,
              invalidAt: record.invalidAt,
              confidence: record.confidence
            }))
          });
        } catch (error) {
          return Promise.resolve(failureOf(error));
        }
      }
    })
  ];
}
function createMemoryIndexSection(memory, options = {}, promptSource, resolver) {
  return {
    name: MEMORY_INDEX_SECTION_NAME,
    order: MEMORY_INDEX_SECTION_ORDER,
    text: (assembly) => {
      const base = typeof options === "function" ? resolveOptionsOf(() => options(assembly)) : options;
      const behaviorHeader = registryTextOf(promptSource, MEMORY_SECTION_REGISTRY_ENTRY_ID);
      const finalOptions = behaviorHeader === void 0 ? base : { ...base, behaviorHeader };
      const m = resolver === void 0 ? memory : resolver.forSession(assemblySessionIdOf(assembly) ?? void 0) ?? createDeniedMemory();
      return m.buildIndex(finalOptions).text;
    },
    interpolate: false
  };
}
function resolveOptionsOf(resolve) {
  try {
    return resolve();
  } catch {
    return {};
  }
}
function attachMemory(host, memory, options = {}) {
  const disposers = [];
  for (const definition of defineMemoryTools(
    memory,
    host.sessionContext === void 0 ? void 0 : () => host.sessionContext?.(),
    options.promptSource,
    options.domainOf,
    options.resolver
  )) {
    disposers.push(host.registerTool(definition));
  }
  if (options.includeIndexSection !== false) {
    disposers.push(host.registerPromptSection(createMemoryIndexSection(memory, options.index, options.promptSource, options.resolver)));
  }
  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    for (const dispose of disposers.splice(0)) dispose();
  };
}
function searchPrefixOf(promptSource) {
  return registryTextOf(promptSource, MEMORY_SEARCH_PREFIX_REGISTRY_ENTRY_ID) ?? MEMORY_SEARCH_RESULT_PREFIX;
}
function renderSearchOutput(value, prefix) {
  const json = JSON.stringify(value, null, 2);
  return typeof value.count === "number" && value.count > 0 ? `${prefix}
${json}` : json;
}
function failureOf(error) {
  const message = error instanceof Error ? error.message : "unknown error";
  if (isPiiBlockedError(error)) return { ok: false, blocked: "pii", message };
  if (isMemoryAccountDeniedError(error)) return { ok: false, blocked: "account", message };
  return { ok: false, message };
}
function stampProvenance(exec, injected) {
  const agent = exec.agent;
  const sessionId = agent?.session?.id ?? agent?.id ?? injected?.sessionId ?? null;
  const turnRef = injected?.turnRef ?? (typeof exec.callId === "string" ? exec.callId : null);
  return { sessionId, turnRef };
}
function injectedContextOf(sessionContext) {
  if (sessionContext === void 0) return void 0;
  try {
    return sessionContext();
  } catch {
    return void 0;
  }
}
function domainSessionOf(domainOf, sessionId) {
  if (domainOf === void 0) return void 0;
  try {
    const domainKey = domainOf(sessionId);
    return typeof domainKey === "string" && domainKey.length > 0 ? domainKey : void 0;
  } catch {
    return void 0;
  }
}
function toolScopeOf(subject) {
  if (subject === "user") return "user";
  if (subject.startsWith("domain:")) {
    if (subject.length === "domain:".length) {
      throw new RangeError("[memory] subject \u57DF\u952E\u4E0D\u80FD\u4E3A\u7A7A:domain:<\u57DF\u952E>(kebab-case)");
    }
    return "domain";
  }
  if (subject.startsWith("org:")) {
    throw new RangeError("[memory] org \u4F5C\u7528\u57DF\u5DF2\u7981\u7528(Q1 \u51B3\u8BAE):\u8DE8\u7528\u6237\u5171\u4EAB\u8BB0\u5FC6\u4E0D\u843D\u5E93;\u7528\u6237\u753B\u50CF\u5C42\u7528 user,\u529F\u80FD\u57DF\u7528 domain:<\u57DF\u952E>");
  }
  throw new RangeError(`[memory] subject \u5FC5\u987B\u662F user \u6216 domain:<\u57DF\u952E>(kebab-case),\u5F97\u5230:${subject}`);
}
export {
  MEMORY_INDEX_SECTION_NAME,
  MEMORY_INDEX_SECTION_ORDER,
  MEMORY_SEARCH_PREFIX_REGISTRY_ENTRY_ID,
  MEMORY_SEARCH_RESULT_PREFIX,
  MEMORY_SECTION_REGISTRY_ENTRY_ID,
  MEMORY_SOURCES_TOOL_NAMES,
  MEMORY_TOOL_NAMES,
  PROMPT_REGISTRY_SERVICE_ID,
  assemblySessionIdOf,
  attachMemory,
  createMemoryIndexSection,
  defineMemoryTools,
  dshHost,
  memorySourcesMetaOf,
  resolvePromptRegistry
};
