/**
 * 设置弹窗分区「会话间协作」。
 *
 * ## 形态纪律(frontend-style §6 + AGENTS.md 铁律 4/5)
 * - 原生扩展点 = `settings.section` 分区,**不自建独立页面**;
 * - 本分区是**只读**配置面:部署级开关在 profile/config 里,这里只把「当前生效值」
 *   摊开给人看,并给出改哪里(不是把部署配置变成普通用户的运行期开关——那会让
 *   「谁能给谁发消息」这条授权边界变成任何人可改);
 * - 无破坏性操作、无 confirm/alert;文案全中文;数值带单位与区间说明。
 *
 * ## 为什么只读
 * 四个字段(是否允许子→外部主、重叠阈值、claim/message TTL)都是**安全相关**:
 * 放开子→外部主等于拓宽投递面,压低阈值等于让告警泛滥(告警泛滥会让人一律无视,
 * 比不告警更糟)。这些必须由部署者决定(profile/config),不能在设置弹窗里被
 * 普通用户随手改。真正需要用户级开关的是 P3(每用户覆盖),那时再加写入面。
 */
import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { Icon } from '@eterna/ui/icons'
import { PresenceApiError, fetchConfig, type PresenceConfigView } from './api.ts'

/** 毫秒 → 中文时长(取最大整数单位,不显示小数)。 */
function durationText(ms: number): string {
  if (ms <= 0) return '不超时'
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟`
  return `${Math.round(ms / 3_600_000)} 小时`
}

/** 投递档中文。 */
function modeText(mode: PresenceConfigView['defaultMode']): string {
  if (mode === 'queue') return '排队唤醒（对方空闲就起新一轮，正在跑就排到轮末）'
  if (mode === 'steer') return '下一步插入（急事才用，会打断对方当前步）'
  return '只挂上下文不唤醒'
}

/** 错误文案。 */
function errorMessageOf(error: unknown): string {
  if (error instanceof PresenceApiError) {
    if (error.status === 401) return '登录状态已失效，请重新登录后刷新。'
    if (error.status === 503) return '会话协作内核未就绪（插件未装载或仍在启动）。'
    return `读取配置失败（HTTP ${error.status}）：${error.message}`
  }
  return '无法连接服务端，检查网络后重试。'
}

/**
 * 「会话间协作」设置分区(只读)。
 *
 * @returns 分区元素。
 */
export function PresenceSettingsSection(): ReactElement {
  const [config, setConfig] = useState<PresenceConfigView | undefined>(undefined)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    fetchConfig(controller.signal)
      .then((next) => {
        if (!cancelled) setConfig(next)
      })
      .catch((error_: unknown) => {
        if (!cancelled) setError(errorMessageOf(error_))
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [])

  return (
    <div data-eterna-presence="settings">
      {error === '' ? null : <div data-settings-error role="alert"><Icon name="bell" size={16} />{error}</div>}
      {config === undefined
        ? error === '' ? <p data-settings-note>正在读取当前生效配置…</p> : null
        : (
          <>
            <dl data-settings-list>
              <div>
                <dt>是否启用</dt>
                <dd>{config.enabled ? '已启用' : '已停用（花名册与投递都不可用）'}</dd>
              </div>
              <div>
                <dt>默认投递方式</dt>
                <dd>{modeText(config.defaultMode)}</dd>
              </div>
              <div>
                <dt>子会话可直接联系其它主会话</dt>
                <dd>
                  {config.allowSubToForeignMain
                    ? '已放开（子会话仍应先回给父会话）'
                    : '未放开（子会话对外唯一声音是它的父会话）'}
                </dd>
              </div>
              <div>
                <dt>工作声明有效期</dt>
                <dd>{durationText(config.claimTtlMs)}（超过后不再参与查重）</dd>
              </div>
              <div>
                <dt>离线消息补投时限</dt>
                <dd>{durationText(config.messageTtlMs)}（超过转已过期，不再打扰）</dd>
              </div>
              <div>
                <dt>重叠告警阈值</dt>
                <dd>
                  {Math.round(config.overlapThreshold * 100)}%
                  （主题权重 {Math.round(config.topicWeight * 100)}%、路径权重{' '}
                  {Math.round((1 - config.topicWeight) * 100)}%）
                </dd>
              </div>
            </dl>
            <p data-settings-note>
              以上是<strong>部署级</strong>配置，由管理员在部署配置里设定——投递范围与重叠灵敏度
              直接决定谁能给谁发消息，不适合作为普通用户的运行期开关。想改时把上面这几项
              连同原因一并提给管理员。
            </p>
          </>
        )}
    </div>
  )
}
