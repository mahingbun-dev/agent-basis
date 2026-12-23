/**
 * 共读的自动备份与撤销(2026-12-23 增补)。
 *
 * ## 触发时机
 * 守门行在 `tools/pre-execute` 放行 write/edit/bash 之前调用
 * {@link snapshotBeforeTool} 快照目标文件——备份落在工具真正执行之前,
 * 即使工具中途失败或写坏文件也能恢复。
 *
 * ## 落盘位置(租户隔离)
 * `<workspaceRoot>/.eterna/reader-backups/<childSessionId>/`:
 * - 与工作区同域(账号工作区内,天然租户隔离;不入工作区文件树顶层扫描之外的路径);
 * - 每份备份 = `<id>.json`(manifest)+ `<id>.bak`(原始字节);
 * - 同一文件内容未变时按 sha256 去重(不重复堆积);
 * - 每会话保留最近 20 份,超出按时间淘汰最旧。
 *
 * ## 边界
 * - 只快照普通文件(目录/超 64MB 跳过,不阻断工具);
 * - 恢复时校验 id 形态并只写回 manifest 记录的 originalPath(原子写:同目录临时文件 + rename);
 * - 所有函数自吞目录/IO 异常由调用方决定提示(守门里备份失败不阻断工具,恢复接口把错误映射成中文)。
 */
import { createHash, randomBytes } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { ReaderSessionState } from './state.ts'

/** 一份备份的元数据(manifest,UI 与恢复接口共用)。 */
export interface ReaderBackupEntry {
  readonly id: string
  /** 被备份文件的绝对路径(恢复目标)。 */
  readonly originalPath: string
  readonly fileName: string
  readonly createdAt: number
  readonly bytes: number
  readonly sha256: string
  readonly reason: string
}

/** 单文件备份上限(超过跳过,不阻断工具)。 */
const MAX_BACKUP_BYTES = 64 * 1024 * 1024

/** 每会话保留备份份数上限。 */
const MAX_BACKUPS_PER_SESSION = 20

/** 备份 id 合法形态(防路径穿越)。 */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,96}$/

/** 会话备份目录(workspaceRoot 优先;缺失时退回当前文件所在目录)。 */
export function readerBackupRoot(state: ReaderSessionState): string {
  const base = state.workspaceRoot !== '' ? state.workspaceRoot : dirname(state.filePath)
  const sessionDir = state.childSessionId.replace(/[^A-Za-z0-9_-]/g, '_')
  return join(base, '.eterna', 'reader-backups', sessionDir)
}

/** 取文件名的安全片段(仅用于展示;manifest 里保留原路径)。 */
function baseName(path: string): string {
  return path.replace(/\\/g, '/').split('/').pop() ?? path
}

async function readManifests(dir: string): Promise<ReaderBackupEntry[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const entries: ReaderBackupEntry[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const parsed = JSON.parse(await readFile(join(dir, name), 'utf8')) as Partial<ReaderBackupEntry>
      if (typeof parsed.id === 'string' && typeof parsed.originalPath === 'string'
        && typeof parsed.createdAt === 'number' && typeof parsed.sha256 === 'string') {
        entries.push({
          id: parsed.id,
          originalPath: parsed.originalPath,
          fileName: typeof parsed.fileName === 'string' ? parsed.fileName : baseName(parsed.originalPath),
          createdAt: parsed.createdAt,
          bytes: typeof parsed.bytes === 'number' ? parsed.bytes : 0,
          sha256: parsed.sha256,
          reason: typeof parsed.reason === 'string' ? parsed.reason : 'edit',
        })
      }
    } catch {
      // 损坏的 manifest 忽略(不阻断列表)。
    }
  }
  return entries.sort((a, b) => b.createdAt - a.createdAt)
}

/** 列出一个共读会话的备份(按时间倒序;目录不存在返回空表)。 */
export async function listBackups(state: ReaderSessionState): Promise<ReaderBackupEntry[]> {
  return readManifests(readerBackupRoot(state))
}

/** 读取单份备份内容。 */
export async function readBackupData(state: ReaderSessionState, id: string): Promise<Buffer | undefined> {
  if (!ID_PATTERN.test(id)) return undefined
  try {
    return await readFile(join(readerBackupRoot(state), `${id}.bak`))
  } catch {
    return undefined
  }
}

/**
 * 备份一个文件(内容与同路径最新备份一致时去重,不新增)。
 * @returns 新建或复用的备份条目;文件不存在/非普通文件/过大返回 undefined。
 */
export async function createBackup(
  state: ReaderSessionState,
  filePath: string,
  reason: string,
): Promise<ReaderBackupEntry | undefined> {
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size > MAX_BACKUP_BYTES) return undefined
    const data = await readFile(filePath)
    const sha256 = createHash('sha256').update(data).digest('hex')
    const dir = readerBackupRoot(state)
    const existing = await readManifests(dir)
    const latest = existing.find(entry => entry.originalPath === filePath)
    if (latest !== undefined && latest.sha256 === sha256) return latest
    await mkdir(dir, { recursive: true })
    const id = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    const entry: ReaderBackupEntry = {
      id,
      originalPath: filePath,
      fileName: baseName(filePath),
      createdAt: Date.now(),
      bytes: data.byteLength,
      sha256,
      reason,
    }
    await writeFile(join(dir, `${id}.bak`), data)
    const tmp = join(dir, `${id}.json.tmp`)
    await writeFile(tmp, JSON.stringify(entry))
    await rename(tmp, join(dir, `${id}.json`))
    // 淘汰超出上限的旧备份。
    for (const stale of existing.slice(MAX_BACKUPS_PER_SESSION - 1)) {
      await rm(join(dir, `${stale.id}.json`), { force: true }).catch(() => undefined)
      await rm(join(dir, `${stale.id}.bak`), { force: true }).catch(() => undefined)
    }
    return entry
  } catch {
    return undefined
  }
}

/** 把工具参数里的路径解析成绝对路径(相对路径相对工作区根)。 */
function resolveToolPath(state: ReaderSessionState, value: string): string {
  if (isAbsolute(value)) return value
  const base = state.workspaceRoot !== '' ? state.workspaceRoot : dirname(state.filePath)
  return resolve(base, value)
}

/** 工具参数里的单个路径字段(结构面,不信任形状)。 */
function pathArgument(args: unknown, key: string): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const value = (args as Record<string, unknown>)[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * 工具执行前快照(守门在放行 write/edit/bash 之前调用)。
 * - write/edit: 备份 `arguments.file_path`;
 * - bash/pwsh: 备份当前共读文件(state.filePath)——Office 改写走脚本。
 */
export async function snapshotBeforeTool(
  state: ReaderSessionState,
  toolName: string,
  args: unknown,
  reason = toolName,
): Promise<ReaderBackupEntry | undefined> {
  if (toolName === 'write' || toolName === 'edit') {
    const raw = pathArgument(args, 'file_path')
    if (raw === undefined) return undefined
    return createBackup(state, resolveToolPath(state, raw), reason)
  }
  if (toolName === 'bash' || toolName === 'pwsh') {
    return createBackup(state, state.filePath, reason)
  }
  return undefined
}

/** 恢复结果。 */
export type ReaderRestoreOutcome =
  | { readonly ok: true; readonly entry: ReaderBackupEntry }
  | { readonly ok: false; readonly code: 'not-found' | 'invalid' | 'failed'; readonly message: string }

/**
 * 把某份备份写回原路径(原子替换)。
 * @param state - 共读会话运行时状态。
 * @param id - 备份 id(列表返回的 id)。
 */
export async function restoreBackup(state: ReaderSessionState, id: string): Promise<ReaderRestoreOutcome> {
  if (!ID_PATTERN.test(id)) return { ok: false, code: 'invalid', message: '备份编号不合法' }
  const dir = readerBackupRoot(state)
  const entries = await readManifests(dir)
  const entry = entries.find(candidate => candidate.id === id)
  if (entry === undefined) return { ok: false, code: 'not-found', message: '找不到这份备份(可能已被清理)' }
  const data = await readBackupData(state, id)
  if (data === undefined) return { ok: false, code: 'not-found', message: '备份文件已丢失' }
  try {
    await mkdir(dirname(entry.originalPath), { recursive: true })
    const tmp = join(dirname(entry.originalPath), `.${baseName(entry.originalPath)}.${id}.reader-restore`)
    await writeFile(tmp, data)
    await rename(tmp, entry.originalPath)
    return { ok: true, entry }
  } catch (error) {
    return {
      ok: false,
      code: 'failed',
      message: `恢复失败:${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/** 供测试/诊断:直接复制文件(绕过 dedupe 的底层辅助)。 */
export async function copyForTest(src: string, dst: string): Promise<void> {
  await copyFile(src, dst)
}
