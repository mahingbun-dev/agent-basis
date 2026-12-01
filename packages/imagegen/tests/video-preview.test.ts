/**
 * 视频预览渲染器与产物路径判定的回归钉(2026-12-01)。
 *
 * 两条缺陷面:
 * 1. 右侧栏打开 mp4/mov/webm/m4v 只会得到「无法预览」空态——本次注册 extension
 *    渲染器接管;这里钉住定义契约(上游 registry 会对 binaryExtensions 非子集抛错)
 *    与 MIME 推导。
 * 2. 历史消息里的产物路径是不可点的行内代码——本次用 capture-phase 委托接管;
 *    这里钉住「只在明确是产物时命中」,反例必须一条都不命中,否则会误劫持普通代码。
 */
import { describe, expect, it } from 'vitest'
import {
  ARTIFACT_EXTENSIONS,
  ARTIFACT_SCOPES,
  isArtifactPath,
} from '../src/client/artifact-links.ts'
import { sessionFileAddress } from '../src/client/file-address.ts'
import {
  VIDEO_BODY_ID,
  VIDEO_EXTENSIONS,
  VIDEO_PREVIEW_DEFINITION,
  videoMimeOf,
} from '../src/client/video-preview.tsx'
import { artifactLink } from '../src/adapter.ts'

describe('视频预览定义:上游 registry 契约', () => {
  it('id 与 body 槽 key 同值,且是本包命名空间', () => {
    expect(VIDEO_PREVIEW_DEFINITION.id).toBe(VIDEO_BODY_ID)
    expect(VIDEO_BODY_ID.startsWith('@eterna/')).toBe(true)
  })

  it('binaryExtensions 是 extensions 的子集(上游 register 对此抛错)', () => {
    const declared = new Set(VIDEO_EXTENSIONS.map(ext => ext.toLowerCase()))
    for (const ext of VIDEO_PREVIEW_DEFINITION.binaryExtensions) {
      expect(declared.has(ext.toLowerCase())).toBe(true)
    }
  })

  it('扩展名无前导点且全小写', () => {
    for (const ext of VIDEO_EXTENSIONS) {
      expect(ext).toBe(ext.toLowerCase())
      expect(ext.startsWith('.')).toBe(false)
    }
  })

  it('priority=extension(覆盖上游「无渲染器」空态)且加载模式=bytes-complete', () => {
    // extension 带高于 builtin;换成 builtin 会和上游同带竞争,语义也不对。
    expect(VIDEO_PREVIEW_DEFINITION.priority).toBe('extension')
    // bytes-complete 才能拿到 Uint8Array 建 Blob URL;text-pages 会把视频字节当文本读。
    expect(VIDEO_PREVIEW_DEFINITION.loading).toBe('bytes-complete')
  })
})

describe('videoMimeOf:容器名 → MIME', () => {
  it('四个后缀全部可解析', () => {
    expect(videoMimeOf('/a/b/x.mp4')).toBe('video/mp4')
    expect(videoMimeOf('/a/b/x.m4v')).toBe('video/mp4')
    expect(videoMimeOf('/a/b/x.mov')).toBe('video/quicktime')
    expect(videoMimeOf('/a/b/x.webm')).toBe('video/webm')
  })

  it('大小写无关,且取最后一段', () => {
    expect(videoMimeOf('/A/B/X.MP4')).toBe('video/mp4')
    expect(videoMimeOf('dir.mp4/x.webm')).toBe('video/webm')
  })

  it('Windows 反斜杠路径可解析', () => {
    expect(videoMimeOf('C:\\work\\.eterna\\videos\\x.mp4')).toBe('video/mp4')
  })

  it('非视频/无扩展名 → undefined', () => {
    expect(videoMimeOf('/a/b/x.png')).toBeUndefined()
    expect(videoMimeOf('/a/b/x')).toBeUndefined()
    expect(videoMimeOf('.mp4')).toBeUndefined()
  })
})

describe('isArtifactPath:产物路径判定', () => {
  it('正例:模式内扩展名的绝对路径', () => {
    expect(isArtifactPath('/data/.eterna/images/2026-12-01_03-45-03-1.png')).toBe(true)
    expect(isArtifactPath('/data/.eterna/videos/2026-12-01_04-00-00-1.mp4')).toBe(true)
    expect(isArtifactPath('  /data/a.webp  ')).toBe(true)
    expect(isArtifactPath('C:/work/.eterna/videos/x.mov')).toBe(true)
  })

  it('反例:相对路径、无扩展名、白名单外扩展名', () => {
    expect(isArtifactPath('a/b.png')).toBe(false)
    expect(isArtifactPath('./x.png')).toBe(false)
    expect(isArtifactPath('/data/x')).toBe(false)
    expect(isArtifactPath('/data/x.ts')).toBe(false)
    expect(isArtifactPath('/data/x.txt')).toBe(false)
  })

  it('反例:代码片段/多行/空/控制字符一律不命中', () => {
    expect(isArtifactPath('')).toBe(false)
    expect(isArtifactPath('const x = 1')).toBe(false)
    expect(isArtifactPath('/data/a b.png')).toBe(false) // 含空格
    expect(isArtifactPath('/data/a\nb.png')).toBe(false) // 换行
    expect(isArtifactPath('/data/\u0000.png')).toBe(false) // 控制字符
    expect(isArtifactPath(`/${'a'.repeat(2000)}.png`)).toBe(false) // 超长
  })

  it('白名单与视频渲染器扩展名一致(视频可点开必须可预览)', () => {
    for (const ext of VIDEO_EXTENSIONS) {
      expect(ARTIFACT_EXTENSIONS).toContain(ext)
      expect(isArtifactPath(`/data/x.${ext}`)).toBe(true)
    }
  })
})

describe('ARTIFACT_SCOPES:守卫锚点必须是真实属性(2026-12-01 实测回归)', () => {
  it('输入框守卫用 data-composer-card,不是不存在的 conversation.input 槽名', () => {
    // 实测(本地实例,rc.5):上游 composer 根元素属性是 `data-composer-card`,
    // 全页 `[data-slot]` 清单里没有 `conversation.input`(只有
    // conversation.input.left/right/model/dock/attachments/permission/plan)。
    // 用错的槽名 = 守卫恒不命中 = 输入框草稿里的路径会被劫持去开右栏。
    expect(ARTIFACT_SCOPES.composer).toBe('[data-composer-card]')
    expect(ARTIFACT_SCOPES.composer).not.toContain('data-slot')
  })

  it('会话守卫用 conversation 根上的 data-conversation-session', () => {
    expect(ARTIFACT_SCOPES.session).toBe('[data-conversation-session]')
  })
})

describe('sessionFileAddress:与上游 parseFileAddress 同构', () => {
  it('绝对路径保留前导空段,特殊字符逐段编码', () => {
    expect(sessionFileAddress('s-1', '/data/a b.png'))
      .toBe('dsh-resource://file/session/s-1//data/a%20b.png')
  })

  it('盘符的冒号保留字面', () => {
    expect(sessionFileAddress('s-1', 'C:/x/y.png'))
      .toBe('dsh-resource://file/session/s-1/C:/x/y.png')
  })

  it('反斜杠归一,前导 ./ 剥除', () => {
    expect(sessionFileAddress('s-1', './a\\b.png'))
      .toBe('dsh-resource://file/session/s-1/a/b.png')
  })
})

describe('artifactLink:新消息走原生文件链接', () => {
  it('产出 markdown 链接,目标保留绝对路径', () => {
    expect(artifactLink('/data/.eterna/images/x.png'))
      .toBe('[x.png](/data/.eterna/images/x.png)')
  })

  it('Windows 路径归一并取末段作显示名', () => {
    expect(artifactLink('C:\\w\\.eterna\\videos\\x.mp4'))
      .toBe('[x.mp4](C:/w/.eterna/videos/x.mp4)')
  })
})
