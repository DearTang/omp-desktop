<script setup lang="ts">
import { computed, inject } from 'vue'
import { useRouter } from 'vue-router'
import { storeToRefs } from 'pinia'
import { useTabsStore } from '@/stores/modules/tabs'
import { useKeepAliveStore } from '@/stores/modules/keepAlive'
import { MyDropdown, MyIcon } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import { HOME_URL } from '@/config'
import { PAGE_REFRESH_KEY } from '@/composables/usePageRefresh'
import { useLocale } from '@/composables/useLocale'

defineOptions({ name: 'TabsActions' })

const router = useRouter()
const tabsStore = useTabsStore()
const keepAliveStore = useKeepAliveStore()
const { t } = useLocale()
const { tabsMenuValue } = storeToRefs(tabsStore)

const refreshCurrentPage = inject(PAGE_REFRESH_KEY, null)
async function refreshCurrent() {
  await refreshCurrentPage?.()
}

/** 当前标签是否可关闭 */
function currentClosable() {
  const tab = tabsStore.tabsMenuList.find((t) => t.path === tabsMenuValue.value)
  return !!tab && !tab.meta.isAffix
}

function closeCurrent() {
  if (!currentClosable()) return
  const removedName = tabsStore.removeTabs(tabsMenuValue.value)
  if (removedName) keepAliveStore.removeKeepAliveName(removedName)
  const last = tabsStore.tabsMenuList[tabsStore.tabsMenuList.length - 1]
  router.push(last ? last.path : HOME_URL)
}

/** 关闭其他：保留当前，清掉其余（含 keepAlive 缓存） */
function closeOthers() {
  const removedNames = tabsStore.closeMultipleTab(tabsMenuValue.value)
  removedNames.forEach((name) => keepAliveStore.removeKeepAliveName(name))
}

/** 关闭全部：清空所有（含 keepAlive 缓存），跳回首页 */
function closeAll() {
  const removedNames = tabsStore.closeMultipleTab()
  removedNames.forEach((name) => keepAliveStore.removeKeepAliveName(name))
  router.push(HOME_URL)
}

const menuItems = computed<MyDropdownItem[]>(() => [
  { command: 'refresh', label: t('tabs.refresh') },
  { command: 'current', label: t('tabs.closeCurrent'), disabled: !currentClosable() },
  { command: 'others', label: t('tabs.closeOthers'), divided: true },
  { command: 'all', label: t('tabs.closeAll') },
])

function handleCommand(item: MyDropdownItem) {
  const cmd = item.command as string
  if (cmd === 'refresh') void refreshCurrent()
  else if (cmd === 'current') closeCurrent()
  else if (cmd === 'others') closeOthers()
  else if (cmd === 'all') closeAll()
}
</script>

<template>
  <MyDropdown :items="menuItems" @command="handleCommand">
    <button class="actions-btn" :aria-label="t('tabs.actions')">
      <MyIcon name="More" :size="16" />
    </button>
  </MyDropdown>
</template>

<style scoped lang="scss">
.actions-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  border: none;
  background: transparent;
  color: var(--text-tertiary);
  border-radius: $radius-sm;
  cursor: pointer;
  transition: all $duration-fast $ease-out;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }
}
</style>
