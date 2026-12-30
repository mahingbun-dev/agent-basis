/**
 * 多租户分库路由集成测(23 号 M-T1,glue 挂载面):真实 access 库(users.db,
 * users/sessions 表与生产同构)+ routing per-account + accessDbPath 注入
 * (S-6/S-7:身份解析读文件证据,不依赖宿主 provide 面)——
 * 两个会话(agent session id 不同)各经 memory_write 写同名键,断言:
 * 1. 各落各账号库(workspaces/<账号>/.eterna/memory.sqlite3 物理分文件);
 * 2. 全局库零写入(fail-closed 不退回);
 * 3. 无法归属会话 → blocked:'account';
 * 4. 账号路由面('eterna-memory-accounts')在provide 且 principal 账号可取。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ETERNA_MEMORY_SESSION_SERVICE_ID } from '@eterna/memory'
import { defineMemoryPlugin } from '../src/plugins/memory-plugin.ts'
import { makePluginHarness } from './memory-plugin-harness.ts'



describe('memory 插件多租户路由(config.routing per-account)', () => {
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-glue-memory-routing-'))
  })
  afterEach(async () => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** 伪 access 库:两个账号映射(users+sessions 表,与生产 access users.db 同构)。 */
  function seedAccess(): void {
    mkdirSync(join(dir, 'access'), { recursive: true })
    for (const account of ['alice', 'bob']) mkdirSync(join(dir, 'workspaces', account, '.eterna'), { recursive: true })
    const access = new DatabaseSync(join(dir, 'access', 'users.db'))
    access.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, account TEXT); CREATE TABLE sessions (session_id TEXT, owner_id INTEGER)')
    access.prepare('INSERT INTO users VALUES (1, ?)').run('alice')
    access.prepare('INSERT INTO users VALUES (2, ?)').run('bob')
    access.prepare('INSERT INTO sessions VALUES (?, 1)').run('sess-alice')
    access.prepare('INSERT INTO sessions VALUES (?, 2)').run('sess-bob')
    access.close()
  }

  function applyPlugin(harness: ReturnType<typeof makePluginHarness>): () => void {
    const plugin = defineMemoryPlugin({
      notesDir: join(dir, 'NOTES'),
      dbPath: join(dir, 'global.sqlite3'),
      consolidation: { enabled: false },
      routing: {
        mode: 'per-account',
        tenantRoot: join(dir, 'workspaces'),
        accessDbPath: join(dir, 'access', 'users.db'),
      },
    })
    return plugin.apply(harness.fake as unknown as Context)
  }

  function writeTool(harness: ReturnType<typeof makePluginHarness>): ToolDefinition {
    const definition = harness.toolDefs.get('memory_write') as ToolDefinition | undefined
    if (definition === undefined) throw new Error('memory_write 未注册')
    return definition
  }

  function searchTool(harness: ReturnType<typeof makePluginHarness>): ToolDefinition {
    const definition = harness.toolDefs.get('memory_search') as ToolDefinition | undefined
    if (definition === undefined) throw new Error('memory_search 未注册')
    return definition
  }

  function execOf(sessionId: string | undefined): ToolRunContext {
    return {
      name: 'memory_write',
      callId: 'call-routing',
      signal: new AbortController().signal,
      ...(sessionId !== undefined && { agent: { session: { id: sessionId } } }),
    } as unknown as ToolRunContext
  }

  function rowCount(dbFile: string): number {
    if (!existsSync(dbFile)) return -1
    const db = new DatabaseSync(dbFile, { readOnly: true })
    try {
      const row = db.prepare('SELECT COUNT(*) AS c FROM memory_entity').get() as { c: number }
      return row.c
    } finally {
      db.close()
    }
  }

  it('双账号写同名键:各落各账号库;全局库零写入;跨账号检索互不可见', async () => {
    const harness = makePluginHarness()
    seedAccess()
    const dispose = applyPlugin(harness)
    try {
      const write = writeTool(harness)
      await write.execute(
        { subject: 'user', key: 'shared-key', content: 'Alice 的私有偏好', kind: 'semantic', explicit: true },
        execOf('sess-alice'),
      )
      await write.execute(
        { subject: 'user', key: 'shared-key', content: 'Bob 的私有偏好', kind: 'semantic', explicit: true },
        execOf('sess-bob'),
      )
      // 物理分库:每账号库恰 1 行(自己的),全局库不存在(fail-closed 不落)
      expect(rowCount(join(dir, 'workspaces', 'alice', '.eterna', 'memory.sqlite3'))).toBe(1)
      expect(rowCount(join(dir, 'workspaces', 'bob', '.eterna', 'memory.sqlite3'))).toBe(1)
      expect(rowCount(join(dir, 'global.sqlite3'))).toBeLessThanOrEqual(0)
      // 跨账号检索互不可见
      const search = searchTool(harness)
      const aliceView = await search.execute({ query: '私有偏好', scope: 'user' }, execOf('sess-alice'))
      expect(JSON.stringify(aliceView)).toContain('Alice')
      expect(JSON.stringify(aliceView)).not.toContain('Bob')
    } finally {
      dispose()
    }
  })

  it('无法归属会话:写被拒(blocked=account),不落任何库', async () => {
    const harness = makePluginHarness()
    seedAccess()
    const dispose = applyPlugin(harness)
    try {
      const write = writeTool(harness)
      const outcome = await write.execute(
        { subject: 'user', key: 'ghost-key', content: '匿名内容', kind: 'semantic' },
        execOf('sess-unknown'),
      )
      expect(outcome).toMatchObject({ ok: false, blocked: 'account' })
      expect(rowCount(join(dir, 'global.sqlite3'))).toBeLessThanOrEqual(0)
      expect(existsSync(join(dir, 'workspaces', 'alice', '.eterna', 'memory.sqlite3'))).toBe(false)
    } finally {
      dispose()
    }
  })

  it('per-account 身份源缺席(未注册即写):fail-closed 不落全局库', async () => {
    const harness = makePluginHarness()
    // 不 seedAccess:workspaces 目录在,users.db 不存在(新部署先写后注册场景)。
    mkdirSync(join(dir, 'workspaces', 'alice', '.eterna'), { recursive: true })
    const plugin = defineMemoryPlugin({
      notesDir: join(dir, 'NOTES'),
      dbPath: join(dir, 'global.sqlite3'),
      consolidation: { enabled: false },
      routing: {
        mode: 'per-account',
        tenantRoot: join(dir, 'workspaces'),
        accessDbPath: join(dir, 'access', 'users.db'),
      },
    })
    const dispose = plugin.apply(harness.fake as unknown as Context)
    try {
      const write = writeTool(harness)
      const outcome = await write.execute(
        { subject: 'user', key: 'early-key', content: '注册前写入', kind: 'semantic' },
        execOf('sess-alice'),
      )
      expect(outcome).toMatchObject({ ok: false, blocked: 'account' })
      // apply 时 createMemory 已建全局库文件(schema 初始化),写证据看行数=0
      expect(rowCount(join(dir, 'global.sqlite3'))).toBeLessThanOrEqual(0)
      expect(existsSync(join(dir, 'workspaces', 'alice', '.eterna', 'memory.sqlite3'))).toBe(false)
    } finally {
      dispose()
    }
  })

  it('账号目录在场但 .eterna 缺失(新注册用户):懒建 createMemory 前建目录,写入成功', async () => {
    const harness = makePluginHarness()
    seedAccess()
    // 登录只开通根目录(workspaces/<账号>/),.eterna/ 尚未存在(生产 0.1.6 实测炸点)
    rmSync(join(dir, 'workspaces', 'alice', '.eterna'), { recursive: true, force: true })
    const dispose = applyPlugin(harness)
    try {
      const write = writeTool(harness)
      const outcome = await write.execute(
        { subject: 'user', key: 'fresh-user-key', content: '新注册用户偏好', kind: 'semantic', explicit: true },
        execOf('sess-alice'),
      )
      expect(outcome).toMatchObject({ ok: true })
      expect(rowCount(join(dir, 'workspaces', 'alice', '.eterna', 'memory.sqlite3'))).toBe(1)
    } finally {
      dispose()
    }
  })

  it('auto 模式身份源缺席(本地 TUI):回落全局单库,行为与无路由一致', async () => {    const harness = makePluginHarness()
    // 不 seedAccess 且 mode 缺省 auto:users.db 永久缺席 = 单库形态。
    const plugin = defineMemoryPlugin({
      notesDir: join(dir, 'NOTES'),
      dbPath: join(dir, 'global.sqlite3'),
      consolidation: { enabled: false },
      routing: { tenantRoot: join(dir, 'workspaces'), accessDbPath: join(dir, 'access', 'users.db') },
    })
    const dispose = plugin.apply(harness.fake as unknown as Context)
    try {
      const write = writeTool(harness)
      const outcome = await write.execute(
        { subject: 'user', key: 'tui-key', content: '本地单用户偏好', kind: 'semantic', explicit: true },
        execOf('sess-local'),
      )
      expect(outcome).toMatchObject({ ok: true })
      expect(rowCount(join(dir, 'global.sqlite3'))).toBe(1)
      expect(existsSync(join(dir, 'workspaces'))).toBe(false)
    } finally {
      dispose()
    }
  })

  it('账号路由面在provide:principal 账号可取、库路径与 memory 面可用', () => {
    const harness = makePluginHarness()
    seedAccess()
    const dispose = applyPlugin(harness)
    try {
      type AccountsFaceProbe = {
        accountOfUser(id: number): string | undefined
        memoryForAccount(account: string): unknown
        dbPathForAccount(account: string): string | undefined
      }
      const face = harness.service('eterna-memory-accounts') as AccountsFaceProbe | undefined
      expect(face).toBeDefined()
      expect(face?.accountOfUser(1)).toBe('alice')
      expect(face?.dbPathForAccount('alice')).toBe(join(dir, 'workspaces', 'alice', '.eterna', 'memory.sqlite3'))
      expect(face?.memoryForAccount('alice')).not.toBeNull()
    } finally {
      dispose()
    }
  })

  it('存量非法账号(..):账号路由面 fail-closed,写入拒绝且不在 tenantRoot 父目录建 .eterna/NOTES', async () => {
    const harness = makePluginHarness()
    seedAccess()
    const access = new DatabaseSync(join(dir, 'access', 'users.db'))
    try {
      access.prepare('INSERT INTO users VALUES (3, ?)').run('..')
      access.prepare('INSERT INTO sessions VALUES (?, 3)').run('sess-evil')
    } finally {
      access.close()
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const dispose = applyPlugin(harness)
    try {
      type AccountsFaceProbe = {
        accountOfUser(id: number): string | undefined
        memoryForAccount(account: string): unknown
        dbPathForAccount(account: string): string | undefined
      }
      const face = harness.service('eterna-memory-accounts') as AccountsFaceProbe | undefined
      expect(face?.accountOfUser(3)).toBe('..')
      expect(face?.dbPathForAccount('..')).toBeUndefined()
      expect(face?.memoryForAccount('..')).toBeUndefined()
      const outcome = await writeTool(harness).execute(
        { subject: 'user', key: 'evil-key', content: '越界内容', kind: 'semantic', explicit: true },
        execOf('sess-evil'),
      )
      expect(outcome).toMatchObject({ ok: false, blocked: 'account' })
      // tenantRoot=dir/workspaces;.. 的父目录=dir:不得出现 .eterna / NOTES
      expect(existsSync(join(dir, '.eterna'))).toBe(false)
      expect(existsSync(join(dir, 'NOTES'))).toBe(false)
      expect(existsSync(join(dir, 'workspaces', 'alice', '.eterna', 'memory.sqlite3'))).toBe(false)
      expect(errorSpy.mock.calls.some(args => String(args[0]).includes('[eterna-memory] 拒绝非法账号工作区根'))).toBe(true)
    } finally {
      dispose()
      errorSpy.mockRestore()
    }
  })

  it('域注册表按账号分库(23 号 §3.2):会话域解析落账号库、账号间独立、根库不落域', async () => {
    const harness = makePluginHarness()
    seedAccess()
    const plugin = defineMemoryPlugin({
      notesDir: join(dir, 'NOTES'),
      dbPath: join(dir, 'global.sqlite3'),
      consolidation: { enabled: false },
      // 显式 workspace 域:跳过打标直接注册绑定(零 LLM,聚焦分库路由)
      domain: { workspaceName: 'acme-site' },
      routing: {
        mode: 'per-account',
        tenantRoot: join(dir, 'workspaces'),
        accessDbPath: join(dir, 'access', 'users.db'),
      },
    })
    const dispose = plugin.apply(harness.fake as unknown as Context)
    try {
      const userProse = (text: string, seq: number) => ({
        type: 'user/message',
        seq,
        time: 1_793_760_000_000 + seq,
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
      })
      const regRow = (account: string): Record<string, unknown> | undefined => {
        const dbFile = join(dir, 'workspaces', account, '.eterna', 'memory.sqlite3')
        if (!existsSync(dbFile)) return undefined
        const db = new DatabaseSync(dbFile, { readOnly: true })
        try {
          return db.prepare("SELECT domain_key, registered FROM domain_registry WHERE domain_key = 'acme-site'").get()
        } catch {
          return undefined
        } finally {
          db.close()
        }
      }
      harness.emitSession(userProse('任意首条消息', 1), { id: 'sess-alice' })
      harness.emitSession(userProse('任意首条消息', 1), { id: 'sess-bob' })
      await vi.waitFor(() => {
        expect(regRow('alice')?.registered).toBeTypeOf('number')
        expect(regRow('bob')?.registered).toBeTypeOf('number')
      })
      // 根库不落该域(域注册表不跨账号共享)
      const rootDbFile = join(dir, 'global.sqlite3')
      let rootHasDomain = false
      if (existsSync(rootDbFile)) {
        const rootDb = new DatabaseSync(rootDbFile, { readOnly: true })
        try {
          const count = rootDb.prepare("SELECT COUNT(*) AS c FROM domain_registry WHERE domain_key = 'acme-site'").get()?.['c']
          rootHasDomain = typeof count === 'number' && count > 0
        } catch {
          rootHasDomain = false
        } finally {
          rootDb.close()
        }
      }
      expect(rootHasDomain).toBe(false)
      const face = harness.service(ETERNA_MEMORY_SESSION_SERVICE_ID) as {
        sessionDomainView(id: string): { domainKey: string | null; overridden: boolean }
        listRegisteredDomains(id?: string): readonly { domainKey: string; label: string }[]
      }
      expect(face.sessionDomainView('sess-alice')).toEqual({ domainKey: 'acme-site', overridden: false })
      expect(face.listRegisteredDomains('sess-alice').map(item => item.domainKey)).toContain('acme-site')
      expect(face.listRegisteredDomains('sess-bob').map(item => item.domainKey)).toContain('acme-site')
    } finally {
      dispose()
    }
  })
})

describe('memory 插件全新卷目录自建(装载告警回归,eterna-tp-t6 2026-11-18)', () => {
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-glue-memory-fresh-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  // 复现 t6 全新卷形态:库父目录缺席(cwd/.eterna 未建)→ node:sqlite 开库即炸
  // (与知识插件同一条「2 entries did not activate」告警)。修复口径:apply 开库前
  // 自建父目录——本用例不预建任何目录,apply 即视为装载成功。
  it('库父目录缺席:apply 即自建目录并装载工具', () => {
    const harness = makePluginHarness()
    const dbPath = join(dir, 'fresh', '.eterna', 'memory.sqlite3')
    const dispose = defineMemoryPlugin({
      notesDir: join(dir, 'fresh', 'NOTES'),
      dbPath,
      consolidation: { enabled: false },
    }).apply(harness.fake as unknown as Context)
    try {
      // 开库成功即落建表(库文件在场 = 父目录自建 + DatabaseSync 构造通过)
      expect(existsSync(dbPath)).toBe(true)
      expect(harness.toolDefs.has('memory_write')).toBe(true)
    } finally {
      dispose()
    }
  })
})
