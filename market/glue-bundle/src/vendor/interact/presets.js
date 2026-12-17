import { stringify } from "yaml";
import { InteractConfigError } from "./errors.js";
const RESERVED_PRESET_NAMES = ["custom", "auto"];
const GRADE_PRESET_BUNDLES = {
  R0: { sandbox: "read-only", approval: "never" },
  R1: { sandbox: "workspace-write", approval: "never" },
  R2: { sandbox: "workspace-write", approval: "ask" },
  R3: { sandbox: "workspace-write", approval: "ask" }
};
const GRADE_SUFFIX = {
  R0: "r0-readonly",
  R1: "r1-reversible",
  R2: "r2-confirm",
  R3: "r3-highrisk"
};
const GRADE_PRESENTATION = {
  R0: { name: "\u53EA\u8BFB", description: "\u68C0\u7D22/\u8BFB\u6587\u4EF6\u9759\u9ED8\u6267\u884C;\u4EFB\u4F55\u5347\u7EA7\u8BF7\u6C42\u786E\u5B9A\u6027\u62D2\u7EDD" },
  R1: { name: "\u53EF\u9006\u5199", description: "\u5DE5\u4F5C\u533A\u5185\u5199\u9759\u9ED8\u6267\u884C,\u4E8B\u540E diff \u5361\u7247;\u5347\u7EA7\u8BF7\u6C42\u786E\u5B9A\u6027\u62D2\u7EDD" },
  R2: { name: "\u9700\u786E\u8BA4", description: "\u4E0D\u53EF\u9006\u52A8\u4F5C\u4E0E\u5BF9\u5916\u53D1\u5C04\u8D70\u5BCC\u4E0A\u4E0B\u6587\u5BA1\u6279\u5361\u7247" },
  R3: { name: "\u9AD8\u5371", description: "\u5BA1\u6279+\u5347\u7EA7\u6307\u5B9A\u4EBA+\u4E8C\u6B21\u786E\u8BA4(\u51B7\u9759\u671F\u53EF\u9009);\u5347\u7EA7\u4E0E\u51B7\u9759\u671F\u7531 interact \u5C42\u6267\u884C" }
};
function generatePresetArtifact(hitl, options = {}) {
  const prefix = options.namePrefix ?? "eterna";
  if (prefix === "") throw new InteractConfigError("namePrefix \u4E0D\u80FD\u4E3A\u7A7A");
  const gradeToPreset = {};
  const presets = {};
  for (const grade of Object.keys(GRADE_SUFFIX)) {
    const presetName = `${prefix}-${GRADE_SUFFIX[grade]}`;
    if (RESERVED_PRESET_NAMES.includes(presetName)) {
      throw new InteractConfigError(`\u751F\u6210\u7684\u9884\u8BBE\u540D "${presetName}" \u649E\u4E0A EternaAgent \u4FDD\u7559\u540D(custom/auto),\u8BF7\u6362 namePrefix`);
    }
    gradeToPreset[grade] = presetName;
    presets[presetName] = {
      ...GRADE_PRESET_BUNDLES[grade],
      name: GRADE_PRESENTATION[grade].name,
      description: GRADE_PRESENTATION[grade].description
    };
  }
  const defaultPreset = gradeToPreset[hitl.defaultGrade];
  return { plugin: "@deepseek-ai/dsh-permission-presets", config: { presets, defaultPreset }, gradeToPreset };
}
function renderPresetYaml(artifact) {
  return stringify([
    {
      name: artifact.plugin,
      config: {
        presets: artifact.config.presets,
        defaultPreset: artifact.config.defaultPreset
      }
    }
  ]);
}
export {
  GRADE_PRESET_BUNDLES,
  RESERVED_PRESET_NAMES,
  generatePresetArtifact,
  renderPresetYaml
};
