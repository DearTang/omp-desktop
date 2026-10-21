<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { storeToRefs } from 'pinia'
import { useAuthStore } from '@/stores/modules/auth'
import { useGlobalStore } from '@/stores/modules/global'
import SubMenu from './SubMenu.vue'

const emit = defineEmits<{ navigate: [] }>()
const route = useRoute()
const router = useRouter()
const authStore = useAuthStore()
const globalStore = useGlobalStore()
const { isCollapse, isMobile } = storeToRefs(globalStore)
const menuCollapsed = computed(() => isCollapse.value && !isMobile.value)

const menuList = computed(() => authStore.showMenuListGet)
const activeMenu = computed(() => (route.meta.activeMenu as string) || route.path)

// 当前版本号（编译时注入，格式：2.0.0-xxxxx）
const appVersion = __APP_VERSION__

function onMenuSelect(index: string) {
  router.push(index)
  emit('navigate')
}
</script>

<template>
  <div class="sidebar">
    <!-- Logo 区 -->
    <div class="logo">
      <div class="logo-mark" aria-hidden="true">
        <svg width="28" height="28" viewBox="0 0 28 28" fill="none">
          <rect width="28" height="28" rx="7" fill="var(--accent)" />
          <path d="M8 18 L12 10 L16 14 L20 8" stroke="var(--accent-fg)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none" />
        </svg>
      </div>
      <Transition name="route-fade">
        <span v-if="!menuCollapsed" class="logo-text">OMP Desktop</span>
      </Transition>
    </div>

    <!-- 菜单 -->
    <el-scrollbar class="menu-scroll">
      <el-menu
        :default-active="activeMenu"
        :collapse="menuCollapsed"
        :unique-opened="globalStore.accordion"
        :collapse-transition="false"
        @select="onMenuSelect"
      >
        <SubMenu :menu-list="menuList" :collapsed="menuCollapsed" />
      </el-menu>
    </el-scrollbar>

    <!-- 版本号（菜单最下方） -->
    <div class="version-footer" :title="`当前版本 ${appVersion}`">
      <Transition name="route-fade">
        <span v-if="!menuCollapsed" class="version-text">v{{ appVersion }}</span>
        <span v-else class="version-dot" />
      </Transition>
    </div>
  </div>
</template>

<style scoped lang="scss">
.sidebar {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.logo {
  display: flex;
  align-items: center;
  gap: $space-3;
  height: $topbar-height;
  padding: 0 $space-5;
  flex-shrink: 0;
  border-bottom: 1px solid var(--border-subtle);

  .logo-mark {
    flex-shrink: 0;
    display: flex;
  }

  .logo-text {
    font-size: $fs-lg;
    font-weight: 600;
    color: var(--text-primary);
    letter-spacing: 0.02em;
    white-space: nowrap;
  }
}

.menu-scroll {
  flex: 1;
  // 让 el-menu 撑满
  :deep(.el-scrollbar__view) {
    height: 100%;
  }
}

// 版本号区（菜单最下方，固定不动）
.version-footer {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  height: 36px;
  border-top: 1px solid var(--border-subtle);

  .version-text {
    font-size: $fs-xs;
    color: var(--text-tertiary);
    font-family: 'SF Mono', 'Consolas', monospace;
    letter-spacing: 0.02em;
    user-select: none;
  }

  // 折叠状态下只显示一个小圆点
  .version-dot {
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: var(--text-tertiary);
    opacity: 0.5;
  }
}

// 折叠时 logo 居中
:deep(.el-menu--collapse) {
  width: $sidebar-collapsed;

  .el-menu-item,
  .el-sub-menu__title {
    justify-content: center;
    margin-inline: $space-2;
    padding: 0 !important;
  }

  .menu-icon-wrap {
    margin: 0;
  }
}
</style>
