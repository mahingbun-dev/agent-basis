/**
 * 工作台实时流归属判定叶子模块:与 stream.ts 原守卫同口径,`/access/api/me`
 * 与 SSE 归属门共用单一事实源。覆盖 tasks 反射键/读取参数、realm 形态防御、
 * 角色矩阵(admin/approver/user)与 fail-closed。
 */
import { describe, expect, it } from 'vitest'
import {
  canSubscribeWorkbench, tasksRealmOf, WORKBENCH_TASKS_SERVICE_KEY,
} from '../src/workbench-realm.ts'

const reflectOf = (raw: unknown, calls?: Array<[string, boolean | undefined]>) => ({
  get: (name: string, strict?: boolean): unknown => {
    calls?.push([name, strict])
    return name === 'tasks' ? raw : undefined
  },
})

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
    expect(canSubscribeWorkbench({ role: 'admin', account: 'boss' }, undefined)).toBe(true)
    expect(canSubscribeWorkbench({ role: 'admin', account: 'boss' }, reflectOf(undefined))).toBe(true)
    expect(canSubscribeWorkbench({ role: 'admin', account: 'boss' }, reflectOf({ realm: 'Mr.Ma' }))).toBe(true)
    expect(canSubscribeWorkbench({ role: 'admin', account: 'boss' }, reflectOf({ realm: '*' }))).toBe(true)

    expect(canSubscribeWorkbench({ role: 'user', account: 'Mr.Ma' }, reflectOf({ realm: 'Mr.Ma' }))).toBe(true)
    expect(canSubscribeWorkbench({ role: 'approver', account: 'Mr.Ma' }, reflectOf({ realm: 'Mr.Ma' }))).toBe(true)

    expect(canSubscribeWorkbench({ role: 'user', account: 'other' }, reflectOf({ realm: 'Mr.Ma' }))).toBe(false)
    expect(canSubscribeWorkbench({ role: 'approver', account: 'other' }, reflectOf({ realm: 'Mr.Ma' }))).toBe(false)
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
})
