import { describe, expect, it } from 'vitest'
import {
  DOMAIN_EXPERT_PRESET_ID,
  IMAGE_GEN_PRESET_ID,
  IMAGEGEN_PLUGIN_ID,
  VIDEO_GEN_PRESET_ID,
  installPresetGuard,
  managedPresetUnavailable,
  type PresetGuardDeps,
} from '../src/preset-guard.ts'

type Principal = { kind?: string; userId?: number }

interface MountCall {
  readonly ctx: unknown
  readonly id: string | undefined
}

type Face = {
  ctx: { invocation: { principal?: Principal | undefined } }
  list: () => Promise<unknown>
  remoteExportList: () => Promise<unknown>
  resolve: (id?: string) => Promise<unknown>
  readDocument: (id: string) => Promise<unknown>
  select: (agent: unknown, id?: string) => Promise<unknown>
  mount: (ctx: unknown, id?: string) => Promise<unknown>
  mounts: MountCall[]
}

/** 假注册表:select 真实语义的简化版(recompose→mount+记录 selected id);mount 缺定义即 not-found。 */
function faceOf(principal?: Principal): Face {
  const mounts: MountCall[] = []
  const definitions = new Set(['standard', 'eterna-adviser', DOMAIN_EXPERT_PRESET_ID, 'user:7:a', 'user:8:b'])
  const mount = async (ctx: unknown, id?: string): Promise<unknown> => {
    mounts.push({ ctx, id })
    const wanted = id ?? 'standard'
    if (!definitions.has(wanted)) {
      const error = new Error(`Unknown agent preset: ${wanted}`) as Error & { code?: string }
      error.code = 'agent-preset/not-found'
      throw error
    }
    return { id: wanted }
  }
  const face: Face = {
    ctx: { invocation: { principal } },
    list: async () => [{ id: 'standard' }, { id: DOMAIN_EXPERT_PRESET_ID }, { id: 'user:7:a' }, { id: 'user:8:b' }],
    remoteExportList: async () => ({
      presets: [{ id: 'standard' }, { id: DOMAIN_EXPERT_PRESET_ID }, { id: 'user:7:a' }, { id: 'user:8:b' }],
    }),
    resolve: async (id?: string) => ({ id: id ?? 'standard' }),
    readDocument: async (id: string) => ({ agentPreset: id }),
    select: async (_agent: unknown, id?: string) => {
      const result = await mount(undefined, id)
      return result
    },
    mount,
    mounts,
  }
  return face
}

const baseDeps = {
  sessionOwnerOf: (sessionId: string): number | undefined => sessionId === 's7' ? 7 : sessionId === 's8' ? 8 : undefined,
  audit: (): void => {},
}

function depsOf(overrides: Partial<PresetGuardDeps> = {}): PresetGuardDeps {
  return { ...baseDeps, ...overrides }
}

describe('preset guard: roster 过滤', () => {
  it('只保留产品预设与本人个人预设', async () => {
    const face = faceOf({ kind: 'eterna-user', userId: 7 })
    const dispose = installPresetGuard(face, depsOf())
    const list = await face.list() as Array<{ id: string }>
    expect(list.map(row => row.id)).toEqual(['standard', DOMAIN_EXPERT_PRESET_ID, 'user:7:a'])
    const roster = await face.remoteExportList() as { presets: Array<{ id: string }> }
    expect(roster.presets.map(row => row.id)).toEqual(['standard', DOMAIN_EXPERT_PRESET_ID, 'user:7:a'])
    dispose()
  })

  it('无 principal(内部调用)原样放行', async () => {
    const face = faceOf(undefined)
    installPresetGuard(face, depsOf())
    const list = await face.list() as Array<{ id: string }>
    expect(list).toHaveLength(4)
  })

  it('注销后恢复原方法', async () => {
    const face = faceOf({ kind: 'eterna-user', userId: 7 })
    const dispose = installPresetGuard(face, depsOf())
    dispose()
    const list = await face.list() as Array<{ id: string }>
    expect(list).toHaveLength(4)
  })

  it('停用的产品预设从 roster 消失(含无 principal 的内部读)', async () => {
    const unavailable = (id: string): boolean => id === DOMAIN_EXPERT_PRESET_ID
    const userFace = faceOf({ kind: 'eterna-user', userId: 7 })
    installPresetGuard(userFace, depsOf({ presetUnavailable: unavailable }))
    const list = await userFace.list() as Array<{ id: string }>
    expect(list.map(row => row.id)).toEqual(['standard', 'user:7:a'])
    const roster = await userFace.remoteExportList() as { presets: Array<{ id: string }> }
    expect(roster.presets.map(row => row.id)).toEqual(['standard', 'user:7:a'])

    const internalFace = faceOf(undefined)
    installPresetGuard(internalFace, depsOf({ presetUnavailable: unavailable }))
    const internal = await internalFace.list() as Array<{ id: string }>
    expect(internal.map(row => row.id)).toEqual(['standard', 'user:7:a', 'user:8:b'])
  })
})

describe('preset guard: resolve / readDocument / select', () => {
  it('他人个人预设一律 tenant/denied', async () => {
    const face = faceOf({ kind: 'eterna-user', userId: 7 })
    installPresetGuard(face, depsOf())
    await expect(face.resolve('user:8:b')).rejects.toMatchObject({ code: 'tenant/denied' })
    await expect(face.readDocument('user:8:b')).rejects.toMatchObject({ code: 'tenant/denied' })
    await expect(face.select({ session: { id: 's7' } }, 'user:8:b')).rejects.toMatchObject({ code: 'tenant/denied' })
  })

  it('跨租户/停用错误携带远程错误结构标记(网关透传语义 code,不再折成 gateway/internal)', async () => {
    const face = faceOf({ kind: 'eterna-user', userId: 7 })
    installPresetGuard(face, depsOf({ presetUnavailable: id => id === DOMAIN_EXPERT_PRESET_ID }))
    await expect(face.readDocument('user:8:b')).rejects.toMatchObject({
      code: 'tenant/denied',
      isDSHRemoteError: true,
      details: {},
    })
    await expect(face.readDocument(DOMAIN_EXPERT_PRESET_ID)).rejects.toMatchObject({
      code: 'agent-preset/not-found',
      isDSHRemoteError: true,
      details: { agentPreset: DOMAIN_EXPERT_PRESET_ID, available: [] },
    })
  })

  it('本人预设与产品预设放行', async () => {
    const face = faceOf({ kind: 'eterna-user', userId: 7 })
    installPresetGuard(face, depsOf())
    await expect(face.resolve('user:7:a')).resolves.toEqual({ id: 'user:7:a' })
    await expect(face.readDocument('standard')).resolves.toEqual({ agentPreset: 'standard' })
    await expect(face.select({ session: { id: 's7' } }, 'user:7:a')).resolves.toEqual({ id: 'user:7:a' })
  })

  it('select 的 agent 归属与 principal 不一致 → 拒绝', async () => {
    const face = faceOf({ kind: 'eterna-user', userId: 7 })
    installPresetGuard(face, depsOf())
    await expect(face.select({ session: { id: 's8' } }, 'user:7:a'))
      .rejects.toMatchObject({ code: 'tenant/denied' })
  })

  it('无 principal 时不拦截内部 resolve/read(会话恢复不受影响)', async () => {
    const face = faceOf(undefined)
    installPresetGuard(face, depsOf())
    await expect(face.resolve('user:8:b')).resolves.toEqual({ id: 'user:8:b' })
  })

  it('停用的产品预设:resolve/readDocument 按 not-found 呈现', async () => {
    const face = faceOf({ kind: 'eterna-user', userId: 7 })
    installPresetGuard(face, depsOf({ presetUnavailable: id => id === DOMAIN_EXPERT_PRESET_ID }))
    await expect(face.resolve(DOMAIN_EXPERT_PRESET_ID)).rejects.toMatchObject({ code: 'agent-preset/not-found' })
    await expect(face.readDocument(DOMAIN_EXPERT_PRESET_ID)).rejects.toMatchObject({ code: 'agent-preset/not-found' })
  })

  it('停用的产品预设:select 回退部署默认并记录实际组合 id', async () => {
    const face = faceOf({ kind: 'eterna-user', userId: 7 })
    installPresetGuard(face, depsOf({ presetUnavailable: id => id === DOMAIN_EXPERT_PRESET_ID }))
    const result = await face.select({ session: { id: 's7' } }, DOMAIN_EXPERT_PRESET_ID) as { id?: string }
    expect(result.id).toBe('standard')
  })
})

describe('preset guard: 停用回退(mount 面,存量会话恢复)', () => {
  it('插件停用 → mount 直接回退部署默认(不触达原定义)', async () => {
    const face = faceOf(undefined)
    installPresetGuard(face, depsOf({ presetUnavailable: id => id === DOMAIN_EXPERT_PRESET_ID }))
    const result = await face.mount({ session: { id: 's7' } }, DOMAIN_EXPERT_PRESET_ID) as { id?: string }
    expect(result.id).toBe('standard')
    expect(face.mounts).toEqual([{ ctx: { session: { id: 's7' } }, id: undefined }])
  })

  it('定义已缺席(重启后行被裁剪)→ not-found 兜底回退,存量会话不再恢复失败', async () => {
    // 停用旗标不在(如清单被手工清理),但定义已随重启裁剪 → 原方法抛 not-found。
    const face = faceOf(undefined)
    face.mount = async (ctx: unknown, id?: string) => {
      face.mounts.push({ ctx, id })
      if (id === DOMAIN_EXPERT_PRESET_ID) {
        const error = new Error(`Unknown agent preset: ${id}`) as Error & { code?: string }
        error.code = 'agent-preset/not-found'
        throw error
      }
      return { id: id ?? 'standard' }
    }
    installPresetGuard(face, depsOf())
    const result = await face.mount({ session: { id: 's7' } }, DOMAIN_EXPERT_PRESET_ID) as { id?: string }
    expect(result.id).toBe('standard')
    expect(face.mounts.map(call => call.id)).toEqual([DOMAIN_EXPERT_PRESET_ID, undefined])
  })

  it('其它预设缺席不回退(保持上游 not-found 语义)', async () => {
    const face = faceOf(undefined)
    installPresetGuard(face, depsOf())
    await expect(face.mount({ session: { id: 's7' } }, 'gone-preset'))
      .rejects.toMatchObject({ code: 'agent-preset/not-found' })
  })

  it('在用(未停用)时 mount 原样放行', async () => {
    const face = faceOf(undefined)
    installPresetGuard(face, depsOf())
    const result = await face.mount({ session: { id: 's7' } }, DOMAIN_EXPERT_PRESET_ID) as { id?: string }
    expect(result.id).toBe(DOMAIN_EXPERT_PRESET_ID)
    expect(face.mounts).toEqual([{ ctx: { session: { id: 's7' } }, id: DOMAIN_EXPERT_PRESET_ID }])
  })

  it('eterna-imagegen 停用时两个多模态预设均不可用且 mount 缺定义时回退默认', async () => {
    const fakeStore = {
      isPluginDisabled: (id: string): boolean => id === IMAGEGEN_PLUGIN_ID,
      isPluginRemoved: (): boolean => false,
    }
    expect(managedPresetUnavailable(IMAGE_GEN_PRESET_ID, fakeStore)).toBe(true)
    expect(managedPresetUnavailable(VIDEO_GEN_PRESET_ID, fakeStore)).toBe(true)
    expect(managedPresetUnavailable('standard', fakeStore)).toBe(false)

    const face = faceOf(undefined)
    installPresetGuard(face, depsOf())
    // faceOf 的 definitions 不含 IMAGE_GEN_PRESET_ID/VIDEO_GEN_PRESET_ID，模拟重启裁剪后 mount 抛 not-found
    const imgFallback = await face.mount({ session: { id: 's7' } }, IMAGE_GEN_PRESET_ID) as { id?: string }
    const vidFallback = await face.mount({ session: { id: 's7' } }, VIDEO_GEN_PRESET_ID) as { id?: string }
    expect(imgFallback.id).toBe('standard')
    expect(vidFallback.id).toBe('standard')
  })
})

describe('preset guard: rc.2 身份面(peer.principal + 调用点 this.ctx.invocation)', () => {
  it('peer.principal 形态(网关 GatewayInvocation)→ roster 过滤与跨租户拒绝生效', async () => {
    const face = faceOf(undefined)
    face.ctx = { invocation: { peer: { principal: { kind: 'eterna-user', userId: 7 } } } } as never
    installPresetGuard(face, depsOf())
    const list = await face.list() as Array<{ id: string }>
    expect(list.map(row => row.id)).toEqual(['standard', DOMAIN_EXPERT_PRESET_ID, 'user:7:a'])
    await expect(face.readDocument('user:8:b')).rejects.toMatchObject({ code: 'tenant/denied' })
    await expect(face.select({ session: { id: 's7' } }, 'user:8:b')).rejects.toMatchObject({ code: 'tenant/denied' })
  })

  it('调用点 this.ctx.invocation 优先于定义侧 face.ctx(实例 ctx 恒无 invocation)', async () => {
    const face = faceOf(undefined)
    expect(face.ctx.invocation.principal).toBeUndefined()
    installPresetGuard(face, depsOf())
    // 定义侧 face.ctx 无 principal:直接调用原方法应为内部调用(放行、不过滤)
    expect((await face.list() as unknown[]).length).toBe(4)
    // 网关以 receiverContext(内含 invocation)为 this 调用:必须按调用点 principal 裁决
    const receiver = { ctx: { invocation: { peer: { principal: { kind: 'eterna-user', userId: 7 } } } } }
    const list = await face.list.call(receiver) as Array<{ id: string }>
    expect(list.map(row => row.id)).toEqual(['standard', DOMAIN_EXPERT_PRESET_ID, 'user:7:a'])
    await expect(
      face.readDocument.call(receiver, 'user:8:b'),
    ).rejects.toMatchObject({ code: 'tenant/denied' })
    await expect(
      (face.resolve as (this: unknown, id: string) => Promise<unknown>).call(receiver, 'user:8:b'),
    ).rejects.toMatchObject({ code: 'tenant/denied' })
    await expect(
      (face.select as (this: unknown, agent: unknown, id: string) => Promise<unknown>).call(receiver, { session: { id: 's7' } }, 'user:8:b'),
    ).rejects.toMatchObject({ code: 'tenant/denied' })
  })
})
