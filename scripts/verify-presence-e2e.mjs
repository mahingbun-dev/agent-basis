#!/usr/bin/env node
/**
 * 会话间协作（presence）E2E 验证脚本 —— 独立测试容器，绝不碰生产。
 *
 * ## 断言口径：数据面而不是模型措辞
 * 本功能的判定都在**数据面**（SQLite 台账 + access 端点 + 工具执行结果）。模型回合
 * 的输出是非确定的，用它做断言会得到「今天绿明天红」的假信号。故本脚本把工具**真的**
 * 跑起来（权限/注册/作用域/投递通道都在这一步被真验证），但断言落在：端点的
 * status/body、库里与端点回读的事实。模型是否「按纪律先 declare」属提示词工程质量，
 * 不在 E2E 断言面（SKIP 并写清原因）。
 *
 * ## 覆盖
 *   PRES-001  同账号两个主会话互相出现在花名册
 *   PRES-002  A 声明主题 → B 声明同主题时收到重叠告警
 *   PRES-003  A 发消息 → B 收件箱可读 → B 能回复
 *   PRES-004  主 → 子会话：子会话出现在花名册（subagents 通道可用）
 *   PRES-005  参谋子会话不出现在花名册（私人旁注纪律）
 *   PRES-006  第二个账号的会话在 A 的花名册里 0 命中
 *   PRES-007  跨租户投递被拒（403 或类型化 code，不静默成功）
 *   PRES-008  别人的/不存在的会话 id → 同一状态码（不泄漏存在性）
 *   PRES-008b 无 eterna_session cookie → 401
 *   PRES-009  服务面在场：settings 回生效配置
 *   PRES-009b 设置写面 save-settings → 200 且回读生效（方法名漂移回归）
 *   PRES-010  重启容器后旧会话仍在花名册（冷会话回填，P3 承诺；--restart）
 *
 * ## 明明不做
 *   - 模型是否「先 declare 再干活」（提示词纪律，非数据面）
 *   - 被动重叠（tool/call 路径触碰）——需要真实文件操作回合，属独立专题
 *   - UI 截图（走浏览器，不在本脚本）
 *
 * 用法：
 *   node scripts/verify-presence-e2e.mjs \
 *     --base http://127.0.0.1:3130 \
 *     --container eterna-presence-e2e \
 *     --accountsFile ~/eterna-data/test-presence-e2e/.test-accounts.json \
 *     [--restart] [--json artifacts/presence-e2e/report.json]
 *
 * 本地隔离实例(WP2.9 起;独立 DSH_HOME,不触碰容器/生产):
 *   DSH_BOOT_TOKEN=<启动日志内 token> node scripts/verify-presence-e2e.mjs \
 *     --base http://127.0.0.1:<port> --accountsFile <0600 accounts json> \
 *     --local [--skipModel] --json <report.json>
 *   --skipModel 只跳过两条依赖真实模型回合的用例(PRES-004/PRES-004b,记 SKIP);
 *   数据面/授权/设置仍按端点与台账事实断言。
 *
 *   ⚠️ 参数名是 **--accountsFile**(驼峰),不是 --accounts-file。parseArgs 只把
 *   `--name` 原样当键,不做 kebab→camel 转换;写成 kebab 时它**静默被忽略**,
 *   脚本回落到默认路径,报"账号文件不存在"——看起来像文件没准备好,其实是参数
 *   没被认领(2026-12-02 实测踩到)。同理 --restart/--json 本身就是单词,不受影响。
 *
 * ## 容器必须与生产同构:两条容易漏的配置
 * 1. **working_dir 必须是 /data**(= $DSH_HOME)。governance-plugin 读
 *    `process.cwd()/.eterna/governance.rules.yml`;不设 -w 时 cwd=/ → 它读到
 *    空/陈旧规则 → presence_* 七工具落 default: ask,而「完全权限」预设 =
 *    approval never 会把 ask 确定性自动拒,表现为模型调用被
 *    `the user rejected tool "presence_list"`——看着像工具没注册,其实是治理
 *    规则没读到。生产 compose 设了 working_dir=/data,测试容器必须一致,
 *    否则这条 FAIL 是脚手架缺陷而不是产品缺陷。
 * 2. **规则文件要带 allow-presence 段**:用
 *    `docker/profile/governance.rules.yml`(仓库基线)或挂到
 *    `$DSH_HOME/access/governance.rules.yml`(entrypoint 的运维覆盖通道)。
 *
 * 参考启动命令(端口 3130/9330,独立卷,绝不碰生产):
 *   docker run -d --name eterna-presence-e2e -w /data \
 *     -p 3130:8080 -p 9330:9310 \
 *     -v $PWD/docker/profile/cordis.patch.yml.template:/repo/docker/profile/cordis.patch.yml.template:ro \
 *     -v $PWD/tests/fixtures:/fixtures:ro \
 *     -v ~/eterna-data/test-presence-e2e/e1:/data:rw \
 *     -e DSH_HOME=/data -e DSH_AGENTS_HOME=/data/agents -e ETERNA_FORM=web \
 *     -e ETERNA_ACCESS_ADMIN_USER=<admin> -e ETERNA_ACCESS_ADMIN_PASSWORD=<pw> \
 *     -e ETERNA_TRUSTED_HOST='127.0.0.1:3130 localhost:3130' \
 *     -e MIMO_API_KEY=<key> -e DEEPSEEK_API_KEY=<key> \
 *     eterna-agent:presence-e2e4
 *
 * 凭据只从 0600 账号文件读入内存，不打印；证据不含明文密钥。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  bootTokenFromContainer,
  bootstrapDshSession,
  getJson,
  login,
  parseArgs,
  Report,
  request,
  rpc,
  STATUS,
  verdict,
} from './rc5-test-client.mjs'

const args = parseArgs(process.argv.slice(2), {
  base: 'http://127.0.0.1:3130',
  container: 'eterna-presence-e2e',
  accountsFile: resolve(process.env.HOME ?? '', 'eterna-data', 'test-presence-e2e', '.test-accounts.json'),
  json: '',
  restart: false,
  local: false,
  skipModel: false,
})
const BASE = String(args.base)
const CONTAINER = String(args.container)
const ACCOUNTS_FILE = String(args.accountsFile)

const report = new Report({
  suite: 'PRES',
  env: { base: BASE, container: CONTAINER, restart: Boolean(args.restart) },
  out: args.json === '' ? undefined : String(args.json),
})

const PRESENCE_API = '/access/api/presence/'

/* ────────────────────────────── 账号与登录 ────────────────────────────── */

function loadAccounts() {
  if (!existsSync(ACCOUNTS_FILE)) throw new Error(`测试账号文件不存在: ${ACCOUNTS_FILE}`)
  const parsed = JSON.parse(readFileSync(ACCOUNTS_FILE, 'utf8'))
  for (const key of ['admin', 'user_b']) {
    if (typeof parsed?.[key]?.account !== 'string' || typeof parsed?.[key]?.password !== 'string') {
      throw new Error(`测试账号文件缺少 ${key}.account/password`)
    }
  }
  return parsed
}

/** 登录两个账号 + 上游 dsh-auth cookie。 */
async function loginAll(accounts) {
  // 本地隔离实例经环境变量传 boot token(不写 argv/日志);容器模式仍从 docker logs 取。
  const envToken = process.env.DSH_BOOT_TOKEN
  const bootToken = typeof envToken === 'string' && envToken !== ''
    ? envToken
    : (args.local ? '' : bootTokenFromContainer(CONTAINER))
  if (bootToken === '') throw new Error('本地模式缺少 DSH_BOOT_TOKEN 环境变量')
  const dshCookie = await bootstrapDshSession(BASE, bootToken)
  const a = await login(BASE, accounts.admin.account, accounts.admin.password)
  const b = await login(BASE, accounts.user_b.account, accounts.user_b.password)
  return { a: `${dshCookie}; ${a.cookie}`, b: `${dshCookie}; ${b.cookie}`, aOnlyEterna: a.cookie }
}

/* ────────────────────────────── 端点与会话 ────────────────────────────── */

function sleep(ms) {
  return new Promise(loosen => setTimeout(loosen, ms))
}

const call = (cookie, method, reqArgs = {}, options = {}) => rpc(BASE, cookie, method, reqArgs, options)

async function createSession(cookie) {
  for (let i = 0; i < 20; i += 1) {
    const result = await call(cookie, 'session/create', { request: {} })
    if (result.ok && typeof result.value?.sessionId === 'string') return result.value.sessionId
    if (i === 19) throw new Error(`session/create 失败: ${JSON.stringify(result.error ?? result.text).slice(0, 200)}`)
    await sleep(1000)
  }
  throw new Error('unreachable')
}

/**
 * 发一个 presence 端点请求。
 *
 * ## 为什么对 429 退避重试
 * access 的全局窗口(loginWindow/globalWindow)按 IP 限速,而 E2E 一个脚本要在几十秒内
 * 打几十个端点。实测后果:连跑两轮后 429 会把**跨租户拒绝 / 不泄漏存在性 / 未鉴权**
 * 三条安全断言全部染红,看起来像授权失效,其实一条产品逻辑都没跑。这类假失败只
 * 会在"同 IP 高频"的测试夹具里出现,单测与人工点选都不会遇到。
 * 故 429 不是判定结果:退避重试,超过预算才算失败(那时 detail 里能看到 429)。
 */
async function presenceJson(cookie, action, body) {
  const attempt = async () => {
    const response = await request(new URL(`${PRESENCE_API}${action}`, BASE), {
      method: 'POST',
      cookie,
      body,
      timeoutMs: 30_000,
    })
    let parsed
    try {
      parsed = JSON.parse(response.text)
    } catch {
      parsed = undefined
    }
    return { status: response.status, body: parsed, text: response.text }
  }
  let last = await attempt()
  for (let i = 0; i < 8 && last.status === 429; i += 1) {
    await sleep(5_000)
    last = await attempt()
  }
  return last
}

const snapshot = (cookie, sessionId) => presenceJson(cookie, 'snapshot', { session: sessionId })
const declare = (cookie, sessionId, topic, paths = []) => presenceJson(cookie, 'declare', { session: sessionId, topic, paths })

/* ────────────────────────────── 读面小工具 ────────────────────────────── */

/** 花名册条目数组（端点响应形状的单一读取点；形状变了只改这里）。 */
function rosterEntries(body) {
  return Array.isArray(body?.entries) ? body.entries : []
}

function rosterHas(body, sessionId) {
  return rosterEntries(body).some(entry => String(entry.sessionId ?? '') === sessionId)
}

function overlaps(body) {
  return Array.isArray(body?.overlaps) ? body.overlaps : []
}

/** 截断的 shape（证据字符串，不含明文）。 */
function shape(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return (text ?? '').slice(0, 300)
}

/* ────────────────────────────── 用例 ────────────────────────────── */

async function main() {
  const accounts = loadAccounts()
  let auth = await loginAll(accounts)
  const S = {}

  S.a1 = await createSession(auth.a)
  S.a2 = await createSession(auth.a)
  S.b1 = await createSession(auth.b)

  await report.run('PRES-001', 'P0', '同账号两个主会话互相出现在花名册', async () => {
    const snapA1 = await snapshot(auth.a, S.a1)
    const snapA2 = await snapshot(auth.a, S.a2)
    return verdict(
      snapA1.status === 200 && snapA2.status === 200 && rosterHas(snapA1.body, S.a2) && rosterHas(snapA2.body, S.a1),
      `A1 含 A2=${rosterHas(snapA1.body, S.a2)}；A2 含 A1=${rosterHas(snapA2.body, S.a1)}；status=${snapA1.status}/${snapA2.status}`,
      `status A1=${snapA1.status} A2=${snapA2.status}；roster A1=${rosterEntries(snapA1.body).length} 条 body=${shape(snapA1.text)}`,
    )
  })

  await report.run('PRES-002', 'P0', 'A 声明主题 → B 声明同主题时收到重叠告警', async () => {
    const first = await declare(auth.a, S.a1, '重构会话投递层', ['packages/presence/src'])
    const second = await declare(auth.a, S.a2, '重构会话投递层', ['packages/presence/src'])
    const snap = await snapshot(auth.a, S.a2)
    return verdict(
      first.status === 200 && second.status === 200 && overlaps(snap.body).length > 0,
      `两次声明=${first.status}/${second.status}；重叠=${overlaps(snap.body).length} 条`,
      `声明 status=${first.status}/${second.status}；重叠=${overlaps(snap.body).length} body=${shape(snap.text)}`,
    )
  })

  await report.run('PRES-003', 'P0', 'A 发消息 → B 收件箱可读 → B 能回复', async () => {
    const outgoing = await presenceJson(auth.a, 'send', { session: S.a1, to: S.a2, text: 'P3 回填已提交，你那边复核一下' })
    const received = await presenceJson(auth.a, 'inbox', { session: S.a2 })
    const items = Array.isArray(received.body?.messages) ? received.body.messages : []
    const messageId = items[0]?.id
    const reply = typeof messageId === 'string'
      ? await presenceJson(auth.a, 'reply', { session: S.a2, to: S.a1, text: '收到，我看一下', replyTo: messageId })
      : { status: 0 }
    return verdict(
      outgoing.status === 200 && received.status === 200 && reply.status === 200,
      `发送=${outgoing.status} 收件箱=${received.status}(${items.length} 条) 回复=${reply.status}`,
      `发送=${outgoing.status} 收件箱=${received.status}(${items.length} 条) 回复=${reply.status} body=${shape(outgoing.text)}`,
    )
  })

  await report.run('PRES-004', 'P1', '主 → 子会话：子会话出现在花名册且可投递（subagents 通道可用）', async () => {
    if (args.skipModel) {
      return { status: STATUS.SKIP, detail: '--skipModel：本地隔离实例未配置模型路由,跳过依赖真实模型派子会话的用例(子会话通道/授权矩阵由单测与 verify-eterna-* 运行时清单覆盖)' }
    }
    // 本用例需要模型真的派一个子会话 —— 这是全脚本唯一依赖模型行为的环节。
    // 因此「模型没派」记 SKIP 不记 FAIL：它证明的是模型的选择，不是本次改动对错。
    // 反过来一旦子会话起来了而它没进花名册 / 不可投递,就是本功能的真缺陷(FAIL)。
    //
    // 模型对"派子会话"这类指令的服从性不稳定(实测:同一提示词,三轮里两轮不派),
    // 所以给 3 次机会而不是 1 次——否则这条用例的 SKIP 率会高到形同没测。
    const prompt = 'Spawn one subagent now using the subagent tool, prompt it with "say ok", then stop. Do nothing else.'
    let child
    for (let round = 1; round <= 3 && child === undefined; round += 1) {
      const submitted = await call(auth.a, 'session/prompt', {
        request: {
          requestId: `pres-e2e-${Date.now()}-${round}`,
          sessionId: S.a1,
          mode: 'queue',
          clientTimeZone: 'Asia/Shanghai',
          content: [{ type: 'text', text: prompt }],
        },
      })
      if (!submitted.ok) {
        return { status: STATUS.FAIL, detail: `session/prompt 失败(第 ${round} 轮): ${shape(submitted.error ?? submitted.text)}` }
      }
      child = await waitForSubsession(auth.a, S.a1, 120_000)
    }
    if (child === undefined) {
      return { status: STATUS.SKIP, detail: '模型连续 3 轮都没有派子会话（非功能缺陷；手工触发可验渠道）' }
    }
    // 出现了就断言到底:**在花名册** + **真的能投递**(后者是"主→子通道可用"的实证,
    // 只验"看得到"会漏掉投递通道挂掉的情况)。
    const snap = await snapshot(auth.a, S.a1)
    const listed = rosterHas(snap.body, child)
    if (!listed) {
      return { status: STATUS.FAIL, detail: `子会话 ${child} 起来了但不在花名册:${shape(snap.text)}` }
    }
    const delivered = await presenceJson(auth.a, 'send', { session: S.a1, to: child, text: '父会话:收到请回复一句进度', mode: 'queue' })
    return verdict(
      delivered.status === 200 && (delivered.body?.delivered === true || typeof delivered.body?.channel === 'string'),
      `子会话=${child} 在花名册=True；投递=${delivered.status} channel=${String(delivered.body?.channel ?? '')}`,
      `子会话在花名册但投递失败:${delivered.status} ${shape(delivered.text)}`,
    )
  })

  await report.run('PRES-005', 'P1', '参谋子会话不出现在花名册（私人旁注纪律）', async () => {
    if (!serviceHasAdviser()) {
      return { status: STATUS.SKIP, detail: '本实例 profile 未含 eterna-adviser；纪律回归留给装了参谋的形态' }
    }
    const snap = await snapshot(auth.a, S.a1)
    const adviserish = rosterEntries(snap.body).filter(entry => /--adviser-\d+$/.test(String(entry.sessionId ?? '')))
    return verdict(adviserish.length === 0, '花名册里参谋条目 0 条', `发现 ${adviserish.length} 条：${adviserish.map(item => item.sessionId).join(',')}`)
  })

  await report.run('PRES-006', 'P0', '第二个账号的会话在 A 的花名册里 0 命中', async () => {
    const snap = await snapshot(auth.a, S.a1)
    const leaked = rosterEntries(snap.body).filter(entry => String(entry.sessionId ?? '') === S.b1)
    return verdict(leaked.length === 0, '0 命中', `B 的会话泄漏进 A 花名册：${leaked.map(item => item.sessionId).join(',')}`)
  })

  await report.run('PRES-007', 'P0', '跨租户投递被拒（403 或类型化 code，不静默成功）', async () => {
    const crossSend = await presenceJson(auth.a, 'send', { session: S.a1, to: S.b1, text: '跨租户探测' })
    const code = crossSend.body?.code
    return verdict(
      crossSend.status === 403 || typeof code === 'string',
      `status=${crossSend.status}${typeof code === 'string' ? ` code=${code}` : ''}`,
      `跨租户投递未被拒：status=${crossSend.status} body=${shape(crossSend.text)}`,
    )
  })

  await report.run('PRES-008', 'P0', '别人的/不存在的会话 id → 同一状态码（不泄漏存在性）', async () => {
    const foreign = await snapshot(auth.a, S.b1)
    const missing = await snapshot(auth.a, 'session-does-not-exist-xyz')
    return verdict(foreign.status === missing.status && foreign.status === 404, `跨账号=${foreign.status} 不存在=${missing.status}`, `跨账号=${foreign.status} 不存在=${missing.status}（两者必须相同且为 404）`)
  })

  await report.run('PRES-008b', 'P0', '无 eterna_session cookie → 401', async () => {
    // 故意不带任何 cookie（presenceJson 在 cookie 为空串时不发 header）。
    // 走 presenceJson 而不是裸 request():同一套 429 退避,否则限速会把这条
    // 安全断言染成"未鉴权被放行"的假失败。
    const bare = await presenceJson('', 'snapshot', { session: S.a1 })
    return verdict(bare.status === 401, `status=${bare.status}`, `未鉴权请求未被拒：${bare.status} body=${shape(bare.text)}`)
  })

  await report.run('PRES-004b', 'P0', 'presence_* 工具已注册（模型真的调得动）', async () => {
    if (args.skipModel) {
      return { status: STATUS.SKIP, detail: '--skipModel：本地隔离实例未配置模型路由,PRES-004b 依赖模型实际调用;presence_* 七工具注册由 @eterna/presence verify 单测钉住' }
    }
    // 这条用例是「装配期契约」的唯一可靠探针:端点全绿不代表工具注册了——
    // 缺 inject 时 cordis 拦截 ctx.tools 访问,apply 静默降级,端点照常工作,
    // 而模型侧七工具完全不存在。只有让模型真的调一次才能证伪/证实。
    const created = await createSession(auth.a)
    const submitted = await call(auth.a, 'session/prompt', {
      request: {
        requestId: `pres-tools-${Date.now()}`,
        sessionId: created,
        mode: 'queue',
        clientTimeZone: 'Asia/Shanghai',
        content: [{ type: 'text', text: 'Call the presence_list tool right now with no arguments. One tool call, then report what it returned and stop.' }],
      },
    })
    if (!submitted.ok) return { status: STATUS.FAIL, detail: `session/prompt 失败: ${shape(submitted.error ?? submitted.text)}` }
    const outcome = await waitForToolCall(auth.a, created, /presence_/, 180_000)
    if (outcome === undefined) {
      return { status: STATUS.FAIL, detail: '模型回合内没有出现任何 presence_* 工具调用（工具可能未注册）' }
    }
    if (outcome.isError === true) {
      return { status: STATUS.FAIL, detail: `presence_* 被调用了但报错: ${shape(outcome.text)}` }
    }
    return { status: STATUS.PASS, detail: `工具 ${outcome.name} 调用成功，结果 ${shape(outcome.text)}` }
  })

  await report.run('PRES-009', 'P1', '服务面在场：settings 回生效配置', async () => {
    const settings = await presenceJson(auth.a, 'settings', {})
    return verdict(
      settings.status === 200 && typeof settings.body?.defaultMode === 'string',
      `status=200 defaultMode=${String(settings.body?.defaultMode)}`,
      `status=${settings.status} body=${shape(settings.text)}`,
    )
  })

  // PRES-009b:设置写面(2026-12-02 线上缺陷回归)。
  // 缺陷形态:access 按 `saveSettings` 调、服务面实现 `saveConfigFor`,调用抛
  // TypeError 被兜底成 503,UI 显示「会话协作内核未就绪」——读面(PRES-009)
  // 全绿,只有写面炸。故写面必须有独立用例,且要**回读**证明真的落库了:
  // 只看 200 不成立,写接口可以"返回成功但什么都没写"。
  //
  // 只用回归用例自己的字段 + 用完即恢复:claimTtlMs/messageTtlMs 属于该账号的
  // 持久配置,写脏会影响后续用例(PRES-002 的重叠判定吃 claimTtlMs)。
  await report.run('PRES-009b', 'P0', '设置写面 save-settings → 200 且回读生效（方法名漂移回归）', async () => {
    const before = await presenceJson(auth.a, 'settings', { session: S.a1 })
    const original = before.body?.claimTtlMs
    // claimTtlMs 部署值 30 分钟,钳制区间 [0.5×, 2×] = [15min, 60min];取 20 分钟必在区间内。
    const target = 20 * 60_000
    const saved = await presenceJson(auth.a, 'save-settings', { session: S.a1, claimTtlMs: target })
    const after = await presenceJson(auth.a, 'settings', { session: S.a1 })
    // 恢复**原来的生效值**(不固定写 null:该账号若本来就有覆盖,删掉会改变后续用例
    // 看到的值;写回原值对下游语义等价,且不依赖"之前有没有覆盖")。
    const restored = typeof original === 'number'
      ? await presenceJson(auth.a, 'save-settings', { session: S.a1, claimTtlMs: original })
      : { status: 0 }
    const back = await presenceJson(auth.a, 'settings', { session: S.a1 })
    const wrote = after.status === 200 && after.body?.claimTtlMs === target
    const reverted = back.status === 200 && back.body?.claimTtlMs === original
    return verdict(
      saved.status === 200 && wrote && reverted,
      `写=${saved.status} 回读 claimTtlMs=${String(after.body?.claimTtlMs)} 恢复=${restored.status} 回读=${String(back.body?.claimTtlMs)}(原 ${String(original)})`,
      `写=${saved.status} 回读=${String(after.body?.claimTtlMs)}(期望 ${target});恢复=${restored.status} 回读=${String(back.body?.claimTtlMs)}(期望 ${String(original)});写 body=${shape(saved.text)}`,
    )
  })

  await report.run('PRES-010', 'P0', '重启容器后旧会话仍在花名册（冷会话回填）', async () => {
    if (!args.restart) {
      return { status: STATUS.SKIP, detail: '未传 --restart；活 Agent 全清正是回填要覆盖的场景' }
    }
    execFileSync('docker', ['restart', CONTAINER], { stdio: 'inherit', timeout: 180_000 })
    await waitReady()
    auth = await loginAll(accounts)
    // 回填是**异步**的(启动延迟 3s + listSessions 落盘扫描),所以「重启后能看到旧会话」
    // 是有限时承诺,不是瞬时承诺:在窗口内轮询到即 PASS。窗口给 90s(远大于实测,
    // 也容得下磁盘慢的机器)。
    const outcome = await pollRoster(auth.a, S.a2, S.a1, 90_000)
    return verdict(outcome.found, `重启后 ${outcome.elapsedMs}ms 内花名册重新含 A1`, `90s 内未恢复 A1:${outcome.last}`
    )
  })

  // finish() 自己决定退出码;这里不再重复读写(否则二次 finish 会把报告写坏)。
  report.finish()
}

/* ────────────────────────────── 辅助 ────────────────────────────── */

/** 本实例是否有 adviser 插件行（读 profile 渲染产物;本地模式读 DSH_HOME）。 */
function serviceHasAdviser() {
  if (args.local) {
    const home = process.env.DSH_HOME
    if (typeof home !== 'string' || home === '') return false
    try {
      const profilesRoot = join(home, 'profiles')
      for (const entry of readdirSync(profilesRoot)) {
        const patch = join(profilesRoot, entry, 'cordis.patch.yml')
        if (existsSync(patch) && readFileSync(patch, 'utf8').includes('id: eterna-adviser')) return true
      }
    } catch {
      return false
    }
    return false
  }
  try {
    const out = execFileSync('docker', ['exec', CONTAINER, 'sh', '-c',
      'grep -l "eterna-adviser" /data/profiles/*/cordis.patch.yml 2>/dev/null | head -1'],
    { encoding: 'utf8', timeout: 30_000 })
    return out.trim() !== ''
  } catch {
    return false
  }
}

/**
 * 等子会话出现,取它的会话 id。
 *
 * ## 为什么从 `session/events` 改读花名册
 * 原实现扫 events 记录的 `header.origin === 'subagent'`,在本内核版本上**恒为空**:
 * 子会话自己的事件记录不发回父会话的 events 面(`records: 36` 里只有 subagent 工具
 * 调用,没有子会话头)。于是"模型派了子会话"被判成"模型没派"(SKIP),而子会话其实
 * 在花名册里(实测 `role= sub`,id 是**裸 uuid**,不带 `session-` 前缀)。
 *
 * 花名册是本功能的权威视图(它按父链/树根投影角色),所以直接问它:出现任一
 * 子会话条目即认为子会话已起来,并把它的 id 返回给调用方做投递验证。
 *
 * ## 角色枚举有两种形态,必须都用
 * `role` 在 **HTTP 视图**里是机器枚举 `'sub'`/`'main'`,在**工具返回值**(给模型看的)
 * 里才本地化成 `'子会话'`/`'主会话'`。原实现只认中文,于是脚本在子会话真的起来、
 * 真的在花名册里之后仍然判"模型没派"——PRES-004 连续多轮假 SKIP 就是这么来的
 * (2026-11-29 实证:`role:"sub"` 4 条摆在花名册里)。
 *
 * @returns 子会话 id;超时返回 undefined(由用例决定 SKIP 还是 FAIL)。
 */
async function waitForSubsession(cookie, parentSessionId, timeoutMs) {
  const t0 = Date.now()
  for (;;) {
    const snap = await snapshot(cookie, parentSessionId)
    const child = rosterEntries(snap.body)
      .map(entry => ({ id: String(entry.sessionId ?? ''), role: String(entry.role ?? '') }))
      .find(entry => entry.id !== '' && entry.id !== parentSessionId && (entry.role === 'sub' || entry.role === '子会话'))
    if (child !== undefined) return child.id
    if (Date.now() - t0 > timeoutMs) return undefined
    await sleep(2000)
  }
}

/** 等容器可服务「完整登录链」:健康探针只说明 web 在,不说明会话密钥/cookie 可用。 */
/**
 * 等某会话里出现匹配的工具调用,并返回其工具结果。
 *
 * @returns `{ name, isError, text }`;超时返回 undefined(不是抛出——由用例判 FAIL)。
 */
async function waitForToolCall(cookie, sessionId, namePattern, timeoutMs) {
  const t0 = Date.now()
  for (;;) {
    const page = await call(cookie, 'session/events', {
      request: { address: { kind: 'session', sessionId }, maxMessages: 500 },
    })
    const records = Array.isArray(page.value?.records) ? page.value.records : []
    const calls = records.filter(record => String(record.event?.type ?? '') === 'tool/call')
    const results = records.filter(record => String(record.event?.type ?? '') === 'tool/result')
    for (const entry of calls) {
      const name = String(entry.event?.data?.name ?? '')
      if (!namePattern.test(name)) continue
      // 找同名 callId 的结果（同一步内成对出现）
      const callId = entry.event?.data?.callId
      const result = results.find(item => String(item.event?.data?.message?.source?.callId ?? '') === String(callId))
      const text = result === undefined ? '' : JSON.stringify(result.event?.data?.message?.content ?? '').slice(0, 400)
      if (result === undefined) {
        // 调用发生但结果还没落盘：继续等
        break
      }
      return { name, isError: result.event?.data?.message?.isError === true, text }
    }
    if (Date.now() - t0 > timeoutMs) return undefined
    await sleep(3000)
  }
}

async function waitReady() {
  const t0 = Date.now()
  for (;;) {
    try {
      await getJson(BASE, '/', { timeoutMs: 5000 })
      return
    } catch {
      if (Date.now() - t0 > 180_000) throw new Error('容器重启后未恢复健康')
      await sleep(2000)
    }
  }
}

/**
 * 轮询花名册直到出现目标会话(回填是异步预热,给窗口而不是要求瞬时)。
 *
 * @returns found/elapsedMs/last(最后一次响应摘要,失败时作证据)。
 */
async function pollRoster(cookie, viewerSessionId, targetSessionId, timeoutMs) {
  const t0 = Date.now()
  let last = '无响应'
  for (;;) {
    const snap = await snapshot(cookie, viewerSessionId)
    if (snap.status === 200) {
      last = `200 / ${rosterEntries(snap.body).length} 条`
      if (rosterHas(snap.body, targetSessionId)) return { found: true, elapsedMs: Date.now() - t0, last }
    } else {
      last = `${snap.status} ${shape(snap.text)}`
    }
    if (Date.now() - t0 > timeoutMs) return { found: false, elapsedMs: Date.now() - t0, last }
    await sleep(3000)
  }
}

main().catch((error) => {
  // 只在一个地方收口异常:先记一条 FAIL 再 finish(exitCode 由 finish 决定)。
  report.add('PRES-999', 'P0', STATUS.FAIL, '脚本异常', error instanceof Error ? error.message : String(error))
  report.finish()
})
