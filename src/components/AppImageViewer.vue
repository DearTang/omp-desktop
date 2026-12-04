<script setup lang="ts">
/**
 * 应用内图片查看器：铺满整个应用窗口的预览层（webview 视口 = 应用窗口）。
 *
 * 打开时图片按「适应窗口」缩放展示（窗口内 contain，小图同样放大到窗口大小）；
 * 工具条支持缩小 / 放大 / 适应窗口 / 1:1，滚轮缩放、按住拖拽平移、双击在
 * 适应窗口与 1:1 之间切换、Esc 关闭、点击空白处关闭；多图时左右按钮与
 * 方向键切换。输入栏图片与会话消息流图片共用（旧悬停小弹层 320px 看不清，
 * 已统一到这里）。
 *
 * 缩放/平移按钮的加减号直接内联 SVG（对齐 myui 线性图标风格）：
 * myui 图标白名单里没有 ZoomIn/ZoomOut/Minus，为一个查看器升包不值。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon } from '@/components/MyUI'

const props = withDefaults(
  defineProps<{
    /** 图片地址清单（多于一张时出现左右切换） */
    urls: string[]
    /** 打开时定位到第几张 */
    initialIndex?: number
    /** 遮罩层级（需盖过 MyPopover / MyDialog 的层） */
    zIndex?: number
    /** 工具条旁展示的说明（如输入栏里的文件名） */
    caption?: string
    /** 打开预览的缩略图；关闭后把焦点还给它 */
    opener?: HTMLElement | null
  }>(),
  { initialIndex: 0, zIndex: 2500, caption: '' },
)

const emit = defineEmits<{ close: [] }>()
const { t } = useLocale()

const MIN_SCALE = 0.1
const MAX_SCALE = 16
const ZOOM_STEP = 1.25
/** 视口四周留白：适应窗口时图片与窗口边缘的距离 */
const VIEWPORT_PADDING = 48
/** 拖拽时图片至少留在窗口内的边距（防止把图整个拖丢） */
const PAN_VISIBLE_MARGIN = 80

const index = ref(Math.min(Math.max(0, props.initialIndex), Math.max(0, props.urls.length - 1)))
const url = computed(() => props.urls[index.value] ?? '')
const total = computed(() => props.urls.length)
const hasMultiple = computed(() => total.value > 1)

const stageRef = ref<HTMLElement | null>(null)
const viewportSize = ref({ width: window.innerWidth, height: window.innerHeight })
const natural = ref({ width: 0, height: 0 })
/** 当前显示缩放（1 = 原始像素大小） */
const scale = ref(1)
/** 图片中心相对视口中心的位移（px） */
const offset = ref({ x: 0, y: 0 })
const loaded = ref(false)
const failed = ref(false)
const dragging = ref(false)
/** 用户手动缩放/平移过之后，窗口 resize 不再自动重新适应 */
const touched = ref(false)

/** 适应窗口缩放：窗口内 contain（允许小图放大到窗口大小） */
const fitScale = computed(() => {
  const { width, height } = natural.value
  if (!width || !height) return 1
  const availWidth = Math.max(120, viewportSize.value.width - VIEWPORT_PADDING * 2)
  const availHeight = Math.max(120, viewportSize.value.height - VIEWPORT_PADDING * 2)
  return Math.min(availWidth / width, availHeight / height)
})

const percentText = computed(() => `${Math.round(scale.value * 100)}%`)

const imageStyle = computed(() => ({
  transform: `translate(-50%, -50%) translate(${offset.value.x}px, ${offset.value.y}px) scale(${scale.value})`,
}))

watch(url, () => {
  // 换图先藏旧帧，等新图 load 再按新尺寸适应窗口
  loaded.value = false
  failed.value = false
})

function onImageLoad(event: Event): void {
  const img = event.target as HTMLImageElement
  natural.value = { width: img.naturalWidth || 1, height: img.naturalHeight || 1 }
  loaded.value = true
  touched.value = false
  scale.value = Math.min(MAX_SCALE, fitScale.value)
  offset.value = { x: 0, y: 0 }
}

function onImageError(): void {
  failed.value = true
}

/* ---------- 缩放 ---------- */

function zoomTo(next: number): void {
  const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next))
  if (clamped === scale.value) return
  // 偏移随缩放等比调整：视口中心指向图片上的那个点保持不动
  const ratio = clamped / scale.value
  offset.value = { x: offset.value.x * ratio, y: offset.value.y * ratio }
  scale.value = clamped
}

function zoomIn(): void {
  touched.value = true
  zoomTo(scale.value * ZOOM_STEP)
}

function zoomOut(): void {
  touched.value = true
  zoomTo(scale.value / ZOOM_STEP)
}

function fitToWindow(): void {
  touched.value = true
  zoomTo(fitScale.value)
  offset.value = { x: 0, y: 0 }
}

function actualSize(): void {
  touched.value = true
  zoomTo(1)
  offset.value = { x: 0, y: 0 }
}

function onImageDblClick(): void {
  if (Math.abs(scale.value - fitScale.value) < 0.01) actualSize()
  else fitToWindow()
}

/* ---------- 拖拽平移 / 双指缩放 ---------- */

const pointers = new Map<number, { x: number; y: number }>()
let startPointer = { x: 0, y: 0 }
let startOffset = { x: 0, y: 0 }
let pinch: { distance: number; midpoint: { x: number; y: number }; scale: number; offset: { x: number; y: number } } | null = null
let moved = false

function startPinch(): void {
  const [a, b] = [...pointers.values()]
  if (!a || !b) return
  const rect = stageRef.value?.getBoundingClientRect()
  pinch = {
    distance: Math.hypot(b.x - a.x, b.y - a.y),
    midpoint: {
      x: (a.x + b.x) / 2 - (rect ? rect.left + rect.width / 2 : window.innerWidth / 2),
      y: (a.y + b.y) / 2 - (rect ? rect.top + rect.height / 2 : window.innerHeight / 2),
    },
    scale: scale.value,
    offset: { ...offset.value },
  }
  dragging.value = false
}

function beginPan(event: PointerEvent): void {
  startPointer = { x: event.clientX, y: event.clientY }
  startOffset = { ...offset.value }
  moved = false
  dragging.value = true
}

function clampOffset(next: { x: number; y: number }): { x: number; y: number } {
  const { width, height } = natural.value
  if (!width || !height) return { x: 0, y: 0 }
  const limitX = Math.max(
    0,
    viewportSize.value.width / 2 + (width * scale.value) / 2 - PAN_VISIBLE_MARGIN,
  )
  const limitY = Math.max(
    0,
    viewportSize.value.height / 2 + (height * scale.value) / 2 - PAN_VISIBLE_MARGIN,
  )
  const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value))
  return { x: clamp(next.x, limitX), y: clamp(next.y, limitY) }
}

function onStagePointerDown(event: PointerEvent): void {
  if (event.button !== 0 && event.pointerType !== 'touch') return
  // 工具条 / 关闭 / 切换按钮上的按下不进入手势
  if ((event.target as HTMLElement).closest('[data-viewer-ui]')) return
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
  if (pointers.size === 1) beginPan(event)
  else if (pointers.size === 2) startPinch()
  // setPointerCapture 在老环境 / happy-dom 可能缺：拖拽丢失捕捉只是体验退化，不该报错
  stageRef.value?.setPointerCapture?.(event.pointerId)
}

function onStagePointerMove(event: PointerEvent): void {
  if (!pointers.has(event.pointerId)) return
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
  if (pinch && pointers.size >= 2) {
    const [a, b] = [...pointers.values()]
    const distance = Math.hypot(b.x - a.x, b.y - a.y)
    const rect = stageRef.value?.getBoundingClientRect()
    const centerX = rect ? rect.left + rect.width / 2 : window.innerWidth / 2
    const centerY = rect ? rect.top + rect.height / 2 : window.innerHeight / 2
    const midpoint = { x: (a.x + b.x) / 2 - centerX, y: (a.y + b.y) / 2 - centerY }
    // 两指中点指向的图片点在缩放前后都停在同一个屏幕位置
    const ratio = pinch.distance > 0 ? distance / pinch.distance : 1
    const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, pinch.scale * ratio))
    offset.value = {
      x: midpoint.x - (pinch.midpoint.x - pinch.offset.x) * (nextScale / pinch.scale),
      y: midpoint.y - (pinch.midpoint.y - pinch.offset.y) * (nextScale / pinch.scale),
    }
    scale.value = nextScale
    moved = touched.value = true
    return
  }
  if (pointers.size !== 1) return
  const dx = event.clientX - startPointer.x
  const dy = event.clientY - startPointer.y
  if (!moved && Math.hypot(dx, dy) < 4) return
  moved = touched.value = true
  offset.value = clampOffset({ x: startOffset.x + dx, y: startOffset.y + dy })
}

function onStagePointerUp(event: PointerEvent): void {
  if (!pointers.delete(event.pointerId)) return
  const wasMultitouch = pointers.size > 0 || pinch !== null
  if (pointers.size === 0) {
    pinch = null
    dragging.value = false
    const hitUi = !!(event.target as HTMLElement).closest('[data-viewer-ui]')
    const hitImage = !!(event.target as HTMLElement).closest('img')
    // 双指抬起或取消的最后一指不能当成空白点击
    if (!wasMultitouch && !moved && !hitUi && !hitImage) emit('close')
    return
  }
  // 一根手指取消后另一根仍可继续拖，不遗留 grabbing
  const [remaining] = [...pointers.values()]
  if (remaining) {
    pinch = null
    beginPan({ clientX: remaining.x, clientY: remaining.y } as PointerEvent)
    // 多指手势的最后一指抬起不能退化成空白点击
    moved = wasMultitouch
  }
}

/* ---------- 滚轮缩放 ---------- */

function onWheel(event: WheelEvent): void {
  touched.value = true
  zoomTo(scale.value * (event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP))
}

/* ---------- 多图切换 ---------- */

function go(delta: number): void {
  if (!hasMultiple.value) return
  index.value = (index.value + delta + total.value) % total.value
}

/* ---------- 键盘 ---------- */

function onKeydown(event: KeyboardEvent): void {
  switch (event.key) {
    case 'Escape':
      emit('close')
      break
    case 'ArrowLeft':
      go(-1)
      break
    case 'ArrowRight':
      go(1)
      break
    case '+':
    case '=':
      zoomIn()
      break
    case '-':
    case '_':
      zoomOut()
      break
    case '0':
      fitToWindow()
      break
    default:
      return
  }
  // 命中的键在捕获阶段吞掉：模态打开时不让底层输入框 / 菜单收到同一按键
  event.preventDefault()
  event.stopPropagation()
}

/* ---------- 窗口尺寸 ---------- */

function onWindowResize(): void {
  viewportSize.value = { width: window.innerWidth, height: window.innerHeight }
  if (!touched.value) scale.value = Math.min(MAX_SCALE, fitScale.value)
}

onMounted(() => {
  window.addEventListener('resize', onWindowResize)
  window.addEventListener('keydown', onKeydown, true)
  stageRef.value?.focus()
})

function restoreOpenerFocus(): void {
  const opener = props.opener
  if (opener?.isConnected) opener.focus()
}

onBeforeUnmount(() => {
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('keydown', onKeydown, true)
  dragging.value = false
  pointers.clear()
  pinch = null
  restoreOpenerFocus()
})
</script>

<template>
  <Teleport to="body">
    <div
      ref="stageRef"
      class="app-image-viewer"
      :class="{ 'is-dragging': dragging }"
      :style="{ zIndex }"
      role="dialog"
      aria-modal="true"
      :aria-label="t('omp.imageViewerTitle')"
      tabindex="-1"
      @pointerdown="onStagePointerDown"
      @pointermove="onStagePointerMove"
      @pointerup="onStagePointerUp"
      @pointercancel="onStagePointerUp"
      @wheel.prevent="onWheel"
      @dragstart.prevent
    >
      <img
        v-if="url && !failed"
        v-show="loaded"
        class="viewer-image"
        :src="url"
        :alt="caption || t('omp.messageImageAlt')"
        :style="imageStyle"
        draggable="false"
        @load="onImageLoad"
        @error="onImageError"
        @dblclick="onImageDblClick"
      />
      <div v-if="failed" class="viewer-error" role="status">{{ t('omp.imageViewerLoadFailed') }}</div>

      <div v-if="caption || hasMultiple" class="viewer-caption" data-viewer-ui>
        <span v-if="caption" class="viewer-caption-name" :title="caption">{{ caption }}</span>
        <span v-if="hasMultiple" class="viewer-caption-count">{{ index + 1 }} / {{ total }}</span>
      </div>

      <button
        type="button"
        class="viewer-close"
        data-viewer-ui
        :title="t('omp.imageViewerClose')"
        :aria-label="t('omp.imageViewerClose')"
        @click="emit('close')"
      >
        <MyIcon name="Close" />
      </button>

      <template v-if="hasMultiple">
        <button
          type="button"
          class="viewer-nav viewer-nav--prev"
          data-viewer-ui
          :title="t('omp.imageViewerPrev')"
          :aria-label="t('omp.imageViewerPrev')"
          @click="go(-1)"
        >
          <MyIcon name="ArrowLeft" />
        </button>
        <button
          type="button"
          class="viewer-nav viewer-nav--next"
          data-viewer-ui
          :title="t('omp.imageViewerNext')"
          :aria-label="t('omp.imageViewerNext')"
          @click="go(1)"
        >
          <MyIcon name="ArrowRight" />
        </button>
      </template>

      <div class="viewer-toolbar" data-viewer-ui>
        <button
          type="button"
          class="viewer-tool"
          :title="t('omp.imageViewerZoomOut')"
          :aria-label="t('omp.imageViewerZoomOut')"
          :disabled="scale <= MIN_SCALE"
          @click="zoomOut"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m16.5 16.5 4.5 4.5" />
            <path d="M8 11h6" />
          </svg>
        </button>
        <span class="viewer-scale">{{ percentText }}</span>
        <button
          type="button"
          class="viewer-tool"
          :title="t('omp.imageViewerZoomIn')"
          :aria-label="t('omp.imageViewerZoomIn')"
          :disabled="scale >= MAX_SCALE"
          @click="zoomIn"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m16.5 16.5 4.5 4.5" />
            <path d="M11 8v6M8 11h6" />
          </svg>
        </button>
        <span class="viewer-divider" aria-hidden="true" />
        <button type="button" class="viewer-tool viewer-tool--text" :title="t('omp.imageViewerFit')" @click="fitToWindow">
          {{ t('omp.imageViewerFit') }}
        </button>
        <button type="button" class="viewer-tool viewer-tool--text" :title="t('omp.imageViewerActual')" @click="actualSize">
          1:1
        </button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped lang="scss">
/* 查看器遮罩固定深色（看图对比度优先，不随主题翻转）；chrome 用暗色胶囊 */
.app-image-viewer {
  position: fixed;
  inset: 0;
  /* reka 弹窗打开时把 body 锁成 pointer-events:none（只放行弹窗内容）。查看器
     Teleport 到 body 会继承 none——按钮、点空白关闭、拖拽、滚轮全部点不到
     （2026-11-30 用户报：ask 表单里的图片打开后关不掉）。它是最上层模态，
     自己恢复指针事件。 */
  pointer-events: auto;
  overflow: hidden;
  background: rgba(0, 0, 0, 0.78);
  outline: none;
  user-select: none;
  touch-action: none;
}

.viewer-image {
  position: absolute;
  left: 50%;
  top: 50%;
  max-width: none;
  transform-origin: center;
  cursor: grab;
  will-change: transform;
}

.is-dragging .viewer-image {
  cursor: grabbing;
}

.viewer-error {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  padding: $space-2 $space-4;
  border-radius: $radius-md;
  background: rgba(255, 255, 255, 0.08);
  color: rgba(255, 255, 255, 0.85);
  font-size: $fs-sm;
}

.viewer-caption {
  position: absolute;
  top: $space-3;
  left: $space-4;
  display: flex;
  align-items: center;
  gap: $space-2;
  max-width: 40%;
  color: rgba(255, 255, 255, 0.75);
  font-size: $fs-xs;
}

.viewer-caption-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.viewer-caption-count {
  flex-shrink: 0;
  font-family: $font-mono;
  color: rgba(255, 255, 255, 0.55);
}

.viewer-close {
  position: absolute;
  top: $space-3;
  right: $space-4;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: none;
  border-radius: $radius-full;
  background: rgba(255, 255, 255, 0.1);
  color: rgba(255, 255, 255, 0.85);
  font-size: 16px;
  cursor: pointer;

  &:hover {
    background: rgba(255, 255, 255, 0.2);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.viewer-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border: none;
  border-radius: $radius-full;
  background: rgba(255, 255, 255, 0.1);
  color: rgba(255, 255, 255, 0.85);
  font-size: 18px;
  cursor: pointer;

  &:hover {
    background: rgba(255, 255, 255, 0.2);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.viewer-nav--prev {
  left: $space-4;
}

.viewer-nav--next {
  right: $space-4;
}

.viewer-toolbar {
  position: absolute;
  bottom: calc(#{$space-4} + env(safe-area-inset-bottom, 0px));
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px;
  border-radius: $radius-full;
  background: rgba(24, 24, 27, 0.92);
  border: 1px solid rgba(255, 255, 255, 0.12);
  color: rgba(255, 255, 255, 0.85);
}

.viewer-tool {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 30px;
  height: 30px;
  padding: 0 6px;
  border: none;
  border-radius: $radius-full;
  background: transparent;
  color: inherit;
  font-size: $fs-xs;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.12);
  }

  &:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  svg {
    width: 16px;
    height: 16px;
  }
}

.viewer-tool--text {
  padding: 0 $space-2;
  white-space: nowrap;
}

.viewer-scale {
  min-width: 44px;
  text-align: center;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: rgba(255, 255, 255, 0.65);
}

.viewer-divider {
  width: 1px;
  height: 16px;
  margin: 0 4px;
  background: rgba(255, 255, 255, 0.16);
}

/* 桌面保持紧凑；触屏窄窗口扩大命中区，图标本身不跟着变大。 */
@media (max-width: 820px), (pointer: coarse) {
  .viewer-close,
  .viewer-nav {
    width: 44px;
    height: 44px;
  }

  .viewer-tool {
    min-width: 44px;
    height: 44px;
  }
}
</style>
