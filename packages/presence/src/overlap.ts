/**
 * 重复工作判定的纯函数层(零 I/O、零依赖,输入输出全可构造 → 单测直接打)。
 *
 * ## 为什么 topic 和 paths 加权而不是各自独立告警
 * 两个会话「做同一件事」有两个互相独立的信号,各自单独用都会误报:
 *
 * | 只看… | 误报 | 漏报 |
 * |---|---|---|
 * | topic | 同一模块的两件不同的事(「修登录超时」vs「加登录审计」都含 登录) | 同一件事换措辞 |
 * | paths | 两人先后读同一个公共文件(不是同一件事) | 同一件事落在不同文件 |
 *
 * 加权合并把两路信号的**交集**抬高到阈值之上,把单路噪声压在阈值之下——
 * 这正是 27 号 §3.1 冲突分类 #3(重复劳动)要求的「幂等 + 查重」在会话面的落地。
 *
 * ## 中文分词为什么用二元组
 *  Segment 成词需要词典,而本包的 topic 是模型临时写的短句——不可能维护词表。
 *  中文按**二元组 (bigram)** 切分是无词典方案里召回/精度最平衡的做法:
 *  「登录鉴权」→ 登录/录鉴/鉴权,共享词的句子自然共享二元组。英文按词边界切。
 *  代价是短句(≤2 字)几乎不产生信号——但那种 topic 本身也不足以判重。
 */

import type { OverlapReason, OverlapReport, OverlapWarning } from './types.ts'

/** 一条参与比对的声明(比对所需的字段子集,便于调用方从 Claim/候选构造)。 */
export interface OverlapCandidate {
  readonly sessionId: string
  readonly claimId?: string
  readonly topic: string
  readonly paths: readonly string[]
  /** 已过期/已结束的声明不参与比对(调用方过滤后仍传进来则此处再兜一次)。 */
  readonly active?: boolean
}

/** 比对选项(全部有缺省,部署可调)。 */
export interface OverlapOptions {
  /** 告警阈值(0..1,缺省 0.5)。 */
  readonly threshold?: number
  /** topic 权重(0..1,缺省 0.6);paths 权重 = 1 - topicWeight。 */
  readonly topicWeight?: number
  /** 声明条数上限(防热路径被上千条 claim 打爆;缺省 200,超出取最近更新的)。 */
  readonly maxCandidates?: number
}

/**
 * 中文虚词(不携带主题信息,却会**打断二元组对齐**)。典型误判:
 * 「重构会话投递**的**持久化层」vs「重构会话投递持久化层」是同一件事,
 * 但多一个「的」让二元组整体错位(Jaccard 从 1.0 掉到 0.73),加权后跌破阈值。
 * 去虚词是标准做法,成本为零,且不动权重方案。
 */
const CJK_PARTICLES = /[的了和与在把给对为及或着过]/g

const CJK_CHAR = /[\u4e00-\u9fff]/

/** 词元化:CJK 按二元组、ASCII 按整段(见头注)。 */
export function tokenizeTopic(topic: string): readonly string[] {
  const tokens: string[] = []
  // 去虚词:必须**删除**而非替换成空格——替换会把 run 切断,二元组仍错位
  // (实测:替换成空格时「投递的持久化」产出 递持/持久,与「投递持久化」的 持久
  //  仍差一个,只是差得少一点)。删除后两侧字直接相邻,二元组才对得上。
  const stripped = topic.toLowerCase().replace(CJK_PARTICLES, '')
  // 按字符类别切 run,逐个处理——夹在中文之间的 ASCII 段(「登录api」的 api)
  // 不会被 CJK 分支吞掉。
  for (const match of stripped.matchAll(/[a-z0-9]+|[\u4e00-\u9fff]+/g)) {
    const run = match[0]
    if (CJK_CHAR.test(run)) {
      // 单字 run 作为独立词元保留:去虚词后剩下的单字是实词,不该丢。
      if (run.length === 1) tokens.push(run)
      else {
        for (let i = 0; i + 1 < run.length; i += 1) tokens.push(run.slice(i, i + 2))
      }
      continue
    }
    // ASCII 段:单字母丢弃(噪声),其余整段保留(含型号 gpt4o / rc5)。
    if (run.length >= 2) tokens.push(run)
  }
  return tokens
}

/** 词元 Jaccard 相似度(0..1;两边都空 → 0,不把「都没说」算作相似)。 */
export function topicSimilarity(a: string, b: string): number {
  const left = new Set(tokenizeTopic(a))
  const right = new Set(tokenizeTopic(b))
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const token of left) if (right.has(token)) shared += 1
  return shared / (left.size + right.size - shared)
}

/**
 * 路径归一化:去 `./` 前缀、折叠重复分隔符、去尾斜杠、Windows 反斜杠转正斜杠。
 * 不做 realpath(比对是**跨会话**的,双方 cwd 可能不同;真实路径解析归 access 沙箱面)。
 */
export function normalizePath(path: string): string {
  let value = path.trim().replace(/\\/g, '/')
  while (value.startsWith('./')) value = value.slice(2)
  value = value.replace(/\/{2,}/g, '/')
  if (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1)
  return value
}

/** a 与 b 是否同一位置或互为前缀(目录 vs 其内文件)。 */
function pathRelated(a: string, b: string): boolean {
  if (a === b) return true
  if (a === '' || b === '') return false
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

/**
 * 路径集合重叠度:以**较小集合**为分母(一条声明只涉及 1 个文件、另一条涉及 20 个,
 * 那个文件重叠就是实打实的撞车,不该因为分母大而被稀释)。
 */
export function pathOverlap(a: readonly string[], b: readonly string[]): number {
  const left = [...new Set(a.map(normalizePath).filter(item => item !== ''))]
  const right = [...new Set(b.map(normalizePath).filter(item => item !== ''))]
  if (left.length === 0 || right.length === 0) return 0
  const smaller = left.length <= right.length ? left : right
  const larger = left.length <= right.length ? right : left
  let hit = 0
  for (const path of smaller) {
    if (larger.some(other => pathRelated(path, other))) hit += 1
  }
  return hit / smaller.length
}

/** 加权总分(0..1)。 */
export function overlapScore(a: OverlapCandidate, b: OverlapCandidate, options: OverlapOptions = {}): number {
  const topicWeight = clamp01(options.topicWeight ?? 0.6)
  const topic = topicSimilarity(a.topic, b.topic)
  const path = pathOverlap(a.paths, b.paths)
  return topicWeight * topic + (1 - topicWeight) * path
}

/** 归一化到 [0,1](NaN 视作 0:防御外部传入脏权重)。 */
function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * 与「其它声明」比对出一条报告的告警行。
 *
 * @param subject - 待查的声明(可以是尚未落库的候选)。
 * @param others - 其它会话的 active 声明(调用方负责按租户/可见性过滤,**纯函数不判权限**)。
 * @param options - 阈值/权重。
 * @returns 告警按分数降序;`comparedAgainst` 为实际参与比对的条数。
 */
export function findOverlaps(
  subject: OverlapCandidate,
  others: readonly OverlapCandidate[],
  options: OverlapOptions = {},
): OverlapReport {
  const threshold = clamp01(options.threshold ?? 0.5)
  const topicWeight = clamp01(options.topicWeight ?? 0.6)
  const maxCandidates = Math.max(0, options.maxCandidates ?? 200)
  // 自己不算跟自己重叠;已标记 inactive 的不参与;同会话的多条声明也不互相告警
  // (那是同一会话内部的事,归 compression/goal 面管,不归本包)。
  const eligible = others
    .filter(item => item.active !== false)
    .filter(item => item.sessionId !== subject.sessionId)
    .slice(0, maxCandidates)

  const warnings: OverlapWarning[] = []
  for (const other of eligible) {
    const topic = topicSimilarity(subject.topic, other.topic)
    const path = pathOverlap(subject.paths, other.paths)
    const score = topicWeight * topic + (1 - topicWeight) * path
    if (score < threshold) continue
    const reasons: OverlapReason[] = []
    // 成因判定用**未加权**的分量:某一分量自身够高即记该成因,
    // 不看加权后的贡献——否则 topicWeight=0.6 时 path 永远「不够格」记成因。
    if (topic >= threshold) reasons.push('topic')
    if (path >= threshold) reasons.push('path')
    if (reasons.length === 0) {
      // 两路都不到阈值、合起来才过:记占主导的那一路,避免出现空成因的告警行。
      reasons.push(topicWeight * topic >= (1 - topicWeight) * path ? 'topic' : 'path')
    }
    warnings.push({
      withSessionId: other.sessionId,
      ...other.claimId === undefined ? {} : { withClaimId: other.claimId },
      score: round2(score),
      reasons,
      summary: describe(reasons, topic, path, other.topic),
    })
  }
  warnings.sort((a, b) => b.score - a.score)
  return { warnings, comparedAgainst: eligible.length }
}

/** 两位小数(告警分数对用户展示,不需要更多精度)。 */
function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/** 中文说明(UI 与工具结果共用同一句,避免两处措辞漂移)。 */
function describe(reasons: readonly OverlapReason[], topic: number, path: number, otherTopic: string): string {
  const topicText = `主题相似 ${Math.round(topic * 100)}%`
  const pathText = `涉及文件重叠 ${Math.round(path * 100)}%`
  const parts = reasons.map(reason => (reason === 'topic' ? topicText : pathText))
  return `${parts.join('、')}:「${clip(otherTopic, 40)}」`
}

/** 截断(告警行是摘要,不需要全文)。 */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}
