/**
 * session-data-backup.mjs 单测（WP3.2 升级窗口备份/回滚）：
 *   - sessions 全树（含 .segments SQLite/-wal/-shm 与冷归档）备份、哈希校验、恢复；
 *   - mtime/权限保留（legacy 排序依赖 mtime）、篡改检测、覆盖保护与 --force 保留旧目录；
 *   - 符号链接拒绝、备份目录不能位于源 home、非空备份目录拒绝；
 *   - manifest 不含会话内容；CLI 退出码（0/1/2）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { commandBackup, commandRestore, commandVerify, loadManifest } from './session-data-backup.mjs'

const SCRIPT = fileURLToPath(new URL('./session-data-backup.mjs', import.meta.url))
const SENTINEL = 'secret-session-body-wp32-must-not-leak-into-manifest'
const MODE = 0o600
const MTIME = new Date('2026-12-16T01:02:03.000Z')

function writeFile(path, content, mode = MODE) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, { mode })
  chmodSync(path, mode)
  utimesSync(path, MTIME, MTIME)
}

function fixtureHome() {
  const home = mkdtempSync(join(tmpdir(), 'eterna-session-backup-'))
  const sessions = join(home, 'sessions')
  const log = join(sessions, '--work-alice--', 'session-a1', 'session.v4.jsonl.zstd')
  writeFile(log, SENTINEL)
  writeFile(join(sessions, '.segments', 'sessions.sqlite'), 'sqlite-bytes')
  writeFile(join(sessions, '.segments', 'sessions.sqlite-wal'), 'wal-bytes')
  writeFile(join(sessions, '.segments', 'sessions.sqlite-shm'), 'shm-bytes')
  writeFile(join(sessions, '.segments', 'sessions.sqlite.cold', 'session-a1.arc'), 'cold-bytes')
  return { home, sessions, log }
}

function makeBackup(home, tag = 'b1') {
  const out = join(mkdtempSync(join(tmpdir(), 'eterna-session-backup-out-')), tag)
  return { out, result: commandBackup({ home, out }) }
}

test('备份 sessions 全树（含 SQLite/WAL/SHM/冷归档）→ 校验 → 恢复，保留 mtime/权限且 manifest 不含内容', () => {
  const { home, log } = fixtureHome()
  const { out, result } = makeBackup(home)
  assert.equal(result.ok, true)
  assert.equal(result.files, 5)
  assert.equal(result.sqliteFiles, 4)
  const manifestText = readFileSync(join(out, 'manifest.json'), 'utf8')
  assert.equal(manifestText.includes(SENTINEL), false)
  assert.equal(manifestText.includes('sqlite-bytes'), false)
  const manifest = JSON.parse(manifestText)
  assert.deepEqual(manifest.files.map(file => file.path).sort(), [
    '--work-alice--/session-a1/session.v4.jsonl.zstd',
    '.segments/sessions.sqlite',
    '.segments/sessions.sqlite-shm',
    '.segments/sessions.sqlite-wal',
    '.segments/sessions.sqlite.cold/session-a1.arc',
  ])
  assert.equal(manifest.files.find(file => file.path.endsWith('session.v4.jsonl.zstd')).mtimeMs, MTIME.getTime())

  const verified = commandVerify({ backup: out })
  assert.equal(verified.ok, true)
  assert.equal(verified.files, 5)

  const target = mkdtempSync(join(tmpdir(), 'eterna-session-restore-'))
  const restored = commandRestore({ backup: out, home: target })
  assert.equal(restored.ok, true)
  assert.equal(restored.files, 5)
  assert.equal(restored.movedAside, null)
  const restoredLog = join(target, 'sessions', '--work-alice--', 'session-a1', 'session.v4.jsonl.zstd')
  assert.equal(readFileSync(restoredLog, 'utf8'), SENTINEL)
  assert.equal(lstatSync(restoredLog).mtimeMs, MTIME.getTime())
  assert.equal(lstatSync(restoredLog).mode & 0o777, MODE)
  assert.equal(readFileSync(join(target, 'sessions', '.segments', 'sessions.sqlite'), 'utf8'), 'sqlite-bytes')
  assert.equal(existsSync(join(target, 'sessions', '.segments', 'sessions.sqlite.cold', 'session-a1.arc')), true)
})

test('篡改检测：payload 大小或哈希变化 → verify ok=false，restore 拒绝执行', () => {
  const { home } = fixtureHome()
  const { out } = makeBackup(home)
  const payloadLog = join(out, 'payload', '--work-alice--', 'session-a1', 'session.v4.jsonl.zstd')
  writeFileSync(payloadLog, 'tampered')
  const verified = commandVerify({ backup: out })
  assert.equal(verified.ok, false)
  assert.match(verified.failures.join('\n'), /大小不符/)
  assert.throws(() => commandRestore({ backup: out, home: mkdtempSync(join(tmpdir(), 'eterna-session-restore-bad-')) }), /备份校验失败/)

  // 同大小不同内容 → 哈希不符
  const { home: home2 } = fixtureHome()
  const { out: out2 } = makeBackup(home2, 'b2')
  const payload2 = join(out2, 'payload', '--work-alice--', 'session-a1', 'session.v4.jsonl.zstd')
  const content = readFileSync(payload2, 'utf8')
  writeFileSync(payload2, content.replace('secret-session', 'tamper-session'))
  const hashMismatch = commandVerify({ backup: out2 })
  assert.equal(hashMismatch.ok, false)
  assert.match(hashMismatch.failures.join('\n'), /哈希不符/)
})

test('目标 sessions 非空默认拒绝；--force 将旧目录改名保留后换入恢复内容', () => {
  const { home } = fixtureHome()
  const { out } = makeBackup(home)
  const target = mkdtempSync(join(tmpdir(), 'eterna-session-restore-force-'))
  const oldLog = join(target, 'sessions', '--work-old--', 'session-old', 'session.v4.jsonl.zstd')
  writeFile(oldLog, 'old-live-data')

  assert.throws(() => commandRestore({ backup: out, home: target }), /目标 sessions 非空/)
  assert.equal(readFileSync(oldLog, 'utf8'), 'old-live-data')

  const result = commandRestore({ backup: out, home: target, force: true })
  assert.equal(result.ok, true)
  assert.match(String(result.movedAside), /sessions\.pre-restore-/)
  assert.equal(readFileSync(join(result.movedAside, '--work-old--', 'session-old', 'session.v4.jsonl.zstd'), 'utf8'), 'old-live-data')
  assert.equal(readFileSync(join(target, 'sessions', '--work-alice--', 'session-a1', 'session.v4.jsonl.zstd'), 'utf8'), SENTINEL)
})

test('空 sessions 目录可直接恢复；符号链接/危险路径被拒绝', () => {
  const { home } = fixtureHome()
  const { out } = makeBackup(home)
  const target = mkdtempSync(join(tmpdir(), 'eterna-session-restore-empty-'))
  mkdirSync(join(target, 'sessions'))
  const result = commandRestore({ backup: out, home: target })
  assert.equal(result.ok, true)

  const symHome = fixtureHome()
  symlinkSync('/etc/hosts', join(symHome.home, 'sessions', '--work-alice--', 'session-a1', 'link.log'))
  assert.throws(() => makeBackup(symHome.home, 'sym'), /拒绝符号链接/)

  const insideOut = join(home, 'sessions', 'backup-here')
  assert.throws(() => commandBackup({ home, out: insideOut }), /不能位于源 DSH_HOME 内/)

  const existingOut = makeBackup(home, 'nonempty')
  assert.throws(() => commandBackup({ home, out: existingOut.out }), /备份目录非空/)
  assert.equal(existsSync(join(existingOut.out, 'manifest.json')), true)
})

test('manifest 形状与缺失 payload 校验', () => {
  const { home } = fixtureHome()
  const { out } = makeBackup(home)
  assert.equal(loadManifest(out).manifest.version, 1)
  rmSync(join(out, 'payload', '.segments', 'sessions.sqlite-wal'))
  const verified = commandVerify({ backup: out })
  assert.equal(verified.ok, false)
  assert.match(verified.failures.join('\n'), /缺失：\.segments\/sessions\.sqlite-wal/)
})

test('CLI 退出码：help=0、缺参=2、校验失败=1；输出不泄漏内容', () => {
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /session-data-backup/)
  const missing = spawnSync(process.execPath, [SCRIPT, 'backup'], { encoding: 'utf8' })
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /缺少 --home/)

  const { home } = fixtureHome()
  const { out } = makeBackup(home)
  const backupCli = spawnSync(process.execPath, [SCRIPT, 'verify', '--backup', out], { encoding: 'utf8' })
  assert.equal(backupCli.status, 0)
  assert.equal(backupCli.stdout.includes(SENTINEL), false)
  writeFileSync(join(out, 'payload', '.segments', 'sessions.sqlite'), 'broken')
  const verifyCli = spawnSync(process.execPath, [SCRIPT, 'verify', '--backup', out], { encoding: 'utf8' })
  assert.equal(verifyCli.status, 1)
  assert.equal(verifyCli.stdout.includes(SENTINEL), false)
})
