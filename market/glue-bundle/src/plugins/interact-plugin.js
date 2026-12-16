import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInteract, disposeInteract } from "../vendor/interact/index.js";
const ETERNA_INTERACT_PLUGIN_NAME = "eterna-interact";
const INTERACT_PLUGIN_SERVICE_ID = "interact";
const DEFAULT_HITL_YAML = "default_grade: R2\non_no_answer: suspend\nrules: []\n";
function defineInteractPlugin(config = {}) {
  return {
    name: ETERNA_INTERACT_PLUGIN_NAME,
    apply(ctx) {
      const hitlYaml = config.hitlYaml ?? readHitlYaml(config.hitlPath ?? join(process.cwd(), ".eterna/hitl.yaml"));
      const interact = createInteract({
        hitlYaml,
        ...config.ask !== void 0 && { ask: config.ask },
        ...config.signals !== void 0 && { signals: config.signals },
        ...config.presetNamePrefix !== void 0 && { presetNamePrefix: config.presetNamePrefix }
      });
      const disposeService = ctx.provide(INTERACT_PLUGIN_SERVICE_ID, interact);
      return () => {
        disposeInteract(interact);
        disposeService();
      };
    }
  };
}
function readHitlYaml(hitlPath) {
  if (!existsSync(hitlPath)) return DEFAULT_HITL_YAML;
  return readFileSync(hitlPath, "utf8");
}
var interact_plugin_default = defineInteractPlugin();
export {
  DEFAULT_HITL_YAML,
  ETERNA_INTERACT_PLUGIN_NAME,
  INTERACT_PLUGIN_SERVICE_ID,
  interact_plugin_default as default,
  defineInteractPlugin
};
