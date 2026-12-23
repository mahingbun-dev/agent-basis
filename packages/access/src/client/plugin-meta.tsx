/**
 * 恒灵插件卡片元数据:原生插件页 artwork + 中文标题/一句话描述。
 *
 * 图标语言 v1:36px 双色线稿(前景 currentColor + 单一品牌强调色),
 * 与界面图标共用「恒环·节点」网格;不再使用渐变与上游插画色。
 * 描述取自各包 package.json description 的一句压缩,不编造功能。
 */
import { pluginArtSvg, type PluginArtName } from './plugin-art.ts'

export interface ArtworkProps {
  readonly size?: number
}

function Artwork({ name, size = 36 }: ArtworkProps & { readonly name: PluginArtName }): React.JSX.Element {
  return (
    <span
      style={{ display: 'inline-flex', width: size, height: size }}
      dangerouslySetInnerHTML={{ __html: pluginArtSvg(name, size) }}
    />
  )
}

/** 单枚插件图标(36 网格双色线稿)。个人插件卡片也走同一集合,
 *  不另写一次性 SVG(iconography §3)。 */
export function PluginArt(props: ArtworkProps & { readonly name: PluginArtName }): React.JSX.Element {
  return <Artwork name={props.name} size={props.size ?? 36} />
}

function artworkFor(name: PluginArtName): (props: ArtworkProps) => React.JSX.Element {
  return function PluginArtwork(props: ArtworkProps): React.JSX.Element {
    return <Artwork name={name} size={props.size ?? 36} />
  }
}

export interface PluginMeta {
  readonly title: string
  readonly desc: string
  readonly Artwork: (props: ArtworkProps) => React.JSX.Element
}

/** 插件 id → 卡片元数据(4 红线 + 15 可停用 = 19 项,与 routes.ts 登记册
 *  RED_LINE_PLUGINS ∪ TOGGLEABLE_PLUGINS 逐项相等)。
 *
 *  2026-12-01 修正:此前只有 13 项,缺的 6 项(用量统计/参谋面板/移动端适配/
 *  实时评测/会话协作/附件入口)在「恒灵插件」页签画成空图标块、说明退回技术 id
 *  ——用户截图实证。完整性由 tests/routes.spec.ts 对账(漏登记即 CI 红),不再靠
 *  人眼记。
 *
 *  detail 指向 plugin-details.ts 的详细介绍(详情页正文);两个表的键必须一致。 */
export const PLUGIN_META: Readonly<Record<string, PluginMeta>> = {
  'eterna-governance': {
    title: '治理',
    desc: '规则引擎与预算守卫:allow/ask/deny、PII 过滤与出网白名单的治理核心。',
    Artwork: artworkFor('governance'),
  },
  'eterna-audit': {
    title: '审计',
    desc: '会话事件投影为按日轮转的审计留痕,支持分页游标查询。',
    Artwork: artworkFor('audit'),
  },
  'eterna-egress': {
    title: '出网闸门',
    desc: '出网工具白名单与代理注入,拦截未授权外联。',
    Artwork: artworkFor('egress'),
  },
  'eterna-access': {
    title: '门禁',
    desc: '登录、账号与用户管理,产品内功能的统一门禁。',
    Artwork: artworkFor('access'),
  },
  'eterna-memory': {
    title: '记忆',
    desc: '项目与实体记忆的读写检索,写入先过 PII 过滤。',
    Artwork: artworkFor('memory'),
  },
  'eterna-knowledge': {
    title: '知识底座',
    desc: '本地知识库检索 + 知识库管理工作台；Agent 写入先落提案，人工审批后发布；人工编辑直接发布。',
    Artwork: artworkFor('knowledge'),
  },
  'eterna-llm-doctor': {
    title: '模型诊断',
    desc: '模型承载行体检:端点探测与逐模型连通性测试。',
    Artwork: artworkFor('doctor'),
  },
  'eterna-brand': {
    title: '品牌层',
    desc: '品牌层:标题、侧栏与首屏官方品牌槽位、模型身份与技能文案换装恒灵·EternaAgent。',
    Artwork: artworkFor('brand'),
  },
  'eterna-panel': {
    title: '基座面板',
    desc: '侧栏基座面板:服务清单、操作指引与只读可观测快照。',
    Artwork: artworkFor('panel'),
  },
  // 2026-12-01 补登记:此前缺项,卡片画空图标块 + 说明退技术 id。
  'eterna-attachments': {
    title: '附件入口',
    desc: '输入框工具行的常驻「附件」按钮:选取图片与文件,上传/预览复用上游附件链路。',
    Artwork: artworkFor('attachment'),
  },
  'eterna-prompt-studio': {
    title: '提示词工作室',
    desc: 'persona 查看与受治理的编辑、版本回滚与导入导出。',
    Artwork: artworkFor('prompt'),
  },
  'eterna-usage-stats': {
    title: '用量统计',
    desc: '会话 usage 聚合:互斥四桶、缓存命中率、趋势与热力图。',
    Artwork: artworkFor('stats'),
  },
  'eterna-adviser': {
    title: '参谋面板',
    desc: '会话内独立上下文的辅助对话:只读主线,结论由你确认后回写。',
    Artwork: artworkFor('adviser'),
  },
  'eterna-mobile': {
    title: '移动端适配',
    desc: '窄屏下的底部导航、设备形态(官方 uiResponsive 断点)与返回仲裁;桌面形态不受影响。',
    Artwork: artworkFor('mobile'),
  },
  'eterna-session-eval': {
    title: '实时评测',
    desc: '会话轨迹投影与规则指标评分:工具配对、失败、审批结局与逐轮耗时。',
    Artwork: artworkFor('eval'),
  },
  'eterna-presence': {
    title: '会话协作',
    desc: '跨会话花名册、重复工作预警与点对点投递,补上游够不到的跨树平面。',
    Artwork: artworkFor('presence'),
  },
  'eterna-board': {
    title: '任务看板',
    desc: '看板/日历/清单三视图管理任务与日程;跨租户共享看板,一句话创建,到期提醒。',
    Artwork: artworkFor('board'),
  },
  'eterna-domain-expert': {
    title: '领域专家开发助手',
    desc: '访谈式创建领域专家插件包:预设+工具+技能+MCP 一键装入个人插件列表;停用后个人预设随之取消。',
    Artwork: artworkFor('expert'),
  },
  'eterna-imagegen': {
    title: '多模态生成',
    desc: '文生图与视频生成双预设、多模态模型目录（「图片生成」/「视频生成」标签）与按需委派能力。',
    Artwork: artworkFor('media'),
  },
  'eterna-reader': {
    title: '共读',
    desc: '文件预览头部「共读」入口：独立阅读页与悬浮输入条/聊天窗，选中文字加入上下文；修改开关开启后 AI 可改写文档。',
    Artwork: artworkFor('knowledge'),
  },
}
