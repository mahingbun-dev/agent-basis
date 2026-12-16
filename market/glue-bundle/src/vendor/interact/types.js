const RISK_GRADES = ["R0", "R1", "R2", "R3"];
function globToRegExp(glob) {
  let source = "";
  for (const ch of glob) {
    if (ch === "*") {
      source += ".*";
    } else if (ch === "?") {
      source += ".";
    } else {
      source += escapeRegExpChar(ch);
    }
  }
  return new RegExp(`^${source}$`, "u");
}
function escapeRegExpChar(ch) {
  return /[.*+?^${}()|[\]\\]/u.test(ch) ? `\\${ch}` : ch;
}
const globCache = /* @__PURE__ */ new Map();
function matchGlob(name, glob) {
  let re = globCache.get(glob);
  if (re === void 0) {
    re = globToRegExp(glob);
    globCache.set(glob, re);
  }
  return re.test(name);
}
function matchAnyGlob(name, globs) {
  return globs.some((glob) => matchGlob(name, glob));
}
function stableStringify(value) {
  return JSON.stringify(sortValue(value));
}
function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (typeof value === "object" && value !== null) {
    const record = {};
    for (const key of Object.keys(value).sort()) {
      record[key] = sortValue(value[key]);
    }
    return record;
  }
  return value;
}
export {
  RISK_GRADES,
  globToRegExp,
  matchAnyGlob,
  matchGlob,
  stableStringify
};
