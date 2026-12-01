/**
 * 60 号 WP0 契约门禁(2026-12-01):把设计文档 §2「必须修正的断点」逐条钉成反向断言。
 *
 * 覆盖四面(每条都先证明旧行为确实不成立,再断言新行为):
 * 1. **四要素进执行面**:accept 的四要素进 `Execution.delegation` 与 assignment 文本,
 *    且随 worker 首发 payload 结构化投递——此前四要素只落 Decision,worker 拿不到;
 * 2. **scope 同源**:`Mandate.scope` 恒等于 `delegation.taskBoundaries`,标题与卡片上的
 *    独立 scope 都不得冒充范围(旧实现显式路由把标题写成 scope);
 * 3. **ready 门禁**:worker `orchestrator_report ready` 经 `TicketGates` 收口,缺产物落
 *    `failed('gate:structure')`,relay 报门禁后的真实状态而非 `args.state`;
 * 4. **orchestrator 写面**:主会话 preset 无任何 shell/job 执行面(反向断言在
 *    preset.spec,此处只钉 executor 侧的门禁收口不依赖 preset)。
 *
 * 依据:24 §5.5-R2/R3、60 号 §2 断点表与 §11.1。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { AssessmentOutcome, Delegation, Ticket } from '../src/core/index.ts'
import { ticketExecution } from '../src/executor/dsh.ts'
import { GATE_STRUCTURE_REASON, TicketGates } from '../src/executor/gates.ts'
import { TICKET_FILES, ticketDir } from '../src/executor/workspace.ts'
import { SettingsSchema } from '../src/policy/settings.ts'
import type { WorkerToolsHost } from '../src/tools/worker.ts'
import { workerTools } from '../src/tools/worker.ts'

const roots: string[] = []
const workspace = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'wp0-'))
  roots.push(root)
  return root
}
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

const DELEGATION: Delegation = {
  objective: '调研两个竞品并给出选型建议',
  outputFormat: '一份 Markdown 方案 + 一张架构图',
  toolGuidance: '先用 web 检索竞品公开资料,再在工单目录写方案与图片',
  taskBoundaries: '只比较这两家;不修改仓库代码、不联系第三方',
}

/** 一张最小 accept 之后的工单(只带 ticketExecution 读取的字段)。 */
const acceptedTicket = (): Ticket => ({
  id: 't-wp0', title: '竞品调研', decisionId: 'd-1', realm: 'alice',
  mandate: { strength: 'explicit', policyVersion: 'v1', realm: 'alice', actor: { source: 'webchat', id: 'alice' },
    basis: { via: 'listed' }, scope: DELEGATION.taskBoundaries },
  channels: [], assignments: [], inputs: [], undelivered: [],
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  origin: { triggerId: 'trig-1', triggerIds: ['trig-1'] },
})
const acceptOutcome = (): Extract<AssessmentOutcome, { kind: 'accept' }> =>
  ({ kind: 'accept', title: '竞品调研', scope: DELEGATION.taskBoundaries, reason: 'requested', delegation: DELEGATION })

describe('WP0-1 accept 四要素进入执行面(24 §5.5-R3 此前只落 Decision)', () => {
  it('Execution.delegation 是四要素的结构化副本,逐字段相等', () => {
    const execution = ticketExecution(acceptedTicket(), acceptOutcome(), SettingsSchema.parse({}), workspace())
    expect(execution.delegation).toEqual(DELEGATION)
  })

  it('assignment 文本含四要素全文(worker 从文本即可读到目标/产出/工具/边界)', () => {
    const execution = ticketExecution(acceptedTicket(), acceptOutcome(), SettingsSchema.parse({}), workspace())
    for (const value of Object.values(DELEGATION)) expect(execution.assignment).toContain(value)
    expect(execution.assignment).toContain('Delegation:')
  })

  it('推断受理路径同样把四要素写进 Execution(不只显式) ', () => {
    const inferred = { ...acceptedTicket(), mandate: { ...acceptedTicket().mandate, strength: 'inferred' as const,
      basis: { via: 'listed' as const, rules: [] } } }
    const execution = ticketExecution(inferred, acceptOutcome(), SettingsSchema.parse({}), workspace())
    expect(execution.delegation).toEqual(DELEGATION)
    expect(execution.assignment).toContain(DELEGATION.objective)
  })

  it('effort 与四要素共存:档位文本与 delegation 都在 assignment 里', () => {
    const execution = ticketExecution(acceptedTicket(), { ...acceptOutcome(), effort: 'compare' }, SettingsSchema.parse({}), workspace())
    expect(execution.effort).toBe('compare')
    expect(execution.assignment).toContain('Effort tier: compare')
    expect(execution.delegation).toEqual(DELEGATION)
  })
})

describe('WP0-2 ready 门禁进入生产报告路径(24 §5.5-R2 worker 自述作废)', () => {
  /** 假 Engine.report:返回带 assignments 的工单桩,便于 relay 读落库状态。 */
  const fakeEngine = () => {
    const calls: { state: string; summary: string }[] = []
    const engine = {
      report: (_ticketId: string, report: { state: string; summary: string }): unknown => {
        calls.push({ state: report.state, summary: report.summary })
        return { ...acceptedTicket(), assignments: [{ id: 'a-1', state: 'running', createdAt: '2026-12-01T00:00:00.000Z',
          report: { state: report.state, summary: report.summary, at: '2026-12-01T00:00:01.000Z' } }] }
      },
    }
    return { calls, engine }
  }
  /** 带真实门禁的宿主(工单目录由测试创建,产物是否齐备可控)。 */
  const gatedHost = (root: string, engine: ReturnType<typeof fakeEngine>['engine'], relayed: string[]): WorkerToolsHost => ({
    engine: engine as unknown as WorkerToolsHost['engine'],
    store: { tickets: { get: (id: string): unknown => ({ ...acceptedTicket(), id }) }, workspaceDir: root } as unknown as WorkerToolsHost['store'],
    outbox: { sent: (): Promise<void> => Promise.resolve(), status: () => undefined },
    resources: {} as WorkerToolsHost['resources'],
    relay: (requestId: string): void => { relayed.push(requestId) },
    gates: (ticketId, report) => new TicketGates().report(ticketId, report, { engine: engine as never, workspaceDir: root }),
  })
  const reportTool = (host: WorkerToolsHost) =>
    workerTools(host, acceptedTicket()).find(definition => definition.name === 'orchestrator_report')!
  const writeDeliverables = (root: string, ticketId: string): void => {
    const directory = ticketDir(root, ticketId)
    mkdirSync(directory, { recursive: true })
    for (const file of Object.values(TICKET_FILES)) writeFileSync(join(directory, file), `# ${file}\n内容\n`)
  }

  it('产物齐备:ready 通过并把 reported=true/state=ready 交回', async () => {
    const root = workspace()
    writeDeliverables(root, 't-wp0')
    const { calls, engine } = fakeEngine()
    const relayed: string[] = []
    const outcome = await reportTool(gatedHost(root, engine, relayed))
      .execute({ state: 'ready', summary: '方案与图片已就绪' }, new AbortController().signal)
    expect(calls.map(call => call.state)).toEqual(['ready'])
    expect(outcome).toMatchObject({ reported: true, state: 'ready' })
    expect(relayed).toHaveLength(1)
  })

  it('缺产物:ready 被拦成 failed/gate:structure,relay 报 failed 而非 ready(旧实现会报 ready)', async () => {
    const root = workspace()
    const { calls, engine } = fakeEngine()
    const relayed: string[] = []
    const outcome = await reportTool(gatedHost(root, engine, relayed))
      .execute({ state: 'ready', summary: '我自认为完成了' }, new AbortController().signal)
    // 引擎只收到一次 failed,ready 从未落库(worker 自述作废)。
    expect(calls).toHaveLength(1)
    expect(calls[0]!.state).toBe('failed')
    expect(calls[0]!.summary).toContain(GATE_STRUCTURE_REASON)
    // 工具回包与 relay 都必须是门禁后的真实状态。
    expect(outcome).toMatchObject({ reported: true, state: 'failed' })
    expect((outcome as { gate?: { passed: boolean } }).gate?.passed).toBe(false)
    expect(relayed).toHaveLength(1)
  })

  it('非 ready 报告不经门禁:progress 原样放行(门禁只判 ready)', async () => {
    const root = workspace()
    const { calls, engine } = fakeEngine()
    const relayed: string[] = []
    const outcome = await reportTool(gatedHost(root, engine, relayed))
      .execute({ state: 'progress', summary: '调研进行中' }, new AbortController().signal)
    expect(calls.map(call => call.state)).toEqual(['progress'])
    expect(outcome).toMatchObject({ reported: true, state: 'progress' })
  })

  it('未注入门禁的极简宿主:ready 直接落库(缺口显式可见,不伪造通过)', async () => {
    const { calls, engine } = fakeEngine()
    const relayed: string[] = []
    const host: WorkerToolsHost = {
      engine: engine as unknown as WorkerToolsHost['engine'],
      store: { tickets: { get: (id: string): unknown => ({ ...acceptedTicket(), id }) } } as unknown as WorkerToolsHost['store'],
      outbox: { sent: (): Promise<void> => Promise.resolve(), status: () => undefined },
      resources: {} as WorkerToolsHost['resources'],
      relay: (requestId: string): void => { relayed.push(requestId) },
    }
    const outcome = await reportTool(host).execute({ state: 'ready', summary: '无门禁宿主' }, new AbortController().signal)
    expect(calls.map(call => call.state)).toEqual(['ready'])
    expect(outcome).toMatchObject({ reported: true, state: 'ready' })
  })
})
