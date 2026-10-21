<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { storeToRefs } from 'pinia'
import { useAuthStore } from '@/stores/modules/auth'
import { useGlobalStore } from '@/stores/modules/global'
import { openExternalUrl } from '@/utils/external-url'
import { useLocale } from '@/composables/useLocale'
import { getMenuI18nKey } from '@/languages/menu'
import { ArrowRight } from '@element-plus/icons-vue'

const route = useRoute()
const router = useRouter()
const authStore = useAuthStore()
const globalStore = useGlobalStore()
const { t } = useLocale()
const { breadcrumb } = storeToRefs(globalStore)

const breadcrumbList = computed(() => {
  const map = authStore.breadcrumbListGet
  return map.get((route.meta.activeMenu as string) || route.path) || []
})

function menuTitle(item: Menu.MenuOptions) {
  const key = getMenuI18nKey(item.path)
  return key ? t(key) : item.meta.title
}

function onClick(item: Menu.MenuOptions, isLast: boolean) {
  if (isLast) return
  if (item.meta.isLink) {
    openExternalUrl(item.meta.isLink)
    return
  }
  router.push(item.path)
}
</script>

<template>
  <nav v-if="breadcrumb && breadcrumbList.length" class="breadcrumb" :aria-label="t('nav.breadcrumb')">
    <template v-for="(item, i) in breadcrumbList" :key="item.path">
      <button
        v-if="i < breadcrumbList.length - 1"
        type="button"
        class="crumb"
        @click="onClick(item, false)"
      >
        {{ menuTitle(item) }}
      </button>
      <span v-else class="crumb active" aria-current="page">{{ menuTitle(item) }}</span>
      <el-icon v-if="i < breadcrumbList.length - 1" class="sep"><ArrowRight /></el-icon>
    </template>
  </nav>
</template>

<style scoped lang="scss">
.breadcrumb {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-md;
}

.crumb {
  color: var(--text-secondary);
  cursor: pointer;
  transition: color $duration-fast $ease-out;

  &:hover:not(.active) {
    color: var(--text-primary);
  }

  &.active {
    color: var(--text-primary);
    font-weight: 500;
    cursor: default;
  }
}

.sep {
  color: var(--text-tertiary);
  font-size: $fs-xs;
}
</style>
