/**
 * 工具面测试:七个 `presence_*` 工具的**返回值可序列化性**与主体归属。
 *
 * ## 为什么这个包最需要一条「无损 JSON」断言
 * 真容器实证(2026-11-29,presence-e2e4):`presence_list` 被模型真的调用了,宿主
 * 却回 `tool "presence_list" returned invalid output: value is not lossless JSON`
 * ——**整个工具对模型永久不可用**,而单测/端点/E2E 的数据面全绿。
 *
 * 根因是实现里写了 `note: cond ? '…' : undefined`。`JSON.stringify` 会静默丢掉
 * `undefined` 键,所以「把返回值 stringify 一遍再断言」**测不到**;宿主做的是
 * 「无损」校验(值里出现 undefined/NaN/Infinity/函数/symbol 即拒),比 stringify
 * 严格得多。故本文件的通用闸必须按宿主口径重写一遍,而不是用 stringify 当裁判。
 *
 * 这类缺陷的代价极高而单测成本极低:七个工具里任意一处写出条件 undefined,就
 * 会让那一整个工具对模型消失,而日志里只有一行工具错误(极易被当成模型抽风)。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { TOOL_NAMES, registerPresenceTools } from '../src/tools.ts'
import { PresenceService } from '../src/service.ts'
import { PresenceRealmRouter } from '../src/store/realm.ts'
import { PresenceStore } from '../src/store/store.ts'
import type { HostAgent, PresencePorts, SessionFacts } from '../src/host.ts'
import type { PresenceConfig } from '../src/types.ts'

const T0 = 1_760_000_000_000

/**
 * 宿主口径的「无损 JSON」校验(逐条对齐 lossless-json 的拒绝面)。
 *
 * @param value - 待检值。
 * @returns 第一个不可无损序列化的路径;全部合法 → undefined。
 */
function losslessViolation(value: unknown, path = '$'): string | undefined {
  if (value === null) return undefined
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return undefined
    case 'number':
      // JSON 没有 NaN/Infinity/-Infinity 的表示(序列化会变 null,属有损)。
      return Number.isFinite(value) ? undefined : `${path}: 非有限数值 ${String(value)}`
    case 'undefined':
      return `${path}: undefined`
    case 'bigint':
      return `${path}: bigint`
    case 'function':
      return `${path}: function`
    case 'symbol':
      return `${path}: symbol`
    default:
      break
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const violation = losslessViolation(value[index], `${path}[${index}]`)
      if (violation !== undefined) return violation
    }
    return undefined
  }
  const prototype = Object.getPrototypeOf(value) as object | null
  // 只接受字面量对象;类实例/Map/Set/Date 都属有损(宿主不会替你转)。
  if (prototype !== null && prototype !== Object.prototype) {
    return `${path}: 非字面量对象(${(value as { constructor?: { name?: string } }).constructor?.name ?? 'unknown'})`
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const violation = losslessViolation(child, `${path}.${key}`)
    if (violation !== undefined) return violation
  }
  return undefined
}

/** 极简假世界:两个同账号主会话 + 一个参谋 + 一个他账号会话。 */
function world(input: { readonly config?: PresenceConfig } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'presence-tools-'))
  for (const account of ['alice', 'bob', 'carlo']) mkdirSync(join(root, account, '.eterna'), { recursive: true })

  const accountOf: Record<string, string> = {
    's-a': 'alice',
    's-b': 'alice',
    's-a--adviser-1': 'alice',
    's-x': 'bob',
    // 独居账号:carlo 只有这一个会话,且**不在**其它会话的可见范围内 ⇒
    // 从 s-solo 看过去花名册为空。空花名册路径(note 分支)只在这里成立。
    's-solo': 'carlo',
  }
  const stores = new Map<string, PresenceStore>()
  const router = new PresenceRealmRouter({
    dirOf: account => (['alice', 'bob', 'carlo'].includes(account) ? join(root, account) : undefined),
    now: () => T0,
    create: (dir, account) => {
      const store = new PresenceStore(account, { workspaceDir: dir, tenantRoot: root, now: () => T0 })
      stores.set(account, store)
      return store
    },
  })

  const facts = (sessionId: string): SessionFacts => ({
    sessionId,
    role: /--adviser-\d+$/.test(sessionId) ? 'sub' : 'main',
    live: true,
    activity: 'idle',
    rootSessionId: sessionId,
    .../--adviser-\d+$/.test(sessionId) ? { agentPreset: 'eterna-adviser' } : {},
  })

  const sent: Array<{ readonly to: string; readonly kind: string; readonly text: string }> = []
  const agents = new Map<string, HostAgent>()
  for (const id of ['s-a', 's-b', 's-x']) {
    agents.set(id, {
      id,
      status: 'idle',
      followup(body: unknown) { sent.push({ to: id, kind: 'followup', text: bodyText(body) }) },
      inject(body: unknown) { sent.push({ to: id, kind: 'inject', text: bodyText(body) }) },
      steer(body: unknown) { sent.push({ to: id, kind: 'steer', text: bodyText(body) }) },
    })
  }

  const ports: PresencePorts = {
    agents: () => ({ get: id => agents.get(id), list: () => [...agents.values()] }),
    subagents: () => undefined,
    sessionQuery: () => undefined,
    sessionController: () => undefined,
    accessLedger: () => ({
      sessionOwner: (sessionId: string) => Object.keys(accountOf).indexOf(sessionId),
      getUserById: (userId: number) => {
        const sessionId = Object.keys(accountOf)[userId]
        return sessionId === undefined ? undefined : { account: accountOf[sessionId] ?? '' }
      },
    }),
    log: () => {},
    now: () => T0,
  }

  let seq = 0
  const service = new PresenceService({
    router,
    ports,
    accountOfSession: sessionId => accountOf[sessionId],
    factsOf: facts,
    projectTarget: (caller, target) => ({
      facts: facts(target),
      sameTree: caller === target,
      continuable: facts(target).role === 'sub',
    }),
    knownSessions: account => Object.keys(accountOf).filter(id => accountOf[id] === account),
    config: {
      enabled: true,
      defaultMode: 'queue',
      allowSubToForeignMain: false,
      messageSource: 'legacy',
      claimTtlMs: 30 * 60_000,
      messageTtlMs: 24 * 3_600_000,
      overlapThreshold: 0.5,
      topicWeight: 0.6,
      ...input.config,
    },
    now: () => T0,
    newId: prefix => `${prefix}-${seq++}`,
  })

  const tools = new Map<string, ToolDefinition>()
  const dispose = registerPresenceTools(
    (definition) => {
      tools.set(definition.name, definition)
      return () => {}
    },
    service,
    exec => (typeof (exec.agent as { id?: unknown } | undefined)?.id === 'string'
      ? (exec.agent as { id: string }).id
      : undefined),
  )

  return {
    service,
    tools,
    sent,
    close() {
      dispose()
      for (const store of stores.values()) store.close()
      router.dispose()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/** 从投递体里取正文。 */
function bodyText(body: unknown): string {
  const content = (body as { content?: readonly { text?: string }[] }).content
  return content?.map(chunk => chunk.text ?? '').join('') ?? ''
}

/** 调用一个工具(直接走定义面,不经过宿主)。 */
async function invoke(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  agentId: string,
): Promise<unknown> {
  const execute = (tool as unknown as {
    execute: (input: unknown, exec: { agent?: unknown; signal: AbortSignal }) => Promise<unknown>
  }).execute
  return await execute(args, { agent: { id: agentId }, signal: new AbortController().signal })
}

describe('工具面:返回值必须无损可序列化', () => {
  it('七个工具全部注册,且名字与 TOOL_NAMES 一致', () => {
    const w = world()
    expect([...w.tools.keys()].sort()).toEqual(Object.values(TOOL_NAMES).sort())
    w.close()
  })

  it('presence_list 在空花名册时也不得返回 undefined 值(宿主会拒整个调用)', async () => {
    const w = world()
    const tool = w.tools.get(TOOL_NAMES.list)
    expect(tool).toBeDefined()
    // 空花名册要用**独居账号**才成立:alice 有 s-b、bob 有 s-a--adviser-1,
    // 从任一现成会话看过去都非空。solo 是只为这一步存在的账号(其会话不在
    // 任何 accountOf 映射里 ⇒ knownSessions 返回空)。
    const result = await invoke(tool!, {}, 's-solo')
    const violation = losslessViolation(result)
    expect(violation).toBeUndefined()
    // 空花名册的 note 必须**存在**(而不是以 undefined 存在)。
    expect((result as { note?: string }).note).toContain('没有其它会话')
    w.close()
  })

  it('presence_list 在**花名册非空**时也必须无损(缺陷只在这个分支暴露)', async () => {
    // ⚠ 这条用例是反向测试逼出来的:只测空花名册时,`cond ? '…' : undefined`
    // 恰好走到"有值"分支,测试绿——而真容器的失败发生在**花名册非空**时
    // (note 走 undefined 分支,整个返回值有损)。两个分支都要覆盖。
    const w = world()
    const tool = w.tools.get(TOOL_NAMES.list)!
    const result = await invoke(tool, {}, 's-a')
    const violation = losslessViolation(result)
    expect(violation).toBeUndefined()
    expect((result as { readonly entries?: readonly unknown[] }).entries?.length ?? 0).toBeGreaterThan(0)
    // 非空时 note 应**不存在**(而不是以 undefined 存在):字段缺席与字段有值都合法,
    // 字段存在且为 undefined 才是宿主要拒的有损形态。
    expect(Object.hasOwn(result as object, 'note')).toBe(false)
    w.close()
  })

  it('presence_inbox 在**有消息**时同样必须无损(空分支之外的另一个分支)', async () => {
    const w = world()
    const result = await invoke(w.tools.get(TOOL_NAMES.inbox)!, {}, 's-a')
    expect(losslessViolation(result)).toBeUndefined()
    expect((result as { note?: string }).note).toContain('没有待处理')
    w.close()
  })

  it('有会话时的全部返回值仍无损(声明/查重/发送/收件箱/确认/回复全链)', async () => {
    const w = world()
    const declare = w.tools.get(TOOL_NAMES.declare)!
    const check = w.tools.get(TOOL_NAMES.check)!
    const send = w.tools.get(TOOL_NAMES.send)!
    const inbox = w.tools.get(TOOL_NAMES.inbox)!
    const ack = w.tools.get(TOOL_NAMES.ack)!
    const reply = w.tools.get(TOOL_NAMES.reply)!
    const list = w.tools.get(TOOL_NAMES.list)!

    const steps: Array<{ readonly name: string; readonly value: unknown }> = []
    steps.push({ name: 'list(有会话)', value: await invoke(list, {}, 's-a') })
    steps.push({ name: 'declare', value: await invoke(declare, { topic: '重构投递层', paths: ['packages/presence'] }, 's-a') })
    steps.push({ name: 'declare(重叠)', value: await invoke(declare, { topic: '重构投递层', paths: ['packages/presence'] }, 's-b') })
    steps.push({ name: 'check', value: await invoke(check, { topic: '重构投递层' }, 's-b') })
    const sendResult = await invoke(send, { to: 's-b', text: '你那边进度如何' }, 's-a') as {
      readonly messageId?: unknown
      readonly state?: unknown
    }
    steps.push({ name: 'send', value: sendResult })
    // 消息 id 以 **send 的返回值**为准(它是权威来源;收件箱只是读面)。
    const messageId = sendResult.messageId
    expect(typeof messageId, `send 必须回消息 id;实际 ${JSON.stringify(sendResult)?.slice(0, 200)}`).toBe('string')

    const inboxResult = await invoke(inbox, {}, 's-b') as { readonly messages?: readonly { readonly id?: string }[] }
    steps.push({ name: 'inbox', value: inboxResult })
    // 目标在线时 queue 档会直接送达(delivered),收件箱默认面**包含** delivered
    // 状态,所以那条消息应当读得到——这条断言钉住"投递台账 → 收件箱读面"的一致性。
    expect((inboxResult.messages ?? []).some(item => item.id === messageId),
      `收件箱应含刚发出的消息 ${String(messageId)};实际 ${JSON.stringify(inboxResult)?.slice(0, 200)}`)
      .toBe(true)

    steps.push({ name: 'ack', value: await invoke(ack, { messageId }, 's-b') })
    steps.push({ name: 'ack(已处理:状态已变)', value: await invoke(ack, { messageId }, 's-b') })
    // reply 的参数面是 {messageId, text}——目标会话由服务面从原消息推得,
    // 工具层不暴露 `to`(避免模型手工拼目标绕开授权)。上面 ack 已把消息推进到
    // acked,故这里另发一条再回复,让 reply 走"待处理消息"路径而不是 not-found。
    const secondSend = await invoke(send, { to: 's-b', text: '还有个细节要确认' }, 's-a') as { readonly messageId?: unknown }
    steps.push({ name: 'send(第二条)', value: secondSend })
    expect(typeof secondSend.messageId).toBe('string')
    steps.push({ name: 'reply', value: await invoke(reply, { messageId: secondSend.messageId, text: '刚起步,十分钟后给你结论' }, 's-b') })

    for (const step of steps) {
      expect(losslessViolation(step.value), `${step.name} 的返回值有损:${JSON.stringify(step.value)?.slice(0, 200)}`)
        .toBeUndefined()
    }
    w.close()
  })

  it('拒绝路径也必须是结构化且无损的(不是异常,也不是 undefined)', async () => {
    const w = world()
    const send = w.tools.get(TOOL_NAMES.send)!
    const cases: Array<{ readonly name: string; readonly args: Record<string, unknown>; readonly code: string }> = [
      { name: '跨租户', args: { to: 's-x', text: 'hi' }, code: 'cross-tenant' },
      { name: '参谋', args: { to: 's-a--adviser-1', text: 'hi' }, code: 'adviser-reserved' },
      { name: '自己', args: { to: 's-a', text: 'hi' }, code: 'self' },
    ]
    for (const testCase of cases) {
      const result = await invoke(send, testCase.args, 's-a')
      expect(losslessViolation(result), `${testCase.name} 的拒绝结果有损`).toBeUndefined()
      expect(result).toMatchObject({ ok: false, code: testCase.code })
      expect(typeof (result as { message?: unknown }).message).toBe('string')
    }
    w.close()
  })

  it('无调用方主体时回结构化失败(不留 undefined 字段)', async () => {
    const w = world()
    const list = w.tools.get(TOOL_NAMES.list)!
    // 空 agent ⇒ callerOf 解析不出会话。
    const execute = (list as unknown as {
      execute: (input: unknown, exec: { agent?: unknown; signal: AbortSignal }) => Promise<unknown>
    }).execute
    const result = await execute({}, { agent: undefined, signal: new AbortController().signal })
    expect(losslessViolation(result)).toBeUndefined()
    expect(result).toMatchObject({ ok: false, code: 'no-caller' })
    w.close()
  })
})
