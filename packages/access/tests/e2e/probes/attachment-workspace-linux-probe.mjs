#!/usr/bin/env node
/**
 * attachment-workspace Linux 对抗探针(79/80 号评审阻塞 1/2、应改 2):
 * 只在临时 tenantRoot(系统临时目录,退出前清理)内运行,不触碰生产 /data 或真实账号。
 *
 * 用例(需 Linux `/proc/self/fd`;在 node:24-bookworm-slim 容器内运行):
 *   normal      正常上传 → 句柄路径写入、bob 目录项不变、无 .tmp-* 残留
 *   lowfd       评审原场景:bash -c 'ulimit -n 20; node ... --case lowfd'
 *               → fd 耗尽 EMFILE 必须 failed/write-failed(不降级、不写副本、无 fallback 系统调用)
 *   mkdir-swap  mkdir attachments 前由同账号 agent 替换 cwd 为指向 bob 的 symlink
 *               → 经已打开父 fd mkdir 落在本人旧目录、身份校验失败 race-detected、bob 目录项零变化(含目录)
 *   swap-loop   同账号 agent 循环 rename + ln -s 替换 attachments 与 <hash12> 目录,
 *               并发 300 次镜像 → bob 目录项零变化(含目录)、无 .tmp-* 残留、审计含 race-detected、mode 恒 handle
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mirrorToWorkspace } from '../../../src/attachment-workspace.ts'

const caseName = (() => {
  const idx = process.argv.indexOf('--case')
  return idx >= 0 && process.argv[idx + 1] !== undefined ? process.argv[idx + 1] : 'normal'
})()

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

const base = mkdtempSync(join(tmpdir(), 'eterna-e14-probe-'))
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
let currentData = Buffer.from(`probe-${caseName}`)
const env = {
  reflect: {
    get(name) {
      if (name === 'agents') return { get: () => ({ session }) }
      if (name === 'sessions') return { get: () => session }
      if (name === 'workingDirectory') return { get: () => cwd }
      if (name === 'attachments') {
        return {
          readFileStream: () => (async function* () { yield currentData })(),
          readImage: async () => ({ data: currentData }),
        }
      }
      return undefined
    },
  },
}
const deps = {
  tenantRoot,
  sessionOwner: (id) => (id === 's1' ? 7 : undefined),
  accountOf: (id) => (id === 7 ? 'alice' : undefined),
  audit: (event) => { audits.push(event) },
}

const failures = []
const check = (name, ok, detail) => {
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail === undefined ? '' : ` ${detail}`}`)
  if (!ok) failures.push(name)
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

let attacker
try {
  if (caseName === 'normal') {
    currentData = Buffer.from('linux normal handle payload')
    const hex = sha256(currentData)
    const ref = { attachmentId: `sha256:${hex}`, name: 'normal.txt', bytes: currentData.byteLength }
    const result = await mirrorToWorkspace(env, deps, 's1', 'file', ref)
    const target = join(cwd, 'attachments', hex.slice(0, 12), 'normal.txt')
    check('normal-written-handle', result.ok === true && result.outcome === 'written' && result.mode === 'handle', JSON.stringify(result))
    check('normal-content', existsSync(target) && readFileSync(target).equals(currentData))
    check('normal-bob-unchanged', JSON.stringify(snapshotEntries(bobRoot)) === JSON.stringify(bobBefore))
    check('normal-no-tmp', findTmpResidue(accountRoot).length === 0)
  } else if (caseName === 'lowfd') {
    currentData = Buffer.from('linux low fd emfile payload')
    const hex = sha256(currentData)
    const ref = { attachmentId: `sha256:${hex}`, name: 'lowfd.txt', bytes: currentData.byteLength }
    const fallbackOps = []
    const result = await mirrorToWorkspace(env, deps, 's1', 'file', ref, {
      hooks: { beforeFallbackSyscall: (op) => { fallbackOps.push(op) } },
    })
    const target = join(cwd, 'attachments', hex.slice(0, 12), 'lowfd.txt')
    check('lowfd-no-fallback-write', result.ok === false && result.outcome === 'failed', JSON.stringify(result))
    check('lowfd-not-fallback', result.mode !== 'fallback', `mode=${result.mode}`)
    check('lowfd-no-content', !existsSync(target))
    check('lowfd-no-fallback-syscall', fallbackOps.length === 0, JSON.stringify(fallbackOps))
    check('lowfd-bob-unchanged', JSON.stringify(snapshotEntries(bobRoot)) === JSON.stringify(bobBefore))
    const last = audits[audits.length - 1]
    check('lowfd-audit-failed', last?.ok === false && last?.detail?.outcome === 'failed' && last?.detail?.mode === 'handle', JSON.stringify(last?.detail))
  } else if (caseName === 'mkdir-swap') {
    currentData = Buffer.from('linux mkdir stage swap payload')
    const hex = sha256(currentData)
    const ref = { attachmentId: `sha256:${hex}`, name: 'mk.txt', bytes: currentData.byteLength }
    let fired = false
    const result = await mirrorToWorkspace(env, deps, 's1', 'file', ref, {
      hooks: {
        beforeMkdir: (name) => {
          if (name === 'attachments' && !fired) {
            fired = true
            renameSync(cwd, `${cwd}.old`)
            symlinkSync(bobRoot, cwd)
          }
        },
      },
    })
    const after = snapshotEntries(bobRoot)
    check('mkdir-fired', fired)
    check('mkdir-race-detected', result.ok === false && result.reason === 'race-detected' && result.mode === 'handle', JSON.stringify(result))
    check('mkdir-attachments-in-own-old-dir', existsSync(join(`${cwd}.old`, 'attachments')), 'fd-relative mkdir stayed in alice old cwd')
    check('mkdir-bob-unchanged', JSON.stringify(after) === JSON.stringify(bobBefore), `bobBefore=${JSON.stringify(bobBefore)} bobAfter=${JSON.stringify(after)}`)
    check('mkdir-no-tmp', findTmpResidue(accountRoot).length === 0)
    check('mkdir-audit-race', audits.some(e => e.ok === false && e.detail?.reason === 'race-detected' && e.detail?.mode === 'handle'))
  } else if (caseName === 'swap-loop') {
    attacker = spawn(process.execPath, ['--input-type=module', '-e', attackerCode, cwd, bobRoot], { stdio: 'ignore' })
    await new Promise(resolve => setTimeout(resolve, 50))
    const iterations = 300
    const pool = Array.from({ length: 8 }, (_, i) => Buffer.from(`linux swap-loop payload ${i}`))
    const counts = {}
    const modes = new Set()
    for (let i = 0; i < iterations; i++) {
      currentData = pool[i % pool.length]
      const hex = sha256(currentData)
      const ref = { attachmentId: `sha256:${hex}`, name: `f-${i}.txt`, bytes: currentData.byteLength }
      const result = await mirrorToWorkspace(env, deps, 's1', 'file', ref)
      modes.add(result.mode ?? 'none')
      const key = `${result.ok}:${result.outcome}:${result.reason ?? ''}`
      counts[key] = (counts[key] ?? 0) + 1
      if (i % 10 === 0) await new Promise(resolve => setTimeout(resolve, 0))
    }
    attacker.kill('SIGKILL')
    await new Promise(resolve => attacker.once('exit', resolve))
    attacker = undefined
    await new Promise(resolve => setTimeout(resolve, 50))
    restoreWorkspace(cwd)
    const after = snapshotEntries(bobRoot)
    const tmpResidue = findTmpResidue(accountRoot)
    const raceAudits = audits.filter(e => e.ok === false && e.detail?.reason === 'race-detected')
    check('swaploop-modes-handle-only', modes.size === 1 && modes.has('handle'), JSON.stringify([...modes]))
    check('swaploop-bob-unchanged', JSON.stringify(after) === JSON.stringify(bobBefore), `bobBefore=${JSON.stringify(bobBefore)} bobAfter=${JSON.stringify(after)}`)
    check('swaploop-no-tmp', tmpResidue.length === 0, JSON.stringify(tmpResidue.slice(0, 5)))
    check('swaploop-audit-has-race', raceAudits.length > 0, `raceAudits=${raceAudits.length}`)
    check('swaploop-audit-mode', audits.every(e => e.detail?.mode !== 'fallback'), 'no fallback audits')
    console.log(`[INFO] swaploop counts=${JSON.stringify(counts)} raceAudits=${raceAudits.length}`)
  } else {
    console.error(`unknown case: ${caseName}`)
    process.exitCode = 2
  }
  console.log(JSON.stringify({ case: caseName, platform: process.platform, failures, audits: audits.length }))
  if (failures.length > 0) process.exitCode = 1
} finally {
  if (attacker !== undefined) {
    attacker.kill('SIGKILL')
    await new Promise(resolve => attacker.once('exit', resolve))
  }
  try { rmSync(base, { recursive: true, force: true }) } catch (error) { console.log(`[CLEANUP] rm failed (low fd): ${String(error?.message ?? error)}`) }
  console.log(`[CLEANUP] removed ${base} exists=${existsSync(base)}`)
}
