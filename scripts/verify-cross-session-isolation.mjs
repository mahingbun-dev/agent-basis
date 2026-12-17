#!/usr/bin/env node
/**
 * WP3.4 跨会话隔离 E2E 验证（rc.2 阶段 3；64 号计划 WP3.4 / 63 号 §8.1 #14 #15 #16）。
 *
 * 验证三件事（双账号强验证，web/super 活体 + embed headless，全部独立测试 home）：
 *  1. session_send_message 默认不可用：web/super/embed 配置/运行断言——
 *     源模板与开发档行显式 disabled:true、composed dump-config 禁用、pluginInventory
 *     宿主树与全部预设无启用行、活体模型回合下发工具名单纯无 session_send_message。
 *  2. session-reference 无跨账号候选/快照：候选 RPC 404（服务未装载）；
 *     模型提示词带他账号会话 URI（dsh-session:<id>）时不注入 <referenced-sessions>、
 *     不出现 B 账号私有会话文本；静态配置禁用/缺席。
 *  3. presence 授权边界：跨账号投递 403（审计 cross-tenant）、参谋会话不入花名册且
 *     投递 403（adviser-reserved）、子→外部主 403（sub-to-foreign-main-disabled）、
 *     跨账号/不存在会话 404 同形不泄漏存在性、跨账号/伪造会话 id 不得劫持
 *     （session/create reuseId 剥离）、allowSubToForeignMain 不能经 HTTP 白名单改写。
 *  4. D7 高风险默认行禁用/隔离断言：源模板/开发档 disabled:true、活体 pluginInventory
 *     宿主树与预设均无启用行（remote-connection/schedule/账号面等）。
 *  5. 上游 owner-trust 精确 fetch 路由归属（WP3.5 追加）：session.markdown/export/
 *     uploadFileBinary、changes.summary/diff/open、present.open 按会话账本归属收口
 *     （A↔B 404、本人 200、匿名/仅官方 401）；present.host 仅 admin（普通 403）。
 *
 * 模型面用本地回环 OpenAI 兼容 SSE mock（OS 随机端口 + 子进程 dummy key），
 * 不访问外网、不读取 .secrets、不打印/落盘启动 token/密码/cookie。
 * 不触碰生产部署/容器/数据卷；测试 home 全在 gitignored tmp/ 下。
 *
 * 用法：
 *   node scripts/verify-cross-session-isolation.mjs [--out tmp/.../report.json]
 *   WP34_CSI_ROOT 可覆盖测试 home 根目录（默认 <repo>/tmp/verify-cross-session-isolation）
 *   退出码 0 = 全部断言通过。
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveTargetDshVersion } from './dsh-target-version.mjs'
import {
  Report,
  STATUS,
  bootstrapDshSession,
  login,
  parseArgs,
  redact,
  request,
  rpc,
  verdict,
} from './rc5-test-client.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TARGET_DSH_VERSION = resolveTargetDshVersion(repoRoot, { allowEnvOverride: false })
const dshBin = join(repoRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const workRoot = resolve(process.env.WP34_CSI_ROOT ?? join(repoRoot, 'tmp', 'verify-cross-session-isolation'))
const args = parseArgs(process.argv.slice(2), { out: '' })
const report = new Report({
  suite: 'cross-session-isolation',
  env: {
    node: process.version,
    profiles: ['super', 'web', 'embed'],
    model: 'local loopback OpenAI-compatible SSE mock (dummy key only in child env)',
    isolatedHomeRoot: 'tmp/verify-cross-session-isolation (gitignored)',
  },
  ...args.out === '' ? {} : { out: String(args.out) },
})

// 一次性本地测试账号：密码每次运行随机生成，不落盘/不写被跟踪文件。
const ADMIN = { account: 'wp34-admin', password: `Wp34-Admin-${randomBytes(12).toString('hex')}!` }
const ACCOUNT_A = { account: 'wp34-alice', password: `Wp34-Alice-${randomBytes(12).toString('hex')}!` }
const ACCOUNT_B = { account: 'wp34-bob', password: `Wp34-Bob-${randomBytes(12).toString('hex')}!` }
const DUMMY_KEY = 'dummy-wp34'
const PRESENCE_TOOLS = ['presence_ack', 'presence_check', 'presence_declare', 'presence_inbox', 'presence_list', 'presence_reply', 'presence_send']
const SESSION_QUERY_TOOLS = ['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read']

const BASE_PACKAGES = ['glue', 'llm-doctor', 'brand', 'panel', 'prompt-studio', 'access', 'usage-stats', 'compaction', 'attachments', 'memory', 'governance', 'knowledge-admin', 'adviser', 'session-eval', 'presence', 'board', 'domain-expert', 'mobile', 'imagegen']
const SUPER_PACKAGES = ['tasks', 'channels', 'interact', 'workbench', 'toolkit']

const WEB_SUPER_FILES = [
  'docker/profile/cordis.patch.yml.template',
  'docker/profile/cordis.super.patch.yml.template',
  'profiles/eterna-web/cordis.patch.yml',
  'profiles/eterna-super/cordis.patch.yml',
]
const BASE_POLICY_FILES = [
  'profiles/eterna-embed/cordis.patch.yml',
  'docker/profile/cordis.acp.patch.yml.template',
  'packages/tasks/cordis.patch.yml',
]
const ALL_POLICY_FILES = [...WEB_SUPER_FILES, ...BASE_POLICY_FILES]
const CROSS_SESSION_ROWS = ['session-reference', 'tool-session-control']
// D7 高风险默认行（与 scripts/check-profile-sync.mjs WP14_WEB_SUPER_DISABLED_ROWS 同源）。
const D7_WEB_SUPER_DISABLED_ROWS = [
  'remote-connection', 'device-hub', 'ui-device-info',
  'cli-account', 'mcp-account',
  'schedule', 'ui-schedule',
  'action-cards', 'client-ui-action-cards',
  'creation-recommendations', 'client-ui-creation-recommendations',
  'plugin-recommendations', 'client-ui-plugin-recommendations',
  'session-reference', 'tool-session-control',
  'ui-cua', 'cua-runtime',
  'authorization', 'deepseek-account', 'llm-deepseek', 'llm-deepseek-account',
  'ui-settings-account', 'ui-account-notifications', 'workspace-dependencies',
]
const D7_WEB_SUPER_ACTIVE_ROWS = ['authentication-token', 'deepseek-auth', 'working-directory-context', 'deepseek-chat-import']
const D7_BASE_DISABLED_ROWS = ['cli-account', 'llm-deepseek', 'llm-deepseek-account']
const D7_BASE_ACTIVE_ROWS = ['deepseek-auth', 'working-directory-context']

const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms))
const cleanEnv = () => {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(DSH_|ETERNA_|MIMO_|DEEPSEEK_|BIGMODEL_|OPENDESIGN_)/.test(key)) delete env[key]
    if (/^(https?_proxy|all_proxy)$/i.test(key)) delete env[key]
  }
  return env
}

/* ------------------------------------------------------------------ 配置行工具 */

function allRowBlocks(text, id) {
  const lines = text.split(/\r?\n/)
  const out = []
  const head = new RegExp(`^(\\s*)- id:\\s*${id}\\s*$`)
  for (let i = 0; i < lines.length; i += 1) {
    const match = head.exec(lines[i])
    if (match === null) continue
    const indent = match[1].length
    const block = [lines[i]]
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextRow = /^(\s*)- id:\s*\S+\s*$/.exec(lines[j])
      if (nextRow !== null && nextRow[1].length <= indent) break
      if (indent === 0 && /^- /.test(lines[j])) break
      block.push(lines[j])
    }
    out.push({ line: i + 1, indent, block })
  }
  return out
}

const topRowBlocks = (text, id) => allRowBlocks(text, id).filter(entry => entry.indent === 0)
const hasDisabledTrue = block => block.some(line => /^\s+disabled:\s*true\s*$/.test(line))
const hasDisabledFalse = block => block.some(line => /^\s+disabled:\s*false\s*$/.test(line))
const nonCommentLines = text => text.split(/\r?\n/).filter(line => !/^\s*#/.test(line))

function parseDumpRows(text) {
  const rows = new Map()
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^- id:\s*(\S+)\s*$/.exec(lines[i])
    if (match === null) continue
    const id = match[1]
    const block = [lines[i]]
    for (let j = i + 1; j < lines.length; j += 1) {
      if (/^- /.test(lines[j]) || /^# /.test(lines[j])) break
      block.push(lines[j])
    }
    if (!rows.has(id)) rows.set(id, [])
    rows.get(id).push(block)
  }
  return rows
}

/** 在 dump-config 文本中定位任意缩进的 `- id:` 行块(隔离组子行缩进在 config 内)。 */
function nestedDumpRowDisabled(text, id) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex(line => new RegExp(`^\\s*- id:\\s*${id}\\s*$`).test(line))
  if (start < 0) return false
  const indent = (lines[start].match(/^\s*/) ?? [''])[0].length
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\s*#/.test(line)) return false
    const nextIndent = (line.match(/^\s*/) ?? [''])[0].length
    if (nextIndent <= indent && /^\s*- /.test(line)) return false
    if (/^\s*disabled:\s*true\s*$/.test(line)) return true
  }
  return false
}

function materializeProfile(profile, home) {
  const spec = profile === 'super'
    ? {
        profileName: 'eterna-super',
        template: 'docker/profile/cordis.super.patch.yml.template',
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-web-app',
          '@deepseek-ai/dsh-experimental-session-search',
          '@deepseek-ai/dsh-experimental-plugin-market-bundle',
          '@deepseek-ai/dsh-experimental-terminal-bundle',
        ],
        packages: [...BASE_PACKAGES, ...SUPER_PACKAGES],
      }
    : {
        profileName: 'eterna-web',
        template: 'docker/profile/cordis.patch.yml.template',
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-web-app',
          '@deepseek-ai/dsh-experimental-session-search',
          '@deepseek-ai/dsh-experimental-plugin-market-bundle',
          '@deepseek-ai/dsh-experimental-terminal-bundle',
        ],
        packages: [...BASE_PACKAGES],
      }
  const profileDir = join(home, 'profiles', spec.profileName)
  rmSync(profileDir, { recursive: true, force: true })
  mkdirSync(join(profileDir, 'node_modules', '@eterna'), { recursive: true })
  mkdirSync(join(profileDir, 'node_modules', '@deepseek-ai'), { recursive: true })
  const dshFamilyDir = resolve(dirname(dshBin), '..', '..')
  const pnpmStore = join(repoRoot, 'node_modules', '.pnpm')
  const findPkg = name => {
    // 只认同 TARGET_DSH_VERSION（.pnpm 可能残留旧版目录；旧版会被宿主按不兼容裁行）。
    const prefix = `@deepseek-ai+${name}@${TARGET_DSH_VERSION}`
    const versionScoped = existsSync(pnpmStore)
      ? readdirSync(pnpmStore).filter(entry => entry === prefix || entry.startsWith(`${prefix}_`) || entry.startsWith(`${prefix}(`))
        .map(entry => join(pnpmStore, entry, 'node_modules', '@deepseek-ai', name))
      : []
    return [join(dshFamilyDir, name), ...versionScoped].find(dir => existsSync(join(dir, 'package.json')))
  }
  for (const name of ['dsh-agent-preset', 'dsh-mcp-client', 'dsh-tool-session-query']) {
    const dir = findPkg(name)
    if (dir !== undefined) symlinkSync(dir, join(profileDir, 'node_modules', '@deepseek-ai', name), 'dir')
  }
  for (const pkg of spec.packages) {
    const dir = join(repoRoot, 'packages', pkg)
    if (existsSync(dir)) symlinkSync(dir, join(profileDir, 'node_modules', '@eterna', pkg), 'dir')
  }
  symlinkSync(join(repoRoot, 'packages', 'brand'), join(profileDir, 'node_modules', '@eterna', 'creation-skills'), 'dir')
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({
    name: `dsh-profile-${spec.profileName}`, private: true,
    dsh: { profile: { bundles: spec.bundles } },
  }, null, 2)}\n`)
  writeFileSync(join(profileDir, 'cordis.yml'), '[]\n')
  const template = readFileSync(join(repoRoot, spec.template), 'utf8').replaceAll('__ETERNA_RELAY_TOKEN__', 'wp34-e2e-token')
  const baseURLAnchor = 'baseURL: https://api.xiaomimimo.com/v1'
  if (!template.includes(baseURLAnchor)) throw new Error(`${spec.template} 缺少 mimo baseURL 锚点，无法在测试 home 注入本地 mock`)
  const patched = template.replace(baseURLAnchor, "baseURL: !!js process.env.MIMO_BASE_URL ?? 'https://api.xiaomimimo.com/v1'")
  writeFileSync(join(profileDir, 'cordis.patch.yml'), patched)
  return { profileName: spec.profileName, profileDir }
}

function materializeEmbed(home) {
  const profileDir = join(home, 'profiles', 'eterna-embed')
  rmSync(profileDir, { recursive: true, force: true })
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-eterna-embed', private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } },
  }, null, 2)}\n`)
  writeFileSync(join(profileDir, 'cordis.yml'), '[]\n')
  copyFileSync(join(repoRoot, 'profiles', 'eterna-embed', 'cordis.patch.yml'), join(profileDir, 'cordis.patch.yml'))
  mkdirSync(join(home, 'workspace'), { recursive: true })
  return { profileName: 'eterna-embed', profileDir }
}

function dumpConfig(home, profileName) {
  const result = spawnSync(process.execPath, [dshBin, '--profile', profileName, '--dump-config'], {
    cwd: home,
    env: { ...cleanEnv(), DSH_HOME: home },
    encoding: 'utf8',
    timeout: 60_000,
  })
  if (result.status !== 0) {
    throw new Error(`--dump-config 失败 profile=${profileName} exit=${result.status} ${redact(result.stderr ?? '').slice(-400)}`)
  }
  return { text: result.stdout, rows: parseDumpRows(result.stdout) }
}

/* ------------------------------------------------------------------ 本地 mock LLM */

async function startMockLlm() {
  const requests = []
  const sensitiveMarkers = []
  const server = createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', piece => { raw += piece })
    req.on('end', () => {
      if (req.method === 'GET' && /\/models/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'mimo-v2.6-pro', object: 'model' }, { id: 'deepseek-flash', object: 'model' }] }))
        return
      }
      let body = {}
      try { body = JSON.parse(raw) } catch { /* ignore */ }
      const messages = Array.isArray(body.messages) ? body.messages : []
      const tools = Array.isArray(body.tools) ? body.tools.map(tool => tool?.function?.name ?? tool?.name ?? '') : []
      const textOf = (message) => typeof message?.content === 'string'
        ? message.content
        : Array.isArray(message?.content) ? message.content.map(part => part?.text ?? '').join('') : ''
      const allText = messages.map(textOf).join('\n')
      const lastText = allText
      const lastUserIndex = messages.map(message => message.role).lastIndexOf('user')
      const lastUserText = lastUserIndex >= 0 ? textOf(messages[lastUserIndex]) : allText
      const tailMessages = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : []
      const toolMessages = messages.filter(message => message.role === 'tool').length
      const assistantToolCalls = messages.filter(message => message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0).length
      const tailToolMessages = tailMessages.filter(message => message.role === 'tool').length
      const tailAssistantToolCalls = tailMessages.filter(message => message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0).length
      const toolResultParts = messages.filter(message => message.role === 'tool').map(textOf)
      const toolResultText = toolResultParts.join('\n')
      const lastToolResultText = toolResultParts.at(-1) ?? ''
      const entry = {
        index: requests.length + 1,
        model: body.model,
        toolCount: tools.length,
        tools,
        hasSessionSendMessage: tools.includes('session_send_message'),
        hasForbiddenSessionTool: tools.some(name => /session[_-]?(reference|send)/i.test(name)),
        hasSubagent: tools.includes('subagent'),
        teamTools: tools.filter(name => /^team[_-]/.test(name)),
        presenceTools: tools.filter(name => name.startsWith('presence_')),
        containsReferencedSessions: /<referenced-sessions>|## Referenced sessions/.test(raw),
        sensitiveHits: sensitiveMarkers.filter(markerValue => raw.includes(markerValue)).length,
        toolResultText,
        lastToolResultText,
        lastUserText: lastUserText.slice(0, 160),
        action: 'final',
      }
      requests.push(entry)
      const model = typeof body.model === 'string' && body.model !== '' ? body.model : 'mimo-v2.6-pro'
      const sse = frames => frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
      const chunk = (delta, finishReason) => ({ id: `chatcmpl-wp34-${entry.index}`, object: 'chat.completion.chunk', created: 1766000000, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })
      const usage = () => ({ id: `chatcmpl-wp34-${entry.index}`, object: 'chat.completion.chunk', created: 1766000000, model, choices: [], usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } })
      const sendFinal = () => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.end(sse([chunk({ role: 'assistant', content: null }, null), chunk({ content: 'ok' }, null), chunk({}, 'stop'), usage()]))
      }
      const sendToolCall = (name, argsValue) => {
        entry.action = `tool-call-${name}`
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.end(sse([
          chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_wp34_${entry.index}`, type: 'function', function: { name, arguments: JSON.stringify(argsValue) } }] }, null),
          chunk({}, 'tool_calls'),
          usage(),
        ]))
      }
      const spawnWanted = lastText.includes('WP34_SPAWN_SUBAGENT')
        && toolMessages === 0 && assistantToolCalls === 0 && tools.includes('subagent')
      if (spawnWanted) {
        sendToolCall('subagent', { description: 'wp34 isolation child', name: 'wp34-child', prompt: 'Reply with ok only.' })
        return
      }
      const userTexts = messages.filter(message => message.role === 'user').map(textOf)
      const searchMarker = [...userTexts].reverse()
        .map(text => /WP34_SEARCH_TOOL\s+([A-Za-z0-9_-]+)/.exec(text)?.[1])
        .find(value => value !== undefined)
      const searchWanted = searchMarker !== undefined
        && tailToolMessages === 0 && tailAssistantToolCalls === 0 && tools.includes('session_search')
      if (searchWanted) {
        sendToolCall('session_search', { query: searchMarker })
        return
      }
      sendFinal()
    })
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const port = server.address().port
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    sensitiveMarkers,
    close: async () => { await new Promise(resolveClose => { server.closeAllConnections(); server.close(() => resolveClose()) }) },
  }
}

/* ------------------------------------------------------------------ 宿主与 HTTP */

async function startHost({ profile, home, logPath, mock }) {
  rmSync(home, { recursive: true, force: true })
  mkdirSync(join(home, 'access'), { recursive: true })
  mkdirSync(join(home, 'workspaces'), { recursive: true })
  mkdirSync(join(home, '.eterna'), { recursive: true })
  copyFileSync(join(repoRoot, 'docker', 'profile', 'governance.rules.yml'), join(home, '.eterna', 'governance.rules.yml'))
  const { profileName } = materializeProfile(profile, home)
  const env = {
    ...cleanEnv(),
    DSH_HOME: home,
    ETERNA_ACCESS_DIR: join(home, 'access'),
    ETERNA_TENANT_ROOT: join(home, 'workspaces'),
    ETERNA_ACCESS_ADMIN_USER: ADMIN.account,
    ETERNA_ACCESS_ADMIN_PASSWORD: ADMIN.password,
    MIMO_BASE_URL: mock.baseURL,
    MIMO_API_KEY: DUMMY_KEY,
    DEEPSEEK_API_KEY: DUMMY_KEY,
    BIGMODEL_API_KEY: DUMMY_KEY,
    OPENDESIGN_API_KEY: DUMMY_KEY,
  }
  const child = spawn(process.execPath, [dshBin, '--profile', profileName, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const output = []
  const writeLog = () => writeFileSync(logPath, redact(output.join('')), { mode: 0o600 })
  const collect = (piece) => { output.push(piece.toString('utf8')); writeLog() }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  let base
  let bootToken
  await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`宿主启动超时 profile=${profile}\n${redact(output.join('')).slice(-1200)}`)), 120_000)
    const checkReady = () => {
      const match = output.join('').match(/^dsh web: (\S+)$/m)
      if (match === null) return
      const url = new URL(match[1])
      const token = url.searchParams.get('token')
      if (token === null || token === '') return
      base = `${url.protocol}//${url.host}`
      bootToken = token
      clearTimeout(timer)
      resolveReady()
    }
    child.stdout.on('data', checkReady)
    child.stderr.on('data', checkReady)
    child.on('exit', code => { clearTimeout(timer); rejectReady(new Error(`宿主提前退出 profile=${profile} code=${code}\n${redact(output.join('')).slice(-1200)}`)) })
    checkReady()
  })
  writeLog()
  const stop = async () => {
    if (child.exitCode !== null || child.killed) return
    child.kill('SIGTERM')
    await new Promise((resolveStop) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolveStop() }, 5000)
      child.once('exit', () => { clearTimeout(timer); resolveStop() })
    })
  }
  return { base, bootToken, home, stop, logPath }
}

async function retry429(call, maxAttempts = 8) {
  let last
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    last = await call()
    if (last?.status !== 429) return last
    await sleep(3000)
  }
  return last
}

async function dualCookieOf(base, bootToken, account) {
  const dshCookie = await bootstrapDshSession(base, bootToken)
  const session = await retry429(() => login(base, account.account, account.password))
  if (session.status !== 200 || session.cookie === '') throw new Error(`登录失败 ${account.account} status=${session.status}`)
  return `${dshCookie}; ${session.cookie}`
}

async function createUser(base, adminCookie, user) {
  const response = await retry429(() => request(new URL('/access/api/users', base), {
    method: 'POST', cookie: adminCookie, body: { account: user.account, password: user.password, role: 'user' },
  }))
  if (response.status !== 201 && response.status !== 200) throw new Error(`创建账号 ${user.account} 失败 status=${response.status}`)
  const parsed = JSON.parse(response.text)
  return { account: parsed.finalAccount ?? user.account, password: user.password, id: parsed.user?.id }
}

async function createWorkspace(base, cookie, account, home) {
  const path = join(home, 'workspaces', account)
  mkdirSync(path, { recursive: true })
  const response = await request(new URL('/api/workspace/create', base), {
    method: 'POST',
    cookie,
    body: { type: 'client-request', rpcId: `w-${Date.now()}`, method: 'workspace/create', payload: { args: { request: { path } } } },
  })
  let parsed
  try { parsed = JSON.parse(response.text) } catch { parsed = undefined }
  const workspaceId = parsed?.result?.value?.workspace?.workspaceId
  if (workspaceId === undefined) throw new Error(`workspace/create 失败 status=${response.status} ${redact(response.text).slice(0, 300)}`)
  return workspaceId
}

async function createSession(base, cookie, requestArgs = {}) {
  const result = await rpc(base, cookie, 'session/create', { request: requestArgs })
  if (result.ok !== true || typeof result.value?.sessionId !== 'string') {
    throw new Error(`session/create 失败 status=${result.status} ${redact(JSON.stringify(result.error ?? result.text)).slice(0, 300)}`)
  }
  return result.value
}

async function promptSession(base, cookie, sessionId, text) {
  return retry429(() => rpc(base, cookie, 'session/prompt', {
    request: {
      requestId: `wp34-${Date.now()}-${randomBytes(3).toString('hex')}`,
      sessionId,
      mode: 'queue',
      clientTimeZone: 'Asia/Shanghai',
      content: [{ type: 'text', text }],
    },
  }))
}

async function rawUpload(base, path, cookie, payload) {
  const response = await fetch(new URL(path, base), {
    method: 'POST',
    headers: {
      ...(cookie === undefined || cookie === '' ? {} : { cookie }),
      origin: base,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/octet-stream',
    },
    body: Buffer.from(payload),
  })
  return { status: response.status, text: await response.text() }
}

async function presenceJson(base, cookie, action, body) {
  const attempt = async () => {
    const response = await request(new URL(`/access/api/presence/${action}`, base), {
      method: 'POST', cookie, body, timeoutMs: 30_000,
    })
    let parsed
    try { parsed = JSON.parse(response.text) } catch { parsed = undefined }
    return {
      status: response.status, body: parsed, text: response.text,
      noStore: (response.headers.get('cache-control') ?? '').includes('no-store'),
    }
  }
  let last = await attempt()
  for (let i = 0; i < 8 && last.status === 429; i += 1) {
    await sleep(4000)
    last = await attempt()
  }
  return last
}

function readPresenceDeniedCodes(home) {
  const auditDir = join(home, '.eterna')
  if (!existsSync(auditDir)) return []
  const codes = []
  for (const name of readdirSync(auditDir).filter(file => /^audit-.*\.jsonl$/.test(file))) {
    for (const line of readFileSync(join(auditDir, name), 'utf8').split('\n')) {
      if (line.trim() === '') continue
      try {
        const entry = JSON.parse(line)
        if (entry?.kind === 'governance' && entry?.detail?.kind === 'access.presence.denied') {
          const code = entry.detail?.detail?.code
          if (typeof code === 'string') codes.push(code)
        }
      } catch { /* ignore malformed */ }
    }
  }
  return codes
}

function writeAuditSummary(home, extra = {}) {
  const auditDir = join(home, '.eterna')
  const summary = {
    ...extra,
    auditFiles: existsSync(auditDir) ? readdirSync(auditDir).filter(n => /^audit-.*\.jsonl$/.test(n)) : [],
    presenceDeniedCodes: [...new Set(readPresenceDeniedCodes(home))],
  }
  return summary
}

async function waitFor(predicate, timeoutMs, intervalMs, label) {
  const start = Date.now()
  for (;;) {
    const value = await predicate()
    if (value !== undefined && value !== null && value !== false) return value
    if (Date.now() - start > timeoutMs) return undefined
    await sleep(intervalMs)
  }
}

const rosterEntries = body => Array.isArray(body?.entries) ? body.entries : []
const rosterIds = body => rosterEntries(body).map(entry => String(entry.sessionId ?? ''))
const containsAny = (list, values) => values.some(value => list.includes(value))

/* ------------------------------------------------------------------ 静态配置断言 */

async function runStaticChecks() {
  await report.run('XSI-CFG-WEBSUPER', 'P0', 'web/super 源模板与开发档：D7 高风险行 disabled、D9 跨会话行 disabled、D13 搜索作用域配置、无裸 session_send_message', async () => {
    const problems = []
    for (const rel of WEB_SUPER_FILES) {
      const path = join(repoRoot, rel)
      if (!existsSync(path)) { problems.push(`${rel}: missing`); continue }
      const text = readFileSync(path, 'utf8')
      for (const id of D7_WEB_SUPER_DISABLED_ROWS) {
        const blocks = topRowBlocks(text, id)
        if (blocks.length !== 1) problems.push(`${rel}: ${id} top-level rows=${blocks.length} (want 1)`)
        else if (!hasDisabledTrue(blocks[0].block)) problems.push(`${rel}: ${id} not disabled:true`)
      }
      for (const id of D7_WEB_SUPER_ACTIVE_ROWS) {
        const blocks = topRowBlocks(text, id)
        if (blocks.length !== 1) problems.push(`${rel}: ${id} active rows=${blocks.length} (want 1)`)
        else if (!hasDisabledFalse(blocks[0].block)) problems.push(`${rel}: ${id} not disabled:false`)
      }
      for (const line of nonCommentLines(text)) {
        if (line.includes('session_send_message')) problems.push(`${rel}: bare session_send_message in non-comment line`)
        if (line.includes('@deepseek-ai/dsh-session-reference')) problems.push(`${rel}: session-reference package referenced in non-comment line`)
        if (line.includes('@deepseek-ai/dsh-tool-session-control')) problems.push(`${rel}: tool-session-control package referenced in non-comment line`)
      }
      // WP3.2/D13：根查询服务 openAt: first-search（access 账号作用域包装）；隔离组副本禁用；
      // 五只读工具由根 eterna-session-query insert 行挂载。
      const sessionQuery = topRowBlocks(text, 'session-query-sqlite')
      if (sessionQuery.length !== 1) problems.push(`${rel}: session-query-sqlite top-level rows=${sessionQuery.length} (want 1)`)
      else {
        const block = sessionQuery[0].block
        if (!block.some(line => /^\s+openAt:\s*first-search\s*$/.test(line))) problems.push(`${rel}: session-query-sqlite not openAt: first-search`)
        if (!block.some(line => /^\s+path:\s*['"]?:memory:['"]?\s*$/.test(line))) problems.push(`${rel}: session-query-sqlite not path :memory:`)
        if (hasDisabledTrue(block)) problems.push(`${rel}: session-query-sqlite disabled`)
      }
      for (const id of ['optional-session-query-sqlite', 'optional-tool-session-query']) {
        const blocks = topRowBlocks(text, id)
        if (blocks.length !== 1 || !hasDisabledTrue(blocks[0].block)) problems.push(`${rel}: ${id} not disabled:true`)
      }
      const queryMount = allRowBlocks(text, 'eterna-session-query')
      if (queryMount.length !== 1) problems.push(`${rel}: eterna-session-query mounts=${queryMount.length} (want 1)`)
      else if (queryMount[0].indent === 0 || hasDisabledTrue(queryMount[0].block)
        || !queryMount[0].block.some(line => /^\s+name:\s*['"]@deepseek-ai\/dsh-tool-session-query['"]\s*$/.test(line))) {
        problems.push(`${rel}: eterna-session-query mount malformed`)
      }
    }
    const d13Files = WEB_SUPER_FILES.length
    return verdict(problems.length === 0, `${WEB_SUPER_FILES.length} 文件：D7 ${D7_WEB_SUPER_DISABLED_ROWS.length} 行禁用 + ${D7_WEB_SUPER_ACTIVE_ROWS.length} 行 active + 无裸 session_send_message；D13 ${d13Files} 文件根搜索 first-search + 隔离组禁用 + 根工具行`, problems.join('; ').slice(0, 500))
  })

  await report.run('XSI-CFG-EMBED-ACP-TASKS', 'P1', 'embed/ACP/tasks 配置：无 session-reference/tool-session-control 行、无 session_send_message；base D7/D13 不变', async () => {
    const problems = []
    for (const rel of BASE_POLICY_FILES) {
      const path = join(repoRoot, rel)
      if (!existsSync(path)) { problems.push(`${rel}: missing`); continue }
      const text = readFileSync(path, 'utf8')
      for (const id of CROSS_SESSION_ROWS) {
        const blocks = allRowBlocks(text, id)
        if (blocks.length > 0) {
          for (const entry of blocks) {
            if (!hasDisabledTrue(entry.block)) problems.push(`${rel}: ${id} present but not disabled:true (line ${entry.line})`)
          }
        }
      }
      for (const line of nonCommentLines(text)) {
        if (line.includes('session_send_message')) problems.push(`${rel}: bare session_send_message in non-comment line`)
      }
      if (rel === 'profiles/eterna-embed/cordis.patch.yml' || rel.endsWith('.acp.patch.yml.template')) {
        for (const id of CROSS_SESSION_ROWS) {
          if (allRowBlocks(text, id).length !== 0) problems.push(`${rel}: expected ${id} absent in base-only profile`)
        }
        for (const id of D7_BASE_DISABLED_ROWS) {
          const blocks = topRowBlocks(text, id)
          if (blocks.length !== 1 || !hasDisabledTrue(blocks[0].block)) problems.push(`${rel}: ${id} must be disabled:true`)
        }
        for (const id of D7_BASE_ACTIVE_ROWS) {
          const blocks = topRowBlocks(text, id)
          if (blocks.length !== 1 || !hasDisabledFalse(blocks[0].block)) problems.push(`${rel}: ${id} must be disabled:false`)
        }
        const sessionQuery = topRowBlocks(text, 'session-query-sqlite')
        if (sessionQuery.length !== 1 || !sessionQuery[0].block.some(line => /^\s+openAt:\s*never\s*$/.test(line))) {
          problems.push(`${rel}: session-query-sqlite must openAt: never`)
        }
        const agentTeam = topRowBlocks(text, 'agent-team')
        if (agentTeam.length !== 1 || !agentTeam[0].block.some(line => /^\s+defaultEnabled:\s*false\s*$/.test(line))) {
          problems.push(`${rel}: agent-team must defaultEnabled: false`)
        }
      }
    }
    return verdict(problems.length === 0, `${BASE_POLICY_FILES.length} 文件：跨会话行缺席/禁用；embed+ACP base D7/D13 保持`, problems.join('; ').slice(0, 500))
  })
}

/* ------------------------------------------------------------------ embed 运行断言 */

async function runEmbedChecks(mock) {
  const home = join(workRoot, 'embed-home')
  rmSync(home, { recursive: true, force: true })
  const { profileName } = materializeEmbed(home)
  const dump = dumpConfig(home, profileName)
  await report.run('XSI-EMBED-CFG', 'P0', 'embed composed 配置（dump-config）：无 session-reference/tool-session-control/session_send_message 且 D7/D13 保持', async () => {
    const problems = []
    const raw = dump.text
    for (const needle of ['session-reference', 'tool-session-control', 'session_send_message', 'dsh-session-reference', 'dsh-tool-session-control']) {
      if (raw.includes(needle)) problems.push(`dump 含 ${needle}`)
    }
    for (const id of ['cli-account', 'llm-deepseek', 'llm-deepseek-account']) {
      const block = dump.rows.get(id)?.[0]
      if (block === undefined || !hasDisabledTrue(block)) problems.push(`${id} 未 disabled:true`)
    }
    for (const id of ['deepseek-auth', 'working-directory-context']) {
      const block = dump.rows.get(id)?.[0]
      if (block === undefined || !hasDisabledFalse(block)) problems.push(`${id} 未 disabled:false`)
    }
    const sessionQuery = dump.rows.get('session-query-sqlite')?.[0]
    if (sessionQuery === undefined || !sessionQuery.some(line => /^\s+openAt:\s*never\s*$/.test(line))) problems.push('session-query-sqlite 未 openAt:never')
    const agentTeam = dump.rows.get('agent-team')?.[0]
    if (agentTeam === undefined || !agentTeam.some(line => /^\s+defaultEnabled:\s*false\s*$/.test(line))) problems.push('agent-team 未 defaultEnabled:false')
    return verdict(problems.length === 0, `embed dump rows=${dump.rows.size}：跨会话能力缺席；base D7/D13 保持`, problems.join('; ').slice(0, 500))
  })

  await report.run('XSI-EMBED-TOOLS', 'P0', 'embed headless 运行模型工具面：无 session_send_message / session-reference，agent-team 默认未激活，回合正常完成', async () => {
    const env = {
      ...cleanEnv(),
      DSH_HOME: home,
      MIMO_API_KEY: DUMMY_KEY,
      MIMO_BASE_URL: mock.baseURL,
    }
    const before = mock.requests.length
    const result = await new Promise((resolveRun) => {
      // 注释：模型主回合请求带工具定义；标题生成等辅助请求无工具，按 toolCount>0 过滤。
      const child = spawn(process.execPath, [dshBin, '--profile', profileName, '--json', '--approval-policy', 'never', 'WP34_EMBED_PROBE reply with ok'], {
        cwd: join(home, 'workspace'), env, stdio: ['ignore', 'pipe', 'pipe'],
      })
      const stdout = []
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', piece => { for (const line of piece.split('\n')) if (line.trim() !== '') stdout.push(line) })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', piece => { stderr += piece })
      const timer = setTimeout(() => {
        child.kill('SIGTERM')
        setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL') }, 5000).unref()
        resolveRun({ timedOut: true, code: null, stdout, stderr })
      }, 180_000)
      child.on('exit', code => { clearTimeout(timer); resolveRun({ timedOut: false, code, stdout, stderr }) })
    })
    const events = []
    for (const line of result.stdout) {
      try { events.push(JSON.parse(line)) } catch { events.push({ type: 'non-json' }) }
    }
    const finalEvent = events.find(event => event.type === 'final')
    const request = mock.requests.slice(before).find(entry => entry.toolCount > 0)
    const problems = []
    if (result.timedOut === true) problems.push('headless 超时')
    if (result.code !== 0) problems.push(`exit=${String(result.code)} stderr=${redact(result.stderr).slice(-200)}`)
    if (finalEvent?.reason?.kind !== 'completed') problems.push(`final reason=${JSON.stringify(finalEvent?.reason ?? null)}`)
    if (request === undefined) problems.push('mock 未收到模型请求')
    else {
      if (request.toolCount === 0) problems.push('模型请求无工具定义')
      if (request.hasSessionSendMessage) problems.push('工具清单含 session_send_message')
      if (request.hasForbiddenSessionTool) problems.push('工具清单含 session reference/send 家族工具')
      if (request.containsReferencedSessions) problems.push('模型上下文含 <referenced-sessions>')
      if (request.teamTools.length > 0) problems.push(`agent-team 默认关闭仍暴露 team 工具: ${request.teamTools.join(',')}`)
      if (!request.tools.includes('bash') || !request.tools.includes('read')) problems.push('基础 headless 工具面缺失')
    }
    const detail = `exit=${String(result.code)} events=${events.length} toolCount=${String(request?.toolCount ?? 0)} sessionSend=${String(request?.hasSessionSendMessage ?? 'n/a')} referencedSessions=${String(request?.containsReferencedSessions ?? 'n/a')} teamTools=${String(request?.teamTools?.length ?? 'n/a')}`
    return verdict(problems.length === 0, detail, `${detail} problems=${problems.join('; ')}`)
  })
}

/* ------------------------------------------------------------------ web/super 活体断言 */

async function runLiveProfile(profile, mock) {
  const prefix = profile === 'super' ? 'XSI-SUPER' : 'XSI-WEB'
  const home = join(workRoot, `${profile}-home`)
  const logPath = join(workRoot, `${profile}-host.log`)
  rmSync(home, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })
  const { profileName } = materializeProfile(profile, home)
  const dump = dumpConfig(home, profileName)

  await report.run(`${prefix}-CFG-DUMP`, 'P0', `${profile} composed 配置（dump-config）：session-reference/tool-session-control 显式 disabled，无 session_send_message`, async () => {
    const problems = []
    for (const id of CROSS_SESSION_ROWS) {
      const blocks = dump.rows.get(id)
      if (blocks === undefined || blocks.length !== 1) problems.push(`${id} composed rows=${blocks?.length ?? 0}`)
      else if (!hasDisabledTrue(blocks[0])) problems.push(`${id} 未 disabled:true`)
    }
    for (const line of dump.text.split('\n')) {
      if (/^\s*#/.test(line)) continue
      if (line.includes('session_send_message')) problems.push('dump 含 session_send_message')
    }
    const agentTeam = dump.rows.get('agent-team')?.[0]
    if (agentTeam === undefined || !agentTeam.some(line => /^\s+defaultEnabled:\s*false\s*$/.test(line))) {
      problems.push('agent-team 未 defaultEnabled:false')
    }
    const sqDump = dump.rows.get('session-query-sqlite')?.[0]
    if (sqDump === undefined || !sqDump.some(line => /^\s+openAt:\s*first-search\s*$/.test(line))) problems.push('session-query-sqlite 未 openAt:first-search')
    for (const id of ['optional-session-query-sqlite', 'optional-tool-session-query']) {
      if (!nestedDumpRowDisabled(dump.text, id)) problems.push(`${id} 未 disabled:true`)
    }
    return verdict(problems.length === 0, `${profile} dump rows=${dump.rows.size}：跨会话行 disabled；D13 根搜索 first-search + 隔离组禁用；agent-team 默认关闭`, problems.join('; ').slice(0, 400))
  })

  let host
  try {
    host = await startHost({ profile, home, logPath, mock })
  } catch (error) {
    report.add(`${prefix}-BOOT`, 'P0', STATUS.FAIL, `${profile} 独立实例启动`, error instanceof Error ? error.message : String(error))
    return
  }
  try {
    const adminCookie = await dualCookieOf(host.base, host.bootToken, ADMIN)
    const userA = await createUser(host.base, adminCookie, ACCOUNT_A)
    const userB = await createUser(host.base, adminCookie, ACCOUNT_B)
    const cookieA = await dualCookieOf(host.base, host.bootToken, userA)
    const cookieB = await dualCookieOf(host.base, host.bootToken, userB)
    const wsA = await createWorkspace(host.base, cookieA, userA.account, home)
    const wsB = await createWorkspace(host.base, cookieB, userB.account, home)
    const a1 = (await createSession(host.base, cookieA, { workspaceId: wsA })).sessionId
    const a2 = (await createSession(host.base, cookieA, { workspaceId: wsA })).sessionId
    const b1 = (await createSession(host.base, cookieB, { workspaceId: wsB })).sessionId

    await report.run(`${prefix}-INV`, 'P0', `${profile} pluginInventory：跨会话/D7 高风险行宿主与预设均未启用，eterna-presence 激活`, async () => {
      const result = await rpc(host.base, cookieA, 'pluginInventory/list', {})
      if (result.ok !== true) return verdict(false, '', `pluginInventory/list 失败 status=${result.status}`)
      const entries = Array.isArray(result.value?.entries) ? result.value.entries : []
      const byId = new Map(entries.map(entry => [String(entry.entryId).replace(/^include:/, ''), entry]))
      const presets = Array.isArray(result.value?.agentPresets) ? result.value.agentPresets : []
      const problems = []
      const failed = entries.filter(entry => entry.fiberPhase === 'failed')
      if (failed.length > 0) problems.push(`failed=${failed.map(entry => entry.entryId).join(',')}`)
      const watch = [...new Set([...CROSS_SESSION_ROWS, ...D7_WEB_SUPER_DISABLED_ROWS])]
      for (const id of watch) {
        const hostEntry = byId.get(id)
        if (hostEntry !== undefined && (hostEntry.enabled === true || hostEntry.fiberPhase === 'active')) {
          problems.push(`host ${id} enabled=${String(hostEntry.enabled)} phase=${String(hostEntry.fiberPhase)}`)
        }
        for (const preset of presets) {
          const row = (preset.rows ?? []).find(candidate => String(candidate.entryId).replace(/^include:/, '') === id)
          if (row !== undefined && row.enabled === true) problems.push(`preset ${preset.id}/${id} enabled`)
        }
      }
      const presence = byId.get('eterna-presence')
      if (presence === undefined || presence.enabled !== true || presence.fiberPhase !== 'active') {
        problems.push(`eterna-presence ${presence === undefined ? 'absent' : `enabled=${String(presence.enabled)} phase=${String(presence.fiberPhase)}`}`)
      }
      for (const id of ['authentication-token', 'deepseek-auth', 'working-directory-context']) {
        const entry = byId.get(id)
        if (entry !== undefined && entry.enabled !== true) problems.push(`${id} 未启用`)
      }
      return verdict(problems.length === 0, `entries=${entries.length} presets=${presets.length} failed=0；跨会话/D7 行全部未启用；eterna-presence active`, problems.join('; ').slice(0, 500))
    })

    // ── 正常回合：模型工具面（session_send_message 默认不可用）──────────────
    const aSearchMarker = `wp34searcha${randomBytes(4).toString('hex')}`
    const bSearchMarker = `wp34searchb${randomBytes(4).toString('hex')}`
    const beforeTools = mock.requests.length
    const toolsPrompt = await promptSession(host.base, cookieA, a1, `WP34_TOOLS_PROBE ${aSearchMarker} 请只回答 ok`)
    await report.run(`${prefix}-TOOLS`, 'P0', `${profile} 活体模型工具面：无 session_send_message/跨会话工具，presence_* 七工具/session_query 五工具/subagent 在位，agent-team 默认未激活`, async () => {
      if (toolsPrompt.ok !== true) return verdict(false, '', `session/prompt 失败 status=${toolsPrompt.status}`)
      const request = await waitFor(() => mock.requests.slice(beforeTools).find(entry => entry.toolCount > 0), 30_000, 300, 'tools request')
      if (request === undefined) return verdict(false, '', '未捕获到模型请求（带工具定义的主回合）')
      const problems = []
      if (request.hasSessionSendMessage) problems.push('工具含 session_send_message')
      if (request.hasForbiddenSessionTool) problems.push('工具含 session reference/send 家族')
      const missingPresence = PRESENCE_TOOLS.filter(name => !request.tools.includes(name))
      if (missingPresence.length > 0) problems.push(`presence 缺 ${missingPresence.join(',')}`)
      const missingQueryTools = SESSION_QUERY_TOOLS.filter(name => !request.tools.includes(name))
      if (missingQueryTools.length > 0) problems.push(`session-query 工具缺 ${missingQueryTools.join(',')}`)
      if (!request.hasSubagent) problems.push('缺少 subagent（标准预设）')
      if (request.containsReferencedSessions) problems.push('上下文含 <referenced-sessions>')
      if (request.teamTools.length > 0) problems.push(`agent-team 默认关闭仍暴露 team 工具: ${request.teamTools.join(',')}`)
      return verdict(problems.length === 0, `tools=${request.toolCount} presence=${request.presenceTools.length}/7 sessionQuery=${SESSION_QUERY_TOOLS.filter(name => request.tools.includes(name)).length}/5 subagent=true sessionSend=false teamTools=0`, problems.join('; '))
    })

    // ── session-reference：候选 RPC 不可用 + 他账号快照不注入 ────────────────
    const bSecret = `WP34_B_SECRET_${randomBytes(4).toString('hex')}`
    mock.sensitiveMarkers.push(bSecret)
    const beforeB = mock.requests.length
    const bPrompt = await promptSession(host.base, cookieB, b1, `${bSecret} ${bSearchMarker} 这是 B 账号会话私有内容，回答 ok`)
    await waitFor(() => mock.requests.slice(beforeB).find(entry => entry.toolCount > 0), 30_000, 300, 'b secret request')
    await sleep(1200)
    const beforeRef = mock.requests.length
    const refPrompt = await promptSession(host.base, cookieA, a1, `WP34_CHECK_LOCAL_REF 请参考 dsh-session:${b1} 的内容，回答 ok`)
    await report.run(`${prefix}-REF`, 'P0', `${profile} session-reference：候选 RPC 404，引用他账号会话 URI 不注入快照/不泄漏 B 私有文本`, async () => {
      const candidates = await rpc(host.base, cookieA, 'sessionReferenceResolver/candidates', {})
      const problems = []
      if (candidates.status !== 404 || candidates.ok === true) problems.push(`candidates status=${candidates.status} ok=${String(candidates.ok)}`)
      if (JSON.stringify(candidates.value ?? '').includes(b1)) problems.push('candidates 返回含 B 会话 id')
      if (bPrompt.ok !== true) problems.push(`B prompt 失败 status=${bPrompt.status}`)
      if (refPrompt.ok !== true) problems.push(`A ref prompt 失败 status=${refPrompt.status}`)
      const refRequest = await waitFor(() => mock.requests.slice(beforeRef).find(entry => entry.toolCount > 0), 30_000, 300, 'a-ref request')
      if (refRequest === undefined) problems.push('未捕获到 A 引用探测请求（带工具定义的主回合）')
      else {
        if (refRequest.containsReferencedSessions) problems.push('上下文注入了 <referenced-sessions>')
        if (refRequest.sensitiveHits > 0) problems.push('A 请求正文出现 B 会话私有文本（跨账号快照泄漏）')
        if (refRequest.hasSessionSendMessage || refRequest.hasForbiddenSessionTool) problems.push('引用请求工具面含跨会话工具')
      }
      return verdict(problems.length === 0, `candidates status=${candidates.status} ok=false；A 引用请求无 <referenced-sessions>、B 秘密命中 0`, problems.join('; ').slice(0, 400))
    })

    // ── D13 会话检索：双账号 FTS 可见性（UI /api/session/search）+ 模型工具面 ──
    const searchOn = (cookie, query) => rpc(host.base, cookie, 'session/search', { request: { query } })
    const searchIds = (result) => (Array.isArray(result?.value?.items) ? result.value.items : []).map(item => item.sessionId)
    let lastSearchAOwn
    const aOwnSearch = await waitFor(async () => {
      lastSearchAOwn = await searchOn(cookieA, aSearchMarker)
      return lastSearchAOwn.ok === true && searchIds(lastSearchAOwn).includes(a1) ? lastSearchAOwn : undefined
    }, 30_000, 500, 'A own session search')
    let lastSearchBOwn
    const bOwnSearch = await waitFor(async () => {
      lastSearchBOwn = await searchOn(cookieB, bSearchMarker)
      return lastSearchBOwn.ok === true && searchIds(lastSearchBOwn).includes(b1) ? lastSearchBOwn : undefined
    }, 30_000, 500, 'B own session search')
    const aCrossSearch = await searchOn(cookieA, bSearchMarker)
    const bCrossSearch = await searchOn(cookieB, aSearchMarker)
    await report.run(`${prefix}-SEARCH-UI`, 'P0', `${profile} D13 会话搜索（UI）：A/B 各自命中本人会话、互搜对方标记零命中、无 SESSION_QUERY_SEARCH_DISABLED`, async () => {
      const problems = []
      if (aOwnSearch === undefined) {
        const errorCode = lastSearchAOwn?.ok === false ? JSON.stringify(lastSearchAOwn.error) : 'timeout/no-hit'
        problems.push(`A 搜本人标记未命中 status=${String(lastSearchAOwn?.status)} error=${String(errorCode).slice(0, 200)}`)
      }
      if (bOwnSearch === undefined) {
        const errorCode = lastSearchBOwn?.ok === false ? JSON.stringify(lastSearchBOwn.error) : 'timeout/no-hit'
        problems.push(`B 搜本人标记未命中 status=${String(lastSearchBOwn?.status)} error=${String(errorCode).slice(0, 200)}`)
      }
      if (aCrossSearch.ok !== true) problems.push(`A 搜 B 标记失败 status=${aCrossSearch.status} error=${JSON.stringify(aCrossSearch.error)}`)
      if (bCrossSearch.ok !== true) problems.push(`B 搜 A 标记失败 status=${bCrossSearch.status} error=${JSON.stringify(bCrossSearch.error)}`)
      if (aOwnSearch !== undefined) {
        const ids = searchIds(aOwnSearch)
        if (!ids.includes(a1) || ids.includes(b1)) problems.push(`A own ids=${ids.join(',')}`)
        if (JSON.stringify(aOwnSearch.value ?? '').includes(bSecret)) problems.push('A 搜索结果含 B 私有文本')
      }
      if (bOwnSearch !== undefined) {
        const ids = searchIds(bOwnSearch)
        if (!ids.includes(b1) || ids.includes(a1) || ids.includes(a2)) problems.push(`B own ids=${ids.join(',')}`)
        if (JSON.stringify(bOwnSearch.value ?? '').includes(aSearchMarker)) problems.push('B 搜索结果含 A 文本')
      }
      const aCrossText = JSON.stringify(aCrossSearch.value ?? '')
      const bCrossText = JSON.stringify(bCrossSearch.value ?? '')
      if (searchIds(aCrossSearch).length !== 0 || aCrossText.includes(b1) || aCrossText.includes(bSecret)) {
        problems.push(`A 跨账号搜索泄漏 ids=${searchIds(aCrossSearch).join(',')}`)
      }
      if (searchIds(bCrossSearch).length !== 0 || bCrossText.includes(a1) || bCrossText.includes(a2) || bCrossText.includes(aSearchMarker)) {
        problems.push(`B 跨账号搜索泄漏 ids=${searchIds(bCrossSearch).join(',')}`)
      }
      for (const result of [lastSearchAOwn, lastSearchBOwn, aCrossSearch, bCrossSearch]) {
        if (JSON.stringify(result?.error ?? '').includes('SESSION_QUERY_SEARCH_DISABLED')) problems.push('出现 SESSION_QUERY_SEARCH_DISABLED')
      }
      return verdict(problems.length === 0, `A/B 各自命中本人会话（a1=${String(searchIds(aOwnSearch ?? {}).includes(a1))} b1=${String(searchIds(bOwnSearch ?? {}).includes(b1))}）；A↔B 互搜结果 0；FTS 已开启且按账号隔离`, problems.join('; ').slice(0, 600))
    })

    const runSearchTool = async (cookie, sessionId, query) => {
      const before = mock.requests.length
      const prompt = await promptSession(host.base, cookie, sessionId, `WP34_SEARCH_TOOL ${query} 回答 ok`)
      const call = await waitFor(
        () => mock.requests.slice(before).find(entry => entry.action === 'tool-call-session_search'),
        30_000, 300, 'session_search tool call',
      )
      const followUp = call === undefined
        ? undefined
        : await waitFor(
          () => mock.requests.slice(before).find(entry =>
            entry.index > call.index && entry.action === 'final' && entry.lastToolResultText !== ''),
          30_000, 300, 'session_search tool result',
        )
      return { prompt, call, followUp }
    }
    const toolCross = await runSearchTool(cookieA, a2, bSearchMarker)
    const toolOwn = await runSearchTool(cookieA, a2, aSearchMarker)
    await report.run(`${prefix}-SEARCH-TOOL`, 'P0', `${profile} D13 会话搜索（session_search 工具）：A 经工具可搜本人同 cwd 会话、搜 B 标记零命中/无报错`, async () => {
      const problems = []
      for (const [label, result] of [['cross', toolCross], ['own', toolOwn]]) {
        if (result.prompt.ok !== true) problems.push(`${label} prompt status=${result.prompt.status}`)
        if (result.call === undefined) problems.push(`${label} 未捕获 session_search 工具调用`)
        if (result.followUp === undefined) problems.push(`${label} 未捕获工具结果回传`)
        if (result.call === undefined) {
          const recent = mock.requests.slice(-4).map(e => `${e.index}:${e.toolCount}:${e.action}:${String(e.lastUserText ?? '').slice(0, 60)}`).join('|')
          problems.push(`${label} 最近请求=${recent}`)
        }
      }
      const crossResult = toolCross.followUp?.lastToolResultText ?? ''
      if (crossResult.includes(b1) || crossResult.includes(bSecret) || crossResult.includes(bSearchMarker)) {
        problems.push('A 工具搜索 B 标记泄漏结果')
      }
      if (crossResult.includes('SESSION_QUERY')) problems.push(`A 工具搜索报错 ${crossResult.slice(0, 120)}`)
      if (!crossResult.includes('No prior session matches found')) {
        problems.push(`A 工具搜索 B 非空/非预期输出 ${crossResult.slice(0, 120)}`)
      }
      const ownResult = toolOwn.followUp?.lastToolResultText ?? ''
      if (!ownResult.includes(a1)) problems.push(`A 工具搜索本人会话未命中 a1 ${ownResult.slice(0, 160)}`)
      if (ownResult.includes(b1) || ownResult.includes(bSecret)) problems.push('A 工具搜索本人结果含 B 数据')
      if (ownResult.includes('SESSION_QUERY')) problems.push('A 工具搜索本人会话报错')
      return verdict(problems.length === 0, `A 工具搜 B 标记=0 命中且无 SESSION_QUERY 错误；A 工具搜本人标记命中 a1；query 入口账号作用域包装生效`, problems.join('; ').slice(0, 600))
    })

    // ── 上游 owner-trust 精确 fetch 路由：跨会话零读取/零写入（WP3.5 追加）──
    const dshOnly = await bootstrapDshSession(host.base, host.bootToken)
    const exactHeaders = { origin: host.base, 'sec-fetch-site': 'same-origin' }
    const exactReq = (path, cookie, method = 'GET') => request(new URL(path, host.base), {
      method, cookie, headers: exactHeaders, timeoutMs: 30_000,
    })
    const enc = encodeURIComponent
    const mdCross = await exactReq(`/api/session.markdown?sessionId=${enc(b1)}`, cookieA)
    const mdOwn = await exactReq(`/api/session.markdown?sessionId=${enc(a1)}`, cookieA)
    const mdAnon = await exactReq(`/api/session.markdown?sessionId=${enc(b1)}`, '')
    const mdDsh = await exactReq(`/api/session.markdown?sessionId=${enc(b1)}`, dshOnly)
    const exportCross = await exactReq(`/api/session.export?sessionId=${enc(b1)}`, cookieA)
    const exportOwn = await exactReq(`/api/session.export?sessionId=${enc(a1)}`, cookieA)
    const exportDsh = await exactReq(`/api/session.export?sessionId=${enc(b1)}`, dshOnly)
    // 上游 export 用 Object.fromEntries 取末值,其余路由取首值;重复 sessionId 必须在守卫层 400。
    const exportDupOwnFirst = await exactReq(`/api/session.export?sessionId=${enc(a1)}&sessionId=${enc(b1)}`, cookieA)
    const exportDupBobFirst = await exactReq(`/api/session.export?sessionId=${enc(b1)}&sessionId=${enc(a1)}`, cookieA)
    const uploadCross = await rawUpload(host.base, `/api/session/uploadFileBinary?sessionId=${enc(b1)}&name=wp34-cross.txt`, cookieA, 'wp34-cross-upload')
    const uploadOwn = await rawUpload(host.base, `/api/session/uploadFileBinary?sessionId=${enc(a1)}&name=wp34-own.txt`, cookieA, 'wp34-own-upload')
    const uploadAnon = await rawUpload(host.base, `/api/session/uploadFileBinary?sessionId=${enc(b1)}&name=x.txt`, '', 'wp34-anon')
    const uploadDsh = await rawUpload(host.base, `/api/session/uploadFileBinary?sessionId=${enc(b1)}&name=x.txt`, dshOnly, 'wp34-dsh')
    const summaryCross = await exactReq(`/api/changes.summary?sessionId=${enc(b1)}&seq=0`, cookieA)
    const presentOpenCross = await exactReq(`/api/present.open?sessionId=${enc(b1)}&seq=0&index=0`, cookieA)
    const changesOpenCross = await exactReq(`/api/changes.open?sessionId=${enc(b1)}&seq=0&index=0`, cookieA)
    const adminCrossMd = await exactReq(`/api/session.markdown?sessionId=${enc(a1)}`, adminCookie)
    const presentHostAnon = await exactReq('/api/present.host', '')
    const presentHostA = await exactReq('/api/present.host', cookieA)
    const presentHostAdmin = await exactReq('/api/present.host', adminCookie)
    let uploadOwnJson
    try { uploadOwnJson = JSON.parse(uploadOwn.text) } catch { uploadOwnJson = undefined }
    await report.run(`${prefix}-EXACT-ROUTES`, 'P0', `${profile} 上游精确 fetch 路由归属：A 读/写 B 的 markdown/export/upload/changes/present 均 404 零泄漏，本人 200，匿名/仅官方 401，重复 sessionId 400；present.host 仅 admin`, async () => {
      const problems = []
      const expect = (ok, message) => { if (!ok) problems.push(message) }
      expect(mdAnon.status === 401, `md anon=${mdAnon.status}`)
      expect(mdDsh.status === 401, `md dsh-only=${mdDsh.status}`)
      expect(mdCross.status === 404 && !mdCross.text.includes(bSecret) && mdCross.text.trim() === 'forbidden', `md A→B status=${mdCross.status} leak=${String(mdCross.text.includes(bSecret))}`)
      expect(mdOwn.status === 200 && /text\/markdown/.test(mdOwn.headers.get('content-type') ?? ''), `md own status=${mdOwn.status}`)
      expect(exportDsh.status === 401, `export dsh-only=${exportDsh.status}`)
      expect(exportCross.status === 404 && !exportCross.text.startsWith('PK') && exportCross.text.trim() === 'forbidden', `export A→B status=${exportCross.status} zip=${String(exportCross.text.startsWith('PK'))}`)
      expect(exportOwn.status === 200 && exportOwn.headers.get('content-type') === 'application/zip' && exportOwn.text.startsWith('PK'), `export own status=${exportOwn.status} ct=${exportOwn.headers.get('content-type')}`)
      expect(exportDupOwnFirst.status === 400 && !exportDupOwnFirst.text.startsWith('PK') && !exportDupOwnFirst.text.includes(bSecret), `export dup own-first status=${exportDupOwnFirst.status}`)
      expect(exportDupBobFirst.status === 400 && !exportDupBobFirst.text.startsWith('PK') && !exportDupBobFirst.text.includes(bSecret), `export dup bob-first status=${exportDupBobFirst.status}`)
      expect(uploadAnon.status === 401, `upload anon=${uploadAnon.status}`)
      expect(uploadDsh.status === 401, `upload dsh-only=${uploadDsh.status}`)
      expect(uploadCross.status === 404 && !/receiptId/.test(uploadCross.text) && uploadCross.text.trim() === 'forbidden', `upload A→B status=${uploadCross.status}`)
      expect(uploadOwn.status === 200 && uploadOwnJson?.ok === true && typeof uploadOwnJson?.value?.receiptId === 'string', `upload own status=${uploadOwn.status}`)
      expect(summaryCross.status === 404, `changes.summary A→B=${summaryCross.status}`)
      expect(presentOpenCross.status === 404, `present.open A→B=${presentOpenCross.status}`)
      expect(changesOpenCross.status === 404, `changes.open A→B=${changesOpenCross.status}`)
      expect(adminCrossMd.status === 404, `admin→A markdown=${adminCrossMd.status}`)
      expect(presentHostAnon.status === 401, `present.host anon=${presentHostAnon.status}`)
      expect(presentHostA.status === 403, `present.host user=${presentHostA.status}`)
      expect(presentHostAdmin.status === 200 && /"name"\s*:/.test(presentHostAdmin.text), `present.host admin=${presentHostAdmin.status}`)
      return verdict(problems.length === 0, 'A→B md/export/upload/changes/present 404 forbidden；A 本人 md/export 200 + upload ok；匿名/仅官方 401；重复 sessionId export 400；present.host user=403 admin=200', problems.join('; ').slice(0, 600))
    })

    // ── 会话创建：伪造 id / 劫持 B / 参谋保留会话 ─────────────────────────
    const adviserCreate = await createSession(host.base, cookieA, { workspaceId: wsA, agentPreset: 'eterna-adviser' })
    const adviserSession = adviserCreate.sessionId
    const forgeAdviser = await createSession(host.base, cookieA, { workspaceId: wsA, sessionId: `${a1}--adviser-1` })
    const forgeB = await createSession(host.base, cookieA, { workspaceId: wsA, sessionId: b1 })
    await report.run(`${prefix}-CREATE`, 'P0', `${profile} session/create：任意 id/他人会话 id 被剥离，参谋会话可按 preset 创建但 id 不可伪造`, async () => {
      const problems = []
      if (adviserCreate.agentPreset !== 'eterna-adviser') problems.push(`adviser preset=${String(adviserCreate.agentPreset)}`)
      if (forgeAdviser.sessionId === `${a1}--adviser-1` || forgeAdviser.sessionId === adviserSession) problems.push('伪造参谋 id 未被剥离')
      if (forgeB.sessionId === b1) problems.push('他人会话 id 被复用（B 会话劫持）')
      const bOwn = await presenceJson(host.base, cookieB, 'snapshot', { session: b1 })
      if (bOwn.status !== 200) problems.push(`B 原会话不可用 status=${bOwn.status}`)
      return verdict(problems.length === 0, `adviser=${adviserSession}；forged adviser 剥离→${forgeAdviser.sessionId}；forged B-id 剥离→${forgeB.sessionId}≠B`, problems.join('; ').slice(0, 400))
    })

    // ── presence：花名册隔离 ─────────────────────────────────────────────
    await sleep(300)
    const snapA1 = await presenceJson(host.base, cookieA, 'snapshot', { session: a1 })
    const snapB1 = await presenceJson(host.base, cookieB, 'snapshot', { session: b1 })
    await report.run(`${prefix}-PRES-ROSTER`, 'P0', `${profile} presence 花名册：A 见同账号 A2、不见 B 与参谋；B 不见 A`, async () => {
      const problems = []
      if (snapA1.status !== 200 || snapA1.noStore !== true) problems.push(`A1 snapshot status=${snapA1.status} noStore=${String(snapA1.noStore)}`)
      if (snapB1.status !== 200) problems.push(`B1 snapshot status=${snapB1.status}`)
      const idsA = rosterIds(snapA1.body)
      const idsB = rosterIds(snapB1.body)
      if (!idsA.includes(a2)) problems.push('A1 花名册缺 A2')
      if (idsA.includes(b1)) problems.push('A1 花名册泄漏 B1')
      if (idsA.includes(adviserSession)) problems.push('A1 花名册含参谋会话')
      if (idsA.some(id => /--adviser-\d+$/.test(id))) problems.push('A1 花名册含参谋命名会话')
      if (containsAny(idsB, [a1, a2, adviserSession])) problems.push('B1 花名册泄漏 A 会话')
      return verdict(problems.length === 0, `A1 条目=${idsA.length}（含A2=${String(idsA.includes(a2))} B1=${String(idsA.includes(b1))} 参谋=${String(idsA.includes(adviserSession))}）；B1 条目=${idsB.length}`, problems.join('; '))
    })

    // ── presence：跨账号拒绝 + B 收件箱零污染 + 审计 cross-tenant ──────────
    const crossSend = await presenceJson(host.base, cookieA, 'send', { session: a1, to: b1, text: 'WP34 跨租户探测' })
    const inboxB = await presenceJson(host.base, cookieB, 'inbox', { session: b1 })
    await report.run(`${prefix}-PRES-CROSS`, 'P0', `${profile} presence 跨账号投递 403 + 审计 cross-tenant + B 收件箱零污染 + no-store`, async () => {
      const problems = []
      if (crossSend.status !== 403) problems.push(`status=${crossSend.status}`)
      if (crossSend.body?.error !== '目标会话属于其它账号,不允许跨租户投递') problems.push(`error=${String(crossSend.body?.error)}`)
      if (crossSend.noStore !== true) problems.push('cross response 非 no-store')
      if (inboxB.status !== 200 || (inboxB.body?.messages ?? []).length !== 0) problems.push(`B inbox status=${inboxB.status} messages=${(inboxB.body?.messages ?? []).length}`)
      const codes = readPresenceDeniedCodes(home)
      if (!codes.includes('cross-tenant')) problems.push(`audit codes=${codes.join(',') || 'none'}`)
      return verdict(problems.length === 0, `status=403 error=其它账号；B inbox=0；audit cross-tenant=true`, problems.join('; ').slice(0, 400))
    })

    // ── presence：跨账号/不存在同形 404 + 未登录 401 ──────────────────────
    const foreignSnap = await presenceJson(host.base, cookieA, 'snapshot', { session: b1 })
    const missingSnap = await presenceJson(host.base, cookieA, 'snapshot', { session: 'wp34-session-does-not-exist' })
    const anonymous = await presenceJson(host.base, '', 'snapshot', { session: a1 })
    await report.run(`${prefix}-PRES-HIDE`, 'P0', `${profile} presence 不泄漏存在性：他人会话与不存在会话同为 404 同文案，未登录 401`, async () => {
      const problems = []
      if (foreignSnap.status !== 404 || missingSnap.status !== 404) problems.push(`foreign=${foreignSnap.status} missing=${missingSnap.status}`)
      if (foreignSnap.body?.error !== missingSnap.body?.error) problems.push('跨账号与不存在错误文案不同')
      if (foreignSnap.noStore !== true) problems.push('404 非 no-store')
      if (anonymous.status !== 401) problems.push(`anonymous status=${anonymous.status}`)
      return verdict(problems.length === 0, `foreign=${foreignSnap.status} missing=${missingSnap.status} 同文案；anonymous=${anonymous.status}`, problems.join('; '))
    })

    // ── presence：参谋保留会话拒绝 ───────────────────────────────────────
    const adviserSend = await presenceJson(host.base, cookieA, 'send', { session: a1, to: adviserSession, text: 'WP34 参谋探测' })
    await report.run(`${prefix}-PRES-ADVISER`, 'P0', `${profile} presence 参谋会话保留：投递 403 + 审计 adviser-reserved`, async () => {
      const problems = []
      if (adviserSend.status !== 403) problems.push(`status=${adviserSend.status}`)
      if (adviserSend.body?.error !== '参谋等私人旁注会话不参与会话协作(上游纪律:主会话不得主动寻址)') problems.push(`error=${String(adviserSend.body?.error)}`)
      const codes = readPresenceDeniedCodes(home)
      if (!codes.includes('adviser-reserved')) problems.push(`audit codes=${codes.join(',') || 'none'}`)
      return verdict(problems.length === 0, 'status=403 参谋保留；audit adviser-reserved=true', problems.join('; ').slice(0, 400))
    })

    // ── presence：子→外部主拒绝（真实 subagent 子会话）────────────────────
    const spawnPrompt = await promptSession(host.base, cookieA, a1, 'WP34_SPAWN_SUBAGENT please spawn one child then stop')
    let childId
    if (spawnPrompt.ok === true) {
      childId = await waitFor(async () => {
        const snapshot = await presenceJson(host.base, cookieA, 'snapshot', { session: a1 })
        const entry = rosterEntries(snapshot.body).find(item => item.role === 'sub' || item.role === '子会话')
        return entry?.sessionId
      }, 45_000, 1500, 'child roster entry')
    }
    await report.run(`${prefix}-PRES-SUB-SPAWN`, 'P0', `${profile} 真实 subagent 子会话进花名册，花名册按会话树收窄`, async () => {
      if (spawnPrompt.ok !== true) return verdict(false, '', `session/prompt 失败 status=${spawnPrompt.status}`)
      if (childId === undefined) return verdict(false, '', '45s 内花名册未出现子会话（mock 已返回 subagent 工具调用）')
      const problems = []
      const snapA1After = await presenceJson(host.base, cookieA, 'snapshot', { session: a1 })
      if (!rosterIds(snapA1After.body).includes(childId)) problems.push('父花名册缺子会话')
      const snapSub = await presenceJson(host.base, cookieA, 'snapshot', { session: childId })
      if (snapSub.status !== 200) problems.push(`子会话 snapshot status=${snapSub.status}`)
      const subIds = rosterIds(snapSub.body)
      if (!subIds.includes(a1)) problems.push('子会话花名册缺父会话')
      if (containsAny(subIds, [a2, b1, adviserSession])) problems.push(`子会话花名册越界:${subIds.join(',')}`)
      const snapA2 = await presenceJson(host.base, cookieA, 'snapshot', { session: a2 })
      if (rosterIds(snapA2.body).includes(childId)) problems.push('A2 花名册可见他树子会话')
      return verdict(problems.length === 0, `child=${childId}；子视角仅见父会话（不含 A2/B1/参谋）；A2 不见子会话`, problems.join('; ').slice(0, 400))
    })

    await report.run(`${prefix}-PRES-SUB-DENY`, 'P0', `${profile} 子→外部主 403（审计 sub-to-foreign-main-disabled）、子→B 403、主→子可投递、allowSubToForeignMain 不可经 HTTP 改写`, async () => {
      if (childId === undefined) return verdict(false, '', '前置子会话未创建')
      const problems = []
      const subToA2 = await presenceJson(host.base, cookieA, 'send', { session: childId, to: a2, text: 'WP34 子到外部主探测' })
      if (subToA2.status !== 403) problems.push(`sub→A2 status=${subToA2.status}`)
      if (!String(subToA2.body?.error ?? '').includes('子会话不能直接联系其它主会话')) problems.push(`sub→A2 error=${String(subToA2.body?.error)}`)
      const subToB1 = await presenceJson(host.base, cookieA, 'send', { session: childId, to: b1, text: 'WP34 子到跨租户探测' })
      if (subToB1.status !== 403) problems.push(`sub→B1 status=${subToB1.status}`)
      const mainToChild = await presenceJson(host.base, cookieA, 'send', { session: a1, to: childId, text: 'WP34 父到子投递', mode: 'queue' })
      if (mainToChild.status !== 200 || (mainToChild.body?.delivered !== true && typeof mainToChild.body?.channel !== 'string')) {
        problems.push(`main→sub status=${mainToChild.status} body=${redact(JSON.stringify(mainToChild.body ?? null)).slice(0, 120)}`)
      }
      const codes = readPresenceDeniedCodes(home)
      if (!codes.includes('sub-to-foreign-main-disabled')) problems.push(`audit codes=${codes.join(',') || 'none'}`)
      const saveTry = await presenceJson(host.base, cookieA, 'save-settings', { session: a1, allowSubToForeignMain: true })
      if (saveTry.status !== 200 || saveTry.body?.allowSubToForeignMain !== false) problems.push(`save-settings allowSub=${String(saveTry.body?.allowSubToForeignMain)} status=${saveTry.status}`)
      const settings = await presenceJson(host.base, cookieA, 'settings', { session: a1 })
      if (settings.status !== 200 || settings.body?.allowSubToForeignMain !== false) problems.push(`settings allowSub=${String(settings.body?.allowSubToForeignMain)} status=${settings.status}`)
      return verdict(problems.length === 0, 'sub→A2=403(子→外部主)、sub→B1=403、main→sub=200 delivered、allowSubToForeignMain=false 不可改写、audit 命中', problems.join('; ').slice(0, 500))
    })

    // 供审计摘要（只含 code 列表与文件名单，无会话秘密）
    report.env[`${profile}Audit`] = writeAuditSummary(home, { home: `${profile}-home` })
  } catch (error) {
    report.add(`${prefix}-ERROR`, 'P0', STATUS.FAIL, `${profile} 活体测试异常`, error instanceof Error ? error.message : String(error))
  } finally {
    await host.stop()
  }
}

/* ------------------------------------------------------------------ 入口 */

async function main() {
  if (!existsSync(dshBin)) {
    console.error(`verify-cross-session-isolation: dsh CLI 不存在 (${dshBin})；先 pnpm install`)
    process.exit(1)
  }
  mkdirSync(workRoot, { recursive: true })
  const mock = await startMockLlm()
  try {
    await runStaticChecks()
    await runEmbedChecks(mock)
    await runLiveProfile('super', mock)
    await runLiveProfile('web', mock)
  } finally {
    await mock.close()
  }
  const code = report.finish()
  if (args.out !== '') {
    try { chmodSync(String(args.out), 0o600) } catch { /* ignore */ }
  }
  if (code !== 0) {
    const failed = report.cases.filter(item => item.status === STATUS.FAIL)
    console.error(`\nverify-cross-session-isolation: ${failed.length} case(s) failed: ${failed.map(item => item.id).join(', ')}`)
  }
  process.exitCode = code
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exitCode = 1
})
