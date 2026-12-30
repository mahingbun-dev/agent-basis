/**
 * 隔离基线门禁状态（设计 83 §4 / 开发 84 §2.1.D）。
 *
 * 基线不满足或显式 `ETERNA_DEGRADED_MODE=1` 时进入降级模式：
 * - 不创建 OS 用户、不 chmod/chown、不迁移、不安装 subprocess-drop / fs-permissions-wrap；
 * - 强制 `ETERNA_ALLOW_FULL_ACCESS=0`（danger-full-access 永久钳制为 workspace-write）；
 * - 读文件工具路径钳制为 Phase T 待做项，降级下未生效（sandbox.ts 仅覆盖 bash/pwsh/write/edit/terminal_open）。
 */

export type EternaEnv = Record<string, string | undefined>

export function isDegradedMode(env: EternaEnv = process.env): boolean {
  return env['ETERNA_DEGRADED_MODE'] === '1'
}

export function isFullAccessAllowed(env: EternaEnv = process.env): boolean {
  return env['ETERNA_ALLOW_FULL_ACCESS'] === '1' && !isDegradedMode(env)
}

export function forceDegradedMode(env: EternaEnv = process.env): void {
  env['ETERNA_DEGRADED_MODE'] = '1'
  env['ETERNA_ALLOW_FULL_ACCESS'] = '0'
}
