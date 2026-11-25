<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { MyIcon, MyTooltip } from '@/components/MyUI'
// 与侧栏收起键同一套旧版形状（EP 折线箭头）；myui v1.48.0 起库内 Fold/Expand 已换 lucide 字形
import { Expand as EpExpand } from '@element-plus/icons-vue'
import { useLocale } from '@/composables/useLocale'
import { registerShortcutHandler } from '@/composables/useShortcuts'
import {
  useOmpSettingsStore,
  WORKBENCH_SIDEBAR_MAX_WIDTH,
  WORKBENCH_SIDEBAR_MIN_WIDTH,
} from '@/stores/modules/omp-settings'
import AppMain from './components/AppMain/index.vue'
import WorkbenchSidebar from './WorkbenchSidebar.vue'

const SearchPalette = defineAsyncComponent(() => import('@/components/workbench/SearchPalette.vue'))

defineOptions({ name: 'WorkbenchShell' })

const NARROW_VIEWPORT_QUERY = '(max-width: 820px)'
const SIDEBAR_KEYBOARD_STEP = 10

const route = useRoute()
const router = useRouter()
const { t } = useLocale()
const settings = useOmpSettingsStore()
const paletteOpen = shallowRef(false)
const narrowViewport = shallowRef(false)
const drawerOpen = shallowRef(false)
const sidebarResizing = shallowRef(false)
/** 拖拽期间的临时宽度：拖完才提交，避免每个 mousemove 都同步写 localStorage */
const draftSidebarWidth = shallowRef<number | null>(null)
let narrowQuery: MediaQueryList | null = null
let narrowChangeHandler: ((event: MediaQueryListEvent) => void) | null = null
let stopResize: (() => void) | null = null

const sidebarCollapsed = computed(() => settings.sidebarCollapsed)
const sidebarWidth = computed(() => draftSidebarWidth.value ?? settings.sidebarWidth)
const sidebarWidthPx = computed(() => `${sidebarWidth.value}px`)
const immersive = computed(() => route.path.startsWith('/settings'))
const sidebarVisible = computed(
  () => !immersive.value && !sidebarCollapsed.value && (!narrowViewport.value || drawerOpen.value),
)

/**
 * 哪些路由自带顶排（侧栏工具行 / 项目栏 / 设置顶栏）。
 * 其余路由（demo / 组件文档等）没有顶排可当拖拽区，壳层得补一条空的，
 * 否则关掉原生标题栏后这些页面既拖不动窗口，窗口键也悬在内容上方。
 */
const routeOwnsTopRow = computed(() => route.path === '/workbench' || route.path.startsWith('/settings'))
/** 兜底条只盖主区：侧栏自己的工具行已经是拖拽区，不能被压住 */
const chromeBarLeft = computed(() =>
  sidebarVisible.value && !narrowViewport.value ? sidebarWidthPx.value : '0px',
)

watch(immersive, (value) => {
  if (value) drawerOpen.value = false
})

watch(
  () => route.query.palette,
  (value) => {
    if (!value) return
    paletteOpen.value = true
    const rest = { ...route.query }
    delete rest.palette
    void router.replace({ query: rest })
  },
  { immediate: true },
)

/**
 * 命令面板 / 新建会话的快捷键执行体。
 *
 * 按键匹配与改键统一在 `@/composables/useShortcuts`（设置页「快捷键」分区可改），
 * 壳层只提供执行体：这里持有 paletteOpen 与 router，动作天然该归这里。
 */
function openPalette(): void {
  paletteOpen.value = true
}

function createSession(): void {
  void router.push({ path: '/workbench', query: { task: 'new', t: String(Date.now()) } })
}

const unregisterShortcuts: Array<() => void> = []

function updateNarrowViewport(matches: boolean): void {
  narrowViewport.value = matches
  if (!matches) drawerOpen.value = false
}

function openSidebar(): void {
  if (sidebarCollapsed.value) settings.toggleSidebar(false)
  if (narrowViewport.value) drawerOpen.value = true
}

function closeSidebarDrawer(): void {
  drawerOpen.value = false
}

function startSidebarResize(event: MouseEvent): void {
  if (narrowViewport.value || sidebarCollapsed.value || immersive.value) return
  // 上一次拖拽的 mouseup 可能丢在窗口外（指针拖出窗口松手），先兜底解绑再开新的
  stopResize?.()
  event.preventDefault()
  const startX = event.clientX
  const startWidth = sidebarWidth.value
  sidebarResizing.value = true
  draftSidebarWidth.value = startWidth

  const onMove = (moveEvent: MouseEvent) => {
    // 只改本地 draft：直接写 store 会在每个 mousemove 上同步落一次 localStorage。
    // 夹取口径与 setSidebarWidth 保持一致（setSidebarWidth 负责落盘时的取整）。
    const next = startWidth + moveEvent.clientX - startX
    draftSidebarWidth.value = Math.min(
      WORKBENCH_SIDEBAR_MAX_WIDTH,
      Math.max(WORKBENCH_SIDEBAR_MIN_WIDTH, next),
    )
  }
  const onUp = () => {
    sidebarResizing.value = false
    if (draftSidebarWidth.value !== null) settings.setSidebarWidth(draftSidebarWidth.value)
    draftSidebarWidth.value = null
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    window.removeEventListener('blur', onUp)
    stopResize = null
  }

  stopResize = onUp
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
  // 指针在窗口外松开时 mouseup 收不到，blur 兜底解绑（否则监听永久残留，
  // 之后鼠标在窗口内移动会继续改写侧栏宽度）
  window.addEventListener('blur', onUp)
}

function onSidebarResizeKeydown(event: KeyboardEvent): void {
  let next = sidebarWidth.value
  if (event.key === 'ArrowLeft') next -= SIDEBAR_KEYBOARD_STEP
  else if (event.key === 'ArrowRight') next += SIDEBAR_KEYBOARD_STEP
  else if (event.key === 'Home') next = WORKBENCH_SIDEBAR_MIN_WIDTH
  else if (event.key === 'End') next = WORKBENCH_SIDEBAR_MAX_WIDTH
  else return
  event.preventDefault()
  settings.setSidebarWidth(next)
}

onMounted(() => {
  unregisterShortcuts.push(registerShortcutHandler('search', openPalette))
  unregisterShortcuts.push(registerShortcutHandler('newSession', createSession))
  narrowQuery = window.matchMedia(NARROW_VIEWPORT_QUERY)
  updateNarrowViewport(narrowQuery.matches)
  narrowChangeHandler = (event) => updateNarrowViewport(event.matches)
  narrowQuery.addEventListener('change', narrowChangeHandler)
})

onBeforeUnmount(() => {
  unregisterShortcuts.forEach((off) => off())
  unregisterShortcuts.length = 0
  if (narrowQuery && narrowChangeHandler) narrowQuery.removeEventListener('change', narrowChangeHandler)
  stopResize?.()
})
</script>

<template>
  <div
    class="workbench-shell"
    :class="{ 'sidebar-collapsed': sidebarCollapsed, 'narrow-viewport': narrowViewport, immersive }"
  >
    <aside
      id="workbench-sidebar"
      v-show="sidebarVisible"
      class="workbench-sidebar"
      :class="{ 'sidebar-overlay': narrowViewport }"
      :style="{ width: sidebarWidthPx }"
      :inert="!sidebarVisible"
    >
      <WorkbenchSidebar />
    </aside>

    <button
      v-if="narrowViewport && drawerOpen && !immersive && !sidebarCollapsed"
      type="button"
      class="workbench-sidebar-scrim"
      :aria-label="t('common.close')"
      @click="closeSidebarDrawer"
    />

    <MyTooltip
      v-if="!immersive && (sidebarCollapsed || (narrowViewport && !drawerOpen))"
      :content="t('omp.sidebarExpand')"
      placement="right"
    >
      <button
        type="button"
        class="sidebar-toggle"
        aria-controls="workbench-sidebar"
        :aria-expanded="sidebarVisible"
        :aria-label="t('omp.sidebarExpand')"
        @click="openSidebar"
      >
        <MyIcon :icon="EpExpand" />
      </button>
    </MyTooltip>

    <div
      v-if="sidebarVisible && !narrowViewport"
      class="sidebar-resizer"
      :class="{ resizing: sidebarResizing }"
      :style="{ left: sidebarWidthPx }"
      role="separator"
      aria-orientation="vertical"
      :aria-label="t('settings.labelSidebarCollapse')"
      :aria-valuemin="WORKBENCH_SIDEBAR_MIN_WIDTH"
      :aria-valuemax="WORKBENCH_SIDEBAR_MAX_WIDTH"
      :aria-valuenow="sidebarWidth"
      :aria-valuetext="`${sidebarWidth}px`"
      tabindex="0"
      @mousedown="startSidebarResize"
      @keydown="onSidebarResizeKeydown"
    />

    <main class="workbench-main" :class="{ 'has-chrome-bar': !routeOwnsTopRow }">
      <AppMain />
    </main>

    <!--
      兜底标题栏条：没有自绘顶排的路由专用。内容整体下移一行，空白条本身即拖拽区
      （Tauri 认 data-tauri-drag-region，双击最大化也由它接管），右侧与 App.vue
      的窗口键相接。
    -->
    <div
      v-if="!routeOwnsTopRow"
      class="workbench-chrome-bar"
      :style="{ left: chromeBarLeft }"
      data-tauri-drag-region
    />

    <SearchPalette v-model:open="paletteOpen" />
  </div>
</template>

<style scoped lang="scss">
.workbench-shell {
  position: relative;
  display: flex;
  width: 100%;
  height: 100dvh;
  background: transparent;
  overflow: hidden;
}

.workbench-sidebar {
  position: relative;
  z-index: 20;
  flex-shrink: 0;
  max-width: calc(100vw - 48px);
  height: 100%;
  overflow: hidden;
  transition: width 0.18s ease, opacity 0.18s ease, transform 0.18s ease;
}

.sidebar-collapsed .workbench-sidebar {
  width: 0;
  opacity: 0;
}

.sidebar-overlay {
  position: absolute;
  inset: 0 auto 0 0;
  box-shadow: 18px 0 42px rgb(0 0 0 / 28%);
}

.workbench-sidebar-scrim {
  position: absolute;
  inset: 0;
  z-index: 15;
  border: 0;
  background: rgb(0 0 0 / 38%);
  cursor: default;
}

.sidebar-toggle {
  position: absolute;
  top: 10px;
  left: 6px;
  z-index: 30;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--control-height-sm);
  height: var(--control-height-sm);
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
  color: var(--text-secondary);
  cursor: pointer;
  transition: color 0.18s ease, border-color 0.18s ease;
}

.sidebar-toggle:hover {
  border-color: var(--accent);
  color: var(--accent);
}

/* 窄视口：28px 在手机上点不准，抬到 32px（与顶排按钮同档）。
   同时把 left 收 1px，避免放大后压住项目选择器左缘。 */
@media (max-width: 820px) {
  .sidebar-toggle {
    width: 32px;
    height: 32px;
    top: 6px;
    left: 4px;
  }
}

.sidebar-toggle:focus-visible,
.sidebar-resizer:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.sidebar-resizer {
  position: absolute;
  inset-block: 0;
  z-index: 25;
  width: 24px;
  transform: translateX(-50%);
  cursor: col-resize;
  touch-action: none;
}

.sidebar-resizer::after {
  position: absolute;
  inset-block: 0;
  left: 50%;
  width: 2px;
  background: transparent;
  content: '';
  transform: translateX(-50%);
  transition: background 0.15s ease;
}

.sidebar-resizer:hover::after,
.sidebar-resizer:focus-visible::after,
.sidebar-resizer.resizing::after {
  background: var(--accent);
}

/*
 * 侧栏收起着时为「展开侧栏」钮让位。
 *
 * 那枚钮（.sidebar-toggle）是 absolute 定位、left:6px、宽 28px——项目栏若仍按
 * 设计基线的 $space-3 排内容，两者会叠在一起（实测 375px 下项目选择器
 * x=12..30，正好压在钮的 6..34 里，项目名点不到）。这里把项目栏左内边距推到
 * 54px，与钮的右缘留一条缝。
 *
 * 与 .project-bar 自己的 padding-left 是同一件事的两种状态：那边定「展开态
 * 基线」，这边定「收起态让位」，同特异度（0-3-0 对 0-2-0 实际更高，且壳层
 * 在路由页之后编译）下由本规则胜出。改任一处都要同步想另一处。
 */
.sidebar-collapsed .workbench-main :deep(.project-bar) {
  padding-left: calc(var(--chrome-top-height) + #{$space-2});
}

.workbench-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  height: 100%;
  overflow: hidden;

  /* 兜底标题栏占掉的一行：内容整体下移，别压在拖拽条下面 */
  &.has-chrome-bar {
    padding-top: var(--chrome-top-height);
  }
}

.workbench-chrome-bar {
  position: absolute;
  top: 0;
  right: 0;
  z-index: 35;
  height: var(--chrome-top-height);
  border-bottom: 1px solid var(--border-subtle);
  background: var(--glass-bg);
}
</style>
