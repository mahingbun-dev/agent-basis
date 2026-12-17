/**
 * 账号级协作设置(设置分区写面的**唯一**可改集合)。
 *
 * ## 为什么只有三项
 * 这四个配置项里,`enabled`(总开关)与 `allowSubToForeignMain`(子→外部主)是
 * **授权边界**,只能由部署者在 profile/config 定;设置弹窗若能改,等于让任何
 * 用户重写「谁能给谁发消息」——与 authorize.ts 的单点判定意图直接冲突。
 * 剩下三项是**噪音控制**(默认投递档 / 声明过期 / 消息过期),调错了最多是打扰
 * 自己或漏看己方消息,不越权,所以开放给用户。
 *
 * `overlapThreshold` / `topicWeight` 也不开放:它们同时影响**给别人**的告警,
 * 一个人把阈值调低会让整个团队的告警泛滥(告警泛滥 → 一律无视,比不告警更糟)。
 *
 * `messageSource`(legacy|official-prefix)也不开放:它决定消息正文协议形态,
 * 属部署级开关(且环境变量可覆盖),用户覆盖会让同一宿主内协议口径分裂。
 */
import type { DeliveryMode, PresenceConfig } from './types.ts'
import { KV, type PresenceStore } from './store/store.ts'

/** 用户可改的三项(全部可选;缺省=沿用部署基线)。 */
export interface UserSettings {
  readonly defaultMode?: DeliveryMode
  readonly claimTtlMs?: number
  readonly messageTtlMs?: number
}

/** 写面入参:与 UserSettings 同形,但允许显式 null 表示「恢复部署默认」。 */
export type UserSettingsPatch = {
  readonly [K in keyof UserSettings]?: UserSettings[K] | null
}

const MODES: readonly DeliveryMode[] = ['queue', 'steer', 'inject']

/** TTL 钳制:部署值的 [0.5×, 2×] 区间,且不低于 60 秒。 */
const TTL_MIN_FLOOR_MS = 60_000

/** 读账号覆盖配置(库里的 JSON 损坏 → 视为无覆盖,fail-safe)。 */
export function readUserSettings(store: PresenceStore): UserSettings {
  const raw = store.readKV(KV.settings)
  if (raw === undefined || raw === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const candidate = parsed as Record<string, unknown>
    const out: { defaultMode?: DeliveryMode; claimTtlMs?: number; messageTtlMs?: number } = {}
    if (typeof candidate.defaultMode === 'string' && (MODES as readonly string[]).includes(candidate.defaultMode)) {
      out.defaultMode = candidate.defaultMode as DeliveryMode
    }
    for (const key of ['claimTtlMs', 'messageTtlMs'] as const) {
      const value = candidate[key]
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

/** 入参清洗:只保留三项合法字段;非法值丢弃(不报错、不生效)。 */
export function normalizeSettingsPatch(patch: UserSettingsPatch): UserSettingsPatch {
  const out: { defaultMode?: DeliveryMode | null; claimTtlMs?: number | null; messageTtlMs?: number | null } = {}
  const mode = patch.defaultMode
  if (mode === null) out.defaultMode = null
  else if (typeof mode === 'string' && (MODES as readonly string[]).includes(mode)) out.defaultMode = mode
  for (const key of ['claimTtlMs', 'messageTtlMs'] as const) {
    const value = patch[key]
    if (value === null) out[key] = null
    else if (typeof value === 'number' && Number.isFinite(value) && value > 0) out[key] = Math.round(value)
  }
  return out
}

/**
 * 把 patch 应用到既有覆盖上。
 *
 * `null` 是**显式清除**(回到部署默认),与「没提这个字段」不同——后者保留原覆盖。
 * 这个区分是写面语义的核心:用户点「恢复默认」必须真的把那条覆盖删掉,而不是
 * 把当前生效值原样再存一遍(那样部署基线以后变了,用户会被钉在旧值上)。
 *
 * @param current - 既有覆盖。
 * @param patch - 已清洗的入参。
 * @returns 新的覆盖集合。
 */
export function applySettingsPatch(current: UserSettings, patch: UserSettingsPatch): UserSettings {
  const next: { defaultMode?: DeliveryMode; claimTtlMs?: number; messageTtlMs?: number } = { ...current }
  if (patch.defaultMode === null) delete next.defaultMode
  else if (patch.defaultMode !== undefined) next.defaultMode = patch.defaultMode

  // 逐字段显式写:动态 key 的 delete 会被 oxlint 拦(字典模式退化),而且这样写
  // 「null=清除 / undefined=保留」这条语义在代码里直接看得见。
  if (patch.claimTtlMs === null) delete next.claimTtlMs
  else if (patch.claimTtlMs !== undefined) next.claimTtlMs = patch.claimTtlMs
  if (patch.messageTtlMs === null) delete next.messageTtlMs
  else if (patch.messageTtlMs !== undefined) next.messageTtlMs = patch.messageTtlMs

  return next
}

/** 把数值钳进 [部署值×0.5, 部署值×2] 且 ≥60s。 */
function clampTtl(desired: number, deployed: number): number {
  const low = Math.max(TTL_MIN_FLOOR_MS, Math.round(deployed * 0.5))
  const high = Math.max(low, Math.round(deployed * 2))
  return Math.min(high, Math.max(low, desired))
}

/**
 * 合并:部署基线 ⊕ 用户覆盖,并钳制。
 *
 * @param base - 部署级基线。
 * @param overrides - 用户覆盖(已清洗)。
 * @returns 生效配置(`enabled` / `allowSubToForeignMain` / `messageSource` / 重叠参数恒取基线)。
 */
export function mergeUserSettings(
  base: Required<PresenceConfig>,
  overrides: UserSettings,
): Required<PresenceConfig> {
  return {
    // 授权边界、消息协议形态与告警参数**永不**来自用户覆盖。
    enabled: base.enabled,
    allowSubToForeignMain: base.allowSubToForeignMain,
    messageSource: base.messageSource,
    overlapThreshold: base.overlapThreshold,
    topicWeight: base.topicWeight,
    defaultMode: overrides.defaultMode ?? base.defaultMode,
    claimTtlMs: overrides.claimTtlMs === undefined ? base.claimTtlMs : clampTtl(overrides.claimTtlMs, base.claimTtlMs),
    messageTtlMs: overrides.messageTtlMs === undefined ? base.messageTtlMs : clampTtl(overrides.messageTtlMs, base.messageTtlMs),
  }
}

/** 从生效配置里抽出可持久化的三项(写库用)。 */
export function toUserSettings(config: Required<PresenceConfig>): UserSettings {
  return {
    defaultMode: config.defaultMode,
    claimTtlMs: config.claimTtlMs,
    messageTtlMs: config.messageTtlMs,
  }
}
