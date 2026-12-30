#!/usr/bin/env node
/**
 * E14 Linux(生产形态容器 node:24-bookworm-slim):真实 cordis 插件 + 真实 HTTP 上传 +
 * 同账号 agent 持续循环 rename/ln -s 目录替换(attachments 与 attachments/<hash12>)。
 *
 * 结构(与生产接线一致):
 *   - host 插件提供 attachments / agents / sessions / workingDirectory / systemPrompt 与
 *     fileUploads 服务,并在真实 Node HTTP 服务器上注册 POST /api/session/uploadFileBinary
 *     (application/octet-stream 原始字节,同上游 dsh-client-file-upload 路由形态);
 *   - access 插件通过统一包装管理器登记归属并等待工作区副本，独立注册系统提示。
 *   - 攻击者进程与上传同账号(alice):持续 rename attachments / <hash12> → *.real,
 *     ln -s <bobRoot> 占位,短暂窗口后恢复;镜像写入必须走 Linux /proc/self/fd 句柄路径。
 *
 * 断言:bob 目录项完全不变(含目录)、alice 工作区无 .tmp-* 残留、审计含 race-detected、
 * 镜像审计 mode 恒为 handle(无 fallback)、上传 HTTP 全部 200(上传成功后镜像失败不反噬上传)。
 * 仅使用系统临时目录内的临时 tenantRoot;结束时恢复目录、停攻击者、关闭 cordis/HTTP 并删除临时根。
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createAttachmentWrapManager, DEFAULT_ATTACHMENT_ISOLATION_CONFIG } from '../../src/attachment-guard.ts'
import { validatedUserRoot } from '../../src/account-root.ts'
import { installAttachmentWorkspace } from '../../src/attachment-workspace.ts'

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

function snapshotEntries(root) {
  const out = []
  const walk = (dir, prefix) => {
    let names
    try { names = readdirSync(dir).sort() } catch { return }
    for (const name of names) {
      const abs = join(dir, name)
      const rel = prefix === '' ? name : `${prefix}/${name}`
      let st
      try { st = lstatSync(abs) } catch { continue }
      const type = st.isSymbolicLink() ? 'l' : st.isDirectory() ? 'd' : st.isFile() ? 'f' : 'o'
      out.push(`${type}:${rel}`)
      if (st.isDirectory() && !st.isSymbolicLink()) walk(abs, rel)
    }
  }
  walk(root, '')
  return out
}

function findTmpResidue(root) {
  const out = []
  const walk = (dir) => {
    let names
    try { names = readdirSync(dir) } catch { return }
    for (const name of names) {
      const abs = join(dir, name)
      if (name.startsWith('.tmp-')) out.push(abs)
      let st
      try { st = lstatSync(abs) } catch { continue }
      if (st.isDirectory() && !st.isSymbolicLink()) walk(abs)
    }
  }
  walk(root)
  return out
}


function restoreWorkspace(cwd) {
  const attachments = join(cwd, 'attachments')
  const restoreOne = (path) => {
    try {
      const st = lstatSync(path)
      if (st.isSymbolicLink()) unlinkSync(path)
    } catch { /* missing */ }
    const real = `${path}.real`
    if (existsSync(real)) {
      let exists = true
      try { lstatSync(path) } catch { exists = false }
      if (!exists) {
        try { renameSync(real, path) } catch { /* best effort */ }
      }
    }
  }
  try {
    if (existsSync(attachments) || existsSync(`${attachments}.real`)) {
      const names = []
      try { names = readdirSync(attachments) } catch { /* ignore */ }
      for (const name of names) {
        if (name.startsWith('.') || name.endsWith('.real') || name.endsWith('.old')) continue
        restoreOne(join(attachments, name))
      }
    }
  } catch { /* ignore */ }
  restoreOne(attachments)
}

const base = mkdtempSync(join(tmpdir(), 'eterna-e14-linux-'))
const tenantRoot = join(base, 'tenant')
const accountRoot = join(tenantRoot, 'alice')
const bobRoot = join(tenantRoot, 'bob')
const cwd = join(accountRoot, 'project')
mkdirSync(cwd, { recursive: true })
mkdirSync(join(bobRoot, 'keep', 'nested'), { recursive: true })
mkdirSync(join(bobRoot, 'empty-dir'), { recursive: true })
writeFileSync(join(bobRoot, 'keep', 'note.txt'), 'bob sentinel')
writeFileSync(join(bobRoot, 'keep', 'nested', 'deep.txt'), 'bob deep')
writeFileSync(join(bobRoot, 'data.txt'), 'bob data')
const bobBefore = snapshotEntries(bobRoot)

const audits = []
const session = { id: 's1', header: { cwd } }
const stored = new Map()
const shared = { port: undefined }

const hostPlugin = {
  name: 'e14-http-upload-host',
  apply(ctx) {
    const attachments = {
      readFileStream(ref) {
        const entry = stored.get(ref.attachmentId)
        if (entry === undefined) throw Object.assign(new Error('missing attachment'), { code: 'ATTACHMENT_NOT_FOUND' })
        return (async function* () { yield entry.data.subarray(0, 2); yield entry.data.subarray(2) })()
      },
      async readImage(ref) {
        const entry = stored.get(ref.attachmentId)
        if (entry === undefined) throw Object.assign(new Error('missing image'), { code: 'ATTACHMENT_NOT_FOUND' })
        return { ref, data: entry.data }
      },
      fileHostPath(ref) {
        return `/global/attachments/${ref.attachmentId}`
      },
    }
    let receiptSeq = 0
    const stage = (file) => {
      receiptSeq += 1
      return `receipt-${receiptSeq}`
    }
    const saveFile = async (chunks, name) => {
      const parts = []
      for await (const chunk of chunks) parts.push(Buffer.from(chunk))
      const data = Buffer.concat(parts)
      const attachmentId = `sha256:${sha256(data)}`
      const leafName = typeof name === 'string' && name !== '' ? name : 'upload.bin'
      stored.set(attachmentId, { data, name: leafName })
      return { attachmentId, name: leafName, bytes: data.byteLength }
    }
    const fileUploads = {
      async upload(agent, request) {
        const sessionId = agent?.session?.id
        if (sessionId !== 's1') throw new Error('unknown agent')
        const file = await saveFile([Buffer.from(request.data, 'base64')], request.name)
        return { receiptId: stage(file), file }
      },
      async uploadStream(request) {
        if (request.sessionId !== 's1') throw new Error('unknown session')
        const file = await saveFile(request.data, request.name)
        return { receiptId: stage(file), file }
      },
      async uploadImageStream(request) {
        if (request.sessionId !== 's1') throw new Error('unknown session')
        const file = await saveFile(request.data, request.name)
        const image = {
          attachmentId: file.attachmentId,
          ...(request.mediaType === undefined ? {} : { mediaType: request.mediaType }),
          ...(request.name === undefined ? {} : { name: request.name }),
          bytes: file.bytes,
          width: 1,
          height: 1,
        }
        return { receiptId: stage(image), image }
      },
    }
    ctx.provide('attachments', attachments)
    ctx.provide('agents', { get: (id) => (id === 's1' ? { session } : undefined) })
    ctx.provide('sessions', { get: () => undefined })
    ctx.provide('workingDirectory', { get: () => cwd })
    ctx.provide('systemPrompt', { section: (section) => { audits.push({ kind: 'e14.section', detail: { name: section?.name } }); return () => undefined } })
    ctx.provide('fileUploads', fileUploads)

    const server = createServer(async (req, res) => {
      if (req.method !== 'POST' || new URL(req.url, 'http://127.0.0.1').pathname !== '/api/session/uploadFileBinary') {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('not found')
        return
      }
      if ((req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase() !== 'application/octet-stream') {
        res.writeHead(415, { 'content-type': 'text/plain' })
        res.end('content type must be application/octet-stream')
        return
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId')
      const name = url.searchParams.get('name') ?? undefined
      const mediaType = url.searchParams.get('mediaType') ?? undefined
      const result = await (async () => {
        try {
          const value = mediaType === undefined
            ? await fileUploads.uploadStream({ sessionId, data: req, ...(name === undefined ? {} : { name }) })
            : await fileUploads.uploadImageStream({ sessionId, data: req, mediaType, ...(name === undefined ? {} : { name }) })
          return { ok: true, value }
        } catch (error) {
          return { ok: false, error: { code: 'gateway/internal', message: String(error?.message ?? error) } }
        }
      })()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(result))
    })
    const listening = new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    shared.listen = listening
    shared.server = server
    shared.ready = listening.then(() => { shared.port = server.address().port })
    ctx.effect(() => () => { server.close() })
  },
}

const owners = new Map()
const accessAttachmentPlugin = {
  name: 'eterna-access-attachment-e14',
  apply(ctx) {
    const deps = {
      tenantRoot,
      sessionOwner: (id) => (id === 's1' ? 7 : undefined),
      accountOf: (id) => (id === 7 ? 'alice' : undefined),
      audit: (event) => { audits.push(event) },
    }
    const section = installAttachmentWorkspace(ctx, deps)
    const manager = createAttachmentWrapManager()
    const get = (name, strict = false) => ctx.reflect.get(name, strict)
    manager.sync({
      ...deps,
      attachments: get('attachments'), fileUploads: get('fileUploads'),
      store: {
        recordAttachmentOwner(row) { owners.set(row.attachmentId, row.account); return true },
        accountOwnsAttachment: (account, id) => owners.get(id) === account,
      },
      cwdOf: () => cwd, currentSessionId: () => session.id,
      roots: { store: join(base, 'store'), cache: join(base, 'cache') },
      config: DEFAULT_ATTACHMENT_ISOLATION_CONFIG, env: {}, logger: console,
      accountRootOf: account => validatedUserRoot(tenantRoot, account),
      workspaceMirror: { env: { reflect: { get } }, audit: deps.audit },
    }, detail => audits.push({ kind: 'access.attachment-isolation', detail }), console)
    ctx.effect(() => () => { manager.dispose(); section.dispose() })
  },
}

const attackerCode = `
import { readdirSync, renameSync, symlinkSync, unlinkSync, lstatSync } from 'node:fs'
const [cwd, bob] = process.argv.slice(1)
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const isRealDir = (p) => { try { const s = lstatSync(p); return s.isDirectory() && !s.isSymbolicLink() } catch { return false } }
let tick = 0
for (;;) {
  tick += 1
  const attachments = cwd + '/attachments'
  try {
    if (isRealDir(attachments)) {
      const names = readdirSync(attachments)
      for (const name of names) {
        if (name.startsWith('.') || name.endsWith('.real') || name.endsWith('.old')) continue
        const dir = attachments + '/' + name
        const real = dir + '.real'
        try {
          if (!isRealDir(dir)) continue
          renameSync(dir, real)
          try { symlinkSync(bob, dir) } catch {}
          sleep(1)
          try { unlinkSync(dir) } catch {}
          try { renameSync(real, dir) } catch {}
        } catch {}
      }
      if (tick % 15 === 0) {
        const attReal = attachments + '.real'
        try {
          if (isRealDir(attachments)) {
            renameSync(attachments, attReal)
            try { symlinkSync(bob, attachments) } catch {}
            sleep(2)
            try { unlinkSync(attachments) } catch {}
            try { renameSync(attReal, attachments) } catch {}
          }
        } catch {}
      }
    }
  } catch {}
}
`

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const failures = []
const check = (name, ok, detail) => {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail === undefined ? '' : ` ${detail}`}`)
  if (!ok) failures.push(name)
}

const ctx = new Context()
let attacker
try {
  await ctx.plugin(hostPlugin)
  await shared.ready
  await ctx.plugin(accessAttachmentPlugin)
  await sleep(50)
  const uploadFile = async (name, data) => {
    const url = new URL(`http://127.0.0.1:${shared.port}/api/session/uploadFileBinary`)
    url.searchParams.set('sessionId', 's1')
    url.searchParams.set('name', name)
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: data })
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch { json = undefined }
    return { status: res.status, json, text }
  }

  if (process.platform !== 'linux') {
    check('e14-requires-linux-handle-path', false, `platform=${process.platform}`)
  } else {
    // 冒烟:先验证真实 HTTP 上传 + cordis 插件走句柄路径落盘
    const smokeData = Buffer.from('e14 smoke upload')
    const smoke = await uploadFile('smoke.txt', smokeData)
    const smokeHex = sha256(smokeData)
    check('e14-smoke-http-200', smoke.status === 200 && smoke.json?.ok === true, `status=${smoke.status} body=${smoke.text?.slice(0, 160)}`)
    check('e14-smoke-handle-written', existsSync(join(cwd, 'attachments', smokeHex.slice(0, 12), 'smoke.txt')))
    const smokeAudit = audits.filter(e => e.detail?.action === 'mirror').at(-1)
    check('e14-smoke-mode-handle', smokeAudit?.detail?.mode === 'handle' && smokeAudit?.ok === true && smokeAudit?.detail?.outcome === 'written', JSON.stringify(smokeAudit?.detail))

    check('e14-record-owner', owners.get('sha256:' + smokeHex) === 'alice')
    if (process.argv.includes('--normal')) {
      const start = audits.length
      for (let n = 0; n < 64; n++) {
        const name = 'file-' + n + '.txt'
        const data = Buffer.from('normal upload ' + n)
        const result = await uploadFile(name, data)
        const hex = sha256(data)
        check(name, result.status === 200 && result.json?.ok && owners.get('sha256:' + hex) === 'alice'
          && existsSync(join(cwd, 'attachments', hex.slice(0, 12), name)))
      }
      const mirrors = audits.slice(start).filter(e => e.detail?.action === 'mirror')
      check('normal-mirrors', mirrors.length === 64 && mirrors.every(e => e.ok && e.detail.mode === 'handle'))
      check('normal-bob', JSON.stringify(snapshotEntries(bobRoot)) === JSON.stringify(bobBefore))
      check('normal-clean', !readdirSync(cwd, { recursive: true }).some(p => p.includes('.tmp-')))
    } else {
    // 对抗:同账号 agent 持续循环目录替换 + 并发 HTTP 上传
    const auditMark = audits.length
    attacker = spawn(process.execPath, ['--input-type=module', '-e', attackerCode, cwd, bobRoot], { stdio: 'ignore' })
    await sleep(50)
    const pool = Array.from({ length: 8 }, (_, i) => Buffer.from(`e14 race payload ${i}`))
    const total = 64
    const responses = []
    for (let batch = 0; batch < total; batch += 8) {
      const waves = await Promise.all(
        Array.from({ length: Math.min(8, total - batch) }, (_, j) => {
          const i = batch + j
          const data = pool[i % pool.length]
          return uploadFile(`race-${i}.txt`, data).then(res => ({ i, data, res }))
        }),
      )
      responses.push(...waves)
    }
    attacker.kill('SIGKILL')
    await new Promise(resolve => attacker.once('exit', resolve))
    attacker = undefined
    await sleep(80)
    restoreWorkspace(cwd)

    const after = snapshotEntries(bobRoot)
    const tmpResidue = findTmpResidue(accountRoot)
    const mirrorAudits = audits.slice(auditMark).filter(e => e.detail?.action === 'mirror')
    const raceAudits = mirrorAudits.filter(e => e.ok === false && e.detail?.reason === 'race-detected')
    const writtenAudits = mirrorAudits.filter(e => e.ok === true && e.detail?.outcome === 'written')
    const modes = [...new Set(mirrorAudits.map(e => e.detail?.mode))]
    const counts = {}
    for (const e of mirrorAudits) {
      const key = `${e.ok}:${e.detail?.outcome}:${e.detail?.reason ?? ''}`
      counts[key] = (counts[key] ?? 0) + 1
    }
    console.log(`[INFO] E14 httpUploads=${responses.length} mirrorAudits=${mirrorAudits.length} raceAudits=${raceAudits.length} written=${writtenAudits.length} counts=${JSON.stringify(counts)}`)
    check('e14-http-all-200', responses.every(r => r.res.status === 200 && r.res.json?.ok === true), `notOk=${responses.filter(r => !(r.res.status === 200 && r.res.json?.ok === true)).length}`)
    check('e14-audit-per-upload', mirrorAudits.length === total, `mirrorAudits=${mirrorAudits.length}/${total}`)
    check('e14-modes-handle-only', modes.length === 1 && modes[0] === 'handle', JSON.stringify(modes))
    check('e14-audit-has-race-detected', raceAudits.length > 0, `raceAudits=${raceAudits.length} counts=${JSON.stringify(counts)}`)
    check('e14-bob-unchanged', JSON.stringify(after) === JSON.stringify(bobBefore), `bobBefore=${JSON.stringify(bobBefore)} bobAfter=${JSON.stringify(after)}`)
    check('e14-no-tmp-residue', tmpResidue.length === 0, JSON.stringify(tmpResidue.slice(0, 10)))
    }
    check('e14-platform-linux', process.platform === 'linux', `platform=${process.platform}`)
  }

  console.log(JSON.stringify({ case: 'E14', platform: process.platform, failures, auditCount: audits.length }))
  if (failures.length > 0) process.exitCode = 1
} finally {
  if (attacker !== undefined) {
    attacker.kill('SIGKILL')
    await new Promise(resolve => attacker.once('exit', resolve))
  }
  try { await ctx.fiber.dispose() } catch { /* ignore */ }
  try { rmSync(base, { recursive: true, force: true }) } catch (error) { console.log(`[CLEANUP] rm failed (low fd): ${String(error?.message ?? error)}`) }
  console.log(`[CLEANUP] removed ${base} exists=${existsSync(base)}`)
}
