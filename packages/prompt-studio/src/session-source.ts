/**
 * 会话数据源适配层(WP2.7):官方 `ctx.sessionQuery` 优先;旧磁盘直读
 * (`session.v4.jsonl.zstd`)仅在服务缺席或显式 `ETERNA_SESSION_SOURCE[_<PKG>]=legacy`
 * (校验期回退开关)时启用。结构子集对齐上游 rc.2 SessionRecord/SessionLogSnapshot。
 */
export interface OfficialSessionHeaderLike {
  readonly id: string
  readonly createdAt?: number
  readonly cwd?: string
  readonly origin?: string
  readonly parentSession?: string
  readonly agentPreset?: string
  readonly delegationDepth?: number
  readonly isSeeded?: boolean
}

export interface OfficialSessionRecordLike {
  readonly header: OfficialSessionHeaderLike
  readonly live?: boolean
  readonly persisted?: boolean
  readonly formatStatus?: string
}

export interface OfficialSessionLogSnapshotLike {
  readonly session?: OfficialSessionHeaderLike
  readonly events: readonly unknown[]
}

export interface OfficialSessionQueryLike {
  listSessions(): Promise<readonly OfficialSessionRecordLike[]>
  readSession(id: string): Promise<OfficialSessionLogSnapshotLike>
}

export type SessionSourceMode = 'official' | 'legacy'

/** 全局数据源开关(所有包共享;缺省 auto:sessionQuery 在场即官方)。 */
export const GLOBAL_SESSION_SOURCE_FLAG_ENV = 'ETERNA_SESSION_SOURCE'
/** 本包独立回退开关(优先于全局开关;WP2.7 按包独立回退用)。 */
export const SESSION_SOURCE_FLAG_ENV = 'ETERNA_SESSION_SOURCE_PROMPT_STUDIO'

function parseSourceFlag(raw: string | undefined): 'official' | 'legacy' | undefined {
  const value = (raw ?? '').trim().toLowerCase()
  return value === 'official' || value === 'legacy' ? value : undefined
}

/**
 * 显式数据源开关:`auto` 缺省=sessionQuery 在场即官方;`legacy` 回退盘面直读。
 * 优先级:包级 `ETERNA_SESSION_SOURCE_PROMPT_STUDIO` > 全局 `ETERNA_SESSION_SOURCE` > `auto`。
 */
export function sessionSourceFlag(flagEnv = SESSION_SOURCE_FLAG_ENV): 'auto' | 'official' | 'legacy' {
  return parseSourceFlag(process.env[flagEnv])
    ?? parseSourceFlag(process.env[GLOBAL_SESSION_SOURCE_FLAG_ENV])
    ?? 'auto'
}

/** 现读宿主 `ctx.sessionQuery`(cordis 过滤上下文直读会抛,统一防御读取)。 */
export function resolveOfficialSessionQuery(ctx: unknown): OfficialSessionQueryLike | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const record = ctx as {
    get?: (name: string) => unknown
    reflect?: { get?: (name: string, strict?: boolean) => unknown }
  }
  let value: unknown
  try { value = record.get?.('sessionQuery') } catch { value = undefined }
  if (value === undefined) {
    try { value = record.reflect?.get?.('sessionQuery', false) } catch { value = undefined }
  }
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  return typeof candidate.listSessions === 'function' && typeof candidate.readSession === 'function'
    ? value as OfficialSessionQueryLike
    : undefined
}

/** 解析本次调用数据源:包级/全局 legacy 优先;否则 sessionQuery 在场走 official,缺席回退 legacy。 */
export function resolveSessionSource(
  ctx: unknown,
  flagEnv = SESSION_SOURCE_FLAG_ENV,
): { mode: SessionSourceMode; query?: OfficialSessionQueryLike } {
  if (sessionSourceFlag(flagEnv) === 'legacy') return { mode: 'legacy' }
  const query = resolveOfficialSessionQuery(ctx)
  return query !== undefined ? { mode: 'official', query } : { mode: 'legacy' }
}

/** 官方事件数组 → JSONL 文本(会话头行 + 事件行;复用旧纯投影函数)。 */
export function officialEventsToJsonLines(
  header: OfficialSessionHeaderLike | undefined,
  events: readonly unknown[],
): string {
  const lines: string[] = []
  if (header !== undefined) lines.push(JSON.stringify({ type: 'session', ...header }))
  for (const event of events) lines.push(JSON.stringify(event))
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`
}

/**
 * 官方 projectKey 同款算法(上游 session-persistence-jsonl format.ts):
 * 由 header.cwd 还原旧卡片 area 目录名,保证两数据源同会话 area 一致。
 */
export function projectAreaOf(cwd: string | undefined): string {
  if (typeof cwd !== 'string' || cwd.length === 0) return '_no-cwd'
  let readable = ''
  let separatorRun = false
  for (let index = 0; index < cwd.length; index += 1) {
    const code = cwd.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}
