<script setup lang="ts">
/**
 * 正文 SVG 图表卡片：模型输出的 ```svg（或标成 xml/html 的 <svg> 代码块）
 * 直接渲染成图，右上角「⋯」提供下载 SVG / 保存为图片 / 复制代码 / 查看代码。
 *
 * 渲染走 `<img src="data:image/svg+xml…">` 而不是 v-html 内联 SVG：图片上下文中
 * 脚本不执行、外链不加载，安全面天然最小（内容来自模型输出，不能当可信 HTML）。
 * 解析用 DOMParser 先校验，坏 SVG 回落成代码块，不让用户对着裂图猜原因。
 *
 * 图表纸面：跟随明暗主题的最底层底色（暗色近黑 / 亮色近白），由 CSS 变量
 * `--bg-base` 提供；导出 PNG 也铺同一颜色，屏上所见与存盘一致。纸面只包住
 * 图片本身，宽窗口下不再在图片两侧铺开大片底色。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyDropdown, MyIcon, toast } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import type { CodeSegment } from '@/services/omp/markdown'
import { isTauriRuntime } from '@/api/omp/bridge'
import { saveExportFile } from '@/api/omp/commands'

const props = defineProps<{ block: CodeSegment }>()

const { t } = useLocale()

/** 超过这个体积的 SVG 不进 data URL（编码后翻数倍，WebView2 会明显卡顿） */
const MAX_CHART_BYTES = 512 * 1024
/** 图片栅格化的最大边长：2 倍导出够清晰，再大只是空耗内存 */
const MAX_RASTER_SIDE = 2400

interface ChartInfo {
  /** `<title>` 文本，缺省时由界面回落成「SVG 图表」 */
  title: string
  /** 校验并补全 xmlns 后的序列化原文（下载用） */
  svg: string
  /** 给 <img> 的 data URL */
  src: string
}

/** 字面长度（`920` / `920px`）；百分比、`auto`、缺失都不给图片固有尺寸 */
const LITERAL_LENGTH = /^\d*\.?\d+(?:px|em|ex|pt|pc|cm|mm|in|q)?$/

/**
 * 根元素的 width / height 缺失或写成百分比时图片没有固有宽度，纸面的
 * `width: fit-content` 会被压成 0 宽——图加载成功却一个像素都不显示。
 * 有 viewBox 就按它补成字面尺寸，浏览器据此排版（窄窗口仍由 max-width 等比缩小）；
 * 没有 viewBox 的写法浏览器自有默认尺寸，不塌陷，不动。
 */
function pinIntrinsicSize(svg: Element): void {
  const viewBox = (svg.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
  if (viewBox.length !== 4 || !(viewBox[2] > 0 && viewBox[3] > 0)) return
  const width = (svg.getAttribute('width') ?? '').trim()
  const height = (svg.getAttribute('height') ?? '').trim()
  if (!LITERAL_LENGTH.test(width)) svg.setAttribute('width', String(viewBox[2]))
  if (!LITERAL_LENGTH.test(height)) svg.setAttribute('height', String(viewBox[3]))
}

function utf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

/**
 * 纸面色：跟随明暗主题的最底层底色（暗色近黑 / 亮色近白）。导出 PNG 也铺这个
 * 颜色，屏上所见与存盘一致；变量缺失时退回白色。
 */
function themePaperColor(): string {
  const probe = document.createElement('div')
  probe.style.background = 'var(--bg-base)'
  document.body.appendChild(probe)
  const color = getComputedStyle(probe).backgroundColor
  probe.remove()
  return color && color !== 'rgba(0, 0, 0, 0)' ? color : '#ffffff'
}

const chart = computed<ChartInfo | null>(() => {
  const code = props.block.code.trim()
  if (!code || props.block.bytes > MAX_CHART_BYTES) return null
  const doc = new DOMParser().parseFromString(code, 'image/svg+xml')
  if (doc.getElementsByTagName('parsererror').length > 0) return null
  const svg = doc.documentElement
  if (!svg || svg.nodeName.toLowerCase() !== 'svg') return null
  if (!svg.getAttribute('xmlns')) svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  pinIntrinsicSize(svg)
  const title = svg.querySelector('title')?.textContent?.trim() ?? ''
  const serialized = new XMLSerializer().serializeToString(svg)
  return { title, svg: serialized, src: `data:image/svg+xml;base64,${utf8Base64(serialized)}` }
})

/** 流式中途的未闭合 SVG 不是「坏图表」，静默按代码显示，不提示失败 */
const incomplete = computed(() => !/<\/svg\s*>/i.test(props.block.code))

/** 超过体积上限与解析失败是两回事：提示要说出真实原因 */
const tooLarge = computed(() => props.block.bytes > MAX_CHART_BYTES)
const fallbackNote = computed(() =>
  tooLarge.value
    ? t('omp.svgChartTooLarge', { kb: Math.round(MAX_CHART_BYTES / 1024) })
    : t('omp.svgChartRenderFailed'),
)

const showCode = ref(false)
const renderFailed = ref(false)
watch(
  () => props.block.code,
  () => {
    renderFailed.value = false
  },
)

const titleText = computed(() => chart.value?.title || t('omp.svgChartTitle'))

function safeName(extension: string): string {
  const base = titleText.value.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return `${base || 'chart'}.${extension}`
}

/**
 * 落盘：桌面端经系统保存对话框选路径后交给 Rust；远程 Web / 浏览器预览走
 * Blob 下载（与移动端 save_transcript_output 的替身同一条路）。取消返回 false。
 */
async function saveBlob(
  blob: Blob,
  name: string,
  filters: { name: string; extensions: string[] }[],
): Promise<boolean> {
  try {
    if (isTauriRuntime()) {
      const { save } = await import('@tauri-apps/plugin-dialog')
      const path = await save({ defaultPath: name, filters })
      if (!path) return false
      // 只对 PNG 等二进制走 base64（Blob→bytes），SVG 文本也统一按字节传输
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let binary = ''
      const chunk = 0x8000
      for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
      }
      await saveExportFile(path, btoa(binary))
    } else {
      const href = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = href
      anchor.download = name
      anchor.click()
      // 浏览器不保证即时释放成功，晚点回收即可
      window.setTimeout(() => URL.revokeObjectURL(href), 60_000)
    }
    toast(t('omp.svgChartSaved', { name }), { type: 'success' })
    return true
  } catch (cause) {
    toast(
      t('omp.svgChartSaveFailed', {
        reason: cause instanceof Error ? cause.message : String(cause),
      }),
      { type: 'error' },
    )
    return false
  }
}

async function downloadSvg(): Promise<void> {
  const info = chart.value
  if (!info) return
  await saveBlob(new Blob([info.svg], { type: 'image/svg+xml;charset=utf-8' }), safeName('svg'), [
    { name: 'SVG', extensions: ['svg'] },
  ])
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error(t('omp.svgChartImageDecodeFailed')))
    image.src = src
  })
}

async function savePng(): Promise<void> {
  const info = chart.value
  if (!info) return
  try {
    const image = await loadImage(info.src)
    const width = image.naturalWidth || 1200
    const height = image.naturalHeight || 800
    const scale = Math.max(1, Math.min(2, MAX_RASTER_SIDE / Math.max(width, height)))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error(t('omp.svgChartCanvasUnavailable'))
    context.fillStyle = themePaperColor()
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error(t('omp.svgChartPngEncodeFailed'))
    await saveBlob(blob, safeName('png'), [{ name: 'PNG', extensions: ['png'] }])
  } catch (cause) {
    toast(
      t('omp.svgChartSaveFailed', {
        reason: cause instanceof Error ? cause.message : String(cause),
      }),
      { type: 'error' },
    )
  }
}

async function copyCode(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.block.code)
    toast(t('message.copyOk'), { type: 'success' })
  } catch {
    toast(t('message.copyFail'), { type: 'warning' })
  }
}

const menuItems = computed<MyDropdownItem[]>(() => [
  { command: 'svg', label: t('omp.svgChartDownload'), name: 'Download' },
  { command: 'png', label: t('omp.svgChartSaveImage'), name: 'Picture' },
  { command: 'copy', label: t('omp.copyRawOutput'), name: 'CopyDocument' },
  {
    command: 'code',
    label: showCode.value ? t('omp.svgChartHideCode') : t('omp.svgChartViewCode'),
    name: 'Document',
    divided: true,
  },
])

function onCommand(item: MyDropdownItem): void {
  switch (String(item.command ?? '')) {
    case 'svg':
      void downloadSvg()
      break
    case 'png':
      void savePng()
      break
    case 'copy':
      void copyCode()
      break
    case 'code':
      showCode.value = !showCode.value
      break
  }
}
</script>

<template>
  <div class="chart-block">
    <div class="chart-head">
      <MyIcon name="DataLine" class="chart-head-icon" />
      <span class="chart-title" :title="titleText">{{ titleText }}</span>
      <MyDropdown :items="menuItems" trigger="click" placement="bottom-end" @command="onCommand">
        <button
          type="button"
          class="chart-btn"
          :title="t('omp.svgChartMenu')"
          :aria-label="t('omp.svgChartMenu')"
        >
          <MyIcon name="More" />
        </button>
      </MyDropdown>
    </div>
    <!-- 图表：底板跟随明暗主题（暗色近黑 / 亮色近白） -->
    <div v-if="!showCode && chart && !renderFailed" class="chart-canvas">
      <img :src="chart.src" :alt="titleText" class="chart-image" @error="renderFailed = true" />
    </div>
    <template v-else>
      <!-- 完整的 SVG 仍解析不了才提示失败；流式未闭合的内容静默走代码 -->
      <p v-if="!showCode && !incomplete" class="chart-note">{{ fallbackNote }}</p>
      <pre class="chart-code"><code v-html="block.highlighted" /></pre>
    </template>
  </div>
</template>

<style scoped lang="scss">
.chart-block {
  margin: 0 0 $space-4;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  overflow: hidden;
}

.chart-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-height: 30px;
  padding: 0 $space-2;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $fs-xs;
}

.chart-head-icon {
  flex: none;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.chart-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chart-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    background: var(--bg-overlay);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
}

.chart-canvas {
  display: grid;
  place-items: center;
  /* 纸面只包住图片本身。此前画布铺满整行，图片又被 max-height 限宽，
     宽窗口下图片两侧会留出大片白底（用户 2026-11-28 报「这么大的白边」）。
     底色跟随主题：暗色近黑、亮色近白，深色图表不会再被白框圈住。 */
  width: fit-content;
  max-width: 100%;
  margin: 0 auto;
  padding: 0;
  background: var(--bg-base);
}

.chart-image {
  display: block;
  max-width: 100%;
  max-height: 420px;
}

.chart-note {
  margin: 0;
  padding: $space-2 $space-2 0;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.chart-code {
  margin: 0;
  padding: $space-2;
  max-height: 420px;
  overflow: auto;
  background: #0d1117;
  color: #c9d1d9;
  font-family: $font-mono;
  line-height: 1.55;

  code {
    font: inherit;
    background: transparent;
    padding: 0;
  }
}
</style>
