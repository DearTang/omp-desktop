<script setup lang="ts">
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import { storeToRefs } from 'pinia'
import { useAuthStore } from '@/stores/modules/auth'
import { confirmDialog, MyAvatar, MyDropdown, MyIcon } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'

const router = useRouter()
const { t } = useLocale()
const authStore = useAuthStore()
const { username, avatarUrl, is_admin } = storeToRefs(authStore)

const menuItems = computed<MyDropdownItem[]>(() => [
  // 无 command 的纯展示行：当前角色
  { label: is_admin.value ? t('nav.admin') : t('nav.user') },
  { command: 'docs', label: t('nav.docs'), divided: true },
  { command: 'logout', label: t('nav.signOut') },
])

async function handleCommand(item: MyDropdownItem) {
  const cmd = item.command as string
  if (cmd === 'docs') {
    router.push('/showcase/foundations')
  } else if (cmd === 'logout') {
    const ok = await confirmDialog({
      title: t('nav.signOut'),
      message: t('nav.confirmSignOut'),
      type: 'warning',
      confirmButtonText: t('nav.signOut'),
      cancelButtonText: t('common.cancel'),
    })
    if (ok) {
      await authStore.logout()
      router.push('/login')
    }
  }
}
</script>

<template>
  <MyDropdown :items="menuItems" @command="handleCommand">
    <button class="user-btn">
      <MyAvatar :src="avatarUrl" :name="username" :size="28" alt="" />
      <span class="username">{{ username }}</span>
      <MyIcon name="ChevronDown" :size="12" class="caret" />
    </button>
    <template #item="{ item }">
      <span v-if="item.command === undefined" class="role-tag">{{ item.label }}</span>
      <template v-else>{{ item.label }}</template>
    </template>
  </MyDropdown>
</template>

<style scoped lang="scss">
.user-btn {
  display: flex;
  align-items: center;
  gap: $space-2;
  height: 36px;
  padding: 0 $space-2 0 $space-1;
  border: none;
  background: transparent;
  color: var(--text-primary);
  border-radius: $radius-md;
  cursor: pointer;
  transition: all $duration-fast $ease-out;

  &:hover {
    background: var(--bg-elevated);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
}

.username {
  font-size: $fs-sm;
  max-width: 100px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.caret {
  color: var(--text-tertiary);
}

.role-tag {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

@media (max-width: 479.98px) {
  .user-btn {
    width: 32px;
    height: 32px;
    padding: 2px;
    justify-content: center;
  }

  .username,
  .caret {
    display: none;
  }
}
</style>
