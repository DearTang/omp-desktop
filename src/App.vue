<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import { storeToRefs } from 'pinia'
import { useGlobalStore } from '@/stores/modules/global'
import { isAuxWindow, isTauriRuntime } from '@/api/omp/bridge'
import { clampFontScale, clampSolidity, clampWindowFrost, normalizeWindowMaterial } from '@/utils/appearance'
import { useLocale } from '@/composables/useLocale'
import { installWindowVisibility } from '@/composables/useWindowVisible'
import { installPointerFocusGuard } from '@/composables/usePointerFocusGuard'
import { installShortcuts, registerShortcutHandler } from '@/composables/useShortcuts'
import { useFontSizeShortcuts } from '@/composables/useFontSizeShortcuts'
import { getMenuI18nKey } from '@/languages/menu'
import { setOverlayLabels, toast } from '@/components/MyUI'
import { proseThemeById, proseThemeWithCustom, PROSE_THEME_SYSTEM, splitLegacyProseTheme } from '@/config/proseThemes'
import WindowControls from '@/components/WindowControls/index.vue'

const MainWindowRuntime = defineAsyncComponent(() => import('@/components/runtime/MainWindowRuntime.vue'))

const route = useRoute()
const globalStore = useGlobalStore()
const { t, locale, elementPlusLocale } = useLocale()

setOverlayLabels(() => ({ confirm: t('common.confirm'), cancel: t('common.cancel') }))

/** 辅助窗口必须在路由初始化前按 Tauri label 同步判定。 */
const auxWindow = isAuxWindow()
installWindowVisibility()
const uninstallPointerFocusGuard = installPointerFocusGuard()
document.documentElement.classList.toggle('aux-window', auxWindow)

const {
  isDark,
  backgroundMode,
  backgroundImage,
  backgroundOpacity,
  accentHue,
  uiSolidity,
  popupSolidity,
  windowMaterial,
  windowFrost,
  uiFontScale,
  cnMarketColor,
  motionEnabled,
  proseThemeDark,
  proseThemeLight,
  customProseThemes,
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

/**
 * 实际生效的窗口材质：辅助小窗、远程端和浏览器预览一律按不透明处理。
 * 透明类材质只属于 Windows 桌面主窗口，不能让共享前端在远程端挂上透明样式。
 */
const activeWindowMaterial = computed(() => {
  if (auxWindow || !isTauriRuntime()) return 'opaque' as const
  return normalizeWindowMaterial(windowMaterial.value)
})
const transparentWindow = computed(() => activeWindowMaterial.value !== 'opaque')

/**
 * 辅助小窗（悬浮球 / 悬浮面板 / 桌宠）固定暗色，不受主界面明暗影响。
 *
 * 它们是贴在桌面上的独立小窗，配色不可能靠「让桌面配合变亮」来保证可读性：
 * 亮色档的浅色卡片会在浅色壁纸上失去边界（`--glass-bg-strong` 亮色只有 0.88
 * 不透明），更直接的是悬浮球的球面是写死的深色渐变（见 float.css），而中心
 * 数字取 `--text-primary`——亮色档把它变成近黑，深字压深球基本不可见。
 * 透明窗口上又禁了 backdrop-filter，透出档只会让桌面内容糊上来。
 */
function applyTheme(dark: boolean): void {
  const html = document.documentElement
  const resolved = auxWindow ? true : dark
  html.classList.toggle('dark', resolved)
  html.classList.toggle('light', !resolved)
}

/**
 * 跟随系统明暗：系统偏好变化时把解析结果写进 isDark。
 * html class、正文主题、终端配色等都挂在 isDark 的 watch 上，
 * 所以这里只维护一个事实来源，不逐个组件再认一次系统。
 */
const systemDarkQuery = window.matchMedia('(prefers-color-scheme: dark)')
function syncSystemTheme(): void {
  if (!globalStore.followSystemTheme) return
  if (isDark.value !== systemDarkQuery.matches) globalStore.isDark = systemDarkQuery.matches
}
// 首帧前先校正：持久化的 isDark 是上次的解析值，系统可能已经换了
syncSystemTheme()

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
  // 辅助小窗没有壁纸层，但这个属性会把 --glass-bg-strong 换成透出档
  // （亮色 0.66 起、暗色 0.42 起）。透明 webview 上又禁了 backdrop-filter，
  // 结果只是让桌面内容原样透上来把卡片压薄——固定不透出。
  // 窗口透明/亚克力档同样不进透出档：页面已经透到桌面，壁纸层会和它打架。
  html.dataset.translucent = !auxWindow && !transparentWindow.value && safeUrl ? '1' : '0'
}

function applyAppearance(): void {
  const html = document.documentElement
  html.style.setProperty('--accent-hue', String(Math.min(360, Math.max(0, accentHue.value))))
  // 实心度对辅助小窗固定拉满：那两块滑杆是给「背后有应用壁纸/光晕」的主界面调的，
  // 小窗后面是任意桌面，越透越读不清。主题色相与字号仍跟随（不影响可读性）。
  html.style.setProperty('--ui-solidity', auxWindow ? '1' : String(clampSolidity(uiSolidity.value)))
  html.style.setProperty('--ui-popup-solidity', auxWindow ? '1' : String(clampSolidity(popupSolidity.value)))
  // 窗口材质与磨砂强度：data 属性决定透明模式 token 覆盖（CSS），
  // --window-frost 驱动透明模式下的表面遮盖浓度（不是系统模糊半径）。
  html.dataset.windowMaterial = activeWindowMaterial.value
  html.style.setProperty('--window-frost', String(clampWindowFrost(windowFrost.value)))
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

/**
 * 正文字体风格（内置 mweb-themes 一套，或用户自己写的一段 CSS）注入。
 *
 * 为什么走运行时 <style> 而不是构建期 @import：内置 31 套 CSS 合计约 225KB，
 * 静态引入会全部进入口 chunk；用户自定义的更是运行时才有的文本。按选中项
 * 动态取内容 + 写进常驻 <style>，只有真选中的那套才会被加载。
 * `<style>` 首次用时创建、之后常驻不复用（与桌宠 keyframes 注入同一写法）：
 * 切回 system 时把内容清空即可，比反复增删节点省事。
 *
 * 主题 CSS 由上游 postcss-prefix-selector 收敛到 `.markdown-body` 前缀下
 * （用户自定义的也照此约定，编辑器里给了模板），而应用把该类挂在
 * MessageMarkdown 的 `.message-prose` 上，所以注入的规则只作用于助手正文段，
 * 不污染侧栏、输入栏与壳层。
 *
 * 异步竞态：连续切换时会同时有多于一个加载在飞，晚到的那次不得覆盖更新的
 * 选择——用递增的代数把过期结果丢掉（与 MessageMarkdown 的 renderGeneration
 * 同一套路）。
 */
let proseThemeGeneration = 0

/**
 * 注入宿主：常驻 <head> 末尾，晚于组件 scoped 样式，主题规则因此能覆盖基线 */
function proseThemeHost(): HTMLStyleElement {
  let host = document.getElementById('prose-theme-style') as HTMLStyleElement | null
  if (!host) {
    host = document.createElement('style')
    host.id = 'prose-theme-style'
    document.head.appendChild(host)
  }
  return host
}

/**
 * 剥掉 `@charset "UTF-8";`——它出现在文件**开头注释之后**，已经不是合法的
 * `@charset`（规范要求它必须是样式表的第一字节），于是解析器把它当普通 at-rule，
 * 按「未知 at-rule 吃掉后面整块」处理，**紧跟其后的第一条规则被一并吞掉**。
 *
 * 实测 31 套内置主题里 27 套中招：被吞掉的正是根级 `.markdown-body { … }` 块
 * （承载整套主题的调色板），mweb-v-green 更惨——它整份 CSS 只剩 42 条规则，
 * 根块一丢主题就没有任何底色了。
 *
 * 资产是上游成品、标注「不要手改」，所以在注入前处理而不是改文件。
 */
function stripMisplacedCharset(css: string): string {
  return css.replace(/@charset\s+"[^"]*"\s*;/i, '')
}

/**
 * 按当前明暗应用正文字体风格。
 *
 * **主题与明暗不匹配时不着色**：内置 31 套各归属 light / dark（配置里的
 * `mode` 字段），深色套假定背景是深色、把正文设成浅色。此前不门控，
 * 用户在深色壳选了 Ayu Mirage、切到浅色壳后继续注入——浅色界面上
 * 助手输出全是白字，正是 2026-11-05 用户报的现象。
 *
 * 自定义主题不门控：它的明暗是用户自己标的，标错是他自己的选择
 * （设置里那行「清单按当前明暗主题过滤」只作用于内置，理由相同）。
 */
async function applyProseTheme(id: string): Promise<void> {
  const generation = ++proseThemeGeneration
  const host = proseThemeHost()
  if (id === PROSE_THEME_SYSTEM) {
    host.textContent = ''
    return
  }
  // 自定义优先：用户可能新建了与内置同 id 的条目（写入时已禁止，但历史数据
  // 不设防），此时以内置为准——所以先查内置表，查不到再查自定义。
  const theme = proseThemeById(id) ?? proseThemeWithCustom(id, customProseThemes.value)
  if (!theme) {
    // 持久化里留着已删除的主题 id：清空即可，不留半截样式
    host.textContent = ''
    return
  }
  // 明暗不匹配 → 不着色（内置主题才查；自定义的 mode 由用户自负）
  const builtin = proseThemeById(id)
  if (builtin && builtin.mode !== (isDark.value ? 'dark' : 'light')) {
    host.textContent = ''
    return
  }
  try {
    const mod = await theme.load()
    if (generation !== proseThemeGeneration) return
    // 内置走 `?raw` 导入拿到 CSS 文本，自定义的 load 直接返回 { default: css }，
    // 两条路在这里汇合。不走样式表副作用注入，也就不必从 document.styleSheets
    // 反查（dev 模式下 Vite 把 CSS 注入 <style> 且 href 为 null，按 href 匹配
    // 在开发环境静默失败）。
    host.textContent = stripMisplacedCharset(mod.default)
  } catch {
    // 单个主题加载失败不该让界面卡住：退回不着色，用户仍可换别的
    if (generation === proseThemeGeneration) host.textContent = ''
  }
}

/**
 * 当前明暗下生效的正文字体风格 id。
 *
 * 明暗各记一份（见 store 的 proseThemeDark / proseThemeLight），切换时
 * 自动用「那个模式下选过的」——暗色下选的深色套不会跟到亮色界面去。
 */
const currentProseTheme = computed(() => (isDark.value ? proseThemeDark.value : proseThemeLight.value))

/**
 * 旧版单值 `proseTheme` 的启动迁移。
 *
 * pinia 恢复持久化后 store 里已是新字段（默认 'system'），旧键还留在
 * localStorage。这里按主题自己的 mode 把它归位到 dark / light 两侧，
 * 然后删掉旧键——不删的话下次读配置还会看到一份没人用的值，
 * 且用户改回单值语义时（回退版本）会读到过期数据。
 *
 * 只在旧键存在时动：新配置没有这个键，直接跳过。
 */
function migrateLegacyProseTheme(): void {
  const KEY = 'myui-global'
  let raw: string | null = null
  try {
    raw = localStorage.getItem(KEY)
  } catch {
    return // 隐私模式 / 存储被禁：读不了就不迁，新字段用默认值
  }
  if (!raw) return
  let stored: Record<string, unknown>
  try {
    stored = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return
  }
  const legacy = stored.proseTheme
  if (typeof legacy !== 'string') return

  const split = splitLegacyProseTheme(legacy)
  globalStore.proseThemeDark = split.dark
  globalStore.proseThemeLight = split.light
  delete stored.proseTheme
  try {
    localStorage.setItem(KEY, JSON.stringify(stored))
  } catch {
    // 写不回就不删旧键：下次启动再迁一次，结果一样
  }
}

const unregisterFontShortcuts: Array<() => void> = []

let windowMaterialRequest = 0

/**
 * 把窗口材质同步给 Rust（仅桌面主窗口）。
 * 失败（非 Windows / 系统不支持）时回退不透明并提示，避免界面停在声明透明却实际不透明的状态。
 */
async function syncWindowMaterial(): Promise<void> {
  if (auxWindow || !isTauriRuntime()) return
  const mode = activeWindowMaterial.value
  const request = ++windowMaterialRequest
  try {
    const { setWindowMaterial } = await import('@/api/omp/commands')
    await setWindowMaterial(mode, isDark.value)
  } catch {
    if (request !== windowMaterialRequest) return
    if (mode !== 'opaque') {
      globalStore.windowMaterial = 'opaque'
      toast(t('settings.windowMaterialUnsupported'), { type: 'warning' })
    }
  }
}

/**
 * 启动自愈：旧版本把用户原图的 asset URL 直接存进 store，而 scope 不覆盖那些路径，
 * 每次启动都被 Rust 侧 403（用户看到「生效了、重启就失效」）。这里把 URL 解回
 * 本机路径后重新导入自管目录，让壁纸无需手动重选就能回来。
 *
 * 只处理 asset 协议的本地路径：http(s) 与 data: 是用户自己填的外链/内联图，
 * 与本 bug 无关，原样留着。失败（原图已删/被移）只提示，不清用户设置——
 * 清了反而连「换一张」的入口都找不到。
 */
async function healWallpaperOnStartup(): Promise<void> {
  // 只在主窗口跑：辅助窗口（悬浮球 / 桌宠 / 面板）被 window_guard 挡在
  // import_wallpaper 之外，且它们没有设置 UI，重选入口不在那里
  if (auxWindow) return
  if (backgroundMode.value !== 'image') return
  const raw = backgroundImage.value.trim()
  if (!raw || !/^https?:\/\/asset\.localhost\//i.test(raw)) return
  try {
    const { importWallpaper } = await import('@/api/omp/commands')
    const localPath = decodeURIComponent(new URL(raw).pathname.replace(/^\//, ''))
    const stored = await importWallpaper(localPath)
    const { convertFileSrc } = await import('@tauri-apps/api/core')
    globalStore.backgroundImage = convertFileSrc(stored)
  } catch {
    toast(t('settings.backgroundMigrateFailed'), { type: 'warning' })
  }
}

onMounted(() => {
  applyTheme(isDark.value)
  systemDarkQuery.addEventListener('change', syncSystemTheme)
  applyBackground()
  applyAppearance()
  applyMarketColorPreference(cnMarketColor.value)
  applyMotionPreference(motionEnabled.value)
  void syncWindowMaterial()
  // 旧单值配置归位到明暗两侧，然后才按当前明暗应用
  migrateLegacyProseTheme()
  void applyProseTheme(currentProseTheme.value)
  // 启动自愈：异步不阻塞首帧，导入完成后写回 store 即触发 applyBackground
  void healWallpaperOnStartup()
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
  systemDarkQuery.removeEventListener('change', syncSystemTheme)
  uninstallPointerFocusGuard()
  unregisterFontShortcuts.forEach((off) => off())
  unregisterFontShortcuts.length = 0
})

watch(isDark, applyTheme)
// 直接改 followSystemTheme（不经 setThemeMode）也要立刻对齐当前系统偏好
watch(() => globalStore.followSystemTheme, syncSystemTheme)
watch([backgroundMode, backgroundImage, backgroundOpacity, windowMaterial], applyBackground)
watch([accentHue, uiSolidity, popupSolidity, uiFontScale, windowMaterial, windowFrost], applyAppearance)
watch([windowMaterial, isDark], () => void syncWindowMaterial())
watch(cnMarketColor, applyMarketColorPreference)
watch(motionEnabled, applyMotionPreference)
watch(currentProseTheme, (id) => void applyProseTheme(id))
// 切明暗时重跑：选中的主题可能只属于另一组（亮色下选了浅色套，切到暗色
// 要换成暗色套才生效——不重跑就还留着浅色的配色）
watch(isDark, () => void applyProseTheme(currentProseTheme.value))
// 编辑当前正选中的那套自定义主题：立刻重注入，不用重新选一次
watch(
  customProseThemes,
  (themes) => {
    if (themes.some((theme) => theme.id === currentProseTheme.value)) {
      void applyProseTheme(currentProseTheme.value)
    }
  },
  { deep: true },
)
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
      v-if="!auxWindow && !transparentWindow && backgroundMode === 'image' && safeWallpaperUrl"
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
