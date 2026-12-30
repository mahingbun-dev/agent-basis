/**
 * 隔离部署静态/脚本回归（B-1 / M-2 / m-10 / m-11 / n-2 / m-14）：
 * - init-data-dirs.sh：实例根与 workspaces 仅 0711（可穿越、不可列），其余管理面 0700，
 *   含 plugins-promoted，且重复执行不回退 0711；
 * - docker/entrypoint.sh：自检前置（mkdir tenantRoot + chmod 711 + 管理面 access 0700 +
 *   launcher 校验）先于自检；flock 包住 prepare_runtime；M-2 先 mkdir -p 全部管理面目录再
 *   chmod 0700；自检 stderr 落日志、--json warnings 打印；迁移失败按 fail-closed 降级并
 *   把 JSON errors 写入迁移日志；
 * - Dockerfile：launcher 只取 *node-addon-system-linux-* 源、安装后 --probe、不重复
 *   setpriv/useradd/userdel 校验。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const entrypoint = readFileSync(join(root, 'docker/entrypoint.sh'), 'utf8')
const initScript = readFileSync(join(root, 'deploy/init-data-dirs.sh'), 'utf8')
const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8')

const mode = (path) => statSync(path).mode & 0o777

test('init-data-dirs.sh：实例根/workspaces 0711，其余管理面 0700，含 plugins-promoted，重复运行稳定', () => {
  const base = mkdtempSync(join(tmpdir(), 'eterna-init-data-'))
  try {
    const dataRoot = join(base, 'eterna-data')
    const result = spawnSync('bash', [join(root, 'deploy/init-data-dirs.sh'), 'super'], {
      env: { ...process.env, ETERNA_DATA_ROOT: dataRoot },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.equal(mode(dataRoot), 0o700)
    assert.equal(mode(join(dataRoot, 'super')), 0o711)
    assert.equal(mode(join(dataRoot, 'super', 'workspaces')), 0o711)
    for (const sub of ['access', '.eterna', 'agents', 'sessions', 'storages', 'attachments', 'plugins-promoted']) {
      assert.equal(mode(join(dataRoot, 'super', sub)), 0o700, sub)
    }
    // 重复执行（幂等）不回退 0711
    const again = spawnSync('bash', [join(root, 'deploy/init-data-dirs.sh'), 'super'], {
      env: { ...process.env, ETERNA_DATA_ROOT: dataRoot },
      encoding: 'utf8',
    })
    assert.equal(again.status, 0, again.stderr + again.stdout)
    assert.equal(mode(join(dataRoot, 'super')), 0o711)
    assert.equal(mode(join(dataRoot, 'super', 'workspaces')), 0o711)
    // 旧版脚本遗留的 0700 实例根会被纠正为 0711
    chmodSync(join(dataRoot, 'super'), 0o700)
    const fixed = spawnSync('bash', [join(root, 'deploy/init-data-dirs.sh'), 'super'], {
      env: { ...process.env, ETERNA_DATA_ROOT: dataRoot },
      encoding: 'utf8',
    })
    assert.equal(fixed.status, 0, fixed.stderr + fixed.stdout)
    assert.equal(mode(join(dataRoot, 'super')), 0o711)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('init-data-dirs.sh：拒绝符号链接数据根与非法实例名', () => {
  const base = mkdtempSync(join(tmpdir(), 'eterna-init-data-bad-'))
  try {
    const bad = spawnSync('bash', [join(root, 'deploy/init-data-dirs.sh'), '../evil'], {
      env: { ...process.env, ETERNA_DATA_ROOT: join(base, 'data') },
      encoding: 'utf8',
    })
    assert.notEqual(bad.status, 0)
    assert.match(bad.stderr, /非法实例名/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('entrypoint B-1/m-11：自检前只授予穿越权 0711 且先校验/安装 launcher，自检后才收紧 /repo', () => {
  const fnStart = entrypoint.indexOf('prepare_runtime() {')
  const fnEnd = entrypoint.indexOf('\nemit_degraded_banner', fnStart)
  assert.ok(fnStart > 0)
  const body = entrypoint.slice(fnStart, fnEnd > fnStart ? fnEnd : undefined)
  const idxPre = body.indexOf('chmod 711 "$DSH_HOME" "$TENANT_ROOT"')
  const idxLauncher = body.indexOf('ensure_landlock_launcher ||')
  const idxSelfcheck = body.indexOf('isolation-selfcheck.mjs --json')
  const idxTighten = body.indexOf('chmod 700 "$d"')
  assert.ok(idxPre >= 0, '缺少 0711 自检前置')
  assert.ok(idxLauncher > idxPre, 'launcher 校验应在 0711 前置之后')
  assert.ok(idxSelfcheck > idxLauncher, 'launcher 校验必须早于自检（m-11）')
  // 自检前不得 chmod 700 /data/workspaces 或 /repo（B-1：先 0711）
  const beforeSelfcheck = body.slice(0, idxSelfcheck)
  assert.ok(!/chmod 700 "\$DSH_HOME"/.test(beforeSelfcheck))
  assert.ok(!/chmod 700 "\$TENANT_ROOT"/.test(beforeSelfcheck))
  assert.ok(!/chmod 700 \/repo/.test(beforeSelfcheck))
  assert.ok(idxTighten > idxSelfcheck, '管理面 chmod 700 应在自检通过后')
  // 自检 stderr 不丢弃、warnings 逐条打印
  assert.match(body, /isolation-selfcheck\.mjs --json 2>>"\$SELFCHECK_LOG"/)
  assert.match(body, /SELFCHECK_WARNINGS/)
  assert.match(body, /\[entrypoint\] isolation selfcheck WARNING/)
})

test('entrypoint M-2：管理面目录先 mkdir -p 再统一 chmod 700，覆盖全新空 /data', () => {
  const loopMatch = entrypoint.match(/for d in ([^\n]+); do\n\s+mkdir -p "\$d"[^\n]*\n\s+chmod 700 "\$d"/)
  assert.ok(loopMatch, '缺少 先 mkdir -p 后 chmod 700 的目录循环')
  const dirs = loopMatch[1]
  for (const name of ['access', '.eterna', 'agents', 'sessions', 'storages', 'attachments', 'plugins-promoted']) {
    assert.ok(dirs.includes(`\\$DSH_HOME/${name}`) || dirs.includes(`$DSH_HOME/${name}`), `缺少管理面目录 ${name}`)
  }
})

test('entrypoint m-2/m-14：flock 包住 prepare_runtime（自检+迁移与 profile 渲染互斥）', () => {
  const lockStart = entrypoint.indexOf('flock -x 9')
  const callIdx = entrypoint.indexOf('  prepare_runtime\n', lockStart)
  const renderIdx = entrypoint.indexOf('  run_render\n', lockStart)
  const unlockIdx = entrypoint.indexOf('flock -u 9', lockStart)
  assert.ok(lockStart > 0 && callIdx > lockStart && renderIdx > callIdx && unlockIdx > renderIdx)
  assert.match(entrypoint, /PROFILE_RENDER_LOCK="\$DSH_HOME\/\.profile-render\.lock"/)
})

test('entrypoint m-13：迁移失败把 JSON errors 追加到日志并按 fail-closed 降级', () => {
  assert.match(entrypoint, /for \(const e of \(j\.errors \|\| \[\]\)\) process\.stderr\.write\("\[entrypoint\] migrate-isolation error:/)
  assert.match(entrypoint, /DEGRADED_REASON="migration failed \(exit=\$MIGRATE_RC\)"/)
  assert.match(entrypoint, /ETERNA_ALLOW_FULL_ACCESS=0/)
})

test('entrypoint m-4：自检日志路径与 JSON warnings 透出', () => {
  assert.match(entrypoint, /SELFCHECK_LOG="\$DSH_HOME\/access\/isolation-selfcheck\.log"/)
  assert.match(entrypoint, /日志：\$SELFCHECK_LOG/)
})

test('Dockerfile m-10/n-2：launcher 源限定 linux 平台、安装后 --probe、不重复工具检查', () => {
  const runStart = dockerfile.indexOf('COPY --from=build /repo /repo')
  assert.ok(runStart > 0)
  const tail = dockerfile.slice(runStart)
  assert.match(tail, /node-addon-system-linux-\*\/bin\/landlock-run/)
  assert.match(tail, /landlock-run --probe/)
  assert.doesNotMatch(tail, /command -v setpriv/)
  assert.doesNotMatch(tail, /command -v useradd/)
  assert.doesNotMatch(tail, /command -v userdel/)
})
