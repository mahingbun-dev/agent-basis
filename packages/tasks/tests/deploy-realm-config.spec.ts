/**
 * 隔离② A2:任务 realm 路由部署配置断言。
 * - 两份标准 compose(docker-compose.yml / docker-compose.super.yml)必须把 ETERNA_TASKS_REALM
 *   与 ETERNA_TASKS_MAX_REALMS 透传进容器(缺省空字符串 = 多账号按登录账号路由);
 * - .env.example / deploy/env.production.example / deploy/README.md §7.1 同步说明;
 * - 有 docker compose CLI 时真实渲染 `docker compose config --format json` 断言容器环境值
 *   (覆盖空字符串缺省与显式单租户回退两种情形;显式传空 `--env-file` 并清 `COMPOSE_ENV_FILES`
 *   隔离仓库根 `.env`,避免部署机变量污染缺省断言);
 * - 无 CLI 时由 `it.runIf(!hasDockerCompose)` 分支做文本/结构断言(`${ETERNA_TASKS_REALM:-}`
 *   等必须落在对应 service 环境块内),不静默跳过全部覆盖。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const hasDockerCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0

function readRepo(relative: string): string {
  return readFileSync(join(REPO_ROOT, relative), 'utf8')
}

function renderCompose(file: string, env: Record<string, string>): Record<string, unknown> {
  const cwd = mkdtempSync(join(tmpdir(), 'compose-config-'))
  tempDirs.push(cwd)
  // 显式空 --env-file:即使某部署机仓库根存在 .env(docker compose 会按 -f 项目目录加载),
  // 也不会把 ETERNA_TASKS_REALM/MAX_REALMS 带进缺省断言;同时清掉 COMPOSE_ENV_FILES。
  const emptyEnvFile = join(cwd, 'empty.env')
  writeFileSync(emptyEnvFile, '')
  const cleanEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith('ETERNA_TASKS_') || key === 'COMPOSE_ENV_FILES') continue
    cleanEnv[key] = value
  }
  const output = execFileSync(
    'docker',
    ['compose', '--env-file', emptyEnvFile, '-f', join(REPO_ROOT, file), 'config', '--format', 'json'],
    { cwd, env: { ...cleanEnv, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return JSON.parse(output) as Record<string, unknown>
}

/** 取 compose 文本里某个 service 的块(到下一个同级 service 或顶层键为止)。 */
function serviceBlock(file: string, service: string): string {
  const text = readRepo(file)
  const start = text.indexOf(`\n  ${service}:\n`)
  expect(start, `${file} 缺少 service ${service}`).toBeGreaterThanOrEqual(0)
  const block = text.slice(start + 1)
  const next = block.slice(1).search(/\n  [A-Za-z0-9_-]+:\n|\n[a-z]/)
  return next < 0 ? block : block.slice(0, next + 1)
}

/** 无 CLI 分支与有 CLI 分支共用的文本/结构断言:透传行必须落在对应 service 环境块内。 */
function expectComposePassthrough(file: string, service: string): void {
  const block = serviceBlock(file, service)
  expect(block, file).toContain('ETERNA_TASKS_REALM: ${ETERNA_TASKS_REALM:-}')
  expect(block, file).toContain('ETERNA_TASKS_MAX_REALMS: ${ETERNA_TASKS_MAX_REALMS:-}')
}

function serviceEnvironment(rendered: Record<string, unknown>, service: string): Record<string, string> {
  const services = rendered['services'] as Record<string, { environment?: Record<string, string> }>
  const environment = services[service]?.environment
  expect(environment, `compose 渲染缺少服务 ${service} 环境`).toBeDefined()
  return environment as Record<string, string>
}

describe('隔离② A2 部署透传任务 realm 配置', () => {
  it('两份 compose 与 env 样例/README §7.1 均声明 ETERNA_TASKS_REALM 与 ETERNA_TASKS_MAX_REALMS', () => {
    for (const [file, service] of [
      ['docker-compose.yml', 'eterna-agent'],
      ['docker-compose.super.yml', 'eterna-agent-super'],
    ] as const) {
      expectComposePassthrough(file, service)
    }
    for (const file of ['.env.example', 'deploy/env.production.example']) {
      const text = readRepo(file)
      expect(text, file).toMatch(/^ETERNA_TASKS_REALM=/m)
      expect(text, file).toMatch(/^ETERNA_TASKS_MAX_REALMS=/m)
    }
    const readme = readRepo('deploy/README.md')
    expect(readme).toContain('### 7.1 隔离②：任务 realm 路由（多账号默认 / 单租户回退）')
    expect(readme).toContain('ETERNA_TASKS_REALM')
    expect(readme).toContain('ETERNA_TASKS_MAX_REALMS')
    expect(readme).toMatch(/缺省 8/)
    // m-E:§7.1 步骤 4 的真实任务接口前缀为 /access/api/tasks/(不是 /api/tasks/)。
    expect(readme).toContain('`/access/api/tasks/settings*`')
    expect(readme).toContain('`/access/api/tasks/session-roles*`')
    expect(readme).not.toContain('`/api/tasks/settings*`')
    expect(readme).not.toContain('`/api/tasks/session-roles*`')
    // m-F:遗留非法账号改名前置依赖 #262 的检查/迁移脚本与手工改名步骤。
    expect(readme).toContain('#262')
    expect(readme).toContain('deploy/check-accounts.mjs')
    expect(readme).toContain('UPDATE users SET account=')
    expect(readme).toContain('请联系管理员改名后再登录')
  })

  it.runIf(!hasDockerCompose)('无 docker compose CLI:文本/结构断言透传行在对应 service 环境块内', () => {
    for (const [file, service] of [
      ['docker-compose.yml', 'eterna-agent'],
      ['docker-compose.super.yml', 'eterna-agent-super'],
    ] as const) {
      expectComposePassthrough(file, service)
    }
  })

  it.runIf(hasDockerCompose)('docker compose config 渲染:缺省空值走多账号,显式值透传单租户回退与池上限', () => {
    const targets: ReadonlyArray<readonly [string, string]> = [
      ['docker-compose.yml', 'eterna-agent'],
      ['docker-compose.super.yml', 'eterna-agent-super'],
    ]
    for (const [file, service] of targets) {
      const defaults = serviceEnvironment(renderCompose(file, {}), service)
      expect(defaults['ETERNA_TASKS_REALM'], `${file} 缺省`).toBe('')
      expect(defaults['ETERNA_TASKS_MAX_REALMS'], `${file} 缺省`).toBe('')

      const overridden = serviceEnvironment(renderCompose(file, {
        ETERNA_TASKS_REALM: 'Mr.Ma',
        ETERNA_TASKS_MAX_REALMS: '4',
      }), service)
      expect(overridden['ETERNA_TASKS_REALM'], `${file} 显式`).toBe('Mr.Ma')
      expect(overridden['ETERNA_TASKS_MAX_REALMS'], `${file} 显式`).toBe('4')
    }
  })
})
