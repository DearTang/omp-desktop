<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/modules/auth'
import { MyIcon, MyIconButton } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { getMenuI18nKey } from '@/languages/menu'

defineOptions({ name: 'SearchMenu' })

const router = useRouter()
const authStore = useAuthStore()
const { t } = useLocale()

function menuTitle(item: Menu.MenuOptions) {
  const key = getMenuI18nKey(item.path)
  return key ? t(key) : item.meta.title
}

const visible = ref(false)
const keyword = ref('')
const activeIndex = ref(0)
const inputRef = ref<HTMLInputElement>()

const flatMenus = computed(() => authStore.flatMenuListGet.filter((m) => !m.meta.isHide))

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return flatMenus.value.slice(0, 8)
  return flatMenus.value
    .filter((m) => menuTitle(m).toLowerCase().includes(kw))
    .slice(0, 10)
})

function openSearch() {
  visible.value = true
  void nextTick(() => inputRef.value?.focus())
}

watch(filtered, (items) => {
  if (!items.length) activeIndex.value = 0
  else activeIndex.value = Math.min(activeIndex.value, items.length - 1)
})

function go(path: string) {
  router.push(path)
  visible.value = false
  keyword.value = ''
  activeIndex.value = 0
}

/** 键盘交互：↑/↓ 选择，Enter 跳转，Esc 关闭 */
function onInputKeydown(e: KeyboardEvent) {
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (filtered.value.length) activeIndex.value = (activeIndex.value + 1) % filtered.value.length
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    if (filtered.value.length) activeIndex.value = (activeIndex.value - 1 + filtered.value.length) % filtered.value.length
  } else if (e.key === 'Enter') {
    e.preventDefault()
    const item = filtered.value[activeIndex.value]
    if (item) go(item.path)
  } else if (e.key === 'Escape') {
    visible.value = false
  }
}

// Ctrl/Cmd+K 快捷打开；卸载时移除全局监听
function onGlobalKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
    e.preventDefault()
    openSearch()
  }
}
onMounted(() => window.addEventListener('keydown', onGlobalKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onGlobalKeydown))
</script>

<template>
  <MyIconButton name="Search" :label="`${t('nav.searchMenu')} (Ctrl+K)`" @click="openSearch" />

  <el-dialog v-model="visible" width="min(480px, calc(100vw - 24px))" :show-close="false" append-to-body class="search-dialog">
    <div class="search-input-wrap">
      <MyIcon name="Search" class="search-icon" decorative />
      <input
        ref="inputRef"
        v-model="keyword"
        class="search-input"
        :placeholder="t('nav.searchPlaceholder')"
        role="combobox"
        :aria-label="t('nav.searchMenu')"
        aria-controls="myui-search-results"
        aria-autocomplete="list"
        :aria-expanded="visible"
        :aria-activedescendant="filtered[activeIndex] ? `myui-search-result-${activeIndex}` : undefined"
        @keydown="onInputKeydown"
      />
    </div>
    <div id="myui-search-results" class="search-results" role="listbox" :aria-label="t('nav.searchMenu')">
      <div v-if="filtered.length === 0" class="empty">{{ t('nav.noMatches') }}</div>
      <button
        v-for="(item, i) in filtered"
        :id="`myui-search-result-${i}`"
        :key="item.path"
        class="result-item"
        role="option"
        :aria-selected="i === activeIndex"
        :class="{ 'is-active': i === activeIndex }"
        @mouseenter="activeIndex = i"
        @click="go(item.path)"
      >
        <MyIcon v-if="item.meta.icon" :name="item.meta.icon" class="result-icon" decorative />
        <span class="result-title">{{ menuTitle(item) }}</span>
        <span class="result-path num">{{ item.path }}</span>
      </button>
    </div>
  </el-dialog>
</template>

<style scoped lang="scss">
:deep(.search-dialog) {
  .el-dialog__header {
    display: none;
  }
  .el-dialog__body {
    padding: 0;
  }
}

.search-input-wrap {
  display: flex;
  align-items: center;
  gap: $space-3;
  padding: $space-4 $space-5;
  border-bottom: 1px solid var(--border-base);

  .search-icon {
    color: var(--text-tertiary);
    font-size: $fs-lg;
  }

  .search-input {
    flex: 1;
    border: none;
    background: transparent;
    color: var(--text-primary);
    font-size: $fs-md;
    outline: none;

    &:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 4px;
      border-radius: $radius-sm;
    }

    &::placeholder {
      color: var(--text-tertiary);
    }
  }
}

.search-results {
  max-height: 320px;
  overflow-y: auto;
  padding: $space-2;
}

.result-item {
  display: flex;
  align-items: center;
  gap: $space-3;
  width: 100%;
  padding: $space-2 $space-3;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-md;
  border-radius: $radius-sm;
  cursor: pointer;
  transition: all $duration-fast $ease-out;

  .result-icon {
    font-size: $fs-md;
    color: var(--text-tertiary);
  }

  .result-title {
    flex: 1;
    text-align: left;
  }

  .result-path {
    font-size: $fs-xs;
    color: var(--text-disabled);
  }

  &:hover,
  &.is-active {
    background: var(--accent-subtle);
    color: var(--accent);
    .result-icon {
      color: var(--accent);
    }
  }
}

.empty {
  padding: $space-6;
  text-align: center;
  color: var(--text-tertiary);
  font-size: $fs-sm;
}
</style>
