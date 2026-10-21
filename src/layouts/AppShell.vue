<script setup lang="ts">
/**
 * @deprecated 仅保留作旧 MyUI 壳层参考；生产路由使用 `layouts/index.vue` 的 WorkbenchShell。
 * 新功能不要在这里接线，避免全局壳层状态再次分叉。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useRoute } from 'vue-router'
import { Close } from '@element-plus/icons-vue'
import { useGlobalStore } from '@/stores/modules/global'
import { useLocale } from '@/composables/useLocale'
import { useResponsive } from './hooks/useResponsive'
import Sidebar from './components/Sidebar/index.vue'
import TopBar from './components/TopBar/index.vue'
import TabsBar from './components/TabsBar/index.vue'
import AppMain from './components/AppMain/index.vue'
import AppFooter from './components/Footer/index.vue'

defineOptions({ name: 'AppShell' })

const globalStore = useGlobalStore()
const { t, elementPlusLocale } = useLocale()
const { isCollapse, isMobile, isDrawerOpen, maximize, tabs, footer, cnMarketColor, sidebarWidth } =
  storeToRefs(globalStore)
const route = useRoute()

// 全窗口页面（设置中心）：隐藏侧栏/顶栏/标签栏/页脚，页面自身带返回导航
const isFullPage = computed(() => route.path === '/settings' || route.path.startsWith('/settings/'))

useResponsive()

// 与 SCSS $sidebar-width 对齐（移动端抽屉宽度，CSS class 处理桌面端折叠）
const SIDEBAR_MOBILE_WIDTH = 210
// 桌面端侧栏可拖拽宽度范围
const SIDEBAR_MIN_WIDTH = 180
const SIDEBAR_MAX_WIDTH = 420
const sidebarRef = ref<HTMLElement>()
const sidebarResizing = ref(false)
let drawerTrigger: HTMLElement | null = null

/** 侧栏拖拽调宽：与 TerminalDock 的 dock-resizer 同一套交互约定 */
function startSidebarResize(event: MouseEvent) {
  if (isMobile.value || isCollapse.value) return
  const startX = event.clientX
  const startWidth = sidebarWidth.value
  sidebarResizing.value = true

  const onMove = (moveEvent: MouseEvent) => {
    const next = startWidth + (moveEvent.clientX - startX)
    globalStore.setGlobalState('sidebarWidth', Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, next)))
  }
  const onUp = () => {
    sidebarResizing.value = false
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
  }

  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
}

function closeMobileDrawer() {
  if (!isDrawerOpen.value) return
  globalStore.setGlobalState('isDrawerOpen', false)
}

function trapDrawerFocus(event: KeyboardEvent) {
  if (event.key !== 'Tab' || !isMobile.value || !isDrawerOpen.value || !sidebarRef.value) return
  const focusable = [...sidebarRef.value.querySelectorAll<HTMLElement>('a, button, [tabindex]:not([tabindex="-1"])')]
    .filter((element) => !element.hasAttribute('disabled'))
  if (!focusable.length) {
    event.preventDefault()
    sidebarRef.value.focus()
    return
  }
  const first = focusable[0]
  const last = focusable.at(-1)
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last?.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

function exitMaximize() {
  globalStore.setGlobalState('maximize', false)
}

function onGlobalKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  if (maximize.value) exitMaximize()
  else if (isMobile.value && isDrawerOpen.value) closeMobileDrawer()
}

function applyMarketColorPreference(enabled: boolean) {
  document.documentElement.dataset.cnMarketColor = String(enabled)
}

// 防御旧版 localStorage 中残留的 maximize=true，进入布局时始终复位。
exitMaximize()
applyMarketColorPreference(cnMarketColor.value)
watch(cnMarketColor, applyMarketColorPreference)
watch([isMobile, isDrawerOpen], async ([mobile, open], [, previousOpen]) => {
  if (mobile && open) {
    drawerTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    await nextTick()
    sidebarRef.value?.focus()
  } else if (previousOpen) {
    drawerTrigger?.focus()
    drawerTrigger = null
  }
})

onMounted(() => window.addEventListener('keydown', onGlobalKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onGlobalKeydown))
</script>

<template>
  <el-config-provider :locale="elementPlusLocale">
    <div
      class="app-shell"
    :class="{
      'is-mobile': isMobile,
      'is-maximized': maximize,
      'is-fullpage': isFullPage,
      'has-tabs': tabs && !maximize,
      'has-footer': footer && !maximize,
    }"
  >
    <button
      v-if="maximize"
      type="button"
      class="exit-maximize"
      :aria-label="t('settings.exitMaximize')"
      :title="`${t('settings.exitMaximize')}（Esc）`"
      @click="exitMaximize"
    >
      <el-icon :size="18"><Close /></el-icon>
      <span>{{ t('settings.exitMaximize') }}</span>
      <kbd>Esc</kbd>
    </button>

    <!-- 移动端遮罩 -->
    <Transition name="route-fade">
      <div v-if="isMobile && isDrawerOpen" class="mobile-backdrop" aria-hidden="true" @click="closeMobileDrawer" />
    </Transition>

    <!-- 侧边栏（最大化时隐藏）；桌面端宽度可拖拽调整并持久化 -->
    <aside
      id="myui-app-sidebar"
      ref="sidebarRef"
      v-show="(!isMobile || isDrawerOpen) && !maximize && !isFullPage"
      class="app-sidebar"
      :class="{ 'is-collapsed': isCollapse && !isMobile, 'mobile-drawer': isMobile, 'is-resizing': sidebarResizing }"
      :style="
        isMobile
          ? { width: `min(${SIDEBAR_MOBILE_WIDTH}px, calc(100vw - 16px))` }
          : !isCollapse
            ? { width: `${sidebarWidth}px` }
            : undefined
      "
      :role="isMobile ? 'dialog' : undefined"
      :aria-modal="isMobile ? 'true' : undefined"
      :aria-label="isMobile ? t('nav.openMenu') : undefined"
      :tabindex="isMobile ? -1 : undefined"
      @keydown="trapDrawerFocus"
    >
      <Sidebar @navigate="closeMobileDrawer" />
      <div
        v-show="!isMobile && !isCollapse"
        class="sidebar-resizer"
        role="separator"
        aria-orientation="vertical"
        :aria-label="t('omp.sidebarResize')"
        @mousedown.prevent="startSidebarResize"
      />
    </aside>

    <!-- 主区域：整体可滚动，顶栏/标签栏 sticky 浮在内容上方 -->
    <div class="app-main-area" :inert="isMobile && isDrawerOpen">
      <div class="app-scroll">
        <!-- 顶栏 sticky：内容滚动时从其背后穿过，backdrop-blur 才能模糊到真实内容 -->
        <header v-show="!maximize && !isFullPage" class="app-topbar">
          <TopBar />
        </header>

        <TabsBar v-show="!maximize && !isFullPage && tabs" />

        <main class="app-content">
          <AppMain />
        </main>

        <footer v-show="!maximize && !isFullPage && footer" class="app-footer">
          <AppFooter />
        </footer>
      </div>
    </div>
    </div>
  </el-config-provider>
</template>

<style scoped lang="scss">
.app-shell {
  --visible-topbar-height: #{$topbar-height};
  --visible-tabsbar-height: 0px;
  --visible-footer-height: 0px;
  display: flex;
  width: 100%;
  height: 100dvh;
  min-height: 100dvh;
  // 透明！让 body 的动态光晕从整个视口透出
  // 这是毛玻璃可见的根本前提：玻璃 chrome 模糊的就是这些光晕
  background: transparent;
  overflow: hidden;

  &.has-tabs {
    --visible-tabsbar-height: #{$tabsbar-height};
  }

  &.has-footer {
    --visible-footer-height: #{$footer-height};
  }
}

// 侧边栏 · 毛玻璃 —— 模糊背后漂移的光球
.app-sidebar {
  position: relative;
  flex-shrink: 0;
  width: $sidebar-width;
  height: 100%;
  background: var(--glass-bg);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  border-right: 1px solid var(--glass-border);
  box-shadow: var(--glass-highlight);
  transition: width $duration-base $ease-out;
  overflow: hidden;
  z-index: 2;

  // 拖拽调宽时关掉过渡，跟手
  &.is-resizing {
    transition: none;
  }

  &.is-collapsed {
    width: $sidebar-collapsed;
  }

  &.mobile-drawer {
    position: fixed;
    top: 0;
    left: 0;
    z-index: 1000;
    box-shadow: var(--shadow-lg);
  }
}

// 侧栏右缘拖拽手柄：贴边 4px 热区，悬停显示细线
.sidebar-resizer {
  position: absolute;
  top: 0;
  right: 0;
  width: 4px;
  height: 100%;
  cursor: col-resize;
  z-index: 30;

  &:hover {
    background: var(--accent);
    opacity: 0.4;
  }
}

.mobile-backdrop {
  position: fixed;
  inset: 0;
  background: var(--scrim);
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  z-index: 999;
}

// 主区域
.app-main-area {
  flex: 1;
  min-width: 0;
  height: 100%;
  position: relative;
  overflow: hidden;
}

// 滚动容器：整个主区域一起滚，顶栏/标签栏 sticky 钉在顶部
// 这样内容滚动时真的穿过顶栏背后，backdrop-blur 模糊到的是真实内容
.app-scroll {
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
}

// 顶栏 · sticky 毛玻璃（内容从背后滚过 → blur 生效）
.app-topbar {
  position: sticky;
  top: 0;
  height: $topbar-height;
  background: var(--glass-bg);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  border-bottom: 1px solid var(--glass-border);
  box-shadow: var(--glass-highlight);
  z-index: 20;
}

.app-content {
  // 透明！让动态光晕从内容区透出，滚动到 sticky 玻璃顶栏背后时被模糊
  background: transparent;
  // 显式高度（不是 min-height）：工作台等页面 height:100% 才有解析基准，
  // 输入框才能稳定钉底；超出部分仍由 .app-scroll 负责滚动
  height: calc(
    100dvh - var(--visible-topbar-height) - var(--visible-tabsbar-height) - var(--visible-footer-height)
  );
}

.app-footer {
  height: $footer-height;
}

// 最大化模式：隐藏所有 chrome，内容区全屏
// 全窗口页面（设置中心）：同最大化布局，由路由驱动
.is-maximized,
.is-fullpage {
  .app-topbar,
  .app-footer {
    display: none;
  }

  .app-content {
    height: 100dvh;
  }
}

.exit-maximize {
  position: fixed;
  top: max($space-3, env(safe-area-inset-top));
  right: max($space-3, env(safe-area-inset-right));
  z-index: 3000;
  display: flex;
  align-items: center;
  gap: $space-2;
  min-height: 40px;
  padding: $space-2 $space-3;
  border: 1px solid var(--glass-border-strong);
  border-radius: $radius-md;
  background: var(--glass-bg-strong);
  backdrop-filter: blur(var(--glass-blur));
  -webkit-backdrop-filter: blur(var(--glass-blur));
  box-shadow: var(--shadow-md);
  color: var(--text-primary);
  cursor: pointer;

  &:hover {
    border-color: var(--accent);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  kbd {
    padding: 1px $space-1;
    border: 1px solid var(--border-strong);
    border-radius: $radius-sm;
    color: var(--text-secondary);
    font: inherit;
    font-size: $fs-xs;
  }
}

@media (max-width: 767.98px) {
  .exit-maximize span,
  .exit-maximize kbd {
    display: none;
  }
}
</style>
