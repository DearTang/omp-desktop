<script setup lang="ts">
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { useGlobalStore } from '@/stores/modules/global'
import { useLocale } from '@/composables/useLocale'
import { MyIconButton } from '@/components/MyUI'

const globalStore = useGlobalStore()
const { t } = useLocale()
const { isCollapse, isMobile, isDrawerOpen } = storeToRefs(globalStore)

/** 折叠态驱动图标与名称：展开/收起是同一个键的两个状态 */
const collapsed = computed(() => (isMobile.value ? !isDrawerOpen.value : isCollapse.value))

const label = computed(() => {
  if (isMobile.value) return isDrawerOpen.value ? t('nav.closeMenu') : t('nav.openMenu')
  return isCollapse.value ? t('nav.expand') : t('nav.collapse')
})

function toggle() {
  if (isMobile.value) {
    globalStore.setGlobalState('isDrawerOpen', !globalStore.isDrawerOpen)
  } else {
    globalStore.setGlobalState('isCollapse', !isCollapse.value)
  }
}
</script>

<template>
  <!--
    本键是「展开/折叠」开关，语义由 aria-expanded 承担（外加 aria-controls 指向侧栏）。
    因此不传 active：MyIconButton 只在显式收到 active 时才输出 aria-pressed，
    两者并存会让 AT 同时报出「未按下」与「已展开」两个矛盾状态。
  -->
  <MyIconButton
    :label="label"
    :name="collapsed ? 'PanelLeftOpen' : 'PanelLeftClose'"
    aria-controls="myui-app-sidebar"
    :aria-expanded="isMobile ? isDrawerOpen : !isCollapse"
    @click="toggle"
  />
</template>
