/**
 * worker 工具面——worker(Executor)Session 的 6 个工具:读其工单、确认、线程管理与汇报
 * (35 号 A20;34 号 §2.5 tools 行「worker 6 工具面(report/handback/mark_unrelated…)」、
 * §1 tools 两行)。
 *
 * 设计依据:24 号 §2.4(worker 6 工具,拥有实现——实现本身经 worker session 的宿主工具
 * (bash/edit 等)发生,本面只管汇报与协作面)、§5.1(worker 只报六态、不直接与人对话,
 * 问题只走 Attention)、§5.5-R5(Attention 显式化);28 号 §1.1(报告摘要 ≤600 字符)。
 * 工具清单与 SA executorTools 一一对应(6 个):orchestrator_read / ack / thread_unrelated /
 * thread_follow / trigger_handback / report。角色分面:worker 只拿到本数组,断言在
 * tests/tools.spec.ts(34 号 §4-D tools 行「角色分面」)。
 *
 * ★本仓改造:
 * - report 的 `pr_number` 字段不搬:认领 Source PR 的 claimPull/readPull 属 SA GitHub Source
 *   实现(24 号 §8.2 不采纳;PR 生命周期绑定走 A21 Source 扩展钩子 threadClosed,34 号
 *   §2.5 channel-adapter 行);R2 的 ready 门禁挂 executor/gates.ts(35 号 A15,已另行落地),
 *   不在工具面;
 * - thread_follow 的主会话告知(SA sessions.notify threadFollowedNotice)不移植(通知机制
 *   并入装配,A24 承接);relay 汇报经 host.relay(resultRelay 幂等 id,35 号 A14 同源)。
 */
import { z } from 'zod'
import { liveTicket, latestReport, type EngineForExecutor, type Ticket } from '../core/index.ts'
import type { Outbox } from '../effects/outbox.ts'
import type { Store } from '../store/store.ts'
import { resultRelay } from '../executor/dsh.ts'
import type { GateReportResult } from '../executor/gates.ts'
import type { MediaSubmission, MediaSubmitResult, ReviewSubmission, ReviewSubmitResult } from '../executor/submissions.ts'
import type { WorkerReport } from '../core/index.ts'
import { readResource, type ResourceHost } from './resources.ts'
import { IM_WORDS, readTool, tool, wordCount, type Tool } from './tool.ts'

/**
 * `ready` 报告的门禁收口面(60 号 WP0)。生产注入 `TicketGates.report` 的结构半边;
 * 返回落库后的真实 Ticket 与门禁判定,使 relay 恒读门禁后的状态(不得用 args.state)。
 */
export type GatesSink = (ticketId: string, report: WorkerReport) => GateReportResult

/** worker 工具面的宿主依赖(EngineForExecutor 的 worker 半边,34 号 §3)。 */
export interface WorkerToolsHost {
  /** worker 请求 Engine 的面:report/reply/markUnrelated/handback/followForContext。 */
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  /** 租户库面:工单状态复查与回执状态读。 */
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'workspaceDir'>
  /** 回执出站面(ack 排队后 flush 至静止)。 */
  readonly outbox: Pick<Outbox, 'status' | 'sent'>
  /** 读取面资源宿主(resources.ts;worker 只可读其自己工单的子树)。 */
  readonly resources: ResourceHost
  /** 汇报到主会话的 relay(幂等 id 由 resultRelay 派生;经装配面的 relay 队列投递)。 */
  relay(requestId: string, text: string): void
  /**
   * ★60 号 WP0:R2 门禁收口(executor/gates.ts 的 `TicketGates.report`)。
   * 注入时 `ready` 报告先过结构门——不过则真实落 failed('gate:structure');
   * 未注入(裸单测宿主)退回直接 report,不伪造门禁通过(门禁语义的缺口由此显式可见)。
   */
  readonly gates?: GatesSink
  /**
   * ★60 号 WP7(60 §11.2/§11.3):结构化交付物提交面——review_submit/media_submit 的宿主
   * 实现(executor/submissions.ts)。**缺席 = 两个工具不可调用**(工具仍在面上,调用即
   * 明确报「本部署未接入」,不静默成功)。
   */
  readonly submit?: {
    review(ticketId: string, submission: ReviewSubmission): ReviewSubmitResult
    media(ticketId: string, submission: MediaSubmission): MediaSubmitResult
  }
}

/**
 * 工单解析面:从 execute 上下文的执行主体(dsh ToolRunContext.agent)现解析其工单 id。
 * 全局注册形态(plugin.ts 的 worker 工具面接线,2026-11-23)传 `agent => ticketOfSession(agent.id)`;
 * 测试/单工单形态见 {@link workerTools}。
 */
export type WorkerTicketResolver = (agent: unknown) => string | undefined

/**
 * worker 的 6 个工具·动态绑定版(全局注册 + when 分面用):每次 execute 从执行主体的
 * agent.id 现解析工单绑定——worker session 跨宿主重启 resume 后无需重装(2026-11-23
 * 线上工单 4e348403 的 report/answer 通道不可用根因即本面从未接线,重启后的存量
 * worker 会话由此形态直接恢复工具面)。
 */
export function workerToolsFor(host: WorkerToolsHost, ticketIdOf: WorkerTicketResolver): Tool[] {
  const ticketIdOfCall = (agent: unknown): string => {
    const ticketId = ticketIdOf(agent)
    if (ticketId === undefined) throw new Error('本工具只能在 worker session(worker-<ticketId>)里调用')
    return ticketId
  }
  return [
    readTool('读 resource 参数列出的本工单的一页资源;跟随 next_offset,页面点名 next_resource 时读它。R4 产物经 ticket/<id>/files 列出、ticket/<id>/file/<path> 读全文——读文件,不要凭记忆汇报。',
      true, async (resource, offset, limit, signal, agent) =>
        readResource(host.resources, resource, offset, limit, ticketIdOfCall(agent), signal)),
    tool({
      name: 'orchestrator_ack',
      description: '在实质开工前确认一条原始的人的请求,如 replies 段所说;它作为对那条消息的回复发出。',
      schema: z.object({
        trigger_id: z.string().describe('要确认的原始人消息的 trigger id'),
        text: z.string().trim().min(1).refine(text => wordCount(text) <= IM_WORDS, `至多 ${IM_WORDS} 词(中文按词);写一句短话。`).describe(`至多 ${IM_WORDS} 词;支持 Markdown。`),
      }).strict(),
      execute: async (args, _signal, agent) => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId: ticketIdOfCall(agent), triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.outbox.sent()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id) ?? reply.status, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: '停止跟随一条与本工单无关的已 attach 线程,如 work 段所说;工单自己的线程不能由它丢弃。',
      schema: z.object({
        thread: z.string().min(1).describe('线程键;trigger/<id> 的 thread 字段显示它,如 feishu:<chat>:<root> 或 github:<number>。'),
        reason: z.string().trim().min(1).max(300).describe('一句话说明该线程为何与本工单无关。'),
      }).strict(),
      execute: (args, _signal, agent) => Promise.resolve().then(() => {
        host.engine.markUnrelated(ticketIdOfCall(agent), args.thread, args.reason)
        return { removed: true, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: '为仅读上下文跟随一条相关线程,如一个 Issue 或另一条 PR;它不授予任何权力。',
      schema: z.object({
        thread: z.string().describe('线程键,如 github:<number>。'),
        reason: z.string().trim().min(1).max(300).describe('一句话说明它与本工单的关系。'),
      }).strict(),
      execute: (args, _signal, agent) => Promise.resolve().then(() => {
        // 线程键必须形如 <source>:<id>(SA 同构校验)。
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('线程键形如 <source>:<id>,如 github:<number>')
        const ticketId = ticketIdOfCall(agent)
        const followed = host.engine.followForContext(ticketId,
          { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: '把一条请求超出本工单(或属于别的工单)的消息交回,做一次全新评估;每条消息至多交回一次。另一张工单仍在裁决它时 queued 为 false;从未属于本工单的消息(如 bot 的)也返回 false,它不经本工单即被评估。',
      schema: z.object({
        trigger_id: z.string().min(1).describe('要交回的消息 id'),
        reason: z.string().trim().min(1).max(300).describe('一句话说明它请求了本工单之外的什么。'),
      }).strict(),
      execute: (args, _signal, agent) => Promise.resolve().then(() => ({ trigger_id: args.trigger_id,
        queued: host.engine.handback(ticketIdOfCall(agent), args.trigger_id, args.reason) })),
    }),
    tool({
      name: 'orchestrator_report',
      description: '汇报六态之一(progress/waiting/ready/blocked/failed/dropped),如 work 与 handoff 段所说。给人的问题只走 human_action(Attention);ready 只在 R2 门禁通过后报(结构产物在 .ticket/<id>/ 下,worker 自述不构成 ready)。绝不直接与人对话。',
      schema: z.object({
        state: z.enum(['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']).describe('六态汇报'),
        summary: z.string().min(1).describe('一段汇报摘要;relay 中截断为 600 字符(28 号 §1.1)。'),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('给人的一个具体问题(progress 亦可带);省略即保留现行问题,null 清除它。'),
        question_for_trigger_id: z.string().optional().describe('带 human_action 时:提出该问题的人的消息;问题回到那个人写下之处。'),
        reply_to_trigger_id: z.string().optional().describe('本报告所答复的那条人的显式提问;普通进度不用。'),
      }).strict(),
      execute: async (args, signal, agent) => {
        signal.throwIfAborted()
        const ticketId = ticketIdOfCall(agent)
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('工单已结束(PR 已关闭或工作已完成);不要恢复它')
        const report = { state: args.state, summary: args.summary,
          ...(args.human_action !== undefined && args.human_action !== null ? { question: args.human_action } : {}),
          ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
          ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
        // ★60 号 WP0:ready 经 TicketGates 收口(24 §5.5-R2「worker 自述作废」)。
        // 门禁不过 → Engine 落 failed('gate:structure'),relay 必须报这个真实状态,
        // 不能拿 args.state 拼一条「已 ready」的内部通知(60 号 §11.1 明令)。
        const gated = args.state === 'ready' && host.gates !== undefined
          ? host.gates(ticketId, { state: 'ready', summary: args.summary })
          : undefined
        const updated = gated !== undefined ? gated.ticket : host.engine.report(ticketId, report)
        // relay 读**落库后**的真实状态与摘要(幂等 id 由工单与报告内容派生——35 号 A14 resultRelay)。
        // assignments 缺席时退回本次入参(极简宿主/单测替身;真实 Engine 恒带 assignments)。
        const stored = Array.isArray(updated.assignments) ? latestReport(updated) : undefined
        const state = stored?.state ?? args.state
        const summary = stored?.summary ?? args.summary
        const relay = resultRelay(updated, state, summary)
        host.relay(relay.id, relay.text)
        return Promise.resolve({ reported: true, state, read: `ticket/${ticketId}/result`,
          ...(gated?.gated === true && !gated.passed
            ? { gate: { passed: false, findings: gated.findings } } : {}),
          ...(updated.attention ? { attention: updated.attention } : {}) })
      },
    }),
    // ★60 号 WP7(60 §11.2):reviewer 的专用提交面——它没有通用写工具,结论由宿主校验后
    // 写入 `<ticket>/review.json`;review 规格的结构门只认这个文件。
    tool({
      name: 'orchestrator_review_submit',
      description: '提交结构化审查结论(仅 reviewer 工单):findings + evidence + conclusion。宿主校验后写入本工单的 review.json 并通过结构门;不要为了写报告去用通用写工具(审查会话没有写权限)。',
      schema: z.object({
        conclusion: z.enum(['pass', 'pass-with-notes', 'fail']).describe('结论:pass 可接受 / pass-with-notes 可接受但有非阻塞问题 / fail 不可接受'),
        evidence: z.string().trim().min(1).describe('总体证据:检查了哪些文件、跑了什么命令、看到了什么'),
        findings: z.array(z.object({
          severity: z.enum(['blocker', 'major', 'minor', 'info']).describe('blocker 必须修才能过;major/minor/info 为非阻塞级'),
          issue: z.string().trim().min(1).describe('问题一句话'),
          evidence: z.string().trim().min(1).describe('证据:文件:行、命令输出或原话'),
        }).strict()).describe('逐条发现;非 pass 结论至少一条'),
      }).strict(),
      execute: (args, signal, agent) => {
        signal.throwIfAborted()
        const ticketId = ticketIdOfCall(agent)
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('工单已结束;不要提交审查结论')
        // 工作类型校验(60 §11.2):只有 reviewer 工单能提交审查结论——别的类型应走各自的
        // 交付物,不能借这个工具把任意文件塞进工单目录。
        const workType = current.execution?.workType
        if (workType !== undefined && workType !== 'reviewer') {
          throw new Error(`本工单的工作类型是 ${workType},不接受审查结论提交`)
        }
        if (host.submit === undefined) throw new Error('本部署未接入结构化提交面(review_submit 不可用)')
        const result = host.submit.review(ticketId, { conclusion: args.conclusion, evidence: args.evidence,
          findings: args.findings.map(finding => ({ ...finding })) })
        return Promise.resolve(!result.ok
          ? { submitted: false, problems: result.problems }
          : { submitted: true, file: result.file, blockers: result.blockers })
      },
    }),
    // ★60 号 WP7(60 §11.3):媒体工单的专用提交面——产物清单由宿主校验并写 media.json。
    tool({
      name: 'orchestrator_media_submit',
      description: '提交媒体产物清单(仅 image/video 工单):每条给 path/kind/model/prompt 与可选参数。宿主校验文件存在于本工单目录、扩展名与类型一致、非空,并写入 media.json;元数据缺失或路径越界即拒。',
      schema: z.object({
        kind: z.enum(['image', 'video']).describe('产物类别,须与工单的工作类型一致'),
        artifacts: z.array(z.object({
          path: z.string().trim().min(1).describe('工单目录内的相对路径,如 .eterna/images/cat.png'),
          kind: z.enum(['image', 'video']).describe('本条产物类别'),
          model: z.string().trim().min(1).describe('实际使用的生成模型'),
          prompt: z.string().trim().min(1).describe('生成提示词'),
          params: z.record(z.string(), z.unknown()).optional().describe('生成参数(尺寸/时长/画幅等)'),
          sourceUrl: z.string().trim().min(1).optional().describe('来源 URL(若经远程生成)'),
          durationSeconds: z.number().positive().optional().describe('视频时长(秒);有则如实记录'),
        }).strict()).min(1).describe('产物清单;至少一条'),
      }).strict(),
      execute: (args, signal, agent) => {
        signal.throwIfAborted()
        const ticketId = ticketIdOfCall(agent)
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('工单已结束;不要提交产物')
        const workType = current.execution?.workType
        if (workType !== undefined && workType !== 'image' && workType !== 'video') {
          throw new Error(`本工单的工作类型是 ${workType},不接受媒体产物提交`)
        }
        if (host.submit === undefined) throw new Error('本部署未接入结构化提交面(media_submit 不可用)')
        const result = host.submit.media(ticketId, { kind: args.kind,
          // exactOptionalPropertyTypes:zod 的可选键是 `T | undefined`,MediaArtifact 是 `T?`;
          // 逐键收窄(在场的才带),不整体断言。
          artifacts: args.artifacts.map(artifact => ({ path: artifact.path, kind: artifact.kind,
            model: artifact.model, prompt: artifact.prompt,
            ...(artifact.params !== undefined ? { params: artifact.params } : {}),
            ...(artifact.sourceUrl !== undefined ? { sourceUrl: artifact.sourceUrl } : {}),
            ...(artifact.durationSeconds !== undefined ? { durationSeconds: artifact.durationSeconds } : {}) })) })
        return Promise.resolve(!result.ok
          ? { submitted: false, problems: result.problems }
          : { submitted: true, file: result.file, artifacts: result.artifacts.length })
      },
    }),
  ]
}

/**
 * worker 的 6 个工具·单工单绑定版(SA executorTools(host, ticket) 同构签名,既有测试与
 * 调用面):等价于把 {@link workerToolsFor} 的解析面钉死为本工单。生产注册走动态版
 * (plugin.ts 的 worker 工具面接线,2026-11-23 起)。
 */
export function workerTools(host: WorkerToolsHost, ticket: Ticket): Tool[] {
  return workerToolsFor(host, () => ticket.id)
}
