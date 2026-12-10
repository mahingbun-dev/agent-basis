/**
 * 多模态目录的文件桥(`$DSH_HOME/.eterna/imagegen.catalog.json`)。
 *
 * 为什么用文件桥而不是插件 Config/profile patch(2026-12-10 实测结论):
 * - `eterna-imagegen` 在四个 profile patch 里都是 **insert 行**;configEditor 对
 *   insert 行保存设置会往 patch 末尾**追加根级行**,而部署侧 transplant 按 id
 *   只搬 `disabled:` 标记 → 追加行在下次模板重渲染时被丢弃;
 * - 入口裁剪器按 `- id`/`name:` 两行剥离主行,孤立 `config:` 块会被相邻行吸收。
 * 两条都会让用户配置**静默消失**,故与 compaction/memory 同款:配置落
 * `$DSH_HOME/.eterna/`,宿主侧读文件、DSH_HOME 语义下天然多租户隔离(单实例单目录)。
 *
 * 读写纪律:
 * - 读:**mtime+size 缓存**——每次取快照先 stat,变了才重读;文件损坏/缺失回退
 *   `DEFAULT_CATALOG`(生成永远可用,不因配置面故障而瘫痪);
 * - 写:**临时文件 + rename 原子替换**,失败抛错由端点回中文原因,绝不半写;
 * - 校验复用 catalog.ts 的 `normalizeCatalogConfig`(与前端同一条规则)。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DEFAULT_CATALOG,
  normalizeCatalogConfig,
  resolveCatalog,
  type MediaCatalog,
  type MediaCatalogConfig,
} from './catalog.ts'

/** 配置文件名(DSH_HOME 下 `.eterna/`)。 */
export const CATALOG_FILE = 'imagegen.catalog.json'

/** 目录文件路径(延迟读 env,测试可改写 DSH_HOME)。 */
export function catalogPath(): string {
  return join(process.env['DSH_HOME'] ?? process.cwd(), '.eterna', CATALOG_FILE)
}

interface CacheState {
  readonly path: string
  readonly mtimeMs: number
  readonly size: number
  readonly config: MediaCatalogConfig
}

let cache: CacheState | null = null

function readConfigFile(path: string): MediaCatalogConfig | undefined {
  if (!existsSync(path)) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return normalizeCatalogConfig(parsed)
  } catch {
    // 文件损坏/校验失败:回退内置目录。不抛——生成路径不能因配置面故障而瘫。
    return undefined
  }
}

/**
 * 读用户配置快照(mtime+size 缓存;文件变化自动热更新)。
 * @returns 用户配置;文件缺席或不可读时 undefined(=沿用种子表)。
 */
export function readCatalogConfig(): MediaCatalogConfig | undefined {
  const path = catalogPath()
  let mtimeMs: number
  let size: number
  try {
    const stat = statSync(path)
    mtimeMs = stat.mtimeMs
    size = stat.size
  } catch {
    cache = null
    return undefined
  }
  if (cache !== null && cache.path === path && cache.mtimeMs === mtimeMs && cache.size === size) return cache.config
  const config = readConfigFile(path)
  if (config === undefined) {
    cache = null
    return undefined
  }
  cache = { path, mtimeMs, size, config }
  return config
}

/** 当前生效目录(种子 + 用户配置合成;热读)。 */
export function readEffectiveCatalog(): MediaCatalog {
  return resolveCatalog(readCatalogConfig())
}

/**
 * 整份写用户配置(校验后原子落盘)。
 * @param input - 携带 models/defaultImageModel/defaultVideoModel/videoEndpoint。
 * @returns 写入后的生效目录。
 * @throws CatalogError(校验失败)/ Error(磁盘写入失败)。
 */
export function writeCatalogConfig(input: unknown): MediaCatalog {
  const config = normalizeCatalogConfig(input)
  // 保存前先跑一次合成校验:默认模型必须能落到可用项、目录不能为空(空目录
  // 会让模型选择器整组消失,属破坏性状态,拒绝而非静默接受)。
  const effective = resolveCatalog(config)
  if (effective.image.length === 0 && effective.video.length === 0) {
    throw new Error('目录不能为空:请至少保留一个模型')
  }
  const path = catalogPath()
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.tmp-${process.pid}`
  writeFileSync(temp, JSON.stringify(config, null, 2), { mode: 0o600 })
  renameSync(temp, path)
  // 缓存直接失效,下一次读按新 mtime 重建。
  cache = null
  return readEffectiveCatalog()
}

/** 清空缓存(测试/诊断用)。 */
export function resetCatalogCache(): void {
  cache = null
}

/** 内置目录(导出便于测试断言种子表不变量)。 */
export { DEFAULT_CATALOG }
