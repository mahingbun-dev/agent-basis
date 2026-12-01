/**
 * 60 号 WP7 门禁:结构化交付物提交(review_submit / media_submit)与按 profile 的交付门禁。
 *
 * 对应 60 号 §11.1(ready 收口读落库后真实状态)、§11.2(reviewer 硬只读 + 结构化结论)、
 * §11.3(媒体 manifest 六项校验)。核心断言:worker 的结论/产物**不需要也不允许**通用写
 * 工具——宿主是唯一写者,而门禁只认宿主写的那个文件。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DELIVERABLE_SPECS, MEDIA_MANIFEST, REVIEW_MANIFEST, TicketGates, WorkerProfileRegistry, capabilitySection,
  checkDeliverable, deliverableSpecFor, mimeOf, readMedia, readReview, submitMedia, submitReview,
  type MediaSubmission, type ReviewSubmission,
} from '../src/index.ts'
import { ticketDir } from '../src/executor/workspace.ts'

const dirs: string[] = []
const workspace = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'tasks-submit-'))
  dirs.push(dir)
  return dir
}
afterEach(() => { while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true }) })

const TICKET = 'ticket-1'
const section = (title: string): string => `## ${title}\n内容`
const writeAll = (root: string, files: Record<string, string>): void => {
  for (const [name, content] of Object.entries(files)) {
    const path = join(ticketDir(root, TICKET), name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, 'utf8')
  }
}

describe('交付物规格按工作类型分型(60 号 §11.1)', () => {
  it('五类规格齐备,未知类别回落 default(档案缺项不让所有 ready 失败)', () => {
    expect(Object.keys(DELIVERABLE_SPECS).sort()).toEqual(['default', 'image', 'research', 'review', 'video'])
    expect(deliverableSpecFor(undefined)).toEqual(DELIVERABLE_SPECS.default)
    expect(deliverableSpecFor('bolt-on')).toEqual(DELIVERABLE_SPECS.default)
  })

  it('review 只认 review.json、媒体只认 media.json(不要求台账三件)', () => {
    expect(DELIVERABLE_SPECS.review?.files.map(file => file.file)).toEqual([REVIEW_MANIFEST])
    expect(DELIVERABLE_SPECS.image?.files.map(file => file.file)).toEqual([MEDIA_MANIFEST])
    expect(DELIVERABLE_SPECS.video?.files.map(file => file.file)).toEqual([MEDIA_MANIFEST])
  })

  it('research 在 R4 三产物之外还要求固定落点的调研报告', () => {
    expect(DELIVERABLE_SPECS.research?.files.map(file => file.file))
      .toEqual(['progress.md', 'decision.md', 'evidence.md', 'result/report.md'])
  })

  it('TicketGates.specFor 按工单取规格:reviewer 工单缺 review.json 即不过门', () => {
    const root = workspace()
    writeAll(root, { 'progress.md': section('进展'), 'decision.md': section('决策'), 'evidence.md': section('证据') })
    // 通用三产物齐全:default 规格过门。
    expect(checkDeliverable((name) => {
      try { return readFileSync(join(ticketDir(root, TICKET), name), 'utf8') } catch { return undefined }
    }, deliverableSpecFor('default'))).toEqual([])
    // 同一目录按 review 规格校验:缺 review.json → missing。
    expect(checkDeliverable((name) => {
      try { return readFileSync(join(ticketDir(root, TICKET), name), 'utf8') } catch { return undefined }
    }, deliverableSpecFor('review'))).toEqual([{ file: REVIEW_MANIFEST, problem: 'missing' }])
    // 装配面形态:specFor 生效(门禁报告按它校验)。
    const gates = new TicketGates({ specFor: () => deliverableSpecFor('review') })
    const reported = gates.report(TICKET, { state: 'ready', summary: 'done' }, {
      engine: { report: (_id, report) => ({ id: TICKET, assignments: [{ report: { state: report.state, summary: report.summary, at: 'now' } }] }) as never },
      workspaceDir: root,
    })
    expect(reported).toMatchObject({ gated: true, passed: false })
  })
})

describe('review_submit:宿主写 review.json(60 号 §11.2)', () => {
  const valid: ReviewSubmission = {
    conclusion: 'pass-with-notes',
    evidence: '读了 src/a.ts 与测试;跑了 npm test(全绿)',
    findings: [{ severity: 'minor', issue: '命名可更清楚', evidence: 'src/a.ts:12' }],
  }

  it('合法提交 → 写 review.json,返回 blocker 计数', () => {
    const root = workspace()
    const result = submitReview(root, TICKET, { ...valid,
      findings: [...valid.findings, { severity: 'blocker', issue: '未处理空值', evidence: 'src/a.ts:40' }] })
    expect(result).toMatchObject({ ok: true, blockers: 1 })
    const stored = readReview(root, TICKET)
    expect(stored).toMatchObject({ conclusion: 'pass-with-notes' })
    expect(stored?.findings).toHaveLength(2)
    expect(stored?.submittedAt).toBeTypeOf('string')
  })

  it('空 evidence / 非 pass 无 findings / 坏 severity 都拒,且不写文件', () => {
    const root = workspace()
    for (const bad of [
      { ...valid, evidence: '   ' },
      { conclusion: 'fail' as const, evidence: 'ev', findings: [] },
      { ...valid, findings: [{ severity: 'critical' as never, issue: 'x', evidence: 'y' }] },
      { ...valid, findings: [{ severity: 'minor' as const, issue: '  ', evidence: 'y' }] },
    ]) {
      const result = submitReview(root, TICKET, bad)
      expect(result.ok).toBe(false)
    }
    expect(readReview(root, TICKET)).toBeUndefined()
  })

  it('写出的 review.json 满足 review 规格门(提交即过结构门)', () => {
    const root = workspace()
    submitReview(root, TICKET, valid)
    const read = (name: string): string | undefined => {
      try { return readFileSync(join(ticketDir(root, TICKET), name), 'utf8') } catch { return undefined }
    }
    expect(checkDeliverable(read, deliverableSpecFor('review'))).toEqual([])
  })

  it('通过类结论也允许零 findings(pass 表示没有问题)', () => {
    const root = workspace()
    expect(submitReview(root, TICKET, { conclusion: 'pass', evidence: '读了全部改动', findings: [] }))
      .toMatchObject({ ok: true, blockers: 0 })
  })
})

describe('media_submit:manifest 六项校验(60 号 §11.3)', () => {
  const makeArtifact = (root: string, path: string, bytes = 8): void => {
    const full = join(ticketDir(root, TICKET), path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, new Uint8Array(bytes))
  }
  const submission = (path: string): MediaSubmission => ({
    kind: 'image',
    artifacts: [{ path, kind: 'image', model: 'nano-banana-2', prompt: '水墨山水', params: { size: '1024x1024' } }],
  })

  it('合法提交 → 写 media.json,字节数按真实文件大小回写', () => {
    const root = workspace()
    makeArtifact(root, '.eterna/images/cat.png', 12)
    const result = submitMedia(root, TICKET, submission('.eterna/images/cat.png'))
    expect(result).toMatchObject({ ok: true })
    if (result.ok) expect(result.artifacts[0]?.bytes).toBe(12)
    expect(readMedia(root, TICKET)?.artifacts[0]).toMatchObject({ model: 'nano-banana-2', prompt: '水墨山水', bytes: 12 })
  })

  it('文件不存在 / 空文件 / 绝对路径 / .. 越界 都拒,且不写 manifest', () => {
    const root = workspace()
    makeArtifact(root, '.eterna/images/empty.png', 0)
    for (const path of ['.eterna/images/missing.png', '.eterna/images/empty.png', '/etc/passwd.png', '../../outside.png']) {
      const result = submitMedia(root, TICKET, submission(path))
      expect(result.ok, path).toBe(false)
    }
    expect(readMedia(root, TICKET)).toBeUndefined()
  })

  it('扩展名与声明类别不符即拒(图片工单塞 mp4、视频工单塞 png)', () => {
    const root = workspace()
    makeArtifact(root, '.eterna/out.mp4')
    expect(submitMedia(root, TICKET, { kind: 'image',
      artifacts: [{ path: '.eterna/out.mp4', kind: 'video', model: 'm', prompt: 'p' }] }).ok).toBe(false)
    makeArtifact(root, '.eterna/out.png')
    expect(submitMedia(root, TICKET, { kind: 'video',
      artifacts: [{ path: '.eterna/out.png', kind: 'image', model: 'm', prompt: 'p' }] }).ok).toBe(false)
  })

  it('元数据缺失(模型/prompt)即拒——缺元数据不得 ready', () => {
    const root = workspace()
    makeArtifact(root, '.eterna/images/a.png')
    expect(submitMedia(root, TICKET, { kind: 'image',
      artifacts: [{ path: '.eterna/images/a.png', kind: 'image', model: '  ', prompt: 'p' }] }).ok).toBe(false)
    expect(submitMedia(root, TICKET, { kind: 'image',
      artifacts: [{ path: '.eterna/images/a.png', kind: 'image', model: 'm', prompt: ' ' }] }).ok).toBe(false)
  })

  it('空产物清单被拒(媒体工单必须真出东西)', () => {
    expect(submitMedia(workspace(), TICKET, { kind: 'image', artifacts: [] }).ok).toBe(false)
  })

  it('MIME 从扩展名可定(供 artifact gate 与前端预览共用)', () => {
    expect(mimeOf('a.png')).toBe('image/png')
    expect(mimeOf('a.MP4')).toBe('video/mp4')
    expect(mimeOf('a.txt')).toBeUndefined()
  })
})

describe('宿主是唯一写者:两个提交面都不经 worker 的通用写工具(60 号 §11.2/§11.3)', () => {
  it('审查结论与媒体 manifest 的文件名与门禁规格同源常量', () => {
    // 若两处常量漂移,门禁会永远 missing——这条钉住「提交面与门禁读同一个名字」。
    expect(DELIVERABLE_SPECS.review?.files[0]?.file).toBe(REVIEW_MANIFEST)
    expect(DELIVERABLE_SPECS.image?.files[0]?.file).toBe(MEDIA_MANIFEST)
    expect(DELIVERABLE_SPECS.video?.files[0]?.file).toBe(MEDIA_MANIFEST)
  })

  it('reviewer / image / video 的能力段点名各自的提交工具(worker 知道怎么交)', () => {
    // 只读 / 无写 preset 的 worker 只能经专用工具交付;prompt 不写这一步,它就会
    // 尝试 write 后失败,或把结论写在回复里而门禁永远 missing。
    const registry = new WorkerProfileRegistry()
    expect(capabilitySection(registry.get('reviewer'))).toContain('orchestrator_review_submit')
    expect(capabilitySection(registry.get('reviewer'))).toContain('review.json')
    expect(capabilitySection(registry.get('image'))).toContain('orchestrator_media_submit')
    expect(capabilitySection(registry.get('image'))).toContain('media.json')
    expect(capabilitySection(registry.get('video'))).toContain('orchestrator_media_submit')
    // 普通工单不出现专用工具(它们不注册在这些工单的会话里,写了反而误导)。
    expect(capabilitySection(registry.get('code'))).not.toContain('orchestrator_')
    expect(capabilitySection(registry.get('simple'))).not.toContain('orchestrator_')
  })

  it('媒体提交只写 media.json 一个文件,不顺手造台账(台账由宿主另半边生成)', () => {
    const root = workspace()
    const full = join(ticketDir(root, TICKET), '.eterna/images/a.png')
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, new Uint8Array(4))
    submitMedia(root, TICKET, { kind: 'image', artifacts: [{ path: '.eterna/images/a.png', kind: 'image', model: 'm', prompt: 'p' }] })
    expect(readReview(root, TICKET)).toBeUndefined()
    const progress = join(ticketDir(root, TICKET), 'progress.md')
    expect(() => readFileSync(progress, 'utf8')).toThrow()
  })
})
