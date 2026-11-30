/**
 * 「多模态生成」设置分区:展示图片生成与视频生成两类模型目录、专用预设说明及默认偏好。
 *
 * 交互入口遵守 AGENTS.md:
 * - 会话内通过切换「文生图」/「视频生成」预设直接使用(模型选择器自动过滤为对应多模态模型);
 * - 普通对话与 SuperAgent Worker 也可通过工具/子代理按需委派生成;
 * - 本分区只做模型可见性与默认偏好,不重复造独立生成页。
 */
import { useMemo, useState } from 'react'
import { DEFAULT_IMAGE_MODEL, IMAGE_MODELS } from '../generate.ts'
import { DEFAULT_VIDEO_MODEL, VIDEO_MODELS } from '../media.ts'
import { installImageGenStyles } from './styles.ts'

/** 分区组件。 */
export function ImageGenSection() {
  installImageGenStyles()
  const imageModels = useMemo(() => IMAGE_MODELS, [])
  const videoModels = useMemo(() => VIDEO_MODELS, [])
  const [imageModel, setImageModel] = useState(DEFAULT_IMAGE_MODEL)
  const [videoModel, setVideoModel] = useState(DEFAULT_VIDEO_MODEL)
  const [aspectRatio, setAspectRatio] = useState('1:1')

  const availableImages = imageModels.filter(m => m.available)
  const selectedImage = imageModels.find(m => m.id === imageModel)
  const selectedVideo = videoModels.find(m => m.id === videoModel)

  return (
    <div data-eig-root="">
      <p data-eig-intro="">
        本插件提供「文生图」与「视频生成」两个专用预设，以及 image_generate / video_generate 工具。
        切换至对应预设时，模型选择器只显示带「图片生成」或「视频生成」标签的多模态模型，并自动切换默认模型；
        产物保存至工作区 .eterna/images 与 .eterna/videos，密钥沿用 OPENDESIGN_API_KEY。
      </p>

      <section data-eig-card="" aria-labelledby="eig-pref-label">
        <span data-eig-label="" id="eig-pref-label">默认生成偏好</span>
        <label data-eig-label="" htmlFor="eig-model-select">默认图片模型</label>
        <select
          data-eig-select=""
          id="eig-model-select"
          value={imageModel}
          onChange={event => { setImageModel(event.target.value) }}
        >
          {availableImages.map(entry => (
            <option key={entry.id} value={entry.id}>{entry.name}</option>
          ))}
        </select>

        <label data-eig-label="" htmlFor="eig-video-select">默认视频模型</label>
        <select
          data-eig-select=""
          id="eig-video-select"
          value={videoModel}
          onChange={event => { setVideoModel(event.target.value) }}
        >
          {videoModels.map(entry => (
            <option key={entry.id} value={entry.id}>{entry.name}</option>
          ))}
        </select>

        <label data-eig-label="" htmlFor="eig-ratio-select">默认画幅</label>
        <select
          data-eig-select=""
          id="eig-ratio-select"
          value={aspectRatio}
          onChange={event => { setAspectRatio(event.target.value) }}
        >
          <option value="1:1">1:1 方形</option>
          <option value="16:9">16:9 横版</option>
          <option value="9:16">9:16 竖版</option>
          <option value="4:3">4:3</option>
          <option value="3:4">3:4</option>
        </select>

        <p data-eig-note="">
          当前默认：图片 <code>{selectedImage?.id ?? imageModel}</code>、视频 <code>{selectedVideo?.id ?? videoModel}</code>、画幅 {aspectRatio}。
        </p>
      </section>

      <section data-eig-card="" aria-labelledby="eig-image-list-label">
        <span data-eig-label="" id="eig-image-list-label">图片生成模型（「文生图」预设可见）</span>
        <ul data-eig-list="">
          {imageModels.map(entry => (
            <li data-eig-item="" key={entry.id} data-available={entry.available ? 'true' : 'false'}>
              <span>{entry.name} · <code>{entry.id}</code></span>
              <span data-eig-badge={entry.available ? 'ok' : 'off'}>
                {entry.available ? '图片生成' : '不可用'}
              </span>
            </li>
          ))}
        </ul>
        {imageModels.filter(m => !m.available).map(entry => (
          <p data-eig-note="" key={`${entry.id}-note`}>{entry.name}：{entry.note}</p>
        ))}
      </section>

      <section data-eig-card="" aria-labelledby="eig-video-list-label">
        <span data-eig-label="" id="eig-video-list-label">视频生成模型（「视频生成」预设可见）</span>
        <ul data-eig-list="">
          {videoModels.map(entry => (
            <li data-eig-item="" key={entry.id} data-available="true">
              <span>{entry.name} · <code>{entry.id}</code></span>
              <span data-eig-badge="video">视频生成</span>
            </li>
          ))}
        </ul>
        <p data-eig-hint="">
          OpenDesign 网关当前公开接口尚未开放视频生成路由；如需直连兼容视频生成端点，请在环境变量中设置 ETERNA_VIDEO_GEN_URL。
        </p>
      </section>
    </div>
  )
}
