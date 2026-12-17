/**
 * 目标 dsh 版本单一读取点(WP1.13):
 * 事实源 = 根 package.json devDependencies['@deepseek-ai/dsh'](精确版),
 * 缺失/非精确时回退 pnpm-workspace.yaml catalog['@deepseek-ai/dsh'];不读产品 VERSION。
 * 演示/冒烟脚本允许经 env 覆盖(默认 ETERNA_DSH_VERSION)。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** pnpm-workspace.yaml catalog 段的 @deepseek-ai/dsh 精确版本(缺失返回 undefined)。 */
export function readCatalogDshVersion(repoRoot) {
  const lines = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8').split('\n')
  const start = lines.findIndex((line) => /^catalog:\s*$/.test(line))
  if (start === -1) return undefined
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\S/.test(line)) break
    const match = line.match(/^\s{2}'?@deepseek-ai\/dsh'?\s*:\s*([^\s#]+)\s*(?:#.*)?$/)
    if (match !== null && EXACT_VERSION_RE.test(match[1])) return match[1]
  }
  return undefined
}

/**
 * 解析目标 dsh 精确版本。
 * @param {string} repoRoot - 仓库根目录。
 * @param {{ envName?: string, allowEnvOverride?: boolean }} [options] - 环境覆盖配置。
 * @returns {string} 精确版本串(如 `0.3.0-rc.2`)。
 */
export function resolveTargetDshVersion(repoRoot, options = {}) {
  const { envName = 'ETERNA_DSH_VERSION', allowEnvOverride = true } = options
  if (allowEnvOverride) {
    const override = process.env[envName]?.trim()
    if (override !== undefined && override !== '') {
      if (!EXACT_VERSION_RE.test(override)) throw new Error(`${envName} 必须是精确版本,实得 ${override}`)
      return override
    }
  }
  let rootSpec
  try {
    rootSpec = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).devDependencies?.['@deepseek-ai/dsh']
  } catch {
    /* 回退 catalog */
  }
  if (typeof rootSpec === 'string' && EXACT_VERSION_RE.test(rootSpec)) return rootSpec
  try {
    const catalog = readCatalogDshVersion(repoRoot)
    if (catalog !== undefined) return catalog
  } catch {
    /* 下方统一报错 */
  }
  throw new Error(`无法从根 package.json devDependencies["@deepseek-ai/dsh"] 或 pnpm-workspace.yaml catalog 解析目标 dsh 版本 (${repoRoot})`)
}
