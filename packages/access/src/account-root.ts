import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ACCOUNT_PATTERN } from './password.ts'
import { withinRoot } from './within-root.ts'

/** 账号工作区根被拒(账号不合规范或解析路径越出 tenantRoot)。调用方按 fail-closed 处理。 */
export class WorkspaceRootError extends Error {
  readonly account: string
  constructor(account: string, reason: string) {
    super(`账号工作区根不可用(${reason})`)
    this.name = 'WorkspaceRootError'
    this.account = account
  }
}

/**
 * 校验并解析账号工作区根(纯校验,不建目录,不写日志):
 * `<tenantRoot>/<account>`,账号必须匹配 ACCOUNT_PATTERN,且 resolve 结果既不能等于
 * tenantRoot 也必须经 withinRoot 钳制在 tenantRoot 内。若账号根已存在,还必须是真实
 * 目录(非符号链接)且物理解析与 `<tenantRoot 真实路径>/<account>` 一致(拒绝
 * `bob -> alice` 这类兄弟账号根符号链接);不存在(ENOENT)时维持词法安全路径放行,
 * 由调用方负责创建。失败一律抛 WorkspaceRootError,调用方按 fail-closed 处理
 * (不得裸 join tenantRoot + account)。
 *
 * 跨包稳定契约源(access / glue memory-plugin / #262/#263/#264 共用):签名、错误文案
 * 与导出保持稳定,#262/#263 删除各自本地副本并由此 re-export;只依赖 node:fs/path +
 * password 常量 + withinRoot,轻量 subpath `@eterna/access/account-root` 避免拉起完整
 * access 插件入口。
 */
export function validatedUserRoot(tenantRoot: string, account: string): string {
  const base = resolve(tenantRoot)
  if (!ACCOUNT_PATTERN.test(account)) {
    throw new WorkspaceRootError(account, '账号不符合规范白名单')
  }
  const root = resolve(base, account)
  if (root === base || !withinRoot(root, base)) {
    throw new WorkspaceRootError(account, '解析路径越出账号根')
  }
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return root
    throw new WorkspaceRootError(account, '账号根无法检查')
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new WorkspaceRootError(account, '账号根不是真实目录')
  }
  // 以 tenantRoot 的物理解析结果为基准比较,兼容 macOS tmpdir `/var -> /private/var`
  // 这类宿主前缀别名;账号根自身已由 lstat 保证非符号链接,故此处不一致只可能是
  // 祖先链把账号根重定向到了别处。生产 canonical tenantRoot 下等价于 realpath(root)===root。
  // m-C:用 realpathSync.native 取磁盘真实拼写（macOS APFS 大小写不敏感，普通 realpath
  // 会保留调用方拼写导致 ALICE 与 alice 被误判同名账号根）。
  const realBase = existsSync(base) ? realpathSync.native(base) : base
  let realRoot: string
  try {
    realRoot = realpathSync.native(root)
  } catch {
    throw new WorkspaceRootError(account, '账号根真实路径不可解析')
  }
  if (realRoot !== join(realBase, account)) {
    throw new WorkspaceRootError(account, '账号根真实路径不一致')
  }
  return root
}
