<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import { storeToRefs } from 'pinia'
import { useGlobalStore } from '@/stores/modules/global'
import { isAuxWindow } from '@/api/omp/bridge'
import { clampFontScale, clampSolidity } from '@/utils/appearance'
import { useLocale } from '@/composables/useLocale'
import { installWindowVisibility } from '@/composables/useWindowVisible'
import { installShortcuts, registerShortcutHandler } from '@/composables/useShortcuts'
import { useFontSizeShortcuts } from '@/composables/useFontSizeShortcuts'
import { getMenuI18nKey } from '@/languages/menu'
import { setOverlayLabels } from '@/components/MyUI/overlay-labels'
import WindowControls from '@/components/WindowControls/index.vue'

const MainWindowRuntime = defineAsyncComponent(() => import('@/components/runtime/MainWindowRuntime.vue'))

const route = useRoute()
const globalStore = useGlobalStore()
const { t, locale, elementPlusLocale } = useLocale()

setOverlayLabels(() => ({ confirm: t('common.confirm'), cancel: t('common.cancel') }))

/** 辅助窗口必须在路由初始化前按 Tauri label 同步判定。 */
const auxWindow = isAuxWindow()
installWindowVisibility()
document.documentElement.classList.toggle('aux-window', auxWindow)

const {
  isDark,
  backgroundMode,
  backgroundImage,
  backgroundOpacity,
  accentHue,
  uiSolidity,
  popupSolidity,
  uiFontScale,
  cnMarketColor,
  motionEnabled,
} = storeToRefs(globalStore)

const routeTitle = computed(() => {
  const key = getMenuI18nKey(route.path)
  return key ? t(key) : (route.meta.title as string | undefined)
})

const safeWallpaperUrl = computed(() =>
  backgroundMode.value === 'image' ? sanitizeBackgroundImage(backgroundImage.value) : '',
)
/** 壁纸固定铺在最底层；可见度交给内容框的界面实心度，避免两套透明度互相竞争。 */
const wallpaperOpacity = computed(() => 1)

function applyTheme(dark: boolean): void {
  const html = document.documentElement
  html.classList.toggle('dark', dark)
  html.classList.toggle('light', !dark)
}

function sanitizeBackgroundImage(value: string): string {
  if (!value) return ''
  if (/^data:image\/(?:png|jpeg|webp|gif|svg\+xml);/i.test(value)) return value
  if (/^(?:http:\/\/asset\.localhost|asset:\/\/)/i.test(value)) return value
  try {
    const url = new URL(value, window.location.href)
    return ['http:', 'https:'].includes(url.protocol) ? url.href : ''
  } catch {
    return ''
  }
}

function applyBackground(): void {
  const html = document.documentElement
  html.dataset.backgroundMode = backgroundMode.value
  const safeUrl = backgroundMode.value === 'image' ? sanitizeBackgroundImage(backgroundImage.value) : ''
  html.style.setProperty('--app-background-image', safeUrl ? `url(${JSON.stringify(safeUrl)})` : 'none')
  html.style.setProperty('--app-background-opacity', String(Math.min(0.8, Math.max(0.05, backgroundOpacity.value))))
  const clarity = Math.min(0.8, Math.max(0.05, backgroundOpacity.value))
  html.style.setProperty('--wallpaper-blur', `${(0.8 - clarity) * 4}px`)
  html.dataset.translucent = safeUrl ? '1' : '0'
}

function applyAppearance(): void {
  const html = document.documentElement
  html.style.setProperty('--accent-hue', String(Math.min(360, Math.max(0, accentHue.value))))
  html.style.setProperty('--ui-solidity', String(clampSolidity(uiSolidity.value)))
  html.style.setProperty('--ui-popup-solidity', String(clampSolidity(popupSolidity.value)))
  // 字号缩放：旋钮是 myui 的 --fs-scale（v1.2.0 起七级阶梯都乘它，见 tokens.scss）。
  // 写在 html 内联样式上：内联优先级高于任何选择器，能压过 myui 在
  // `:root, html.dark` 的声明——若只写在 tokens.scss 的 :root 里，深色模式下会被
  // myui 的声明覆盖，滑杆在深色主题里静默失效（升级 v1.2.0 时踩到过）。
  html.style.setProperty('--fs-scale', String(clampFontScale(uiFontScale.value)))
}

/**
 * 界面动效总开关。关掉时挂 html.motion-off，由 utilities.scss 一次性掐断
 * 全部动效与过渡——帧泵在 WebView2 上是「有或没有」的阶跃，逐个组件优化没有意义。
 * 与 html.window-hidden（挂到托盘时自动挂）并列，两者是独立的两道闸。
 */
function applyMotionPreference(enabled: boolean): void {
  document.documentElement.classList.toggle('motion-off', !enabled)
}

function applyMarketColorPreference(enabled: boolean): void {
  document.documentElement.setAttribute('data-cn-market-color', String(enabled))
}

const unregisterFontShortcuts: Array<() => void> = []

onMounted(() => {
  applyTheme(isDark.value)
  applyBackground()
  applyAppearance()
  applyMarketColorPreference(cnMarketColor.value)
  applyMotionPreference(motionEnabled.value)
  // 辅助窗口（悬浮球 / 桌宠）没有壳层与终端，不装全局快捷键
  if (!auxWindow) {
    const fontSize = useFontSizeShortcuts()
    installShortcuts(globalStore.shortcutBindings)
    unregisterFontShortcuts.push(registerShortcutHandler('fontIncrease', (event) => fontSize.step(1, event.target)))
    unregisterFontShortcuts.push(registerShortcutHandler('fontDecrease', (event) => fontSize.step(-1, event.target)))
    unregisterFontShortcuts.push(registerShortcutHandler('fontReset', (event) => fontSize.reset(event.target)))
  }
})

onBeforeUnmount(() => {
  unregisterFontShortcuts.forEach((off) => off())
  unregisterFontShortcuts.length = 0
})

watch(isDark, applyTheme)
watch([backgroundMode, backgroundImage, backgroundOpacity], applyBackground)
watch([accentHue, uiSolidity, popupSolidity, uiFontScale], applyAppearance)
watch(cnMarketColor, applyMarketColorPreference)
watch(motionEnabled, applyMotionPreference)
watch(
  [routeTitle, locale],
  () => {
    const suffix = t('app.title')
    document.title = routeTitle.value ? `${routeTitle.value} - ${suffix}` : suffix
  },
  { immediate: true },
)
</script>

<template>
  <!--
    Element Plus 的 locale 必须在生产壳层注入：日期选择器等 EP 组件从全局 config
    取月名与星期名（缺省英文），浮层虽 teleport 到 body，但 provide/inject 走组件
    实例树，所以在 App 根包一层就够。
  -->
  <el-config-provider :locale="elementPlusLocale">
    <router-view />
  </el-config-provider>
  <Teleport to="body">
    <div
      v-if="!auxWindow && backgroundMode === 'image' && safeWallpaperUrl"
      class="app-wallpaper"
      :style="{ backgroundImage: `url(${JSON.stringify(safeWallpaperUrl)})`, opacity: String(wallpaperOpacity) }"
      aria-hidden="true"
    />
  </Teleport>
  <MainWindowRuntime v-if="!auxWindow" />
  <!--
    窗口键挂在 App 根而不是壳层：主窗口没有原生标题栏，任何路由（包括不进壳层的
    403/404/500）都必须留着关窗口的入口，否则用户只能去托盘退出。
    辅助小窗自带装饰与自己的键，这里跳过。

    必须 Teleport 到 body：留在 #app 里会被 reset.scss 的 `#app > * { position: relative }`
    压住——ID 选择器特异性 (1,0,0) 高于组件 scoped 样式 (0,2,0)，position:fixed 会静默
    失效，窗口键掉进普通流排到 100dvh 壳层下面，要滚动到底才看得到。
  -->
  <Teleport to="body">
    <WindowControls v-if="!auxWindow" />
  </Teleport>
</template>
