#!/usr/bin/env node
/**
 * 81/82 全局附件库租户隔离：一次性回填 `attachment_owners` 归属索引（O3 默认值）。
 *
 * 用法：
 *   node scripts/backfill-attachment-owners.mjs --db <users.db> [--sessions <DSH_HOME/sessions>] [--dry-run]
 *
 * 输入：
 *   --db        users.db 路径（默认 <ETERNA_ACCESS_DIR>/users.db，再退 <DSH_HOME>/access/users.db）
 *   --sessions  会话日志根目录（默认 <DSH_HOME>/sessions）
 *   --dry-run   只统计不写库
 *
 * 做法：遍历 <sessions>/<projectKey(cwd)>/<encodedSessionId>/<generation>.jsonl[.zstd]，
 * 首行 header 的会话 id（官方字段为 `id`，兼容旧夹具/文档写法的 `sessionId`）→
 * sessionOwner(sessionId)（sessions 表 + session_children 父链最多 32 层）→ accountOf →
 * 扫描记录中 FileBlock/ImageBlock 的 attachmentId → 写 attachment_owners（INSERT OR IGNORE，幂等）。
 *
 * 约束：不打印文件内容/凭据/命令；损坏日志按会话跳过并计数，不中断、不写入错误归属；
 * 不删除/不修改附件库对象；不含网络调用。
 *
 * 退出码：0 成功；1 运行失败（如 --db 不存在/无法打开）；2 用法错误。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'

const SCRIPT = fileURLToPath(import.meta.url)
const ATTACHMENT_ID_RE = /^sha256:[a-f0-9]{64}$/
const MAX_PARENT_DEPTH = 32
const ZSTD_MAGIC = 0xfd2fb528

function fail(message, code = 1) {
  const error = new Error(message)
  error.exitCode = code
  throw error
}

/** zstd 多帧容器解码（对齐 packages/panel/src/session-logs.ts 的 scanZstdFrames）。 */
function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break
    offset += 4
    if (offset === buffer.length) break
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) break
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag)
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) break
    offset += remainingHeaderBytes
    let lastBlock = false
    for (;;) {
      if (buffer.length - offset < 3) { lastBlock = true; break }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) { lastBlock = false; break }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) { lastBlock = true; break }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (!lastBlock) break
    if (checksum) {
      if (buffer.length - offset < 4) break
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return frames
}

function decodeLogFile(file) {
  const buffer = readFileSync(file)
  if (!file.endsWith('.zstd')) return buffer.toString('utf8')
  const frames = scanZstdFrames(buffer)
  if (frames.length === 0) fail('empty or corrupt zstd log', 1)
  const chunks = []
  for (const frame of frames) {
    chunks.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 收集单个对象中嵌套的 FileBlock/ImageBlock 附件引用。 */
function collectAttachmentRefs(node, out) {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) collectAttachmentRefs(item, out)
    return
  }
  const type = node.type
  if (type === 'file' || type === 'image') {
    const attachment = node.attachment
    if (attachment !== null && typeof attachment === 'object') {
      const attachmentId = attachment.attachmentId
      if (typeof attachmentId === 'string' && ATTACHMENT_ID_RE.test(attachmentId)) {
        const name = typeof attachment.name === 'string' && attachment.name !== '' ? attachment.name : null
        out.push({ attachmentId, kind: type === 'file' ? 'file' : 'image', name })
      }
    }
  }
  for (const key of Object.keys(node)) {
    if (key === 'attachment') continue
    collectAttachmentRefs(node[key], out)
  }
}

/**
 * 解析一份会话日志文本。成功返回 { sessionId, refs }；任何损坏/缺 header 返回 undefined。
 */
function parseSessionLog(text) {
  const lines = text.split('\n')
  const nonEmpty = []
  for (const line of lines) {
    if (line.trim() === '') continue
    nonEmpty.push(line)
  }
  if (nonEmpty.length === 0) return undefined
  let header
  try {
    header = JSON.parse(nonEmpty[0])
  } catch {
    return undefined
  }
  if (header === null || typeof header !== 'object' || Array.isArray(header)) return undefined
  const rawId = typeof header.id === 'string' && header.id !== ''
    ? header.id
    : (typeof header.sessionId === 'string' && header.sessionId !== '' ? header.sessionId : undefined)
  if (rawId === undefined) return undefined
  const refs = []
  for (let i = 1; i < nonEmpty.length; i++) {
    let event
    try {
      event = JSON.parse(nonEmpty[i])
    } catch {
      return undefined
    }
    collectAttachmentRefs(event, refs)
  }
  return { sessionId: rawId, refs }
}

function tableExists(db, name) {
  try {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
    return row !== undefined
  } catch {
    return false
  }
}

function makeOwnerResolver(db) {
  const hasSessions = tableExists(db, 'sessions')
  const hasChildren = tableExists(db, 'session_children')
  const hasUsers = tableExists(db, 'users')
  if (!hasSessions || !hasUsers) return () => undefined
  const directStmt = db.prepare('SELECT owner_id FROM sessions WHERE session_id = ?')
  const parentStmt = hasChildren ? db.prepare('SELECT parent_session_id FROM session_children WHERE session_id = ?') : undefined
  const userStmt = db.prepare('SELECT account FROM users WHERE id = ?')
  const accountCache = new Map()
  const accountOf = (ownerId) => {
    if (accountCache.has(ownerId)) return accountCache.get(ownerId)
    let account
    try {
      const row = userStmt.get(ownerId)
      account = row !== undefined && typeof row.account === 'string' && row.account !== '' ? row.account : undefined
    } catch {
      account = undefined
    }
    accountCache.set(ownerId, account)
    return account
  }
  return (sessionId) => {
    try {
      const visited = new Set()
      let current = sessionId
      for (let depth = 0; depth <= MAX_PARENT_DEPTH; depth++) {
        if (typeof current !== 'string' || current === '' || visited.has(current)) return undefined
        visited.add(current)
        const row = directStmt.get(current)
        if (row !== undefined && typeof row.owner_id === 'number') {
          return { ownerId: row.owner_id, account: accountOf(row.owner_id) }
        }
        if (parentStmt === undefined) return undefined
        const edge = parentStmt.get(current)
        if (edge === undefined || typeof edge.parent_session_id !== 'string') return undefined
        current = edge.parent_session_id
      }
      return undefined
    } catch {
      return undefined
    }
  }
}

function parseArgs(argv) {
  const flags = { dryRun: false, db: undefined, sessions: undefined, help: false }
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i]
    if (item === '--help' || item === '-h') { flags.help = true; continue }
    if (item === '--dry-run') { flags.dryRun = true; continue }
    if (item.startsWith('--db=')) {
      const value = item.slice('--db='.length)
      if (value === '') fail('缺少 --db 的参数', 2)
      flags.db = value
      continue
    }
    if (item.startsWith('--sessions=')) {
      const value = item.slice('--sessions='.length)
      if (value === '') fail('缺少 --sessions 的参数', 2)
      flags.sessions = value
      continue
    }
    if (item === '--db' || item === '--sessions') {
      const next = argv[i + 1]
      if (next === undefined || next === '' || next.startsWith('--')) fail(`缺少 ${item} 的参数`, 2)
      if (item === '--db') flags.db = next
      else flags.sessions = next
      i += 1
      continue
    }
    fail(`无法识别的参数：${item}`, 2)
  }
  return flags
}

function defaultDshHome(env) {
  const configured = env.DSH_HOME
  if (configured !== undefined && configured.trim() !== '') return resolve(configured)
  return join(env.HOME ?? homedir(), '.dsh')
}

function resolvePaths(flags, env) {
  const dshHome = defaultDshHome(env)
  const dbFlag = flags.db ?? env.ETERNA_ACCESS_DIR
  const db = dbFlag !== undefined && dbFlag !== ''
    ? (flags.db !== undefined ? resolve(flags.db) : join(resolve(env.ETERNA_ACCESS_DIR), 'users.db'))
    : join(dshHome, 'access', 'users.db')
  const sessionsRoot = flags.sessions !== undefined && flags.sessions !== ''
    ? resolve(flags.sessions)
    : join(dshHome, 'sessions')
  return { db, sessionsRoot }
}

/** 递归列出会话日志文件（不跟随符号链接，避免越界）。 */
function listSessionLogFiles(root) {
  const result = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && (entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zstd'))) {
        result.push(full)
      }
    }
  }
  try {
    if (statSync(root).isDirectory()) walk(root)
  } catch {
    /* 会话根不存在：按 0 个会话统计 */
  }
  return result
}

export function runBackfill(options = {}) {
  const env = options.env ?? process.env
  const { db: dbPath, sessionsRoot } = resolvePaths(options, env)
  const dryRun = options.dryRun === true
  if (!existsSync(dbPath)) fail(`users.db 不存在：${dbPath}`, 1)

  let db
  try {
    db = dryRun ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath)
  } catch (error) {
    fail(`无法打开 users.db：${error instanceof Error ? error.message : String(error)}`, 1)
  }
  try {
    return runWithDb(db, { dryRun, dbPath, sessionsRoot })
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

function runWithDb(db, { dryRun, dbPath, sessionsRoot }) {
  const files = listSessionLogFiles(sessionsRoot)
  const resolveOwner = makeOwnerResolver(db)

  const scannedSessions = new Set()
  let parseFailed = 0
  const allIds = new Set()
  const idsWithOwner = new Set()
  /** key = attachmentId\0account\0kind → { attachmentId, kind, account, sessionId, name } */
  const pending = new Map()

  for (const file of files) {
    const sessionKey = dirname(file)
    let parsed
    try {
      const text = decodeLogFile(file)
      parsed = parseSessionLog(text)
    } catch {
      parsed = undefined
    }
    if (parsed === undefined) {
      parseFailed += 1
      continue
    }
    scannedSessions.add(sessionKey)
    const owner = resolveOwner(parsed.sessionId)
    const account = owner?.account
    for (const ref of parsed.refs) {
      allIds.add(ref.attachmentId)
      if (account === undefined) continue
      idsWithOwner.add(ref.attachmentId)
      const key = `${ref.attachmentId}\0${account}\0${ref.kind}`
      if (!pending.has(key)) {
        pending.set(key, {
          attachmentId: ref.attachmentId,
          kind: ref.kind,
          account,
          sessionId: parsed.sessionId,
          name: ref.name,
        })
      } else if (pending.get(key).name === null && ref.name !== null) {
        pending.get(key).name = ref.name
      }
    }
  }

  let addedRows = 0
  let skippedRows = 0
  const hasOwnersTable = tableExists(db, 'attachment_owners')
  let existsStmt
  let insertStmt
  if (!dryRun) {
    db.exec(`CREATE TABLE IF NOT EXISTS attachment_owners (
      attachment_id TEXT NOT NULL,
      kind          TEXT NOT NULL,
      account       TEXT NOT NULL,
      session_id    TEXT,
      name          TEXT,
      first_seen_at INTEGER NOT NULL,
      PRIMARY KEY (attachment_id, account, kind)
    )`)
    db.exec('CREATE INDEX IF NOT EXISTS idx_attachment_owners_account ON attachment_owners(account, attachment_id)')
    existsStmt = db.prepare('SELECT 1 AS hit FROM attachment_owners WHERE attachment_id = ? AND account = ? AND kind = ? LIMIT 1')
    insertStmt = db.prepare(
      'INSERT OR IGNORE INTO attachment_owners (attachment_id, kind, account, session_id, name, first_seen_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?)',
    )
  } else if (hasOwnersTable) {
    existsStmt = db.prepare('SELECT 1 AS hit FROM attachment_owners WHERE attachment_id = ? AND account = ? AND kind = ? LIMIT 1')
  }

  const now = Date.now()
  for (const row of pending.values()) {
    const exists = existsStmt !== undefined && existsStmt.get(row.attachmentId, row.account, row.kind) !== undefined
    if (exists) {
      skippedRows += 1
      continue
    }
    if (dryRun) {
      addedRows += 1
      continue
    }
    try {
      const result = insertStmt.run(row.attachmentId, row.kind, row.account, row.sessionId, row.name, now)
      if (Number(result.changes) > 0) addedRows += 1
      else skippedRows += 1
    } catch {
      /* 单行写失败（锁/只读）不中断；不计新增 */
    }
  }

  const unknownOwnerIds = allIds.size - idsWithOwner.size
  return {
    dryRun,
    dbPath,
    sessionsRoot,
    scannedSessions: scannedSessions.size,
    parseFailedSessions: parseFailed,
    idsWithOwner: idsWithOwner.size,
    discoveredAttachmentIds: allIds.size,
    addedRows,
    skippedRows,
    unknownOwnerIds,
  }
}

function formatStats(stats) {
  const lines = [
    stats.dryRun ? '附件归属回填统计（dry-run：未写入）' : '附件归属回填完成',
    `扫描会话数: ${stats.scannedSessions}`,
    `解析失败会话数: ${stats.parseFailedSessions}`,
    `已有归属的 attachmentId 数: ${stats.idsWithOwner}`,
    `发现的 attachmentId 数: ${stats.discoveredAttachmentIds}`,
    `新增归属行数: ${stats.addedRows}`,
    `跳过已有行数: ${stats.skippedRows}`,
    `无会话归属的 attachmentId 数: ${stats.unknownOwnerIds}`,
  ]
  return lines.join('\n')
}

function main() {
  const flags = parseArgs(process.argv.slice(2))
  if (flags.help) {
    console.log('用法：node scripts/backfill-attachment-owners.mjs --db <users.db> [--sessions <DSH_HOME/sessions>] [--dry-run]')
    return
  }
  const stats = runBackfill({ db: flags.db, sessions: flags.sessions, dryRun: flags.dryRun })
  console.log(formatStats(stats))
}

const invokedDirectly = process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === pathToFileURL(SCRIPT).href
if (invokedDirectly) {
  try {
    main()
  } catch (error) {
    if (error && typeof error === 'object' && typeof error.exitCode === 'number') {
      console.error(error.message)
      process.exit(error.exitCode)
    }
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
