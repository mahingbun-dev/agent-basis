#!/usr/bin/env node
/**
 * 会话数据备份 / 校验 / 恢复（升级窗口禁降级兜底，WP3.2）。
 *
 * 覆盖范围：`$DSH_HOME/sessions/` 整棵目录（含 JSONL 会话日志、会话锁目录、
 * 若启用 SQLite 会话持久化时的 `.segments/sessions.sqlite`、`-wal`、`-shm`
 * 与 `.segments/sessions.sqlite.cold/` 冷归档目录）。不触碰 DSH_HOME 其他目录。
 *
 * 铁律：
 * - 备份/恢复前必须停掉所有使用该 DSH_HOME 的 DSH 进程（脚本不探测进程；
 *   会列出发现的活动锁/ WAL 文件作为提醒，复制期间仍须保证写入方已停）；
 * - 只落哈希/大小/路径到 manifest，不读取/不打印会话内容与凭据；
 * - 恢复默认拒绝覆盖已有 sessions 目录；显式 `--force` 时先把旧目录改名
 *   为 `sessions.pre-restore-<时间戳>` 保留现场，再原子换入暂存目录；
 * - 符号链接一律拒绝（不跟随、不复制），避免越界读取。
 *
 * 用法：
 *   node scripts/session-data-backup.mjs backup  --home <DSH_HOME> --out <backupDir>
 *   node scripts/session-data-backup.mjs verify  --backup <backupDir>
 *   node scripts/session-data-backup.mjs restore --backup <backupDir> --home <DSH_HOME> [--force]
 *
 * 退出码：0 成功；1 校验/运行失败；2 用法或安全拒绝。
 */
import { createHash } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const MANIFEST_FILE = 'manifest.json'
const PAYLOAD_DIR = 'payload'
const MANIFEST_VERSION = 1
const SCRIPT = fileURLToPath(import.meta.url)

function fail(message, code = 1) {
  const error = new Error(message)
  error.exitCode = code
  throw error
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  if (command === undefined || command === '' || command === '--help' || command === '-h') {
    return { command: 'help', flags: {} }
  }
  const flags = {}
  for (let i = 0; i < rest.length; i += 1) {
    const item = rest[i]
    if (!item.startsWith('--')) fail(`无法识别的参数：${item}`, 2)
    const eq = item.indexOf('=')
    if (eq !== -1) {
      flags[item.slice(2, eq)] = item.slice(eq + 1)
      continue
    }
    const name = item.slice(2)
    const next = rest[i + 1]
    if (next === undefined || next.startsWith('--')) {
      flags[name] = true
      continue
    }
    flags[name] = next
    i += 1
  }
  return { command, flags }
}

function requireFlag(flags, name) {
  const value = flags[name]
  if (typeof value !== 'string' || value.trim() === '') fail(`缺少 --${name} <路径>`, 2)
  return value
}

function sha256File(path) {
  const hash = createHash('sha256')
  hash.update(readFileSync(path))
  return hash.digest('hex')
}

/** 递归遍历目录，拒绝符号链接；返回按 POSIX 相对路径排序的文件/目录清单。 */
function walk(root) {
  const files = []
  const dirs = []
  const visit = (absolute, relative) => {
    const info = lstatSync(absolute)
    if (info.isSymbolicLink()) fail(`拒绝符号链接：${relative || '.'}`, 2)
    if (info.isDirectory()) {
      if (relative !== '') dirs.push({ relative, mode: info.mode & 0o777, mtimeMs: info.mtimeMs })
      for (const name of readdirSync(absolute).sort()) {
        visit(join(absolute, name), relative === '' ? name : `${relative}/${name}`)
      }
      return
    }
    if (!info.isFile()) fail(`不支持的条目类型：${relative || '.'}`, 2)
    files.push({ relative, path: absolute, size: info.size, mode: info.mode & 0o777, mtimeMs: info.mtimeMs, atimeMs: info.atimeMs })
  }
  visit(root, '')
  return { files, dirs }
}

function sessionsRootOf(home) {
  const absolute = resolve(home)
  const root = join(absolute, 'sessions')
  if (!existsSync(root)) fail(`DSH_HOME 下不存在 sessions 目录：${root}`, 2)
  if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) fail(`sessions 不是普通目录：${root}`, 2)
  return { home: absolute, root }
}

function copyFilePreserving(source, destination, fileInfo) {
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
  copyFileSync(source, destination)
  try { chmodSync(destination, fileInfo.mode & 0o777) } catch { /* 尽力保留权限 */ }
  const atime = new Date(fileInfo.atimeMs)
  const mtime = new Date(fileInfo.mtimeMs)
  try { utimesSync(destination, atime, mtime) } catch { /* 尽力保留 mtime（legacy 排序依赖） */ }
}

function backupDirSecured(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  try { chmodSync(path, 0o700) } catch { /* 失败不阻断（非 POSIX） */ }
}

function commandBackup(flags) {
  const started = Date.now()
  const { home, root } = sessionsRootOf(requireFlag(flags, 'home'))
  const out = resolve(requireFlag(flags, 'out'))
  if (out === home || out.startsWith(`${home}${sep}`)) fail('备份目录不能位于源 DSH_HOME 内', 2)
  if (existsSync(out) && readdirSync(out).length > 0) fail(`备份目录非空，拒绝覆盖：${out}`, 2)

  const { files, dirs } = walk(root)
  const warnings = []
  const locks = files.filter(file => file.relative.endsWith('.lock')).map(file => file.relative)
  if (locks.length > 0) warnings.push(`发现 ${locks.length} 个会话锁文件（请确认所有 DSH 进程已停止）`)
  const sqlite = files.filter(file => file.relative.startsWith('.segments/')).map(file => file.relative)
  if (sqlite.some(path => path.endsWith('-wal') || path.endsWith('-shm'))) {
    warnings.push('发现 SQLite WAL/SHM 文件（须在全部写入方停止后备份）')
  }

  backupDirSecured(out)
  const payloadRoot = join(out, PAYLOAD_DIR)
  mkdirSync(payloadRoot, { recursive: true, mode: 0o700 })
  let bytes = 0
  const entries = []
  for (const dir of dirs) {
    const destination = join(payloadRoot, ...dir.relative.split('/'))
    mkdirSync(destination, { recursive: true, mode: 0o700 })
    try { chmodSync(destination, dir.mode) } catch { /* 尽力保留权限 */ }
    try { utimesSync(destination, new Date(dir.mtimeMs), new Date(dir.mtimeMs)) } catch { /* 忽略 */ }
  }
  for (const file of files) {
    const destination = join(payloadRoot, ...file.relative.split('/'))
    copyFilePreserving(file.path, destination, file)
    bytes += file.size
    entries.push({
      path: file.relative,
      size: file.size,
      sha256: sha256File(destination),
      mode: file.mode,
      mtimeMs: file.mtimeMs,
    })
  }
  const manifest = {
    tool: 'session-data-backup',
    version: MANIFEST_VERSION,
    createdAt: new Date().toISOString(),
    sourceHome: home,
    scope: 'sessions',
    filesCount: entries.length,
    bytes,
    sqliteFiles: sqlite,
    warnings,
    files: entries,
  }
  const manifestPath = join(out, MANIFEST_FILE)
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
  try { chmodSync(manifestPath, 0o600) } catch { /* 忽略 */ }
  return {
    ok: true,
    command: 'backup',
    backup: out,
    files: entries.length,
    bytes,
    sqliteFiles: sqlite.length,
    warnings,
    elapsedMs: Date.now() - started,
  }
}

function loadManifest(backupDir) {
  const root = resolve(backupDir)
  const manifestPath = join(root, MANIFEST_FILE)
  if (!existsSync(manifestPath)) fail(`备份缺少 manifest.json：${root}`)
  let manifest
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch { fail(`manifest.json 无法解析：${root}`) }
  if (manifest?.tool !== 'session-data-backup' || manifest?.version !== MANIFEST_VERSION || !Array.isArray(manifest.files)) {
    fail('manifest.json 形状不受支持')
  }
  return { root, manifest, payloadRoot: join(root, PAYLOAD_DIR) }
}

function verifyBackup(backupDir) {
  const started = Date.now()
  const { root, manifest, payloadRoot } = loadManifest(backupDir)
  const failures = []
  if (!existsSync(payloadRoot) || !statSync(payloadRoot).isDirectory()) {
    failures.push('payload 目录缺失')
  }
  for (const entry of manifest.files) {
    if (typeof entry.path !== 'string' || entry.path === '' || entry.path.includes('..') || entry.path.startsWith('/')) {
      failures.push(`非法相对路径：${String(entry.path)}`)
      continue
    }
    const filePath = join(payloadRoot, ...entry.path.split('/'))
    if (!existsSync(filePath)) { failures.push(`缺失：${entry.path}`); continue }
    const info = lstatSync(filePath)
    if (info.isSymbolicLink() || !info.isFile()) { failures.push(`非普通文件：${entry.path}`); continue }
    if (info.size !== entry.size) failures.push(`大小不符：${entry.path}`)
    else if (sha256File(filePath) !== entry.sha256) failures.push(`哈希不符：${entry.path}`)
  }
  return {
    root,
    manifest,
    payloadRoot,
    result: {
      ok: failures.length === 0,
      command: 'verify',
      backup: root,
      files: manifest.files.length,
      failures,
      elapsedMs: Date.now() - started,
    },
  }
}

function commandVerify(flags) {
  return verifyBackup(requireFlag(flags, 'backup')).result
}

function commandRestore(flags) {
  const started = Date.now()
  const backupDir = requireFlag(flags, 'backup')
  const home = resolve(requireFlag(flags, 'home'))
  const force = flags.force === true || flags.force === 'true'
  const { manifest, payloadRoot, result: verification } = verifyBackup(backupDir)
  if (!verification.ok) fail(`备份校验失败：${verification.failures.slice(0, 5).join('; ')}`)

  mkdirSync(home, { recursive: true, mode: 0o700 })
  const sessionsDir = join(home, 'sessions')
  let movedAside
  if (existsSync(sessionsDir)) {
    const info = lstatSync(sessionsDir)
    if (info.isSymbolicLink() || !info.isDirectory()) fail(`目标 sessions 不是普通目录：${sessionsDir}`, 2)
    const entries = readdirSync(sessionsDir)
    if (entries.length > 0) {
      if (!force) fail(`目标 sessions 非空；如需覆盖请显式加 --force（旧目录会改名保留）：${sessionsDir}`, 2)
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      movedAside = join(home, `sessions.pre-restore-${stamp}`)
      renameSync(sessionsDir, movedAside)
    } else {
      rmSync(sessionsDir, { recursive: true, force: true })
    }
  }

  const staging = join(home, `.sessions.restore-${process.pid}-${Date.now()}`)
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true, mode: 0o700 })
  let restoredFiles = 0
  let restoredBytes = 0
  try {
    const { dirs } = walk(payloadRoot)
    for (const dir of dirs) {
      const destination = join(staging, ...dir.relative.split('/'))
      mkdirSync(destination, { recursive: true, mode: 0o700 })
      try { chmodSync(destination, dir.mode & 0o777) } catch { /* 忽略 */ }
      try { utimesSync(destination, new Date(dir.mtimeMs), new Date(dir.mtimeMs)) } catch { /* 忽略 */ }
    }
    for (const entry of manifest.files) {
      const source = join(payloadRoot, ...entry.path.split('/'))
      const destination = join(staging, ...entry.path.split('/'))
      copyFilePreserving(source, destination, {
        mode: entry.mode ?? 0o600,
        mtimeMs: entry.mtimeMs ?? Date.now(),
        atimeMs: entry.mtimeMs ?? Date.now(),
      })
      if (sha256File(destination) !== entry.sha256) fail(`恢复后哈希不符：${entry.path}`)
      restoredFiles += 1
      restoredBytes += entry.size
    }
    try { chmodSync(staging, 0o700) } catch { /* 忽略 */ }
    renameSync(staging, sessionsDir)
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    if (movedAside !== undefined && !existsSync(sessionsDir) && existsSync(movedAside)) {
      try { renameSync(movedAside, sessionsDir) } catch { /* 保留 movedAside 供人工恢复 */ }
    }
    throw error
  }
  return {
    ok: true,
    command: 'restore',
    home,
    sessions: sessionsDir,
    files: restoredFiles,
    bytes: restoredBytes,
    movedAside: movedAside ?? null,
    elapsedMs: Date.now() - started,
  }
}

function usage() {
  return [
    '用法：',
    '  node scripts/session-data-backup.mjs backup  --home <DSH_HOME> --out <backupDir>',
    '  node scripts/session-data-backup.mjs verify  --backup <backupDir>',
    '  node scripts/session-data-backup.mjs restore --backup <backupDir> --home <DSH_HOME> [--force]',
    '',
    '备份前请停止所有使用该 DSH_HOME 的 DSH 进程；覆盖范围 $DSH_HOME/sessions 全树（含 .segments SQLite 与冷归档）。',
  ].join('\n')
}

export {
  commandBackup,
  commandRestore,
  commandVerify,
  loadManifest,
  verifyBackup,
}

function main() {
  try {
    const { command, flags } = parseArgs(process.argv.slice(2))
    if (command === 'help') {
      process.stdout.write(`${usage()}\n`)
      return
    }
    let result
    if (command === 'backup') result = commandBackup(flags)
    else if (command === 'verify') result = commandVerify(flags)
    else if (command === 'restore') result = commandRestore(flags)
    else fail(`未知子命令：${command}`, 2)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (result.ok === false) process.exitCode = 1
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`session-data-backup: ${message}\n`)
    process.exitCode = typeof error?.exitCode === 'number' ? error.exitCode : 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(SCRIPT)) main()
