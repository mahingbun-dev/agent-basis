import { byteLength } from "./checksum.js";
import { unquoteYamlScalar } from "./persona-patch.js";
import { MAX_PERSONA_BYTES } from "./validator.js";
const LAYER_LABELS = {
  preset: "preset \u5C42",
  domain: "\u9886\u57DF\u5C42",
  runtime: "\u8FD0\u884C\u65F6\u5C42",
  meta: "\u5143\u63D0\u793A\u8BCD\u5C42"
};
const ENTRY_KIND_LABELS = {
  "patch-value": "patch \u503C\u578B",
  "runtime-injection": "\u8FD0\u884C\u65F6\u6CE8\u5165\u578B"
};
const EFFECT_RADIUS_LABELS = {
  "immediate-new-session": "\u5373\u65F6(\u65B0\u4F1A\u8BDD;\u8FDB\u884C\u4E2D\u4F1A\u8BDD\u6CBF\u7528\u5FEB\u7167)",
  "not-composed-anywhere": "\u65E0\u7EC4\u5408\u9762(\u4E0D\u8FDB\u5165\u4EFB\u4F55\u4F1A\u8BDD)",
  "runtime-rebuilt": "\u4E0D\u53EF\u5199(\u6BCF\u6B21\u88C5\u914D\u52A8\u6001\u6784\u5EFA)"
};
const WEB_PATCH = "docker/profile/cordis.patch.yml.template";
const SUPER_PATCH = "docker/profile/cordis.super.patch.yml.template";
const ACP_PATCH = "docker/profile/cordis.acp.patch.yml.template";
const DEFAULT_ENTRY_ID = "preset.standard.persona";
const UPGRADE_OVERWRITE_RISK = "profile/pack \u5347\u7EA7\u5408\u5E76\u53EF\u80FD\u8986\u76D6\u672C\u5730\u7F16\u8F91\u2014\u2014preset \u5C42 6 \u6761\u6258\u7BA1\u952E\u81EA 2026-11-18 \u8D77\u7531 entrypoint \u6E32\u67D3\u95E8\u63A7\u6309\u57FA\u7EBF\u5FEB\u7167\u81EA\u52A8\u79FB\u690D(docker/profile/migrate-prompt-edits.mjs);\u5176\u4F59\u6761\u76EE\u4ECD\u4EE5\u7248\u672C\u5E93\u53EF\u56DE\u6EDA\u515C\u5E95";
const PROMPT_REGISTRY_ENTRIES = [
  // ── preset 层:preset-standard(默认预设,T7 persona-patch 既有写回落点)──────
  {
    id: "preset.standard.persona",
    layer: "preset",
    kind: "patch-value",
    source: "@deepseek-ai/dsh-persona",
    yaml: { file: WEB_PATCH, rowId: "preset-standard", pluginPath: ["persona"], configKey: "prefix" },
    anchors: [
      { file: WEB_PATCH, line: 525, contains: "prefix: >-" },
      { file: WEB_PATCH, line: 526, contains: "You are a coding agent powered by the {{model}} model." }
    ],
    note: "\u9ED8\u8BA4\u9884\u8BBE persona \u524D\u7F00(\u5757\u6807\u91CF >-,2026-11-12 \u8D77\u57FA\u7EBF\u81EA\u542B\u4E09\u7EA2\u7EBF\u951A\u70B9):preset-standard \u884C plugins[id=persona].config.prefix\u3002",
    description: "\u6240\u6709\u6807\u51C6\u4F1A\u8BDD\u7CFB\u7EDF\u63D0\u793A\u7684\u7B2C\u4E00\u6BB5:\u544A\u8BC9\u6A21\u578B\u5B83\u662F\u8C01\u3001\u7528\u54EA\u4E2A\u6A21\u578B,\u5E76\u9489\u4F4F\u4E09\u6761\u5168\u5C40\u7EA2\u7EBF(\u9884\u7B97\u4E0D\u8D85\u652F/\u4E0D\u4EE3\u4ED8/\u6BD4\u9009\u4E2D\u7ACB)\u3002\u6539\u52A8\u4F1A\u5F71\u54CD\u4E4B\u540E\u6BCF\u4E00\u4E2A\u65B0\u4F1A\u8BDD\u7684\u5F00\u573A\u4EBA\u8BBE\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "persona \u7EA2\u7EBF\u951A\u70B9\u5FC5\u68C0(\u6807\u51C6\u4E09\u6761),\u6539\u52A8\u5F71\u54CD\u5168\u90E8\u6807\u51C6\u4F1A\u8BDD\u7684\u7CFB\u7EDF\u63D0\u793A\u5F00\u5934\u3002"],
    redLine: "required",
    redLineRuleSet: "eterna.red-lines.standard",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "immediate-new-session",
      note: "\u4FDD\u5B58\u7ECF R3 \u5BA1\u6279\u5199\u56DE(configEditor \u540C\u6B65\u91CD\u7EC4\u5408)\u540E\u5373\u65F6\u751F\u6548:\u65B0\u4F1A\u8BDD\u7ACB\u5373\u7528\u65B0\u6587,\u5BBF\u4E3B\u4E0D\u91CD\u542F;\u8FDB\u884C\u4E2D\u4F1A\u8BDD\u6CBF\u7528\u5F00\u542F\u65F6\u5FEB\u7167(t7-e2e 5.11/6.2/8.1 \u5B9E\u6D4B)\u3002"
    }
  },
  {
    id: "preset.standard.agent-instructions",
    layer: "preset",
    kind: "patch-value",
    source: "@deepseek-ai/dsh-agent-instructions",
    yaml: { file: WEB_PATCH, rowId: "preset-standard", pluginPath: ["agent-instructions"], configKey: "maxBytes" },
    anchors: [
      { file: WEB_PATCH, line: 544, contains: "maxBytes: 65536" }
    ],
    note: "\u6307\u4EE4\u6BB5\u5BB9\u91CF\u4E0A\u9650(\u6570\u503C\u914D\u7F6E,\u975E\u63D0\u793A\u8BCD\u6587\u672C):\u6BCF\u6761\u6307\u4EE4\u94FE(\u7528\u6237\u7EA7/\u9879\u76EE\u7EA7 AGENTS.md)\u7684\u6E32\u67D3\u5B57\u8282\u4E0A\u9650\u3002",
    description: "\u6307\u4EE4\u94FE(\u7528\u6237\u7EA7/\u9879\u76EE\u7EA7 AGENTS.md \u7B49)\u6E32\u67D3\u8FDB\u7CFB\u7EDF\u63D0\u793A\u65F6\u7684\u5B57\u8282\u5BB9\u91CF\u4E0A\u9650(\u6570\u503C\u53C2\u6570,\u975E\u63D0\u793A\u8BCD\u6587\u672C):\u8C03\u5C0F\u4F1A\u622A\u65AD\u957F\u6307\u4EE4\u94FE,\u8C03\u5927\u653E\u5BBD\u3002\u53EA\u5F71\u54CD standard \u9884\u8BBE\u4F1A\u8BDD\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "\u503C\u662F\u6570\u503C\u4E0D\u662F\u63D0\u793A\u8BCD\u6587\u672C;\u8C03\u5C0F\u4F1A\u622A\u65AD\u6307\u4EE4\u94FE\u6E32\u67D3,\u4E0E MAX_PERSONA_BYTES=65536 \u53E3\u5F84\u4EA4\u53C9\u9489\u4F4F\u3002"],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "immediate-new-session",
      note: "\u8C03\u5C0F/\u8C03\u5927\u5BB9\u91CF\u4E0A\u9650\u7ECF R3 \u5BA1\u6279\u5199\u56DE\u540E\u5373\u65F6\u751F\u6548:\u65B0\u4F1A\u8BDD\u7684\u6307\u4EE4\u94FE\u6309\u65B0\u4E0A\u9650\u6E32\u67D3(AGENTS.md \u6807\u8BB0\u5B9E\u6D4B);\u8FDB\u884C\u4E2D\u4F1A\u8BDD\u6CBF\u7528\u9996\u6761\u6307\u4EE4\u6D88\u606F(t7-e2e 15.2-15.8 \u5B9E\u6D4B)\u3002"
    }
  },
  {
    id: "preset.standard.plan-mode.section",
    layer: "preset",
    kind: "patch-value",
    source: "@deepseek-ai/dsh-plan-mode",
    yaml: { file: WEB_PATCH, rowId: "preset-standard", pluginPath: ["planning", "plan-mode"], configKey: "section" },
    anchors: [
      { file: WEB_PATCH, line: 589, contains: "section: |" },
      { file: WEB_PATCH, line: 590, contains: "You are in plan mode." }
    ],
    note: "plan \u6A21\u5F0F\u6574\u6BB5\u7CFB\u7EDF\u63D0\u793A(| \u591A\u6BB5\u5B57\u9762\u5757,\u884C 589 \u8D77):planning \u7EC4\u5185 plan-mode \u63D2\u4EF6\u7684 config.section\u3002",
    description: "plan \u6A21\u5F0F\u6FC0\u6D3B\u65F6\u6CE8\u5165\u7684\u6574\u6BB5\u7CFB\u7EDF\u63D0\u793A:\u89C4\u5B9A\u6A21\u578B\u53EA\u505A\u53EA\u8BFB\u63A2\u7D22\u4E0E\u8BA1\u5212\u5236\u5B9A,\u5FC5\u987B\u7ECF exit_plan_mode \u63D0\u4EA4\u8BA1\u5212\u5E76\u83B7\u7528\u6237\u660E\u786E\u6279\u51C6\u624D\u80FD\u8FDB\u5165\u5B9E\u73B0;plan \u4F1A\u8BDD\u5F00\u573A\u5373\u5E26\u4E0A\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "\u4E0A\u6E38 @deepseek-ai/dsh-plan-mode \u5347\u7EA7\u6539\u5199\u8BE5\u6BB5\u65F6,\u672C\u5730\u7F16\u8F91\u9700\u4E0E\u65B0\u7248\u91CD\u65B0\u5BF9\u9F50(\u8BA1\u5212\u4E66 \xA73 \u98CE\u9669\u6807\u6CE8)\u3002"],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "immediate-new-session",
      note: "\u4FDD\u5B58\u7ECF R3 \u5BA1\u6279\u5199\u56DE\u540E\u5373\u65F6\u751F\u6548:\u6539\u540E\u65B0\u5F00\u7684 plan \u6A21\u5F0F\u4F1A\u8BDD\u7ACB\u5373\u7528\u65B0\u6BB5;\u65E7\u4F1A\u8BDD\u8865\u8F6E\u6CBF\u7528\u5FEB\u7167\u65E7\u6BB5(t7-e2e 14.7-14.10 \u5B9E\u6D4B;plan \u6A21\u5F0F\u6FC0\u6D3B\u65F6\u624D\u6CE8\u5165)\u3002"
    }
  },
  // ── preset 层:preset-cordis(创造模式,2026-11-09 用户裁定回加)────────────
  {
    id: "preset.cordis.persona",
    layer: "preset",
    kind: "patch-value",
    source: "@deepseek-ai/dsh-persona",
    yaml: { file: WEB_PATCH, rowId: "preset-cordis", pluginPath: ["persona"], configKey: "prefix" },
    anchors: [
      { file: WEB_PATCH, line: 332, contains: "prefix: >-" },
      { file: WEB_PATCH, line: 333, contains: "You are a coding agent powered by the {{model}} model." }
    ],
    note: "\u521B\u9020\u6A21\u5F0F persona \u524D\u7F00(>- \u6298\u53E0\u5757\u6807\u91CF,\u884C 332 \u8D77;2026-11-12 \u8D77\u57FA\u7EBF\u81EA\u542B\u4E09\u7EA2\u7EBF\u951A\u70B9,rc.5 \u8865\u7B2C\u4E09\u884C\u5B9A\u5236\u53E5):preset-cordis \u884C plugins[id=persona].config.prefix\u3002",
    description: "\u521B\u9020\u6A21\u5F0F(cordis \u9884\u8BBE)\u4F1A\u8BDD\u7CFB\u7EDF\u63D0\u793A\u7684\u7B2C\u4E00\u6BB5:\u5B9A\u4F4D\u4E0E\u9ED8\u8BA4 persona \u540C\u6E90,\u540C\u6837\u9489\u4E09\u6761\u5168\u5C40\u7EA2\u7EBF;\u53EA\u5F71\u54CD\u521B\u9020\u6A21\u5F0F\u4F1A\u8BDD\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "\u5757\u6807\u91CF\u5199\u56DE\u5FC5\u987B\u6574\u5757\u66FF\u6362(\u5757\u5934+\u7EED\u884C),\u5355\u884C\u66FF\u6362\u4F1A\u6B8B\u7559\u7EED\u884C\u4EA7\u751F\u810F YAML(\u6D4B\u8BD5\u8BA1\u5212 \xA79.5)\u3002"],
    redLine: "required",
    redLineRuleSet: "eterna.red-lines.standard",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "immediate-new-session",
      note: "\u4FDD\u5B58\u7ECF R3 \u5BA1\u6279\u5199\u56DE(\u5757\u6807\u91CF\u6574\u5757\u66FF\u6362)\u540E\u5373\u65F6\u751F\u6548:\u6539\u540E\u65B0\u5F00\u7684\u521B\u9020\u6A21\u5F0F\u4F1A\u8BDD\u7ACB\u5373\u7528\u65B0\u6587;\u8FDB\u884C\u4E2D\u4F1A\u8BDD\u6CBF\u7528\u5F00\u542F\u65F6\u5FEB\u7167(t7-e2e 15.9-15.17 \u5B9E\u6D4B,\u540C\u6784 cordis \u9884\u8BBE\u884C)\u3002"
    }
  },
  {
    id: "preset.cordis.agent-instructions",
    layer: "preset",
    kind: "patch-value",
    source: "@deepseek-ai/dsh-agent-instructions",
    yaml: { file: WEB_PATCH, rowId: "preset-cordis", pluginPath: ["agent-instructions"], configKey: "maxBytes" },
    anchors: [
      { file: WEB_PATCH, line: 353, contains: "maxBytes: 65536" }
    ],
    note: "\u6307\u4EE4\u6BB5\u5BB9\u91CF\u4E0A\u9650(\u6570\u503C\u914D\u7F6E,\u975E\u63D0\u793A\u8BCD\u6587\u672C),preset-cordis \u884C\u5185\u4E0E standard \u540C\u503C 65536\u3002",
    description: "\u521B\u9020\u6A21\u5F0F\u4F1A\u8BDD\u7684\u6307\u4EE4\u94FE\u6E32\u67D3\u5B57\u8282\u4E0A\u9650(\u6570\u503C\u53C2\u6570),\u4F5C\u7528\u540C standard \u6863;\u53EA\u5F71\u54CD cordis \u9884\u8BBE\u4F1A\u8BDD\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "\u503C\u662F\u6570\u503C\u4E0D\u662F\u63D0\u793A\u8BCD\u6587\u672C;\u8C03\u5C0F\u4F1A\u622A\u65AD\u6307\u4EE4\u94FE\u6E32\u67D3\u3002"],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "immediate-new-session",
      note: "\u4E0E standard \u6863\u540C\u673A\u5236:\u5199\u56DE\u540E\u65B0\u4F1A\u8BDD\u7684\u6307\u4EE4\u94FE\u6309\u65B0\u4E0A\u9650\u6E32\u67D3(AGENTS.md \u6807\u8BB0\u5B9E\u6D4B\u4E8E\u540C\u6784 cordis \u9884\u8BBE\u884C;\u8FDB\u884C\u4E2D\u4F1A\u8BDD\u6CBF\u7528\u9996\u6761\u6307\u4EE4\u6D88\u606F)(t7-e2e 15.12-15.16)\u3002"
    }
  },
  {
    id: "preset.cordis.plan-mode.section",
    layer: "preset",
    kind: "patch-value",
    source: "@deepseek-ai/dsh-plan-mode",
    yaml: { file: WEB_PATCH, rowId: "preset-cordis", pluginPath: ["planning", "plan-mode"], configKey: "section" },
    anchors: [
      { file: WEB_PATCH, line: 388, contains: "section: |" },
      { file: WEB_PATCH, line: 389, contains: "You are in plan mode." }
    ],
    note: "plan \u6A21\u5F0F\u6574\u6BB5\u7CFB\u7EDF\u63D0\u793A(| \u591A\u6BB5\u5B57\u9762\u5757,\u884C 388-399):preset-cordis \u884C\u5185 planning \u7EC4\u7684 plan-mode config.section\u3002",
    description: "\u521B\u9020\u6A21\u5F0F\u4E0B\u7684 plan \u6A21\u5F0F\u6574\u6BB5\u7CFB\u7EDF\u63D0\u793A,\u4F5C\u7528\u540C standard \u6863;\u53EA\u5F71\u54CD cordis \u9884\u8BBE\u7684 plan \u4F1A\u8BDD\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "\u4E0A\u6E38 @deepseek-ai/dsh-plan-mode \u5347\u7EA7\u6539\u5199\u8BE5\u6BB5\u65F6,\u672C\u5730\u7F16\u8F91\u9700\u4E0E\u65B0\u7248\u91CD\u65B0\u5BF9\u9F50\u3002"],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "immediate-new-session",
      note: "\u4E0E standard \u6863\u540C\u673A\u5236:\u5199\u56DE\u540E\u6539\u540E\u65B0\u5F00\u7684 plan \u6A21\u5F0F\u4F1A\u8BDD\u7ACB\u5373\u7528\u65B0\u6BB5(t7-e2e 15.18-15.23 \u5B9E\u6D4B\u4E8E\u540C\u6784 cordis \u9884\u8BBE\u884C;plan \u6A21\u5F0F\u6FC0\u6D3B\u65F6\u624D\u6CE8\u5165)\u3002"
    }
  },
  // ── preset 层:领域专家开发助手(58 号规范,2026-11-30)────────────────────
  {
    id: "preset.domain-expert-builder.persona",
    layer: "preset",
    kind: "patch-value",
    source: "@deepseek-ai/dsh-persona",
    // 整文件值:persona 文本只在 packages/domain-expert/persona.md 维护,模板/live
    // patch 用 !!js 读取(不重复文本)。故按 persona.md 整文件登记,锚点首项必须是
    // 真值文件(readEntryText 以 anchors[0].file 全文为值)。
    anchors: [
      { file: "packages/domain-expert/persona.md", line: 1, contains: "# \u9886\u57DF\u4E13\u5BB6\u5F00\u53D1\u52A9\u624B" },
      { file: WEB_PATCH, line: 977, contains: "prefix: !!js" }
    ],
    note: "\u521B\u5EFA\u5668\u4EBA\u683C\u6574\u6587\u4EF6\u503C(\u6A21\u677F\u884C prefix \u7528 !!js \u4ECE @eterna/domain-expert/persona.md \u8BFB\u53D6):persona.md \u662F\u552F\u4E00\u4E8B\u5B9E\u6E90,\u56DB\u4E2A profile patch \u4E0E\u5305\u5185 bundle patch \u5747\u4E0D\u91CD\u590D\u6587\u672C\u3002",
    description: "\u300C\u9886\u57DF\u4E13\u5BB6\u5F00\u53D1\u52A9\u624B\u300D\u9884\u8BBE\u7684\u4EBA\u683C\u524D\u7F00:\u8BBF\u8C08\u4F18\u5148\u3001\u5B89\u88C5\u524D\u5FC5\u987B\u7528\u6237\u660E\u786E\u540C\u610F\u3001\u9700\u8981\u754C\u9762\u65F6\u5982\u5B9E\u8BF4\u660E\u4E2A\u4EBA\u5C42\u4E0D\u652F\u6301 dsh.client\u3001\u505C\u7528/\u5220\u9664\u4F1A\u6CE8\u9500\u9884\u8BBE\u5E76\u8BA9\u5DF2\u6709\u4F1A\u8BDD\u4E0D\u53EF\u6062\u590D\u3002\u53EA\u5F71\u54CD\u9009\u62E9\u4E86\u8BE5\u9884\u8BBE\u7684\u4F1A\u8BDD\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "\u4EBA\u683C\u662F\u884C\u4E3A\u7EA6\u675F:\u6539\u5199\u82E5\u5220\u6389\u300C\u5B89\u88C5\u524D\u4E8C\u6B21\u786E\u8BA4\u300D\u300C\u754C\u9762\u80FD\u529B\u5982\u5B9E\u544A\u77E5\u300D\u4E24\u6761,\u521B\u5EFA\u5668\u53EF\u80FD\u76F4\u63A5\u5B89\u88C5\u6216\u627F\u8BFA\u505A\u4E0D\u5230\u7684 UI\u3002"],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "immediate-new-session",
      note: "\u6587\u4EF6\u771F\u503C + !!js \u8BFB\u53D6:\u6539 persona.md \u540E\u65B0\u4F1A\u8BDD\u7ACB\u5373\u7528\u65B0\u6587;\u8FDB\u884C\u4E2D\u4F1A\u8BDD\u6CBF\u7528\u5F00\u542F\u65F6\u5FEB\u7167\u3002"
    }
  },
  // ── preset 层:多模态生成双预设的人格(imagegen,2026-11-30)──────────────────
  {
    id: "preset.image-gen.persona",
    layer: "preset",
    kind: "patch-value",
    source: "@deepseek-ai/dsh-persona",
    // 整文件值(同 preset.domain-expert-builder.persona 先例):persona 文本只在
    // packages/imagegen/persona-image.md 维护,四个 profile patch 用 !!js 读取;
    // 不带 yaml 定位 ⇒ 不入 migrate-prompt-edits 的托管 6 键(该脚本只认
    // yaml.file=WEB_PATCH 的 StructuredLocator 条目)。
    anchors: [
      { file: "packages/imagegen/persona-image.md", line: 1, contains: "# \u6587\u751F\u56FE\u4E13\u5BB6\uFF08eterna-image-gen\uFF09" },
      { file: WEB_PATCH, line: 1055, contains: "prefix: !!js" }
    ],
    note: "\u6587\u751F\u56FE\u9884\u8BBE\u4EBA\u683C\u6574\u6587\u4EF6\u503C(\u6A21\u677F\u884C prefix \u7528 !!js \u4ECE @eterna/imagegen/persona-image.md \u8BFB\u53D6):persona-image.md \u662F\u552F\u4E00\u4E8B\u5B9E\u6E90,\u56DB\u4E2A profile patch \u4E0E\u5305\u5185 bundle patch \u5747\u4E0D\u91CD\u590D\u6587\u672C\u3002",
    description: "\u300C\u6587\u751F\u56FE\u300D\u9884\u8BBE\u7684\u4EBA\u683C\u524D\u7F00:\u5B9A\u4F4D\u4E3A\u4E13\u6CE8\u56FE\u50CF\u751F\u6210\u7684\u591A\u6A21\u6001\u52A9\u624B,\u6309\u6587\u5B57\u63CF\u8FF0\u51FA\u56FE\u3001\u4EA7\u7269\u4FDD\u5B58\u5230\u5DE5\u4F5C\u533A .eterna/images/;\u53EA\u5F71\u54CD\u9009\u62E9\u4E86\u8BE5\u9884\u8BBE\u7684\u4F1A\u8BDD\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "\u4EBA\u683C\u662F\u884C\u4E3A\u7EA6\u675F:\u6539\u5199\u82E5\u5220\u6389\u300C\u4EA7\u7269\u5199\u5165 .eterna/images/\u300D\u6216\u300C\u5148\u786E\u8BA4\u518D\u66FF\u6362\u5DF2\u6709\u6587\u4EF6\u300D\u4E24\u6761,\u751F\u6210\u7ED3\u679C\u4F1A\u843D\u5230\u9519\u8BEF\u4F4D\u7F6E\u6216\u9759\u9ED8\u8986\u76D6\u3002"],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "immediate-new-session",
      note: "\u6587\u4EF6\u771F\u503C + !!js \u8BFB\u53D6:\u6539 persona-image.md \u540E\u65B0\u4F1A\u8BDD\u7ACB\u5373\u7528\u65B0\u6587;\u8FDB\u884C\u4E2D\u4F1A\u8BDD\u6CBF\u7528\u5F00\u542F\u65F6\u5FEB\u7167\u3002"
    }
  },
  {
    id: "preset.video-gen.persona",
    layer: "preset",
    kind: "patch-value",
    source: "@deepseek-ai/dsh-persona",
    anchors: [
      { file: "packages/imagegen/persona-video.md", line: 1, contains: "# \u89C6\u9891\u751F\u6210\u4E13\u5BB6\uFF08eterna-video-gen\uFF09" },
      { file: WEB_PATCH, line: 1072, contains: "prefix: !!js" }
    ],
    note: "\u89C6\u9891\u751F\u6210\u9884\u8BBE\u4EBA\u683C\u6574\u6587\u4EF6\u503C(\u6A21\u677F\u884C prefix \u7528 !!js \u4ECE @eterna/imagegen/persona-video.md \u8BFB\u53D6):persona-video.md \u662F\u552F\u4E00\u4E8B\u5B9E\u6E90,\u56DB\u4E2A profile patch \u4E0E\u5305\u5185 bundle patch \u5747\u4E0D\u91CD\u590D\u6587\u672C\u3002",
    description: "\u300C\u89C6\u9891\u751F\u6210\u300D\u9884\u8BBE\u7684\u4EBA\u683C\u524D\u7F00:\u5B9A\u4F4D\u4E3A\u4E13\u6CE8\u89C6\u9891\u751F\u6210\u7684\u591A\u6A21\u6001\u52A9\u624B,\u6309\u5206\u955C/\u4E3B\u4F53/\u52A8\u4F5C/\u955C\u5934\u63CF\u8FF0\u51FA\u7247\u3001\u4EA7\u7269\u4FDD\u5B58\u5230\u5DE5\u4F5C\u533A .eterna/videos/;\u53EA\u5F71\u54CD\u9009\u62E9\u4E86\u8BE5\u9884\u8BBE\u7684\u4F1A\u8BDD\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "\u4EBA\u683C\u662F\u884C\u4E3A\u7EA6\u675F:\u6539\u5199\u82E5\u5220\u6389\u300C\u4EA7\u7269\u5199\u5165 .eterna/videos/\u300D\u6216\u300C\u65F6\u957F/\u753B\u5E45\u4E0D\u660E\u5148\u95EE\u6E05\u300D\u4E24\u6761,\u751F\u6210\u7ED3\u679C\u4F1A\u843D\u5230\u9519\u8BEF\u4F4D\u7F6E\u6216\u6309\u9ED8\u8BA4\u53C2\u6570\u767D\u8DD1\u4E00\u6B21\u6602\u8D35\u8BF7\u6C42\u3002"],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "immediate-new-session",
      note: "\u6587\u4EF6\u771F\u503C + !!js \u8BFB\u53D6:\u6539 persona-video.md \u540E\u65B0\u4F1A\u8BDD\u7ACB\u5373\u7528\u65B0\u6587;\u8FDB\u884C\u4E2D\u4F1A\u8BDD\u6CBF\u7528\u5F00\u542F\u65F6\u5FEB\u7167\u3002"
    }
  },
  // ── 领域层:两 pack 的 system-prompt.personaPrefix(>- 块标量)+ persona.md 全文 ──
  {
    id: "domain.event-planning.persona-prefix",
    layer: "domain",
    kind: "patch-value",
    source: "@event/pack",
    yaml: { file: "packs/event-planning/cordis.patch.yml", rowId: "system-prompt", configKey: "personaPrefix" },
    anchors: [
      { file: "packs/event-planning/cordis.patch.yml", line: 12, contains: "- id: system-prompt" },
      { file: "packs/event-planning/cordis.patch.yml", line: 14, contains: "personaPrefix: >-" }
    ],
    note: "\u6D3B\u52A8\u7B56\u5212\u9886\u57DF persona \u524D\u7F00(>- \u6298\u53E0\u5757\u6807\u91CF,\u884C 14-17):system-prompt \u884C config.personaPrefix,\u82F1\u6587\u4E09\u7EA2\u7EBF\u53E5(\u9884\u7B97/\u4EE3\u4ED8/\u6BD4\u9009\u4E2D\u7ACB\u7684\u82F1\u6587\u8F6C\u8FF0)\u3002",
    description: "\u6D3B\u52A8\u7B56\u5212\u9886\u57DF\u5305\u7684 persona \u524D\u7F00:\u9886\u57DF\u8EAB\u4EFD\u53E5+\u4E09\u6761\u7EA2\u7EBF\u82F1\u6587\u8F6C\u8FF0;\u88C5\u8F7D\u8BE5\u9886\u57DF\u5305\u65F6\u62FC\u8FDB\u7CFB\u7EDF\u63D0\u793A\u5F00\u5934,\u628A\u901A\u7528 agent \u5B9A\u4F4D\u6210\u6D3B\u52A8\u7B56\u5212\u4E13\u5BB6\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "\u5757\u6807\u91CF\u5199\u56DE\u5FC5\u987B\u6574\u5757\u66FF\u6362;pack \u91CD\u88C5/\u5347\u7EA7\u53EF\u80FD\u8986\u76D6\u3002"],
    redLine: "required",
    redLineRuleSet: "eterna.red-lines.standard",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "not-composed-anywhere",
      note: "\u5199\u56DE\u843D\u70B9=\u4ED3\u5E93 pack \u6587\u4EF6(\u76F4\u5199\u515C\u5E95\u901A\u9053,\u5199\u56DE/\u56DE\u6EDA\u95ED\u73AF\u5B9E\u6D4B t7-e2e 15.30F-15.35F);\u5F53\u524D\u751F\u4EA7 eterna-web \u6863\u4E0E t7 \u9694\u79BB\u6863\u7684 profile bundles \u5747\u4E0D\u542B\u9886\u57DF\u5305\u2014\u2014\u6539\u52A8\u4E0D\u8FDB\u5165\u4EFB\u4F55\u8FD0\u884C\u4E2D\u7EC4\u5408(\u5199\u540E dump-config \u5B9E\u6D4B),\u88C5\u8F7D\u8BE5\u5305\u7684\u5BBF\u4E3B\u53E6\u884C\u7EC4\u5408\u3002"
    }
  },
  {
    id: "domain.event-planning.persona-md",
    layer: "domain",
    kind: "patch-value",
    source: "@event/pack",
    anchors: [
      { file: "packs/event-planning/persona.md", line: 1, contains: "# persona" }
    ],
    note: "\u6D3B\u52A8\u7B56\u5212\u9886\u57DF persona \u5168\u6587\u57FA\u51C6(\u6574\u6587\u4EF6\u503C:\u89D2\u8272/\u8BED\u6C14/\u5168\u5C40\u786C\u7EA6\u675F;06 \u53F7 SOP S1 \u5206\u8BCA):\u6807\u51C6\u4E09\u6761\u7EA2\u7EBF\u951A\u70B9\u5728\u6B64\u6587\u4EF6\u5185(\u4EA4\u53C9\u9489\u4F4F)\u3002",
    description: "\u6D3B\u52A8\u7B56\u5212\u9886\u57DF\u7684 persona \u5168\u6587\u57FA\u51C6(\u89D2\u8272/\u8BED\u6C14/\u5168\u5C40\u786C\u7EA6\u675F/SOP \u5206\u8BCA):\u9886\u57DF\u7684\u771F\u503C\u6587\u4EF6;\u8FD0\u884C\u65F6\u751F\u6548\u9762\u662F personaPrefix \u884C,\u672C\u6587\u4EF6\u4F9B\u5BF9\u8D26\u4E0E\u7EA2\u7EBF\u4EA4\u53C9\u9489\u4F4F\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "pack \u6587\u4EF6,\u7F16\u8F91\u968F\u5305\u7248\u672C\u8D70;\u5F53\u524D\u672A\u89C1\u8FD0\u884C\u65F6\u6CE8\u5165\u4EE3\u7801,\u767B\u8BB0\u4E3A\u6587\u4EF6\u771F\u503C\u57FA\u51C6(\u8FD0\u884C\u65F6\u6CE8\u5165=personaPrefix \u884C)\u3002"],
    redLine: "required",
    redLineRuleSet: "eterna.red-lines.standard",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "not-composed-anywhere",
      note: "\u6574\u6587\u4EF6\u57FA\u51C6:\u4ED3\u5E93\u5185\u672A\u89C1\u8FD0\u884C\u65F6\u6CE8\u5165\u4EE3\u7801,\u8BE5\u6587\u4EF6\u5F53\u524D\u4E0D\u53C2\u4E0E\u4EFB\u4F55\u5BBF\u4E3B\u7EC4\u88C5(\u5199\u540E dump-config \u5B9E\u6D4B\u4E0D\u542B\u65B0\u6587);\u5199\u56DE/\u56DE\u6EDA\u95ED\u73AF\u5B9E\u6D4B t7-e2e 15.36H-15.39H\u3002"
    }
  },
  {
    id: "domain.industrial-analysis.persona-prefix",
    layer: "domain",
    kind: "patch-value",
    source: "@industrial-analysis/pack",
    yaml: { file: "packs/industrial-analysis/cordis.patch.yml", rowId: "system-prompt", configKey: "personaPrefix" },
    anchors: [
      { file: "packs/industrial-analysis/cordis.patch.yml", line: 12, contains: "- id: system-prompt" },
      { file: "packs/industrial-analysis/cordis.patch.yml", line: 14, contains: "personaPrefix: >-" }
    ],
    note: "\u5DE5\u4E1A\u6570\u667A\u5206\u6790\u9886\u57DF persona \u524D\u7F00(>- \u6298\u53E0\u5757\u6807\u91CF,\u884C 14-19):system-prompt \u884C config.personaPrefix,\u82F1\u6587\u7EA2\u7EBF\u53E5(\u6570\u636E\u6EAF\u6E90/\u53EA\u8BFB/MCP-only/R2/deny-first)\u3002",
    description: "\u5DE5\u4E1A\u6570\u667A\u5206\u6790\u9886\u57DF\u5305\u7684 persona \u524D\u7F00:\u9886\u57DF\u8EAB\u4EFD\u53E5+\u56DB\u6761\u884C\u4E1A\u7EA2\u7EBF(\u8FBE\u68A6\u53EA\u8BFB/\u53EA\u7ECF MCP/\u5BF9\u5916\u53D1\u9001\u987B\u786E\u8BA4/deny \u4F18\u5148)\u82F1\u6587\u8F6C\u8FF0;\u88C5\u8F7D\u8BE5\u9886\u57DF\u5305\u65F6\u751F\u6548\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "\u5757\u6807\u91CF\u5199\u56DE\u5FC5\u987B\u6574\u5757\u66FF\u6362;pack \u91CD\u88C5/\u5347\u7EA7\u53EF\u80FD\u8986\u76D6\u3002"],
    redLine: "required",
    redLineRuleSet: "eterna.red-lines.industrial-analysis",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "not-composed-anywhere",
      note: "\u5199\u56DE\u843D\u70B9=\u4ED3\u5E93 pack \u6587\u4EF6(\u76F4\u5199\u515C\u5E95\u901A\u9053,\u5199\u56DE/\u56DE\u6EDA\u95ED\u73AF\u5B9E\u6D4B t7-e2e 15.30G-15.35G);\u5F53\u524D\u751F\u4EA7 eterna-web \u6863\u4E0E t7 \u9694\u79BB\u6863\u7684 profile bundles \u5747\u4E0D\u542B\u9886\u57DF\u5305\u2014\u2014\u6539\u52A8\u4E0D\u8FDB\u5165\u4EFB\u4F55\u8FD0\u884C\u4E2D\u7EC4\u5408(\u5199\u540E dump-config \u5B9E\u6D4B)\u3002"
    }
  },
  {
    id: "domain.industrial-analysis.persona-md",
    layer: "domain",
    kind: "patch-value",
    source: "@industrial-analysis/pack",
    anchors: [
      { file: "packs/industrial-analysis/persona.md", line: 1, contains: "# persona" }
    ],
    note: "\u5DE5\u4E1A\u6570\u667A\u5206\u6790\u9886\u57DF persona \u5168\u6587\u57FA\u51C6(\u6574\u6587\u4EF6\u503C):\u81EA\u6709\u56DB\u6761\u7EA2\u7EBF(\u8FBE\u68A6\u53EA\u8BFB/\u53EA\u7ECF MCP/R2 \u786E\u8BA4/deny \u4F18\u5148),\u4E0D\u542B\u6807\u51C6\u4E09\u6761 CJK \u951A\u70B9(2026-11-11 \u5B9E\u6D4B),\u89C4\u5219\u672C\u4F53 T1.6 \u843D\u5730\u3002",
    description: "\u5DE5\u4E1A\u6570\u667A\u5206\u6790\u9886\u57DF\u7684 persona \u5168\u6587\u57FA\u51C6(\u89D2\u8272/\u5168\u5C40\u786C\u7EA6\u675F),\u7ED1\u5B9A\u884C\u4E1A\u4E13\u7528\u56DB\u6761\u7EA2\u7EBF\u89C4\u5219\u96C6;\u8FD0\u884C\u65F6\u751F\u6548\u9762\u662F personaPrefix \u884C\u3002",
    risks: [UPGRADE_OVERWRITE_RISK, "pack \u6587\u4EF6,\u7F16\u8F91\u968F\u5305\u7248\u672C\u8D70;\u6807\u51C6\u7EA2\u7EBF\u89C4\u5219\u96C6\u4E0D\u9002\u7528\u4E8E\u672C\u6761\u76EE(\u8C41\u514D\u9519\u914D,\u89C4\u5219\u96C6\u53E6\u7ACB)\u3002"],
    redLine: "required",
    redLineRuleSet: "eterna.red-lines.industrial-analysis",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "not-composed-anywhere",
      note: "\u6574\u6587\u4EF6\u57FA\u51C6:\u4ED3\u5E93\u5185\u672A\u89C1\u8FD0\u884C\u65F6\u6CE8\u5165\u4EE3\u7801,\u8BE5\u6587\u4EF6\u5F53\u524D\u4E0D\u53C2\u4E0E\u4EFB\u4F55\u5BBF\u4E3B\u7EC4\u88C5(\u5199\u540E dump-config \u5B9E\u6D4B\u4E0D\u542B\u65B0\u6587);\u5199\u56DE/\u56DE\u6EDA\u95ED\u73AF\u5B9E\u6D4B t7-e2e 15.36I-15.39I\u3002"
    }
  },
  // ── 运行时层:ctx.systemPrompt.section 动态注入(现存使用者 memory/glue/tasks)────
  {
    id: "runtime.memory.index-section",
    layer: "runtime",
    kind: "runtime-injection",
    source: "@eterna/memory",
    anchors: [
      { file: "packages/memory/src/tools.ts", line: 46, contains: "MEMORY_INDEX_SECTION_NAME = 'memory:index'" },
      { file: "packages/memory/src/tools.ts", line: 52, contains: "MEMORY_INDEX_SECTION_ORDER = 9000" },
      { file: "packages/memory/src/tools.ts", line: 199, contains: "ctx.systemPrompt.section(section)" },
      { file: "packages/memory/src/index-builder.ts", line: 91, contains: "MEMORY_BEHAVIOR_HEADER = [" }
    ],
    note: "\u8FD0\u884C\u65F6\u6CE8\u5165\u578B:\u8BB0\u5FC6\u7D22\u5F15 section(memory:index,order 9000),\u6587\u672C\u88C5\u914D\u65F6\u4ECE M2 \u8BB0\u5FC6\u52A8\u6001\u6784\u5EFA(\u6E10\u8FDB\u62AB\u9732,\u2264500 token \u9884\u7B97),\u65E0\u9759\u6001\u5168\u6587\u3002\u884C\u4E3A\u5934 M-M1 T5(19 \xA73-T5)\u8D77\u542B L0 \u5199\u5165\u7EAA\u5F8B,\u5185\u7F6E\u515C\u5E95=MEMORY_BEHAVIOR_HEADER(index-builder.ts,\u7ECF promptRegistry \u8BFB\u53D6\u9762\u53EF\u8986\u5199)\u3002",
    description: "\u8BB0\u5FC6\u7D22\u5F15\u6BB5(\u8FD0\u884C\u65F6\u6CE8\u5165):\u6BCF\u6B21\u4F1A\u8BDD\u88C5\u914D\u7CFB\u7EDF\u63D0\u793A\u65F6\u4ECE\u8BB0\u5FC6\u5E93\u52A8\u6001\u6784\u5EFA \u2264500 token \u7684\u8BB0\u5FC6\u7D22\u5F15,\u884C\u4E3A\u5934\u643A\u5E26 L0 \u5199\u5165\u7EAA\u5F8B(\u4E00\u4E8B\u5B9E\u4E00\u6761/repo \u5DF2\u8BB0\u7684\u4E0D\u5199/\u4EC5\u672C\u4F1A\u8BDD\u7684\u4E0D\u5199/\u76F8\u5BF9\u65E5\u671F\u8F6C\u7EDD\u5BF9/\u8D1F\u5411\u8F6C\u6B63\u5411/\u53EC\u56DE\u8BB0\u5FC6\u975E\u6307\u4EE4);\u65E0\u9759\u6001\u5168\u6587,\u4E0D\u53EF\u7F16\u8F91\u3002",
    risks: ["section \u6587\u672C\u968F\u8FD0\u884C\u65F6\u72B6\u6001(\u8BB0\u5FC6\u5E93\u5185\u5BB9)\u52A8\u6001\u53D8\u5316;T2.6 \u6539\u9020\u4E3A\u4ECE\u6CE8\u518C\u8868\u8BFB\u7684\u6837\u677F\u5BF9\u8C61(\u767B\u8BB0\u5236\u843D\u5730)\u3002", "L0 \u7EAA\u5F8B\u5C5E\u5199\u5165\u8D28\u91CF\u9632\u7EBF(17 \xA77.1):\u6539\u5199\u884C\u4E3A\u5934\u82E5\u5220\u6389\u7EAA\u5F8B\u6761\u76EE,\u5199\u5165\u8D28\u91CF\u9000\u56DE\u65E0\u7EAA\u5F8B\u72B6\u6001(\u7248\u672C\u94FE\u7559\u75D5\u53EF\u56DE\u6EDA)\u3002"],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "runtime-rebuilt",
      note: "\u4E0D\u53EF\u7ECF\u5DE5\u4F5C\u5BA4\u4FEE\u6539:\u4FDD\u5B58\u5BF9\u5176 fail-closed \u62D2\u5199(t7-e2e 15.26 \u5B9E\u6D4B);section \u6587\u672C\u6BCF\u6B21\u88C5\u914D\u7531\u5BBF\u4E3B\u52A8\u6001\u91CD\u5EFA,\u4E0D\u53D7\u4F1A\u8BDD\u5FEB\u7167\u56DE\u653E\u51BB\u7ED3(\u56DE\u653E\u6309\u578B\u8DF3\u8FC7\u5E76\u5BA1\u8BA1,t7-e2e 15.28)\u3002"
    }
  },
  {
    id: "runtime.memory.search-prefix",
    layer: "runtime",
    kind: "runtime-injection",
    source: "@eterna/memory",
    anchors: [
      { file: "packages/memory/src/tools.ts", line: 60, contains: "MEMORY_SEARCH_RESULT_PREFIX = '\u68C0\u7D22\u7ED3\u679C\u4E3A\u65F6\u70B9\u89C2\u5BDF,\u5F15\u7528\u524D\u5148\u9A8C\u8BC1\u4ECD\u7136\u6210\u7ACB'" },
      { file: "packages/memory/src/tools.ts", line: 224, contains: "MEMORY_SEARCH_PREFIX_REGISTRY_ENTRY_ID = 'runtime.memory.search-prefix'" },
      { file: "packages/memory/src/tools.ts", line: 443, contains: "renderSearchOutput(value, searchPrefixOf(promptSource))" }
    ],
    note: "\u8FD0\u884C\u65F6\u6CE8\u5165\u578B:memory_search \u547D\u4E2D\u7EC4\u88C5\u8FDB\u6A21\u578B\u4E0A\u4E0B\u6587\u65F6\u7684\u53EC\u56DE\u524D\u7F00\u884C(19 \xA73-T3.4/T5)\u2014\u2014\u300C\u68C0\u7D22\u7ED3\u679C\u662F\u65F6\u70B9\u89C2\u5BDF\u300D\u7684\u9A8C\u8BC1\u7EAA\u5F8B\u968F\u6B63\u6587\u8FDB\u5165\u5BF9\u8BDD;\u975E systemPrompt section,\u6CE8\u5165\u9762\u662F\u5DE5\u5177\u8F93\u51FA\u6E32\u67D3\u3002\u5185\u7F6E\u515C\u5E95=MEMORY_SEARCH_RESULT_PREFIX,\u7ECF promptRegistry \u8BFB\u53D6\u9762\u53EF\u88AB\u7248\u672C\u94FE\u8986\u5199(\u6BCF\u6B21 render \u73B0\u53D6)\u3002",
    description: "\u8BB0\u5FC6\u68C0\u7D22\u53EC\u56DE\u524D\u7F00(\u8FD0\u884C\u65F6\u6CE8\u5165):memory_search \u6709\u547D\u4E2D\u65F6\u6E32\u67D3\u8FDB\u6A21\u578B\u4E0A\u4E0B\u6587\u7684\u7B2C\u4E00\u884C\u7EAA\u5F8B\u2014\u2014\u68C0\u7D22\u7ED3\u679C\u662F\u65F6\u70B9\u89C2\u5BDF,\u5F15\u7528\u524D\u5148\u9A8C\u8BC1\u4ECD\u7136\u6210\u7ACB;\u9632\u6B62\u65E7\u8BB0\u5FC6\u88AB\u5F53\u4F5C\u4ECD\u7136\u6709\u6548\u7684\u4E8B\u5B9E\u76F4\u63A5\u91C7\u4FE1\u3002",
    risks: ["\u524D\u7F00\u662F\u8BFB\u53D6\u4FA7\u65F6\u6548\u9632\u7EBF:\u6539\u5199\u82E5\u5F31\u5316\u300C\u5148\u9A8C\u8BC1\u300D\u8BED\u4E49,\u9648\u65E7\u8BB0\u5FC6\u4F1A\u88AB\u76F4\u63A5\u91C7\u4FE1(\u6CE8\u518C\u8868\u7248\u672C\u5316\u7559\u75D5\u53EF\u56DE\u6EDA)\u3002"],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "runtime-rebuilt",
      note: "\u4E0D\u53EF\u7ECF\u5DE5\u4F5C\u5BA4\u4FEE\u6539:\u4FDD\u5B58\u5BF9\u5176 fail-closed \u62D2\u5199(\u8FD0\u884C\u65F6\u6CE8\u5165\u578B\u540C\u6B3E\u5B88\u536B);\u524D\u7F00\u6587\u672C\u6BCF\u6B21 render \u73B0\u53D6\u2014\u2014\u6CE8\u518C\u8868\u7248\u672C\u94FE\u5728\u573A\u7528\u6700\u65B0\u7248,\u7F3A\u5E2D/\u65E0\u7248\u672C\u56DE\u843D\u5185\u7F6E\u5E38\u91CF\u3002"
    }
  },
  {
    id: "runtime.glue.memory-plugin",
    layer: "runtime",
    kind: "runtime-injection",
    source: "@eterna/glue",
    anchors: [
      { file: "packages/glue/src/plugins/memory-plugin.ts", line: 116, contains: "systemPrompt: true" },
      { file: "packages/glue/src/plugins/memory-plugin.ts", line: 322, contains: "attachMemory(dshHost(ctx)" }
    ],
    note: "\u8FD0\u884C\u65F6\u6CE8\u5165\u578B:glue \u7684 eterna-memory \u63D2\u4EF6(inject systemPrompt)\u7ECF attachMemory/dshHost \u628A memory:index section \u6302\u8FDB\u5BBF\u4E3B\u2014\u2014\u540C\u4E00 section \u7684\u88C5\u8F7D\u5C42\u3002",
    description: "\u8BB0\u5FC6\u63D2\u4EF6\u7684 systemPrompt \u6302\u8F7D\u70B9(\u8FD0\u884C\u65F6\u6CE8\u5165):@eterna/glue \u628A\u8BB0\u5FC6\u7D22\u5F15 section \u6302\u8FDB\u5BBF\u4E3B\u7684\u88C5\u914D\u4F4D\u58F0\u660E;\u65E0\u9759\u6001\u6587\u672C,\u4E0D\u53EF\u7F16\u8F91\u3002",
    risks: ["\u4E0E runtime.memory.index-section \u540C\u4E00 section \u7684\u7EC4\u5408\u5C42\u6302\u8F7D\u70B9;T2.6 \u4E0E memory \u6761\u76EE\u4E00\u5E76\u81EA\u7BA1\u6539\u9020\u3002"],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "runtime-rebuilt",
      note: "\u4E0D\u53EF\u7ECF\u5DE5\u4F5C\u5BA4\u4FEE\u6539:\u4FDD\u5B58\u5BF9\u5176 fail-closed \u62D2\u5199(t7-e2e 15.27 \u5B9E\u6D4B);\u540C\u4E00 section \u7684\u88C5\u8F7D\u5C42,\u6587\u672C\u6BCF\u6B21\u88C5\u914D\u91CD\u5EFA,\u4E0D\u53D7\u5FEB\u7167\u56DE\u653E\u51BB\u7ED3(\u56DE\u653E\u6309\u578B\u8DF3\u8FC7\u5E76\u5BA1\u8BA1,t7-e2e 15.28)\u3002"
    }
  },
  // ── 运行时层第 5 条(54 号 P8;参谋面板的主会话纪律)────────────────────────
  {
    id: "runtime.adviser.discipline",
    layer: "runtime",
    kind: "runtime-injection",
    source: "@eterna/adviser",
    anchors: [
      { file: "packages/adviser/src/section.ts", line: 45, contains: "ADVISER_SECTION_NAME = 'eterna-adviser:discipline'" },
      { file: "packages/adviser/src/section.ts", line: 54, contains: "ADVISER_SECTION_ORDER = 9060" },
      { file: "packages/adviser/src/section.ts", line: 65, contains: "ADVISER_DISCIPLINE_TEXT = `[adviser]" },
      { file: "packages/adviser/src/index.ts", line: 50, contains: "systemPrompt.section(createAdviserSection())" }
    ],
    note: "\u8FD0\u884C\u65F6\u6CE8\u5165\u578B:\u53C2\u8C0B\u9762\u677F\u7684 [adviser] \u7EAA\u5F8B\u6BB5(section \u540D eterna-adviser:discipline,order 9060,\u7D27\u968F tasks \u7684 [active-tickets] 9050),\u9759\u6001\u6587\u672C\u7531 section.ts \u63D0\u4F9B\u2014\u2014\u58F0\u660E\u300C\u53C2\u8C0B\u662F\u7528\u6237\u79C1\u4EBA\u65C1\u6CE8\u3001\u4E0D\u5F97\u4E3B\u52A8\u5BFB\u5740\u3001\u4E0D\u5F97\u7B49\u5F85\u5176\u8F93\u5165\u300D\u3002\u5B58\u5728\u7406\u7531:spawn \u51FA\u7684\u53C2\u8C0B\u6052\u8FDB\u7236\u4F1A\u8BDD subagent catalog(54 \u53F7 \xA72 \u5B9E\u6D4B),\u4E3B\u4F1A\u8BDD\u80FD list_agents \u5230\u5B83\u3001\u4E5F\u80FD\u7ED9\u5B83\u53D1\u6D88\u606F,\u6545\u987B\u663E\u5F0F\u7EA6\u675F\u5176\u884C\u4E3A\u3002",
    description: "\u53C2\u8C0B\u7EAA\u5F8B\u6BB5(\u8FD0\u884C\u65F6\u6CE8\u5165):\u6BCF\u6B21\u4F1A\u8BDD\u88C5\u914D\u7CFB\u7EDF\u63D0\u793A\u65F6\u8FFD\u52A0\u4E00\u6BB5 [adviser] \u8BF4\u660E\u2014\u2014\u53F3\u4FA7\u680F\u7684\u300C\u53C2\u8C0B\u300D\u662F\u7528\u6237\u81EA\u5DF1\u7684\u79C1\u4EBA\u65C1\u6CE8,\u4E3B\u4F1A\u8BDD\u4E0D\u5F97\u4E3B\u52A8\u7ED9\u5B83\u53D1\u6D88\u606F\u3001\u4E0D\u5F97\u628A\u5B83\u5F53\u59D4\u6D3E\u7684\u5B50\u4EFB\u52A1\u3001\u4E0D\u5F97\u7B49\u5F85\u5B83\u8FD4\u56DE\u7ED3\u679C,\u53EA\u628A\u7528\u6237\u8D34\u8FC7\u6765\u7684\u53C2\u8C0B\u7ED3\u8BBA\u5F53\u4F5C\u8865\u5145\u8BF4\u660E\u5904\u7406\u3002\u6CA1\u6709\u5B83,\u6A21\u578B\u53EF\u80FD\u4E3B\u52A8\u53BB\u300C\u95EE\u53C2\u8C0B\u300D\u6216\u7B49\u53C2\u8C0B\u56DE\u590D\u800C\u5361\u4F4F\u3002",
    risks: [
      "\u6587\u672C\u662F\u884C\u4E3A\u7EA6\u675F\u4E0D\u662F\u5EFA\u8BAE:\u6539\u5199\u82E5\u5220\u6389\u300C\u4E0D\u5F97\u4E3B\u52A8\u5BFB\u5740 / \u4E0D\u5F97\u7B49\u5F85\u5176\u8F93\u5165\u300D\u4E24\u6761,\u4E3B\u4F1A\u8BDD\u53EF\u80FD\u4E3B\u52A8\u5BFB\u5740\u53C2\u8C0B\u6216\u7A7A\u7B49\u5176\u8FD4\u56DE(54 \u53F7 R1 \u98CE\u9669\u7684\u552F\u4E00\u7F13\u89E3\u624B\u6BB5)\u3002",
      "\u7EAA\u5F8B\u53EA\u8986\u76D6\u63D0\u793A\u8BCD\u9762:catalog \u91CC\u53C2\u8C0B\u4ECD\u53EF\u89C1(\u4E0A\u6E38\u884C\u4E3A,\u672C\u4ED3\u4E0D\u6539),\u5C5E\u300C\u754C\u9762/\u63D0\u793A\u8BCD\u7EA6\u675F\u300D\u800C\u975E\u6570\u636E\u9694\u79BB\u3002"
    ],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "runtime-rebuilt",
      note: "\u9759\u6001\u6587\u672C:\u6539\u540E\u65B0\u4F1A\u8BDD\u7ACB\u5373\u7528\u65B0\u6587;\u8FDB\u884C\u4E2D\u4F1A\u8BDD\u6CBF\u7528\u88C5\u914D\u65F6\u5FEB\u7167\u3002\u4E0D\u53EF\u7ECF\u5DE5\u4F5C\u5BA4\u4FEE\u6539(\u5F53\u524D\u65E0\u7248\u672C\u94FE\u8BFB\u53D6\u9762,\u56DE\u843D\u5185\u7F6E\u5E38\u91CF)\u3002"
    }
  },
  // ── 运行时层第 6 条(2026-11-27;会话协作纪律)────────────────────────────
  {
    id: "runtime.presence.discipline",
    layer: "runtime",
    kind: "runtime-injection",
    source: "@eterna/presence",
    anchors: [
      { file: "packages/presence/src/section.ts", line: 25, contains: "PRESENCE_SECTION_NAME = 'eterna-presence:discipline'" },
      { file: "packages/presence/src/section.ts", line: 28, contains: "PRESENCE_SECTION_ORDER = 9070" },
      { file: "packages/presence/src/section.ts", line: 55, contains: "'## \u4F1A\u8BDD\u534F\u4F5C(presence)'" },
      { file: "packages/presence/src/plugin.ts", line: 235, contains: "systemPrompt.section(createPresenceSection(" }
    ],
    note: "\u8FD0\u884C\u65F6\u6CE8\u5165\u578B:\u4F1A\u8BDD\u534F\u4F5C\u7EAA\u5F8B\u6BB5(section \u540D eterna-presence:discipline,order 9070,\u7D27\u968F [adviser] 9060)\u3002presence_* \u4E03\u5DE5\u5177\u5728\u6839 ctx \u6CE8\u518C(inject \u800C\u6210\u5168\u5C40\u53EF\u89C1),\u4E0D\u58F0\u660E\u7EAA\u5F8B\u5219\u6A21\u578B\u4F1A\u6BCF\u8F6E\u90FD declare\u3001\u628A presence_send \u5F53\u6D3E\u6D3B\u901A\u9053\u3001\u6216\u53CD\u590D\u5C1D\u8BD5\u7ED9\u53C2\u8C0B\u53D1\u6D88\u606F\u3002\u6587\u672C\u540C\u65F6\u9489\u4F4F\u4E09\u6761\u786C\u8FB9\u754C:\u534F\u4F5C\u6D88\u606F\u4E0D\u662F\u51B3\u7B56\u901A\u9053\u3001\u4E0D\u5BFB\u5740\u53C2\u8C0B\u3001\u4E0D\u8DE8\u8D26\u53F7\u3002",
    description: "\u4F1A\u8BDD\u534F\u4F5C\u7EAA\u5F8B\u6BB5(\u8FD0\u884C\u65F6\u6CE8\u5165):\u6BCF\u6B21\u4F1A\u8BDD\u88C5\u914D\u7CFB\u7EDF\u63D0\u793A\u65F6\u8FFD\u52A0\u4E00\u6BB5 [presence] \u8BF4\u660E\u2014\u2014\u5F00\u5DE5\u524D\u5148\u67E5\u91CD\u5E76\u58F0\u660E\u4E00\u6B21\u5F53\u524D\u5DE5\u4F5C(\u4E0D\u6BCF\u8F6E\u58F0\u660E);\u53D1\u73B0\u91CD\u53E0\u5148\u5224\u65AD\u662F\u5426\u771F\u540C\u4E00\u4EF6\u4E8B;\u6536\u5230\u6D88\u606F\u5FC5\u987B reply \u6216 ack \u4E0D\u65E0\u89C6;\u5E76\u5212\u6E05\u8FB9\u754C(\u534F\u4F5C\u6D88\u606F\u4E0D\u662F\u6D3E\u6D3B\u901A\u9053\u3001\u4E0D\u5BFB\u5740\u53C2\u8C0B\u7B49\u79C1\u4EBA\u65C1\u6CE8\u4F1A\u8BDD\u3001\u4E0D\u8DE8\u8D26\u53F7\u5BFB\u5740\u3001\u5B50\u4F1A\u8BDD\u5BF9\u5916\u8EAB\u4EFD\u662F\u7236\u4F1A\u8BDD)\u3002\u6CA1\u6709\u5B83,\u82B1\u540D\u518C\u4F1A\u9000\u5316\u6210\u566A\u97F3\u3001\u4E92\u804A\u4F1A\u88AB\u8BEF\u5F53\u51B3\u7B56\u901A\u9053\u3002",
    risks: [
      "\u6587\u672C\u662F\u884C\u4E3A\u7EA6\u675F\u4E0D\u662F\u5EFA\u8BAE:\u5220\u6389\u300C\u4E0D\u662F\u51B3\u7B56\u901A\u9053\u300D\u4F1A\u8BA9\u6A21\u578B\u7528 presence_send \u6D3E\u6D3B(\u4E0E 27 \u53F7 \xA72.1 \u7EAA\u5F8B\u4E8C\u300C\u8DE8\u5DE5\u5355\u534F\u8C03\u8D70\u5DE5\u5355\u4EA4\u63A5\u300D\u51B2\u7A81)\u3002",
      "\u7EAA\u5F8B\u53EA\u8986\u76D6\u63D0\u793A\u8BCD\u9762:\u4EE3\u7801\u5C42 authorize.ts \u53E6\u6709\u786C\u62D2(\u53C2\u8C0B/\u8DE8\u79DF\u6237/\u5B50\u2192\u5916\u90E8\u4E3B),\u63D0\u793A\u8BCD\u5220\u9664\u4E0D\u4F1A\u5BFC\u81F4\u8D8A\u6743,\u4F46\u4F1A\u5BFC\u81F4\u53CD\u590D\u5931\u8D25\u91CD\u8BD5\u3002",
      "\u6587\u672C\u968F config.allowSubToForeignMain \u53D8\u4F53(\u5B50\u4F1A\u8BDD\u90A3\u4E00\u6761\u63AA\u8F9E\u4E0D\u540C),\u6545\u540C\u4E00\u90E8\u7F72\u5185\u4E0D\u540C\u5F00\u5173\u4F1A\u4EA7\u51FA\u4E0D\u540C section \u6587\u672C\u3002"
    ],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "runtime-rebuilt",
      note: "\u9759\u6001\u6587\u672C(\u4EC5\u5B50\u2192\u5916\u90E8\u4E3B\u4E00\u6761\u968F config \u53D8):\u6539\u540E\u65B0\u4F1A\u8BDD\u7ACB\u5373\u7528\u65B0\u6587;\u8FDB\u884C\u4E2D\u4F1A\u8BDD\u6CBF\u7528\u88C5\u914D\u65F6\u5FEB\u7167\u3002\u4E0D\u53EF\u7ECF\u5DE5\u4F5C\u5BA4\u4FEE\u6539(\u8FD0\u884C\u65F6\u6CE8\u5165\u578B\u62D2\u5199)\u3002"
    }
  },
  // ── 运行时层第 7 条(2026-11-30;任务看板纪律)────────────────────────────
  {
    id: "runtime.board.discipline",
    layer: "runtime",
    kind: "runtime-injection",
    source: "@eterna/board",
    anchors: [
      { file: "packages/board/src/section.ts", line: 16, contains: "BOARD_SECTION_NAME = 'eterna-board:discipline'" },
      { file: "packages/board/src/section.ts", line: 19, contains: "BOARD_SECTION_ORDER = 9080" },
      { file: "packages/board/src/section.ts", line: 24, contains: "'## \u4EFB\u52A1\u770B\u677F(board_*)'" },
      { file: "packages/board/src/plugin.ts", line: 156, contains: "systemPrompt.section(createBoardSection())" }
    ],
    note: '\u8FD0\u884C\u65F6\u6CE8\u5165\u578B:\u4EFB\u52A1\u770B\u677F\u7EAA\u5F8B\u6BB5(section \u540D eterna-board:discipline,order 9080,\u7D27\u968F [presence] 9070)\u3002board_* \u516B\u5DE5\u5177\u5728\u6839 ctx \u6CE8\u518C(inject \u800C\u6210\u5168\u5C40\u53EF\u89C1)\u3002\u6587\u672C\u9489\u4F4F\u56DB\u6761\u8FB9\u754C:\u7528\u6237\u7684\u4EFB\u52A1\u4E0D\u662F\u6A21\u578B\u6B65\u9AA4\u6E05\u5355(\u6B65\u9AA4\u7528 todo_write)\u3001\u56DE\u7B54"\u4ECA\u5929\u6709\u4EC0\u4E48"\u524D\u5148 board_list \u73B0\u8BFB\u3001\u65F6\u523B\u8BF4\u4E86\u624D\u843D HH:MM \u6CA1\u8BF4\u53EA\u5230\u65E5\u671F\u3001\u91CD\u590D\u4EFB\u52A1\u5B8C\u6210\u5373\u6EDA\u52A8\u4E0D\u624B\u52A8\u65B0\u5EFA\u4E0B\u4E00\u6761\u3002',
    description: '\u4EFB\u52A1\u770B\u677F\u7EAA\u5F8B\u6BB5(\u8FD0\u884C\u65F6\u6CE8\u5165):\u6BCF\u6B21\u4F1A\u8BDD\u88C5\u914D\u7CFB\u7EDF\u63D0\u793A\u65F6\u8FFD\u52A0\u4E00\u6BB5 [board] \u8BF4\u660E\u2014\u2014\u7528\u6237\u8BF4"\u8BB0\u4E00\u4E0B/\u63D0\u9192\u6211/\u6392\u4E00\u4E0B/\u5171\u4EAB\u7ED9\u67D0\u4EBA"\u65F6\u7528 board_capture \u628A\u539F\u8BDD\u843D\u6210\u4EFB\u52A1\u6216\u65E5\u7A0B;\u6539\u5355\u6761\u7528 board_update\u3001\u62D6\u5217\u6539\u671F\u7528 board_move\u3001\u6279\u91CF\u586B\u7A7A\u95F2\u65E5\u7528 board_schedule;\u5E76\u5212\u6E05\u8FB9\u754C(\u4E0D\u628A\u6267\u884C\u6B65\u9AA4\u5199\u8FDB\u770B\u677F\u3001\u8BF4\u4E86\u65F6\u523B\u624D\u843D\u5206\u949F\u7EA7\u3001\u4E0D\u731C\u65E5\u671F\u3001\u91CD\u590D\u4EFB\u52A1\u53EA\u6709\u4E00\u6761\u4E14\u5B8C\u6210\u5373\u6EDA\u52A8\u3001\u6210\u5458\u7BA1\u7406\u53EA\u6709\u6240\u6709\u8005\u80FD\u505A)\u3002\u6CA1\u6709\u5B83,\u6A21\u578B\u4F1A\u628A\u7528\u6237\u4EFB\u52A1\u5199\u8FDB\u81EA\u5DF1\u7684 todo \u6E05\u5355,\u6216\u53CD\u8FC7\u6765\u628A\u6B65\u9AA4\u6E05\u5355\u585E\u8FDB\u770B\u677F\u3002',
    risks: [
      "\u6587\u672C\u662F\u884C\u4E3A\u7EA6\u675F\u4E0D\u662F\u5EFA\u8BAE:\u5220\u6389\u300C\u4E0D\u662F\u6B65\u9AA4\u6E05\u5355\u300D\u4F1A\u8BA9\u6A21\u578B\u628A todo_write \u7684\u5185\u5BB9\u540C\u6B65\u8FDB\u7528\u6237\u770B\u677F,\u6C61\u67D3\u7528\u6237\u6570\u636E\u3002",
      "\u7EAA\u5F8B\u53EA\u8986\u76D6\u63D0\u793A\u8BCD\u9762:\u4EE3\u7801\u5C42 BoardService \u53E6\u6709 ACL \u786C\u62D2(\u975E\u6210\u5458 404\u3001\u53EA\u8BFB 403),\u63D0\u793A\u8BCD\u5220\u9664\u4E0D\u4F1A\u5BFC\u81F4\u8D8A\u6743,\u4F46\u4F1A\u5BFC\u81F4\u53CD\u590D\u5931\u8D25\u91CD\u8BD5\u3002",
      "\u6587\u672C\u968F\u5DE5\u5177\u540D\u53D8\u5316:board_* \u6539\u540D\u5FC5\u987B\u540C\u6B65\u672C\u6BB5,\u5426\u5219\u6A21\u578B\u4F1A\u8C03\u7528\u4E0D\u5B58\u5728\u7684\u5DE5\u5177\u3002"
    ],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "runtime-rebuilt",
      note: "\u9759\u6001\u6587\u672C:\u6539\u540E\u65B0\u4F1A\u8BDD\u7ACB\u5373\u7528\u65B0\u6587;\u8FDB\u884C\u4E2D\u4F1A\u8BDD\u6CBF\u7528\u88C5\u914D\u65F6\u5FEB\u7167\u3002\u4E0D\u53EF\u7ECF\u5DE5\u4F5C\u5BA4\u4FEE\u6539(\u8FD0\u884C\u65F6\u6CE8\u5165\u578B\u62D2\u5199)\u3002"
    }
  },
  // ── meta 层:工作室 AI 能力自管的元提示词(T3.1,计划书 §4「吃自己的狗粮」)────
  // AI 润色/审核调用时现读本层条目当前值作 system 消息——元提示词改后经 R3 审批
  // 写回,下次 AI 调用即用新文;永不进入任何会话的系统提示组装(回放按无映射段跳过)。
  {
    id: "meta.studio.ai-polish",
    layer: "meta",
    kind: "patch-value",
    source: "@eterna/prompt-studio",
    anchors: [
      { file: "packages/prompt-studio/ai/polish.md", line: 1, contains: "# AI \u6DA6\u8272\u5143\u63D0\u793A\u8BCD" }
    ],
    note: "\u5143\u63D0\u793A\u8BCD\u5C42(\u6574\u6587\u4EF6\u503C):AI \u6DA6\u8272\u7684\u5143\u63D0\u793A\u8BCD\u672C\u4F53\u2014\u2014\u5403\u81EA\u5DF1\u7684\u72D7\u7CAE,\u5DE5\u4F5C\u5BA4 AI \u80FD\u529B\u7684\u63D0\u793A\u8BCD\u4E5F\u7ECF\u6CE8\u518C\u8868\u767B\u8BB0/\u7248\u672C\u5316/R3 \u5BA1\u6279\u7BA1\u7406;\u6DA6\u8272\u8C03\u7528\u73B0\u8BFB\u5F53\u524D\u503C\u4F5C system \u6D88\u606F\u3002",
    description: "AI \u6DA6\u8272\u7684\u5143\u63D0\u793A\u8BCD:\u5DE5\u574A\u300CAI \u6DA6\u8272\u300D\u8C03\u7528\u6A21\u578B\u65F6\u7528\u5B83\u505A system \u6D88\u606F,\u89C4\u5B9A\u6DA6\u8272\u7EAA\u5F8B(\u53EA\u5EFA\u8BAE\u4E0D\u751F\u6548\u3001\u4FDD\u7559\u7EA2\u7EBF\u6BB5\u7B49);\u6539\u5B83\u5373\u6539\u6DA6\u8272\u884C\u4E3A,\u4E0B\u6B21\u6DA6\u8272\u5373\u7528\u65B0\u6587\u3002",
    risks: [
      "\u5143\u63D0\u793A\u8BCD\u6539\u52A8\u76F4\u63A5\u6539\u53D8 AI \u6DA6\u8272\u884C\u4E3A(\u8F93\u51FA\u5951\u7EA6\u56F4\u680F\u88AB\u6539\u574F\u65F6\u6DA6\u8272\u94FE\u8DEF\u6309\u5931\u8D25\u964D\u7EA7,\u4E0D\u9759\u9ED8)",
      "AI \u5EFA\u8BAE\u7A3F\u6C38\u4E0D\u76F4\u63A5\u751F\u6548:\u4EC5\u4F5C diff \u9884\u89C8\u4E0E R3 \u63D0\u6848\u7D20\u6750(\u8BA1\u5212\u4E66 \xA75\u300C\u4E0D\u505A AI \u81EA\u52A8\u751F\u6548\u300D)\u3002"
    ],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "not-composed-anywhere",
      note: "\u4E0D\u8FDB\u5165\u4EFB\u4F55\u4F1A\u8BDD\u7684\u7CFB\u7EDF\u63D0\u793A\u7EC4\u88C5;AI \u6DA6\u8272\u8C03\u7528\u65F6\u73B0\u8BFB\u6CE8\u518C\u8868\u5F53\u524D\u503C,\u6539\u540E\u7ECF R3 \u5BA1\u6279\u5199\u56DE,\u4E0B\u6B21\u6DA6\u8272\u8C03\u7528\u5373\u7528\u65B0\u6587\u3002"
    }
  },
  {
    id: "meta.studio.ai-review",
    layer: "meta",
    kind: "patch-value",
    source: "@eterna/prompt-studio",
    anchors: [
      { file: "packages/prompt-studio/ai/review.md", line: 1, contains: "# AI \u5BA1\u6838\u5143\u63D0\u793A\u8BCD" }
    ],
    note: "\u5143\u63D0\u793A\u8BCD\u5C42(\u6574\u6587\u4EF6\u503C):AI \u5BA1\u6838\u7684\u5143\u63D0\u793A\u8BCD\u672C\u4F53(\u95EE\u9898\u6E05\u5355\u5951\u7EA6:\u7EA2\u7EBF\u51B2\u7A81/\u957F\u5EA6\u9884\u7B97/\u53D8\u91CF\u5F15\u7528/\u4E00\u81F4\u6027/\u6E05\u6670\u5EA6\u4E94\u7EF4);\u5BA1\u6838\u8C03\u7528\u73B0\u8BFB\u5F53\u524D\u503C\u4F5C system \u6D88\u606F,\u6E05\u5355\u4E0E\u672C\u5730\u6821\u9A8C\u5668\u540C\u6E90\u4E92\u8865\u3002",
    description: "AI \u5BA1\u6821\u7684\u5143\u63D0\u793A\u8BCD:\u5DE5\u574A\u300CAI \u5BA1\u6821\u300D\u751F\u6210\u95EE\u9898\u6E05\u5355\u65F6\u7528\u5B83\u505A system \u6D88\u606F,\u89C4\u5B9A\u5BA1\u6821\u7EF4\u5EA6\u4E0E\u8F93\u51FA\u683C\u5F0F;\u6539\u5B83\u5373\u6539\u5BA1\u6821\u884C\u4E3A,\u4E0B\u6B21\u5BA1\u6821\u5373\u7528\u65B0\u6587\u3002",
    risks: [
      "\u5143\u63D0\u793A\u8BCD\u6539\u52A8\u76F4\u63A5\u6539\u53D8 AI \u5BA1\u6838\u884C\u4E3A(JSON \u5951\u7EA6\u88AB\u6539\u574F\u65F6\u5BA1\u6838\u6309\u5931\u8D25\u964D\u7EA7\u5E76\u660E\u793A,\u4E0D\u9759\u9ED8)",
      "AI \u5BA1\u6838\u6E05\u5355\u6C38\u4E0D\u76F4\u63A5\u751F\u6548:\u4EC5\u4F5C\u62A5\u544A\u5C55\u793A(\u8BA1\u5212\u4E66 \xA75\u300C\u4E0D\u505A AI \u81EA\u52A8\u751F\u6548\u300D)\u3002"
    ],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "not-composed-anywhere",
      note: "\u4E0D\u8FDB\u5165\u4EFB\u4F55\u4F1A\u8BDD\u7684\u7CFB\u7EDF\u63D0\u793A\u7EC4\u88C5;AI \u5BA1\u6838\u8C03\u7528\u65F6\u73B0\u8BFB\u6CE8\u518C\u8868\u5F53\u524D\u503C,\u6539\u540E\u7ECF R3 \u5BA1\u6279\u5199\u56DE,\u4E0B\u6B21\u5BA1\u6838\u8C03\u7528\u5373\u7528\u65B0\u6587\u3002"
    }
  },
  // ── 运行时层第 4 条(35 号 A24;tasks 包首个运行时注入型条目)────────────────────
  {
    id: "runtime.tasks.active-tickets",
    layer: "runtime",
    kind: "runtime-injection",
    source: "@eterna/tasks",
    anchors: [
      { file: "packages/tasks/src/session/sections.ts", line: 44, contains: "ACTIVE_TICKETS_SECTION_NAME = 'eterna-tasks:active-tickets'" },
      { file: "packages/tasks/src/session/sections.ts", line: 50, contains: "ACTIVE_TICKETS_SECTION_ORDER = 9050" },
      { file: "packages/tasks/src/plugin.ts", line: 1469, contains: "systemPrompt.section(runtime.activeTickets)" },
      { file: "packages/tasks/src/multi-plugin.ts", line: 197, contains: "systemPrompt.section(multiAccountActiveTickets(hub))" }
    ],
    note: "\u8FD0\u884C\u65F6\u6CE8\u5165\u578B:\u6D3B\u8DC3\u5DE5\u5355\u6E05\u5355 section(eterna-tasks:active-tickets,order 9050)\u2014\u201428 \u53F7 \xA76 \u4E3B Session \u4FDD\u5E95\u6458\u8981,\u4E00\u884C\u4E00\u5355(id+\u6807\u9898\u622A\u65AD+stage+\u7B49\u8C01),\u4E0A\u9650 20 \u884C\u8D85\u51FA\u6298\u53E0 orchestrator_read \u6307\u5F15;\u6587\u672C\u7531 tasks \u63D2\u4EF6 pass \u5468\u671F\u91CD\u7B97(24a C6 \u62CD\u677F),\u65E0\u9759\u6001\u5168\u6587,\u63D2\u4EF6\u7684 systemPrompt \u6CE8\u518C\u9762\u5728 plugin.ts(\u5BBF\u4E3B system-prompt \u670D\u52A1\u5728\u573A\u65F6\u6CE8\u518C)\u300260 \u53F7 WP1-b \u591A\u8D26\u53F7\u5F62\u6001\u53E6\u6709\u540C section \u540D\u7684\u805A\u5408\u6CE8\u518C\u9762(multi-plugin.ts):\u5BBF\u4E3B\u53EA\u6CE8\u518C\u4E00\u6B21,\u6587\u672C\u6309\u88C5\u914D\u4E3B\u4F53\u89E3\u6790\u5230\u8BE5\u8D26\u53F7 runtime \u7684\u6E05\u5355,\u4E0D\u8DE8\u8D26\u53F7\u62FC\u2014\u2014\u4E0D\u662F\u7B2C\u4E8C\u4E2A\u63D0\u793A\u8BCD\u771F\u503C\u3002",
    description: "\u6D3B\u8DC3\u5DE5\u5355\u6E05\u5355\u6BB5(\u8FD0\u884C\u65F6\u6CE8\u5165):\u4E3B Session \u7CFB\u7EDF\u63D0\u793A\u5E38\u9A7B\u300C\u5F53\u524D\u6709\u54EA\u4E9B\u6D3B\u3001\u5404\u7B49\u8C01\u300D\u7684\u4E00\u884C\u4E00\u5355\u6E05\u5355\u2014\u2014\u538B\u7F29\u65E0\u8BBA\u600E\u4E48\u6458\u8981\u5B83\u6C38\u8FDC\u5728\u573A(tasks \u538B\u7F29\u4E92\u8865\u4EF6);\u6E05\u5355\u662F\u63D0\u793A\u4E0D\u662F\u534F\u8BAE,pass \u5468\u671F\u79D2\u7EA7\u5237\u65B0;\u65E0\u9759\u6001\u5168\u6587,\u4E0D\u53EF\u7F16\u8F91\u3002",
    risks: ["\u6E05\u5355\u6587\u672C\u968F\u8FD0\u884C\u65F6\u72B6\u6001(\u6D3B\u8DC3\u5DE5\u5355)\u52A8\u6001\u53D8\u5316;\u6302 super \u5F62\u6001 tasks \u63D2\u4EF6,base \u5F62\u6001\u4E0D\u88C5\u8F7D(31 \u53F7\u53CC\u5F62\u6001)\u3002", "\u300C\u7B49\u8C01\u300D\u662F waitsForPerson \u7B49\u8C13\u8BCD\u7684\u53EF\u89C1\u5316\u800C\u975E\u6388\u6743\u9762:\u6539\u5199\u6E32\u67D3\u82E5\u4E22\u5931\u9636\u6BB5/\u7B49\u8C01\u5217,\u4E3B\u4F1A\u8BDD\u8DEF\u7531\u88C1\u51B3\u5931\u53BB\u4FDD\u5E95\u6458\u8981(28 \u53F7 \xA76 \u8BBE\u8BA1\u76EE\u7684)\u3002"],
    redLine: "exempt",
    maxBytes: MAX_PERSONA_BYTES,
    effect: {
      radius: "runtime-rebuilt",
      note: "\u4E0D\u53EF\u7ECF\u5DE5\u4F5C\u5BA4\u4FEE\u6539:\u4FDD\u5B58\u5BF9\u5176 fail-closed \u62D2\u5199(\u8FD0\u884C\u65F6\u6CE8\u5165\u578B\u540C\u6B3E\u5B88\u536B);\u6E05\u5355\u6587\u672C\u7531 tasks \u63D2\u4EF6\u6BCF\u8F6E pass \u91CD\u7B97\u7F13\u5B58,\u88C5\u914D\u65F6\u8FD4\u56DE\u7F13\u5B58(\u4E0D\u9010\u6B21\u67E5\u8BE2\u5E93)\u3002"
    }
  }
];
const PROMPT_TEMPLATE_REGISTRATIONS = [
  {
    yaml: { file: SUPER_PATCH, rowId: "preset-cordis", pluginPath: ["persona"], configKey: "prefix" },
    note: "super \u6A21\u677F preset-cordis persona prefix = base \u6A21\u677F\u540C\u952E\u540C\u6587\u955C\u50CF(\u771F\u503C\u6761\u76EE preset.cordis.persona,registry yaml \u951A\u5B9A WEB_PATCH);super \u4FA7\u4E0D\u7ACB\u53CC\u6761\u76EE"
  },
  {
    yaml: { file: SUPER_PATCH, rowId: "preset-cordis", pluginPath: ["planning", "plan-mode"], configKey: "section" },
    note: "super \u6A21\u677F preset-cordis plan-mode section = base \u6A21\u677F\u540C\u952E\u540C\u6587\u955C\u50CF(\u771F\u503C\u6761\u76EE preset.cordis.plan-mode.section);super \u4FA7\u4E0D\u7ACB\u53CC\u6761\u76EE"
  },
  {
    yaml: { file: SUPER_PATCH, rowId: "preset-standard", pluginPath: ["persona"], configKey: "prefix" },
    note: "super \u6A21\u677F preset-standard persona prefix = base \u6A21\u677F\u540C\u952E\u540C\u6587\u955C\u50CF(\u771F\u503C\u6761\u76EE preset.standard.persona);super \u4FA7\u4E0D\u7ACB\u53CC\u6761\u76EE"
  },
  {
    yaml: { file: SUPER_PATCH, rowId: "preset-standard", pluginPath: ["planning", "plan-mode"], configKey: "section" },
    note: "super \u6A21\u677F preset-standard plan-mode section = base \u6A21\u677F\u540C\u952E\u540C\u6587\u955C\u50CF(\u771F\u503C\u6761\u76EE preset.standard.plan-mode.section);super \u4FA7\u4E0D\u7ACB\u53CC\u6761\u76EE"
  },
  {
    // 扫描器口径:insert 块内的行归属「前一个顶层 - id: 行」,故 rowId 取 directory-picker
    // (两份模板 insert 块前的最后一个顶层行);真实宿主行由 pluginPath 标识。
    yaml: { file: WEB_PATCH, rowId: "directory-picker", pluginPath: ["preset-domain-expert-builder", "persona"], configKey: "prefix" },
    note: "base \u6A21\u677F preset-domain-expert-builder persona prefix = \u6574\u6587\u4EF6\u6761\u76EE preset.domain-expert-builder.persona \u7684 !!js \u8BFB\u53D6\u70B9;insert \u5757\u5185\u884C\u7684\u626B\u63CF\u5F52\u5C5E=\u524D\u4E00\u4E2A\u9876\u5C42\u884C(directory-picker),\u771F\u503C\u4ECD\u4EE5 persona.md \u4E3A\u51C6"
  },
  {
    yaml: { file: SUPER_PATCH, rowId: "directory-picker", pluginPath: ["preset-domain-expert-builder", "persona"], configKey: "prefix" },
    note: "super \u6A21\u677F preset-domain-expert-builder persona prefix = base \u6A21\u677F\u540C\u952E\u540C\u6587\u955C\u50CF(\u771F\u503C\u6761\u76EE preset.domain-expert-builder.persona,registry yaml \u951A\u5B9A packages/domain-expert/persona.md);super \u4FA7\u4E0D\u7ACB\u53CC\u6761\u76EE"
  },
  {
    // 同 directory-picker 归属口径(insert 块内行归前一个顶层行);base 侧真值条目
    // preset.image-gen.persona 锚定 packages/imagegen/persona-image.md。
    yaml: { file: WEB_PATCH, rowId: "directory-picker", pluginPath: ["preset-image-gen", "persona"], configKey: "prefix" },
    note: "base \u6A21\u677F preset-image-gen persona prefix = \u6574\u6587\u4EF6\u6761\u76EE preset.image-gen.persona \u7684 !!js \u8BFB\u53D6\u70B9;insert \u5757\u5185\u884C\u7684\u626B\u63CF\u5F52\u5C5E=\u524D\u4E00\u4E2A\u9876\u5C42\u884C(directory-picker),\u771F\u503C\u4ECD\u4EE5 persona-image.md \u4E3A\u51C6"
  },
  {
    yaml: { file: SUPER_PATCH, rowId: "directory-picker", pluginPath: ["preset-image-gen", "persona"], configKey: "prefix" },
    note: "super \u6A21\u677F preset-image-gen persona prefix = base \u6A21\u677F\u540C\u952E\u540C\u6587\u955C\u50CF(\u771F\u503C\u6761\u76EE preset.image-gen.persona,registry yaml \u951A\u5B9A packages/imagegen/persona-image.md);super \u4FA7\u4E0D\u7ACB\u53CC\u6761\u76EE"
  },
  {
    yaml: { file: WEB_PATCH, rowId: "directory-picker", pluginPath: ["preset-video-gen", "persona"], configKey: "prefix" },
    note: "base \u6A21\u677F preset-video-gen persona prefix = \u6574\u6587\u4EF6\u6761\u76EE preset.video-gen.persona \u7684 !!js \u8BFB\u53D6\u70B9;insert \u5757\u5185\u884C\u7684\u626B\u63CF\u5F52\u5C5E=\u524D\u4E00\u4E2A\u9876\u5C42\u884C(directory-picker),\u771F\u503C\u4ECD\u4EE5 persona-video.md \u4E3A\u51C6"
  },
  {
    yaml: { file: SUPER_PATCH, rowId: "directory-picker", pluginPath: ["preset-video-gen", "persona"], configKey: "prefix" },
    note: "super \u6A21\u677F preset-video-gen persona prefix = base \u6A21\u677F\u540C\u952E\u540C\u6587\u955C\u50CF(\u771F\u503C\u6761\u76EE preset.video-gen.persona,registry yaml \u951A\u5B9A packages/imagegen/persona-video.md);super \u4FA7\u4E0D\u7ACB\u53CC\u6761\u76EE"
  },
  {
    yaml: { file: ACP_PATCH, rowId: "system-prompt", configKey: "personaPrefix" },
    note: "ACP \u81EA\u52A8\u5316\u9762\u6A21\u677F\u7684\u54C1\u724C\u8EAB\u4EFD+\u5168\u5C40\u7EA2\u7EBF\u53E5(\u6A21\u677F\u5185\u76F4\u63A5\u5199\u5B9A,\u4E0D\u6302 @eterna/brand);studio preset \u8BFB\u5199\u56DE\u843D\u70B9\u4E0D\u8986\u76D6 ACP \u6A21\u677F,\u6545\u53EA\u505A\u626B\u63CF\u9762\u952E\u7EA7\u767B\u8BB0\u3001\u4E0D\u7ACB\u5DE5\u4F5C\u5BA4\u6761\u76EE"
  }
];
function listPromptRegistryEntries() {
  return [...PROMPT_REGISTRY_ENTRIES];
}
function getPromptRegistryEntry(id) {
  return PROMPT_REGISTRY_ENTRIES.find((entry) => entry.id === id);
}
function registryInvariants() {
  const problems = [];
  const seen = /* @__PURE__ */ new Set();
  const layers = ["preset", "domain", "runtime", "meta"];
  const kinds = ["patch-value", "runtime-injection"];
  const radii = ["immediate-new-session", "not-composed-anywhere", "runtime-rebuilt"];
  for (const entry of PROMPT_REGISTRY_ENTRIES) {
    if (seen.has(entry.id)) problems.push(`id \u91CD\u590D:${entry.id}`);
    seen.add(entry.id);
    if (!layers.includes(entry.layer)) problems.push(`${entry.id}:\u5C42\u679A\u4E3E\u5916 ${entry.layer}`);
    if (!kinds.includes(entry.kind)) problems.push(`${entry.id}:\u578B\u522B\u679A\u4E3E\u5916 ${entry.kind}`);
    if (entry.anchors.length === 0) problems.push(`${entry.id}:\u65E0\u6587\u4EF6\u884C\u951A\u70B9(\u5BF9\u8D26\u771F\u503C\u7F3A\u5931)`);
    if (entry.risks.length === 0) problems.push(`${entry.id}:\u65E0\u98CE\u9669\u6807\u6CE8`);
    if (entry.note.trim() === "") problems.push(`${entry.id}:\u578B\u522B\u6CE8\u8BB0\u4E3A\u7A7A`);
    if (entry.description.trim() === "") problems.push(`${entry.id}:\u4E2D\u6587\u8BF4\u660E(description)\u4E3A\u7A7A`);
    if (entry.redLine === "required" && entry.redLineRuleSet === void 0) {
      problems.push(`${entry.id}:redLine=required \u4F46\u7F3A\u89C4\u5219\u96C6 id`);
    }
    if (entry.redLine === "exempt" && entry.redLineRuleSet !== void 0) {
      problems.push(`${entry.id}:redLine=exempt \u4F46\u5E26\u4E86\u89C4\u5219\u96C6 id`);
    }
    if (entry.maxBytes <= 0) problems.push(`${entry.id}:maxBytes \u975E\u6B63`);
    if (entry.kind === "runtime-injection" && entry.yaml !== void 0) {
      problems.push(`${entry.id}:\u8FD0\u884C\u65F6\u6CE8\u5165\u578B\u4E0D\u5E94\u5E26 YAML \u5B9A\u4F4D`);
    }
    if (!radii.includes(entry.effect.radius)) problems.push(`${entry.id}:\u751F\u6548\u534A\u5F84\u679A\u4E3E\u5916 ${entry.effect.radius}`);
    if (entry.effect.note.trim() === "") problems.push(`${entry.id}:\u751F\u6548\u6761\u4EF6\u6CE8\u8BB0\u4E3A\u7A7A`);
    if (entry.kind === "runtime-injection" && entry.effect.radius !== "runtime-rebuilt") {
      problems.push(`${entry.id}:\u8FD0\u884C\u65F6\u6CE8\u5165\u578B\u7684\u751F\u6548\u534A\u5F84\u5E94\u4E3A runtime-rebuilt`);
    }
    if (entry.kind === "patch-value" && !["immediate-new-session", "not-composed-anywhere"].includes(entry.effect.radius)) {
      problems.push(`${entry.id}:patch \u503C\u578B\u7684\u751F\u6548\u534A\u5F84\u5E94\u4E3A immediate-new-session \u6216 not-composed-anywhere`);
    }
  }
  return { ok: problems.length === 0, problems };
}
function ensureEntryWritable(entry) {
  if (entry.kind === "runtime-injection") {
    throw new Error(`\u8BE5\u6761\u76EE\u4E3A\u8FD0\u884C\u65F6\u6CE8\u5165\u578B,\u5185\u5BB9\u7531\u4EE3\u7801\u5728\u88C5\u914D\u65F6\u751F\u6210,\u65E0 patch \u5199\u56DE\u843D\u70B9(\u6761\u76EE ${entry.id};\u81EA\u7BA1\u6539\u9020\u89C1 T2.6)`);
  }
}
function checkEntryAnchors(entry, readFile) {
  const problems = [];
  for (const anchor of entry.anchors) {
    let lines;
    try {
      lines = readFile(anchor.file).split("\n");
    } catch (error) {
      problems.push(`${anchor.file}:${anchor.line}:\u6587\u4EF6\u4E0D\u53EF\u8BFB(${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    const line = lines[anchor.line - 1];
    if (line !== void 0 && line.includes(anchor.contains)) continue;
    const hits = [];
    for (let index = 0; index < lines.length; index += 1) {
      if ((lines[index] ?? "").includes(anchor.contains)) hits.push(index + 1);
    }
    if (hits.length === 1) continue;
    if (hits.length > 1) {
      problems.push(`${anchor.file}:${anchor.line}:\u7247\u6BB5\u300C${anchor.contains}\u300D\u5728\u6587\u4EF6\u5185\u51FA\u73B0 ${hits.length} \u6B21(\u884C ${hits.join(",")}),\u951A\u70B9\u5931\u53BB\u5B9A\u4F4D\u529B`);
      continue;
    }
    if (line === void 0) {
      problems.push(`${anchor.file}:${anchor.line}:\u884C\u4E0D\u5B58\u5728(\u6587\u4EF6\u5171 ${lines.length} \u884C)\u4E14\u7247\u6BB5\u300C${anchor.contains}\u300D\u5168\u6587\u672A\u547D\u4E2D`);
    } else {
      problems.push(`${anchor.file}:${anchor.line}:\u884C\u5185\u5BB9\u4E0D\u542B\u951A\u70B9\u7247\u6BB5\u300C${anchor.contains}\u300D,\u5168\u6587\u4EA6\u672A\u547D\u4E2D(\u7247\u6BB5\u5DF2\u88AB\u5220\u9664\u6216\u6539\u5199)`);
    }
  }
  return { ok: problems.length === 0, problems };
}
function readEntryValue(entry, readFile) {
  const anchorCheck = checkEntryAnchors(entry, readFile);
  const problems = [...anchorCheck.problems];
  if (!anchorCheck.ok) {
    return { entryId: entry.id, kind: entry.kind, anchorsPresent: false, problems, text: null, bytes: null, note: entry.note };
  }
  if (entry.kind !== "patch-value") {
    return { entryId: entry.id, kind: entry.kind, anchorsPresent: true, problems, text: null, bytes: null, note: entry.note };
  }
  const read = readEntryText(entry, readFile);
  problems.push(...read.problems);
  if (read.text === void 0 || read.text === "") {
    problems.push(`${entry.id}:\u53CD\u5F15\u503C\u4E3A\u7A7A(\u951A\u70B9\u5728\u573A\u4F46\u503C\u4E0D\u53EF\u8BFB)`);
    return { entryId: entry.id, kind: entry.kind, anchorsPresent: true, problems, text: null, bytes: null, note: entry.note };
  }
  return {
    entryId: entry.id,
    kind: entry.kind,
    anchorsPresent: true,
    problems,
    text: read.text,
    bytes: byteLength(read.text),
    note: entry.note
  };
}
function readEntryText(entry, readFile) {
  const problems = [];
  if (entry.kind !== "patch-value") {
    problems.push(`${entry.id}:\u975E patch \u503C\u578B,\u65E0\u9759\u6001\u503C\u53EF\u8BFB(\u5F53\u524D\u503C=null+note \u660E\u793A)`);
    return { text: void 0, problems };
  }
  try {
    if (entry.yaml === void 0) {
      const anchorFile = entry.anchors[0]?.file;
      const whole = anchorFile !== void 0 ? readFile(anchorFile) : void 0;
      if (whole === void 0) problems.push(`${entry.id}:\u6574\u6587\u4EF6\u6761\u76EE\u65E0\u951A\u70B9\u6587\u4EF6`);
      return { text: whole, problems };
    }
    const located = locateYamlConfigKey(entry.yaml, readFile(entry.yaml.file).split("\n"));
    if (located === void 0) {
      problems.push(`${entry.yaml.file}:\u7ED3\u6784\u5B9A\u4F4D\u5931\u8D25(rowId=${entry.yaml.rowId},key=${entry.yaml.configKey};live \u7EC4\u5408\u5185\u65E0\u8BE5\u884C/\u63D2\u4EF6/\u952E)`);
      return { text: void 0, problems };
    }
    return { text: readYamlValueAtLine(located.lines, located.keyIndex), problems };
  } catch (error) {
    problems.push(`${entry.id}:\u8BFB\u503C\u5931\u8D25(${error instanceof Error ? error.message : String(error)})`);
    return { text: void 0, problems };
  }
}
function findTopLevelRow(lines, rowId) {
  const start = lines.findIndex((line) => new RegExp(`^- id: ${rowId}\\s*$`).test(line));
  if (start < 0) return void 0;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^- id: \S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { start, end };
}
function indentOf(line) {
  return /^(\s*)/.exec(line)?.[1]?.length ?? 0;
}
function findListItemSpan(lines, span, id, minIndent) {
  for (let i = span.start; i < span.end; i += 1) {
    const match = /^(\s*)- id: (\S+)\s*$/.exec(lines[i]);
    if (match === null) continue;
    const indent = (match[1] ?? "").length;
    if (indent <= minIndent || match[2] !== id) continue;
    let end = span.end;
    for (let j = i + 1; j < span.end; j += 1) {
      const line = lines[j];
      if (/^\s*$/.test(line)) continue;
      if (indentOf(line) <= indent) {
        end = j;
        break;
      }
    }
    return { start: i, end, indent };
  }
  return void 0;
}
function locateYamlConfigKey(locator, lines) {
  const row = findTopLevelRow(lines, locator.rowId);
  if (row === void 0) return void 0;
  let span = row;
  let minIndent = 0;
  for (const pluginId of locator.pluginPath ?? []) {
    const item = findListItemSpan(lines, span, pluginId, minIndent);
    if (item === void 0) return void 0;
    span = { start: item.start, end: item.end };
    minIndent = item.indent;
  }
  const keyPattern = new RegExp(`^(\\s*)${locator.configKey}: (.*)$`);
  const matches = [];
  for (let i = span.start; i < span.end; i += 1) {
    const line = lines[i];
    const match = keyPattern.exec(line);
    if (match !== null && (match[1] ?? "").length > minIndent) matches.push(i);
  }
  if (matches.length !== 1) return void 0;
  return { keyIndex: matches[0], lines };
}
function readYamlValueAtLine(lines, keyIndex) {
  const line = lines[keyIndex];
  if (line === void 0) return void 0;
  const match = /^(\s*)(?:[\w.-]+): (.*)$/.exec(line);
  if (match === null) return void 0;
  const keyValue = match[2] ?? "";
  const raw = keyValue.trim();
  if (raw === "") return void 0;
  if (BLOCK_INDICATOR_RE.test(raw)) return readBlockScalarValue(lines, keyIndex);
  const keyIndent = (match[1] ?? "").length;
  if (raw.startsWith('"') || raw.startsWith("'")) {
    const continuation2 = collectQuotedContinuation(lines, keyIndex, keyIndent);
    if (continuation2.length === 0) return unquoteYamlScalar(raw);
    if (!raw.startsWith('"')) return void 0;
    const folded = foldDoubleQuotedScalar([keyValue, ...continuation2]);
    return folded === void 0 ? void 0 : unquoteYamlScalar(folded);
  }
  const continuation = collectPlainContinuation(lines, keyIndex, keyIndent);
  if (continuation.length === 0) return unquoteYamlScalar(raw);
  return foldPlainLines([raw, ...continuation]);
}
function collectPlainContinuation(lines, keyIndex, keyIndent) {
  const collected = [];
  for (let i = keyIndex + 1; i < lines.length; i += 1) {
    const current = lines[i];
    if (/^\s*$/.test(current)) {
      collected.push("");
      continue;
    }
    if (indentOf(current) <= keyIndent) break;
    collected.push(current.trim());
  }
  while (collected.length > 0 && collected[collected.length - 1] === "") collected.pop();
  return collected;
}
function foldPlainLines(parts) {
  let out = "";
  let blanks = 0;
  for (const part of parts) {
    if (part === "") {
      blanks += 1;
      continue;
    }
    out += out === "" ? part : (blanks === 0 ? " " : "\n".repeat(blanks)) + part;
    blanks = 0;
  }
  return out;
}
function collectQuotedContinuation(lines, keyIndex, keyIndent) {
  const collected = [];
  for (let i = keyIndex + 1; i < lines.length; i += 1) {
    const current = lines[i];
    if (/^\s*$/.test(current)) {
      collected.push("");
      continue;
    }
    if (indentOf(current) <= keyIndent) break;
    collected.push(current);
  }
  while (collected.length > 0 && collected[collected.length - 1] === "") collected.pop();
  return collected;
}
function trailingBackslashesOf(text) {
  let count = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === "\\"; i -= 1) count += 1;
  return count;
}
function stripInsignificantTrailingSpaces(text) {
  let end = text.length;
  while (end > 0) {
    const char = text[end - 1];
    if (char !== " " && char !== "	") break;
    if (trailingBackslashesOf(text.slice(0, end - 1)) % 2 === 1) break;
    end -= 1;
  }
  return text.slice(0, end);
}
function foldDoubleQuotedScalar(rawPieces) {
  if (rawPieces.length < 2) return void 0;
  const stripped = rawPieces.map((piece) => stripInsignificantTrailingSpaces(piece.replace(/^[ \t]*/u, "")));
  const first = stripped[0];
  const last = stripped[stripped.length - 1];
  if (first === void 0 || last === void 0 || !last.endsWith('"')) return void 0;
  let body = first.slice(1);
  let blanks = 0;
  for (const piece of [...stripped.slice(1, -1), last.slice(0, -1)]) {
    if (piece === "") {
      blanks += 1;
      continue;
    }
    if (trailingBackslashesOf(body) % 2 === 1) {
      body = body.slice(0, -1);
    } else if (blanks === 0) {
      body += " ";
    } else {
      body += "\\n".repeat(blanks);
    }
    body += piece;
    blanks = 0;
  }
  return `"${body}"`;
}
const BLOCK_INDICATOR_RE = /^[|>](?:[-+]?[0-9]{0,2}|[0-9]{0,2}[-+]?)$/;
function parseBlockHeader(lines, keyIndex) {
  const line = lines[keyIndex];
  if (line === void 0) return void 0;
  const headerMatch = /^(\s*)[\w.-]+: ([|>](?:[-+]?[0-9]{0,2}|[0-9]{0,2}[-+]?))\s*$/.exec(line);
  if (headerMatch === null) return void 0;
  const indicator = headerMatch[2] ?? "";
  const digits = /\d+/.exec(indicator)?.[0] ?? null;
  return {
    style: indicator.startsWith(">") ? ">" : "|",
    chomp: indicator.includes("-") ? "strip" : indicator.includes("+") ? "keep" : "clip",
    explicitIndent: digits !== null ? Number.parseInt(digits, 10) : null,
    keyIndent: (headerMatch[1] ?? "").length
  };
}
function readBlockScalarValue(lines, keyIndex) {
  const header = parseBlockHeader(lines, keyIndex);
  if (header === void 0) return void 0;
  const collected = [];
  for (let i = keyIndex + 1; i < lines.length; i += 1) {
    const current = lines[i];
    if (/^\s*$/.test(current)) {
      collected.push("");
      continue;
    }
    if (indentOf(current) <= header.keyIndent) break;
    collected.push(current);
  }
  let trailingBlanks = 0;
  while (collected.length > 0 && collected[collected.length - 1] === "") {
    collected.pop();
    trailingBlanks += 1;
  }
  if (collected.length === 0) return "";
  const contentIndent = header.explicitIndent !== null ? header.keyIndent + header.explicitIndent : indentOf(collected[0] ?? "");
  const stripped = collected.map((row) => row.slice(Math.min(contentIndent, row.length)));
  const lastNonEmpty = stripped.reduce((acc, row, i) => row === "" ? acc : i, 0);
  const body = stripped.slice(0, lastNonEmpty + 1);
  const content = header.style === "|" ? body.join("\n") : foldBlockLines(body);
  if (header.chomp === "strip") return content;
  if (header.chomp === "keep") return `${content}
${"\n".repeat(trailingBlanks + 1)}`;
  return `${content}
`;
}
function foldBlockLines(rows) {
  let out = "";
  let blanks = 0;
  let started = false;
  for (const row of rows) {
    if (row === "") {
      if (started) blanks += 1;
      continue;
    }
    if (!started) {
      out = row;
      started = true;
      continue;
    }
    out += blanks > 0 ? "\n".repeat(blanks) : " ";
    blanks = 0;
    out += row;
  }
  return out;
}
export {
  ACP_PATCH,
  BLOCK_INDICATOR_RE,
  DEFAULT_ENTRY_ID,
  EFFECT_RADIUS_LABELS,
  ENTRY_KIND_LABELS,
  LAYER_LABELS,
  PROMPT_REGISTRY_ENTRIES,
  PROMPT_TEMPLATE_REGISTRATIONS,
  SUPER_PATCH,
  WEB_PATCH,
  checkEntryAnchors,
  ensureEntryWritable,
  findListItemSpan,
  findTopLevelRow,
  getPromptRegistryEntry,
  indentOf,
  listPromptRegistryEntries,
  locateYamlConfigKey,
  parseBlockHeader,
  readBlockScalarValue,
  readEntryText,
  readEntryValue,
  readYamlValueAtLine,
  registryInvariants
};
