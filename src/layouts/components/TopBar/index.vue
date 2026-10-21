<script setup lang="ts">
import CollapseToggle from './components/CollapseToggle.vue'
import Breadcrumb from './components/Breadcrumb.vue'
import SearchMenu from './components/SearchMenu.vue'
import ThemeToggle from './components/ThemeToggle.vue'
import Fullscreen from './components/Fullscreen.vue'
import SettingsDrawer from './components/SettingsDrawer.vue'
import LocaleToggle from './components/LocaleToggle.vue'
import UserMenu from './components/UserMenu.vue'
</script>

<template>
  <div class="topbar">
    <div class="topbar-left">
      <CollapseToggle />
      <Breadcrumb />
    </div>
    <div class="topbar-right">
      <span class="optional-action search-action"><SearchMenu /></span>
      <span class="optional-action theme-action"><ThemeToggle /></span>
      <span class="optional-action fullscreen-action"><Fullscreen /></span>
      <LocaleToggle />
      <SettingsDrawer />
      <div class="divider" />
      <UserMenu />
    </div>
  </div>
</template>

<style scoped lang="scss">
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 100%;
  min-width: 0;
  padding: 0 $space-4;
}

.topbar-left,
.topbar-right {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: $space-1;
}

.topbar-left {
  flex: 1;
  overflow: hidden;
}

.topbar-right {
  flex-shrink: 0;
}

.optional-action {
  display: inline-flex;
}

@media (max-width: 767.98px) {
  .topbar {
    padding: 0 $space-2;
  }

  .topbar-left :deep(.breadcrumb),
  .search-action,
  .fullscreen-action,
  .divider {
    display: none;
  }
}

@media (max-width: 479.98px) {
  .topbar {
    padding-inline: $space-1;
  }

  .topbar-right {
    gap: 0;
  }

  .theme-action {
    display: none;
  }

  .topbar-right :deep(button) {
    width: 32px;
    height: 32px;
  }
}

.divider {
  width: 1px;
  height: 20px;
  background: var(--border-base);
  margin: 0 $space-2;
}
</style>
