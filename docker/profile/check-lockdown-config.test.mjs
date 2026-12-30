/**
 * 回归:临时止血(设计文档 85)的 entrypoint 启动前配置预检。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import {
  ACCOUNT_RE,
  PASSWORD_MAX,
  PASSWORD_MIN,
  checkLockdownConfig,
  evaluateLockdownConfig,
  parseLockdownEnv,
  readExistingAccounts,
  validateAdminSeed,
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


test('B2/m-9:首启播种管理员账号/密码策略校验(7/8/128/129 边界与非法账号 FATAL,合规通过,不回显密码)', () => {
  const base = {
    ETERNA_LOCKDOWN_TRUSTED_ONLY: '1',
    ETERNA_TRUSTED_ACCOUNTS: 'admin',
    ETERNA_ACCESS_ADMIN_USER: 'admin',
    ETERNA_ACCESS_ADMIN_PASSWORD: '12345678',
  }
  const badPassShort = '1234567'
  const badPassLong = 'x'.repeat(129)
  const cases = [
    [{ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: badPassShort }, /ETERNA_ACCESS_ADMIN_PASSWORD/, badPassShort],
    [{ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: badPassLong }, /ETERNA_ACCESS_ADMIN_PASSWORD/, badPassLong],
    [{ ...base, ETERNA_ACCESS_ADMIN_USER: 'a' }, /ETERNA_ACCESS_ADMIN_USER/, undefined],
    [{ ...base, ETERNA_ACCESS_ADMIN_USER: 'bad account' }, /ETERNA_ACCESS_ADMIN_USER/, undefined],
    [{ ...base, ETERNA_ACCESS_ADMIN_USER: 'x'.repeat(33) }, /ETERNA_ACCESS_ADMIN_USER/, undefined],
    // n-2:收紧后禁止前导点/下划线与 `..`
    [{ ...base, ETERNA_ACCESS_ADMIN_USER: '..' }, /ETERNA_ACCESS_ADMIN_USER/, undefined],
    [{ ...base, ETERNA_ACCESS_ADMIN_USER: '.hidden' }, /ETERNA_ACCESS_ADMIN_USER/, undefined],
    [{ ...base, ETERNA_ACCESS_ADMIN_USER: '_under' }, /ETERNA_ACCESS_ADMIN_USER/, undefined],
  ]
  for (const [env, pattern, secret] of cases) {
    const result = evaluateLockdownConfig(env, [])
    assert.equal(result.ok, false, JSON.stringify(env))
    assert.match(result.error, pattern)
    if (secret !== undefined) assert.ok(!result.error.includes(secret), '错误信息不得回显密码')
    assert.ok(validateAdminSeed(env) !== undefined)
  }
  // m-9 精确边界:恰好 8 位通过、7 位拒绝、128 位通过、129 位拒绝
  assert.equal(checkLockdownConfig({ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: 'x'.repeat(8) }, (() => {
    const d = mkdtempSync(join(tmpdir(), 'lockdown-config-b-'))
    try { return d } finally { rmSync(d, { recursive: true, force: true }) }
  })()).ok, true)
  assert.equal(validateAdminSeed({ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: 'x'.repeat(8) }), undefined)
  assert.match(validateAdminSeed({ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: 'x'.repeat(7) }) ?? '', /PIN|PASSWORD|长度/)
  assert.equal(validateAdminSeed({ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: 'x'.repeat(128) }), undefined)
  assert.match(validateAdminSeed({ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: 'x'.repeat(129) }) ?? '', /PASSWORD|长度/)
  assert.equal(evaluateLockdownConfig({ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: 'x'.repeat(128) }, []).ok, true)
  assert.equal(evaluateLockdownConfig({ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: 'x'.repeat(129) }, []).ok, false)
  assert.equal(evaluateLockdownConfig({ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: 'x'.repeat(7) }, []).ok, false)
  // 非空库不播种故不校验管理员策略
  assert.equal(evaluateLockdownConfig({ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: '1234567' }, ['admin']).ok, true)
  // 账号规则允许点号(兼容预置管理员),但首字符须为字母/数字
  assert.equal(validateAdminSeed({ ...base, ETERNA_ACCESS_ADMIN_USER: 'Mr.Ma' }), undefined)
  assert.equal(validateAdminSeed({ ...base, ETERNA_ACCESS_ADMIN_USER: 'a1' }), undefined)
})

test('B2/m-9 parity:预检常量与 packages/access/src/password.ts 同口径并做行为对照', async () => {
  const passwordModule = await import(pathToFileURL(join(HERE, '..', '..', 'packages', 'access', 'src', 'password.ts')).href)
  assert.equal(ACCOUNT_RE.source, passwordModule.ACCOUNT_PATTERN.source)
  assert.equal(ACCOUNT_RE.flags, passwordModule.ACCOUNT_PATTERN.flags)
  assert.equal(PASSWORD_MIN, passwordModule.PASSWORD_MIN)
  assert.equal(PASSWORD_MAX, passwordModule.PASSWORD_MAX)
  // m-9 行为对照:同一组账号/密码在预检与 password.ts 得到一致的接受/拒绝结论
  const base = {
    ETERNA_LOCKDOWN_TRUSTED_ONLY: '1',
    ETERNA_TRUSTED_ACCOUNTS: 'admin',
    ETERNA_ACCESS_ADMIN_USER: 'admin',
    ETERNA_ACCESS_ADMIN_PASSWORD: '12345678',
  }
  for (const account of ['ab', 'a1', 'Mr.Ma', 'A_b-c.d', '..', '.hidden', '-dash', '_under', 'a', 'bad account', 'x'.repeat(33)]) {
    let scriptOk = true
    try { passwordModule.validateAccount(account) } catch { scriptOk = false }
    const preflightOk = ACCOUNT_RE.test(account)
    assert.equal(preflightOk, scriptOk, `account behavior diverged: ${account}`)
    assert.equal(validateAdminSeed({ ...base, ETERNA_ACCESS_ADMIN_USER: account }) === undefined, scriptOk, account)
  }
  for (const len of [0, 7, 8, 9, 127, 128, 129]) {
    const password = 'x'.repeat(len)
    let scriptOk = true
    try { passwordModule.validatePassword(password) } catch { scriptOk = false }
    assert.equal(PASSWORD_MIN <= len && len <= PASSWORD_MAX, scriptOk, `password behavior diverged: ${len}`)
    if (len > 0) assert.equal(validateAdminSeed({ ...base, ETERNA_ACCESS_ADMIN_PASSWORD: password }) === undefined, scriptOk, String(len))
  }
})

test('C2:关闭态不读 users.db(坏库/不存在/只读目录均不 FATAL、不生成 -wal/-shm)', () => {
  withTemp(dir => {
    // 不存在的 db:关闭态通过且不创建 users.db
    const missing = checkLockdownConfig({ ETERNA_LOCKDOWN_TRUSTED_ONLY: '0', ETERNA_TRUSTED_ACCOUNTS: 'alice' }, dir)
    assert.equal(missing.ok, true)
    assert.equal(missing.enabled, false)
    assert.match(missing.warning, /忽略/)
    assert.equal(existsSync(join(dir, 'users.db')), false)
  })
  withTemp(dir => {
    // 损坏的 db:关闭态不打开(sqlite 打开会抛 file is not a database),也不产生 sidecar
    writeFileSync(join(dir, 'users.db'), 'not a sqlite database')
    const off = checkLockdownConfig({ ETERNA_LOCKDOWN_TRUSTED_ONLY: '0', ETERNA_TRUSTED_ACCOUNTS: 'alice' }, dir)
    assert.equal(off.ok, true)
    assert.equal(off.enabled, false)
    assert.deepEqual(readdirSync(dir), ['users.db'])
    // 开关非法值:同样不读库
    const badSwitch = checkLockdownConfig({ ETERNA_LOCKDOWN_TRUSTED_ONLY: 'yes' }, dir)
    assert.equal(badSwitch.ok, false)
    assert.deepEqual(readdirSync(dir), ['users.db'])
    // 开启态坏库 → FATAL 明确指向 users.db
    const on = checkLockdownConfig({ ETERNA_LOCKDOWN_TRUSTED_ONLY: '1', ETERNA_TRUSTED_ACCOUNTS: 'alice' }, dir)
    assert.equal(on.ok, false)
    assert.match(on.error, /无法读取 users\.db/)
  })
  withTemp(dir => {
    // 只读数据目录(非 root 下真正不可写):关闭态零访问仍通过
    chmodSync(dir, 0o555)
    try {
      const off = checkLockdownConfig({ ETERNA_LOCKDOWN_TRUSTED_ONLY: '0' }, dir)
      assert.equal(off.ok, true)
      assert.equal(off.enabled, false)
    } finally {
      chmodSync(dir, 0o755)
    }
  })
})

test('m-8:开启态 + 只读数据目录(WAL 库)预检通过且不生成 -wal/-shm 旁路', () => {
  withTemp(dir => {
    makeDb(dir, ['alice'])
    // 转成 WAL 模式并确保落盘;关闭后不应残留待重放 WAL 才做只读目录
    const db = new DatabaseSync(join(dir, 'users.db'))
    db.exec('PRAGMA journal_mode=WAL')
    db.close()
    const before = readdirSync(dir).sort()
    assert.ok(!before.includes('users.db-shm'))
    chmodSync(dir, 0o555)
    try {
      const result = checkLockdownConfig(
        { ETERNA_LOCKDOWN_TRUSTED_ONLY: '1', ETERNA_TRUSTED_ACCOUNTS: 'alice' },
        dir,
      )
      assert.equal(result.ok, true, result.error)
      assert.equal(result.enabled, true)
      // 预检未在原目录写入任何新文件(-shm/-wal 均不得出现)
      assert.deepEqual(readdirSync(dir).sort(), before)
    } finally {
      chmodSync(dir, 0o755)
    }
  })
})

test('m-8:存在非空 -wal 时经临时副本重放读取,原数据目录内容不变', () => {
  withTemp(dir => {
    makeDb(dir, ['alice'])
    // 保持一个可写连接使新插入留在 -wal 中不 checkpoint
    const writer = new DatabaseSync(join(dir, 'users.db'))
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
    writer.prepare('INSERT INTO users (account, password_hash, role) VALUES (?, ?, ?)').run('bob', 'x', 'user')
    try {
      assert.ok(existsSync(join(dir, 'users.db-wal')))
      const originalDb = readFileSync(join(dir, 'users.db'))
      const originalWal = readFileSync(join(dir, 'users.db-wal'))
      const read = readExistingAccounts(join(dir, 'users.db'))
      assert.deepEqual(read.accounts.sort(), ['alice', 'bob'])
      // 原 db / wal 字节未变(临时副本承受重放/checkpoint)
      assert.deepEqual(readFileSync(join(dir, 'users.db')), originalDb)
      assert.deepEqual(readFileSync(join(dir, 'users.db-wal')), originalWal)
      // 开启预检也能读到 WAL 里的 bob
      const result = checkLockdownConfig(
        { ETERNA_LOCKDOWN_TRUSTED_ONLY: '1', ETERNA_TRUSTED_ACCOUNTS: 'alice,bob' },
        dir,
      )
      assert.equal(result.ok, true, result.error)
    } finally {
      writer.close()
    }
  })
})

test('B2 CLI:首启空库 + 不合规管理员 → 退出码 1 且 stderr 指明原因', () => {
  withTemp(dir => {
    const run = env => spawnSync(process.execPath, [SCRIPT, '--access-dir', dir], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ETERNA_LOCKDOWN_TRUSTED_ONLY: '1',
        ETERNA_TRUSTED_ACCOUNTS: 'admin',
        ETERNA_ACCESS_ADMIN_USER: 'admin',
        ETERNA_ACCESS_ADMIN_PASSWORD: 'password8',
        ...env,
      },
    })
    const short = run({ ETERNA_ACCESS_ADMIN_PASSWORD: '1234567' })
    assert.equal(short.status, 1)
    assert.match(short.stderr, /FATAL/)
    assert.match(short.stderr, /ETERNA_ACCESS_ADMIN_PASSWORD/)
    const badAccount = run({ ETERNA_ACCESS_ADMIN_USER: 'bad account' })
    assert.equal(badAccount.status, 1)
    assert.match(badAccount.stderr, /ETERNA_ACCESS_ADMIN_USER/)
    const ok = run({})
    assert.equal(ok.status, 0, ok.stderr)
    assert.match(ok.stdout, /临时限制已开启/)
  })
})
