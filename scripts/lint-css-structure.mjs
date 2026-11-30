#!/usr/bin/env node
/**
 * CSS 结构检查(2026-11-30 事故后的护栏)。
 *
 * ## 抓的缺陷类
 * 样式模板里**某条规则只剩选择器、体丢了**,只剩一个左花括号。文件看起来
 * 仍是"合法 CSS"(CSS Nesting 会让它解析成功),解析器一声不响,但**后面所有
 * 同级规则都被当成它的嵌套子规则**,整族样式失效。
 *
 * 真实案例:0.2.10 合并提交 3822970e 在 `packages/access/src/client/styles.ts`
 * 留下 `.ea-mcp-tab[data-active="true"] {`,把其后的 150 条规则(含整个 `.ern-*`
 * 公告弹窗族)全部吞掉。表现为:390 窄屏公告弹窗变成 5544px 高的无样式长条、
 * 底部按钮滚不到;桌面端弹窗没有遮罩、没有对话框边框。CI 全绿,线上带病两周。
 *
 * ## 为什么不是"括号计数"
 * 括号计数只发现"未闭合",发现不了"闭合了但位置错":一条空壳规则后面跟一条
 * 多余 `}`,总数照样平衡。本脚本按**块的首个 token**判定:非 at-rule 的块,
 * 体必须以声明(`prop: value;`)开头;以选择器开头 = 体丢了,后面的规则被
 * 吞进嵌套。
 *
 * ## 本仓从不使用 CSS 嵌套
 * 所有样式都是扁平的。所以"块里直接放选择器"在本仓**只有一种成因**:写错。
 * 若将来真要引入嵌套,把这个检查改成白名单放行即可(但那时请先加 `.ern-*`
 * 这类整族样式的"存活断言",见下)。
 *
 * 用法:node scripts/lint-css-structure.mjs
 * 退出码:0 通过 / 1 有结构问题
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 插值占位符(用不可出现在 CSS 里的 sentinel,便于识别与剔除)。 */
const INTERP = '\u0000I\u0000'

/**
 * 把 `${...}` 插值换成 sentinel。模板里 `${PAGE} h1 {`、`{${LIGHT}${SHARED}}`
 * 都是合法写法:`PAGE` 展开成选择器前缀,`LIGHT` 展开成整段声明。占位符保留
 * 换行以免行号漂移,其它字符压成一个 sentinel,便于后面精确剔除。
 */
function maskInterpolations(text) {
  let out = ''
  let i = 0
  while (i < text.length) {
    if (text[i] === '$' && text[i + 1] === '{') {
      let depth = 1
      let j = i + 2
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth += 1
        else if (text[j] === '}') depth -= 1
        j += 1
      }
      const inner = text.slice(i, j)
      const newlines = inner.replace(/[^\n]/g, '')
      out += INTERP + newlines
      i = j
      continue
    }
    out += text[i]
    i += 1
  }
  return out
}

/** 去掉注释但保留换行,行号不漂。 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
}

/**
 * 找出源码里的 CSS 模板块。
 *
 * 判据分两层,先看**声明位置**再看内容:
 *
 * 1. 位置判据:模板字符串的右边界后面紧跟分号/换行/`}`(即它是赋值右侧),
 *    且前面能回溯到 `const X = ` / `css` 标记。注释片段永远不满足——注释
 *    没有赋值上下文。这是最可靠的一层。
 * 2. 内容判据:块里要有 `selector {` 形态且至少一条声明 `prop: value;`。
 *
 * 2026-11-30 教训:只用"内容像不像 CSS"的启发式会在两个方向翻车——太松时
 * 把 adviser/index.ts 的模块头注释(里面有 `ctx.slots.register({ name: ...`)
 * 当成样式块;太紧时(要求每处花括号前都是纯选择器字符)又会漏掉真样式块。
 * 锚定赋值上下文后两个方向都稳。
 */
function extractCssBlocks(src) {
  const blocks = []
  const masked = maskInterpolations(src)
  // 模板字符串右边界后只允许空白/分号/逗号/右括号/换行 + 注释,即"表达式结束"
  const re = /`([^`\\]*(?:\\.[^`\\]*)*)`\s*(?=[;,)\n]|$)/gs
  let m
  while ((m = re.exec(masked)) !== null) {
    const body = m[1]
    if (!body.includes('{') || !body.includes(':')) continue
    // 块内容必须有 `selector {` 形态
    const looksCss = /(^|\n)\s*(?:@media|@container|@supports|@keyframes|@layer|@font-face|[^\s{};:][^{};]*\{)/.test(body)
    if (!looksCss) continue
    // 必须有至少一条 CSS 声明(prop: value;)——散文/注释片段没有声明
    if (!/(^|\n|;|\{)\s*[a-zA-Z-]+\s*:\s*[^;{}]+;/.test(body)) continue
    /**
     * 不用"出现汉字就排除"来挡散文:真 CSS 里本来就有中文选择器
     * (`button[aria-label^="添加插件"]`,2026-11-30 实测把这个文件整块误杀,
     * 而它恰好就是被修的 access/styles.ts)。散文判据交给上面两条:
     * 没有 `selector {` 形态、没有声明、且模板右边界不是表达式结束。
     */
    const startLine = src.slice(0, m.index + 1).split('\n').length
    blocks.push({ body, startLine })
  }
  return blocks
}

function lineOf(text, index) {
  let line = 1
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') line += 1
  return line
}

/**
 * 结构检查。返回问题列表(字符串,已带 文件:行号)。
 * `fileLabel` 只用于输出。
 */
function checkStructure(css, fileLabel, startLine) {
  const issues = []
  const text = stripComments(css)
  // 帧栈:每帧记录 { prelude, bodyStart, isAtRule }
  const stack = []
  let segStart = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '{') {
      const prelude = text.slice(segStart, i).trim()
      // `${PAGE} @media (...)` 这类:插值占了"选择器前缀"位,判定前先剔除 sentinel
      const barePrelude = prelude.split(INTERP).join('').trim()
      stack.push({
        prelude: barePrelude,
        openIdx: i,
        bodyStart: i + 1,
        isAtRule: barePrelude.startsWith('@'),
      })
      segStart = i + 1
    } else if (ch === '}') {
      const frame = stack.pop()
      if (frame === undefined) {
        issues.push(`${fileLabel}:${startLine + lineOf(text, i) - 1} 多余的 }`)
        segStart = i + 1
        continue
      }
      // 体里首个非空白内容(剔除插值 sentinel)
      const body = text.slice(frame.bodyStart, i)
      const firstToken = body.split(INTERP).join('').replace(/^\s+/, '')
      if (firstToken !== '') {
        const declOk = /^(?:--[\w-]+|[a-zA-Z-]+)\s*:/.test(firstToken) || firstToken.startsWith('/*')
        /**
         * 关键判定:非 at-rule 的块,体必须以声明开头。
         *
         * 特意**不**放行"体里直接出现 @media"——那正是 0.2.10 那条残片的形态:
         *   .ea-mcp-tab[data-active="true"] {
         *   @media (...) { ... }
         * 若放行,原缺陷会被当成"合法的嵌套 at-rule"漏过去(2026-11-30 实测:
         * 第一版检查器就漏了)。本仓扁平写法的 at-rule 永远在顶层,放宽只会
         * 让空壳规则有藏身处。
         */
        if (!frame.isAtRule && !declOk) {
          const line = startLine + lineOf(text, frame.openIdx) - 1
          issues.push(
            `${fileLabel}:${line} 规则体不是声明(选择器 ${JSON.stringify(frame.prelude.slice(0, 80))} / 体首 ${JSON.stringify(firstToken.slice(0, 60))})。`
            + '成因通常是"只剩下选择器、体丢了";后面的同级规则会被 CSS Nesting 吞成子规则,整族样式静默失效。',
          )
        }
      }
      segStart = i + 1
    }
  }
  for (const frame of stack) {
    const line = startLine + lineOf(text, frame.openIdx) - 1
    issues.push(`${fileLabel}:${line} 未闭合的 { (选择器 ${JSON.stringify(frame.prelude.slice(0, 80))})`)
  }
  return issues
}

/** 扫描面:packages/* 下所有含 CSS 字样导出的样式文件(与 lint-ui-tokens 同口径)。 */
function collectStyleFiles() {
  const files = []
  const walk = (dir) => {
    let names
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (name === 'node_modules' || name === 'lib' || name === 'dist') continue
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.(ts|tsx|js|mjs)$/.test(name)) continue
      /**
       * 扫描面:文件名像样式的**全收**,其余文件只在内容里含 `const xxxStyles`
       * / `injectXxxStyles` 时才收。
       *
       * 为什么不能只靠文件名:2026-11-30 实测 `session-eval/src/client/
       * BusinessMetricsSection.tsx` 里有 22 个 CSS 模板块却不叫 styles——
       * 只按文件名筛会整块漏检。宁可多读几个文件(全仓样式相关不到 30 个),
       * 也不能让"名字不叫 styles 的样式"成为护栏盲区。
       */
      if (/style|theme|tokens|css/i.test(basename(name))) {
        files.push(full)
        continue
      }
      let head
      try {
        head = readFileSync(full, 'utf8')
      } catch {
        continue
      }
      if (/inject[A-Za-z]*Styles|const\s+[A-Z_]*CSS\b|const\s+\w*Styles\s*=/.test(head)) files.push(full)
    }
  }
  let pkgs = []
  try {
    pkgs = readdirSync(join(root, 'packages'))
  } catch {
    return files
  }
  for (const pkg of pkgs) walk(join(root, 'packages', pkg, 'src'))
  return files
}

const files = collectStyleFiles()
const issues = []
let blocksScanned = 0
for (const file of files) {
  let src
  try {
    src = readFileSync(file, 'utf8')
  } catch {
    continue
  }
  const label = relative(root, file)
  for (const block of extractCssBlocks(src)) {
    blocksScanned += 1
    issues.push(...checkStructure(block.body, label, block.startLine))
  }
}

if (issues.length > 0) {
  console.error(`CSS 结构检查失败(${issues.length} 项):`)
  for (const issue of issues) console.error(`- ${issue}`)
  process.exit(1)
}
console.log(`CSS 结构检查通过:${files.length} 个样式文件 ${blocksScanned} 个 CSS 块,无空壳规则/未闭合块。`)
