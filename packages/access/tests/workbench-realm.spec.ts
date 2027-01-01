/**
 * 工作台实时流「归属 + 就绪」共享判定叶子模块:与 stream.ts 守卫同口径,
 * `/access/api/me`(canSubscribeWorkbench / workbenchStreamReady)与 SSE 守卫共用单一事实源。
 * 覆盖 tasks 反射键/读取参数/顺序、realm 形态防御、hub 形状与 ready 真值矩阵、
 * 不读 hub 的短路路径、异常不吞、动态切换、角色矩阵与 fail-closed。
 */
import { describe, expect, it } from 'vitest'
import {
  canSubscribeWorkbench, tasksRealmOf, workbenchStreamAccess,
  WORKBENCH_STREAM_SERVICE_KEY, WORKBENCH_TASKS_SERVICE_KEY,
} from '../src/workbench-realm.ts'

const reflectOf = (raw: unknown, calls?: Array<[string, boolean | undefined]>) => ({
  get: (name: string, strict?: boolean): unknown => {
    calls?.push([name, strict])
    return name === 'tasks' ? raw : undefined
  },
})

const reflectWith = (
  tasksRaw: unknown,
  hubRaw: unknown,
  calls?: Array<[string, boolean | undefined]>,
  onStreamGet?: () => void,
) => ({
  get: (name: string, strict?: boolean): unknown => {
    calls?.push([name, strict])
    if (name === WORKBENCH_TASKS_SERVICE_KEY) return tasksRaw
    if (name === WORKBENCH_STREAM_SERVICE_KEY) {
      onStreamGet?.()
      return hubRaw
    }
    return undefined
  },
})

const admin = { role: 'admin', account: 'boss' }
const owner = { role: 'user', account: 'Mr.Ma' }
const ownerApprover = { role: 'approver', account: 'Mr.Ma' }
const outsider = { role: 'user', account: 'other' }
const outsiderApprover = { role: 'approver', account: 'other' }

describe('workbench-realm 叶子模块', () => {
  it('WORKBENCH_TASKS_SERVICE_KEY = tasks;读取经 reflect.get("tasks", false)', () => {
    expect(WORKBENCH_TASKS_SERVICE_KEY).toBe('tasks')
    const calls: Array<[string, boolean | undefined]> = []
    expect(tasksRealmOf(reflectOf({ realm: 'Mr.Ma' }, calls))).toBe('Mr.Ma')
    expect(calls).toEqual([['tasks', false]])
  })

  it('tasksRealmOf:reflect 缺席/反射缺席/null/非对象/空串/非字符串 → undefined,不抛', () => {
    expect(tasksRealmOf(undefined)).toBeUndefined()
    expect(tasksRealmOf({ get: () => undefined })).toBeUndefined()
    expect(tasksRealmOf(reflectOf(null))).toBeUndefined()
    expect(tasksRealmOf(reflectOf('Mr.Ma'))).toBeUndefined()
    expect(tasksRealmOf(reflectOf(42))).toBeUndefined()
    expect(tasksRealmOf(reflectOf({}))).toBeUndefined()
    expect(tasksRealmOf(reflectOf({ realm: '' }))).toBeUndefined()
    expect(tasksRealmOf(reflectOf({ realm: '   ' }))).toBe('   ')
    expect(tasksRealmOf(reflectOf({ realm: 123 }))).toBeUndefined()
    expect(tasksRealmOf(reflectOf({ realm: null }))).toBeUndefined()
    expect(tasksRealmOf(reflectOf({ realm: ['Mr.Ma'] }))).toBeUndefined()
    // 多账号聚合形态原样返回 '*'(归属判定另行 fail-closed,由 stream 503 表达)
    expect(tasksRealmOf(reflectOf({ realm: '*' }))).toBe('*')
  })

  it('canSubscribeWorkbench:admin 恒 true(反射缺席也可);域主 true;其余 false', () => {
    expect(canSubscribeWorkbench(admin, undefined)).toBe(true)
    expect(canSubscribeWorkbench(admin, reflectOf(undefined))).toBe(true)
    expect(canSubscribeWorkbench(admin, reflectOf({ realm: 'Mr.Ma' }))).toBe(true)
    expect(canSubscribeWorkbench(admin, reflectOf({ realm: '*' }))).toBe(true)

    expect(canSubscribeWorkbench(owner, reflectOf({ realm: 'Mr.Ma' }))).toBe(true)
    expect(canSubscribeWorkbench(ownerApprover, reflectOf({ realm: 'Mr.Ma' }))).toBe(true)

    expect(canSubscribeWorkbench(outsider, reflectOf({ realm: 'Mr.Ma' }))).toBe(false)
    expect(canSubscribeWorkbench(outsiderApprover, reflectOf({ realm: 'Mr.Ma' }))).toBe(false)
    // 多账号聚合 '*' 不是任何非 admin 的账号域
    expect(canSubscribeWorkbench({ role: 'user', account: 'Mr.Ma' }, reflectOf({ realm: '*' }))).toBe(false)
    // 归属门本身只比对 realm===account;聚合 '*' 的 503 由 stream 独立分支拦截
    expect(canSubscribeWorkbench({ role: 'user', account: '*' }, reflectOf({ realm: '*' }))).toBe(true)
  })

  it('canSubscribeWorkbench:非 admin 在 reflect/realm 各种缺失与畸形下 fail-closed false,不抛', () => {
    const users = [
      { role: 'user', account: 'Mr.Ma' },
      { role: 'approver', account: 'Mr.Ma' },
      { role: 'user', account: 'other' },
      { role: 'unknown-role', account: 'Mr.Ma' },
    ]
    const reflections: Array<ReturnType<typeof reflectOf> | undefined> = [
      undefined,
      { get: () => undefined },
      reflectOf(null),
      reflectOf('str'),
      reflectOf({}),
      reflectOf({ realm: '' }),
      reflectOf({ realm: 7 }),
      reflectOf({ realm: null }),
      reflectOf({ realm: undefined }),
      reflectOf({ realm: { toString: () => 'Mr.Ma' } }),
    ]
    for (const user of users) {
      for (const reflect of reflections) {
        expect(canSubscribeWorkbench(user, reflect), `${user.role}/${user.account}`).toBe(false)
      }
    }
  })

  it('WORKBENCH_STREAM_SERVICE_KEY = eternaWorkbenchStream;共享判定先读 tasks 再读 hub(strict=false)', () => {
    expect(WORKBENCH_STREAM_SERVICE_KEY).toBe('eternaWorkbenchStream')
    const calls: Array<[string, boolean | undefined]> = []
    const reflect = reflectWith({ realm: 'Mr.Ma' }, { ready: () => true }, calls)
    expect(workbenchStreamAccess(admin, reflect)).toEqual({ allowed: true, ready: true, reason: 'ready' })
    expect(calls).toEqual([['tasks', false], ['eternaWorkbenchStream', false]])

    const ownerCalls: Array<[string, boolean | undefined]> = []
    const ownerAccess = workbenchStreamAccess(owner, reflectWith({ realm: 'Mr.Ma' }, { ready: () => true }, ownerCalls))
    expect(ownerAccess).toEqual({ allowed: true, ready: true, reason: 'ready' })
    expect(ownerCalls).toEqual([['tasks', false], ['eternaWorkbenchStream', false]])
  })

  it('workbenchStreamAccess 真值矩阵:归属通过 × 就绪(固定 realm/多账号/hub 缺席/未就绪/形状不符)', () => {
    const readyHub = { ready: () => true }
    // admin × 固定 realm × hub ready → allowed true / ready true
    expect(workbenchStreamAccess(admin, reflectWith({ realm: 'Mr.Ma' }, readyHub)))
      .toEqual({ allowed: true, ready: true, reason: 'ready' })
    // admin × hub 未就绪
    expect(workbenchStreamAccess(admin, reflectWith({ realm: 'Mr.Ma' }, { ready: () => false })))
      .toEqual({ allowed: true, ready: false, reason: 'not-ready' })
    // admin × hub 缺席/形状不符(null/非对象/ready 非函数/ready 返回非 true)
    const malformedHubs: unknown[] = [
      undefined, null, 'hub', 42, true, {}, { ready: true }, { ready: 'fn' }, { ready: () => 1 },
    ]
    for (const hub of malformedHubs) {
      const access = workbenchStreamAccess(admin, reflectWith({ realm: 'Mr.Ma' }, hub))
      expect(access, JSON.stringify(hub) ?? String(hub)).toEqual({ allowed: true, ready: false, reason: 'not-ready' })
    }
    // admin × realm='*' → allowed true / ready false(多账号)
    expect(workbenchStreamAccess(admin, reflectWith({ realm: '*' }, readyHub)))
      .toEqual({ allowed: true, ready: false, reason: 'multi-account' })
    // 域主(user/approver) × 固定 realm × hub ready → true/true;hub 未就绪 → true/false
    expect(workbenchStreamAccess(owner, reflectWith({ realm: 'Mr.Ma' }, readyHub)))
      .toEqual({ allowed: true, ready: true, reason: 'ready' })
    expect(workbenchStreamAccess(ownerApprover, reflectWith({ realm: 'Mr.Ma' }, readyHub)))
      .toEqual({ allowed: true, ready: true, reason: 'ready' })
    expect(workbenchStreamAccess(owner, reflectWith({ realm: 'Mr.Ma' }, { ready: () => false })))
      .toEqual({ allowed: true, ready: false, reason: 'not-ready' })
    expect(workbenchStreamAccess(owner, reflectWith({ realm: 'Mr.Ma' }, undefined)))
      .toEqual({ allowed: true, ready: false, reason: 'not-ready' })
    // 普通租户/非域主(即使健康部署)→ allowed false / ready false(权限与就绪分离)
    expect(workbenchStreamAccess(outsider, reflectWith({ realm: 'Mr.Ma' }, readyHub)))
      .toEqual({ allowed: false, ready: false, reason: 'forbidden' })
    expect(workbenchStreamAccess(outsiderApprover, reflectWith({ realm: 'Mr.Ma' }, readyHub)))
      .toEqual({ allowed: false, ready: false, reason: 'forbidden' })
    // 聚合 '*' 下非 admin 归属拒绝(403),不是多账号 503
    expect(workbenchStreamAccess(owner, reflectWith({ realm: '*' }, readyHub)))
      .toEqual({ allowed: false, ready: false, reason: 'forbidden' })
    expect(workbenchStreamAccess(outsider, reflectWith({ realm: '*' }, readyHub)))
      .toEqual({ allowed: false, ready: false, reason: 'forbidden' })
    // 归属门只比较 realm===account:账号名恰为 '*' 的域主 allowed=true,但多账号形态 ready=false
    expect(workbenchStreamAccess({ role: 'user', account: '*' }, reflectWith({ realm: '*' }, readyHub)))
      .toEqual({ allowed: true, ready: false, reason: 'multi-account' })
  })

  it('reflect 缺席/tasks 缺失或畸形:admin allowed=true(ready 依公式),非 admin 一律 false/false', () => {
    const readyHub = { ready: () => true }
    // reflect 缺席:admin 归属 true 但无 hub 可读 → ready false
    expect(workbenchStreamAccess(admin, undefined)).toEqual({ allowed: true, ready: false, reason: 'not-ready' })
    expect(workbenchStreamAccess(owner, undefined)).toEqual({ allowed: false, ready: false, reason: 'forbidden' })
    expect(workbenchStreamAccess(outsider, undefined)).toEqual({ allowed: false, ready: false, reason: 'forbidden' })

    // tasks 缺失但假 hub ready()=true:按公式 admin ready=true(守卫同口径也会进流)
    expect(workbenchStreamAccess(admin, reflectWith(undefined, readyHub)))
      .toEqual({ allowed: true, ready: true, reason: 'ready' })
    expect(workbenchStreamAccess(owner, reflectWith(undefined, readyHub)))
      .toEqual({ allowed: false, ready: false, reason: 'forbidden' })
    expect(workbenchStreamAccess(outsider, reflectWith(undefined, readyHub)))
      .toEqual({ allowed: false, ready: false, reason: 'forbidden' })

    // tasks 畸形:realm 不可得(undefined)!== '*' → admin allowed true,ready 随 hub
    const malformedTasks: unknown[] = [
      null, 'str', 42, {}, { realm: '' }, { realm: 7 }, { realm: null }, { realm: undefined },
      { realm: { toString: () => 'Mr.Ma' } },
    ]
    for (const tasks of malformedTasks) {
      const label = JSON.stringify(tasks) ?? String(tasks)
      expect(workbenchStreamAccess(admin, reflectWith(tasks, readyHub)), label)
        .toEqual({ allowed: true, ready: true, reason: 'ready' })
      expect(workbenchStreamAccess(admin, reflectWith(tasks, undefined)), label)
        .toEqual({ allowed: true, ready: false, reason: 'not-ready' })
      for (const user of [owner, ownerApprover, outsider, outsiderApprover]) {
        expect(workbenchStreamAccess(user, reflectWith(tasks, readyHub)), `${label}/${user.role}/${user.account}`)
          .toEqual({ allowed: false, ready: false, reason: 'forbidden' })
      }
    }
  })

  it('短路读取:realm="*" 与非归属路径不读 hub(遇坏 hub getter/ready 不抛)', () => {
    const starCalls: Array<[string, boolean | undefined]> = []
    let starHubRead = 0
    const starAccess = workbenchStreamAccess(admin, reflectWith({ realm: '*' }, undefined, starCalls, () => {
      starHubRead += 1
      throw new Error('hub getter must not run for realm *')
    }))
    expect(starAccess).toEqual({ allowed: true, ready: false, reason: 'multi-account' })
    expect(starCalls).toEqual([['tasks', false]])
    expect(starHubRead).toBe(0)

    const denyCalls: Array<[string, boolean | undefined]> = []
    let denyHubRead = 0
    let denyReadyCalls = 0
    const throwingHub = {
      ready: () => {
        denyReadyCalls += 1
        throw new Error('bad hub ready must not run for forbidden user')
      },
    }
    for (const user of [outsider, outsiderApprover]) {
      const access = workbenchStreamAccess(user, reflectWith({ realm: 'Mr.Ma' }, throwingHub, denyCalls, () => {
        denyHubRead += 1
      }))
      expect(access).toEqual({ allowed: false, ready: false, reason: 'forbidden' })
    }
    expect(denyCalls).toEqual([['tasks', false], ['tasks', false]])
    expect(denyHubRead).toBe(0)
    expect(denyReadyCalls).toBe(0)
  })

  it('异常不吞:归属通过且非 "*" 时 hub.ready()/reflect.get 抛错原样抛出', () => {
    const throwingHub = {
      ready: () => { throw new Error('hub ready boom') },
    }
    expect(() => workbenchStreamAccess(admin, reflectWith({ realm: 'Mr.Ma' }, throwingHub))).toThrow('hub ready boom')
    expect(() => workbenchStreamAccess(owner, reflectWith({ realm: 'Mr.Ma' }, throwingHub))).toThrow('hub ready boom')

    const throwingTasksReflect = {
      get: () => { throw new Error('reflect tasks boom') },
    }
    expect(() => workbenchStreamAccess(admin, throwingTasksReflect)).toThrow('reflect tasks boom')
    expect(() => workbenchStreamAccess(outsider, throwingTasksReflect)).toThrow('reflect tasks boom')

    const throwingStreamReflect = {
      get: (name: string) => {
        if (name === WORKBENCH_TASKS_SERVICE_KEY) return { realm: 'Mr.Ma' }
        throw new Error('reflect stream boom')
      },
    }
    expect(() => workbenchStreamAccess(admin, throwingStreamReflect)).toThrow('reflect stream boom')
    expect(() => workbenchStreamAccess(owner, throwingStreamReflect)).toThrow('reflect stream boom')
  })

  it('动态 ready 开关 false→true→false 每次现算(无缓存)', () => {
    let ready = false
    let readyCalls = 0
    const hub = {
      ready: () => {
        readyCalls += 1
        return ready
      },
    }
    const reflect = reflectWith({ realm: 'Mr.Ma' }, hub)
    expect(workbenchStreamAccess(admin, reflect)).toEqual({ allowed: true, ready: false, reason: 'not-ready' })
    ready = true
    expect(workbenchStreamAccess(admin, reflect)).toEqual({ allowed: true, ready: true, reason: 'ready' })
    expect(workbenchStreamAccess(owner, reflect)).toEqual({ allowed: true, ready: true, reason: 'ready' })
    ready = false
    expect(workbenchStreamAccess(admin, reflect)).toEqual({ allowed: true, ready: false, reason: 'not-ready' })
    expect(readyCalls).toBe(4)
  })

  it('不泄漏 realm 值/hub 细节:结果仅 allowed/ready/reason 三键且 reason 为固定枚举;allowed=false ⇒ ready=false', () => {
    const realmCanary = 'e13-realm-canary-7c1f'
    const hubCanary = { ready: () => true, secretHubName: 'e13-hub-canary' }
    const cases = [
      workbenchStreamAccess(admin, reflectWith({ realm: realmCanary }, hubCanary)),
      workbenchStreamAccess(owner, reflectWith({ realm: realmCanary }, hubCanary)),
      workbenchStreamAccess(outsider, reflectWith({ realm: realmCanary }, hubCanary)),
      workbenchStreamAccess(admin, reflectWith({ realm: '*' }, hubCanary)),
      workbenchStreamAccess(admin, undefined),
    ]
    const reasons = new Set(['ready', 'forbidden', 'multi-account', 'not-ready'])
    for (const access of cases) {
      expect(Object.keys(access).sort()).toEqual(['allowed', 'ready', 'reason'])
      expect('realm' in access).toBe(false)
      expect(reasons.has(access.reason)).toBe(true)
      expect(JSON.stringify(access)).not.toContain('realm')
      expect(JSON.stringify(access)).not.toContain('e13-realm-canary')
      expect(JSON.stringify(access)).not.toContain('e13-hub-canary')
      if (!access.allowed) expect(access.ready).toBe(false)
    }
    expect(workbenchStreamAccess(admin, reflectWith({ realm: realmCanary }, hubCanary)).ready).toBe(true)
  })
})
