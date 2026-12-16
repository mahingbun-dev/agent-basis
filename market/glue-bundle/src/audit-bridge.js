import { AUDIT_SERVICE_ID } from "./vendor/audit/index.js";
function reportToAudit(ctx, detail) {
  const audit = ctx.reflect.get(AUDIT_SERVICE_ID, false);
  audit?.report(detail);
}
export {
  reportToAudit
};
