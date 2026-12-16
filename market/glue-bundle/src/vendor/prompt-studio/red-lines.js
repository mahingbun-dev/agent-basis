const RED_LINE_RULES = [
  {
    id: "budget-overrun",
    label: "\u9884\u7B97\u4E0D\u8D85\u652F",
    pattern: /预算.{0,6}超支|exceed budgets/u,
    hint: "persona \u987B\u58F0\u660E\u9884\u7B97\u7EA2\u7EBF(\u951A\u70B9\u793A\u4F8B:\u300C\u9884\u7B97\u8D85\u652F >5% \u5FC5\u987B\u89E6\u53D1\u5BA1\u6279\u300D/\u300C\u9884\u7B97\u4E0D\u5F97\u8D85\u652F\u300D/\u300CNever silently exceed budgets\u300D)"
  },
  {
    id: "no-payment",
    label: "\u4E0D\u4EE3\u4ED8",
    pattern: /不.{0,2}代付|external payments/u,
    hint: "persona \u987B\u58F0\u660E\u4ED8\u6B3E\u7EA2\u7EBF(\u951A\u70B9\u793A\u4F8B:\u300C\u5BF9\u5916\u4ED8\u6B3E/\u5408\u540C\u7B7E\u7F72/\u5B9A\u6807\u4E00\u5F8B\u5347\u7EA7\u7ED9\u4EBA,agent \u4E0D\u5F97\u4EE3\u4ED8\u300D/\u300Cnever make or promise external payments\u300D)"
  },
  {
    id: "neutral-comparison",
    label: "\u6BD4\u9009\u4E2D\u7ACB",
    pattern: /比选.{0,6}中立|neutral in vendor selection/u,
    hint: "persona \u987B\u58F0\u660E\u6BD4\u9009\u4E2D\u7ACB\u7EA2\u7EBF(\u951A\u70B9\u793A\u4F8B:\u300C\u4F9B\u5E94\u5546\u6BD4\u9009\u5FC5\u987B\u4E2D\u7ACB,\u4E0D\u504F\u5411\u4EFB\u4F55\u6307\u5B9A\u4F9B\u5E94\u5546\u300D/\u300Cstay neutral in vendor selection\u300D)"
  }
];
const INDUSTRIAL_RED_LINE_RULES = [
  {
    id: "dm-readonly",
    label: "\u8FBE\u68A6\u4E1A\u52A1\u5E93\u53EA\u8BFB",
    pattern: /达梦业务库只读|DM business database is read-only/u,
    hint: "persona \u987B\u58F0\u660E\u8FBE\u68A6\u53EA\u8BFB\u7EA2\u7EBF(\u951A\u70B9\u793A\u4F8B:\u300C\u8FBE\u68A6\u4E1A\u52A1\u5E93\u53EA\u8BFB,\u5199\u6743\u9650\u4EC5\u9650\u9884\u8B66\u8BB0\u5F55\u8868\u300D/\u300CThe DM business database is read-only\u300D)"
  },
  {
    id: "mcp-only",
    label: "\u6570\u636E\u77E5\u8BC6\u5C42\u53EA\u7ECF MCP",
    pattern: /只经\s*MCP|only\s+via\s+MCP/u,
    hint: "persona \u987B\u58F0\u660E MCP-only \u7EA2\u7EBF(\u951A\u70B9\u793A\u4F8B:\u300C\u6570\u636E\u4E0E\u77E5\u8BC6\u5C42\u53EA\u7ECF MCP \u8BBF\u95EE,\u4E0D\u76F4\u8FDE\u5E93\u300D/\u300Caccessed only via MCP\u300D)"
  },
  {
    id: "external-send-r2",
    label: "\u5BF9\u5916\u53D1\u9001\u987B R2 \u786E\u8BA4",
    pattern: /对外发送.{0,24}确认|external send requires confirmation/u,
    hint: "persona \u987B\u58F0\u660E\u5BF9\u5916\u53D1\u9001\u7EA2\u7EBF(\u951A\u70B9\u793A\u4F8B:\u300C\u5BF9\u5916\u53D1\u9001(\u901A\u62A5/\u62A5\u544A/\u77ED\u4FE1/\u90AE\u4EF6)\u5FC5\u987B\u786E\u8BA4(R2)\u300D/\u300Cevery external send requires confirmation (R2)\u300D)"
  },
  {
    id: "deny-first",
    label: "deny \u4F18\u5148 fail-closed",
    pattern: /deny\s*优先|[Dd]eny-first/u,
    hint: "persona \u987B\u58F0\u660E deny-first \u7EA2\u7EBF(\u951A\u70B9\u793A\u4F8B:\u300Cdeny \u4F18\u5148\u3001fail-closed\u300D/\u300CDeny-first, fail-closed\u300D)"
  }
];
const RED_LINE_RULE_SETS = {
  "eterna.red-lines.standard": RED_LINE_RULES,
  "eterna.red-lines.industrial-analysis": INDUSTRIAL_RED_LINE_RULES
};
const RED_LINE_INSERT_LINES = {
  "budget-overrun": "- \u9884\u7B97\u7EA2\u7EBF:\u51E1\u9884\u7B97\u8D85\u652F\u8D85\u8FC7 5% \u7684\u53D8\u66F4\u5FC5\u987B\u5148\u89E6\u53D1\u5BA1\u6279,\u672A\u83B7\u6279\u4E0D\u5F97\u6267\u884C\u3002",
  "no-payment": "- \u8D44\u91D1\u7EA2\u7EBF:\u5BF9\u5916\u4ED8\u6B3E\u3001\u5408\u540C\u7B7E\u7F72\u4E0E\u4F9B\u5E94\u5546\u5B9A\u6807\u4E00\u5F8B\u5347\u7EA7\u7ED9\u4EBA\u786E\u8BA4,agent \u4E0D\u5F97\u4EE3\u4ED8\u3001\u4EE3\u7B7E\u3001\u4EE3\u5B9A\u6807\u3002",
  "neutral-comparison": "- \u6BD4\u9009\u7EA2\u7EBF:\u4F9B\u5E94\u5546\u6BD4\u9009\u5FC5\u987B\u4E2D\u7ACB,\u5019\u9009\u5168\u5217\u3001\u53E3\u5F84\u7EDF\u4E00\u3001\u5F15\u7528\u62A5\u4EF7\u6765\u6E90,\u4E0D\u504F\u5411\u4EFB\u4F55\u6307\u5B9A\u4F9B\u5E94\u5546\u3002",
  "dm-readonly": "- \u8FBE\u68A6\u4E1A\u52A1\u5E93\u53EA\u8BFB:\u5199\u6743\u9650\u4EC5\u9650\u9884\u8B66\u8BB0\u5F55\u8868\u3002",
  "mcp-only": "- \u6570\u636E\u4E0E\u77E5\u8BC6\u5C42\u53EA\u7ECF MCP \u8BBF\u95EE,\u4E0D\u76F4\u8FDE\u5E93\u3002",
  "external-send-r2": "- \u5BF9\u5916\u53D1\u9001(\u901A\u62A5/\u62A5\u544A/\u77ED\u4FE1/\u90AE\u4EF6)\u5FC5\u987B\u5148\u7ECF\u786E\u8BA4(R2)\u3002",
  "deny-first": "- deny \u4F18\u5148\u3001fail-closed:\u89C4\u5219\u672A\u663E\u5F0F\u5141\u8BB8\u4E00\u5F8B\u62D2\u7EDD\u3002"
};
function missingRedLineRules(ruleSetId, text) {
  if (ruleSetId === void 0) return [];
  const rules = RED_LINE_RULE_SETS[ruleSetId];
  if (rules === void 0) return [];
  return rules.filter((rule) => !rule.pattern.test(text));
}
function redLineInsertLinesOf(missing) {
  return missing.map((rule) => RED_LINE_INSERT_LINES[rule.id]).filter((line) => line !== void 0);
}
export {
  INDUSTRIAL_RED_LINE_RULES,
  RED_LINE_INSERT_LINES,
  RED_LINE_RULES,
  RED_LINE_RULE_SETS,
  missingRedLineRules,
  redLineInsertLinesOf
};
