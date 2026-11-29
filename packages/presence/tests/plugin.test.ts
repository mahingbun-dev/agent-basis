/**
 * 插件定义面的测试。
 *
 * ## 为什么值得单独测这个
 * presence 的一切(七工具、提示词纪律、补投定时器)都挂在 `apply` 里,而 `apply`
 * 只在一个前提下会跑:**cordis 装载了这一行**。真容器实测过一次整行 disable:
 * `inject` 未声明时,cordis 对 `ctx.tools` 这类服务属性访问**直接抛**
 * (`cannot get property "tools" without inject`),插件在装载期崩掉——7 个工具
 * 与纪律段全不出现,而日志只有一行 `warning: 1 entry did not activate`。
 *
 * 这类「声明缺失」的缺陷不会被任何业务单测覆盖(它们直接调 service/tools,从不
 * 经过插件定义面),也不会在开发机上暴露(开发机常常不经 profile 装载)。所以必须
 * 有一条断言钉住定义面的形状。
 */
import { describe, expect, it } from 'vitest'
import { definePresencePlugin, PRESENCE_PLUGIN_NAME } from '../src/plugin.ts'

describe('插件定义面', () => {
  it('插件名与线上登记名一致', () => {
    expect(definePresencePlugin().name).toBe(PRESENCE_PLUGIN_NAME)
    expect(PRESENCE_PLUGIN_NAME).toBe('eterna-presence')
  })

  it('声明 inject:缺任何一个服务,apply 里对 ctx.<service> 的访问都会抛', () => {
    const inject = definePresencePlugin().inject
    expect(Array.isArray(inject)).toBe(true)
    // 逐个列出本包直接以属性访问消费的服务面(与实际 apply 代码一一对应)。
    for (const service of ['tools', 'systemPrompt', 'agents', 'subagents', 'sessionQuery', 'sessionController']) {
      expect(inject).toContain(service)
    }
  })

  it('apply 是可调用函数(漏 apply = 静默不装载)', () => {
    expect(typeof definePresencePlugin().apply).toBe('function')
  })
})
