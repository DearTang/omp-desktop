<script setup lang="ts">
import { ref, provide, nextTick } from 'vue'
import { storeToRefs } from 'pinia'
import { useRoute } from 'vue-router'
import { useKeepAliveStore } from '@/stores/modules/keepAlive'
import { PAGE_REFRESH_KEY } from '@/composables/usePageRefresh'
import { remountCurrentPage } from './page-refresh'

// 缓存视图数上限：工作台/设置等整页组件连 DOM 一起驻留内存，10 份偏多；
// 5 份足够常用页往返不掉状态（超出按 LRU 淘汰最久未访问的）。
const KEEP_ALIVE_MAX = 5
const route = useRoute()
const keepAliveStore = useKeepAliveStore()
const { keepAliveName } = storeToRefs(keepAliveStore)
const isRouterShow = ref(true)

async function refreshCurrentPage() {
  await remountCurrentPage({
    routeName: typeof route.name === 'string' ? route.name : '',
    cachedNames: keepAliveName.value,
    removeCache: keepAliveStore.removeKeepAliveName,
    restoreCache: keepAliveStore.addKeepAliveName,
    setVisible: (visible) => { isRouterShow.value = visible },
    tick: nextTick,
  })
}

provide(PAGE_REFRESH_KEY, refreshCurrentPage)
</script>

<template>
  <router-view v-slot="{ Component, route: currentRoute }">
    <transition name="route-fade" mode="out-in">
      <keep-alive :include="keepAliveName" :max="KEEP_ALIVE_MAX">
        <component
          :is="Component"
          v-if="isRouterShow"
          :key="(currentRoute.meta.cacheKey as string | undefined) ?? currentRoute.path"
        />
      </keep-alive>
    </transition>
  </router-view>
</template>
