function assertAnswer(spec, finalAnswerText) {
  if (spec === void 0) return [];
  const haystack = spec.ignore_case === true ? finalAnswerText.toLowerCase() : finalAnswerText;
  if (spec.contains !== void 0) {
    const needle = spec.ignore_case === true ? spec.contains.toLowerCase() : spec.contains;
    if (!haystack.includes(needle)) {
      return [{ category: "answer", message: `answer: \u6700\u7EC8\u56DE\u7B54\u672A\u5305\u542B ${JSON.stringify(spec.contains)},\u5B9E\u9645: ${truncate(finalAnswerText)}` }];
    }
  }
  if (spec.match !== void 0) {
    const flags = spec.ignore_case === true ? "i" : "";
    if (!new RegExp(spec.match, flags).test(haystack)) {
      return [{ category: "answer", message: `answer: \u6700\u7EC8\u56DE\u7B54\u4E0D\u5339\u914D\u6B63\u5219 /${spec.match}/${flags},\u5B9E\u9645: ${truncate(finalAnswerText)}` }];
    }
  }
  return [];
}
function truncate(text) {
  const snippet = text.slice(0, 120);
  return text.length > 120 ? `${snippet}\u2026` : snippet;
}
function assertBudget(spec, summary) {
  if (spec === void 0) return [];
  const problems = [];
  if (spec.max_turns !== void 0 && summary.turns > spec.max_turns) {
    problems.push(`budget: \u5B9E\u9645 ${summary.turns} \u8F6E > max_turns ${spec.max_turns}`);
  }
  if (spec.max_tokens !== void 0 && summary.totalTokens > spec.max_tokens) {
    problems.push(`budget: \u5B9E\u9645 ${summary.totalTokens} tokens > max_tokens ${spec.max_tokens}`);
  }
  return problems.map((message) => ({ category: "budget", message }));
}
export {
  assertAnswer,
  assertBudget
};
