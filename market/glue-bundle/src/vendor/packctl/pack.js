import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isRecord, parseYaml } from "./util.js";
function isPackDir(dir) {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return false;
  const parsed = readPackPackageJson(dir);
  return parsed !== void 0 && parsed.dsh?.bundle !== void 0;
}
function readPackPackageJson(dir) {
  let text;
  try {
    text = readFileSync(join(dir, "package.json"), "utf8");
  } catch {
    return void 0;
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return void 0;
  }
  if (!isRecord(json) || typeof json.name !== "string") return void 0;
  const dshRaw = json.dsh;
  let dsh;
  if (isRecord(dshRaw) && isRecord(dshRaw.bundle)) {
    const patch = dshRaw.bundle.patch;
    if (typeof patch === "string" || Array.isArray(patch)) {
      const manifestVersion = typeof dshRaw.manifestVersion === "number" ? { manifestVersion: dshRaw.manifestVersion } : {};
      dsh = { ...manifestVersion, bundle: { patch } };
    }
  }
  const version = typeof json.version === "string" ? { version: json.version } : {};
  const dshField = dsh !== void 0 ? { dsh } : {};
  return { name: json.name, ...version, ...dshField };
}
function discoverPackRoots(start) {
  const abs = resolve(start);
  if (isPackDir(abs)) return [abs];
  const packsDir = join(abs, "packs");
  if (existsSync(packsDir)) {
    const roots = readdirSync(packsDir).map((entry) => join(packsDir, entry)).filter((entry) => isPackDir(entry)).sort();
    if (roots.length > 0) return roots;
  }
  const parent = join(abs, "..");
  if (parent === abs) return [];
  return discoverPackRoots(parent);
}
function collectNestedSkillMd(dirBundleRoot, packRoot, out) {
  for (const entry of readdirSync(dirBundleRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const abs = join(dirBundleRoot, entry.name);
    if (existsSync(join(abs, "SKILL.md"))) {
      out.push(relative(packRoot, join(abs, "SKILL.md")));
    }
    collectNestedSkillMd(abs, packRoot, out);
  }
}
function scanSkills(packRoot) {
  const skillsDir = join(packRoot, "skills");
  const skills = [];
  const nested = [];
  if (!existsSync(skillsDir)) return { skills, nested };
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (entry.isFile() && entry.name.endsWith(".md")) {
      const absPath = join(skillsDir, entry.name);
      skills.push({
        relPath: relative(packRoot, absPath),
        absPath,
        text: readFileSync(absPath, "utf8")
      });
    } else if (entry.isDirectory()) {
      const skillMd = join(skillsDir, entry.name, "SKILL.md");
      if (existsSync(skillMd)) {
        skills.push({
          relPath: relative(packRoot, skillMd),
          absPath: skillMd,
          text: readFileSync(skillMd, "utf8"),
          dirName: entry.name
        });
      }
      collectNestedSkillMd(join(skillsDir, entry.name), packRoot, nested);
    }
  }
  skills.sort((a, b) => a.relPath.localeCompare(b.relPath));
  nested.sort();
  return { skills, nested };
}
function listToolSources(packRoot) {
  const toolsDir = join(packRoot, "tools");
  if (!existsSync(toolsDir)) return [];
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        out.push({ relPath: relative(packRoot, abs), absPath: abs, text: readFileSync(abs, "utf8") });
      }
    }
  };
  walk(toolsDir);
  return out;
}
function readYamlFile(packRoot, relPath) {
  const absPath = join(packRoot, relPath);
  const text = readFileSync(absPath, "utf8");
  return { relPath, text, parsed: parseYaml(text) };
}
export {
  discoverPackRoots,
  isPackDir,
  listToolSources,
  readPackPackageJson,
  readYamlFile,
  scanSkills
};
