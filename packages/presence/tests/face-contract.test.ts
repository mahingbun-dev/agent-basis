/**
 * 跨包结构面契约:access 声明的 `PresenceFace` 成员必须真的在服务面上存在。
 *
 * ## 为什么需要这条(2026-12-02 线上缺陷)
 * access 是 Tier1,按铁律 T2 **不 import @eterna/presence**,两端只经结构面
 * 相遇(`ctx.provide('eternaPresence')` + `ctx.reflect.get` 现读)。结构面是
 * **编译期不可见的字符串契约**——于是 P3(#202)里两半各自落名:access 写
 * `saveSettings`,service 实现 `saveConfigFor`。类型系统两边都自洽,单测里
 * access 用自带假 face 也绿、presence 只测自己,中间的接线从来没被验证过。
 * 线上表现:设置分区点保存 → TypeError → 兜底 503 → 客户端显示「会话协作
 * 内核未就绪」,排查方向被带偏到"插件没装载"。
 *
 * ## 判法
 * 从 access 的 `presence-routes.ts` **源码**里抽出 `PresenceFace` 接口的方法名
 * (不 import:access 是 Tier1,反向 import 会破依赖方向,也会把 access 的类型
 * 面拖进 presence 的编译单元)。再逐个断言它在本包服务实例上可调用。
 *
 * 只读源码 + 正则,不做 AST:接口体是扁平的 `name(args): ret` 列表,行首缩进
 * 两个空格即方法声明;`readonly x: T` 属性行按 jwt 约定跳过(接口里没有)。
 * 这是**刻意**的简单:解析器一旦复杂化,它自己就成了新的失配源。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PresenceService } from '../src/service.ts'

/**
 * 从 access 的 presence-routes.ts 源码里抽出 `PresenceFace` 的方法名。
 *
 * @returns 方法名列表(声明序)。
 */
function presenceFaceMethods(): string[] {
  const file = join(import.meta.dirname, '..', '..', 'access', 'src', 'presence-routes.ts')
  const source = readFileSync(file, 'utf8')
  const start = source.indexOf('export interface PresenceFace {')
  if (start < 0) throw new Error('access 的 presence-routes.ts 里找不到 PresenceFace 接口(改名即需同步本护栏)')
  const end = source.indexOf('\n}', start)
  if (end < 0) throw new Error('PresenceFace 接口体没有闭合大括号')
  const body = source.slice(start, end)
  const names: string[] = []
  for (const line of body.split('\n')) {
    // 方法声明行:两个空格缩进 + 标识符 + 左括号。jsdoc 的 `*` 行与属性行都不匹配。
    const match = /^ {2}([A-Za-z_][A-Za-z0-9_]*)\s*[(<]/.exec(line)
    if (match !== null) names.push(match[1] as string)
  }
  if (names.length === 0) throw new Error('PresenceFace 里没抽出任何方法名(解析口径可能已过期)')
  return names
}

describe('跨包结构面契约(access PresenceFace ↔ presence 服务面)', () => {
  it('access 声明的每个方法都真的在 PresenceService 原型链上', () => {
    const methods = presenceFaceMethods()
    // 先钉住本次缺陷涉及的那个方法,防止有人把接口搬走导致本测试静默空转。
    expect(methods).toContain('saveConfigFor')
    const missing = methods.filter(name => typeof (PresenceService.prototype as unknown as Record<string, unknown>)[name] !== 'function')
    expect(missing).toEqual([])
  })

  it('方法名清单可非空(空清单 = 解析失效,不是"契约完美")', () => {
    expect(presenceFaceMethods().length).toBeGreaterThanOrEqual(9)
  })
})
