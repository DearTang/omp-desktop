<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount } from 'vue'
import screenfull from 'screenfull'
import { useLocale } from '@/composables/useLocale'
import { MyIconButton } from '@/components/MyUI'

const { t } = useLocale()
const isFullscreen = ref(false)

const label = computed(() => (isFullscreen.value ? t('nav.fullscreenExit') : t('nav.fullscreenEnter')))

function toggle() {
  if (!screenfull.isEnabled) return
  // 全屏可能被浏览器策略拒绝（非用户手势 / 权限受限）：吞掉 rejection，避免未处理拒绝
  void screenfull.toggle().catch(() => undefined)
}

function onChange() {
  isFullscreen.value = screenfull.isFullscreen
}

onMounted(() => {
  if (screenfull.isEnabled) {
    screenfull.on('change', onChange)
  }
})
onBeforeUnmount(() => {
  if (screenfull.isEnabled) {
    screenfull.off('change', onChange)
  }
})
</script>

<template>
  <!-- 全屏是真 toggle：aria-pressed 表达「当前已在全屏」 -->
  <MyIconButton
    :label="label"
    :name="isFullscreen ? 'Aim' : 'FullScreen'"
    :active="isFullscreen"
    @click="toggle"
  />
</template>
