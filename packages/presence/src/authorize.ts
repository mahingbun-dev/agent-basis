/**
 * 授权矩阵(唯一判定点,纯函数)。
 *
 * ## 为什么把授权收成一个纯函数
 * 「谁能给谁发消息」有三条彼此独立的边界,任何一条漏判都是**跨租户泄露**或
 * 与既有纪律直接冲突:
 *
 * 1. **自身**——一个会话给自己发消息是循环唤醒,永远是 bug(上游 send_message
 *    同样拒自身);
 * 2. **租户**——跨账号投递 = 数据外泄。判定源是 access 归属账本
 *    (`sessionOwner` 沿子代理父链上溯,见 packages/access/src/store.ts:581);
 *    账本缺席(无 access 的单栈部署)时 `sameTenant` 为 undefined,按**单租户
 *    语义**放行——与 mux 隔离缺席的既定口径一致,但必须在装配时记一条 audit,
 *    不能静默;
 * 3. **角色**——子会话向同租户的**其它主会话**发消息默认关闭:子会话是战术单元,
 *    它的对外身份是父会话(27 号 §1.2「Subagent 无对外身份」)。放开必须是部署
 *    显式决定(config.allowSubToForeignMain),不是默认行为。
 *
 * 另有两条硬排除(不是权限问题,是**语义不成立**):
 * 4. **参谋等保留子会话**——`packages/adviser/src/section.ts` 声明了「参谋是用户
 *    私人旁注,主会话不得主动寻址、不得等待其输入」。让 presence 把参谋列进花名册
 *    或给它投递,等于把那条纪律反向拆掉。id 约定 `<parent>--adviser-N` 与
 *    `agentPreset === 'eterna-adviser'` 两路识别;
 * 5. **不可投递目标**——一次性 subagent(one-shot)跑完即消亡,没有可继续的会话面,
 *    投递必然丢。
 *
 * 判定顺序是**刻意的**:先判最便宜的自身,再判最严重的租户,最后判角色/形态——
 * 这样任何一条拒绝的文案都指向真正的原因,而不是被后面的通用分支吞掉。
 */

import type {
  CallerFacts,
  PresenceConfig,
  PresenceDenialCode,
  PresenceVerdict,
  TargetFacts,
} from './types.ts'

/** 参谋会话 id 约定的后缀(与 packages/adviser/src/service.ts 的 mintAdviserSessionId 同源)。 */
export const ADVISER_SESSION_SUFFIX = '--adviser-'

/** 参谋 preset id(与 ADVISER_PRESET_ID 同源;此处只做字符串判定,不 import 该包——Tier1 不依赖 Tier1 的运行时实例)。 */
export const ADVISER_PRESET_ID = 'eterna-adviser'

/**
 * 该 id 是否落在参谋会话的命名约定里。
 * @param sessionId - 待判定的会话 id。
 * @returns 形如 `<parent>--adviser-<n>` 即为 true。
 */
export function looksLikeAdviserSession(sessionId: string): boolean {
  const at = sessionId.indexOf(ADVISER_SESSION_SUFFIX)
  if (at <= 0) return false
  const ordinal = sessionId.slice(at + ADVISER_SESSION_SUFFIX.length)
  return /^\d+$/.test(ordinal)
}

/**
 * 判定一次投递/寻址是否成立。
 *
 * @param caller - 调用方事实(会话 id + 角色)。
 * @param target - 目标事实(角色/同租户/同树/是否可继续/是否保留)。
 * @param config - 部署配置(子→外部主会话开关)。
 * @returns 成立即 `{ok:true}`;否则带类型化拒绝码与中文文案。
 */
export function authorizeDelivery(
  caller: CallerFacts,
  target: TargetFacts,
  config: PresenceConfig = {},
): PresenceVerdict {
  // ① 自身:循环唤醒,永远拒。
  if (caller.sessionId === target.sessionId) {
    return deny('self', '不能给自己发消息(会形成循环唤醒)')
  }

  // ② 保留子会话(参谋):语义上不成立,先于租户判定——它与调用方往往同租户,
  //    若排在租户之后,同租户路径会把它放过。
  if (target.reserved === true) {
    return deny('adviser-reserved', '参谋等私人旁注会话不参与会话协作(上游纪律:主会话不得主动寻址)')
  }

  // ③ 租户:跨账号一律拒。undefined(账本缺席)按单租户语义放行。
  if (target.sameTenant === false) {
    return deny('cross-tenant', '目标会话属于其它账号,不允许跨租户投递')
  }

  // ④ 一次性子会话:没有可继续的会话面,投递必丢。
  if (target.role === 'sub' && target.continuable === false && target.sameTree) {
    return deny('unsupported-target', '目标是一次性子会话(跑完即消亡),无法接收消息')
  }

  // ⑤ 角色边界:子→同租户其它主会话默认关闭。
  if (caller.role === 'sub' && target.role === 'main' && !target.sameTree) {
    if (config.allowSubToForeignMain !== true) {
      return deny(
        'sub-to-foreign-main-disabled',
        '子会话不能直接联系其它主会话(子会话的对外身份是它的父会话);如需放开由管理员在设置中开启',
      )
    }
  }

  return { ok: true }
}

/**
 * 该会话是否有资格出现在某人(或某个会话)的花名册里。
 *
 * 与 {@link authorizeDelivery} 分开是因为两者的**前提不同**:投递需要目标可达,
 * 而花名册只需要「值得看见」。参谋被排除是因为它的存在本身不该被广泛广播,
 * 不是因为它不可达。
 *
 * @param viewer - 查看者事实(角色决定可见范围收窄)。
 * @param entry - 被查看的会话事实。
 * @returns 是否在花名册中列出。
 */
export function visibleInRoster(viewer: CallerFacts, entry: TargetFacts): boolean {
  if (entry.reserved === true) return false
  if (entry.sameTenant === false) return false
  // 子会话的花名册收窄到自己的树:子会话不需要看到整个账号的其它工作,
  // 那只会把它的注意力引出自己的委派范围(27 号 §2.1 纪律一)。
  if (viewer.role === 'sub') return entry.sameTree
  // 主会话:同租户的全部主会话 + 同树子树。
  if (entry.role === 'sub') return entry.sameTree
  return true
}

/** 构造拒绝结论(文案只有一处,避免调用方各自拼)。 */
function deny(code: PresenceDenialCode, message: string): PresenceVerdict {
  return { ok: false, code, message }
}
