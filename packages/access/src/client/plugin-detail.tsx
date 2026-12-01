/**
 * 插件详情视图(2026-12-01 用户要求:「所有插件都能点进详情、有中文介绍」)。
 *
 * 形态与上游 bundle 详情页同构——**原地替换**页签内容 + 顶部返回面包屑,不新开
 * 弹窗、不新增独立页面入口(AGENTS.md 铁律:产品内功能一律走原生扩展点;叠层
 * 位置即语义——决策层已占输入卡上沿,详情再压一个遮罩会与之争层级)。
 *
 * 数据源分两层:
 * - 内置/恒灵插件:PLUGIN_META(标题/一句话)+ PLUGIN_DETAILS(长文)全在客户端,
 *   零网络往返、离屏也能读。
 * - 个人/共享插件:服务端 `/api/my-plugins/detail` 读插件目录里的
 *   docs/DETAIL.md → DETAIL.md → README.md,回落 manifest description
 *   (与上游 bundle 详情同一份约定,日后转 bundle 不用重写)。
 *
 * 正文渲染:自写极简 Markdown(标题/段落/列表/代码围栏/行内 code/加粗)。不复用
 * primitives 的 DetailDocument——它的 props 契约没有公开类型声明,只能手写类型
 * 影子,随上游漂移的风险大于收益;我们的正文是散文,不需要表格/图片缩放/终端块。
 */
import { useEffect, useState } from 'react'
import { PLUGIN_DETAILS, type PluginDetail } from './plugin-details.ts'
import { PluginArt } from './plugin-meta.tsx'
import { postRpc } from './rpc.ts'

/** 详情页要展示的一条插件。`builtinId` 存在即走本地目录;否则按 pluginId 拉取。 */
export interface PluginDetailSubject {
  /** 内置插件的登记 id(如 `eterna-adviser`);为 undefined 表示个人/共享插件。 */
  readonly builtinId?: string | undefined
  /** 个人/共享插件的完整 pluginId(详情 RPC 的入参)。 */
  readonly pluginId?: string | undefined
  /** 归属层:共享(转内置)插件的详情走 admin 守卫分支,服务端按它选
   *  `store.sharedPlugins()` 查找面。漏传会被当成个人插件按属主校验,admin 看
   *  自己的转内置产物也会拿到「插件不存在或不属于你」(2026-12-01 实测)。 */
  readonly scope?: 'shared' | undefined
  /** 标题(个人/共享已由调用方算出名称段)。 */
  readonly title: string
  /** 卡片上的一句话(长文未到时先显示它)。 */
  readonly description: string
  /** 状态徽标(由调用方给:已启用/已停用/红线/已转内置…)。 */
  readonly badges?: React.ReactNode | undefined
  /** manifest icon 的 data URL(个人/共享;缺席回落通用图标)。 */
  readonly icon?: string | undefined
  /** 行尾动作(开关 / 两击删除);详情视图原样呈现,不重造。 */
  readonly actions?: React.ReactNode | undefined
}

/** 详情正文的加载态:内置=同步就绪;个人/共享=异步。 */
type BodyState =
  | { readonly status: 'builtin'; readonly detail: PluginDetail }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly markdown: string; readonly origin: string }
  | { readonly status: 'error'; readonly message: string }

/** 内置插件的正文:三段固定口径 + 可选运维注,拼成 Markdown。 */
function builtinMarkdown(detail: PluginDetail): string {
  const blocks = [detail.summary, '', '## 在哪里看到', '', detail.where]
  if (detail.disabled !== undefined) blocks.push('', '## 停用后会怎样', '', detail.disabled)
  if (detail.notes !== undefined) blocks.push('', '## 补充', '', detail.notes)
  return blocks.join('\n')
}

/** 把一条插件解析成正文状态。 */
function useDetailBody(subject: PluginDetailSubject): BodyState {
  const { builtinId, pluginId, scope } = subject
  // 内置:详情目录里有就有,没有也给出兜底(不空白)。
  const builtin = builtinId === undefined ? undefined : PLUGIN_DETAILS[builtinId]
  const [remote, setRemote] = useState<BodyState>({ status: 'loading' })

  useEffect(() => {
    if (builtin !== undefined || pluginId === undefined) return
    let cancelled = false
    setRemote({ status: 'loading' })
    postRpc('/api/my-plugins/detail', {
      request: scope === undefined ? { pluginId } : { pluginId, scope },
    })
      .then((r) => {
        if (cancelled) return
        if (!r.ok || typeof r.value !== 'object' || r.value === null) {
          setRemote({ status: 'error', message: r.error?.message ?? '详情读取失败' })
          return
        }
        const value = r.value as { markdown?: string; origin?: string }
        setRemote({
          status: 'ready',
          markdown: typeof value.markdown === 'string' ? value.markdown : '',
          origin: typeof value.origin === 'string' ? value.origin : '',
        })
      })
      .catch((error: unknown) => {
        if (!cancelled) setRemote({ status: 'error', message: error instanceof Error ? error.message : '详情读取失败' })
      })
    return () => { cancelled = true }
  }, [builtin, pluginId, scope])

  if (builtin !== undefined) return { status: 'builtin', detail: builtin }
  // 内置目录缺项(登记了但没写详情):用包装成 PluginDetail 的兜底,而不是留白。
  if (builtinId !== undefined) {
    return {
      status: 'builtin',
      detail: { summary: subject.description, where: '此插件没有登记详细介绍。' },
    }
  }
  return remote
}

/* ── 极简 Markdown ─────────────────────────────────────────────────────── */

/** 行内标记:`code` 与 **粗体**。返回 React 节点数组(不注入 HTML)。 */
function inline(text: string, keyBase: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/gu
  let last = 0
  let index = 0
  for (const match of text.matchAll(pattern)) {
    const start = match.index
    if (start > last) nodes.push(text.slice(last, start))
    const token = match[0]
    if (token.startsWith('`')) nodes.push(<code key={`${keyBase}-c${index}`}>{token.slice(1, -1)}</code>)
    else nodes.push(<strong key={`${keyBase}-b${index}`}>{token.slice(2, -2)}</strong>)
    last = start + token.length
    index += 1
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

interface Block {
  readonly kind: 'heading' | 'paragraph' | 'list' | 'code'
  readonly level?: number | undefined
  readonly text?: string | undefined
  readonly ordered?: boolean | undefined
  readonly items?: readonly string[] | undefined
}

/** 按行切块。只认 `#`–`###` 标题、`-`/`1.` 列表、``` 围栏与空行分段——足够详情正文。 */
function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n')
  const blocks: Block[] = []
  let paragraph: string[] = []
  let list: { ordered: boolean; items: string[] } | undefined
  let fence: string[] | undefined

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return
    blocks.push({ kind: 'paragraph', text: paragraph.join(' ') })
    paragraph = []
  }
  const flushList = (): void => {
    if (list === undefined) return
    blocks.push({ kind: 'list', ordered: list.ordered, items: list.items })
    list = undefined
  }

  for (const raw of lines) {
    const line = raw.trimEnd()
    if (fence !== undefined) {
      if (line.trimStart().startsWith('```')) {
        blocks.push({ kind: 'code', text: fence.join('\n') })
        fence = undefined
      } else fence.push(raw)
      continue
    }
    if (line.trimStart().startsWith('```')) {
      flushParagraph()
      flushList()
      fence = []
      continue
    }
    if (line.trim() === '') {
      flushParagraph()
      flushList()
      continue
    }
    const heading = /^(#{1,3})\s+(.*)$/u.exec(line)
    if (heading !== null) {
      flushParagraph()
      flushList()
      blocks.push({ kind: 'heading', level: (heading[1] ?? '').length, text: heading[2] ?? '' })
      continue
    }
    const bullet = /^\s*[-*]\s+(.*)$/u.exec(line)
    const numbered = /^\s*\d+[.)]\s+(.*)$/u.exec(line)
    if (bullet !== null || numbered !== null) {
      flushParagraph()
      const ordered = numbered !== null
      if (list === undefined || list.ordered !== ordered) {
        flushList()
        list = { ordered, items: [] }
      }
      list.items.push((bullet ?? numbered)?.[1] ?? '')
      continue
    }
    flushList()
    paragraph.push(line.trim())
  }
  if (fence !== undefined) blocks.push({ kind: 'code', text: fence.join('\n') })
  flushParagraph()
  flushList()
  return blocks
}

/** 渲染详情正文(极简 Markdown → 语义元素,只用 ea-md-* 类做样式承担)。
 *
 *  首块若是一级标题则丢弃:详情页头部已经渲染了同一件插件的标题,正文再放一遍
 *  会连着出现两行同名大标题(2026-12-01 实测「我的插件」详情页)。
 *  `docs/DETAIL.md` 的写作模板正是以 `# <插件名>` 开头,这里做归一。 */
function Markdown(props: { readonly text: string }): React.JSX.Element {
  const parsed = parseBlocks(props.text)
  const first = parsed[0]
  const blocks = first !== undefined && first.kind === 'heading' && first.level === 1 ? parsed.slice(1) : parsed
  return <div className="ea-md" data-eterna-plugin-md>
    {blocks.map((block, index) => {
      const key = `b${index}`
      switch (block.kind) {
        case 'heading': {
          const level = block.level ?? 2
          const Tag = (level === 1 ? 'h3' : level === 2 ? 'h4' : 'h5') as 'h3' | 'h4' | 'h5'
          return <Tag key={key} className="ea-md-h">{inline(block.text ?? '', key)}</Tag>
        }
        case 'list': {
          const items = (block.items ?? []).map((item, i) => <li key={`${key}-i${i}`}>{inline(item, `${key}-i${i}`)}</li>)
          return block.ordered === true
            ? <ol key={key} className="ea-md-list">{items}</ol>
            : <ul key={key} className="ea-md-list">{items}</ul>
        }
        case 'code':
          return <pre key={key} className="ea-md-code"><code>{block.text ?? ''}</code></pre>
        default:
          return <p key={key} className="ea-md-p">{inline(block.text ?? '', key)}</p>
      }
    })}
  </div>
}

/* ── 详情视图 ───────────────────────────────────────────────────────────── */

/** 一件插件条目的详情页:返回面包屑 + 图标标题 + 徽标 + 一句话 + 正文 + 行尾动作。 */
export function PluginDetailView(props: {
  readonly subject: PluginDetailSubject
  readonly onBack: () => void
  /** 返回面包屑的文案(默认「返回插件列表」)。 */
  readonly backLabel?: string | undefined
}): React.JSX.Element {
  const { subject, onBack } = props
  const body = useDetailBody(subject)
  const detail = body.status === 'builtin' ? body.detail : undefined
  const markdown = detail !== undefined
    ? builtinMarkdown(detail)
    : body.status === 'ready' ? body.markdown : ''
  const icon = subject.icon === undefined
    ? <PluginArt name="plugin" size={36} />
    : <img className="ea-picon-img" src={subject.icon} alt="" width={36} height={36} />
  return <div className="ea-detail" data-eterna-plugin-detail={subject.builtinId ?? subject.pluginId ?? ''}>
    <button type="button" className="ea-detail-crumb" onClick={onBack}>
      <span aria-hidden="true">‹</span>
      <span>{props.backLabel ?? '返回插件列表'}</span>
    </button>
    <div className="ea-detail-head">
      <span className="ea-picon" aria-hidden="true">{icon}</span>
      <div className="ea-detail-main">
        <div className="ea-ptitle-row">
          <h3 className="ea-detail-title">{subject.title}</h3>
          {subject.badges}
        </div>
        <p className="ea-detail-desc">{subject.description}</p>
      </div>
      {subject.actions === undefined ? null : <div className="ea-pend">{subject.actions}</div>}
    </div>
    {body.status === 'loading'
      ? <p className="ea-hint">加载中…</p>
      : body.status === 'error'
        ? <p className="ea-err" role="alert">{body.message}</p>
        : markdown.trim() === ''
          ? <p className="ea-hint">这个插件没有提供详细介绍。{subject.description}</p>
          : <Markdown text={markdown} />}
    {body.status === 'ready' && body.origin === 'manifest' && markdown.trim() !== ''
      ? <p className="ea-detail-origin">正文来自插件清单的 description;给它加一个 docs/DETAIL.md 就有完整介绍。</p>
      : null}
  </div>
}
