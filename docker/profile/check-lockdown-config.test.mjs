/**
 * 回归:临时止血(设计文档 85)的 entrypoint 启动前配置预检。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import {
  checkLockdownConfig,
  evaluateLockdownConfig,
  parseLockdownEnv,
  readExistingAccounts,
} from './check-lockdown-config.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'check-lockdown-config.mjs')

function makeDb(dir, accounts) {
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'users.db'))
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, account TEXT UNIQUE, password_hash TEXT, role TEXT)')
  const stmt = db.prepare('INSERT INTO users (account, password_hash, role) VALUES (?, ?, ?)')
  for (const account of accounts) stmt.run(account, 'x', 'user')
  db.close()
}

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'lockdown-config-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('关闭:未设/空/0 均通过且忽略名单;名单非空给 warning', () => {
  assert.deepEqual(parseLockdownEnv({}), { ok: true, enabled: false })
  assert.deepEqual(parseLockdownEnv({ ETERNA_LOCKDOWN_TRUSTED_ONLY: '' }), { ok: true, enabled: false })
  assert.deepEqual(parseLockdownEnv({ ETERNA_LOCKDOWN_TRUSTED_ONLY: '0' }), { ok: true, enabled: false })
  const warned = parseLockdownEnv({ ETERNA_LOCKDOWN_TRUSTED_ONLY: '0', ETERNA_TRUSTED_ACCOUNTS: 'alice' })
  assert.equal(warned.ok, true)
  assert.equal(warned.enabled, false)
  assert.match(warned.warning, /忽略了|忽略/)
  const evaluated = evaluateLockdownConfig(
    { ETERNA_LOCKDOWN_TRUSTED_ONLY: '0', ETERNA_TRUSTED_ACCOUNTS: 'ghost' },
    [],
  )
  assert.equal(evaluated.ok, true)
  assert.equal(evaluated.enabled, false)
})

test('开关非法值(含 true/yes/2)拒绝,防「以为开了其实没开」', () => {
  for (const value of ['true', 'TRUE', 'yes', 'on', '2', '01', '1 0']) {
    const parsed = parseLockdownEnv({ ETERNA_LOCKDOWN_TRUSTED_ONLY: value, ETERNA_TRUSTED_ACCOUNTS: 'alice' })
    assert.equal(parsed.ok, false, value)
    assert.equal(parsed.enabled, false, value)
    assert.match(parsed.error, /ETERNA_LOCKDOWN_TRUSTED_ONLY/)
  }
})

test('开关开启:名单为空/空项/非法账号名/重复 全部拒绝', () => {
  const cases = [
    {},
    { ETERNA_TRUSTED_ACCOUNTS: '' },
    { ETERNA_TRUSTED_ACCOUNTS: '   ' },
    { ETERNA_TRUSTED_ACCOUNTS: 'alice,' },
    { ETERNA_TRUSTED_ACCOUNTS: ',alice' },
    { ETERNA_TRUSTED_ACCOUNTS: 'alice,,bob' },
    { ETERNA_TRUSTED_ACCOUNTS: 'a' },
    { ETERNA_TRUSTED_ACCOUNTS: 'bad account' },
    { ETERNA_TRUSTED_ACCOUNTS: 'bad/account' },
    { ETERNA_TRUSTED_ACCOUNTS: 'alice,alice' },
  ]
  for (const extra of cases) {
    const parsed = parseLockdownEnv({ ETERNA_LOCKDOWN_TRUSTED_ONLY: '1', ...extra })
    assert.equal(parsed.ok, false, JSON.stringify(extra))
    assert.equal(parsed.enabled, true)
  }
  const ok = parseLockdownEnv({
    ETERNA_LOCKDOWN_TRUSTED_ONLY: ' 1 ',
    ETERNA_TRUSTED_ACCOUNTS: 'alice, bob',
  })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.trustedAccounts, ['alice', 'bob'])
})

test('开启:名单账号须存在于 users.db;缺失账号报错且不回显密码', () => {
  const env = { ETERNA_LOCKDOWN_TRUSTED_ONLY: '1', ETERNA_TRUSTED_ACCOUNTS: 'alice,ghost' }
  const result = evaluateLockdownConfig(env, ['alice'])
  assert.equal(result.ok, false)
  assert.match(result.error, /ghost/)
  assert.ok(!result.error.includes('alice'))
  const allPresent = evaluateLockdownConfig(env, ['alice', 'ghost', 'bob'])
  assert.equal(allPresent.ok, true)
  assert.deepEqual(allPresent.trustedAccounts, ['alice', 'ghost'])
})

test('空库首启:仅当播种管理员在名单内才通过,否则拒绝(防锁死)', () => {
  const base = {
    ETERNA_LOCKDOWN_TRUSTED_ONLY: '1',
    ETERNA_TRUSTED_ACCOUNTS: 'admin',
    ETERNA_ACCESS_ADMIN_USER: 'admin',
    ETERNA_ACCESS_ADMIN_PASSWORD: 'placeholder-password',
  }
  assert.equal(evaluateLockdownConfig(base, []).ok, true)
  assert.equal(evaluateLockdownConfig({ ...base, ETERNA_TRUSTED_ACCOUNTS: 'other' }, []).ok, false)
  assert.equal(evaluateLockdownConfig({ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: '' }, []).ok, false)
  // 非空库不会播种:名单里的 admin 不存在即拒绝
  assert.equal(evaluateLockdownConfig(base, ['existing']).ok, false)
  // 非空库已有 admin 则通过
  assert.equal(evaluateLockdownConfig(base, ['admin']).ok, true)
})

test('readExistingAccounts:库缺失返回空集;无 users 表按空集;有数据读出', () => {
  withTemp(dir => {
    assert.deepEqual(readExistingAccounts(join(dir, 'users.db')), { accounts: [], empty: true, seeded: false })
    const emptyDb = new DatabaseSync(join(dir, 'users.db'))
    emptyDb.exec('CREATE TABLE other (x TEXT)')
    emptyDb.close()
    assert.deepEqual(readExistingAccounts(join(dir, 'users.db')), { accounts: [], empty: true, seeded: false })
  })
  withTemp(dir => {
    makeDb(dir, ['alice', 'bob'])
    const read = readExistingAccounts(join(dir, 'users.db'))
    assert.deepEqual(read.accounts.sort(), ['alice', 'bob'])
  })
})

test('checkLockdownConfig:关闭忽略非法名单且容忍缺失 db;开启缺库拒绝', () => {
  withTemp(dir => {
    const off = checkLockdownConfig(
      { ETERNA_LOCKDOWN_TRUSTED_ONLY: '0', ETERNA_TRUSTED_ACCOUNTS: 'ghost' },
      dir,
    )
    assert.equal(off.ok, true)
    assert.equal(off.enabled, false)
    const on = checkLockdownConfig(
      { ETERNA_LOCKDOWN_TRUSTED_ONLY: '1', ETERNA_TRUSTED_ACCOUNTS: 'alice' },
      dir,
    )
    assert.equal(on.ok, false)
    makeDb(dir, ['alice'])
    const ok = checkLockdownConfig(
      { ETERNA_LOCKDOWN_TRUSTED_ONLY: '1', ETERNA_TRUSTED_ACCOUNTS: 'alice' },
      dir,
    )
    assert.equal(ok.ok, true)
    assert.equal(ok.enabled, true)
  })
})

test('CLI 退出码:合法 0;非法开关/空名单/账号缺失 1 且 stderr 有说明', () => {
  withTemp(dir => {
    makeDb(dir, ['alice'])
    const run = extraEnv => spawnSync(
      process.execPath,
      [SCRIPT, '--access-dir', dir],
      { encoding: 'utf8', env: { ...process.env, ETERNA_LOCKDOWN_TRUSTED_ONLY: '', ETERNA_TRUSTED_ACCOUNTS: '', ...extraEnv } },
    )
    assert.equal(run({}).status, 0)
    assert.match(run({}).stdout, /未开启/)
    const enabled = run({ ETERNA_LOCKDOWN_TRUSTED_ONLY: '1', ETERNA_TRUSTED_ACCOUNTS: 'alice' })
    assert.equal(enabled.status, 0, enabled.stderr)
    assert.match(enabled.stdout, /临时限制已开启/)
    const badSwitch = run({ ETERNA_LOCKDOWN_TRUSTED_ONLY: 'true', ETERNA_TRUSTED_ACCOUNTS: 'alice' })
    assert.equal(badSwitch.status, 1)
    assert.match(badSwitch.stderr, /FATAL/)
    const emptyList = run({ ETERNA_LOCKDOWN_TRUSTED_ONLY: '1', ETERNA_TRUSTED_ACCOUNTS: '' })
    assert.equal(emptyList.status, 1)
    assert.match(emptyList.stderr, /FATAL/)
    const missing = run({ ETERNA_LOCKDOWN_TRUSTED_ONLY: '1', ETERNA_TRUSTED_ACCOUNTS: 'ghost' })
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /ghost/)
  })
})
