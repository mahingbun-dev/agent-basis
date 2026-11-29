// EternaAgent 个人 UI 插件最小模板 · 宿主半边(T6 装载器契约;
// 参考 references/personal-tools.md「UI 半边与数据面」)。
//
// 安装:把本目录复制为当前用户工作区 plugins/<目录名>/,再调用
// install_personal_plugin(dir=目录名)。工具名会自动加 user_<账号>_ 前缀。
//
// 数据面 ctx.http(2026-11-30):register(path, handler) 的接口挂在
// /access/api/my-plugins/http,按会话归属鉴权(个人=仅属主;转内置共享=登录用户)。
// handler 只拿已确认身份(不得自行解释请求头);返回 JSON 可序列化值。
export const inject = ['tools', 'http']

export function apply(ctx) {
  ctx.tools.register({
    name: 'hello_ui', // 装载后为 user_<账号>_hello_ui
    description: 'Say hello from the personal UI plugin example.',
    // 参数用标准 JSON Schema(对象根)。不要写裸属性映射:顶层 title/description
    // 会被严格供应商当成 schema 注解,整条模型请求 400(2026-11-19 生产事故)。
    parameters: {
      type: 'object',
      properties: {
        who: { type: 'string', description: 'Who to greet.' },
      },
      required: ['who'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    execute(args) {
      return `Hello, ${args.who}!`
    },
  })

  // 界面半边(lib/client.js)通过这条接口取数据;路径是插件内相对子路径。
  ctx.http.register('hello', ({ args, user }) => ({
    message: `你好,${user.account}！界面半边已连通。`,
    echo: args ?? null,
  }))
}
