<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch, inject, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { storeToRefs } from 'pinia'
import { useTabsStore, type TabItem } from '@/stores/modules/tabs'
import { useKeepAliveStore } from '@/stores/modules/keepAlive'
import { useAuthStore } from '@/stores/modules/auth'
import { HOME_URL } from '@/config'
import { PAGE_REFRESH_KEY } from '@/composables/usePageRefresh'
import { useLocale } from '@/composables/useLocale'
import { getMenuI18nKey } from '@/languages/menu'
import { Close } from '@element-plus/icons-vue'
import TabsActions from './components/TabsActions.vue'

defineOptions({ name: 'TabsBar' })

const route = useRoute()
const router = useRouter()
const tabsStore = useTabsStore()
const keepAliveStore = useKeepAliveStore()
const authStore = useAuthStore()
const { t } = useLocale()

function tabTitle(item: { path: string; meta: { title: string } }) {
  const key = getMenuI18nKey(item.path)
  return key ? t(key) : item.meta.title
}

const { tabsMenuList, tabsMenuValue } = storeToRefs(tabsStore)

const refreshCurrentPage = inject(PAGE_REFRESH_KEY, null)
async function refreshCurrent() {
  await refreshCurrentPage?.()
}

// 初始化固定标签
onMounted(() => {
  const affixTabs = authStore.flatMenuListGet.filter(
    (item) => item.meta.isAffix && !item.meta.isHide,
  )
  tabsStore.setTabsMenuValue(route.path)
  affixTabs.forEach((tab) => tabsStore.addTabs(tab as unknown as TabItem))
  addTab()
})

function addTab() {
  const { name, path, meta } = route
  if (name === 'login' || name === '403' || name === '404' || name === '500') return
  tabsStore.addTabs({ path, name: name as string, meta: meta as unknown as TabItem['meta'] })
}

watch(route, () => {
  addTab()
  tabsStore.setTabsMenuValue(route.path)
})

function handleClick(path: string) {
  router.push(path)
}

/**
 * ★ Keep-Alive 三件套之二：关闭标签时联动清缓存
 */
function removeTab(path: string) {
  const removedName = tabsStore.removeTabs(path)
  if (removedName) {
    keepAliveStore.removeKeepAliveName(removedName)
  }
  // 如果关的是当前激活的，跳到最后一个
  if (tabsMenuValue.value === path) {
    const last = tabsStore.tabsMenuList[tabsStore.tabsMenuList.length - 1]
    router.push(last ? last.path : HOME_URL)
  }
}

function handleClose(path: string, e: Event) {
  e.stopPropagation()
  removeTab(path)
}

function isActive(path: string) {
  return tabsMenuValue.value === path
}

// ── 右键菜单（刷新/关闭当前/关闭左侧/右侧/其他） ─────────────────────────────
const ctx = ref<{ visible: boolean; x: number; y: number; path: string }>({ visible: false, x: 0, y: 0, path: '' })

/** 当前右键的标签是否可关闭（非 affix） */
const ctxClosable = computed(() => {
  const tab = tabsMenuList.value.find((t) => t.path === ctx.value.path)
  return !!tab && !tab.meta.isAffix
})

async function openCtxMenu(path: string, event: MouseEvent) {
  event.preventDefault()
  const menuWidth = 148
  const menuHeight = 190
  ctx.value = {
    visible: true,
    x: Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8)),
    y: Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8)),
    path,
  }
  await nextTick()
  document.querySelector<HTMLButtonElement>('.tab-ctx-menu .ctx-item:not(:disabled)')?.focus()
}

function onTabKeydown(index: number, event: KeyboardEvent) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  const last = tabsMenuList.value.length - 1
  const nextIndex = event.key === 'Home'
    ? 0
    : event.key === 'End'
      ? last
      : event.key === 'ArrowRight'
        ? (index + 1) % tabsMenuList.value.length
        : (index - 1 + tabsMenuList.value.length) % tabsMenuList.value.length
  const target = tabsMenuList.value[nextIndex]
  if (target) handleClick(target.path)
}

function closeCtxMenu() {
  ctx.value.visible = false
}

/** 关闭指定 path 一侧（side: 'left' | 'right'）的非 affix 标签 */
function closeSide(side: 'left' | 'right') {
  const idx = tabsMenuList.value.findIndex((t) => t.path === ctx.value.path)
  if (idx < 0) return
  const targets = tabsMenuList.value
    .filter((t, i) => (side === 'left' ? i < idx : i > idx) && !t.meta.isAffix)
    .map((t) => t.path)
  targets.forEach(removeTab)
}

function closeOthers() {
  const removedNames = tabsStore.closeMultipleTab(ctx.value.path)
  removedNames.forEach((name) => keepAliveStore.removeKeepAliveName(name))
}

function onCtxCommand(cmd: string) {
  const currentPath = ctx.value.path
  if (cmd === 'refresh' && tabsMenuValue.value === currentPath) {
    void refreshCurrent()
  } else if (cmd === 'closeCurrent' && ctxClosable.value) {
    removeTab(currentPath)
  } else if (cmd === 'left') {
    closeSide('left')
  } else if (cmd === 'right') {
    closeSide('right')
  } else if (cmd === 'others') {
    closeOthers()
  }
  closeCtxMenu()
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && ctx.value.visible) closeCtxMenu()
}

if (typeof document !== 'undefined') {
  document.addEventListener('click', closeCtxMenu, true)
  document.addEventListener('keydown', onDocumentKeydown)
  onBeforeUnmount(() => {
    document.removeEventListener('click', closeCtxMenu, true)
    document.removeEventListener('keydown', onDocumentKeydown)
  })
}
</script>

<template>
  <div class="tabsbar">
    <div class="tabs-scroll">
      <div class="tabs-list" role="tablist" :aria-label="t('tabs.actions')">
        <div
          v-for="(item, index) in tabsMenuList"
          :key="item.path"
          class="tab-item"
          :class="{ active: isActive(item.path) }"
          role="tab"
          :aria-selected="isActive(item.path)"
          :tabindex="isActive(item.path) ? 0 : -1"
          @click="handleClick(item.path)"
          @keydown.enter.prevent="handleClick(item.path)"
          @keydown.space.prevent="handleClick(item.path)"
          @keydown="onTabKeydown(index, $event)"
          @contextmenu="openCtxMenu(item.path, $event)"
        >
          <span class="tab-title">{{ tabTitle(item) }}</span>
          <button
            v-if="!item.meta.isAffix"
            type="button"
            class="tab-close"
            :aria-label="t('tabs.closeSuffix', { title: tabTitle(item) })"
            @click="handleClose(item.path, $event)"
          >
            <el-icon aria-hidden="true"><Close /></el-icon>
          </button>
        </div>
      </div>
    </div>
    <TabsActions />

    <!-- 右键菜单 -->
    <Teleport to="body">
      <div
        v-if="ctx.visible"
        class="tab-ctx-menu glass-panel"
        :style="{ left: `${ctx.x}px`, top: `${ctx.y}px` }"
        role="menu"
:aria-label="t('tabs.actions')"
        @contextmenu.prevent
      >
        <button class="ctx-item" role="menuitem" @click="onCtxCommand('refresh')">{{ t('tabs.refresh') }}</button>
        <button class="ctx-item" role="menuitem" :disabled="!ctxClosable" @click="onCtxCommand('closeCurrent')">{{ t('tabs.closeCurrent') }}</button>
        <button class="ctx-item" role="menuitem" @click="onCtxCommand('left')">{{ t('tabs.closeLeft') }}</button>
        <button class="ctx-item" role="menuitem" @click="onCtxCommand('right')">{{ t('tabs.closeRight') }}</button>
        <button class="ctx-item" role="menuitem" @click="onCtxCommand('others')">{{ t('tabs.closeOthers') }}</button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped lang="scss">
.tabsbar {
  display: flex;
  align-items: center;
  height: $tabsbar-height;
  background: var(--glass-bg);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  border-bottom: 1px solid var(--glass-border);
  box-shadow: var(--glass-highlight);
  padding: 0 $space-3;
  gap: $space-2;
  // sticky：钉在顶栏下方，内容滚动时从背后穿过 → 玻璃 blur 生效
  position: sticky;
  top: $topbar-height;
  z-index: 19;
}

// 右键菜单（teleport 到 body）
.tab-ctx-menu {
  position: fixed;
  z-index: 3000;
  min-width: 132px;
  padding: $space-1;
  display: flex;
  flex-direction: column;
  /* 浮层：跟随「弹窗不透明度」；scoped 选择器特异性高于 .glass-panel，可覆盖其底色 */
  background: var(--glass-bg-popup);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));

  .ctx-item {
    border: none;
    background: transparent;
    color: var(--text-secondary);
    font-size: $fs-sm;
    text-align: left;
    padding: $space-1 $space-3;
    border-radius: $radius-sm;
    cursor: pointer;
    transition: all $duration-fast $ease-out;

    &:hover:not(:disabled) {
      background: var(--accent-subtle);
      color: var(--accent);
    }
    &:disabled {
      color: var(--text-disabled);
      cursor: not-allowed;
    }
  }
}

.tabs-scroll {
  flex: 1;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;

  &::-webkit-scrollbar {
    display: none;
  }
}

.tabs-list {
  display: flex;
  align-items: center;
  gap: $space-1;
  height: 100%;
}

.tab-item {
  display: flex;
  align-items: center;
  gap: $space-1;
  height: 28px;
  padding: 0 $space-3;
  background: transparent;
  border: 1px solid transparent;
  border-radius: $radius-sm;
  color: var(--text-secondary);
  font-size: $fs-sm;
  cursor: pointer;
  white-space: nowrap;
  transition: all $duration-fast $ease-out;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  &.active {
    background: var(--accent-subtle);
    color: var(--accent);
    border-color: oklch(0.72 0.15 180 / 0.3);
    font-weight: 500;
    box-shadow: 0 0 12px oklch(0.72 0.15 180 / 0.15);
  }

  .tab-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    margin: -4px -6px -4px 0;
    padding: 0;
    border: 0;
    border-radius: $radius-full;
    background: transparent;
    color: inherit;
    cursor: pointer;
    transition: all $duration-fast $ease-out;

    &:hover {
      background: var(--danger);
      color: var(--accent-fg);
    }

    &:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }
  }
}
</style>
