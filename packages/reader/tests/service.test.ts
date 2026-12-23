import { afterEach, describe, expect, it } from 'vitest'
import { ReaderService, mintReaderSessionId, type ReaderPorts } from '../src/service.ts'
import { resetReaderStates } from '../src/state.ts'

interface ActivationCall {
  readonly provider: string
  readonly label: string
  readonly childId: string
  readonly parentId: string
  readonly prompt: string
  readonly preset: string
  readonly agentOptions?: unknown
}

function makePorts(options: { children?: Array<{ id: string; label?: string }> } = {}) {
  const children = options.children ?? []
  const activations: ActivationCall[] = []
  const ports: ReaderPorts = {
    getAgent: id => ({ id }),
    ensureAgent: async id => ({ id }),
    startActivation: async (spec) => {
      activations.push({
        provider: spec.provider,
        label: spec.label,
        childId: spec.childId,
        parentId: (spec.request.parent as { id: string }).id,
        prompt: spec.request.prompt.map(part => part.text).join(''),
        preset: spec.request.agentPreset,
        agentOptions: spec.request.agentOptions,
      })
      children.push({ id: spec.childId, label: spec.label })
      return { childId: spec.childId, messageId: 'm1' }
    },
    listDescendants: async () => children,
    parentModel: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }),
  }
  return { ports, activations, children }
}

afterEach(() => { resetReaderStates() })

describe('ReaderService.open', () => {
  it('首次打开:spawn + eterna-reader preset + 继承父模型 + 默认只读', async () => {
    const { ports, activations } = makePorts()
    const service = new ReaderService(ports)
    const result = await service.open('parent-1', '/w/a.md')
    expect(result).toEqual({ ok: true, sessionId: mintReaderSessionId('parent-1', '/w/a.md'), modify: false })
    expect(activations).toHaveLength(1)
    expect(activations[0]?.provider).toBe('spawn')
    expect(activations[0]?.label).toBe('reader')
    expect(activations[0]?.preset).toBe('eterna-reader')
    expect(activations[0]?.agentOptions).toEqual({ provider: 'p', model: 'm', reasoningEffort: 'high' })
    expect(activations[0]?.prompt).toContain('/w/a.md')
  })

  it('同一文件再次打开:复用同一子会话,不再激活', async () => {
    const { ports, activations } = makePorts()
    const service = new ReaderService(ports)
    const first = await service.open('parent-1', '/w/a.md')
    const second = await service.open('parent-1', '/w/a.md')
    expect(first.ok && second.ok).toBe(true)
    expect(activations).toHaveLength(1)
    if (first.ok && second.ok) expect(second.sessionId).toBe(first.sessionId)
  })

  it('不同文件得到不同子会话 id;缺少参数返回 invalid', async () => {
    const { ports } = makePorts()
    const service = new ReaderService(ports)
    const a = await service.open('parent-1', '/w/a.md')
    const b = await service.open('parent-1', '/w/b.md')
    expect(a.ok && b.ok && a.sessionId !== b.sessionId).toBe(true)
    expect(await service.open('', '/w/a.md')).toMatchObject({ ok: false, code: 'invalid' })
    expect(await service.open('parent-1', '  ')).toMatchObject({ ok: false, code: 'invalid' })
  })

  it('preset 未装配:映射为 preset-missing', async () => {
    const ports: ReaderPorts = {
      getAgent: id => ({ id }),
      ensureAgent: async id => ({ id }),
      startActivation: async () => { throw Object.assign(new Error('Unknown agent preset: eterna-reader'), { code: 'agent-preset-missing' }) },
      listDescendants: async () => [],
      parentModel: () => undefined,
    }
    const result = await new ReaderService(ports).open('parent-1', '/w/a.md')
    expect(result).toMatchObject({ ok: false, code: 'preset-missing' })
  })
})

describe('ReaderService 修改开关', () => {
  it('默认关闭;setModify 开/关;status 读回', async () => {
    const { ports } = makePorts()
    const service = new ReaderService(ports)
    const opened = await service.open('parent-1', '/w/a.md')
    if (!opened.ok) throw new Error('open failed')
    expect(await service.status('parent-1', opened.sessionId)).toEqual({ ok: true, modify: false })
    expect(await service.setModify('parent-1', opened.sessionId, true)).toEqual({ ok: true, modify: true })
    expect(await service.status('parent-1', opened.sessionId)).toEqual({ ok: true, modify: true })
    expect(await service.setModify('parent-1', opened.sessionId, false)).toEqual({ ok: true, modify: false })
  })

  it('非本父会话的共读子会话:forbidden', async () => {
    const { ports } = makePorts()
    const service = new ReaderService(ports)
    expect(await service.setModify('parent-1', 'some-other-session', true)).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await service.status('parent-1', 'some-other-session')).toMatchObject({ ok: false, code: 'forbidden' })
  })

  it('进程重启后的旧子会话(只存在于 catalog,无运行时状态):status 默认 false,setModify 回 unavailable', async () => {
    const child = { id: 'parent-1--reader-deadbeef00', label: 'reader' }
    const { ports } = makePorts({ children: [child] })
    const service = new ReaderService(ports)
    expect(await service.status('parent-1', child.id)).toEqual({ ok: true, modify: false })
    expect(await service.setModify('parent-1', child.id, true)).toMatchObject({ ok: false, code: 'unavailable' })
  })
})
