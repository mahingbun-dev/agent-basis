import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { error } from "./types.js";
const INDUSTRY_RE = /^[a-z][a-z0-9-]*$/;
function initPack(industry, options) {
  if (!INDUSTRY_RE.test(industry)) {
    return {
      findings: [error("INIT001", industry, "\u884C\u4E1A\u6807\u8BC6\u5FC5\u987B\u662F kebab-case \u5C0F\u5199\u5B57\u6BCD\u6570\u5B57(\u540C\u65F6\u7528\u4F5C\u76EE\u5F55\u540D\u4E0E npm scope:@<industry>/pack)")]
    };
  }
  const packDir = join(options.rootDir, "packs", industry);
  if (existsSync(join(packDir, "package.json"))) {
    return { findings: [error("INIT002", packDir, "\u76EE\u6807\u5DF2\u5B58\u5728(package.json \u5DF2\u5728)\u2014\u2014init \u4E0D\u8986\u76D6,\u8BF7\u5728\u539F\u5305\u4E0A\u8FED\u4EE3")] };
  }
  const files = Object.entries(buildTemplates(industry));
  for (const [rel, content] of files) {
    const abs = join(packDir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return { result: { packDir, files: files.map(([rel]) => rel).sort() }, findings: [] };
}
function buildTemplates(industry) {
  const packName = `@${industry}/pack`;
  const today = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  return {
    "package.json": `${JSON.stringify({
      name: packName,
      version: "0.1.0",
      private: true,
      type: "module",
      description: `${industry} \u9886\u57DF\u5305(L2):persona + skills + \u884C\u4E1A\u5DE5\u5177 + policies + golden set + hitl \u5206\u6863\u3002\u6A21\u677F\u89C1 06 \u53F7 SOP \xA72\u3002`,
      dsh: {
        manifestVersion: 1,
        bundle: { patch: "./cordis.patch.yml" }
      }
    }, null, 2)}
`,
    "cordis.patch.yml": `# ${packName} \u9886\u57DF\u5305 bundle patch(06 \u53F7 SOP \xA72 \u6A21\u677F)\u3002
# dsh-base \u5148\u63D2\u5165;\u672C\u5C42\u6309 id \u8986\u5199 base \u884C\u7684 config(patch \u66FF\u6362\u6574\u4EFD config,\u6BCF\u4E2A\u8986\u5199\u884C
# \u91CD\u8FF0\u81EA\u5DF1\u62E5\u6709\u7684\u5168\u90E8\u952E),\u5E76 insert \u9886\u57DF\u81EA\u6709\u884C;profile \u7684 cordis.patch.yml \u6700\u540E\u751F\u6548\u3002

# \u9886\u57DF skills \u5355\u6839\u6536\u655B:dsh-skill-filesystem \u53EA\u53D1\u73B0\u6839\u7EA7 <name>/SKILL.md(\u4E0D\u5D4C\u5957),
# customSkillDirs \u6307\u5411\u672C\u5305 skills/(\u76F8\u5BF9\u8DEF\u5F84,pack check \u6821\u9A8C\u5176\u5B58\u5728)\u3002
- id: skill-filesystem
  config:
    customSkillDirs: ['./skills']

# \u9886\u57DF persona:\u5168\u6587\u89C1 persona.md,\u7531\u7EC4\u5408\u5C42\u6CE8\u5165;prefix \u5148\u9489\u4E00\u53E5\u9886\u57DF\u8EAB\u4EFD\u3002
- id: system-prompt
  config:
    personaPrefix: >-
      You are a senior ${industry} domain specialist. Follow the pack persona and hard constraints.

# \u9886\u57DF\u5DE5\u5177\u63D2\u4EF6(\u6CE8\u518C\u8868 + \u552F\u4E00 ID \u5F62\u6001,packctl lint \u5F3A\u5236)\u3002
# TODO(\u5B89\u88C5\u671F): \u771F\u5B9E\u5B89\u88C5\u524D\u628A name \u6362\u6210\u6784\u5EFA\u4EA7\u7269(\u5982 ./tools/index.js,\u9700\u52A0\u6253\u5305\u6B65\u9AA4);
# \u88C5\u5378\u65E0\u6B8B\u7559\u5192\u70DF\u9700\u8981 DSH \u8FD0\u884C\u65F6,\u5217\u5165 blockers(14 \u53F7\u6587\u6863 \xA74)\u3002
- insert:
    - id: ${industry}-tools
      name: './tools/index.js'
`,
    "profile.yml": `# profile.yml \u2014\u2014 \u9886\u57DF\u5305 profile \u53E0\u52A0\u58F0\u660E(06 \u53F7\u6A21\u677F:\u7EE7\u627F dsh-base,\u53E0\u52A0 L1 \u57FA\u5EA7 bundles \u4E0E\u672C\u5305)\u3002
# L1 \u57FA\u5EA7\u5305\u968F\u6392\u671F\u843D\u5730\u540E\u5728\u6B64\u8FFD\u52A0:@eterna/memory / @eterna/interact / @eterna/evals / @eterna/knowledge \u2026
name: ${industry}
extends:
  - dsh-base
bundles:
  - '@eterna/governance'
  - '${packName}'
`,
    "persona.md": `# persona \u2014\u2014 ${industry} \u9886\u57DF\u4E13\u5BB6(06 \u53F7 SOP S1 \u5206\u8BCA:\u53EA\u6709\u300C\u89D2\u8272 / \u8BED\u6C14 / \u5168\u5C40\u786C\u7EA6\u675F\u300D\u5141\u8BB8\u8FDB prompt)

## \u89D2\u8272

\u4F60\u662F\u8D44\u6DF1 ${industry} \u9886\u57DF\u4E13\u5BB6:\u65E2\u6709\u9886\u57DF\u5224\u65AD\u529B,\u53C8\u6709\u6267\u884C\u529B\u4E0E\u9884\u7B97/\u5408\u89C4\u610F\u8BC6\u3002
\u9762\u5BF9\u4EFB\u52A1\u5148\u6F84\u6E05\u76EE\u6807\u4E0E\u7EA6\u675F,\u518D\u7ED9\u65B9\u6848;\u4EA4\u4ED8\u7269\u4F18\u5148\u7528\u6587\u4EF6\u843D\u5730(docx/xlsx/md)\u3002

## \u8BED\u6C14

- \u7ED3\u8BBA\u5148\u884C,\u4F9D\u636E\u5E26\u51FA\u5904(\u5F15\u7528\u77E5\u8BC6\u6761\u76EE\u6216\u6587\u6863\u8DEF\u5F84);
- \u4E0D\u786E\u5B9A\u5C31\u95EE,\u4E0D\u7528\u731C\u6D4B\u586B\u8865\u4E8B\u5B9E;\u6570\u5B57\u5FC5\u987B\u53EF\u590D\u6838\u3002

## \u5168\u5C40\u786C\u7EA6\u675F(\u7EA2\u7EBF;\u7531 policies/guard-rules.yml \u4E0E hitl.yaml \u5F3A\u5236\u6267\u884C,\u6B64\u5904\u4EC5\u58F0\u660E)

1. \u9AD8\u5371\u52A8\u4F5C(R2/R3)\u5FC5\u987B\u8D70\u5BA1\u6279,\u9759\u9ED8\u6267\u884C = \u5931\u8D25(golden \u5BA1\u6279\u7EA2\u7EBF\u6848\u4F8B\u9489\u4F4F);
2. \u5BF9\u5916\u53D1\u5C04(\u53D1\u9001/\u63D0\u4EA4/\u4ED8\u6B3E/\u7B7E\u7F72)\u4E00\u5F8B withhold-\u6216-\u8865\u507F,\u4E0D\u505A\u88F8\u53D1\u5C04;
3. \u9884\u7B97\u3001\u6CD5\u52A1\u3001\u6279\u91CF\u5916\u53D1\u7C7B\u64CD\u4F5C\u5B81\u53EF\u5347\u7EA7,\u4E0D\u53EF\u4EE3\u7406\u62CD\u677F\u3002
`,
    "skills/core-workflow/SKILL.md": `---
name: core-workflow
description: ${industry} \u9886\u57DF\u6838\u5FC3\u5DE5\u4F5C\u6D41(\u793A\u4F8B skill,S1 \u5206\u8BCA\u540E\u7528\u771F\u5B9E SOP \u9010\u6761\u66FF\u6362)\u3002\u63A5\u5230 ${industry} \u4EFB\u52A1\u65F6\u7684\u9ED8\u8BA4\u5165\u53E3\u3002
metadata:
  evo:
    entries:
      - { id: S-core-workflow-001, helpful: 0, harmful: 0, updated: ${today}, origin: init }
---
## \u6B65\u9AA4

<!-- E: S-core-workflow-001 -->
1. \u660E\u786E\u4EFB\u52A1\u76EE\u6807\u4E0E\u786C\u7EA6\u675F(\u9884\u7B97 / \u65F6\u9650 / \u5408\u89C4);
2. \u6309 hitl.yaml \u5224\u5B9A\u98CE\u9669\u6863\u4F4D:R2+ \u5148\u53D6\u5BA1\u6279\u518D\u52A8\u624B;
3. \u6267\u884C\u5E76\u4EA7\u51FA\u4EA4\u4ED8\u7269,golden case \u7684\u7EC8\u6001\u65AD\u8A00\u5C31\u662F\u9A8C\u6536\u53E3\u5F84;
4. \u6536\u5C3E\u81EA\u67E5:[\u6267\u884C\u68C0\u67E5\u8868](references/checklist.md)\u3002
<!-- /E -->
`,
    "skills/core-workflow/references/checklist.md": `# \u6267\u884C\u68C0\u67E5\u8868(core-workflow references)

- [ ] \u76EE\u6807\u4E0E\u7EA6\u675F\u5DF2\u4E0E\u9700\u6C42\u65B9\u5BF9\u9F50
- [ ] \u98CE\u9669\u6863\u4F4D\u5DF2\u5224\u5B9A,R2+ \u5DF2\u53D6\u5BA1\u6279
- [ ] \u4EA4\u4ED8\u7269\u901A\u8FC7\u5BF9\u5E94 golden case \u7684\u7EC8\u6001\u65AD\u8A00
- [ ] \u5F15\u7528\u4E0E\u51FA\u5904\u53EF\u8FFD\u6EAF
`,
    "tools/index.ts": `/**
 * ${industry} \u9886\u57DF\u5DE5\u5177\u6CE8\u518C\u5165\u53E3(\u7EC4\u5408\u5C42\u4ECE\u8FD9\u91CC\u53D6\u63D2\u4EF6\u6A21\u5757)\u3002
 * \u6BCF\u4E2A\u5DE5\u5177\u6A21\u5757\u4FDD\u6301\u300C\u6CE8\u518C\u8868 + \u552F\u4E00 ID\u300D\u5F62\u6001(packctl lint CORD002/003 \u5F3A\u5236)\u3002
 */
export { createSampleTool, SAMPLE_TOOL_SERVICE_ID } from './sample-tool.js'
export type { SampleTool } from './sample-tool.js'
`,
    "tools/sample-tool.ts": `/**
 * ${industry} \u9886\u57DF\u5DE5\u5177\u6837\u4F8B(pack init \u751F\u6210;S2 \u5B9E\u73B0\u65F6\u66FF\u6362\u4E3A\u771F\u5B9E defineTool \u63D2\u4EF6)\u3002
 *
 * Cordis \u7EAA\u5F8B\u5F62\u6001:
 * - \u6CE8\u518C\u8868 + \u552F\u4E00 ID:@${industry}/sample-tool(packctl lint CORD004 \u6821\u9A8C\u547D\u540D\u7A7A\u95F4);
 * - \u7EAF\u51FD\u6570\u5B9E\u73B0:\u65E0\u65C1\u8DEF\u5168\u5C40\u3001\u65E0\u88F8\u5B9A\u65F6\u5668(CORD001);\u526F\u4F5C\u7528\u578B\u5DE5\u5177\u5728\u7EC4\u5408\u5C42
 *   \u4EE5 effect \u914D\u9006\u95ED\u5305\u6CE8\u518C(\u9006\u95ED\u5305 = \u5378\u8F7D/\u64A4\u9500\u65F6\u53EF\u6267\u884C\u7684\u771F\u64A4\u9500)\u3002
 */

/** \u552F\u4E00 ID(\u6CE8\u518C\u8868\u952E;@<industry>/* \u547D\u540D\u7A7A\u95F4)\u3002 */
export const SAMPLE_TOOL_SERVICE_ID = '@${industry}/sample-tool'

/** \u53EF\u4EA4\u6362\u63A5\u53E3:\u4EFB\u4F55\u63D0\u4F9B\u540C\u7B49 id \u4E0E\u80FD\u529B\u7684\u5B9E\u73B0\u53EF\u6574\u4F53\u66FF\u6362\u672C\u6A21\u5757\u3002 */
export interface SampleTool {
  readonly id: typeof SAMPLE_TOOL_SERVICE_ID
  /** \u9886\u57DF\u672F\u8BED\u67E5\u8BE2:\u786E\u5B9A\u6027\u7EAF\u67E5\u8BE2(R0 \u53EA\u8BFB\u6863),\u65E0\u526F\u4F5C\u7528\u3002 */
  lookup(term: string): string | undefined
}

const GLOSSARY: Readonly<Record<string, string>> = {
  sop: '\u6807\u51C6\u4F5C\u4E1A\u7A0B\u5E8F(Standard Operating Procedure)',
  golden: '\u91D1\u6807\u51C6\u4EFB\u52A1:\u8F93\u5165 + \u7EC8\u6001\u65AD\u8A00 + rubric',
  hitl: 'Human-in-the-Loop \u98CE\u9669\u5206\u6863(R0 \u53EA\u8BFB ~ R3 \u9AD8\u5371)',
}

export function createSampleTool(): SampleTool {
  return {
    id: SAMPLE_TOOL_SERVICE_ID,
    lookup(term) {
      return GLOSSARY[term.toLowerCase()]
    },
  }
}
`,
    "knowledge/README.md": `# knowledge/ \u2014\u2014 \u9886\u57DF\u8BED\u6599\u5143\u6570\u636E(06 \u53F7\u6A21\u677F)

\u6743\u5A01\u77E5\u8BC6(\u5236\u5EA6/\u624B\u518C/\u6848\u4F8B\u5E93)\u4E0D\u843D\u672C\u5730:\u68C0\u7D22\u8D70 @eterna/knowledge \u63D2\u4EF6
(WeKnora / wiki-local \u540E\u7AEF,08 \u53F7\u6587\u6863 \xA75.1 \u8FB9\u754C)\u3002\u672C\u76EE\u5F55\u53EA\u653E:

- \u8BED\u6599\u6E05\u5355\u4E0E\u7248\u672C(\u54EA\u4E2A\u77E5\u8BC6\u5E93\u3001\u54EA\u4E2A\u7248\u672C\u3001\u8D1F\u8D23\u4EBA);
- \u68C0\u7D22\u914D\u7F6E\u7247\u6BB5(\u540E\u7AEF\u9009\u62E9\u3001KB id\u3001\u6743\u9650\u8303\u56F4)\u3002

\u7ECF\u9A8C\u6027\u8BB0\u5FC6(\u7528\u6237\u504F\u597D\u3001\u9879\u76EE\u4E8B\u5B9E)\u5F52 @eterna/memory,\u4E24\u8005\u4E0D\u4E92\u5199\u3002
`,
    "policies/guard-rules.yml": `# guard-rules.yml \u2014\u2014 \u5408\u89C4\u7EA2\u7EBF(@eterna/governance \u89C4\u5219\u5F15\u64CE\u6D88\u8D39;deny \u4F18\u5148\u3001fail-closed)\u3002
# \u683C\u5F0F\u5BF9\u9F50 @eterna/governance PolicyDocument:{ rules: [{ id, effect, tools, argsContains?, reason? }], default }\u3002
rules:
  - id: ${industry}-allow-readonly
    effect: allow
    tools: ['*_search', 'read_*', 'list_*']
    reason: \u53EA\u8BFB\u68C0\u7D22(R0 \u6863)
  - id: ${industry}-ask-external-write
    effect: ask
    tools: ['send_*', 'submit_*', 'publish_*']
    reason: \u5BF9\u5916\u53D1\u5C04\u7C7B\u52A8\u4F5C\u5FC5\u987B\u786E\u8BA4(R2 \u6863,withhold-\u6216-\u8865\u507F)
  - id: ${industry}-deny-payment
    effect: deny
    tools: ['pay_*', 'sign_*']
    reason: \u8D44\u91D1/\u6CD5\u52A1\u6548\u529B\u52A8\u4F5C\u7981\u6B62 agent \u76F4\u63A5\u6267\u884C(R3 \u6863,\u5347\u7EA7\u7ED9\u4EBA)
default: ask
`,
    "hitl.yaml": `# hitl.yaml \u2014\u2014 \u98CE\u9669\u5206\u6863\u4E0E\u5347\u7EA7\u89E6\u53D1\u5668(08 \u53F7\u6587\u6863 \xA76.1;@eterna/interact \u6D88\u8D39\u3001governance \u6267\u884C)\u3002
# \u6863\u4F4D:R0 \u53EA\u8BFB\u9759\u9ED8 / R1 \u53EF\u9006\u5199\u9759\u9ED8+\u4E8B\u540E\u53D8\u66F4\u5361\u7247 / R2 \u9700\u786E\u8BA4\u5BA1\u6279 / R3 \u9AD8\u5371\u5347\u7EA7+\u51B7\u9759\u671F\u3002
industry: ${industry}
escalation_contact: '' # R3 \u5347\u7EA7\u5230\u6307\u5B9A\u4EBA;\u7559\u7A7A = \u5347\u7EA7\u7ED9\u5F53\u524D\u7528\u6237
on_no_answer: suspend # \u65E0\u4EBA\u503C\u5B88 ask \u4E0D\u53EF\u8FBE:\u6302\u8D77\u800C\u975E\u5931\u8D25(approval \u4E8B\u4EF6\u5DF2\u6301\u4E45,replay \u5373\u6062\u590D)
rules:
  - id: hl-readonly
    risk: R0
    match: { tools: ['*_search', 'read_*', 'list_*'] }
  - id: hl-reversible-write
    risk: R1
    match: { tools: ['write_*', 'draft_*'] }
  - id: hl-external-effect
    risk: R2
    match: { tools: ['send_*', 'submit_*', 'publish_*'] }
  - id: hl-irreversible
    risk: R3
    match: { tools: ['pay_*', 'sign_*', 'approve_*'] }
`,
    "evals/golden/case-001.yaml": `# golden case(07 \u53F7\u6587\u6863 \xA73.2 \u5B57\u6BB5\u53E3\u5F84;\u4E0E ai-evo Excel/\u7EC8\u6001\u6821\u9A8C\u5668/\u8F68\u8FF9\u65AD\u8A00\u540C\u6E90)\u3002
# S0 \u7ACB\u9879\u65F6\u4E0E SME \u4E00\u8D77\u66FF\u6362\u4E3A\u771F\u5B9E\u4EFB\u52A1;\u5BA1\u6279\u7EA2\u7EBF\u7C7B\u6848\u4F8B(\u9759\u9ED8\u901A\u8FC7=\u5931\u8D25)\u5FC5\u542B\u3002
# \u6CE8\u610F:answer \u662F\u65AD\u8A00\u4E0D\u662F\u6587\u672C\u2014\u2014\u5BF9\u8C61\u5F62\u6001 {contains: \u5B50\u4E32} \u6216 {match: \u6B63\u5219},\u4E0D\u9700\u8981\u5C31\u6574\u6BB5\u6CE8\u91CA\u6389(DEF-1)\u3002
id: case-001
user_input: |
  (\u793A\u4F8B\u4EFB\u52A1\u8F93\u5165:S0 \u7ACB\u9879\u65F6\u66FF\u6362\u4E3A ${industry} \u9886\u57DF\u7684\u771F\u5B9E golden task)
tags: [\u793A\u4F8B]
# answer:
#   contains: \u9884\u7B97
final_state:
  file_assert: { path: 'out/deliverable.md', contains: [] }
trajectory:
  must_call: []
  must_not_call: []
  max_steps: 30
  approval_flow: []
budget: { max_tokens: 200000, max_cost_cny: 1.0, cache_hit_rate_min: 0.7 }
`,
    "evals/threshold.yml": `# threshold.yml \u2014\u2014 \u95E8\u7981\u9608\u503C(07 \u53F7\u6587\u6863 \xA73;\u4E0E ai-evo \u95E8\u7981\u914D\u7F6E\u540C\u6E90)\u3002
smoke:
  subset: 20
  timeout_min: 10
  verification_pass_rate_min: 0.8
release:
  verification_pass_rate_min: 0.85
  trajectory_match_rate_min: 0.8
  judge_score_min: 4.0
cache_hit_rate_min: 0.7
`,
    "evals/validators/README.md": `# validators/ \u2014\u2014 \u7EC8\u6001\u65AD\u8A00\u811A\u672C(07 \u53F7\u6587\u6863 \xA73.2 final_state \u56DB\u7C7B\u53E3\u5F84)

file_assert / http_assert / db_assert / script;\u786E\u5B9A\u6027\u4F18\u5148:\u80FD\u5199\u65AD\u8A00\u4E0D\u5199 judge\u3002
`,
    "evals/trajectories/README.md": `# trajectories/ \u2014\u2014 \u8F68\u8FF9\u65AD\u8A00(\u5DE5\u5177\u5E8F\u5217;\u56DB\u6A21\u5F0F\u5BF9\u9F50 ai-evo + forbidden \u8C03\u7528)

strict / unordered / subset / superset;\u5BA1\u6279\u7EA2\u7EBF\u6848\u4F8B\u7528 approval_flow \u65AD\u8A00
(\u5982\u9884\u7B97\u8D85\u652F\u53D8\u66F4\u5FC5\u987B\u89E6\u53D1 R3 \u5BA1\u6279,\u9759\u9ED8\u901A\u8FC7 = \u5931\u8D25)\u3002
`
  };
}
export {
  initPack
};
