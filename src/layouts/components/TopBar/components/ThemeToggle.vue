<script setup lang="ts">
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { useGlobalStore } from '@/stores/modules/global'
import { useLocale } from '@/composables/useLocale'
import { MyIconButton } from '@/components/MyUI'

const globalStore = useGlobalStore()
const { t } = useLocale()
const { isDark } = storeToRefs(globalStore)

/** 名称描述「点了会怎样」，与被按下的状态无关 */
const label = computed(() => (isDark.value ? t('nav.switchDark') : t('nav.switchLight')))

function toggle() {
  globalStore.setGlobalState('isDark', !isDark.value)
}
</script>

<template>
  <!--
    明暗切换是 toggle button，本可用 aria-pressed 表达能力。词条「切换到浅色」描述的是
    动作（点击后发生什么），不是当前状态，故不传 active —— 否则读屏用户会听到
    「切换到浅色，已按下」。图标（Sunny/Moon）与名称共同表达当前模式。
  -->
  <MyIconButton
    :label="label"
    :name="isDark ? 'Sunny' : 'Moon'"
    @click="toggle"
  />
</template>
