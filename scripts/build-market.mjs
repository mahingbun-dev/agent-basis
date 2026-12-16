/**
 * T21:生成面向插件市场的自包含分发 bundle(market/glue-bundle/ 与 market/pack-bundle/)。
 *
 * 为什么必须"自包含 + 编译成 JS",两层原因(均经实测):
 * 1) pnpm 11 默认 blockExoticSubdeps:git 安装的包,其**子依赖**不允许 git/file 等
 *    exotic 协议。仓库里 glue 依赖 @eterna/{governance,memory,knowledge}(workspace:*),
 *    直接以 packages/glue 为 path 安装报 ERR_PNPM_WORKSPACE_PKG_NOT_FOUND;
 *    改成 git 钉标签子依赖又报 ERR_PNPM_EXOTIC_SUBDEP。正解 = vendor 源码自包含。
 * 2) Node 的 type stripping 不支持 node_modules 下的 .ts(ERR_UNSUPPORTED_NODE_MODULES_
 *    TYPE_STRIPPING)。file: 链接(profile packages/ 目录)能跑 .ts,git 安装落在
 *    node_modules 里就必须是 .js。正解 = esbuild 编译,产物只含 .js。
 *
 * 用法:node scripts/build-market.mjs   (在仓库根执行)
 * 任一一致性断言失败 → 非零退出(门禁用)。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveTargetDshVersion } from './dsh-target-version.mjs'

const root = resolve(import.meta.dirname, '..')
// 目标 dsh 版本事实源 = 根 package.json devDependencies('@deepseek-ai/dsh',精确版);
// 市场 peer range 以目标版本为下限(预发布参与匹配,见 app-boot evaluatePluginCompatibility)。
let DSH_TARGET_VERSION
try {
  DSH_TARGET_VERSION = resolveTargetDshVersion(root, { allowEnvOverride: false })
} catch (error) {
  console.error(`build-market: ${error.message}`)
  process.exit(1)
}
const DSH_PEER_RANGE = `>=${DSH_TARGET_VERSION}`
// esbuild 是 @eterna/panel 的 devDep(catalog:),不在仓库根——从 panel 上下文解析
const esbuildUrl = pathToFileURL(createRequire(join(root, 'packages', 'panel', 'package.json')).resolve('esbuild'))
const { build } = await import(esbuildUrl.href)

const fail = (message) => { console.error(`build-market: ${message}`); process.exit(1) }

function readdirDeep(dir) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) files.push(...readdirDeep(join(dir, entry.name)))
    else files.push(join(dir, entry.name))
  }
  return files
}

/** esbuild 逐文件编译(保留模块结构)。注意:多入口非 bundle 模式下 esbuild 不改写显式
 * `.ts` 相对 import(实测保留 `../vendor/x/index.ts`),需后处理改成 `.js`。 */
async function compileTree(stageDir, outDir) {
  const entries = readdirDeep(stageDir).filter(file => file.endsWith('.ts'))
  if (entries.length === 0) fail(`${stageDir} 无 .ts 入口`)
  await build({
    entryPoints: entries,
    outdir: outDir,
    outbase: stageDir,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    logLevel: 'warning',
  })
  // 后处理:相对 import 的 .ts → .js(esbuild 多入口模式不做这件事)
  for (const file of readdirDeep(outDir)) {
    if (!file.endsWith('.js')) continue
    const text = readFileSync(file, 'utf8')
    const fixed = text.replace(/(\.\.?\/[^'"]+?)\.ts(["'])/g, '$1.js$2')
    if (fixed !== text) writeFileSync(file, fixed)
  }
  // 断言:产物不允许残留相对 .ts import
  for (const file of readdirDeep(outDir)) {
    if (!file.endsWith('.js')) continue
    if (/\.\.?\/[^'"]+?\.ts["']/.test(readFileSync(file, 'utf8'))) fail(`${file} 残留相对 .ts import`)
  }
  return entries.length
}

/** 断言:编译产物 .js 不残留 @eterna/* 模块引用(exotic 子依赖禁令的门禁)。 */
function assertNoEternaImports(dir) {
  for (const file of readdirDeep(dir)) {
    if (!file.endsWith('.js')) continue
    const text = readFileSync(file, 'utf8')
    if (/(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)["']@eterna\//.test(text)) {
      fail(`${file} 残留 @eterna/* 模块引用`)
    }
  }
}

/** 工作区 @eterna 包清单(packages/* 与 tools/*,pnpm-workspace 两处 glob)。 */
function loadWorkspacePackages() {
  const packages = new Map()
  for (const base of ['packages', 'tools']) {
    const baseDir = join(root, base)
    if (!existsSync(baseDir)) continue
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(baseDir, entry.name)
      const manifestPath = join(dir, 'package.json')
      if (!existsSync(manifestPath)) continue
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (typeof manifest.name !== 'string' || !manifest.name.startsWith('@eterna/')) continue
      packages.set(manifest.name, { name: manifest.name, dir, manifest, srcDir: join(dir, 'src') })
    }
  }
  return packages
}

/** @eterna/<pkg>[/<subpath>] 说明符 → 工作区包 TS 源文件(按 package.json exports)。 */
function resolveEternaSource(specifier, packages) {
  const parts = specifier.split('/')
  const packageName = `${parts[0]}/${parts[1]}`
  const subpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.'
  const pkg = packages.get(packageName)
  if (pkg === undefined) fail(`无法解析模块 ${specifier}: 未知工作区包 ${packageName}`)
  const exportsField = pkg.manifest.exports
  let target
  if (typeof exportsField === 'string' && subpath === '.') target = exportsField
  else if (exportsField !== null && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    const entry = exportsField[subpath]
    target = typeof entry === 'string' ? entry : (entry?.import ?? entry?.default)
  }
  if (typeof target !== 'string') fail(`无法解析模块 ${specifier}: ${packageName} 未导出 ${subpath}`)
  const file = resolve(pkg.dir, target)
  if (!file.startsWith(pkg.srcDir + sep) || !file.endsWith('.ts')) {
    fail(`无法 vendor ${specifier}: 出口 ${target} 不是包内 src/*.ts`)
  }
  if (!existsSync(file)) fail(`缺少模块源 ${relative(root, file)} (${specifier})`)
  return { pkg, file }
}

/** 用 esbuild 只解析 import/export 说明符(全部 external,不解析不落盘),给出文件 → 说明符表。 */
async function parseImportSpecifiers(files) {
  const result = await build({
    entryPoints: files,
    outdir: join(root, 'market', '.stage-glue-probe'),
    absWorkingDir: root,
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    external: ['*'],
    metafile: true,
    logLevel: 'silent',
  })
  const parsed = new Map()
  for (const [input, meta] of Object.entries(result.metafile.inputs)) {
    parsed.set(resolve(root, input), meta.imports.map(item => item.path))
  }
  return parsed
}

/**
 * 从 glue 源收集服务端模块闭包:相对 .ts 与 @eterna/* 出口按真实 import 边递归,
 * 只收 TS 服务端源(不拷贝 client/UI 目录,自然隔离 @eterna/ui 等浏览器半边)。
 */
async function collectGlueClosure(glueSrc, packages) {
  const entries = readdirDeep(glueSrc).filter(file => file.endsWith('.ts'))
  if (entries.length === 0) fail(`${glueSrc} 无 .ts 源`)
  const importsByFile = new Map()
  const discovered = new Set(entries.map(file => resolve(file)))
  const pending = new Set(discovered)
  while (pending.size > 0) {
    const batch = [...pending]
    pending.clear()
    const parsed = await parseImportSpecifiers(batch)
    for (const file of batch) {
      const specs = parsed.get(file)
      if (specs === undefined) fail(`无法解析 ${relative(root, file)} 的 import 表`)
      importsByFile.set(file, specs)
      for (const spec of specs) {
        let target
        if (spec.startsWith('.')) {
          target = resolve(dirname(file), spec)
          if (!target.endsWith('.ts') || !existsSync(target)) {
            fail(`${relative(root, file)} 导入的本地模块不存在或不是 TS 源: ${spec}`)
          }
        } else if (spec.startsWith('@eterna/')) {
          target = resolveEternaSource(spec, packages).file
        } else {
          continue
        }
        if (!discovered.has(target)) {
          discovered.add(target)
          pending.add(target)
        }
      }
    }
  }
  return { files: discovered, importsByFile }
}

/** 源文件在 stage 的布局:glue 自身平铺 src/,@eterna 包按名字进 src/vendor/<pkg>/。 */
function stagedPathOf(file, packages, glueSrc) {
  const glueRel = relative(glueSrc, file)
  if (glueRel !== '' && !glueRel.startsWith('..') && !isAbsolute(glueRel)) {
    return `src/${glueRel.split(sep).join('/')}`
  }
  for (const pkg of packages.values()) {
    const rel = relative(pkg.srcDir, file)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
    const shortName = pkg.name.slice('@eterna/'.length)
    if (shortName.includes('/') || shortName === '') fail(`无法 vendor 包名 ${pkg.name}`)
    return `src/vendor/${shortName}/${rel.split(sep).join('/')}`
  }
  fail(`源文件不在工作区 src 内: ${relative(root, file)}`)
}

/** 把文本里的 @eterna/* 模块说明符改写成相对暂存路径(仅 import/export/require 说明符位)。 */
function rewriteEternaSpecifiers(text, rewrites) {
  return text.replace(
    /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"])(@eterna\/[^'"]+)\2/g,
    (whole, lead, quote, spec) => {
      const target = rewrites.get(spec)
      return target === undefined ? whole : `${lead}${quote}${target}${quote}`
    },
  )
}

async function buildGlue() {
  const out = join(root, 'market', 'glue-bundle')
  const stage = join(root, 'market', '.stage-glue')
  const glueSrc = join(root, 'packages', 'glue', 'src')

  rmSync(out, { recursive: true, force: true })
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(join(stage, 'src'), { recursive: true })

  // 自包含边界:按 glue 源真实 import 边收集服务端闭包并逐文件改写 @eterna/* 出口,
  // 只 stage 可达 TS 源(不含 client/UI);避免整包拷贝带进 @eterna/ui-react 残留。
  const packages = loadWorkspacePackages()
  const closure = await collectGlueClosure(glueSrc, packages)
  const stagedFiles = new Map()
  for (const file of closure.files) {
    const staged = stagedPathOf(file, packages, glueSrc)
    const previous = stagedFiles.get(staged)
    if (previous !== undefined && previous !== file) fail(`暂存路径冲突 ${staged}`)
    stagedFiles.set(staged, file)
  }
  for (const [staged, file] of stagedFiles) {
    const rewrites = new Map()
    for (const spec of closure.importsByFile.get(file) ?? []) {
      if (!spec.startsWith('@eterna/')) continue
      const target = resolveEternaSource(spec, packages).file
      const targetStaged = stagedPathOf(target, packages, glueSrc)
      const rel = posix.relative(posix.dirname(staged), targetStaged)
      rewrites.set(spec, rel.startsWith('.') ? rel : `./${rel}`)
    }
    const rewritten = rewriteEternaSpecifiers(readFileSync(file, 'utf8'), rewrites)
    const targetPath = join(stage, staged)
    mkdirSync(dirname(targetPath), { recursive: true })
    writeFileSync(targetPath, rewritten)
  }

  const compiled = await compileTree(stage, out)
  cpSync(join(root, 'packages', 'glue', 'cordis.patch.yml'), join(out, 'cordis.patch.yml'))
  const manifest = {
    name: '@eterna/glue',
    version: '0.0.0',
    private: true,
    type: 'module',
    description: '组合层 glue bundle(市场自包含构建,由 scripts/build-market.mjs 生成,vendor + esbuild 编译):'
      + '按 glue 源 import 闭包 vendor @eterna 服务端模块,把 governance/memory/audit/egress/channels/interact/'
      + 'tasks-access 桥接装配为真实 EternaAgent 宿主可挂载的插件。'
      + '源码见 packages/glue 及其服务端依赖;知识底座由 @eterna/knowledge-admin 单宿主提供。',
    exports: {
      '.': './src/index.js',
      './memory-plugin': './src/plugins/memory-plugin.js',
      './governance-plugin': './src/plugins/governance-plugin.js',
      './audit-plugin': './src/plugins/audit-plugin.js',
      './egress-plugin': './src/plugins/egress-plugin.js',
      './channels-plugin': './src/plugins/channels-plugin.js',
      './interact-plugin': './src/plugins/interact-plugin.js',
      './tasks-access-bridge-plugin': './src/plugins/tasks-access-bridge-plugin.js',
      './package.json': './package.json',
    },
    // @deepseek-ai/* 必须走 peerDependencies(宿主运行时自带,与 @event/pack 同款):
    // 普通依赖会因 nodeLinker:hoisted 顶掉 dsh 自带版本,实测导致宿主 tools/system-prompt
    // 行被兼容性禁用、启动失败。yaml 宿主不提供,保持普通依赖。
    dependencies: {
      'yaml': '^2.9.1',
    },
    peerDependencies: {
      '@deepseek-ai/cordis': '>=4.1.0',
      '@deepseek-ai/dsh-llm': DSH_PEER_RANGE,
      '@deepseek-ai/dsh-system-prompt': DSH_PEER_RANGE,
      '@deepseek-ai/dsh-tools': DSH_PEER_RANGE,
      '@deepseek-ai/dsh-typert-protocol': DSH_PEER_RANGE,
      '@deepseek-ai/dsh-util-values': DSH_PEER_RANGE,
    },
    dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
  }
  writeFileSync(join(out, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(join(out, 'README.md'), '# @eterna/glue 市场自包含构建\n\n由 `scripts/build-market.mjs` 生成(vendor + esbuild → JS),勿手改。\n')
  rmSync(stage, { recursive: true, force: true })

  assertNoEternaImports(out)
  const jsCount = readdirDeep(out).filter(f => f.endsWith('.js')).length
  if (jsCount !== compiled) fail(`glue 编译数不一致(js=${jsCount}, ts=${compiled})`)
  if (!existsSync(join(out, 'src', 'plugins', 'memory-plugin.js'))) fail('glue 缺 memory-plugin.js')
  console.log(`build-market: glue-bundle OK(编译 .ts ${compiled} → .js ${jsCount},零 @eterna/* import 残留)`)
}

async function buildPack() {
  const out = join(root, 'market', 'pack-bundle')
  const stage = join(root, 'market', '.stage-pack')
  const pack = join(root, 'packs', 'event-planning')
  const EXCLUDE = dirOrFile => {
    const rel = relative(pack, dirOrFile)
    return rel.startsWith('evals') || rel.startsWith('fixtures') || rel.startsWith('node_modules')
      || rel.endsWith('.test.mjs') || rel === 'tools/package.json' || rel === 'tools/run-tests.mjs'
      || rel === 'package.json' || rel === 'tsconfig.json' || rel === 'vitest.config.ts'
  }

  rmSync(out, { recursive: true, force: true })
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(stage, { recursive: true })

  // 拷贝运行时树:.ts 进 stage 待编译;非 .ts 资产(persona/policies/skills/knowledge/hitl/patch)原样进产物
  for (const file of readdirDeep(pack)) {
    if (EXCLUDE(file)) continue
    const rel = relative(pack, file)
    if (rel.endsWith('.ts')) {
      mkdirSync(join(stage, rel, '..'), { recursive: true })
      cpSync(file, join(stage, rel))
    } else {
      mkdirSync(join(out, rel, '..'), { recursive: true })
      cpSync(file, join(out, rel))
    }
  }

  const compiled = await compileTree(stage, out)
  const manifest = {
    name: '@event/pack',
    version: '0.1.0',
    private: true,
    type: 'module',
    description: '活动策划领域包(市场自包含构建,由 scripts/build-market.mjs 生成,esbuild 编译):'
      + 'persona + skills + 行业工具(含审批红线)+ policies。源码见 packs/event-planning。',
    exports: {
      '.': './tools/index.js',
      './plugin': './plugin.js',
      './package.json': './package.json',
    },
    peerDependencies: {
      '@deepseek-ai/cordis': '>=4.1.0',
      '@deepseek-ai/dsh-tools': DSH_PEER_RANGE,
    },
    dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
  }
  writeFileSync(join(out, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(join(out, 'README.md'), '# @event/pack 市场自包含构建\n\n由 `scripts/build-market.mjs` 生成(esbuild → JS),勿手改。\n')
  rmSync(stage, { recursive: true, force: true })

  assertNoEternaImports(out)
  if (!existsSync(join(out, 'plugin.js'))) fail('pack 缺 plugin.js')
  for (const asset of ['persona.md', 'hitl.yaml', 'cordis.patch.yml']) {
    if (!existsSync(join(out, asset))) fail(`pack 缺资产 ${asset}`)
  }
  console.log(`build-market: pack-bundle OK(编译 .ts ${compiled},资产齐,零 @eterna/* import 残留)`)
}

await buildGlue()
await buildPack()
console.log('build-market: 全部完成')
