// companion 令牌簿（E4 多用户浏览器执行面，2026-11-11；2026-12-02 升级为每设备令牌）。
// 按用户生成/存储 Eterna Companion 扩展的接入令牌。存储形如
//
//   { "version": 2, "users": { "<userId>": {
//       "selected": "<deviceId>",
//       "devices": [ { "id", "name", "token", "createdAt" } ]
//   } } }
//
// 的 JSON（0600，临时文件+rename 原子写）——browser-relay 以 --tokens-file 直读
// 同一文件做 ws/HTTP 凭据校验（relay 对 dsh 零依赖，同卷共享即可）。
//
// 令牌语义：**token=一台浏览器设备**（每台电脑各一条令牌；同令牌二接入被 relay 拒）。
// v1（每用户单条 `{ token, createdAt }`）在首次读取时按「一台设备」兼容呈现，令牌原样
// 保留——升级不会把已在运行的扩展踢下线；首次写入时落成 v2。2026-12-02 之前的单令牌
// 设计使同账号第二台电脑永远抢不到座（先连上的那台占住命名空间），故有此改造。
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 一台浏览器设备的接入令牌。 */
export interface CompanionDevice {
  readonly id: string
  readonly name: string
  readonly token: string
  readonly createdAt: string
}

/** v1 单令牌条目的兼容视图（仅测试与迁移路径使用）。 */
export interface CompanionTokenEntry {
  readonly token: string
  readonly createdAt: string
}

/** 单用户的设备集合。 */
export interface CompanionUserBook {
  /** 当前选定的执行设备 id；devices 为空时为 null。 */
  readonly selected: string | null
  readonly devices: readonly CompanionDevice[]
}

/** 已知归属但一台设备都没有时的 fail-closed 拒绝理由（pre-execute deny 与 dispatch wrap throw 共用，文案一致）。 */
export const COMPANION_TOKEN_MISSING_REASON =
  '[companion] 浏览器执行面尚未添加设备：请在 设置 → 账号 → 浏览器执行面 点「添加这台电脑」生成该设备的令牌并安装扩展（安装指引见令牌卡片链接）'

/** 每用户设备数上限（防御误点/脚本刷；20 台远超真实使用）。 */
export const COMPANION_MAX_DEVICES = 20

interface BookV2 {
  version: 2
  users: Record<string, CompanionUserBook>
}

export function companionTokenPath(dataDir: string): string {
  return join(dataDir, 'companion-tokens.json')
}

function newDeviceId(): string {
  return `dv-${randomBytes(6).toString('hex')}`
}

/**
 * v1 遗留令牌的确定性设备 id（同一令牌每次读出同一个 id）。
 * 用令牌摘要的前 12 个 hex —— 与实际令牌值不可逆关联，且长度/形态与 `dv-` 一致。
 * 注意这是**唯一**允许把令牌派生进 id 的地方：relay 的令牌清单只按值匹配，不解析 id。
 */
function legacyDeviceId(token: string): string {
  return `dv-${createHash('sha256').update(token).digest('hex').slice(0, 12)}`
}

function newToken(): string {
  return `ec-${randomBytes(24).toString('hex')}`
}

function asDevice(value: unknown): CompanionDevice | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const v = value as { id?: unknown; name?: unknown; token?: unknown; createdAt?: unknown }
  if (typeof v.token !== 'string' || v.token === '') return undefined
  return {
    id: typeof v.id === 'string' && v.id !== '' ? v.id : newDeviceId(),
    name: typeof v.name === 'string' && v.name !== '' ? v.name : '未命名设备',
    token: v.token,
    createdAt: typeof v.createdAt === 'string' ? v.createdAt : '',
  }
}

/** 令牌簿读取失败的可区分原因（m-4：吊销不能把「损坏/IO 失败」与「无令牌」混为一谈）。 */
export type CompanionTokenBookProblem = 'corrupt' | 'io-error'

/** 令牌簿损坏或读写失败（仅吊销等安全写路径抛出；查看类读取仍容错返回空簿）。 */
export class CompanionTokenBookError extends Error {
  readonly kind: CompanionTokenBookProblem
  constructor(kind: CompanionTokenBookProblem, message: string) {
    super(message)
    this.name = 'CompanionTokenBookError'
    this.kind = kind
  }
}

type BookReadState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'ok'; readonly book: BookV2 }
  | { readonly kind: 'corrupt'; readonly reason: string }
  | { readonly kind: 'io-error'; readonly message: string }

/** 解析 v1/v2 令牌簿；顶层结构不合法返回 undefined（不把 `users` 对象误当 v1 用户）。 */
function parseBook(raw: unknown): BookV2 | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>

  // v2
  if (obj['version'] === 2) {
    const usersRaw = obj['users']
    if (usersRaw === null || typeof usersRaw !== 'object' || Array.isArray(usersRaw)) return undefined
    const users: Record<string, CompanionUserBook> = {}
    for (const [key, value] of Object.entries(usersRaw as Record<string, unknown>)) {
      if (value === null || typeof value !== 'object') continue
      const entry = value as { selected?: unknown; devices?: unknown }
      const devices: CompanionDevice[] = []
      if (Array.isArray(entry.devices)) {
        for (const item of entry.devices) {
          const device = asDevice(item)
          if (device !== undefined) devices.push(device)
        }
      }
      if (devices.length === 0) continue
      const lastDevice = devices[devices.length - 1]
      if (lastDevice === undefined) continue
      const selected = typeof entry.selected === 'string' && devices.some(d => d.id === entry.selected)
        ? entry.selected
        : lastDevice.id
      users[key] = { selected, devices }
    }
    return { version: 2, users }
  }

  // v1（无 version 字段，或未来未知版本按 v1 形状尽力解析）
  // 设备 id 必须**确定性派生**（旧 id 来自令牌摘要）：每次读都重新 randomBytes 的话，
  // 设置卡拿到的 id 与下一次 select/remove 时重读算出的 id 不一致 → 恒 404。
  const users: Record<string, CompanionUserBook> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'version' || key === 'users' || value === null || typeof value !== 'object') continue
    const entry = value as { token?: unknown; createdAt?: unknown }
    if (typeof entry.token !== 'string' || entry.token === '') continue
    const device: CompanionDevice = {
      id: legacyDeviceId(entry.token),
      name: '未命名设备',
      token: entry.token,
      createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : '',
    }
    users[key] = { selected: device.id, devices: [device] }
  }
  return { version: 2, users }
}

function readBookState(path: string): BookReadState {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'io-error', message: error instanceof Error ? error.message : String(error) }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    // 不回填解析器原始错误文案（可能夹带文件内容/令牌片段）。
    return { kind: 'corrupt', reason: 'JSON 解析失败' }
  }
  const book = parseBook(raw)
  if (book === undefined) return { kind: 'corrupt', reason: '顶层结构不是合法的 v1/v2 令牌簿' }
  return { kind: 'ok', book }
}

/**
 * 读整本（查看类路径：损坏/缺失/IO 失败 = 空本，绝不抛——access 的展示与工具路由靠它容错）。
 * 吊销走 readBookState 严格区分「不存在 / 损坏 / IO 失败」（m-4），绝不把失败当无令牌。
 */
function readBook(path: string): BookV2 {
  const state = readBookState(path)
  return state.kind === 'ok' ? state.book : { version: 2, users: {} }
}

function writeBook(path: string, book: BookV2): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify(book, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

/** 读取-修改-写回（单进程内串行；跨进程并发由 relay 侧每次重读容错）。 */
function mutate(
  dataDir: string,
  userId: number,
  fn: (current: CompanionUserBook | undefined) => CompanionUserBook | undefined,
): CompanionUserBook | undefined {
  const path = companionTokenPath(dataDir)
  const book = readBook(path)
  const key = String(userId)
  const next = fn(book.users[key])
  // 用展开重建而非 delete（oxlint no-dynamic-delete；设备簿条目量小，开销可忽略）
  const { [key]: _removed, ...rest } = book.users
  book.users = next === undefined ? rest : { ...rest, [key]: next }
  writeBook(path, book)
  return next
}

/**
 * 吊销某用户的全部浏览器设备令牌（C1：删除用户时调用；relay 每次校验重读本文件，
 * 令牌即刻失效）。用户无令牌或簿文件不存在时不写盘、返回 false。
 *
 * m-4：令牌簿损坏/读取失败/写回失败时抛 CompanionTokenBookError（kind: corrupt | io-error），
 * 与「无令牌」明确区分——调用方（删除路由）不得把吊销失败当干净成功。
 */
export function revokeCompanionTokensOfUser(dataDir: string, userId: number): boolean {
  const path = companionTokenPath(dataDir)
  const state = readBookState(path)
  if (state.kind === 'missing') return false
  if (state.kind === 'corrupt') {
    throw new CompanionTokenBookError('corrupt', `companion 令牌簿损坏，无法吊销用户 ${userId} 的令牌：${state.reason}（${path}）`)
  }
  if (state.kind === 'io-error') {
    throw new CompanionTokenBookError('io-error', `companion 令牌簿读取失败，无法吊销用户 ${userId} 的令牌：${state.message}（${path}）`)
  }
  const key = String(userId)
  if (state.book.users[key] === undefined) return false
  const { [key]: _removed, ...rest } = state.book.users
  try {
    writeBook(path, { version: 2, users: rest })
  } catch (error) {
    throw new CompanionTokenBookError(
      'io-error',
      `companion 令牌簿写回失败，用户 ${userId} 的令牌未吊销：${error instanceof Error ? error.message : String(error)}（${path}）`,
    )
  }
  return true
}

/** 某用户的全部设备（v1 兼容呈现为单台设备）。 */
export function companionDevicesOf(dataDir: string, userId: number): readonly CompanionDevice[] {
  return readBook(companionTokenPath(dataDir)).users[String(userId)]?.devices ?? []
}

/** 某用户当前选定的执行设备；未添加设备返回 undefined。 */
export function selectedCompanionDevice(dataDir: string, userId: number): CompanionDevice | undefined {
  const entry = readBook(companionTokenPath(dataDir)).users[String(userId)]
  if (entry === undefined) return undefined
  return entry.devices.find(d => d.id === entry.selected) ?? entry.devices[0]
}

/** 该用户当前执行设备的令牌（工具注入用）；未添加设备返回 undefined。 */
export function companionTokenOf(dataDir: string, userId: number): CompanionTokenEntry | undefined {
  const device = selectedCompanionDevice(dataDir, userId)
  return device === undefined ? undefined : { token: device.token, createdAt: device.createdAt }
}

/** 同名设备自动追加序号（「macOS（这台电脑）」→「macOS（这台电脑）2」），保证列表可辨认。 */
function uniqueDeviceName(existing: readonly CompanionDevice[], wanted: string): string {
  const base = wanted.trim() === '' ? '未命名设备' : wanted.trim()
  const taken = new Set(existing.map(d => d.name))
  if (!taken.has(base)) return base
  for (let i = 2; i <= existing.length + 2; i += 1) {
    const candidate = `${base} ${String(i)}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base} ${String(existing.length + 1)}`
}

/** 添加一台设备并设为当前执行设备；超上限返回 undefined（调用方回 409/400）。 */
export function createCompanionDevice(dataDir: string, userId: number, name: string): CompanionDevice | undefined {
  let created: CompanionDevice | undefined
  mutate(dataDir, userId, (current) => {
    const devices = current?.devices ?? []
    if (devices.length >= COMPANION_MAX_DEVICES) return current
    const device: CompanionDevice = {
      id: newDeviceId(),
      name: uniqueDeviceName(devices, name),
      token: newToken(),
      createdAt: new Date().toISOString(),
    }
    created = device
    return { selected: device.id, devices: [...devices, device] }
  })
  return created
}

/** 切换当前执行设备；设备不存在返回 false。 */
export function selectCompanionDevice(dataDir: string, userId: number, deviceId: string): boolean {
  let ok = false
  mutate(dataDir, userId, (current) => {
    if (current === undefined || !current.devices.some(d => d.id === deviceId)) return current
    ok = true
    return { selected: deviceId, devices: current.devices }
  })
  return ok
}

/** 移除设备（令牌即刻失效，relay 每次校验重读清单）；删掉选中项时改选最后一台。 */
export function removeCompanionDevice(dataDir: string, userId: number, deviceId: string): boolean {
  let ok = false
  mutate(dataDir, userId, (current) => {
    if (current === undefined || !current.devices.some(d => d.id === deviceId)) return current
    ok = true
    const devices = current.devices.filter(d => d.id !== deviceId)
    if (devices.length === 0) return undefined
    const lastDevice = devices[devices.length - 1]
    const selected = current.selected === deviceId && lastDevice !== undefined ? lastDevice.id : current.selected
    return { selected, devices }
  })
  return ok
}

/** 轮换某设备的令牌（旧值即刻失效）；设备不存在返回 undefined。 */
export function rotateCompanionDeviceToken(dataDir: string, userId: number, deviceId: string): CompanionDevice | undefined {
  let rotated: CompanionDevice | undefined
  mutate(dataDir, userId, (current) => {
    if (current === undefined) return current
    const devices = current.devices.map((device) => {
      if (device.id !== deviceId) return device
      rotated = { ...device, token: newToken(), createdAt: new Date().toISOString() }
      return rotated
    })
    if (rotated === undefined) return current
    return { selected: current.selected, devices }
  })
  return rotated
}

/**
 * 兼容旧语义入口（`POST /access/api/companion/reset`）：无设备时创建一台并选中，
 * 已有设备时轮换**当前选中**设备的令牌。返回被创建/轮换的设备。
 */
export function resetCompanionToken(dataDir: string, userId: number, name = '未命名设备'): CompanionDevice {
  const selected = selectedCompanionDevice(dataDir, userId)
  if (selected === undefined) {
    const created = createCompanionDevice(dataDir, userId, name)
    if (created === undefined) throw new Error('设备数已达上限，无法创建')
    return created
  }
  const rotated = rotateCompanionDeviceToken(dataDir, userId, selected.id)
  if (rotated === undefined) throw new Error('设备已不存在')
  return rotated
}

/** 指引页地址：公网 ws 地址（ETERNA_RELAY_PUBLIC_URL）→ https 指引页；缺省本机端口。 */
export function companionGuideUrl(relayPublicWsUrl?: string, relayPort = 9310): string {
  const fallback = `http://127.0.0.1:${String(relayPort)}/companion/guide`
  if (relayPublicWsUrl === undefined || relayPublicWsUrl === '') return fallback
  const m = /^(wss|ws):\/\/([^/?#]+)(\/.*)?$/.exec(relayPublicWsUrl)
  if (m === null) return fallback
  const scheme = m[1] === 'wss' ? 'https' : 'http'
  const prefix = (m[3] ?? '').replace(/\/extension\/?$/, '')
  return `${scheme}://${m[2]}${prefix}/companion/guide`
}
