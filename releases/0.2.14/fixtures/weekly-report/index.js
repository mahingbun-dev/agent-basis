// 发布截图夹具(0.2.14):共享工具卡片说明行的示例插件。只注册一个工具,
// 让卡片同时出现「已装载 1 个工具」徽标与中文说明行。
export function apply(ctx) {
  ctx.tools.register({
    name: 'weekly_report',
    description: '把本周的进展整理成一页周报。',
    parameters: {
      type: 'object',
      properties: { week: { type: 'string', description: '周次,例如 2026-W49。' } },
      required: ['week'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    execute(args) {
      return `${args.week} 的周报草稿`
    },
  })
}
