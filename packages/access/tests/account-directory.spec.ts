/**
 * access 账号目录服务(60 号 §5.1/WP8):`eternaAccounts` 的 access 侧实现。
 *
 * 判据围绕三条 fail-closed 纪律:
 * - 目录不存在的账号不进 list(未开通账号不该被预热出空 runtime);
 * - 未登记会话返回 undefined(不猜、不退默认账号);
 * - pinned 缺省恒 false(access 不跨域猜测任务活动)。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createAccountDirectory } from '../src/account-directory.ts'
import { hashPassword } from '../src/password.ts'
import { UserStore } from '../src/store.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** 真 UserStore(建在临时目录;不 mock 台账语义)。 */
function storeWith(
  accounts: readonly string[],
  sessionOwners: Record<string, string> = {},
): { store: UserStore; root: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'acct-dir-'))
  roots.push(root)
  const dbPath = join(root, 'users.db')
  const store = new UserStore(dbPath)
  for (const account of accounts) store.createUserWithSuffix({ account, password: 'Passw0rd-2026', role: 'user' })
  for (const [sessionId, account] of Object.entries(sessionOwners)) {
    const user = store.listUsers().find(item => item.account === account)
    if (user === undefined) throw new Error(`fixture 缺账号 ${account}`)
    store.recordSession(sessionId, user.id, null)
  }
  const tenantRoot = join(root, 'workspaces')
  mkdirSync(tenantRoot, { recursive: true })
  return { store, root: tenantRoot, dbPath }
}

describe('createAccountDirectory.list', () => {
  it('只含目录真实存在的账号', () => {
    const { store, root } = storeWith(['alice', 'bob'])
    mkdirSync(join(root, 'alice'), { recursive: true })
    mkdirSync(join(root, 'bob'), { recursive: true })
    const directory = createAccountDirectory({ store, tenantRoot: root })
    expect(directory.list().map(item => item.realm).sort()).toEqual(['alice', 'bob'])
    expect(directory.list().every(item => item.ownerId > 0)).toBe(true)
  })

  it('★未开通(目录缺失)的账号不进预热面', () => {
    const { store, root } = storeWith(['alice', 'bob'])
    mkdirSync(join(root, 'alice'), { recursive: true })
    const directory = createAccountDirectory({ store, tenantRoot: root })
    expect(directory.list().map(item => item.realm)).toEqual(['alice'])
  })

  it('同名普通文件不算工作区(必须是目录)', () => {
    const { store, root } = storeWith(['alice'])
    writeFileSync(join(root, 'alice'), 'not a dir')
    expect(createAccountDirectory({ store, tenantRoot: root }).list()).toEqual([])
  })

  it('遗留非法账号（_ops/-svc/.bot/..）跳过且一次日志；正常账号照常枚举', () => {
    const { store, root } = storeWith(['alice', 'bob', 'carol', 'dave', 'erin'])
    const raw = new DatabaseSync(join(root, '..', 'users.db'))
    try {
      raw.exec("UPDATE users SET account='_ops' WHERE account='bob'")
      raw.exec("UPDATE users SET account='-svc' WHERE account='carol'")
      raw.exec("UPDATE users SET account='.bot' WHERE account='dave'")
      raw.exec("UPDATE users SET account='..' WHERE account='erin'")
    } finally {
      raw.close()
    }
    for (const dir of ['alice', '_ops', '-svc', '.bot']) mkdirSync(join(root, dir), { recursive: true })
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')) })
    try {
      const directory = createAccountDirectory({ store, tenantRoot: root })
      expect(directory.list().map(item => item.realm)).toEqual(['alice'])
      expect(directory.list().map(item => item.realm)).toEqual(['alice'])
      // 每个非法账号只记一次日志（即使重复枚举）
      for (const account of ['_ops', '-svc', '.bot', '..']) {
        expect(errors.filter(line => line.includes(JSON.stringify(account))), account).toHaveLength(1)
      }
    } finally {
      spy.mockRestore()
    }
  })

  it('账号根为符号链接（含兄弟账号链接 bob -> alice）时跳过', () => {
    const { store, root } = storeWith(['alice', 'bob'])
    mkdirSync(join(root, 'alice'), { recursive: true })
    symlinkSync(join(root, 'alice'), join(root, 'bob'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const directory = createAccountDirectory({ store, tenantRoot: root })
      expect(directory.list().map(item => item.realm)).toEqual(['alice'])
    } finally {
      spy.mockRestore()
    }
  })
})

describe('createAccountDirectory.ofSession', () => {
  it('已登记会话 → 该账号上下文', () => {
    const { store, root } = storeWith(['alice'], { 's-a': 'alice' })
    mkdirSync(join(root, 'alice'), { recursive: true })
    const directory = createAccountDirectory({ store, tenantRoot: root })
    expect(directory.ofSession('s-a')).toMatchObject({ realm: 'alice', workspaceRoot: join(root, 'alice') })
  })

  it('★未登记会话 fail-closed(不猜、不退默认账号)', () => {
    const { store, root } = storeWith(['alice'])
    mkdirSync(join(root, 'alice'), { recursive: true })
    const directory = createAccountDirectory({ store, tenantRoot: root })
    expect(directory.ofSession('s-unknown')).toBeUndefined()
    expect(directory.ofSession('')).toBeUndefined()
  })

  it('账号目录已被移除时不返回上下文(与 list 同口径)', () => {
    const { store, root } = storeWith(['alice'], { 's-a': 'alice' })
    const directory = createAccountDirectory({ store, tenantRoot: root })
    expect(directory.ofSession('s-a')).toBeUndefined()
  })

  it('遗留非法账号会话 fail-closed（不猜测、不返回默认账号）', () => {
    const { store, root } = storeWith(['alice', 'legacy'], { 's-legacy': 'legacy' })
    const raw = new DatabaseSync(join(root, '..', 'users.db'))
    try {
      raw.exec("UPDATE users SET account='_ops' WHERE account='legacy'")
    } finally {
      raw.close()
    }
    mkdirSync(join(root, '_ops'), { recursive: true })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(createAccountDirectory({ store, tenantRoot: root }).ofSession('s-legacy')).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('createAccountDirectory.pinned', () => {
  it('缺省恒 false(access 不跨域猜测任务活动)', () => {
    const { store, root } = storeWith(['alice'])
    expect(createAccountDirectory({ store, tenantRoot: root }).pinned('alice')).toBe(false)
  })

  it('注入判据后按 realm 生效', () => {
    const { store, root } = storeWith(['alice'])
    const directory = createAccountDirectory({ store, tenantRoot: root, pinned: realm => realm === 'alice' })
    expect(directory.pinned('alice')).toBe(true)
    expect(directory.pinned('bob')).toBe(false)
  })
})

describe('createAccountDirectory 账号白名单与根钳制(A3)', () => {
  /** 模拟存量库里的非规范账号(绕过创建校验,直接写 users 表)。 */
  function insertLegacy(tenantRoot: string, account: string): void {
    const db = new DatabaseSync(join(dirname(tenantRoot), 'users.db'))
    try {
      db.prepare('INSERT INTO users (account, nickname, password_hash, role) VALUES (?, ?, ?, ?)')
        .run(account, account, hashPassword('Passw0rd-2026'), 'user')
    } finally {
      db.close()
    }
  }

  it('存量非法账号(.. / _x / .x / -x)与越界符号链接目录 fail-closed 跳过并只记一次日志,不影响合规账号', () => {
    const { store, root } = storeWith(['alice'])
    mkdirSync(join(root, 'alice'), { recursive: true })
    for (const account of ['..', '_x', '.x', '-x']) {
      insertLegacy(root, account)
      if (account !== '..') mkdirSync(join(root, account), { recursive: true })
    }
    insertLegacy(root, 'evil')
    const outside = join(dirname(root), 'outside-evil')
    mkdirSync(outside, { recursive: true })
    symlinkSync(outside, join(root, 'evil'))

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const directory = createAccountDirectory({ store, tenantRoot: root })
      expect(directory.list().map(item => item.realm)).toEqual(['alice'])
      // 再次枚举不重复刷日志
      expect(directory.list().map(item => item.realm)).toEqual(['alice'])
      const logs = spy.mock.calls.map(args => args.map(String).join(' '))
      for (const account of ['..', '_x', '.x', '-x', 'evil']) {
        const matched = logs.filter(line => line.includes('账号目录跳过非法账号根') && line.includes(JSON.stringify(account)))
        expect(matched, `应记录一次 ${account} 的拒绝日志`).toHaveLength(1)
      }
    } finally {
      spy.mockRestore()
    }
  })
})

describe('M-3 存量非法账号根', () => {
  it('`..` 等非法账号不裸 join:list/ofSession 跳过并只记一次日志', () => {
    const { store, root, dbPath } = storeWith(['alice', 'legacy'], { 's-legacy': 'legacy' })
    mkdirSync(join(root, 'alice'), { recursive: true })
    const db = new DatabaseSync(dbPath)
    try {
      db.prepare('UPDATE users SET account = ? WHERE account = ?').run('..', 'legacy')
    } finally {
      db.close()
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const directory = createAccountDirectory({ store, tenantRoot: root })
      expect(directory.list().map(item => item.realm)).toEqual(['alice'])
      expect(directory.ofSession('s-legacy')).toBeUndefined()
      expect(directory.list().map(item => item.realm)).toEqual(['alice'])
      expect(directory.ofSession('s-legacy')).toBeUndefined()
      // `..` 的裸 join 会解析到租户根父目录(存在但不是账号工作区),不得返回
      expect(directory.list().some(item => item.realm === '..')).toBe(false)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('account=".."'))
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('#262 隔离账号:list/ofSession 跳过隔离账号并只记一次日志', () => {
    const { store, root } = storeWith(['alice', 'isolated'], { 's-isolated': 'isolated' })
    mkdirSync(join(root, 'alice'), { recursive: true })
    mkdirSync(join(root, 'isolated'), { recursive: true })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const directory = createAccountDirectory({
        store, tenantRoot: root, isAccountQuarantined: account => account === 'isolated',
      })
      expect(directory.list().map(item => item.realm)).toEqual(['alice'])
      expect(directory.ofSession('s-isolated')).toBeUndefined()
      expect(directory.list().map(item => item.realm)).toEqual(['alice'])
      expect(directory.ofSession('s-isolated')).toBeUndefined()
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('account="isolated"'))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('reason=quarantined'))
    } finally {
      errorSpy.mockRestore()
    }
  })
})
