const DEFAULT_MODEL_ROUTES = {
  reflector: { provider: "deepseek", model: "deepseek-flash" },
  curator: { provider: "deepseek", model: "deepseek-flash" },
  reviewer: { provider: "deepseek", model: "deepseek-flash" }
};
function resolveRoutes(overrides = {}) {
  return {
    reflector: overrides.reflector ?? DEFAULT_MODEL_ROUTES.reflector,
    curator: overrides.curator ?? DEFAULT_MODEL_ROUTES.curator,
    reviewer: overrides.reviewer ?? DEFAULT_MODEL_ROUTES.reviewer
  };
}
function dshLlmModelCaller(dshLlm) {
  return {
    async call(input) {
      const chunks = [];
      let finishKind;
      for await (const chunk of dshLlm.stream({
        provider: input.route.provider,
        model: input.route.model,
        ...input.system !== void 0 ? { system: input.system } : {},
        ...input.json === true ? { temperature: 0 } : {},
        messages: input.messages.map((m) => ({ role: m.role, content: [{ type: "text", text: m.content }] }))
      })) {
        if (chunk.type === "text-delta") {
          chunks.push(chunk.text);
        } else {
          finishKind = chunk.reason.kind;
          break;
        }
      }
      if (finishKind === void 0) {
        throw new Error(`[evolve] \u6A21\u578B\u6D41\u672A\u6536\u5230 finish(provider=${input.route.provider} model=${input.route.model})`);
      }
      if (finishKind !== "stop") {
        throw new Error(`[evolve] \u6A21\u578B\u6D41\u5F02\u5E38\u7EC8\u6B62:${finishKind}(provider=${input.route.provider} model=${input.route.model})`);
      }
      return chunks.join("");
    }
  };
}
function parseJsonLoose(text) {
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  if (fence?.[1] !== void 0) candidates.push(fence[1].trim());
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
    }
  }
  return void 0;
}
export {
  DEFAULT_MODEL_ROUTES,
  dshLlmModelCaller,
  parseJsonLoose,
  resolveRoutes
};
