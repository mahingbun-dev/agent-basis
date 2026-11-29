/**
 * @eterna/domain-expert 公共导出面。
 *
 * DSH loader 取 `default`(漏写即静默不装载)——本文件必须保留 default 导出。
 */
export {
  defineDomainExpertPlugin,
  type DomainExpertPluginConfig,
  type DomainExpertService,
} from './plugin.ts'
export { TOOL_NAMES, createDomainExpertTools, type ToolDeps } from './tools.ts'
export {
  artifactsOf,
  sessionIdOf,
  type TenantArtifactMountResult,
  type TenantArtifactRow,
  type TenantArtifactsFace,
  type TenantArtifactsPaths,
} from './paths.ts'
export { scaffoldPack, type ScaffoldInput, type ScaffoldResult } from './scaffold.ts'
export { parseSkillFrontmatter, resolveInside, validatePackDir, withinDir } from './validate.ts'
export {
  CONTROL_PLANE_PREFIXES,
  DOMAIN_EXPERT_PLUGIN_NAME,
  DOMAIN_EXPERT_PRESET_ID,
  DOMAIN_PACKS_DIR,
  isControlPlanePlugin,
  MAX_PERSONA_BYTES,
  MAX_PLUGIN_ROWS,
  MAX_PRESETS,
  MAX_ROW_BYTES,
  MAX_WRITE_BYTES,
  SLUG_PATTERN,
  type PackDshManifest,
  type PackManifest,
  type PackPluginRow,
  type PackPresetSpec,
  type ValidationIssue,
  type ValidationResult,
} from './types.ts'

import { defineDomainExpertPlugin } from './plugin.ts'

/** DSH loader 入口(漏 default 即静默不装载)。 */
export default defineDomainExpertPlugin()
