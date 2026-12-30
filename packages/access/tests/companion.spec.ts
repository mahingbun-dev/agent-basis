// companion 设备令牌簿与端点测试（2026-12-02 每设备令牌）：v1 兼容迁移、多设备 CRUD、
// 选中语义、文件落盘（0600+原子结构）、guideUrl 推导、未登录拒绝、审计不落令牌值。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AccessAuditEvent } from '../src/audit.ts'
import {
  COMPANION_MAX_DEVICES, CompanionTokenBookError, companionDevicesOf, companionGuideUrl, companionTokenOf,
  companionTokenPath, createCompanionDevice, removeCompanionDevice, resetCompanionToken,
  revokeCompanionTokensOfUser, rotateCompanionDeviceToken, selectCompanionDevice, selectedCompanionDevice,
} from '../src/companion.ts'
import type { AccessReply, AccessRequest } from '../src/http.ts'
import { SessionService } from '../src/session.ts'
import { SlidingWindow } from '../src/ratelimit.ts'
import { handleAccessRequest, type AccessDeps } from '../src/routes.ts'
import { UserStore } from '../src/store.ts'

describe('companion 设备令牌簿', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-access-companion-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('guideUrl 推导：wss 公网 → https 指引页；ws 前缀保留；缺省本机', () => {
    expect(companionGuideUrl('wss://eternity-electricity.cn:9310/extension')).toBe('https://eternity-electricity.cn:9310/companion/guide')
    expect(companionGuideUrl('wss://host/team/relay/extension')).toBe('https://host/team/relay/companion/guide')
    expect(companionGuideUrl('ws://127.0.0.1:9310/extension')).toBe('http://127.0.0.1:9310/companion/guide')
    expect(companionGuideUrl(undefined)).toBe('http://127.0.0.1:9310/companion/guide')
    expect(companionGuideUrl('not-a-url')).toBe('http://127.0.0.1:9310/companion/guide')
  })

  it('v1 旧文件兼容：单条令牌视为一台设备且令牌原样保留（升级不踢在线扩展）', () => {
    const path = companionTokenPath(dir)
    writeFileSync(path, JSON.stringify({ '7': { token: 'ec-legacy-7', createdAt: '2026-11-11T00:00:00Z' } }))

    const devices = companionDevicesOf(dir, 7)
    expect(devices).toHaveLength(1)
    expect(devices[0]!.token).toBe('ec-legacy-7')
    expect(devices[0]!.createdAt).toBe('2026-11-11T00:00:00Z')
    expect(selectedCompanionDevice(dir, 7)?.token).toBe('ec-legacy-7')
    expect(companionTokenOf(dir, 7)?.token).toBe('ec-legacy-7')
    expect(companionDevicesOf(dir, 8)).toEqual([])
  })

  it('v1 设备 id 跨读取稳定（否则设置卡拿到的 id 与 select/remove 重读的 id 不一致→恒 404）', () => {
    writeFileSync(companionTokenPath(dir), JSON.stringify({ '7': { token: 'ec-legacy-7', createdAt: '' } }))
    const first = companionDevicesOf(dir, 7)[0]!.id
    const second = companionDevicesOf(dir, 7)[0]!.id
    expect(first).toBe(second)
    // 稳定 id 可用作 select/remove 的入参
    expect(selectCompanionDevice(dir, 7, first)).toBe(true)
    expect(removeCompanionDevice(dir, 7, first)).toBe(true)
  })

  it('同账号多设备：令牌互不相同、各自独立，最新添加的自动成为执行设备', () => {
    const a = createCompanionDevice(dir, 7, 'macOS（这台电脑）')
    const b = createCompanionDevice(dir, 7, 'Windows（公司）')
    expect(a).toBeDefined()
    expect(b).toBeDefined()
    expect(a!.token).not.toBe(b!.token)
    expect(a!.id).not.toBe(b!.id)

    const devices = companionDevicesOf(dir, 7)
    expect(devices).toHaveLength(2)
    expect(devices.map(d => d.name)).toEqual(['macOS（这台电脑）', 'Windows（公司）'])
    expect(selectedCompanionDevice(dir, 7)?.id).toBe(b!.id)

    // 切回第一台
    expect(selectCompanionDevice(dir, 7, a!.id)).toBe(true)
    expect(companionTokenOf(dir, 7)?.token).toBe(a!.token)
    // 不存在的设备切不过去
    expect(selectCompanionDevice(dir, 7, 'dv-not-exist')).toBe(false)
    expect(companionTokenOf(dir, 7)?.token).toBe(a!.token)
  })

  it('移除设备：令牌随即失效；移除选中项自动改选最后一台', () => {
    const a = createCompanionDevice(dir, 7, 'A')
    const b = createCompanionDevice(dir, 7, 'B')
    expect(selectedCompanionDevice(dir, 7)?.id).toBe(b!.id)

    expect(removeCompanionDevice(dir, 7, b!.id)).toBe(true)
    expect(companionDevicesOf(dir, 7).map(d => d.id)).toEqual([a!.id])
    expect(selectedCompanionDevice(dir, 7)?.id).toBe(a!.id)

    expect(removeCompanionDevice(dir, 7, a!.id)).toBe(true)
    expect(companionDevicesOf(dir, 7)).toEqual([])
    expect(companionTokenOf(dir, 7)).toBeUndefined()
    // 重复移除同一台返回 false
    expect(removeCompanionDevice(dir, 7, a!.id)).toBe(false)
  })

  it('轮换单台令牌：只换目标设备，其它设备与选中状态不动', () => {
    const a = createCompanionDevice(dir, 7, 'A')
    const b = createCompanionDevice(dir, 7, 'B')
    selectCompanionDevice(dir, 7, a!.id)

    const rotated = rotateCompanionDeviceToken(dir, 7, b!.id)
    expect(rotated?.id).toBe(b!.id)
    expect(rotated!.token).not.toBe(b!.token)
    expect(companionDevicesOf(dir, 7).find(d => d.id === a!.id)?.token).toBe(a!.token)
    expect(selectedCompanionDevice(dir, 7)?.id).toBe(a!.id)
    expect(rotateCompanionDeviceToken(dir, 7, 'dv-not-exist')).toBeUndefined()
  })

  it('设备数上限：第 21 台拒绝创建', () => {
    for (let i = 0; i < COMPANION_MAX_DEVICES; i += 1) {
      expect(createCompanionDevice(dir, 7, `设备${String(i)}`)).toBeDefined()
    }
    expect(createCompanionDevice(dir, 7, '超限')).toBeUndefined()
    expect(companionDevicesOf(dir, 7)).toHaveLength(COMPANION_MAX_DEVICES)
  })

  it('同名设备自动追加序号（列表必须可辨认——这是每设备令牌的核心诉求）', () => {
    const a = createCompanionDevice(dir, 7, 'macOS（这台电脑）')
    const b = createCompanionDevice(dir, 7, 'macOS（这台电脑）')
    const c = createCompanionDevice(dir, 7, 'macOS（这台电脑）')
    expect(a!.name).toBe('macOS（这台电脑）')
    expect(b!.name).toBe('macOS（这台电脑） 2')
    expect(c!.name).toBe('macOS（这台电脑） 3')
    expect(new Set([a!.name, b!.name, c!.name]).size).toBe(3)
  })

  it('空名回落「未命名设备」，重复空名也各自加序号', () => {
    const a = createCompanionDevice(dir, 7, '   ')
    const b = createCompanionDevice(dir, 7, '')
    expect(a!.name).toBe('未命名设备')
    expect(b!.name).toBe('未命名设备 2')
  })

  it('落盘为 v2 结构且 0600；relay 需要的 devices[].token 全在', () => {
    const a = createCompanionDevice(dir, 7, 'A')
    const path = companionTokenPath(dir)
    expect(existsSync(path)).toBe(true)
    expect((statSync(path).mode & 0o777).toString(8)).toBe('600')
    const raw = JSON.parse(readFileSync(path, 'utf8')) as {
      version: number
      users: Record<string, { selected: string; devices: Array<{ id: string; token: string }> }>
    }
    expect(raw.version).toBe(2)
    expect(raw.users['7']?.selected).toBe(a!.id)
    expect(raw.users['7']?.devices.map(d => d.token)).toEqual([a!.token])
  })

  it('兼容入口 reset：无设备时创建，有设备时只轮换选中项', () => {
    const first = resetCompanionToken(dir, 7, 'A')
    expect(companionDevicesOf(dir, 7)).toHaveLength(1)

    const second = resetCompanionToken(dir, 7, 'B')
    expect(second.id).toBe(first.id)
    expect(second.token).not.toBe(first.token)
    expect(companionDevicesOf(dir, 7)).toHaveLength(1)
  })
})

describe('companion 端点', () => {
  let dir: string
  let store: UserStore
  let deps: AccessDeps
  let auditEvents: AccessAuditEvent[]
  let adminCookie: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eterna-access-companion-routes-'))
    store = new UserStore(join(dir, 'users.db'))
    auditEvents = []
    deps = {
      store,
      session: new SessionService(Buffer.from('test-secret-test-secret-test-s')),
      loginWindow: new SlidingWindow(5, 60_000),
      globalWindow: new SlidingWindow(30, 60_000),
      audit: event => auditEvents.push(event),
      bridgeHome: () => 'http://app.local/?token=bridge-token',
      dataDir: dir,
      provisionWorkspace: async () => {},
      relayPublicWsUrl: 'wss://eternity-electricity.cn:9310/extension',
    }
    store.createUserWithSuffix({ account: 'Mr.Ma', password: 'Test-only-pass-9', role: 'admin' })
    const loginReply = handleAccessRequest(deps, req({
      pathname: '/login', method: 'POST', contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ account: 'Mr.Ma', password: 'Test-only-pass-9' })),
    }))
    adminCookie = cookieOf(loginReply)!
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function req(overrides: Partial<AccessRequest>): AccessRequest {
    return {
      method: 'GET', pathname: '/', cookie: undefined, origin: undefined,
      host: 'localhost:3210', xff: undefined, contentType: undefined, body: undefined, ...overrides,
    }
  }

  function cookieOf(reply: AccessReply): string | undefined {
    const found = reply.headers.find(([name]) => name === 'set-cookie')
    return found === undefined ? undefined : found[1]
  }

  function bodyOf(reply: AccessReply): Record<string, unknown> {
    expect(typeof reply.body).toBe('string')
    return JSON.parse(reply.body as string) as Record<string, unknown>
  }

  function postJson(pathname: string, body: unknown): AccessReply {
    return handleAccessRequest(deps, req({
      pathname, method: 'POST', cookie: adminCookie,
      origin: 'http://localhost:3210', contentType: 'application/json',
      body: Buffer.from(JSON.stringify(body)),
    }))
  }

  it('未登录 → 401（视图与全部设备端点）', () => {
    expect(handleAccessRequest(deps, req({ pathname: '/access/api/companion' })).status).toBe(401)
    for (const pathname of [
      '/access/api/companion/reset',
      '/access/api/companion/devices',
      '/access/api/companion/devices/select',
      '/access/api/companion/devices/remove',
      '/access/api/companion/devices/rotate',
    ]) {
      expect(handleAccessRequest(deps, req({ pathname, method: 'POST' })).status).toBe(401)
    }
  })

  it('视图初始 devices=[] 且 token=null；guideUrl 按公网推导', () => {
    const before = bodyOf(handleAccessRequest(deps, req({ pathname: '/access/api/companion', cookie: adminCookie })))
    expect(before.token).toBeNull()
    expect(before.devices).toEqual([])
    expect(before.guideUrl).toBe('https://eternity-electricity.cn:9310/companion/guide')
  })

  it('添加两台设备：视图逐台带令牌与 selected 标记；顶层 token=选中设备', () => {
    const first = postJson('/access/api/companion/devices', { name: 'macOS（这台电脑）' })
    expect(first.status).toBe(200)
    const firstBody = bodyOf(first) as { device: { id: string; token: string } }
    expect(firstBody.device.token.startsWith('ec-')).toBe(true)

    const second = postJson('/access/api/companion/devices', { name: 'Windows（公司）' })
    const secondBody = bodyOf(second) as { device: { id: string; token: string } }
    expect(secondBody.device.token).not.toBe(firstBody.device.token)

    const view = bodyOf(handleAccessRequest(deps, req({ pathname: '/access/api/companion', cookie: adminCookie }))) as {
      token: string
      devices: Array<{ id: string; name: string; token: string; selected: boolean }>
    }
    expect(view.devices).toHaveLength(2)
    expect(view.devices.map(d => d.name)).toEqual(['macOS（这台电脑）', 'Windows（公司）'])
    // 最新添加的自动成为执行设备
    expect(view.token).toBe(secondBody.device.token)
    expect(view.devices.filter(d => d.selected).map(d => d.id)).toEqual([secondBody.device.id])
    expect(view.devices[0]!.token).toBe(firstBody.device.token)
  })

  it('切换执行设备 → 顶层 token 跟随；不存在 404；缺 deviceId 400', () => {
    const a = (bodyOf(postJson('/access/api/companion/devices', { name: 'A' })) as { device: { id: string; token: string } }).device
    postJson('/access/api/companion/devices', { name: 'B' })

    expect(postJson('/access/api/companion/devices/select', { deviceId: a.id }).status).toBe(200)
    const view = bodyOf(handleAccessRequest(deps, req({ pathname: '/access/api/companion', cookie: adminCookie }))) as { token: string }
    expect(view.token).toBe(a.token)

    expect(postJson('/access/api/companion/devices/select', { deviceId: 'dv-nope' }).status).toBe(404)
    expect(postJson('/access/api/companion/devices/select', {}).status).toBe(400)
  })

  it('移除设备 → 从视图消失；重复移除 404', () => {
    const a = (bodyOf(postJson('/access/api/companion/devices', { name: 'A' })) as { device: { id: string } }).device
    expect(postJson('/access/api/companion/devices/remove', { deviceId: a.id }).status).toBe(200)
    const view = bodyOf(handleAccessRequest(deps, req({ pathname: '/access/api/companion', cookie: adminCookie }))) as { devices: unknown[] }
    expect(view.devices).toEqual([])
    expect(postJson('/access/api/companion/devices/remove', { deviceId: a.id }).status).toBe(404)
  })

  it('轮换单台令牌 → 该设备令牌变、其余不变', () => {
    const a = (bodyOf(postJson('/access/api/companion/devices', { name: 'A' })) as { device: { id: string; token: string } }).device
    const b = (bodyOf(postJson('/access/api/companion/devices', { name: 'B' })) as { device: { id: string; token: string } }).device

    const rotated = bodyOf(postJson('/access/api/companion/devices/rotate', { deviceId: b.id })) as { device: { token: string } }
    expect(rotated.device.token).not.toBe(b.token)

    const view = bodyOf(handleAccessRequest(deps, req({ pathname: '/access/api/companion', cookie: adminCookie }))) as {
      devices: Array<{ id: string; token: string }>
    }
    expect(view.devices.find(d => d.id === a.id)?.token).toBe(a.token)
    expect(view.devices.find(d => d.id === b.id)?.token).toBe(rotated.device.token)
  })

  it('兼容 reset 端点：首次创建设备并回令牌', () => {
    const resetReply = postJson('/access/api/companion/reset', {})
    expect(resetReply.status).toBe(200)
    const reset = bodyOf(resetReply) as { token: string }
    expect(reset.token.startsWith('ec-')).toBe(true)
    const after = bodyOf(handleAccessRequest(deps, req({ pathname: '/access/api/companion', cookie: adminCookie }))) as { token: string }
    expect(after.token).toBe(reset.token)
  })

  it('审计记录动作与设备 id，但绝不落令牌值', () => {
    const created = (bodyOf(postJson('/access/api/companion/devices', { name: 'A' })) as { device: { id: string; token: string } }).device
    postJson('/access/api/companion/devices/select', { deviceId: created.id })
    postJson('/access/api/companion/devices/rotate', { deviceId: created.id })
    const rotatedView = bodyOf(handleAccessRequest(deps, req({ pathname: '/access/api/companion', cookie: adminCookie }))) as {
      devices: Array<{ id: string; token: string }>
    }
    const currentToken = rotatedView.devices[0]!.token

    const events = auditEvents.filter(e => e.kind === 'access.companion.device' || e.kind === 'access.companion.token')
    expect(events.length).toBeGreaterThanOrEqual(3)
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain(created.token)
    expect(serialized).not.toContain(currentToken)
    // 设备 id 允许留痕（排障用）
    expect(serialized).toContain(created.id)
  })
})

describe('C1:删除用户吊销 companion 设备令牌', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'eterna-access-companion-revoke-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('revokeCompanionTokensOfUser 移除该用户全部设备,其他用户令牌与设备不受影响;重复调用返回 false', async () => {
    const { revokeCompanionTokensOfUser } = await import('../src/companion.ts')
    expect(revokeCompanionTokensOfUser(dir, 1)).toBe(false)
    const a1 = createCompanionDevice(dir, 1, 'A1')
    const a2 = createCompanionDevice(dir, 1, 'A2')
    const b1 = createCompanionDevice(dir, 2, 'B1')
    expect(a1).toBeDefined()
    expect(a2).toBeDefined()
    expect(b1).toBeDefined()

    expect(revokeCompanionTokensOfUser(dir, 1)).toBe(true)
    expect(companionDevicesOf(dir, 1)).toEqual([])
    expect(companionTokenOf(dir, 1)).toBeUndefined()
    expect(companionDevicesOf(dir, 2).map(d => d.token)).toEqual([b1!.token])
    expect(revokeCompanionTokensOfUser(dir, 1)).toBe(false)
    // 用户可随后重新添加设备(新令牌)
    const again = createCompanionDevice(dir, 1, 'A3')
    expect(again).toBeDefined()
    expect(again!.token).not.toBe(a1!.token)
  })

  it('m-4:令牌簿损坏(非法 JSON/顶层非对象)时 revoke 抛 CompanionTokenBookError(corrupt) 而非静默 false;查看路径仍容错', () => {
    const path = companionTokenPath(dir)
    const a1 = createCompanionDevice(dir, 1, 'A1')!
    const b1 = createCompanionDevice(dir, 2, 'B1')!
    const originalText = readFileSync(path, 'utf8')

    writeFileSync(path, '{ not json')
    expect(() => revokeCompanionTokensOfUser(dir, 1)).toThrow(CompanionTokenBookError)
    try {
      revokeCompanionTokensOfUser(dir, 1)
    } catch (error) {
      expect((error as CompanionTokenBookError).kind).toBe('corrupt')
      // 错误信息不夹带令牌值,且损坏文件未被覆盖
      expect((error as Error).message).not.toContain(a1.token)
      expect((error as Error).message).not.toContain(b1.token)
    }
    expect(readFileSync(path, 'utf8')).toBe('{ not json')
    // 查看类读取仍容错返回空簿(不阻断设置页加载)
    expect(companionDevicesOf(dir, 1)).toEqual([])

    writeFileSync(path, JSON.stringify(['not', 'a', 'book']))
    expect(() => revokeCompanionTokensOfUser(dir, 1)).toThrow(
      expect.objectContaining({ name: 'CompanionTokenBookError', kind: 'corrupt' }),
    )
    writeFileSync(path, JSON.stringify({ version: 2, users: 'oops' }))
    expect(() => revokeCompanionTokensOfUser(dir, 1)).toThrow(
      expect.objectContaining({ name: 'CompanionTokenBookError', kind: 'corrupt' }),
    )

    // 恢复合法簿:原两用户令牌仍在(损坏期间未被覆盖/半写)
    writeFileSync(path, originalText)
    expect(companionDevicesOf(dir, 1).map(d => d.token)).toEqual([a1.token])
    expect(companionDevicesOf(dir, 2).map(d => d.token)).toEqual([b1.token])
  })

  it('m-4:令牌簿写回失败时 revoke 抛 CompanionTokenBookError(io-error) 且原文件未被改坏', () => {
    const path = companionTokenPath(dir)
    const a1 = createCompanionDevice(dir, 1, 'A1')!
    const before = readFileSync(path, 'utf8')
    // 目录只读 → writeBook 写临时文件失败(非 ENOENT)
    chmodSync(dir, 0o555)
    try {
      if (process.getuid?.() !== 0) {
        expect(() => revokeCompanionTokensOfUser(dir, 1)).toThrow(
          expect.objectContaining({ name: 'CompanionTokenBookError', kind: 'io-error' }),
        )
        expect(readFileSync(path, 'utf8')).toBe(before)
        expect(companionDevicesOf(dir, 1).map(d => d.token)).toEqual([a1.token])
      }
    } finally {
      chmodSync(dir, 0o755)
    }
    // 权限恢复后可正常吊销
    expect(revokeCompanionTokensOfUser(dir, 1)).toBe(true)
    expect(companionDevicesOf(dir, 1)).toEqual([])
  })

  it('m-4:令牌簿不可读(路径是目录 → EISDIR)时 revoke 抛 CompanionTokenBookError(io-error)', () => {
    const path = companionTokenPath(dir)
    // 让 companion-tokens.json 成为目录 → readFileSync 抛 EISDIR(非 ENOENT)
    mkdirSync(path)
    expect(() => revokeCompanionTokensOfUser(dir, 1)).toThrow(
      expect.objectContaining({ name: 'CompanionTokenBookError', kind: 'io-error' }),
    )
  })
})
