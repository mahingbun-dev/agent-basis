#!/usr/bin/env node
/**
 * 任务看板（board）E2E 验证脚本 —— 独立测试容器，绝不碰生产。
 *
 * ## 断言口径：数据面，不是模型措辞
 * 判定全部落在 access 端点的 status/body 与库回读事实上。模型回合非确定，
 * 拿它做断言会得到「今天绿明天红」的假信号。
 *
 * ## 覆盖
 *   BOARD-001  个人空间物理隔离（A 可见 / B 0 命中）
 *   BOARD-002  邀 B（editor）→ 待接受 → 接受后共读同一条任务
 *   BOARD-003  B 改状态 → A 读到新 rev
 *   BOARD-004  非成员访问看板 → 404（不泄漏存在性）
 *   BOARD-005  只读成员写 → 403
 *   BOARD-006  移除成员后立即 404
 *   BOARD-007  邀请链接单次使用（第二次 400）
 *   BOARD-008  一句话解析落库（日期/优先级/标题）
 *   BOARD-009  重复任务只有一条 + 完成即滚到下一次(不新增行)
 *   BOARD-010  到期提醒按天去重（同一天最多一条站内通知）
 *   BOARD-011  拖拽端点（改状态 / 改排期日）
 *   BOARD-012  无 eterna_session cookie → 401
 *   BOARD-013  乐观锁冲突 → 409
 *   BOARD-014  一句话解析时刻与重复锚点(「每周五晚上复盘周进度」)
 *
 * ## 明明不做
 *   - 模型是否「先 board_list 再改」（提示词纪律，非数据面）
 *   - 浏览器 UI 交互（走 packages/board 的 harness + 实现截图）
 *
 * 用法：
 *   node scripts/verify-board-e2e.mjs \
 *     --base http://127.0.0.1:3140 \
 *     --container eterna-board-e2e \
 *     --accounts-file ~/eterna-data/test-board-e2e/.test-accounts.json \
 *     [--json artifacts/board-e2e/report.json]
 *
 * ## 容器必须与生产同构（两条容易漏）
 * 1. `-w /data`（= $DSH_HOME）：否则 governance 读不到规则，`board_*` 落
 *    default: ask，「完全权限」预设会把 ask 确定性自动拒。
 * 2. 规则文件带 `allow-board` 段（docker/profile/governance.rules.yml 已列）。
 *
 * 参考启动：
 *   docker run -d --name eterna-board-e2e -w /data \
 *     -p 3140:8080 -p 9340:9310 \
 *     -v $PWD/docker/profile/cordis.patch.yml.template:/repo/docker/profile/cordis.patch.yml.template:ro \
 *     -v ~/eterna-data/test-board-e2e/e1:/data:rw \
 *     -e DSH_HOME=/data -e DSH_AGENTS_HOME=/data/agents -e ETERNA_FORM=web \
 *     -e ETERNA_ACCESS_ADMIN_USER=<admin> -e ETERNA_ACCESS_ADMIN_PASSWORD=<pw> \
 *     -e ETERNA_TRUSTED_HOST='127.0.0.1:3140 localhost:3140' \
 *     eterna-agent:board-e2e1
 *
 * 凭据只从 0600 账号文件读入内存，不打印。
 *
 * 本地隔离实例模式（WP3.4 修复：不再要求 docker 容器与旧版 cookie 契约）：
 *   DSH_BOOT_TOKEN=<启动日志 token> node scripts/verify-board-e2e.mjs \
 *     --local --base http://127.0.0.1:<port> \
 *     --accounts-file <0600 账号文件> [--json <report.json>]
 *   账号文件兼容两种形状：4 项数组 [admin, alice, bob, carol]，或对象
 *   { admin, alice|user_a, bob|user_b, carol|user_c }。浏览器会话按双 cookie
 *   （官方 dsh-auth + 产品 eterna_session）登录；access 全局限速 429 时退避重试。
 */
import { existsSync, readFileSync } from 'node:fs'
import {
  STATUS,
  Report,
  bootTokenFromContainer,
  bootstrapDshSession,
  login,
  parseArgs,
  request,
  verdict,
} from './rc5-test-client.mjs'

const API = '/access/api/board/'
const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms))

/** access 全局窗口按 IP 限速：测试脚本高频请求遇 429 退避重试（不改变判定）。 */
async function requestRetry(url, options) {
  let response = await request(url, options)
  for (let attempt = 0; attempt < 20 && response.status === 429; attempt += 1) {
    await sleep(3000)
    response = await request(url, options)
  }
  return response
}

/** POST 一个 board 端点。 */
async function call(base, cookie, action, body = {}) {
  const response = await requestRetry(`${base}${API}${action}`, {
    method: 'POST',
    cookie,
    body: JSON.stringify(body),
  })
  let parsed
  try {
    parsed = response.text === '' ? undefined : JSON.parse(response.text)
  } catch {
    parsed = undefined
  }
  return { status: response.status, body: parsed }
}

async function requestRetryLogin(base, account, password) {
  let session = await login(base, account, password)
  for (let attempt = 0; attempt < 10 && session.status === 429; attempt += 1) {
    await sleep(3000)
    session = await login(base, account, password)
  }
  if (session.status !== 200 || session.cookie === '') {
    throw new Error(`登录失败: ${account} status=${session.status}`)
  }
  return session
}

/** 账号文件（兼容数组与对象形状；至少 4 个账号：admin + 3 个普通账号）。 */
function loadBoardAccounts(file) {
  if (!existsSync(file)) throw new Error(`测试账号文件不存在: ${file}（0600）`)
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  let list
  if (Array.isArray(parsed)) list = parsed
  else if (Array.isArray(parsed?.accounts)) list = parsed.accounts
  else {
    list = [
      parsed?.admin,
      parsed?.alice ?? parsed?.user_a,
      parsed?.bob ?? parsed?.user_b,
      parsed?.carol ?? parsed?.user_c,
    ]
  }
  if (list.length < 4) throw new Error('账号文件至少需要 4 个账号（admin + 3 个普通账号）')
  for (const item of list.slice(0, 4)) {
    if (typeof item?.account !== 'string' || typeof item?.password !== 'string') {
      throw new Error('账号文件条目缺 account/password')
    }
  }
  return list.slice(0, 4)
}

/** 北京日期(ymd;offsetDays 可为负)。 */
function beijingDay(offsetDays = 0) {
  const date = new Date(Date.now() + 8 * 3600_000 + offsetDays * 86_400_000)
  const pad = value => String(value).padStart(2, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

async function main() {
  const args = parseArgs(process.argv.slice(2), {
    base: 'http://127.0.0.1:3140',
    container: 'eterna-board-e2e',
    'accounts-file': '',
    json: '',
    local: false,
  })
  const base = String(args.base).replace(/\/$/, '')
  const accounts = loadBoardAccounts(String(args['accounts-file']))
  const [admin, alice, bob, carol] = accounts

  const report = new Report({
    suite: 'board-e2e',
    env: { base, container: String(args.container), local: Boolean(args.local) },
    ...args.json === '' ? {} : { out: String(args.json) },
  })

  // 本地隔离实例经 DSH_BOOT_TOKEN 传 boot token（不落 argv/日志）；容器模式仍读 docker logs。
  const envToken = process.env.DSH_BOOT_TOKEN
  const bootToken = typeof envToken === 'string' && envToken !== ''
    ? envToken
    : (args.local === true ? '' : bootTokenFromContainer(String(args.container)))
  if (bootToken === '') throw new Error('本地模式缺少 DSH_BOOT_TOKEN 环境变量')
  const dshCookie = await bootstrapDshSession(base, bootToken)

  const cookies = {}
  for (const account of [admin, alice, bob, carol]) {
    const session = await requestRetryLogin(base, account.account, account.password)
    cookies[account.account] = `${dshCookie}; ${session.cookie}`
  }
  const A = cookies[alice.account]
  const B = cookies[bob.account]
  const C = cookies[carol.account]

  const board = await call(base, A, 'board-create', { name: 'E2E 发布看板' })
  const boardId = board.body?.id
  await report.run('BOARD-000', 'P0', '建共享看板', () =>
    verdict(board.status === 200 && typeof boardId === 'string', '看板已创建', `status=${board.status}`))

  const today = beijingDay(0)
  const tomorrow = beijingDay(1)

  await report.run('BOARD-001', 'P0', '个人空间物理隔离', async () => {
    const created = await call(base, A, 'quick-add', { text: '明天 个人任务' })
    const seenByA = await call(base, A, 'snapshot', { board: null })
    const seenByB = await call(base, B, 'snapshot', { board: null })
    const visible = (seenByA.body?.tasks ?? []).some(task => task.id === created.body?.task?.id)
    return verdict(
      created.status === 200 && visible && (seenByB.body?.tasks ?? []).length === 0,
      'A 可见、B 0 命中',
      `created=${created.status} visible=${visible} bCount=${(seenByB.body?.tasks ?? []).length}`,
    )
  })

  await report.run('BOARD-002', 'P0', '邀请→接受→共读同一条任务', async () => {
    const invited = await call(base, A, 'board-share', { board: boardId, account: bob.account, role: 'editor' })
    const pending = await call(base, B, 'snapshot', { board: null })
    const accepted = await call(base, B, 'board-accept', { board: boardId })
    const task = await call(base, A, 'task-save', {
      board: boardId,
      fields: { title: '写发布说明', scheduledOn: tomorrow, priority: 1 },
    })
    const bobView = await call(base, B, 'snapshot', { board: boardId })
    const shared = (bobView.body?.tasks ?? []).some(item => item.id === task.body?.id)
    return verdict(
      invited.status === 200
      && (pending.body?.pendingInvites ?? []).some(item => item.boardId === boardId)
      && accepted.status === 200
      && shared,
      '邀请/待接受/共读均成立',
      `invite=${invited.status} pending=${(pending.body?.pendingInvites ?? []).length} accept=${accepted.status} shared=${shared}`,
    )
  })

  await report.run('BOARD-003', 'P0', 'editor 改状态后 rev 同步', async () => {
    const snapshot = await call(base, A, 'snapshot', { board: boardId })
    const task = (snapshot.body?.tasks ?? [])[0]
    if (task === undefined) return verdict(false, '', '看板里没有任务')
    const moved = await call(base, B, 'task-move', { id: task.id, board: boardId, status: 'doing', expectedRev: task.rev })
    const after = await call(base, A, 'snapshot', { board: boardId })
    const latest = (after.body?.tasks ?? []).find(item => item.id === task.id)
    return verdict(latest?.rev === moved.body?.rev && latest?.status === 'doing', 'rev 与状态同步', `rev=${latest?.rev}`)
  })

  await report.run('BOARD-004', 'P0', '非成员 404', async () => {
    const outsider = await call(base, C, 'snapshot', { board: boardId })
    return verdict(outsider.status === 404, '404 且不泄漏存在性', `status=${outsider.status}`)
  })

  await report.run('BOARD-005', 'P0', '只读成员写 403', async () => {
    await call(base, A, 'board-share', { board: boardId, account: carol.account, role: 'viewer' })
    await call(base, C, 'board-accept', { board: boardId })
    const write = await call(base, C, 'task-save', { board: boardId, fields: { title: '越权写' } })
    return verdict(write.status === 403, '403', `status=${write.status}`)
  })

  await report.run('BOARD-006', 'P0', '移除成员后立即 404', async () => {
    await call(base, A, 'board-member-remove', { board: boardId, account: bob.account })
    const revoked = await call(base, B, 'snapshot', { board: boardId })
    return verdict(revoked.status === 404, '404', `status=${revoked.status}`)
  })

  await report.run('BOARD-007', 'P1', '邀请链接单次使用', async () => {
    const link = await call(base, A, 'board-invite-link', { board: boardId, role: 'editor' })
    const joined = await call(base, B, 'board-join', { token: link.body?.token })
    const reused = await call(base, C, 'board-join', { token: link.body?.token })
    return verdict(link.status === 200 && joined.status === 200 && reused.status === 400, '第二次 400', `joined=${joined.status} reused=${reused.status}`)
  })

  await report.run('BOARD-008', 'P0', '一句话解析落库', async () => {
    const parsed = await call(base, A, 'quick-add', { text: '明天 重要 交周报', board: null })
    const ok = parsed.status === 200
      && parsed.body?.parsed?.scheduledOn === tomorrow
      && parsed.body?.parsed?.priority === 1
      && parsed.body?.task?.title === '交周报'
    return verdict(ok, '日期/优先级/标题正确', JSON.stringify(parsed.body?.parsed ?? null))
  })

  await report.run('BOARD-009', 'P1', '重复任务只有一条 + 完成即滚动', async () => {
    const recurring = await call(base, A, 'task-save', {
      board: null,
      fields: { title: '每周同步', scheduledOn: today, repeat: 'weekly' },
    })
    const first = await call(base, A, 'snapshot', { board: null })
    const countOf = snapshot => (snapshot.body?.tasks ?? []).filter(item => item.title === '每周同步').length
    const rolled = await call(base, A, 'task-move', { id: recurring.body?.id, board: null, status: 'done' })
    const second = await call(base, A, 'snapshot', { board: null })
    const ok = countOf(first) === 1
      && countOf(second) === 1
      && rolled.body?.status === 'todo'
      && rolled.body?.repeatDoneCount === 1
      && rolled.body?.scheduledOn > today
    return verdict(ok, '两次快照各 1 条;完成后仍 1 条且滚到未来', JSON.stringify({
      before: countOf(first), after: countOf(second), status: rolled.body?.status,
      next: rolled.body?.scheduledOn, count: rolled.body?.repeatDoneCount,
    }))
  })

  await report.run('BOARD-010', 'P1', '到期提醒按天去重', async () => {
    await call(base, A, 'task-save', { board: null, fields: { title: '今天到期', dueOn: today } })
    await call(base, A, 'snapshot', { board: null })
    await call(base, A, 'snapshot', { board: null })
    const response = await requestRetry(`${base}/api/notifications`, { method: 'POST', cookie: A, body: '{}' })
    let items = []
    try {
      items = JSON.parse(response.text)?.result?.value?.items ?? []
    } catch {
      items = []
    }
    const reminders = items.filter(item => String(item?.kind ?? '').startsWith('board.'))
    return verdict(reminders.length <= 1, '同一天最多一条', `count=${reminders.length}`)
  })

  await report.run('BOARD-011', 'P0', '拖拽端点(改状态/改排期日)', async () => {
    const snapshot = await call(base, A, 'snapshot', { board: null })
    const task = (snapshot.body?.tasks ?? [])[0]
    if (task === undefined) return verdict(false, '', '个人空间没有任务')
    const toDoing = await call(base, A, 'task-move', { id: task.id, board: null, status: 'doing' })
    const toDate = await call(base, A, 'task-move', { id: task.id, board: null, scheduledOn: tomorrow })
    return verdict(toDoing.body?.status === 'doing' && toDate.body?.scheduledOn === tomorrow, '状态与排期均生效')
  })

  await report.run('BOARD-012', 'P0', '无会话 401', async () => {
    const anonymous = await call(base, '', 'snapshot', { board: null })
    return verdict(anonymous.status === 401, '401', `status=${anonymous.status}`)
  })

  await report.run('BOARD-013', 'P1', '乐观锁冲突 409', async () => {
    const snapshot = await call(base, A, 'snapshot', { board: null })
    const task = (snapshot.body?.tasks ?? [])[0]
    if (task === undefined) return verdict(false, '', '个人空间没有任务')
    const conflict = await call(base, A, 'task-save', {
      id: task.id,
      board: null,
      expectedRev: task.rev - 1,
      fields: { title: '过期版本写' },
    })
    return verdict(conflict.status === 409, '409', `status=${conflict.status}`)
  })

  await report.run('BOARD-014', 'P0', '一句话解析时刻与重复锚点', async () => {
    const parsed = await call(base, A, 'quick-add', { text: '每周五晚上复盘周进度', board: null })
    const body = parsed.body ?? {}
    const ok = parsed.status === 200
      && body.parsed?.title === '复盘周进度'
      && body.parsed?.repeat === 'weekly'
      && body.parsed?.scheduledTime === '20:00'
      && body.task?.scheduledOn === body.parsed?.scheduledOn
      && body.task?.repeatAnchorOn === body.parsed?.scheduledOn
    return verdict(ok, '标题干净/每周五/20:00/锚点落库', JSON.stringify({ parsed: body.parsed ?? null, task: body.task ?? null }))
  })

  report.add('INFO', 'P3', STATUS.SKIP, '模型是否按纪律先 board_list(提示词工程,非数据面)')
  process.exitCode = report.finish()
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
