<script setup lang="ts">
/**
 * 自绘窗口按钮：缩小 / 最大化-还原 / 关闭。
 *
 * 主窗口关掉了原生装饰（tauri.conf.json 的 `decorations: false`），整行标题栏消失，
 * 三个键改由本组件画在窗口右上角（App.vue 挂载，任意路由都在，辅助小窗跳过）。
 * 顶排本身是 Tauri 的拖拽区（`data-tauri-drag-region`），空白处拖动、双击最大化
 * 都由 Tauri 内置脚本处理，这里只管按钮。
 *
 * 三枚钮自 myui v0.31.0 起改用库组件 `MyWindowControls`：图标（Minimize 取 EP 的
 * Minus、Maximize/Restore/Pushpin 为库内自绘）、hover/active 观感、聚焦环、可访问名
 * 由库统一维护。**库不碰窗口系统**（只 emit），窗口操作仍由本层接 `@/api/omp/app-window`。
 *
 * 本层保留的三件事，都是库不该管的：
 * 1. 定位与高度——position:fixed 贴窗口右上，高度对齐 `--chrome-top-height`；
 * 2. 两根分隔线——宽度已计入 `--window-controls-width` 让位 token（每根 1px + 两侧
 *    各 6px = 13px，两根 26px），删掉会让顶排最右的操作按钮被窗口键压住；
 * 3. 命中区尺寸覆盖——库默认 46×32，本项目顶排统一 44px 高（`--window-control-width`
 *    与 `--chrome-top-height`），用 :deep 拉齐，否则三键比同排其它元素矮一截。
 *
 * 定位与高度都由本组件自己的样式负责：宿主只管挂不挂。曾试过让 App.vue 传 class
 * 再用它的 scoped 样式定位，实测父组件的 scope 标记不会落到子组件根元素上，
 * position:fixed 直接失效、按钮掉进普通流排到 100dvh 壳层下面（要滚动才看得到）。
 */
import { computed, onBeforeUnmount, onMounted, shallowRef } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { isTauriRuntime } from '@/api/omp/bridge'
import { MyWindowControls } from '@/components/MyUI'
import {
  closeWindow,
  minimizeWindow,
  toggleMaximizeWindow,
  watchWindowMaximized,
} from '@/api/omp/app-window'

defineOptions({ name: 'WindowControls' })

const { t } = useLocale()

/** 浏览器预览没有窗口可言，整组按钮不渲染（而不是渲染成点了没反应的死键） */
const available = isTauriRuntime()
const maximized = shallowRef(false)
let stopWatching: (() => void) | null = null

/** 三钮可访问名走本项目 i18n（库内词条是英文兜底） */
const labels = computed(() => ({
  minimize: t('omp.windowMinimize'),
  maximize: t('omp.windowMaximize'),
  restore: t('omp.windowRestore'),
  close: t('omp.windowClose'),
}))

async function onToggleMaximize(): Promise<void> {
  const next = await toggleMaximizeWindow()
  if (next !== null) maximized.value = next
}

onMounted(async () => {
  if (!available) return
  stopWatching = await watchWindowMaximized((value) => {
    maximized.value = value
  })
})

onBeforeUnmount(() => {
  stopWatching?.()
  stopWatching = null
})
</script>

<template>
  <div v-if="available" class="win-controls">
    <!-- 与左侧工具区之间的分隔（纯装饰，宽度已计入 --window-controls-width） -->
    <span class="win-divider" aria-hidden="true" />
    <span class="win-divider" aria-hidden="true" />

    <MyWindowControls
      :maximized="maximized"
      :labels="labels"
      @minimize="minimizeWindow"
      @toggle-maximize="onToggleMaximize"
      @close="closeWindow"
    />
  </div>
</template>

<style scoped lang="scss">
.win-controls {
  position: fixed;
  top: 0;
  right: 0;
  z-index: 1500;
  display: flex;
  align-items: stretch;
  /* 与顶排同高：侧栏工具行 / 项目栏 / 设置顶栏都按这个 token 对齐 */
  height: var(--chrome-top-height);
}

.win-divider {
  align-self: center;
  flex-shrink: 0;
  width: 1px;
  height: 18px;
  margin: 0 6px;
  background: var(--border-base);
}

/*
  库默认命中区 46×32 是通用桌面惯例；本项目顶排是 44px 通高，
  故把盒子拉齐到 --window-control-width × --chrome-top-height。
  :deep 是必需的——按钮在 MyWindowControls 内部（v0.29.0 起根恒为 div，选择器按类名走）。
*/
.win-controls :deep(.my-window-controls__btn) {
  width: var(--window-control-width);
  height: 100%;
  /* 标题栏按钮跟系统一致用箭头，不是手型——这里不是网页链接 */
  cursor: default;
}
</style>
