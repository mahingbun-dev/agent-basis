import { join } from "node:path";
import { AuditProjector, defaultPiiPatterns, PiiFilter } from "../governance/index.js";
import { DailyFileAuditSink } from "./daily-sink.js";
import { queryAuditRecords } from "./query.js";
import { AUDIT_ID, AUDIT_SERVICE_ID } from "./service.js";
const AUDIT_PLUGIN_NAME = "eterna-audit";
function defaultAuditDir() {
  return join(process.cwd(), ".eterna");
}
function defineAuditPlugin(config = {}) {
  return {
    name: AUDIT_PLUGIN_NAME,
    apply(ctx) {
      const dir = config.dir ?? defaultAuditDir();
      const filePrefix = config.filePrefix ?? "audit-";
      const gov = ctx.reflect.get("governance", false);
      const pii = gov?.pii ?? new PiiFilter(config.piiPatterns ?? defaultPiiPatterns());
      const trail = new AuditProjector({
        sinks: [new DailyFileAuditSink(dir, filePrefix), ...config.extraSinks ?? []],
        pii,
        ...config.argsPreviewLimit !== void 0 ? { argsPreviewLimit: config.argsPreviewLimit } : {}
      });
      const world = {
        id: AUDIT_ID,
        trail,
        query: (filter) => queryAuditRecords({ dir, filePrefix, filter }),
        report: (detail) => trail.reportGovernance(detail)
      };
      const provide = ctx.provide(AUDIT_SERVICE_ID, world);
      const offEvent = ctx.on("session/event", (_session, event) => {
        world.trail.projectEvent(event);
      });
      return () => {
        offEvent();
        void world.trail.flush().catch(() => {
        });
        provide();
      };
    }
  };
}
var plugin_default = defineAuditPlugin();
export {
  AUDIT_PLUGIN_NAME,
  plugin_default as default,
  defaultAuditDir,
  defineAuditPlugin
};
