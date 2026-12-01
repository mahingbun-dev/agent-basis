/**
 * 结构化交付物提交——`review_submit` 与 `media_submit` 的宿主半边(60 号 §11.2/§11.3)。
 *
 * 为什么不让 reviewer/媒体 worker 自己写文件:它们的 preset 必须硬只读(或根本没有通用
 * 写工具),否则「只读复核」与「媒体只出产物」就只是 prompt 约定。所以结论文件由**宿主**
 * 校验后写入,worker 只提交结构化数据:
 *
 * ```text
 * worker 调 review_submit(findings, evidence, conclusion)
 *   → 本模块校验(字段齐、findings 结构对、evidence 非空)
 *   → 写入 <ticket>/review.json(宿主写的,权威)
 *   → TicketGates 的 review 规格校验该文件存在且非空
 * ```
 *
 * 媒体同理:manifest 校验比 review 更严(60 §11.3 列的每一条)——文件存在、非空、位于本
 * Ticket 目录内、MIME/扩展名与类型一致、元数据含实际模型/prompt/参数/大小/来源。
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { MEDIA_MANIFEST, REVIEW_MANIFEST } from './gates.ts'
import { ticketDir } from './workspace.ts'

/** 一条审查发现(60 §11.2 的 findings 元素)。 */
export interface ReviewFinding {
  /** 严重度:blocker 必须修才能过;major 建议修;minor 提示;info 观察。 */
  readonly severity: 'blocker' | 'major' | 'minor' | 'info'
  /** 问题一句话(非空)。 */
  readonly issue: string
  /** 证据:文件:行、命令输出或原话引用(非空——没有证据的发现不可追踪)。 */
  readonly evidence: string
}
/** 一次审查的提交载荷。 */
export interface ReviewSubmission {
  /** 结论:pass 可接受 / pass-with-notes 可接受但有非阻塞问题 / fail 不可接受。 */
  readonly conclusion: 'pass' | 'pass-with-notes' | 'fail'
  readonly findings: readonly ReviewFinding[]
  /** 总体证据(检查了哪些文件/命令;非空)。 */
  readonly evidence: string
}
/** 审查提交的校验结果。 */
export type ReviewSubmitResult =
  | { readonly ok: true; readonly file: string; readonly blockers: number }
  | { readonly ok: false; readonly problems: readonly string[] }

/** 媒体产物清单的一条(60 §11.3 的 manifest 元素)。 */
export interface MediaArtifact {
  /** 工单目录内的相对路径(不得是绝对路径、不得用 .. 跳出)。 */
  readonly path: string
  readonly kind: 'image' | 'video'
  /** 实际生成模型(不是请求的模型名——留痕的是真实使用的那个)。 */
  readonly model: string
  readonly prompt: string
  /** 生成参数(尺寸/时长/画幅等;原样 JSON 可序列化)。 */
  readonly params?: Record<string, unknown>
  /** 字节数(宿主复核后以真实大小覆盖)。 */
  readonly bytes?: number
  /** 来源 URL(若经远程生成)。 */
  readonly sourceUrl?: string
  /** 视频时长(秒,可选;有则记录真实值与单位)。 */
  readonly durationSeconds?: number
}
/** 一次媒体产物的提交载荷。 */
export interface MediaSubmission {
  readonly kind: 'image' | 'video'
  readonly artifacts: readonly MediaArtifact[]
}
/** 媒体提交的校验结果(宿主写盘后回给 worker)。 */
export type MediaSubmitResult =
  | { readonly ok: true; readonly file: string; readonly artifacts: readonly MediaArtifact[] }
  | { readonly ok: false; readonly problems: readonly string[] }

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const VIDEO_EXT = new Set(['.mp4', '.mov', '.webm'])
const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
}

/** 扩展名 → 期望的产物类别;未知扩展名返回 undefined。 */
const kindOfExtension = (path: string): 'image' | 'video' | undefined => {
  const dot = path.lastIndexOf('.')
  if (dot < 0) return undefined
  const ext = path.slice(dot).toLowerCase()
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  return undefined
}
/** 扩展名对应的 MIME(manifest 里写出来,供 artifact gate 与前端预览共用)。 */
export const mimeOf = (path: string): string | undefined => {
  const dot = path.lastIndexOf('.')
  return dot < 0 ? undefined : MIME_BY_EXT[path.slice(dot).toLowerCase()]
}

/**
 * 校验一条提交的产物路径是否落在本工单目录内(60 §11.3「位于本 Ticket 目录」「禁止
 * 路径解析失败、共享目录产物」)。绝对路径与 `..` 一律拒,不尝试「规范化后再判断」——
 * 软链与符号跳转留给真实工作区的 `realpath` 复核,这里先挡住最直接的越界。
 */
function withinTicket(directory: string, path: string): boolean {
  if (isAbsolute(path)) return false
  const normalized = relative(directory, join(directory, path))
  return normalized !== '' && !normalized.startsWith('..') && !normalized.split(sep).includes('..')
}

/**
 * 受控词汇的运行时校验面(60 §11.2/§11.3)。用 `Set<string>` 而不是字面量链式比较:
 * 调用方可能来自工具入参(运行时任何字符串),而静态类型这里的联合已收窄为合法值——
 * 校验面必须对运行时值成立,不能借类型系统的假设把它优化成恒真。
 */
const REVIEW_CONCLUSIONS: ReadonlySet<string> = new Set(['pass', 'pass-with-notes', 'fail'])
const MEDIA_KINDS: ReadonlySet<string> = new Set(['image', 'video'])

/**
 * 校验并写入一份审查结论(60 §11.2)。
 *
 * 写盘位置固定 `<ticket>/review.json`;宿主是唯一写者,worker 的 preset 因此可以硬只读。
 * 校验失败不写任何文件(不留半成品),返回逐条可执行的问题清单。
 */
export function submitReview(workspaceDir: string, ticketId: string, submission: ReviewSubmission): ReviewSubmitResult {
  const problems: string[] = []
  if (!REVIEW_CONCLUSIONS.has(submission.conclusion)) {
    problems.push('conclusion 必须是 pass / pass-with-notes / fail')
  }
  if (!submission.evidence.trim()) problems.push('evidence 不能为空:没有证据的审查结论不可追踪')
  if (submission.findings.length === 0 && submission.conclusion !== 'pass') {
    problems.push('非 pass 结论必须至少给出一条 finding')
  }
  submission.findings.forEach((finding, index) => {
    const at = `findings[${index}]`
    if (!['blocker', 'major', 'minor', 'info'].includes(finding.severity)) problems.push(`${at}.severity 必须是 blocker/major/minor/info`)
    if (!finding.issue.trim()) problems.push(`${at}.issue 不能为空`)
    if (!finding.evidence.trim()) problems.push(`${at}.evidence 不能为空`)
  })
  if (problems.length > 0) return { ok: false, problems }
  const file = join(ticketDir(workspaceDir, ticketId), REVIEW_MANIFEST)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ ...submission, submittedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8')
  return { ok: true, file, blockers: submission.findings.filter(finding => finding.severity === 'blocker').length }
}

/**
 * 校验并写入一份媒体产物清单(60 §11.3)。
 *
 * 逐条校验六个面:路径在工单目录内、文件存在且非空、扩展名与声明的类别一致、MIME 可定、
 * 元数据含实际模型与 prompt、字节数按真实文件大小回写(worker 自报的 bytes 只作对照)。
 */
export function submitMedia(workspaceDir: string, ticketId: string, submission: MediaSubmission): MediaSubmitResult {
  const problems: string[] = []
  if (!MEDIA_KINDS.has(submission.kind)) problems.push('kind 必须是 image 或 video')
  if (submission.artifacts.length === 0) problems.push('artifacts 至少一条:没有产物的媒体工单不能 ready')
  const directory = ticketDir(workspaceDir, ticketId)
  const verified: MediaArtifact[] = []
  submission.artifacts.forEach((artifact, index) => {
    const at = `artifacts[${index}]`
    if (!withinTicket(directory, artifact.path)) problems.push(`${at}.path 必须位于本工单目录内(不得绝对路径或用 .. 跳出)`)
    const kind = kindOfExtension(artifact.path)
    if (kind === undefined) problems.push(`${at}.path 的扩展名不是可识别的图片/视频格式`)
    else if (kind !== submission.kind) problems.push(`${at}.path 的扩展名是 ${kind},与 kind=${submission.kind} 不符`)
    if (!artifact.model.trim()) problems.push(`${at}.model 不能为空:必须记录实际使用的模型`)
    if (!artifact.prompt.trim()) problems.push(`${at}.prompt 不能为空`)
    let bytes: number | undefined
    try {
      const stat = statSync(join(directory, artifact.path))
      if (!stat.isFile()) problems.push(`${at}.path 不是文件`)
      else if (stat.size === 0) problems.push(`${at}.path 是空文件`)
      else bytes = stat.size
    } catch { problems.push(`${at}.path 在本工单目录内不存在`) }
    verified.push({ ...artifact, ...(bytes !== undefined ? { bytes } : {}) })
  })
  if (problems.length > 0) return { ok: false, problems }
  const file = join(directory, MEDIA_MANIFEST)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ kind: submission.kind, artifacts: verified, submittedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8')
  return { ok: true, file, artifacts: verified }
}

/** 读取已提交的审查结论(主会话读面与门禁复核用);不存在返回 undefined。 */
export function readReview(workspaceDir: string, ticketId: string): (ReviewSubmission & { submittedAt: string }) | undefined {
  try {
    return JSON.parse(readFileSync(join(ticketDir(workspaceDir, ticketId), REVIEW_MANIFEST), 'utf8')) as ReviewSubmission & { submittedAt: string }
  } catch { return undefined }
}
/** 读取已提交的媒体清单;不存在返回 undefined。 */
export function readMedia(workspaceDir: string, ticketId: string): (MediaSubmission & { submittedAt: string }) | undefined {
  try {
    return JSON.parse(readFileSync(join(ticketDir(workspaceDir, ticketId), MEDIA_MANIFEST), 'utf8')) as MediaSubmission & { submittedAt: string }
  } catch { return undefined }
}
