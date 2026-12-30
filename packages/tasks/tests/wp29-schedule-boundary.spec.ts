/**
 * WP2.9 / D9:官方 schedule 边界与多账号任务隔离。
 *
 * ## 为什么钉这一组
 * 官方 `schedule` 服务把任务写在 Host 级 storage domain(`<DSH_HOME>/storages/schedule.json`),
 * 记录无 creator/tenant 字段且 target 可为任意 sessionId —— 多账号下桥接即跨租户越界。
 * D9 拍板「若桥接先隔离 storage/creator;不做前禁用」,WP2.9 的结论是**当前不桥接**:
 * - 默认 `scheduleSource='off'`,不引入任何 schedule Source/存储;
 * - `scheduleSource='isolated'`(路线预留)当前 fail-closed 拒绝装配,不静默回落全局存储;
 * - 两账号任务物理分库且互不可见(跨账号任务隔离回归)。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  assertSupportedScheduleSource, createTasks, OFFICIAL_SCHEDULE_BOUNDARY_REASON,
  resolveScheduleSource, SCHEDULE_SOURCE_ENV, type TasksRuntime,
} from '../src/index.ts'
import { perAccountOptions } from '../src/session/multi-account.ts'
import type { AccountContext } from '../src/session/account.ts'
import type { ScopeResult, SourceScope } from '../src/core/index.ts'
import { MEMBER, SOURCE, humanTrigger } from './fixtures/host.ts'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tasks-wp29-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const testScope: SourceScope = {
  scope: ({ source }): ScopeResult =>
    source === SOURCE ? { listened: true, observed: true, row: 'main' } : { listened: false, reason: 'not_listened' },
}

const boot = (realm: string, overrides: Record<string, unknown> = {}): TasksRuntime =>
  createTasks({
    tenantRoot: root,
    realm,
    passIntervalMs: 3_600_000,
    scope: testScope,
    ...overrides,
  })

const openTicket = (runtime: TasksRuntime, triggerId: string, title: string): string => {
  runtime.store.saveSettings({ policy: { sources: { [SOURCE]: { allowed: [{ id: MEMBER, name: runtime.realm }] } } } })
  const trigger = humanTrigger(triggerId, `@bot ${title}`)
  expect(runtime.engine.receive(trigger)).toBe('stored')
  runtime.pass()
  const candidate = runtime.engine.candidate(trigger.id)
  expect(candidate).toBeDefined()
  runtime.engine.candidateDelivered(candidate!.evalId)
  const decision = runtime.engine.decide(trigger.id, {
    kind: 'accept',
    title,
    scope: 'Do the work.',
    reason: 'explicit request',
    delegation: {
      objective: 'Do it.',
      outputFormat: 'A summary.',
      toolGuidance: 'Use the read tools.',
      taskBoundaries: 'Only the request.',
    },
  })
  expect(decision.ticketId).toBeTruthy()
  return decision.ticketId as string
}

describe('scheduleSource 开关(WP2.9/D9)', () => {
  it('缺省 off:不桥接官方 schedule,运行时不携带任何官方 schedule Source', async () => {
    mkdirSync(join(root, 'alice'), { recursive: true })
    const runtime = boot('alice')
    try {
      expect(runtime.scheduleSource).toBe('off')
      // 未创建 Host 级 storages/schedule.json 之类全局存储。
      expect(existsSync(join(root, 'storages'))).toBe(false)
      expect(resolveScheduleSource(undefined, '')).toBe('off')
      expect(assertSupportedScheduleSource(undefined, '')).toBe('off')
    } finally {
      await runtime.dispose()
    }
  })

  it('isolated 路线预留但未实现:装配期 fail-closed 抛错(不静默桥接全局存储)', () => {
    expect(() => assertSupportedScheduleSource('isolated', '')).toThrow(OFFICIAL_SCHEDULE_BOUNDARY_REASON)
    expect(() => createTasks({ tenantRoot: root, realm: 'alice', scheduleSource: 'isolated' })).toThrow(/fail-closed/)
    // 抛错发生在开库前:未创建 realm 目录/任务库。
    expect(existsSync(join(root, 'alice'))).toBe(false)
  })

  it('环境变量优先于行配置(不改 profile 即可回退 off);非法值 fail-closed', () => {
    expect(resolveScheduleSource('isolated', 'off')).toBe('off')
    expect(resolveScheduleSource('off', 'isolated')).toBe('isolated')
    expect(() => resolveScheduleSource('bogus' as never, '')).toThrow(/仅支持 off\|isolated/)
    expect(() => resolveScheduleSource('off', 'bogus')).toThrow(SCHEDULE_SOURCE_ENV)
    const previous = process.env.ETERNA_TASKS_SCHEDULE_SOURCE
    process.env.ETERNA_TASKS_SCHEDULE_SOURCE = 'isolated'
    try {
      expect(() => createTasks({ tenantRoot: root, realm: 'alice' })).toThrow(/fail-closed/)
    } finally {
      if (previous === undefined) delete process.env.ETERNA_TASKS_SCHEDULE_SOURCE
      else process.env.ETERNA_TASKS_SCHEDULE_SOURCE = previous
    }
  })
})

describe('跨账号任务隔离', () => {
  it('两账号任务库物理分离、互不可见;perAccountOptions 保留 scheduleSource=off 边界', async () => {
    const aliceWorkspace = join(root, 'alice')
    const bobWorkspace = join(root, 'bob')
    mkdirSync(aliceWorkspace, { recursive: true })
    mkdirSync(bobWorkspace, { recursive: true })
    const alice: AccountContext = { realm: 'alice', ownerId: 1, workspaceRoot: aliceWorkspace }
    const bob: AccountContext = { realm: 'bob', ownerId: 2, workspaceRoot: bobWorkspace }
    const base = { passIntervalMs: 3_600_000, scope: testScope, scheduleSource: 'off' as const }
    const aliceDerived = perAccountOptions(base, alice)
    const bobDerived = perAccountOptions(base, bob)
    expect(aliceDerived.realm).toBe('alice')
    expect(bobDerived.realm).toBe('bob')
    expect(aliceDerived.options.scheduleSource).toBe('off')
    expect(bobDerived.options.scheduleSource).toBe('off')

    // 与多账号装配同构:perAccountOptions 的 realm 独立返回,createTasks 时必须显式并回。
    const aliceRuntime = createTasks({ ...aliceDerived.options, realm: aliceDerived.realm })
    const bobRuntime = createTasks({ ...bobDerived.options, realm: bobDerived.realm })
    try {
      const aliceTicket = openTicket(aliceRuntime, '1', 'Alice 的合同审查')
      const bobTicket = openTicket(bobRuntime, '1', 'Bob 的预算复核')
      expect(aliceTicket).not.toBe(bobTicket)

      // 各自快照只含本账号工单。
      expect(aliceRuntime.snapshot().tickets.map(ticket => ticket.id)).toEqual([aliceTicket])
      expect(bobRuntime.snapshot().tickets.map(ticket => ticket.id)).toEqual([bobTicket])
      // 物理分库:用对方工单 id 在本账号库查询恒为空。
      expect(aliceRuntime.store.tickets.get(bobTicket)).toBeUndefined()
      expect(bobRuntime.store.tickets.get(aliceTicket)).toBeUndefined()
      expect(aliceRuntime.store.path).toBe(join(aliceWorkspace, '.eterna', 'tasks.sqlite3'))
      expect(bobRuntime.store.path).toBe(join(bobWorkspace, '.eterna', 'tasks.sqlite3'))
      // 行级 realm 归属仍是各自账号。
      expect(aliceRuntime.store.tickets.get(aliceTicket)?.realm).toBe('alice')
      expect(bobRuntime.store.tickets.get(bobTicket)?.realm).toBe('bob')
      // 官方 schedule 边界:两个账号 runtime 都是 off,且没有全局 schedule 存储目录。
      expect(aliceRuntime.scheduleSource).toBe('off')
      expect(bobRuntime.scheduleSource).toBe('off')
      expect(existsSync(join(root, 'storages'))).toBe(false)
    } finally {
      await aliceRuntime.dispose()
      await bobRuntime.dispose()
    }
  })
})
