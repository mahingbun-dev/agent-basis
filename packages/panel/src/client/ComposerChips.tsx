/**
 * 对话框一键触发条:挂 DSH 官方席位 `conversation.input.dock`
 * (composer 卡上方整宽常驻条,list,session 作用域;hero 首屏同样渲染)。
 * 席位变更史见 index.ts 注册处注释(2026-11-17:input.right 紧凑席位放不下
 * 整宽工具条,溢出视口)。
 *
 * 数据源(2026-11-20 改版):每用户各自一套,静态 GUIDE_PROMPTS 退役——经
 * chipsSource(apply() 手写 observable,守卫端点 eternaPanel/chips 按 cookie
 * 身份拉取)useSyncExternalStore 订阅;设置分区「流程启动条」保存成功后
 * refreshChips() 同步。visible=false 或无启用条目 → 整条不渲染(初始为空,
 * 用户拍板);首拉未归(loading)同样不渲染,避免闪空条。
 *
 * 点击语义(2026-12-02 用户定版,替换原「写入即自动发送」):启动语里常有
 * 需要按实际情况填的空(时间/对象/范围),自动发送等于不给修改机会——点击
 * 只把启动语填入输入框草稿,后续编辑与发送完全交还用户(Enter 发送,与手输
 * 同一条路径,R3 照常走审批)。不调 inputActions.submit(),也不监视草稿落位。
 */
import { useSyncExternalStore } from 'react'
import { chipsBarEntries } from '../chips.ts'
import type { ChipsClientState, ExternalSource } from './client-types.ts'

/** 官方注入的输入动作面(结构子集,运行时鸭子一致)。 */
export interface InputActionsFace {
  /** 用纯文本替换整个草稿(移除引用 chips);只填不发。 */
  setDraft(text: string): void
}

/** chipsSource 缺席时的稳定回退(不渲染;hooks 参数必须引用稳定)。 */
const NO_SOURCE_STATE: ChipsClientState = { status: 'loading' }
const subscribeNoop = (): (() => void) => () => undefined
const getSnapshotNoop = (): ChipsClientState => NO_SOURCE_STATE

/** session 作用域插槽的标准 props 官方注入面(结构子集)。 */
export interface ComposerDockProps {
  readonly sessionId?: unknown
  readonly inputActions?: InputActionsFace
  readonly locked?: boolean
  readonly t?: (key: string) => string
  /** 触发条配置源(index.ts apply() 注入;缺席=旧宿主,整条隐藏)。 */
  readonly chipsSource?: ExternalSource<ChipsClientState>
}

/** chips 条(轻 React 实现,与 PanelPage 同构建)。 */
export function ComposerChips(props: ComposerDockProps): unknown {
  const { inputActions, locked, chipsSource } = props
  // 触发条配置(每用户;守卫端点拉取,设置分区保存后经源发布刷新)
  const chipsState: ChipsClientState = useSyncExternalStore(
    chipsSource?.subscribe ?? subscribeNoop,
    chipsSource?.getSnapshot ?? getSnapshotNoop,
  )
  const entries = chipsState.status === 'ready' ? chipsBarEntries(chipsState.config) : []

  // 空态整条不渲染(初始为空/总开关关/首拉未归/配置源缺席):触发条是可选
  // 快捷面,不该在无内容时占一行说明文字。
  if (entries.length === 0) return null

  // 只填草稿,不发送:用户可先按实际情况补全启动语里的空,再手动 Enter。
  const start = (kickoff: string): void => {
    if (inputActions === undefined || locked === true) return
    inputActions.setDraft(kickoff)
  }

  const el = (
    <div data-eterna-panel="chips" data-eterna-panel-chips="true" role="toolbar" aria-label="一键启动基座能力流程">
      <span data-eterna-panel="chips-label">流程启动(点击填入对话框,可修改后发送):</span>
      {entries.map(chip => (
        <button
          key={chip.id}
          type="button"
          data-eterna-panel="chip"
          data-eterna-panel-chip={chip.id}
          disabled={inputActions === undefined || locked === true}
          title={chip.note ?? chip.kickoff}
          onClick={() => start(chip.kickoff)}
        >
          {chip.title}
        </button>
      ))}
    </div>
  )
  return el
}
