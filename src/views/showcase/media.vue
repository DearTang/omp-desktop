<script setup lang="ts">
import { onBeforeUnmount, shallowRef, useTemplateRef } from 'vue'
import { ElMessage, type UploadFile, type UploadFiles } from 'element-plus'
import 'element-plus/es/components/message/style/css'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import DemoBlock from '@/showcase/components/DemoBlock.vue'
import { MyImage, MyImagePreview, MyVideoPreview, MyFilePreview } from 'myui/media'
import { useObjectUrl } from '@/composables/lib/useObjectUrl'
import { MyButton, MyVideoPlayer, type TimedDanmaku } from '@/components/MyUI'

// v0.13.0 媒体 API 按已批准方案演示；正式实现位于 myui/media 子入口。
defineOptions({ name: 'ScMedia' })

const landscapeSrc = '/demo-assets/media-landscape.svg'
const portraitSrc = '/demo-assets/media-portrait.svg'
const brokenImageSrc = '/demo-assets/media-broken.png'
const videoSrc = '/demo-assets/flower.mp4'
const subtitleSrc = '/demo-assets/flower.zh-CN.vtt'
const gallery = [landscapeSrc, portraitSrc]

const imagePreviewVisible = shallowRef(false)
const imagePreviewIndex = shallowRef(0)
const videoPreviewVisible = shallowRef(false)
const localFile = shallowRef<File | null>(null)
const localFileList = shallowRef<UploadFiles>([])
const videoState = shallowRef('等待播放')
const currentTime = shallowRef(0)

const playerRef = useTemplateRef<InstanceType<typeof MyVideoPlayer>>('player')
const { url: localObjectUrl, revoke: revokeLocalObjectUrl } = useObjectUrl(localFile)

const danmakuList: TimedDanmaku[] = [
  { time: 0.5, text: '原生 controls 与字幕轨道', color: '#ffffff' },
  { time: 2.5, text: '暂停视频时弹幕同步冻结', color: '#9ff4e4' },
  { time: 5, text: 'PIP 不支持时自动退化', color: '#f2c96d' },
]

function openGallery(index: number): void {
  imagePreviewIndex.value = index
  imagePreviewVisible.value = true
}

function onLocalFileChange(file: UploadFile): void {
  const raw = file.raw
  if (!raw?.type.startsWith('image/')) {
    ElMessage.warning('请选择图片文件')
    localFileList.value = []
    localFile.value = null
    return
  }
  localFileList.value = [file]
  localFile.value = raw
}

function clearLocalFile(): void {
  localFileList.value = []
  localFile.value = null
  revokeLocalObjectUrl()
}

function formatTime(seconds: number): string {
  const total = Math.floor(seconds)
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

onBeforeUnmount(revokeLocalObjectUrl)
</script>

<template>
  <ShowcasePage
    title="媒体"
    desc="MyImage / MyImagePreview / MyVideoPlayer / MyVideoPreview / MyFilePreview / useObjectUrl；示例资源均随仓库分发，浏览器能力不可用时保留原生退化路径。"
  >
    <div class="panel showcase-section">
      <h2 class="section-title">图片展示与预览</h2>

      <DemoBlock title="MyImage" desc="ElImage 薄封装：语义 alt、占位、错误态、懒加载和点击预览。">
        <div class="image-grid">
          <figure class="media-figure">
            <MyImage
              class="demo-image demo-image--wide"
              :src="landscapeSrc"
              alt="青绿色远山与水面的 MyUI 媒体示例封面"
              fit="cover"
              loading="lazy"
              :preview-src-list="gallery"
              :initial-index="0"
            >
              <template #placeholder><div class="media-state">图片加载中…</div></template>
            </MyImage>
            <figcaption>基础图片与多图预览</figcaption>
          </figure>

          <figure class="media-figure">
            <MyImage
              class="demo-image demo-image--portrait"
              :src="portraitSrc"
              alt="紫蓝渐变几何图形组成的 MyUI 竖版海报"
              fit="cover"
              :preview-src-list="gallery"
              :initial-index="1"
            />
            <figcaption>不同宽高比与单图入口</figcaption>
          </figure>

          <figure class="media-figure">
            <MyImage class="demo-image demo-image--wide" :src="brokenImageSrc" alt="故意损坏的图片资源，用于演示错误态">
              <template #error><div class="media-state media-state--error">图片加载失败，可提供重试或替代说明</div></template>
            </MyImage>
            <figcaption>稳定可复现的错误态</figcaption>
          </figure>
        </div>
      </DemoBlock>

      <DemoBlock title="MyImagePreview" desc="文件列表、附件按钮或命令可直接打开受控图库；关闭后恢复触发元素焦点。">
        <div class="demo-row">
          <MyButton variant="primary" @click="openGallery(0)">从第 1 张打开图库</MyButton>
          <MyButton variant="secondary" @click="openGallery(1)">从第 2 张打开图库</MyButton>
        </div>
        <MyImagePreview v-model="imagePreviewVisible" :url-list="gallery" :initial-index="imagePreviewIndex" />
      </DemoBlock>

      <DemoBlock title="useObjectUrl + ElUpload" desc="选择本地图片后创建 Object URL；替换、清除和页面卸载时自动回收。">
        <div class="local-preview">
          <el-upload
            v-model:file-list="localFileList"
            action="#"
            :auto-upload="false"
            :show-file-list="false"
            accept="image/*"
            :on-change="onLocalFileChange"
          >
            <el-button type="primary">选择本地图片</el-button>
          </el-upload>
          <MyButton v-if="localObjectUrl" variant="ghost" @click="clearLocalFile">清除预览</MyButton>
          <span class="boundary-note">只在浏览器本地预览，不会上传文件。</span>
        </div>
        <MyImage
          v-if="localObjectUrl"
          class="demo-image demo-image--local"
          :src="localObjectUrl"
          :alt="localFile?.name ? `本地图片预览：${localFile.name}` : '本地图片预览'"
          fit="contain"
        />
        <div v-else class="media-state media-state--empty">选择图片后在此预览</div>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">视频播放与受控预览</h2>

      <DemoBlock title="MyVideoPlayer" desc="原生控制条、字幕 track、PIP 和弹幕；autoplay 默认关闭，播放失败仍保留原生控件。">
        <MyVideoPlayer
          ref="player"
          class="demo-video"
          :poster="landscapeSrc"
          :danmaku-list="danmakuList"
          aria-label="花朵随风摇曳的媒体组件演示视频"
          preload="metadata"
          @play="videoState = '播放中'"
          @pause="videoState = '已暂停'"
          @ended="videoState = '播放结束'"
          @error="() => (videoState = '视频加载失败，可改用下载或文字稿')"
          @time-update="currentTime = $event"
        >
          <template #media>
            <source :src="videoSrc" type="video/mp4">
            <track kind="captions" label="简体中文" srclang="zh-CN" :src="subtitleSrc" default>
          </template>
        </MyVideoPlayer>
        <div class="video-meta" aria-live="polite">
          <span class="num">{{ formatTime(currentTime) }}</span>
          <span>{{ videoState }}</span>
          <MyButton variant="ghost" @click="playerRef?.seek(0)">回到开头</MyButton>
        </div>
        <details class="transcript">
          <summary>查看视频文字稿</summary>
          <p>一朵白色花朵在微风中轻轻摇曳，背景中的绿色植物随风晃动，镜头保持近景直至画面结束。</p>
        </details>
      </DemoBlock>

      <DemoBlock title="MyVideoPreview" desc="受控预览浮层：打开后尝试自动播放，关闭时暂停；小屏自动使用全屏布局。">
        <MyButton variant="primary" @click="videoPreviewVisible = true">打开视频预览</MyButton>
        <MyVideoPreview
          v-model="videoPreviewVisible"
          :src="videoSrc"
          :poster="landscapeSrc"
          title="花朵示例视频"
          aria-label="花朵随风摇曳的视频预览"
          autoplay-on-open
          muted
          pause-on-close
          reset-on-close
        />
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">文档与文件预览</h2>

      <DemoBlock title="MyFilePreview" desc="按类型分派浏览器原生渲染：PDF 内嵌阅读器、图片、文本类直接渲染；未知格式交给 #fallback。">
        <div class="file-grid">
          <figure class="media-figure">
            <MyFilePreview class="file-demo file-demo--pdf" src="/demo-assets/sample.pdf" name="产品说明.pdf" />
            <figcaption>PDF（浏览器内置阅读器）</figcaption>
          </figure>
          <figure class="media-figure">
            <MyFilePreview class="file-demo" src="/demo-assets/flower.zh-CN.vtt" name="flower.zh-CN.vtt" />
            <figcaption>文本类（字幕文件直接渲染）</figcaption>
          </figure>
          <figure class="media-figure">
            <MyFilePreview class="file-demo" src="/demo-assets/data.bin" name="采集数据.bin">
              <template #fallback="{ fileName }">
                <p class="my-file-preview__unsupported" style="margin: 0">「{{ fileName }}」需要业务侧转换服务</p>
              </template>
            </MyFilePreview>
            <figcaption>未知格式（fallback 插槽接管）</figcaption>
          </figure>
        </div>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">上传与格式边界</h2>
      <DemoBlock title="上传继续使用 ElUpload" desc="MyUI 只提供媒体/文档展示、预览和本地 Object URL 生命周期，不包装上传协议。">
        <ul class="boundary-list">
          <li>HTTP API、鉴权头、签名 URL、断点续传、分片/秒传、重试与云存储适配留在应用层。</li>
          <li>头像裁剪、压缩、OCR、EXIF 清理和业务文件校验留在应用层。</li>
          <li>HLS、DASH、DRM、清晰度切换和播放历史不在基础播放器内；需要时以应用适配器接入。</li>
          <li>文档预览仅下沉浏览器原生可渲染的格式（PDF/图片/文本）；Office、CAD 等需解析器或服务端转换的格式由应用层对接转换服务。</li>
        </ul>
      </DemoBlock>
    </div>
  </ShowcasePage>
</template>

<style scoped lang="scss">
.showcase-section {
  margin-bottom: $space-5;
}

.section-title {
  margin: 0 0 $space-4;
  color: var(--text-primary);
  font-size: $fs-lg;
  font-weight: 600;
}

.demo-row,
.local-preview,
.video-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: $space-3;
}

.image-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: $space-4;
}

.media-figure {
  min-width: 0;
  margin: 0;
  color: var(--text-secondary);
  font-size: $fs-xs;
}

.media-figure figcaption {
  margin-top: $space-2;
}

.demo-image {
  display: block;
  overflow: hidden;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-elevated);
}

.demo-image--wide {
  width: 100%;
  height: 180px;
}

.demo-image--portrait {
  width: 135px;
  height: 180px;
}

.demo-image--local {
  width: min(100%, 560px);
  height: 260px;
  margin-top: $space-4;
}

.media-state {
  display: flex;
  min-height: 120px;
  align-items: center;
  justify-content: center;
  padding: $space-4;
  color: var(--text-tertiary);
  text-align: center;
  background: var(--bg-elevated);
}

.media-state--error {
  height: 100%;
  color: var(--danger);
}

.media-state--empty {
  margin-top: $space-4;
  border: 1px dashed var(--border-base);
  border-radius: $radius-md;
}

.boundary-note {
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.demo-video {
  width: min(100%, 800px);
  aspect-ratio: 16 / 9;
}

.video-meta {
  margin-top: $space-3;
  color: var(--text-secondary);
  font-size: $fs-sm;
}

.transcript {
  width: min(100%, 800px);
  margin-top: $space-3;
  color: var(--text-secondary);
  font-size: $fs-sm;
  line-height: 1.7;
}

.transcript summary {
  color: var(--accent);
  cursor: pointer;
}

.boundary-list {
  margin: 0;
  padding-left: 1.4em;
  color: var(--text-secondary);
  font-size: $fs-sm;
  line-height: 1.8;
}

.file-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: $space-4;
}

.file-demo {
  height: 240px;
}

.file-demo--pdf {
  height: 320px;
}

@media (max-width: 640px) {
  .image-grid {
    grid-template-columns: 1fr;
  }

  .demo-image--portrait {
    width: 100%;
    height: 240px;
  }
}
</style>
