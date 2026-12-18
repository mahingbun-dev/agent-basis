#!/usr/bin/env node
/**
 * profile patch 移植(2026-11-19,自 entrypoint 内联脚本抽出并补「用户新增 LLM provider」保留)。
 *
 * 背景:ensure_rendered 的哈希门控在模板变更(镜像升级)时重渲染 cordis.patch.yml。
 * 渲染产物同时承载两层语义:
 *   - 模板默认(产品随镜像发布的行与 config);
 *   - 用户层(设置页写回的行 config——dsh-config-editor 把整份 entry config 写进本文件)。
 * 重渲染必须把用户层里「只属于用户」的部分搬过去,否则升级即静默丢用户配置。
 * 2026-11-19 生产实证:用户在设置页新增的 baidu-token-plan 路由,在模板变更重渲染后
 * 消失;存量会话 modelSelection.lastUsed 仍指向它,dsh-llm 逐轮以 NO_ADAPTER
 * 「未为提供者注册适配器」失败(会话从此无法运行,页面只显示一句英文码)。
 *
 * 移植面(窄而可证,文本级行操作 + provider/行 config 语义三方合并、幂等):
 *   1. 顶层行的显式 disabled: 标记——插件启停跨升级持久(历史行为,逐字保留);
 *   2. 仅存在于旧文件的顶层行(整块逐字搬,前提是行形状经 rowShapeError 判定可安全追加)。
 *      2026-12-02 扩容:原守卫只认「纯标量形状」(缩进 2 的 `key: 非空值`),设置页写入的
 *      带 config 嵌套行(典型:`- id: ui-theme / config: {preference: dark}`)被判为形状
 *      可疑而丢弃——生产实证「每次部署后主题都回默认」。现改为结构校验:行内每行必须是
 *      缩进 ≥2 的映射项/序列项/注释或块标量正文,末尾悬挂 `key:`(截断写特征)与顶层散行
 *      仍拒收(整块逐字追加,才能保住主题这类一层嵌套的持久化设置)。
 *      同 providers 的既知局限:无「上一版模板」快照,模板主动删除过的行会被旧渲染复活,
 *      需管理员在设置页/插件页手动清一次;
 *   3. llm-pi-ai 行 config.providers 的用户层——含用户新增 provider 与对模板既有
 *      provider 的修改,分两种情形:
 *      - 有上一版模板快照(entrypoint 每次重渲染后落 .rendered.cordis.patch.template.snapshot):
 *        providers 逐项三方合并(base=上一版模板/old=旧渲染/tpl=新模板)——
 *        旧值=上一版模板(用户未改)→ 新模板值落地(模型目录升级照常传播);
 *        旧值≠上一版模板(用户改过)→ 用户修改保留,且用户没碰的其它字段仍取新模板值
 *        (嵌套对象递归合并,数组按整项、冲突以用户为准);用户新增的 provider 整块搬入;
 *        用户删除的模板 provider 不再复活;模板主动删除的 router 若用户未改过则不再复活
 *        (改过的仍保留,避免存量会话 NO_ADAPTER)。
 *      - 无上一版模板快照(存量卷首启;快照机制上线前的旧卷):退回旧口径——模板既有路由
 *        以模板值为准(局部修改重置),但用户新增的 provider 仍整块保留。
 *      2026-12-18 实证:用户在设置页修改既有 provider(如 deepseek/opendesign 的 baseURL/
 *      模型列表)后,rc.3 升级重渲染把该行 config 整块按模板重置——修改「重启即丢」。
 *      本次改为沿用上一版模板快照做语义级三方合并(不依赖注释/换行文本),保留修改并
 *      继续落地未改字段的模板更新。provider 块重新序列化会丢掉该块内注释(仅限被用户
 *      修改过的 provider;未改的仍逐字保留模板原文与注释)。
 *   4. manifest 模式:dsh.profile 块整体保留旧文件值(bundles 选择跨升级持久,历史行为)。
 *   5. 模板根级行的用户配置修改(当前仅 agent-default-model,设置-模型「默认模型」):
 *      同样按上一版模板快照做三方合并(旧=快照→新模板默认落地;旧≠快照→用户选择保留),
 *      避免用户改了默认模型后在下次模板变更(升级)被重置回模板值。
 *
 * 纪律:Fail-closed——任何结构定位失败只跳过该项并记日志,不炸 boot(保模板默认);
 * 模板/旧文件不可读 exit 1,entrypoint 侧 `|| cp` 回落直拷模板(与历史行为一致)。
 *
 * 用法:node transplant-profile.mjs <模板路径> <旧渲染产物路径> <patch|manifest>
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const TAG = '[entrypoint] 移植'
/** Root-level LLM carrying row whose user-added providers must survive re-renders. */
const LLM_ROW_ID = 'llm-pi-ai'

const log = (msg) => console.log(`${TAG}: ${msg}`)

/** Split text lines into top-level patch blocks (col-0 `- ` starts a block). */
function splitBlocks(lines) {
  const out = []
  let start = -1
  for (let i = 0; i <= lines.length; i++) {
    const line = i < lines.length ? lines[i] : '- '
    if (/^- /.test(line) && start >= 0) {
      out.push({ lines: lines.slice(start, i), start, end: i })
      start = -1
    }
    if (i < lines.length && /^- /.test(line)) start = i
  }
  return out
}

/** Root block id (`- id: x` at col 0), or null for non-entry blocks. */
const blockId = (blockLines) => {
  const m = /^- id: (\S+)\s*$/.exec(blockLines[0])
  return m === null ? null : m[1]
}

/** Explicit `  disabled: true|false` inside one block; null when unset. */
function explicitDisabled(blockLines) {
  for (const line of blockLines.slice(1)) {
    const m = /^ {2}disabled: (true|false)\s*$/.exec(line)
    if (m !== null) return m[1]
  }
  return null
}

const isBlank = (line) => line.trim() === ''
const indentOf = (line) => /^( *)/.exec(line)[1].length

/** Span of a root block by id, in the given line array. */
function rowSpanOf(lines, id) {
  for (const block of splitBlocks(lines)) {
    if (blockId(block.lines) === id) return { start: block.start, end: block.end }
  }
  return null
}

/** Span of the `providers:` key inside one root block (first match), plus its key indent. */
function providersSpanOf(lines, row) {
  for (let i = row.start; i < row.end; i++) {
    const m = /^( *)providers:[ \t]*$/.exec(lines[i])
    if (m !== null && m[1].length >= 2) return { start: i, keyIndent: m[1].length + 2, end: row.end }
  }
  return null
}

/**
 * Map of provider entries: key -> line span. An entry owns blank lines and all lines
 * indented deeper than the key, and ends before the next line at the key indent or shallower.
 */
function providerEntriesOf(lines, providers) {
  const entries = new Map()
  let i = providers.start + 1
  while (i < providers.end) {
    const m = /^( *)([A-Za-z0-9][\w.-]*):[ \t]*$/.exec(lines[i])
    if (m === null || m[1].length !== providers.keyIndent) {
      i++
      continue
    }
    const key = m[2]
    let j = i + 1
    while (j < providers.end) {
      const line = lines[j]
      if (!isBlank(line) && indentOf(line) <= providers.keyIndent) break
      j++
    }
    let last = j
    while (last > i + 1 && isBlank(lines[last - 1])) last--
    entries.set(key, { start: i, end: last })
    i = j
  }
  return entries
}

/** Shift a copied provider block from one key indent to another (blank lines untouched). */
function reindent(lines, delta) {
  if (delta === 0) return lines
  return lines.map((line) => {
    if (isBlank(line)) return line
    const indent = indentOf(line)
    return `${' '.repeat(Math.max(0, indent + delta))}${line.slice(indent)}`
  })
}

let yamlModule
/** Resolve the YAML library from the repo deps or the kernel's bundled copy. */
function loadYaml() {
  if (yamlModule !== undefined) return yamlModule
  const req = createRequire(import.meta.url)
  const attempt = (fn) => {
    try { return fn() } catch { return null }
  }
  yamlModule = attempt(() => req('yaml'))
    ?? attempt(() => createRequire(req.resolve('@deepseek-ai/dsh/package.json'))('yaml'))
    ?? attempt(() => createRequire('/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json')('yaml'))
  return yamlModule
}

const YAML_JS_TAG = [{ tag: 'tag:yaml.org,2002:js', resolve: (value) => value }]
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Structural equality over YAML-derived values (object key order independent). */
function deepEqual(a, b) {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) return a.length === b.length && a.every((value, i) => deepEqual(value, b[i]))
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
}

/**
 * Three-way merge of one provider config: base=previous template, old=old render,
 * ours=new template. Unchanged-old adopts the new template; unchanged-template keeps
 * the user value; both-changed merges nested maps and lets the user win conflicts.
 * Arrays are atomic: a user-edited list stays the user's list.
 */
function mergeConfigValue(base, oldValue, newValue) {
  if (deepEqual(oldValue, base)) return newValue
  if (deepEqual(newValue, base)) return oldValue
  if (deepEqual(oldValue, newValue)) return oldValue
  if (isRecord(oldValue) && isRecord(newValue)) {
    const baseObj = isRecord(base) ? base : {}
    const merged = {}
    for (const key of Object.keys(newValue)) {
      const value = mergeConfigValue(
        Object.hasOwn(baseObj, key) ? baseObj[key] : undefined,
        Object.hasOwn(oldValue, key) ? oldValue[key] : undefined,
        newValue[key],
      )
      if (value !== undefined) merged[key] = value
    }
    for (const key of Object.keys(oldValue)) {
      if (Object.hasOwn(newValue, key)) continue
      const value = mergeConfigValue(
        Object.hasOwn(baseObj, key) ? baseObj[key] : undefined,
        oldValue[key],
        undefined,
      )
      if (value !== undefined) merged[key] = value
    }
    return merged
  }
  return oldValue
}

/** Parse one provider entry's YAML block into its JS value; null on structural/parse failure. */
function parseProviderEntry(yamlLib, lines, entry, keyIndent, label) {
  const dedented = []
  for (let i = entry.start; i < entry.end; i++) {
    const line = lines[i]
    if (isBlank(line)) {
      dedented.push('')
      continue
    }
    if (indentOf(line) < keyIndent) {
      log(`WARNING ${label} provider 块缩进异常,跳过移植`)
      return null
    }
    dedented.push(line.slice(keyIndent))
  }
  try {
    const parsed = yamlLib.parse(`${dedented.join('\n')}\n`, { customTags: YAML_JS_TAG })
    if (!isRecord(parsed) || Object.keys(parsed).length !== 1) return null
    return Object.values(parsed)[0]
  } catch (err) {
    log(`WARNING 解析 ${label} provider 失败,跳过移植:${err?.message ?? err}`)
    return null
  }
}

/** Serialize a merged provider map back into indented YAML lines under `key:`. */
function renderProviderEntry(yamlLib, key, value, keyIndent) {
  if (!isRecord(value)) return null
  let body
  try {
    body = yamlLib.stringify(value, { lineWidth: 0, aliasDuplicateObjects: false }).replace(/\n+$/, '')
  } catch (err) {
    log(`WARNING 序列化 ${key} provider 失败,跳过移植:${err?.message ?? err}`)
    return null
  }
  const pad = ' '.repeat(keyIndent)
  const padBody = ' '.repeat(keyIndent + 2)
  return [
    `${pad}${key}:`,
    ...body.split('\n').map((line) => (line.trim() === '' ? '' : `${padBody}${line}`)),
  ]
}

/** Apply disjoint line replacements/insertions in one pass (indices refer to original lines). */
function applyLineOps(lines, ops) {
  if (ops.length === 0) return lines
  const sorted = [...ops].sort((a, b) => a.start - b.start || a.end - b.end)
  const out = []
  let cursor = 0
  for (const op of sorted) {
    if (op.start < cursor) {
      log(`WARNING provider 行编辑重叠(忽略一处),保持模板值`)
      continue
    }
    out.push(...lines.slice(cursor, op.start), ...op.lines)
    cursor = op.end
  }
  out.push(...lines.slice(cursor))
  return out
}

/** Root rows whose user-edited config is preserved via the same previous-template 3-way merge. */
const PRESERVED_ROW_CONFIGS = ['agent-default-model']

/** Span of a root row's block `config:` subtree (indent 2 key, children deeper). */
function rowConfigSpanOf(lines, row) {
  let start = -1
  for (let i = row.start + 1; i < row.end; i++) {
    if (/^ {2}config:[ \t]*$/.test(lines[i])) {
      start = i
      break
    }
  }
  if (start < 0) return null
  let end = start + 1
  while (end < row.end) {
    const line = lines[end]
    if (isBlank(line)) {
      let next = end + 1
      while (next < row.end && isBlank(lines[next])) next++
      if (next >= row.end || indentOf(lines[next]) <= 2) break
      end = next
      continue
    }
    if (indentOf(line) <= 2) break
    end++
  }
  while (end > start + 1 && isBlank(lines[end - 1])) end--
  return { start, end }
}

/** Parse one root row's `config:` block; null on parse/shape failure. */
function parseRowConfig(yamlLib, lines, span, label) {
  const body = lines.slice(span.start, span.end).map((line) => {
    if (isBlank(line)) return ''
    return indentOf(line) >= 2 ? line.slice(2) : line
  }).join('\n')
  try {
    const parsed = yamlLib.parse(`${body}\n`, { customTags: YAML_JS_TAG })
    if (!isRecord(parsed) || !Object.hasOwn(parsed, 'config')) return null
    return parsed.config
  } catch (err) {
    log(`WARNING 解析 ${label} 行 config 失败,跳过移植:${err?.message ?? err}`)
    return null
  }
}

/** Serialize a merged row config back into `  config:` + indented YAML lines. */
function renderRowConfig(yamlLib, value) {
  if (!isRecord(value)) return null
  let body
  try {
    body = yamlLib.stringify(value, { lineWidth: 0, aliasDuplicateObjects: false }).replace(/\n+$/, '')
  } catch (err) {
    log(`WARNING 序列化行 config 失败,跳过移植:${err?.message ?? err}`)
    return null
  }
  return ['  config:', ...body.split('\n').map((line) => (line.trim() === '' ? '' : `    ${line}`))]
}

/**
 * Preserve user edits to config of selected template-owned root rows (3-way with the
 * previous template snapshot). Unmodified old config adopts the new template value.
 */
function reconcileRowConfigs(templateLines, oldLines, previousTemplateLines) {
  const mergedRows = []
  if (previousTemplateLines === null) return mergedRows
  const yamlLib = loadYaml()
  if (yamlLib === null) return mergedRows
  for (const rowId of PRESERVED_ROW_CONFIGS) {
    const tplRow = rowSpanOf(templateLines, rowId)
    const oldRow = rowSpanOf(oldLines, rowId)
    const prevRow = rowSpanOf(previousTemplateLines, rowId)
    if (tplRow === null || oldRow === null || prevRow === null) continue
    const tplSpan = rowConfigSpanOf(templateLines, tplRow)
    const oldSpan = rowConfigSpanOf(oldLines, oldRow)
    const prevSpan = rowConfigSpanOf(previousTemplateLines, prevRow)
    if (tplSpan === null || oldSpan === null || prevSpan === null) continue
    const tplCfg = parseRowConfig(yamlLib, templateLines, tplSpan, `新模板 ${rowId}`)
    const oldCfg = parseRowConfig(yamlLib, oldLines, oldSpan, `旧文件 ${rowId}`)
    const prevCfg = parseRowConfig(yamlLib, previousTemplateLines, prevSpan, `上一版模板 ${rowId}`)
    if (tplCfg === null || oldCfg === null || prevCfg === null) continue
    if (deepEqual(oldCfg, prevCfg)) continue // user untouched: template default lands
    const merged = mergeConfigValue(prevCfg, oldCfg, tplCfg)
    if (deepEqual(merged, tplCfg)) continue
    const rendered = renderRowConfig(yamlLib, merged)
    if (rendered === null) continue
    templateLines.splice(tplSpan.start, tplSpan.end - tplSpan.start, ...rendered)
    mergedRows.push(rowId)
  }
  return mergedRows
}

/**
 * Reconcile llm-pi-ai providers between template, old render and previous template:
 * preserve user-added routes, three-way merge user edits on template routes, and honor
 * user deletions when the snapshot proves the previous template owned the route.
 * Mutates `templateLines` in place; returns what changed for logging/tests.
 */
function reconcileProviders(templateLines, oldLines, previousTemplateLines) {
  const result = { preserved: [], merged: [], removed: [] }
  const templateRow = rowSpanOf(templateLines, LLM_ROW_ID)
  const oldRow = rowSpanOf(oldLines, LLM_ROW_ID)
  if (templateRow === null || oldRow === null) {
    if (oldRow !== null) log(`WARNING 新模板无 ${LLM_ROW_ID} 行,用户新增 provider 无法移植`)
    return result
  }
  const templateProviders = providersSpanOf(templateLines, templateRow)
  const oldProviders = providersSpanOf(oldLines, oldRow)
  if (templateProviders === null || oldProviders === null) {
    if (oldProviders !== null) log(`WARNING 新模板 ${LLM_ROW_ID} 行无 providers 键,用户新增 provider 无法移植`)
    return result
  }
  const templateEntries = providerEntriesOf(templateLines, templateProviders)
  const oldEntries = providerEntriesOf(oldLines, oldProviders)

  let prevProviders = null
  let prevEntries = new Map()
  if (previousTemplateLines !== null) {
    const prevRow = rowSpanOf(previousTemplateLines, LLM_ROW_ID)
    if (prevRow !== null) {
      prevProviders = providersSpanOf(previousTemplateLines, prevRow)
      if (prevProviders !== null) prevEntries = providerEntriesOf(previousTemplateLines, prevProviders)
    }
  }

  const yamlLib = loadYaml()
  if (yamlLib === null) {
    log('WARNING 未找到 yaml 解析库,既有 provider 修改按旧口径让位模板(用户新增仍保留)')
  }

  const ops = []
  const removedKeys = new Set()

  if (yamlLib !== null) {
    for (const [key, tplEntry] of templateEntries) {
      const oldEntry = oldEntries.get(key)
      if (oldEntry === undefined) {
        if (prevEntries.has(key)) {
          // Previous template owned this provider and the old render dropped it: user deleted it.
          removedKeys.add(key)
          result.removed.push(key)
          ops.push({ start: tplEntry.start, end: tplEntry.end, lines: [] })
        }
        continue
      }
      const inPrev = prevEntries.has(key)
      if (!inPrev && previousTemplateLines === null) continue // legacy no-snapshot fallback: template wins
      const tplObj = parseProviderEntry(yamlLib, templateLines, tplEntry, templateProviders.keyIndent, `新模板 ${key}`)
      const oldObj = parseProviderEntry(yamlLib, oldLines, oldEntry, oldProviders.keyIndent, `旧文件 ${key}`)
      if (tplObj === null || oldObj === null) continue
      let baseObj
      if (inPrev) {
        const prevEntry = prevEntries.get(key)
        baseObj = parseProviderEntry(yamlLib, previousTemplateLines, prevEntry, prevProviders.keyIndent, `上一版模板 ${key}`)
        if (baseObj === null) continue
        if (deepEqual(oldObj, baseObj)) continue // user untouched: template update lands
      } else {
        // User-added route that the new template now also declares: old wins conflicts.
        baseObj = undefined
      }
      const merged = mergeConfigValue(baseObj, oldObj, tplObj)
      if (deepEqual(merged, tplObj)) continue
      const rendered = renderProviderEntry(yamlLib, key, merged, templateProviders.keyIndent)
      if (rendered === null) continue
      ops.push({ start: tplEntry.start, end: tplEntry.end, lines: rendered })
      result.merged.push(key)
    }
  }

  const copies = []
  for (const [key, oldEntry] of oldEntries) {
    if (templateEntries.has(key)) continue
    if (prevEntries.has(key) && yamlLib !== null) {
      // Template dropped this route in the new version. Honor the removal unless the user
      // had modified it (then keep it: sessions may still reference it).
      const oldObj = parseProviderEntry(yamlLib, oldLines, oldEntry, oldProviders.keyIndent, `旧文件 ${key}`)
      const prevObj = parseProviderEntry(yamlLib, previousTemplateLines, prevEntries.get(key), prevProviders.keyIndent, `上一版模板 ${key}`)
      if (oldObj !== null && prevObj !== null && deepEqual(oldObj, prevObj)) {
        log(`跳过已被新模板删除的 LLM provider ${key}(模板主动移除且用户未修改)`)
        continue
      }
    }
    copies.push(key)
  }
  if (copies.length > 0) {
    const surviving = [...templateEntries.entries()].filter(([key]) => !removedKeys.has(key))
    const lastTemplate = surviving.at(-1)
    const insertAt = lastTemplate === undefined ? templateProviders.start + 1 : lastTemplate[1].end
    const block = []
    for (const key of copies) {
      const entry = oldEntries.get(key)
      const copied = reindent(oldLines.slice(entry.start, entry.end), templateProviders.keyIndent - oldProviders.keyIndent)
      block.push('', ...copied)
    }
    ops.push({ start: insertAt, end: insertAt, lines: block })
    result.preserved.push(...copies)
  }

  if (ops.length > 0) {
    const next = applyLineOps(templateLines, ops)
    templateLines.splice(0, templateLines.length, ...next)
  }
  return result
}

/**
 * 判定一个「仅存在于旧文件」的顶层行能否逐字追加进新模板。
 *
 * 2026-12-02(主题设置重启即丢):原实现只认「缩进 2 的 key: 非空标量」,把设置页写入的
 * 嵌套 config 行整块丢弃——`- id: ui-theme / config: {preference: dark}` 就是这一类,
 * 生产每次部署后主题回到默认。实测 configEditor 对「没有根级同名行的插件」一律在文件
 * 末尾追加这种带嵌套 config 的行(dsh-config-editor lib/index.js:97-100 只认根级非
 * insert 行,insert 块内挂载的插件必然走追加),所以受影响的远不止主题:任何 insert
 * 挂载插件的设置都会在升级时静默丢失。
 *
 * 现改为结构校验(不再按形状窄收):
 *   - 续行必须缩进 ≥2,或为空行/顶格注释;
 *   - 缩进必须构成合法阶梯(只允许「深一档」或「退回到栈上某档」,不允许跳到未开档的
 *     浅缩进——那是两个不同 YAML 节点被拼在一起的特征);
 *   - 末尾悬挂 `key:` 或空序列项 `- `(半截写/截断特征)拒收——追加后会被解析成 null,
 *     静默改变语义。
 * 通过校验的行整块(含注释、块标量正文、!!js 表达式)逐字追加,与重渲染前内容一致。
 * @param blockLines - 旧文件里的顶层块(首行 `- id: x` 已由 blockId 校验)。
 * @returns 拒收原因;可安全追加时为 null。
 */
function rowShapeError(blockLines) {
  const tail = [...blockLines]
  while (tail.length > 0 && tail[tail.length - 1].trim() === '') tail.pop()
  if (tail.length < 2) return null // 只有 `- id: x`:合法(裸禁用/启用标记行)
  const stack = [2]
  /** 上一行的缩进与其值是否为标量(标量后禁止再加深——块映射键必须同缩进)。 */
  let prevIndent = 0
  let prevScalar = false
  /** 块标量正文区间(`|`/`>` 之后任意缩进都是内容,不做结构判定)。 */
  let blockScalarIndent = -1
  for (let i = 1; i < tail.length; i++) {
    const line = tail[i]
    if (isBlank(line)) continue
    if (blockScalarIndent >= 0) {
      if (indentOf(line) > blockScalarIndent) continue
      blockScalarIndent = -1
    }
    if (/^#/.test(line)) continue // 顶格注释:YAML 忽略,追加无害
    const indent = indentOf(line)
    if (indent < 2) return `第 ${i + 1} 行顶格散行`
    if (prevScalar && indent > prevIndent) return `第 ${i + 1} 行在标量值后加深缩进`
    while (stack.length > 1 && indent < stack[stack.length - 1]) stack.pop()
    const top = stack[stack.length - 1]
    if (indent > top) stack.push(indent)
    else if (indent < top) return `第 ${i + 1} 行缩进 ${indent} 未回到任何已开档位`
    prevIndent = indent
    // `key: |` / `key: >` / `key: |-`:其后是块标量正文。
    const blockScalar = /:\s*[|>][+-]?\s*$/.test(line)
    if (blockScalar) blockScalarIndent = indent
    // 标量值判定:`key: 非空文本` 或 `- 非空文本`(不含引号内冒号的复杂情形,
    // 那一类交给 YAML 自身;此处只拦明显非法结构)。
    prevScalar = !blockScalar && /^\s*(?:-\s+)?[^:#][^:]*:\s*\S/.test(line) === true
      || /^\s*-\s+\S/.test(line)
  }
  // 截断特征:最后一行是空值键或空序列项——嵌套内容缺失,追加即静默改成 null。
  const last = tail[tail.length - 1]
  if (/^\s*(-\s*|[A-Za-z_$][\w.$-]*:\s*)$/.test(last)) return '末行悬挂键值(疑似截断)'
  return null
}

/**
 * Marker transplant (disabled flags, user-only top-level rows, manifests) on template lines.
 * @param templateLines - new template lines (mutated in place).
 * @param oldLines - previous rendered patch lines.
 * @param previousTemplateLines - template that produced `oldLines` when known; a row the
 *   previous template owned but the new template dropped is template-owned and must NOT be
 *   resurrected from the old render. When unknown (legacy volumes, first upgrade) every
 *   user-only row is kept — the documented trade-off.
 */
function transplantMarkers(templateLines, oldLines, previousTemplateLines) {
  const template = splitBlocks(templateLines)
  const old = splitBlocks(oldLines)
  const templateById = new Map()
  for (const block of template) {
    const id = blockId(block.lines)
    if (id !== null && !templateById.has(id)) templateById.set(id, block)
  }
  const previousTemplateIds = new Set()
  if (previousTemplateLines !== null) {
    for (const block of splitBlocks(previousTemplateLines)) {
      const id = blockId(block.lines)
      if (id !== null) previousTemplateIds.add(id)
    }
  }
  const edits = []
  for (const block of old) {
    const id = blockId(block.lines)
    if (id === null) continue
    const oldDisabled = explicitDisabled(block.lines)
    const templateBlock = templateById.get(id)
    if (templateBlock !== undefined) {
      if (oldDisabled === null) continue
      if (explicitDisabled(templateBlock.lines) === oldDisabled) continue
      let replaced = false
      for (let k = 1; k < templateBlock.lines.length; k++) {
        if (/^ {2}disabled: /.test(templateBlock.lines[k])) {
          edits.push({ at: templateBlock.start + k, kind: 'replace', text: `  disabled: ${oldDisabled}` })
          replaced = true
          break
        }
      }
      if (!replaced) edits.push({ at: templateBlock.start + 1, kind: 'insertBefore', text: `  disabled: ${oldDisabled}` })
      continue
    }
    // 仅存于旧文件:新模板没有这一行。两种来源——用户写入(设置页对 insert 挂载插件
    // 的 config 追加)与「旧模板有、新模板删」。有上一版模板快照时按 id 区分;无快照
    // (本机制上线前的存量卷)一律保留,宁可多留一次也不丢用户的主题/模型选择。
    // llm-pi-ai 例外:它是根级覆写行,用户新增 provider 由 preserveUserProviders 窄移植,
    // 整块追加会与模板 providers 重复,故这里跳过。
    if (id === LLM_ROW_ID) continue
    if (previousTemplateIds.has(id)) {
      log(`跳过已被新模板删除的行 ${id}(模板主动移除,不复活)`)
      continue
    }
    const appended = [...block.lines]
    while (appended.length > 0 && appended[appended.length - 1].trim() === '') appended.pop()
    // 整块逐字搬(含嵌套 config):行形状经结构校验,见 rowShapeError 头注。
    const shapeError = rowShapeError(appended)
    if (shapeError === null) {
      edits.push({ at: -1, kind: 'append', text: appended.join('\n') })
    } else {
      log(`WARNING 跳过仅存于旧文件的行 ${id}(${shapeError};半截结构不搬)`)
    }
  }
  for (const edit of edits.sort((a, b) => b.at - a.at)) {
    if (edit.kind === 'replace') templateLines[edit.at] = edit.text
    else if (edit.kind === 'insertBefore') templateLines.splice(edit.at, 0, edit.text)
    else {
      templateLines.push('')
      for (const line of edit.text.split('\n')) templateLines.push(line)
    }
  }
  return edits.length
}

/**
 * Pure patch-mode transplant; returns the rendered text plus what was preserved.
 * @param tplText - new template text.
 * @param oldText - previous rendered patch text.
 * @param prevTemplateText - template behind `oldText` when known (guards against
 *   resurrecting rows the new template intentionally removed).
 */
export function transplantPatch(tplText, oldText, prevTemplateText = null) {
  const templateLines = tplText.split('\n')
  while (templateLines.length > 0 && templateLines[templateLines.length - 1] === '') templateLines.pop()
  const oldLines = oldText.split('\n')
  const previousTemplateLines = prevTemplateText === null ? null : prevTemplateText.split('\n')
  const edits = transplantMarkers(templateLines, oldLines, previousTemplateLines)
  const mergedRows = reconcileRowConfigs(templateLines, oldLines, previousTemplateLines)
  const { preserved, merged, removed } = reconcileProviders(templateLines, oldLines, previousTemplateLines)
  templateLines.push('')
  return { text: templateLines.join('\n'), edits, preserved, merged, removed, mergedRows }
}

/** Manifest-mode transplant: keep the old `dsh` block (bundle choices survive upgrades). */
export function transplantManifest(tplText, oldText) {
  const tpl = JSON.parse(tplText)
  let old = null
  try {
    old = JSON.parse(oldText)
  } catch { /* 旧文件坏:弃移植 */ }
  if (old !== null && old.dsh !== null && typeof old.dsh === 'object') tpl.dsh = old.dsh
  return `${JSON.stringify(tpl, null, 2)}\n`
}

function main() {
  const [tplPath, dstPath, mode, prevTemplateArg] = process.argv.slice(2)
  if (tplPath === undefined || dstPath === undefined || mode === undefined) {
    console.error(`${TAG}: 用法: transplant-profile.mjs <模板路径> <旧渲染产物路径> <patch|manifest> [上一版模板路径|--]`)
    process.exit(1)
  }
  let tplText
  try {
    tplText = readFileSync(tplPath, 'utf8')
  } catch (err) {
    console.error(`${TAG}: 模板不可读(${tplPath}):${err?.message ?? err}`)
    process.exit(1)
  }
  let prevTemplateText = null
  if (prevTemplateArg !== undefined && prevTemplateArg !== '--') {
    try {
      prevTemplateText = readFileSync(prevTemplateArg, 'utf8')
    } catch { /* 快照不可读:按「无快照」处理,退回一律保留 */ }
  }
  const oldText = readFileSync(dstPath, 'utf8') // 调用点已确认存在;不可读即 exit 1 走直拷回落
  if (mode === 'manifest') {
    writeFileSync(dstPath, transplantManifest(tplText, oldText))
    return
  }
  if (mode !== 'patch') {
    console.error(`${TAG}: 未知模式 ${mode}(仅 patch|manifest)`)
    process.exit(1)
  }
  const { text, edits, preserved, merged, removed, mergedRows } = transplantPatch(tplText, oldText, prevTemplateText)
  writeFileSync(dstPath, text)
  log(`标记 ${edits} 处${preserved.length > 0 ? ` | 保留用户新增 LLM provider: ${preserved.join(',')}` : ''}${merged.length > 0 ? ` | 合并用户修改 LLM provider: ${merged.join(',')}` : ''}${removed.length > 0 ? ` | 按用户删除移除 LLM provider: ${removed.join(',')}` : ''}${mergedRows.length > 0 ? ` | 合并用户修改的模板行: ${mergedRows.join(',')}` : ''}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()